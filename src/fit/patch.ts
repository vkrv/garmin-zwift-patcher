import { crc16 } from './crc';
import { inspectFit, MANUFACTURER_GARMIN, MANUFACTURER_ZWIFT, FitInspection } from './inspect';
import {
  DEVICE_INFO_FIELD,
  FILE_ID_FIELD,
  FieldLocation,
  FitError,
  MESG_DEVICE_INFO,
  MESG_FILE_CREATOR,
  MESG_FILE_ID,
  fieldLocations,
  parseFit,
  readField,
  writeField,
} from './parser';

export interface DeviceProfile {
  /** FIT manufacturer id of the target device. Defaults to 1 (Garmin). */
  manufacturer?: number;
  /** FIT product id, e.g. 3906 for fenix 7. */
  product: number;
  /** Device unit/serial id (uint32). */
  serialNumber: number;
  /** Software version encoded as major * 100 + minor, e.g. 28.08 -> 2808. */
  softwareVersion: number;
}

export interface PatchOptions {
  /** Allow patching a file whose file_id.manufacturer is already Garmin (1). Default false. */
  allowAlreadyGarmin?: boolean;
  hardwareVersion?: number;
  deviceType?: number;
  sourceType?: number;
}

export interface ChangedField {
  message: 'file_id' | 'device_info';
  index: number;
  field: string;
  before: number | null;
  after: number;
}

export interface PatchResult {
  bytes: Uint8Array;
  changedFields: ChangedField[];
  notes: string[];
  quirks: string[];
  before: FitInspection;
  after: FitInspection;
}

export class AlreadyGarminError extends FitError {
  constructor() {
    super('This activity was already recorded by a Garmin device (file_id.manufacturer = 1). Refusing to patch it.');
    this.name = 'AlreadyGarminError';
  }
}

const INVALID_U8 = 255;
const SOURCE_LOCAL = 5;

export function validateProfile(p: DeviceProfile): void {
  const man = p.manufacturer ?? MANUFACTURER_GARMIN;
  const check = (name: string, v: number, max: number, min = 0) => {
    if (!Number.isInteger(v) || v < min || v > max) throw new FitError(`Invalid ${name}: ${v}`);
  };
  check('manufacturer', man, 0xffff, 1);
  check('product', p.product, 0xffff, 0);
  check('serial number', p.serialNumber, 0xffffffff, 0);
  check('software version', p.softwareVersion, 0xffff, 0);
}

/**
 * Rewrite device metadata of a virtual-ride FIT file in place so it looks like it
 * was recorded by the target device. File length never changes; only the targeted
 * metadata fields and the header/file CRCs are modified.
 */
export function patchFit(input: Uint8Array, profile: DeviceProfile, options: PatchOptions = {}): PatchResult {
  validateProfile(profile);
  const before = inspectFit(input);
  if (before.fileIdCount === 0) throw new FitError('FIT file has no file_id message');
  if (before.isGarmin && !options.allowAlreadyGarmin) throw new AlreadyGarminError();

  const manufacturer = profile.manufacturer ?? MANUFACTURER_GARMIN;
  const hardwareVersion = options.hardwareVersion ?? INVALID_U8;
  const deviceType = options.deviceType ?? INVALID_U8;
  const sourceType = options.sourceType ?? SOURCE_LOCAL;

  const bytes = new Uint8Array(input); // copy
  const file = parseFit(bytes);
  const changedFields: ChangedField[] = [];
  const notes: string[] = [];
  const quirks: string[] = [];
  if (file.chunks.length > 1) quirks.push(`chained FIT file (${file.chunks.length} chunks)`);

  for (const chunk of file.chunks) {
    let nFid = 0;
    let nDi = 0;
    let fileCreator = 0;
    for (const rec of chunk.records) {
      if (rec.kind === 'definition' || !rec.def) continue;
      const g = rec.def.globalMesgNum;
      if (g === MESG_FILE_CREATOR) fileCreator++;
      if (g !== MESG_FILE_ID && g !== MESG_DEVICE_INFO) continue;
      const big = rec.def.bigEndian;
      if (big) quirks.push(`big-endian message ${g}`);
      const fo = fieldLocations(bytes, rec);

      const change = (message: ChangedField['message'], f: FieldLocation, name: string, value: number, idx: number) => {
        const old = readRaw(bytes, f);
        writeField(bytes, f, value);
        changedFields.push({ message, index: idx, field: name, before: old, after: value });
      };

      if (g === MESG_FILE_ID) {
        const idx = nFid++;
        const man = fo.get(FILE_ID_FIELD.manufacturer);
        const prod = fo.get(FILE_ID_FIELD.product);
        const ser = fo.get(FILE_ID_FIELD.serialNumber);
        if (!man || !prod || !ser) throw new FitError('file_id layout lacks manufacturer/product/serial_number');
        const manVal = readField(bytes, man);
        if (manVal !== MANUFACTURER_ZWIFT) quirks.push(`file_id manufacturer was ${manVal}, not zwift(260)`);
        change('file_id', man, 'manufacturer', manufacturer, idx);
        change('file_id', prod, 'product', profile.product, idx);
        change('file_id', ser, 'serial_number', profile.serialNumber, idx);
      } else {
        const idx = nDi++;
        const manF = fo.get(DEVICE_INFO_FIELD.manufacturer);
        const diF = fo.get(DEVICE_INFO_FIELD.deviceIndex);
        const man = manF ? readField(bytes, manF) : null;
        const di = diF ? readField(bytes, diF) : null;
        if (man === MANUFACTURER_ZWIFT || di === 0) {
          if (man !== MANUFACTURER_ZWIFT) quirks.push(`device_info[${idx}] creator but manufacturer ${man}`);
          if (di !== 0) quirks.push(`device_info[${idx}] zwift manufacturer but device_index ${di}`);
          const targets: Array<[string, number, number]> = [
            ['manufacturer', DEVICE_INFO_FIELD.manufacturer, manufacturer],
            ['product', DEVICE_INFO_FIELD.product, profile.product],
            ['serial_number', DEVICE_INFO_FIELD.serialNumber, profile.serialNumber],
            ['software_version', DEVICE_INFO_FIELD.softwareVersion, profile.softwareVersion],
            ['hardware_version', DEVICE_INFO_FIELD.hardwareVersion, hardwareVersion],
            ['device_type', DEVICE_INFO_FIELD.deviceType, deviceType],
            ['source_type', DEVICE_INFO_FIELD.sourceType, sourceType],
          ];
          for (const [name, num, value] of targets) {
            const f = fo.get(num);
            if (!f) {
              quirks.push(`device_info[${idx}] missing ${name}; left absent`);
              continue;
            }
            change('device_info', f, name, value, idx);
          }
        } else {
          notes.push(`device_info[${idx}] left unchanged (manufacturer=${man}, device_index=${di})`);
        }
      }
    }
    if (fileCreator) quirks.push(`file_creator present (${fileCreator}) - left unchanged`);
    if (nFid !== 1) quirks.push(`${nFid} file_id messages`);
    if (nDi !== 1) quirks.push(`${nDi} device_info messages`);

    // CRCs
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (chunk.headerSize >= 14) dv.setUint16(chunk.start + 12, crc16(bytes, chunk.start, chunk.start + 12), true);
    dv.setUint16(chunk.crcOffset, crc16(bytes, chunk.start, chunk.crcOffset), true);
  }

  if (bytes.length !== input.length) throw new FitError('size changed');
  const after = inspectFit(bytes);
  if (!after.fileCrcValid || !after.headerCrcValid) throw new FitError('CRC verification failed after patching');
  if (after.manufacturer !== manufacturer || after.product !== profile.product || after.serialNumber !== profile.serialNumber) {
    throw new FitError('Patched fields did not read back correctly');
  }
  return { bytes, changedFields, notes, quirks, before, after };
}

function readRaw(b: Uint8Array, f: FieldLocation): number | null {
  if (f.size !== 1 && f.size !== 2 && f.size !== 4) return null;
  let v = 0;
  if (f.bigEndian) for (let i = 0; i < f.size; i++) v = v * 256 + b[f.offset + i];
  else for (let i = f.size - 1; i >= 0; i--) v = v * 256 + b[f.offset + i];
  return v;
}

/** Convert a firmware string like "28.08" or "28.8" to the FIT encoding (2808). */
export function encodeSoftwareVersion(text: string): number {
  const t = text.trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) throw new FitError(`Invalid firmware version "${text}". Use e.g. 28.08`);
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  const v = major * 100 + minor;
  if (v > 0xffff) throw new FitError('Firmware version too large');
  return v;
}

export function decodeSoftwareVersion(v: number | null): string {
  if (v === null) return '';
  return `${Math.floor(v / 100)}.${String(v % 100).padStart(2, '0')}`;
}
