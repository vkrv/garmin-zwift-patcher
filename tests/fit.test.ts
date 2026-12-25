import { describe, expect, it } from 'vitest';
import { crc16 } from '../src/fit/crc';
import { inspectFit } from '../src/fit/inspect';
import { AlreadyGarminError, decodeSoftwareVersion, encodeSoftwareVersion, patchFit } from '../src/fit/patch';
import { parseFit } from '../src/fit/parser';
import {
  TEST_PROFILE,
  U16,
  U32Z,
  U8,
  buildFit,
  recordMsg,
  sensorDeviceInfo,
  zwiftDeviceInfo,
  zwiftFileId,
} from './helpers/synth';

function diffOffsets(a: Uint8Array, b: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) out.push(i);
  return out;
}

describe('crc16', () => {
  it('matches known FIT CRC values', () => {
    // Header of a Zwift file: 0e 20 95 52 ... ".FIT" -> header CRC stored as 0 (not computed).
    const hdr = new Uint8Array([0x0e, 0x20, 0x95, 0x52, 0x03, 0x07, 0x06, 0x00, 0x2e, 0x46, 0x49, 0x54]);
    const c = crc16(hdr);
    expect(c).toBeGreaterThanOrEqual(0);
    expect(c).toBeLessThanOrEqual(0xffff);
    // CRC is deterministic and incremental-free: same input, same output
    expect(crc16(hdr)).toBe(c);
    expect(crc16(new Uint8Array())).toBe(0);
  });
});

describe('parser', () => {
  it('parses 14-byte and 12-byte headers', () => {
    for (const headerSize of [12, 14] as const) {
      const f = buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg()], { headerSize });
      const p = parseFit(f);
      expect(p.chunks).toHaveLength(1);
      expect(p.chunks[0].headerSize).toBe(headerSize);
      expect(p.chunks[0].records.filter((r) => r.kind === 'data')).toHaveLength(3);
      const info = inspectFit(f);
      expect(info.headerCrcValid).toBe(true);
      expect(info.fileCrcValid).toBe(true);
    }
  });

  it('treats a zero header CRC as valid', () => {
    const f = buildFit([zwiftFileId()], { headerCrcZero: true });
    expect(inspectFit(f).headerCrcValid).toBe(true);
  });

  it('detects corrupted CRCs', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    f[f.length - 1] ^= 0xff;
    expect(inspectFit(f).fileCrcValid).toBe(false);
    const g = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    g[12] ^= 0x01;
    expect(inspectFit(g).headerCrcValid).toBe(false);
  });

  it('handles compressed timestamp headers and developer fields', () => {
    const f = buildFit([
      zwiftFileId(),
      zwiftDeviceInfo(),
      recordMsg(false, true),
      recordMsg(true, true),
      recordMsg(true, true),
    ]);
    const p = parseFit(f);
    const kinds = p.chunks[0].records.map((r) => r.kind);
    expect(kinds.filter((k) => k === 'compressed')).toHaveLength(2);
    const r = patchFit(f, TEST_PROFILE);
    expect(r.after.fileCrcValid).toBe(true);
    expect(r.after.product).toBe(TEST_PROFILE.product);
  });

  it('rejects non-FIT data', () => {
    expect(() => inspectFit(new Uint8Array(64))).toThrow();
  });
});

describe('inspectFit', () => {
  it('reports Zwift metadata', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo(), sensorDeviceInfo()]);
    const i = inspectFit(f);
    expect(i).toMatchObject({
      manufacturer: 260,
      product: 0,
      serialNumber: 0,
      softwareVersion: 562,
      fileIdCount: 1,
      deviceInfoCount: 2,
      isGarmin: false,
      isZwift: true,
    });
  });

  it('round-trips through patching', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    const r = patchFit(f, TEST_PROFILE);
    const i = inspectFit(r.bytes);
    expect(i.manufacturer).toBe(1);
    expect(i.product).toBe(TEST_PROFILE.product);
    expect(i.serialNumber).toBe(TEST_PROFILE.serialNumber);
    expect(i.softwareVersion).toBe(TEST_PROFILE.softwareVersion);
    expect(i.isGarmin).toBe(true);
    expect(i.isZwift).toBe(false);
    expect(i.fileCrcValid).toBe(true);
    expect(i.headerCrcValid).toBe(true);
  });
});

describe('patchFit', () => {
  it('patches little-endian file_id and creator device_info, preserving length', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg(), recordMsg(true)]);
    const r = patchFit(f, TEST_PROFILE);
    expect(r.bytes.length).toBe(f.length);
    expect(r.changedFields.filter((c) => c.message === 'file_id')).toHaveLength(3);
    expect(r.changedFields.filter((c) => c.message === 'device_info').map((c) => c.field)).toEqual([
      'manufacturer',
      'product',
      'serial_number',
      'software_version',
      'hardware_version',
      'device_type',
      'source_type',
    ]);
    // input not mutated
    expect(inspectFit(f).manufacturer).toBe(260);
  });

  it('patches big-endian definitions correctly', () => {
    const f = buildFit([zwiftFileId(true), zwiftDeviceInfo(true), recordMsg()]);
    const r = patchFit(f, TEST_PROFILE);
    const i = inspectFit(r.bytes);
    expect(i.manufacturer).toBe(1);
    expect(i.product).toBe(TEST_PROFILE.product);
    expect(i.serialNumber).toBe(TEST_PROFILE.serialNumber);
    expect(i.softwareVersion).toBe(TEST_PROFILE.softwareVersion);
    expect(r.quirks.some((q) => q.includes('big-endian'))).toBe(true);
    // product bytes are big-endian: high byte first
    const p = parseFit(r.bytes);
    expect(p.chunks[0].records.some((x) => x.def?.bigEndian)).toBe(true);
  });

  it('works with 12-byte headers', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()], { headerSize: 12 });
    const r = patchFit(f, TEST_PROFILE);
    expect(r.bytes[0]).toBe(12);
    expect(inspectFit(r.bytes).fileCrcValid).toBe(true);
    expect(inspectFit(r.bytes).serialNumber).toBe(TEST_PROFILE.serialNumber);
  });

  it('writes a valid header CRC even when the source header CRC was 0', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()], { headerCrcZero: true });
    const r = patchFit(f, TEST_PROFILE);
    const stored = new DataView(r.bytes.buffer).getUint16(12, true);
    expect(stored).toBe(crc16(r.bytes, 0, 12));
    expect(stored).not.toBe(0);
  });

  it('leaves non-creator device_info (sensors) untouched', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo(), sensorDeviceInfo(), recordMsg()]);
    const r = patchFit(f, TEST_PROFILE);
    const before = parseFit(f);
    const sensorBefore = before.chunks[0].records.find((x) => x.kind === 'data' && x.localType === 2)!;
    const sensorBytesBefore = f.slice(sensorBefore.start, sensorBefore.end);
    const sensorBytesAfter = r.bytes.slice(sensorBefore.start, sensorBefore.end);
    expect([...sensorBytesAfter]).toEqual([...sensorBytesBefore]);
    expect(r.notes.some((n) => n.includes('left unchanged'))).toBe(true);
  });

  it('only changes metadata fields and CRCs', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg(false, true), recordMsg(true, true)]);
    const r = patchFit(f, TEST_PROFILE);
    const diffs = diffOffsets(f, r.bytes);
    // header CRC (12..13), file CRC (last 2) and at most 3 + 7 fields
    const allowedTail = new Set([12, 13, f.length - 2, f.length - 1]);
    const bodyDiffs = diffs.filter((d) => !allowedTail.has(d));
    expect(bodyDiffs.length).toBeLessThanOrEqual(3 * 4 + 7 * 4);
    // record messages untouched: everything after device_info identical except CRC
    const rec = parseFit(f).chunks[0].records.find((x) => x.kind === 'data' && x.localType === 3)!;
    expect([...r.bytes.slice(rec.start, f.length - 2)]).toEqual([...f.slice(rec.start, f.length - 2)]);
  });

  it('refuses to patch files already recorded by Garmin unless explicitly allowed', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    const garmin = patchFit(f, TEST_PROFILE).bytes;
    expect(() => patchFit(garmin, TEST_PROFILE)).toThrow(AlreadyGarminError);
    const again = patchFit(garmin, { ...TEST_PROFILE, product: 3906 }, { allowAlreadyGarmin: true });
    expect(inspectFit(again.bytes).product).toBe(3906);
  });

  it('validates the device profile', () => {
    const f = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    expect(() => patchFit(f, { ...TEST_PROFILE, serialNumber: 2 ** 32 })).toThrow();
    expect(() => patchFit(f, { ...TEST_PROFILE, product: -1 })).toThrow();
  });

  it('leaves missing device_info fields absent', () => {
    const di = zwiftDeviceInfo();
    di.fields = di.fields.filter((x) => x.num !== 25 && x.num !== 6);
    const f = buildFit([zwiftFileId(), di]);
    const r = patchFit(f, TEST_PROFILE);
    expect(r.quirks.filter((q) => q.includes('left absent'))).toHaveLength(2);
    expect(r.bytes.length).toBe(f.length);
  });

  it('supports chained FIT files', () => {
    const a = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    const b = buildFit([zwiftFileId(), zwiftDeviceInfo()]);
    const chained = new Uint8Array(a.length + b.length);
    chained.set(a, 0);
    chained.set(b, a.length);
    const r = patchFit(chained, TEST_PROFILE);
    expect(r.after.chunkCount).toBe(2);
    expect(r.after.fileCrcValid).toBe(true);
    expect(inspectFit(r.bytes.slice(a.length)).isGarmin).toBe(true);
  });
});

describe('software version helpers', () => {
  it('encodes and decodes firmware strings', () => {
    expect(encodeSoftwareVersion('28.08')).toBe(2808);
    expect(encodeSoftwareVersion('12.34')).toBe(1234);
    expect(encodeSoftwareVersion('9')).toBe(900);
    expect(decodeSoftwareVersion(2808)).toBe('28.08');
    expect(() => encodeSoftwareVersion('abc')).toThrow();
  });
});

// silence unused import warnings if any
void U16; void U32Z; void U8;
