import { inspectFit } from '../fit/inspect';
import { patchFit, DeviceProfile } from '../fit/patch';
import { extractFit } from '../fit/zip';
import { GarminApiError, dateWindowForStartTime, type ActivitySummary, type GarminClient, type UploadLookup } from './api';

export type PatchMode = 'replace' | 'keep' | 'download';

export type PipelineStep =
  | 'download'
  | 'verify-source'
  | 'patch'
  | 'verify-patched'
  | 'save'
  | 'upload'
  | 'wait-upload'
  | 'rename'
  | 'delete'
  | 'restore'
  | 'backup'
  | 'done';

export interface PipelineProgress {
  activityId: number;
  step: PipelineStep;
  /** Short, user-friendly label for the step that just started, e.g. "Uploading to Garmin…". */
  message: string;
  /** 1-based status-poll attempt, present on 'wait-upload' events. */
  attempt?: number;
  /** Milliseconds since Garmin started processing the upload, present on 'wait-upload' events. */
  elapsedMs?: number;
}

/** User-facing labels for each pipeline step. */
export const STEP_LABELS = {
  download: 'Downloading FIT…',
  verifySource: 'Checking FIT file…',
  patch: 'Patching FIT…',
  verifyPatched: 'Verifying patched FIT…',
  save: 'Saving patched .fit…',
  upload: 'Uploading to Garmin…',
  uploadRetry: 'Uploading to Garmin… (retrying)',
  waiting: 'Waiting for Garmin to process…',
  rename: 'Renaming activity…',
  delete: 'Removing original…',
  restore: 'Restoring original…',
  backup: 'Saving backup .fit…',
} as const;

/** "Waiting for Garmin to process…", with attempt and elapsed seconds once polling takes more than one attempt. */
export function waitingLabel(attempt: number, elapsedMs: number): string {
  if (attempt <= 1) return STEP_LABELS.waiting;
  return `${STEP_LABELS.waiting} (attempt ${attempt}, ${Math.max(0, Math.round(elapsedMs / 1000))}s)`;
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
  /** Original .fit bytes, present only when the original was deleted and could not be restored. */
  backupBytes?: Uint8Array;
  backupFilename?: string;
  deletedOriginal: boolean;
}

export interface PipelineOptions {
  /** Delay used between duplicate retries (injectable so unit tests stay fast). */
  sleep?: (ms: number) => Promise<void>;
}

export type PipelineApi = Pick<GarminClient, 'downloadOriginal' | 'uploadFit' | 'renameActivity' | 'deleteActivity'> &
  Partial<Pick<GarminClient, 'getActivity' | 'listActivities'>>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isDuplicateError(err: unknown): boolean {
  if (err instanceof GarminApiError) return err.isDuplicate || err.status === 409;
  return false;
}

function duplicateActivityIdOf(err: unknown): number | undefined {
  if (err instanceof GarminApiError && validActivityId(err.duplicateActivityId)) return err.duplicateActivityId;
  return undefined;
}

function otherDuplicateMessage(dupId: number): string {
  return `A matching activity already exists on Garmin Connect (#${dupId}). Original left untouched.`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validActivityId(id: number | undefined): id is number {
  return typeof id === 'number' && Number.isFinite(id) && id > 0;
}


async function snapshotUploadLookup(
  api: PipelineApi,
  activity: ActivitySummary,
  activityId: number,
): Promise<UploadLookup> {
  const excludeIds = new Set<number>([activityId]);
  if (api.listActivities) {
    try {
      // Filter to the ride's own dates so older rides (outside the 25 newest activities) are snapshotted too.
      const window = dateWindowForStartTime(activity.startTimeLocal) ?? undefined;
      const list = await api.listActivities(0, 25, window);
      for (const a of list) {
        const id = Number(a.activityId);
        if (Number.isFinite(id) && id > 0) excludeIds.add(id);
      }
    } catch {
      /* matching can still exclude the original id */
    }
  }
  return { matchStartTimeLocal: activity.startTimeLocal, excludeIds };
}

/**
 * Safe per-activity pipeline.
 *
 * Before anything on Garmin Connect is changed:
 *  1. download the original file and extract the .fit (kept in memory as a rollback backup)
 *  2. refuse native Garmin files and files with an invalid CRC
 *  3. patch locally and re-verify CRCs, manufacturer, product, serial and file length
 *  4. "download" mode returns the patched bytes and stops
 *  5. read the original description before any delete, so it can be restored later
 *
 * Replace mode:
 *  - try uploading the patched copy first (works only if the original is already gone)
 *  - Garmin deduplicates by start time, so while the original exists the upload is
 *    rejected as a duplicate (HTTP 409). In that case delete the original, wait briefly,
 *    upload the patched copy (retrying once if Garmin still reports a duplicate), then
 *    rename it to the original title and description.
 *  - if the patched upload fails after the original was deleted, re-upload the original
 *    .fit and restore its title/description. If that restore also fails, return the
 *    original bytes so the UI can download them.
 */
export async function processActivity(
  api: PipelineApi,
  activity: ActivitySummary,
  profile: DeviceProfile,
  mode: PatchMode,
  onProgress: (p: PipelineProgress) => void = () => {},
  options: PipelineOptions = {},
): Promise<PipelineResult> {
  const activityId = Number(activity.activityId);
  const activityName = String(activity.activityName ?? '');
  const sleep = options.sleep ?? defaultSleep;
  const report = (step: PipelineStep, message: string, extra: Pick<PipelineProgress, 'attempt' | 'elapsedMs'> = {}) => {
    try {
      onProgress({ activityId, step, message, ...extra });
    } catch {
      /* a UI progress listener must never break the pipeline */
    }
  };
  /** Lookup hints plus a poll listener that reports "Waiting for Garmin to process…". */
  const withPollProgress = (lookup: UploadLookup | undefined, restoring = false): UploadLookup => ({
    ...(lookup ?? {}),
    onPoll: (attempt, elapsedMs) => {
      const waiting = waitingLabel(attempt, elapsedMs);
      if (restoring) report('restore', attempt <= 1 ? STEP_LABELS.restore : `${STEP_LABELS.restore} ${waiting.charAt(0).toLowerCase()}${waiting.slice(1)}`, { attempt, elapsedMs });
      else report('wait-upload', waiting, { attempt, elapsedMs });
    },
  });
  const base = { activityId, activityName, deletedOriginal: false };
  let newActivityId: number | undefined;
  let uploaded = false;
  let renamed = false;
  let deletedOriginal = false;
  let fit: Uint8Array | undefined;
  let description: string | null = activity.description ?? null;
  let restoreLookup: UploadLookup | undefined;

  const restoreOriginal = async (cause: string): Promise<PipelineResult> => {
    const backupFilename = `${activityId}_original.fit`;
    report('restore', STEP_LABELS.restore);
    try {
      if (!fit) throw new Error('Original file is no longer available');
      const restoredId = await api.uploadFit(fit, backupFilename, withPollProgress(restoreLookup, true));
      if (!validActivityId(restoredId)) throw new Error('Restore upload did not return a valid activity id');
      try {
        await api.renameActivity(restoredId, activityName, description);
      } catch {
        /* the original file is back; a failed rename is not a lost ride */
      }
      return {
        ...base,
        status: 'failed',
        deletedOriginal: true,
        newActivityId: restoredId,
        message: `Uploading the patched copy failed (${cause}). The original ride was automatically restored as #${restoredId}.`,
      };
    } catch (restoreErr) {
      report('backup', STEP_LABELS.backup);
      return {
        ...base,
        status: 'failed',
        deletedOriginal: true,
        backupBytes: fit,
        backupFilename,
        message: `Uploading the patched copy failed (${cause}), and restoring the original ride also failed (${errorMessage(restoreErr)}). The original .fit was saved to your computer as ${backupFilename}.`,
      };
    }
  };

  try {
    report('download', STEP_LABELS.download);
    const raw = await api.downloadOriginal(activityId);
    fit = extractFit(raw).fit;

    report('verify-source', STEP_LABELS.verifySource);
    const info = inspectFit(fit);
    if (info.isGarmin) {
      return { ...base, status: 'skipped', message: 'Already a Garmin device file — left untouched.' };
    }
    if (!info.fileCrcValid) {
      return { ...base, status: 'skipped', message: 'Source FIT file CRC is invalid — left untouched.' };
    }

    report('patch', STEP_LABELS.patch);
    const patched = patchFit(fit, profile);

    report('verify-patched', STEP_LABELS.verifyPatched);
    const check = inspectFit(patched.bytes);
    if (!check.fileCrcValid || !check.headerCrcValid) throw new Error('Patched file failed CRC verification');
    if (!check.isGarmin || check.product !== profile.product || check.serialNumber !== profile.serialNumber) {
      throw new Error('Patched file did not verify against the target device');
    }
    if (patched.bytes.length !== fit.length) throw new Error('Patched file length changed unexpectedly');
    const patchedFilename = `${activityId}_garmin.fit`;

    if (mode === 'download') {
      report('save', STEP_LABELS.save);
      return { ...base, status: 'downloaded', message: 'Patched .fit ready.', patchedBytes: patched.bytes, patchedFilename };
    }

    // Read the description while the original still exists.
    if (api.getActivity) {
      try {
        const detail = await api.getActivity(activityId);
        const d = detail as Record<string, unknown> | null;
        const meta = (d?.metadataDTO ?? {}) as Record<string, unknown>;
        const fetched = (detail?.description as string | null | undefined) ?? (meta.description as string | null | undefined);
        if (fetched !== undefined && fetched !== null && fetched !== '') description = fetched;
      } catch {
        /* keep the description from the activity list, if any */
      }
    }

    const lookup = withPollProgress(await snapshotUploadLookup(api, activity, activityId));
    restoreLookup = lookup;

    if (mode === 'keep') {
      report('upload', STEP_LABELS.upload);
      try {
        newActivityId = await api.uploadFit(patched.bytes, patchedFilename, lookup);
      } catch (err) {
        if (!isDuplicateError(err)) throw err;
        const dupId = duplicateActivityIdOf(err);
        return {
          ...base,
          status: 'failed',
          message:
            dupId && dupId !== activityId
              ? otherDuplicateMessage(dupId)
              : `${errorMessage(err)}. Original left untouched.`,
        };
      }
      if (!validActivityId(newActivityId)) throw new Error('Upload did not return a valid activity id');
      if (newActivityId === activityId) throw new Error('Upload returned the original activity id; refusing to continue');
      uploaded = true;

      report('rename', STEP_LABELS.rename);
      await api.renameActivity(newActivityId, activityName, description);
      renamed = true;
      report('done', 'Uploaded patched copy; original kept.');
      return {
        ...base,
        status: 'kept-both',
        newActivityId,
        message: `Uploaded patched copy as #${newActivityId}; original kept.`,
      };
    }

    report('upload', STEP_LABELS.upload);
    let duplicate = false;
    try {
      newActivityId = await api.uploadFit(patched.bytes, patchedFilename, lookup);
    } catch (err) {
      if (!isDuplicateError(err)) throw err;
      const dupId = duplicateActivityIdOf(err);
      if (dupId !== undefined && dupId !== activityId) {
        return { ...base, status: 'failed', message: otherDuplicateMessage(dupId) };
      }
      if (dupId !== activityId) {
        // Garmin said duplicate but did not say which activity it collided with.
        // Do not delete the original on an unidentified conflict.
        return {
          ...base,
          status: 'failed',
          message: `${errorMessage(err)}. Original left untouched.`,
        };
      }
      duplicate = true;
    }

    if (!duplicate) {
      if (!validActivityId(newActivityId)) throw new Error('Upload did not return a valid activity id');
      if (newActivityId === activityId) throw new Error('Upload returned the original activity id; refusing to continue');
      uploaded = true;

      report('rename', STEP_LABELS.rename);
      await api.renameActivity(newActivityId, activityName, description);
      renamed = true;

      report('delete', STEP_LABELS.delete);
      await api.deleteActivity(activityId);
      deletedOriginal = true;
      report('done', 'Replaced.');
      return { ...base, status: 'replaced', newActivityId, deletedOriginal: true, message: `Replaced by #${newActivityId}.` };
    }

    // Duplicate: Garmin will not accept the patched copy while the original is still there.
    report('delete', STEP_LABELS.delete);
    await api.deleteActivity(activityId);
    deletedOriginal = true;

    await sleep(500);
    try {
      report('upload', STEP_LABELS.upload);
      try {
        newActivityId = await api.uploadFit(patched.bytes, patchedFilename, lookup);
      } catch (err) {
        if (!isDuplicateError(err)) throw err;
        // Garmin can briefly still see the deleted activity. Wait and retry once.
        await sleep(1000);
        report('upload', STEP_LABELS.uploadRetry);
        newActivityId = await api.uploadFit(patched.bytes, patchedFilename, lookup);
      }
      if (!validActivityId(newActivityId)) throw new Error('Upload did not return a valid activity id');
      if (newActivityId === activityId) throw new Error('Upload returned the original activity id; refusing to continue');
    } catch (err) {
      return await restoreOriginal(errorMessage(err));
    }

    report('rename', STEP_LABELS.rename);
    try {
      await api.renameActivity(newActivityId, activityName, description);
    } catch (err) {
      return {
        ...base,
        status: 'partial',
        newActivityId,
        deletedOriginal: true,
        message: `Patched copy #${newActivityId} uploaded, but renaming it failed: ${errorMessage(err)}. The original was already removed so the patched copy could be uploaded.`,
      };
    }
    report('done', 'Replaced.');
    return {
      ...base,
      status: 'replaced',
      newActivityId,
      deletedOriginal: true,
      message: `Replaced by #${newActivityId}.`,
    };
  } catch (err) {
    const msg = errorMessage(err);
    if (uploaded) {
      return {
        ...base,
        status: 'partial',
        newActivityId,
        deletedOriginal,
        message: renamed
          ? `Patched copy #${newActivityId} uploaded and renamed, but deleting the original failed: ${msg}. Original kept.`
          : `Patched copy #${newActivityId} uploaded, but renaming failed: ${msg}. Original kept.`,
      };
    }
    return { ...base, status: 'failed', deletedOriginal, message: msg };
  }
}

export async function processActivities(
  api: PipelineApi,
  activities: ActivitySummary[],
  profile: DeviceProfile,
  mode: PatchMode,
  onProgress: (p: PipelineProgress) => void = () => {},
  onResult: (r: PipelineResult) => void = () => {},
  options: PipelineOptions = {},
): Promise<PipelineResult[]> {
  const results: PipelineResult[] = [];
  for (const a of activities) {
    const r = await processActivity(api, a, profile, mode, onProgress, options);
    results.push(r);
    onResult(r);
  }
  return results;
}
