import { crc16 } from '../../src/fit/crc';

export interface SynthField {
  num: number;
  size: number;
  baseType: number;
  value?: number | string | Uint8Array;
}

export interface SynthMessage {
  localType: number;
  gmn: number;
  bigEndian?: boolean;
  fields: SynthField[];
  devFields?: Array<{ num: number; size: number; devDataIndex: number; value?: Uint8Array }>;
  compressed?: boolean;
  /** Emit a new definition before this message (default: only when local type unseen). */
  redefine?: boolean;
}

export interface SynthOptions {
  headerSize?: 12 | 14;
  headerCrcZero?: boolean;
}

function putUint(out: number[], value: number, size: number, big: boolean) {
  const bytes: number[] = [];
  for (let i = 0; i < size; i++) bytes.push(Math.floor(value / 2 ** (8 * i)) & 0xff);
  if (big) bytes.reverse();
  out.push(...bytes);
}

function encodeValue(out: number[], f: SynthField, big: boolean) {
  if (f.value instanceof Uint8Array) {
    out.push(...f.value);
    return;
  }
  if (typeof f.value === 'string') {
    const enc = new TextEncoder().encode(f.value);
    for (let i = 0; i < f.size; i++) out.push(enc[i] ?? 0);
    return;
  }
  putUint(out, f.value ?? 0, f.size, big);
}

/** Build a synthetic FIT file for tests. */
export function buildFit(messages: SynthMessage[], opts: SynthOptions = {}): Uint8Array {
  const headerSize = opts.headerSize ?? 14;
  const data: number[] = [];
  const defined = new Set<number>();
  for (const m of messages) {
    const big = !!m.bigEndian;
    if (m.redefine || !defined.has(m.localType)) {
      let h = 0x40 | m.localType;
      if (m.devFields?.length) h |= 0x20;
      data.push(h, 0, big ? 1 : 0);
      putUint(data, m.gmn, 2, big);
      data.push(m.fields.length);
      for (const f of m.fields) data.push(f.num, f.size, f.baseType);
      if (m.devFields?.length) {
        data.push(m.devFields.length);
        for (const d of m.devFields) data.push(d.num, d.size, d.devDataIndex);
      }
      defined.add(m.localType);
    }
    if (m.compressed) data.push(0x80 | ((m.localType & 3) << 5) | 3);
    else data.push(m.localType);
    for (const f of m.fields) encodeValue(data, f, big);
    for (const d of m.devFields ?? []) {
      const v = d.value ?? new Uint8Array(d.size).fill(0xab);
      for (let i = 0; i < d.size; i++) data.push(v[i] ?? 0);
    }
  }
  const total = headerSize + data.length + 2;
  const out = new Uint8Array(total);
  out[0] = headerSize;
  out[1] = 0x20;
  out[2] = 0x95;
  out[3] = 0x52;
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8);
  out.set(data, headerSize);
  if (headerSize >= 14 && !opts.headerCrcZero) new DataView(out.buffer).setUint16(12, crc16(out, 0, 12), true);
  new DataView(out.buffer).setUint16(total - 2, crc16(out, 0, total - 2), true);
  return out;
}

export const U8 = 0x02, U16 = 0x84, U32Z = 0x8c, U32 = 0x86, STR = 0x07, ENUM = 0x00;

export function zwiftFileId(big = false): SynthMessage {
  return {
    localType: 0,
    gmn: 0,
    bigEndian: big,
    fields: [
      { num: 0, size: 1, baseType: ENUM, value: 4 },
      { num: 1, size: 2, baseType: U16, value: 260 },
      { num: 2, size: 2, baseType: U16, value: 0 },
      { num: 3, size: 4, baseType: U32Z, value: 0 },
      { num: 4, size: 4, baseType: U32, value: 1167072767 },
    ],
  };
}

export function zwiftDeviceInfo(big = false, extra: Partial<SynthMessage> = {}): SynthMessage {
  return {
    localType: 1,
    gmn: 23,
    bigEndian: big,
    fields: [
      { num: 253, size: 4, baseType: U32, value: 1167072767 },
      { num: 0, size: 1, baseType: U8, value: 0 },
      { num: 1, size: 1, baseType: U8, value: 0 },
      { num: 2, size: 2, baseType: U16, value: 260 },
      { num: 3, size: 4, baseType: U32Z, value: 1111111111 },
      { num: 4, size: 2, baseType: U16, value: 0 },
      { num: 5, size: 2, baseType: U16, value: 562 },
      { num: 6, size: 1, baseType: U8, value: 0 },
      { num: 25, size: 1, baseType: ENUM, value: 0 },
    ],
    ...extra,
  };
}

export function sensorDeviceInfo(): SynthMessage {
  return {
    localType: 2,
    gmn: 23,
    fields: [
      { num: 0, size: 1, baseType: U8, value: 3 },
      { num: 1, size: 1, baseType: U8, value: 120 },
      { num: 2, size: 2, baseType: U16, value: 1 },
      { num: 3, size: 4, baseType: U32Z, value: 2222222222 },
      { num: 4, size: 2, baseType: U16, value: 1234 },
      { num: 5, size: 2, baseType: U16, value: 100 },
    ],
  };
}

export function recordMsg(compressed = false, dev = false): SynthMessage {
  return {
    localType: 3,
    gmn: 20,
    compressed,
    fields: [
      { num: 253, size: 4, baseType: U32, value: 1167072770 },
      { num: 3, size: 1, baseType: U8, value: 140 },
      { num: 7, size: 2, baseType: U16, value: 200 },
    ],
    devFields: dev ? [{ num: 0, size: 2, devDataIndex: 0 }] : undefined,
  };
}

export const TEST_PROFILE = { product: 4315, serialNumber: 1234567890, softwareVersion: 1234 };
