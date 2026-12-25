/**
 * Minimal, dependency-free FIT binary reader.
 *
 * Walks the record stream and records byte offsets of every field so the
 * patcher can rewrite individual metadata values in place without re-encoding.
 * Supports 12/14-byte headers, little- and big-endian definitions, compressed
 * timestamp headers, developer data fields and chained FIT files.
 */
import { crc16 } from './crc';

export const MESG_FILE_ID = 0;
export const MESG_DEVICE_INFO = 23;
export const MESG_FILE_CREATOR = 49;

export const FILE_ID_FIELD = { type: 0, manufacturer: 1, product: 2, serialNumber: 3 } as const;
export const DEVICE_INFO_FIELD = {
  deviceIndex: 0,
  deviceType: 1,
  manufacturer: 2,
  serialNumber: 3,
  product: 4,
  softwareVersion: 5,
  hardwareVersion: 6,
  sourceType: 25,
} as const;

export interface FitFieldDef {
  num: number;
  size: number;
  baseType: number;
}

export interface FitDevFieldDef {
  num: number;
  size: number;
  devDataIndex: number;
}

export interface FitDefinition {
  localType: number;
  globalMesgNum: number;
  bigEndian: boolean;
  fields: FitFieldDef[];
  devFields: FitDevFieldDef[];
}

export interface FitRecord {
  kind: 'definition' | 'data' | 'compressed';
  localType: number;
  /** Offset of the record header byte. */
  start: number;
  /** Offset one past the last byte of the record. */
  end: number;
  def?: FitDefinition;
}

export interface FitChunk {
  headerSize: number;
  protocolVersion: number;
  profileVersion: number;
  dataSize: number;
  /** Offset of the header of this chunk. */
  start: number;
  /** Offset of the 2-byte file CRC that terminates this chunk. */
  crcOffset: number;
  storedHeaderCrc: number | null;
  computedHeaderCrc: number | null;
  storedFileCrc: number;
  computedFileCrc: number;
  records: FitRecord[];
}

export interface FitFile {
  bytes: Uint8Array;
  chunks: FitChunk[];
}

export class FitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FitError';
  }
}

const FIT_SIGNATURE = [0x2e, 0x46, 0x49, 0x54]; // ".FIT"

export function hasFitSignature(b: Uint8Array, offset = 0): boolean {
  if (b.length < offset + 12) return false;
  return FIT_SIGNATURE.every((v, i) => b[offset + 8 + i] === v);
}

function readUint(b: Uint8Array, offset: number, size: number, bigEndian: boolean): number {
  let v = 0;
  if (bigEndian) {
    for (let i = 0; i < size; i++) v = v * 256 + b[offset + i];
  } else {
    for (let i = size - 1; i >= 0; i--) v = v * 256 + b[offset + i];
  }
  return v;
}

/** Read an unsigned integer field. Returns null for invalid/sentinel values or unsupported sizes. */
export function readField(b: Uint8Array, field: FieldLocation): number | null {
  const { offset, size, bigEndian, baseType } = field;
  if (size !== 1 && size !== 2 && size !== 4) return null;
  const v = readUint(b, offset, size, bigEndian);
  const base = baseType & 0x1f;
  // Invalid sentinels per FIT base type.
  const invalid =
    base === 0x00 || base === 0x02 || base === 0x0a || base === 0x0d
      ? 0xff
      : base === 0x01
        ? 0x7f
        : base === 0x03
          ? 0x7fff
          : base === 0x04 || base === 0x8b
            ? 0xffff
            : base === 0x05
              ? 0x7fffffff
              : base === 0x06 || base === 0x8c
                ? 0xffffffff
                : null;
  if (invalid !== null && v === invalid) return null;
  return v;
}

export function writeField(b: Uint8Array, field: FieldLocation, value: number): void {
  const { offset, size, bigEndian } = field;
  if (size !== 1 && size !== 2 && size !== 4) {
    throw new FitError(`Unsupported field size ${size} at offset ${offset}`);
  }
  const max = size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new FitError(`Value ${value} does not fit in a ${size}-byte field`);
  }
  for (let i = 0; i < size; i++) {
    const shift = bigEndian ? size - 1 - i : i;
    b[offset + i] = Math.floor(value / 2 ** (8 * shift)) & 0xff;
  }
}

export interface FieldLocation {
  offset: number;
  size: number;
  baseType: number;
  bigEndian: boolean;
}

/** Map of field definition number -> location for a data/compressed-timestamp record. */
export function fieldLocations(bytes: Uint8Array, rec: FitRecord): Map<number, FieldLocation> {
  const out = new Map<number, FieldLocation>();
  if (!rec.def || rec.kind === 'definition') return out;
  let o = rec.start + 1;
  for (const f of rec.def.fields) {
    if (!out.has(f.num)) {
      out.set(f.num, { offset: o, size: f.size, baseType: f.baseType, bigEndian: rec.def.bigEndian });
    }
    o += f.size;
  }
  return out;
}

function parseChunk(b: Uint8Array, start: number): FitChunk {
  if (!hasFitSignature(b, start)) throw new FitError('Not a FIT file (missing ".FIT" signature)');
  const headerSize = b[start];
  if (headerSize < 12) throw new FitError(`Unsupported FIT header size ${headerSize}`);
  if (start + headerSize > b.length) throw new FitError('Truncated FIT header');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const protocolVersion = b[start + 1];
  const profileVersion = dv.getUint16(start + 2, true);
  const dataSize = dv.getUint32(start + 4, true);
  const dataStart = start + headerSize;
  const dataEnd = dataStart + dataSize;
  if (dataEnd + 2 > b.length) throw new FitError('FIT data size extends beyond end of file');

  let storedHeaderCrc: number | null = null;
  let computedHeaderCrc: number | null = null;
  if (headerSize >= 14) {
    storedHeaderCrc = dv.getUint16(start + 12, true);
    computedHeaderCrc = crc16(b, start, start + 12);
  }

  const records: FitRecord[] = [];
  const defs = new Map<number, FitDefinition>();
  let pos = dataStart;
  while (pos < dataEnd) {
    const recStart = pos;
    const h = b[pos];
    pos += 1;
    if (h & 0x80) {
      // Compressed timestamp header: bit7=1, bits 5-6 local type, bits 0-4 time offset.
      const lt = (h >> 5) & 0x03;
      const def = defs.get(lt);
      if (!def) throw new FitError(`Compressed timestamp message for undefined local type ${lt} at 0x${recStart.toString(16)}`);
      const size = messageSize(def);
      if (pos + size > dataEnd) throw new FitError('Truncated compressed timestamp message');
      records.push({ kind: 'compressed', localType: lt, start: recStart, end: pos + size, def });
      pos += size;
      continue;
    }
    if (h & 0x40) {
      // Definition message.
      const lt = h & 0x0f;
      if (pos + 5 > dataEnd) throw new FitError('Truncated definition message');
      const arch = b[pos + 1];
      const bigEndian = arch === 1;
      const gmn = bigEndian ? (b[pos + 2] << 8) | b[pos + 3] : b[pos + 2] | (b[pos + 3] << 8);
      const nf = b[pos + 4];
      let q = pos + 5;
      if (q + 3 * nf > dataEnd) throw new FitError('Truncated field definitions');
      const fields: FitFieldDef[] = [];
      for (let i = 0; i < nf; i++) {
        fields.push({ num: b[q], size: b[q + 1], baseType: b[q + 2] });
        q += 3;
      }
      const devFields: FitDevFieldDef[] = [];
      if (h & 0x20) {
        if (q + 1 > dataEnd) throw new FitError('Truncated developer field count');
        const nd = b[q];
        q += 1;
        if (q + 3 * nd > dataEnd) throw new FitError('Truncated developer field definitions');
        for (let i = 0; i < nd; i++) {
          devFields.push({ num: b[q], size: b[q + 1], devDataIndex: b[q + 2] });
          q += 3;
        }
      }
      const def: FitDefinition = { localType: lt, globalMesgNum: gmn, bigEndian, fields, devFields };
      defs.set(lt, def);
      records.push({ kind: 'definition', localType: lt, start: recStart, end: q, def });
      pos = q;
      continue;
    }
    // Normal data message.
    const lt = h & 0x0f;
    const def = defs.get(lt);
    if (!def) throw new FitError(`Data message for undefined local type ${lt} at 0x${recStart.toString(16)}`);
    const size = messageSize(def);
    if (pos + size > dataEnd) throw new FitError('Truncated data message');
    records.push({ kind: 'data', localType: lt, start: recStart, end: pos + size, def });
    pos += size;
  }

  return {
    headerSize,
    protocolVersion,
    profileVersion,
    dataSize,
    start,
    crcOffset: dataEnd,
    storedHeaderCrc,
    computedHeaderCrc,
    storedFileCrc: dv.getUint16(dataEnd, true),
    computedFileCrc: crc16(b, start, dataEnd),
    records,
  };
}

function messageSize(def: FitDefinition): number {
  let size = 0;
  for (const f of def.fields) size += f.size;
  for (const f of def.devFields) size += f.size;
  return size;
}

/** Parse a FIT file (including chained FIT files) into chunks and records. */
export function parseFit(bytes: Uint8Array): FitFile {
  if (bytes.length < 14) throw new FitError('File is too small to be a FIT file');
  const chunks: FitChunk[] = [];
  let start = 0;
  while (start < bytes.length) {
    const chunk = parseChunk(bytes, start);
    chunks.push(chunk);
    start = chunk.crcOffset + 2;
  }
  return { bytes, chunks };
}

export function isHeaderCrcValid(c: FitChunk): boolean {
  if (c.storedHeaderCrc === null) return true; // 12-byte header: no header CRC
  if (c.storedHeaderCrc === 0) return true; // 0 means "not computed"
  return c.storedHeaderCrc === c.computedHeaderCrc;
}
