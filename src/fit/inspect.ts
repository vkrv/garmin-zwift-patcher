import {
  DEVICE_INFO_FIELD,
  FILE_ID_FIELD,
  FitChunk,
  MESG_DEVICE_INFO,
  MESG_FILE_CREATOR,
  MESG_FILE_ID,
  fieldLocations,
  isHeaderCrcValid,
  parseFit,
  readField,
} from './parser';

export const MANUFACTURER_GARMIN = 1;
export const MANUFACTURER_ZWIFT = 260;

export interface FitInspection {
  manufacturer: number | null;
  product: number | null;
  serialNumber: number | null;
  softwareVersion: number | null;
  fileIdCount: number;
  deviceInfoCount: number;
  headerCrcValid: boolean;
  fileCrcValid: boolean;
  isGarmin: boolean;
  isZwift: boolean;
  /** device_info entries that describe the recording device (device_index 0 or Zwift). */
  creatorDeviceInfoCount: number;
  fileCreatorCount: number;
  headerSize: number;
  chunkCount: number;
  /** Hardware version of the creator device_info, if present. */
  hardwareVersion: number | null;
}

interface DeviceInfoEntry {
  index: number;
  deviceIndex: number | null;
  manufacturer: number | null;
  product: number | null;
  serialNumber: number | null;
  softwareVersion: number | null;
  hardwareVersion: number | null;
  creator: boolean;
}

export function collectDeviceInfo(bytes: Uint8Array, chunk: FitChunk): DeviceInfoEntry[] {
  const out: DeviceInfoEntry[] = [];
  for (const rec of chunk.records) {
    if (rec.kind === 'definition' || rec.def?.globalMesgNum !== MESG_DEVICE_INFO) continue;
    const fo = fieldLocations(bytes, rec);
    const get = (n: number) => {
      const f = fo.get(n);
      return f ? readField(bytes, f) : null;
    };
    const deviceIndex = get(DEVICE_INFO_FIELD.deviceIndex);
    const manufacturer = get(DEVICE_INFO_FIELD.manufacturer);
    out.push({
      index: out.length,
      deviceIndex,
      manufacturer,
      product: get(DEVICE_INFO_FIELD.product),
      serialNumber: get(DEVICE_INFO_FIELD.serialNumber),
      softwareVersion: get(DEVICE_INFO_FIELD.softwareVersion),
      hardwareVersion: get(DEVICE_INFO_FIELD.hardwareVersion),
      creator: deviceIndex === 0 || manufacturer === MANUFACTURER_ZWIFT,
    });
  }
  return out;
}

/** Inspect device metadata and integrity of a FIT file without modifying it. */
export function inspectFit(bytes: Uint8Array): FitInspection {
  const file = parseFit(bytes);
  const chunk = file.chunks[0];
  let manufacturer: number | null = null;
  let product: number | null = null;
  let serialNumber: number | null = null;
  let fileIdCount = 0;
  let fileCreatorCount = 0;
  for (const rec of chunk.records) {
    if (rec.kind === 'definition' || !rec.def) continue;
    if (rec.def.globalMesgNum === MESG_FILE_ID) {
      const fo = fieldLocations(bytes, rec);
      if (fileIdCount === 0) {
        const m = fo.get(FILE_ID_FIELD.manufacturer);
        const p = fo.get(FILE_ID_FIELD.product);
        const s = fo.get(FILE_ID_FIELD.serialNumber);
        manufacturer = m ? readField(bytes, m) : null;
        product = p ? readField(bytes, p) : null;
        serialNumber = s ? readField(bytes, s) : null;
      }
      fileIdCount++;
    } else if (rec.def.globalMesgNum === MESG_FILE_CREATOR) {
      fileCreatorCount++;
    }
  }
  const devices = collectDeviceInfo(bytes, chunk);
  const creators = devices.filter((d) => d.creator);
  const swSource = creators.find((d) => d.softwareVersion !== null) ?? devices.find((d) => d.deviceIndex === 0);
  // For native Garmin files the creator device_info carries the serial/product too; fall back to it
  // when file_id lacks them.
  const devSource = creators[0] ?? devices.find((d) => d.deviceIndex === 0);
  return {
    manufacturer,
    product: product ?? devSource?.product ?? null,
    serialNumber: serialNumber ?? devSource?.serialNumber ?? null,
    softwareVersion: swSource?.softwareVersion ?? null,
    fileIdCount,
    deviceInfoCount: devices.length,
    headerCrcValid: file.chunks.every(isHeaderCrcValid),
    fileCrcValid: file.chunks.every((c) => c.storedFileCrc === c.computedFileCrc),
    isGarmin: manufacturer === MANUFACTURER_GARMIN,
    isZwift: manufacturer === MANUFACTURER_ZWIFT,
    creatorDeviceInfoCount: creators.length,
    fileCreatorCount,
    headerSize: chunk.headerSize,
    chunkCount: file.chunks.length,
    hardwareVersion: devSource?.hardwareVersion ?? null,
  };
}
