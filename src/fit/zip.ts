import { unzipSync } from 'fflate';

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
}

/**
 * Return the FIT bytes from either a raw .fit file or a .zip archive (as served by
 * Garmin Connect's original-file download). Picks the first *.fit entry.
 */
export function extractFit(bytes: Uint8Array): { fit: Uint8Array; entryName: string | null } {
  if (!isZip(bytes)) return { fit: bytes, entryName: null };
  const entries = unzipSync(bytes);
  const names = Object.keys(entries).filter((n) => !n.endsWith('/'));
  const fitName = names.find((n) => /\.fit$/i.test(n)) ?? names[0];
  if (!fitName) throw new Error('ZIP archive contains no files');
  return { fit: entries[fitName], entryName: fitName };
}
