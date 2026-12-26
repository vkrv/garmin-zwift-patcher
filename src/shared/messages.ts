import type { ActivitySummary } from '../garmin/api';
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
  activities?: ActivitySummary[];
  results?: SerializedResult[];
  profile?: StoredProfile;
  sourceActivityName?: string;
}

export type { RunProgress } from './progress';
