import type { ActivitySummary } from '../garmin/api';
import type { SkippedActivity } from '../garmin/scan';
import type { PipelineResult, PatchMode } from '../garmin/pipeline';
import type { StoredProfile } from './settings';

export type ContentRequest =
  | { type: 'gzp:list'; limit: number }
  | { type: 'gzp:process'; ids: number[]; mode: PatchMode; runId?: string }
  | { type: 'gzp:detect' }
  | { type: 'gzp:ping' };

export interface SerializedResult extends Omit<PipelineResult, 'patchedBytes' | 'backupBytes'> {
  patchedBytes?: number[];
  backupBytes?: number[];
}

export interface ContentResponse {
  ok: boolean;
  error?: string;
  /** Rides that need patching (scan candidates). */
  activities?: ActivitySummary[];
  /** Scanned activities that do not need patching, each with the reason. */
  skipped?: SkippedActivity[];
  /** Total number of activities returned by the scan. */
  scanned?: number;
  results?: SerializedResult[];
  profile?: StoredProfile;
  sourceActivityName?: string;
}

export type { RunProgress } from './progress';
export type { SkippedActivity, SkipReasonCode } from '../garmin/scan';
