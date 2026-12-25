import { inspectFit } from '../fit/inspect';
import { extractFit } from '../fit/zip';
import type { StoredProfile } from '../shared/settings';
import type { GarminClient, RegisteredDevice } from './api';
import { presetName } from './devices';

export interface DetectResult {
  profile: StoredProfile;
  sourceActivityId: number;
  sourceActivityName: string;
  registeredDevices: RegisteredDevice[];
}

/** Build a profile from a native Garmin .fit/.zip file (local only). */
export function profileFromReferenceFile(bytes: Uint8Array, label?: string): StoredProfile {
  const { fit } = extractFit(bytes);
  const info = inspectFit(fit);
  if (!info.isGarmin) {
    throw new Error(`This file was not recorded by a Garmin device (manufacturer ${info.manufacturer ?? 'unknown'}).`);
  }
  if (info.product === null || info.serialNumber === null) {
    throw new Error('Could not read product id and serial number from this file.');
  }
  if (!info.fileCrcValid) throw new Error('Reference FIT file has an invalid CRC.');
  return {
    manufacturer: 1,
    product: info.product,
    serialNumber: info.serialNumber,
    softwareVersion: info.softwareVersion ?? 0,
    label: label ?? presetName(info.product) ?? `Garmin product ${info.product}`,
    source: 'file',
  };
}

/**
 * Auto-detect the user's device: scan recent activities for a native Garmin
 * recording (not Zwift / not already patched by name), download its original
 * file and read product, serial and firmware from it.
 */
export async function detectDeviceFromGarmin(
  api: Pick<GarminClient, 'listActivities' | 'downloadOriginal'> & Partial<Pick<GarminClient, 'listDevices'>>,
  scanLimit = 100,
): Promise<DetectResult> {
  const activities = await api.listActivities(0, scanLimit);
  let devices: RegisteredDevice[] = [];
  if (api.listDevices) {
    try {
      devices = await api.listDevices();
    } catch {
      devices = [];
    }
  }
  const errors: string[] = [];
  for (const a of activities) {
    const manufacturer = String(a.manufacturer ?? '').toUpperCase();
    const name = String(a.activityName ?? '');
    if (/zwift/i.test(name)) continue;
    if (manufacturer && manufacturer !== 'GARMIN') continue;
    if (a.manualActivity === true) continue;
    try {
      const raw = await api.downloadOriginal(Number(a.activityId));
      const { fit } = extractFit(raw);
      const info = inspectFit(fit);
      if (!info.isGarmin || info.product === null || info.serialNumber === null) continue;
      const dev = devices.find((d) => Number(d.unitId ?? d.deviceId) === info.serialNumber);
      const label =
        (dev?.productDisplayName as string | undefined) ??
        (dev?.displayName as string | undefined) ??
        presetName(info.product) ??
        `Garmin product ${info.product}`;
      return {
        profile: {
          manufacturer: 1,
          product: info.product,
          serialNumber: info.serialNumber,
          softwareVersion: info.softwareVersion ?? 0,
          label,
          source: 'auto',
        },
        sourceActivityId: Number(a.activityId),
        sourceActivityName: name,
        registeredDevices: devices,
      };
    } catch (e) {
      errors.push(`#${a.activityId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(
    'No native Garmin activity with an original FIT file was found in your recent activities. Record or sync one ride from your Garmin device, or drop a reference .fit file instead.' +
      (errors.length ? ` (${errors.length} downloads failed)` : ''),
  );
}
