import { inspectFit } from '../fit/inspect';
import { patchFit, DeviceProfile } from '../fit/patch';
import { extractFit } from '../fit/zip';
import type { ActivitySummary, GarminClient } from './api';

export type PatchMode = 'replace' | 'keep' | 'download';

export type PipelineStep =
  | 'download'
  | 'verify-source'
  | 'patch'
  | 'verify-patched'
  | 'upload'
  | 'rename'
  | 'delete'
  | 'done';

export interface PipelineProgress {
  activityId: number;
  step: PipelineStep;
  message: string;
}

export type PipelineStatus = 'replaced' | 'kept-both' | 'downloaded' | 'skipped' | 'failed' | 'partial';

export interface PipelineResult {
  activityId: number;
  activityName: string;
  status: PipelineStatus;
  newActivityId?: number;
  message: string;
  patchedBytes?: Uint8Array;
  patchedFilename?: string;
  deletedOriginal: boolean;
}

export type PipelineApi = Pick<GarminClient, 'downloadOriginal' | 'uploadFit' | 'renameActivity' | 'deleteActivity'> &
  Partial<Pick<GarminClient, 'getActivity'>>;

/**
 * Safe per-activity replace pipeline:
 *  1. download original file & extract .fit
 *  2. refuse if it is already a native Garmin file
 *  3. patch & re-verify CRCs and patched fields
 *  4. upload patched .fit, require a valid new id
 *  5. rename new activity to the original title
 *  6. delete the original ONLY in "replace" mode and only if 4 and 5 succeeded
 */
export async function processActivity(
  api: PipelineApi,
  activity: ActivitySummary,
  profile: DeviceProfile,
  mode: PatchMode,
  onProgress: (p: PipelineProgress) => void = () => {},
): Promise<PipelineResult> {
  const activityId = Number(activity.activityId);
  const activityName = String(activity.activityName ?? '');
  const report = (step: PipelineStep, message: string) => onProgress({ activityId, step, message });
  const base = { activityId, activityName, deletedOriginal: false };
  let newActivityId: number | undefined;
  let uploaded = false;
  let renamed = false;

  try {
    report('download', 'Downloading original file…');
    const raw = await api.downloadOriginal(activityId);
    const { fit } = extractFit(raw);

    report('verify-source', 'Checking source file…');
    const info = inspectFit(fit);
    if (info.isGarmin) {
      return { ...base, status: 'skipped', message: 'Already a Garmin device file — left untouched.' };
    }
    if (!info.fileCrcValid) {
      return { ...base, status: 'skipped', message: 'Source FIT file CRC is invalid — left untouched.' };
    }

    report('patch', 'Patching device metadata…');
    const patched = patchFit(fit, profile);

    report('verify-patched', 'Verifying patched file…');
    const check = inspectFit(patched.bytes);
    if (!check.fileCrcValid || !check.headerCrcValid) throw new Error('Patched file failed CRC verification');
    if (!check.isGarmin || check.product !== profile.product || check.serialNumber !== profile.serialNumber) {
      throw new Error('Patched file did not verify against the target device');
    }
    if (patched.bytes.length !== fit.length) throw new Error('Patched file length changed unexpectedly');
    const patchedFilename = `${activityId}_garmin.fit`;

    if (mode === 'download') {
      report('done', 'Patched file ready for download.');
      return { ...base, status: 'downloaded', message: 'Patched .fit ready.', patchedBytes: patched.bytes, patchedFilename };
    }

    report('upload', 'Uploading patched file…');
    newActivityId = await api.uploadFit(patched.bytes, patchedFilename);
    if (!Number.isFinite(newActivityId) || newActivityId <= 0) throw new Error('Upload did not return a valid activity id');
    if (newActivityId === activityId) throw new Error('Upload returned the original activity id; refusing to continue');
    uploaded = true;

    report('rename', 'Restoring original title…');
    let description = activity.description ?? null;
    if ((description === null || description === undefined) && api.getActivity) {
      try {
        const detail = await api.getActivity(activityId);
        description = (detail?.description as string | null | undefined) ?? null;
      } catch {
        description = null;
      }
    }
    await api.renameActivity(newActivityId, activityName, description);
    renamed = true;

    if (mode === 'keep') {
      report('done', 'Uploaded patched copy; original kept.');
      return { ...base, status: 'kept-both', newActivityId, message: `Uploaded patched copy as #${newActivityId}; original kept.` };
    }

    // mode === 'replace': only now is it safe to delete the original.
    if (!(uploaded && renamed)) throw new Error('Internal safety check failed before delete');
    report('delete', 'Deleting original Zwift entry…');
    await api.deleteActivity(activityId);
    report('done', 'Replaced.');
    return { ...base, status: 'replaced', newActivityId, deletedOriginal: true, message: `Replaced by #${newActivityId}.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (uploaded) {
      return {
        ...base,
        status: 'partial',
        newActivityId,
        message: renamed
          ? `Patched copy #${newActivityId} uploaded and renamed, but deleting the original failed: ${msg}. Original kept.`
          : `Patched copy #${newActivityId} uploaded, but renaming failed: ${msg}. Original kept.`,
      };
    }
    return { ...base, status: 'failed', message: msg };
  }
}

export async function processActivities(
  api: PipelineApi,
  activities: ActivitySummary[],
  profile: DeviceProfile,
  mode: PatchMode,
  onProgress: (p: PipelineProgress) => void = () => {},
  onResult: (r: PipelineResult) => void = () => {},
): Promise<PipelineResult[]> {
  const results: PipelineResult[] = [];
  for (const a of activities) {
    const r = await processActivity(api, a, profile, mode, onProgress);
    results.push(r);
    onResult(r);
  }
  return results;
}
