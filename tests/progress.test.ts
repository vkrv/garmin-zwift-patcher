import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { GarminApiError, GarminClient, type UploadLookup } from '../src/garmin/api';
import { processActivity, processActivities, waitingLabel, type PipelineApi, type PipelineProgress } from '../src/garmin/pipeline';
import { finalStatusLabel, isRunProgress, summaryLabel } from '../src/shared/progress';
import { TEST_PROFILE, buildFit, recordMsg, zwiftDeviceInfo, zwiftFileId } from './helpers/synth';

const zwiftFit = () => buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg()]);
const zipOf = (fit: Uint8Array) => zipSync({ '123_ACTIVITY.fit': fit });
const noSleep = async () => {};
const activity = { activityId: 100, activityName: 'Zwift - Test Loop in Watopia', description: 'note', startTimeLocal: '2026-12-20 07:15:00' };

const duplicateError = () =>
  new GarminApiError('Garmin reports this activity already exists (duplicate, HTTP 409)', 409, undefined, true, 100);

interface MockOpts {
  /** Simulated status-poll attempts reported by each upload call. */
  polls?: number;
  upload?: (filename: string, call: number) => Promise<number>;
}

function mockApi(opts: MockOpts = {}): PipelineApi {
  let calls = 0;
  return {
    async downloadOriginal() {
      return zipOf(zwiftFit());
    },
    async uploadFit(_bytes: Uint8Array, filename: string, lookup?: UploadLookup) {
      calls++;
      for (let i = 1; i <= (opts.polls ?? 0); i++) lookup?.onPoll?.(i, (i - 1) * 1500);
      return opts.upload ? opts.upload(filename, calls) : 555;
    },
    async renameActivity() {},
    async deleteActivity() {},
  };
}

async function run(api: PipelineApi, mode: 'download' | 'keep' | 'replace') {
  const events: PipelineProgress[] = [];
  const result = await processActivity(api, activity, TEST_PROFILE, mode, (p) => events.push(p), { sleep: noSleep });
  return { events, result, steps: events.map((e) => e.step), labels: events.map((e) => e.message) };
}

describe('pipeline progress stages', () => {
  it('download-only: download → check → patch → verify → saving patched file', async () => {
    const { steps, labels, result, events } = await run(mockApi(), 'download');
    expect(result.status).toBe('downloaded');
    expect(steps).toEqual(['download', 'verify-source', 'patch', 'verify-patched', 'save']);
    expect(labels).toEqual(['Downloading FIT…', 'Checking FIT file…', 'Patching FIT…', 'Verifying patched FIT…', 'Saving patched .fit…']);
    expect(events.every((e) => e.activityId === 100)).toBe(true);
  });

  it('keep both: upload → waiting for Garmin → rename', async () => {
    const { steps, labels, result } = await run(mockApi({ polls: 1 }), 'keep');
    expect(result.status).toBe('kept-both');
    expect(steps).toEqual(['download', 'verify-source', 'patch', 'verify-patched', 'upload', 'wait-upload', 'rename', 'done']);
    expect(labels.slice(4)).toEqual([
      'Uploading to Garmin…',
      'Waiting for Garmin to process…',
      'Renaming activity…',
      'Uploaded patched copy; original kept.',
    ]);
  });

  it('replace original (no duplicate): upload → rename → remove original', async () => {
    const { steps, labels, result } = await run(mockApi(), 'replace');
    expect(result.status).toBe('replaced');
    expect(steps).toEqual(['download', 'verify-source', 'patch', 'verify-patched', 'upload', 'rename', 'delete', 'done']);
    expect(labels.slice(4)).toEqual(['Uploading to Garmin…', 'Renaming activity…', 'Removing original…', 'Replaced.']);
  });

  it('replace original (Garmin duplicate): upload → remove original → upload → rename', async () => {
    const api = mockApi({
      upload: async (_f, call) => {
        if (call === 1) throw duplicateError();
        return 777;
      },
    });
    const { steps, labels, result } = await run(api, 'replace');
    expect(result.status).toBe('replaced');
    expect(steps).toEqual(['download', 'verify-source', 'patch', 'verify-patched', 'upload', 'delete', 'upload', 'rename', 'done']);
    expect(labels.slice(4)).toEqual(['Uploading to Garmin…', 'Removing original…', 'Uploading to Garmin…', 'Renaming activity…', 'Replaced.']);
  });

  it('reports the duplicate retry as an upload retry', async () => {
    const api = mockApi({
      upload: async (_f, call) => {
        if (call <= 2) throw duplicateError();
        return 777;
      },
    });
    const { labels } = await run(api, 'replace');
    expect(labels).toContain('Uploading to Garmin… (retrying)');
  });

  it('rollback: restoring the original is reported when the patched upload fails after delete', async () => {
    const api = mockApi({
      polls: 2,
      upload: async (filename, call) => {
        if (call === 1) throw duplicateError();
        if (filename.endsWith('_garmin.fit')) throw new Error('Upload failed (HTTP 500)');
        return 999;
      },
    });
    const { steps, labels, result, events } = await run(api, 'replace');
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/automatically restored/);
    expect(steps.slice(4)).toEqual(['upload', 'wait-upload', 'wait-upload', 'delete', 'upload', 'wait-upload', 'wait-upload', 'restore', 'restore', 'restore']);
    expect(labels.slice(-3)).toEqual(['Restoring original…', 'Restoring original…', 'Restoring original… waiting for Garmin to process… (attempt 2, 2s)']);
    expect(labels).toContain('Restoring original…');
    expect(labels).not.toContain('Saving backup .fit…');
    const waits = events.filter((e) => e.step === 'wait-upload');
    expect(waits.map((e) => e.attempt)).toEqual([1, 2, 1, 2]);
  });

  it('rollback failure: reports saving the backup .fit when the restore also fails', async () => {
    const api = mockApi({
      upload: async (_f, call) => {
        if (call === 1) throw duplicateError();
        throw new Error('Upload failed (HTTP 500)');
      },
    });
    const { steps, labels, result } = await run(api, 'replace');
    expect(result.backupBytes).toBeTruthy();
    expect(steps.slice(-2)).toEqual(['restore', 'backup']);
    expect(labels.slice(-2)).toEqual(['Restoring original…', 'Saving backup .fit…']);
  });

  it('waiting label adds attempt and elapsed seconds only after the first poll', () => {
    expect(waitingLabel(1, 0)).toBe('Waiting for Garmin to process…');
    expect(waitingLabel(3, 3200)).toBe('Waiting for Garmin to process… (attempt 3, 3s)');
  });

  it('a throwing progress listener does not break processing', async () => {
    const r = await processActivity(mockApi(), activity, TEST_PROFILE, 'download', () => {
      throw new Error('UI exploded');
    });
    expect(r.status).toBe('downloaded');
  });

  it('processActivities reports progress for each ride in order', async () => {
    const seen: number[] = [];
    await processActivities(
      mockApi(),
      [activity, { ...activity, activityId: 101 }],
      TEST_PROFILE,
      'download',
      (p) => {
        if (p.step === 'download') seen.push(p.activityId);
      },
    );
    expect(seen).toEqual([100, 101]);
  });
});

describe('GarminClient upload polling progress', () => {
  it('calls lookup.onPoll once per status poll', async () => {
    let polls = 0;
    const c = new GarminClient({
      sleep: async () => {},
      fetchFn: async (url) => {
        if (url.includes('/upload/status/')) {
          polls++;
          const body =
            polls < 3
              ? { detailedImportResult: { successes: [], failures: [] } }
              : { detailedImportResult: { successes: [{ internalId: 888 }] } };
          return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ detailedImportResult: { uploadId: 42, creationDate: 1798000000000, successes: [], failures: [] } }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const attempts: number[] = [];
    const id = await c.uploadFit(zwiftFit(), 'x.fit', { onPoll: (attempt) => attempts.push(attempt) });
    expect(id).toBe(888);
    expect(attempts).toEqual([1, 2, 3]);
  });
});

describe('progress display helpers', () => {
  it('formats batch summaries and final labels', () => {
    expect(summaryLabel(1, 3, 'Uploading to Garmin…')).toBe('1/3 · Uploading to Garmin…');
    expect(summaryLabel(1, 1, 'Patching FIT…')).toBe('Patching FIT…');
    expect(finalStatusLabel('replaced')).toBe('Replaced');
    expect(finalStatusLabel('kept-both')).toBe('Uploaded');
    expect(finalStatusLabel('downloaded')).toBe('Downloaded');
    expect(finalStatusLabel('failed')).toBe('Failed');
  });

  it('recognises progress broadcasts', () => {
    expect(isRunProgress({ type: 'gzp:progress', runId: 'r1', activityId: 1, message: 'Patching FIT…' })).toBe(true);
    expect(isRunProgress({ type: 'gzp:process' })).toBe(false);
    expect(isRunProgress(null)).toBe(false);
  });
});
