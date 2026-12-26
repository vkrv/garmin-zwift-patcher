import type { PipelineProgress, PipelineResult } from '../garmin/pipeline';

/** Live progress of a batch run, broadcast from the Garmin Connect content script to the extension popup. */
export interface RunProgress {
  type: 'gzp:progress';
  /** Identifies the run; the popup only shows progress for the run it started. */
  runId: string;
  activityId: number;
  /** 1-based position of the ride in the batch. */
  index: number;
  total: number;
  activityName: string;
  /** Pipeline step, or 'result' when the ride finished. */
  step: PipelineProgress['step'] | 'result';
  /** Current step label, or the final short status once the ride finished. */
  message: string;
  /** Final pipeline status, present when step is 'result'. */
  status?: PipelineResult['status'];
}

export function isRunProgress(msg: unknown): msg is RunProgress {
  const m = msg as Partial<RunProgress> | null;
  return (
    !!m &&
    m.type === 'gzp:progress' &&
    typeof m.runId === 'string' &&
    typeof m.activityId === 'number' &&
    typeof m.message === 'string'
  );
}

/** Short final status shown on a ride's row once it is done. */
export function finalStatusLabel(status: PipelineResult['status']): string {
  switch (status) {
    case 'replaced':
      return 'Replaced';
    case 'kept-both':
      return 'Uploaded';
    case 'downloaded':
      return 'Downloaded';
    case 'skipped':
      return 'Skipped';
    case 'partial':
      return 'Partly done';
    case 'failed':
    default:
      return 'Failed';
  }
}

export function isBadStatus(status: PipelineResult['status']): boolean {
  return status === 'failed' || status === 'partial';
}

/** Summary line such as "2/3 · Uploading to Garmin…". */
export function summaryLabel(index: number, total: number, message: string): string {
  return total > 1 ? `${index}/${total} · ${message}` : message;
}

export function newRunId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}
