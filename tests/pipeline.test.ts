import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { inspectFit } from '../src/fit/inspect';
import { patchFit } from '../src/fit/patch';
import { GarminApiError, GarminClient, isZwiftCandidate, parseUploadResult } from '../src/garmin/api';
import { processActivity, type PipelineApi } from '../src/garmin/pipeline';
import { detectDeviceFromGarmin, profileFromReferenceFile } from '../src/garmin/detect';
import { TEST_PROFILE, buildFit, recordMsg, zwiftDeviceInfo, zwiftFileId } from './helpers/synth';

const zwiftFit = () => buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg()]);
const garminFit = () => patchFit(zwiftFit(), { product: 3906, serialNumber: 987654321, softwareVersion: 1500 }).bytes;
const zipOf = (fit: Uint8Array) => zipSync({ '123_ACTIVITY.fit': fit });

interface Calls {
  log: string[];
}

const duplicateError = (duplicateActivityId?: number) =>
  new GarminApiError(
    'Garmin reports this activity already exists (duplicate, HTTP 409): Duplicate Activity',
    409,
    undefined,
    true,
    duplicateActivityId ?? 100,
  );

function mockApi(opts: {
  source?: Uint8Array;
  upload?: (bytes: Uint8Array, filename: string, call: number) => Promise<number>;
  rename?: (id: number, name: string, description?: string | null) => Promise<void>;
  del?: () => Promise<void>;
  detail?: { description?: string | null } | (() => Promise<{ description?: string | null }>);
} = {}): PipelineApi & Calls & { uploads: Array<{ filename: string; bytes: Uint8Array }> } {
  const log: string[] = [];
  const uploads: Array<{ filename: string; bytes: Uint8Array }> = [];
  let uploadCalls = 0;
  const api: PipelineApi & Calls & { uploads: Array<{ filename: string; bytes: Uint8Array }> } = {
    log,
    uploads,
    async downloadOriginal(id) {
      log.push(`download:${id}`);
      return zipOf(opts.source ?? zwiftFit());
    },
    async uploadFit(bytes, filename) {
      uploadCalls++;
      uploads.push({ filename, bytes });
      log.push(`upload:${filename}`);
      return opts.upload ? opts.upload(bytes, filename, uploadCalls) : 555;
    },
    async renameActivity(id, name, description) {
      log.push(`rename:${id}:${name}:${description ?? ''}`);
      if (opts.rename) await opts.rename(id, name, description);
    },
    async deleteActivity(id) {
      log.push(`delete:${id}`);
      if (opts.del) await opts.del();
    },
  };
  if (opts.detail) {
    api.getActivity = async (id: number) => {
      log.push(`detail:${id}`);
      const d = typeof opts.detail === 'function' ? await opts.detail() : opts.detail!;
      return { activityId: id, activityName: 'Zwift - Test Loop in Watopia', description: d.description ?? null };
    };
  }
  return api;
}

const activity = { activityId: 100, activityName: 'Zwift - Test Loop in Watopia', description: 'note' };

describe('pipeline safety', () => {
  it('replace mode: download → upload → rename → delete, in that order', () => {
    const api = mockApi();
    return processActivity(api, activity, TEST_PROFILE, 'replace').then((r) => {
      expect(r.status).toBe('replaced');
      expect(r.newActivityId).toBe(555);
      expect(r.deletedOriginal).toBe(true);
      expect(api.log).toEqual(['download:100', 'upload:100_garmin.fit', 'rename:555:Zwift - Test Loop in Watopia:note', 'delete:100']);
    });
  });

  it('never deletes the original if upload fails', async () => {
    const api = mockApi({ upload: async () => { throw new Error('HTTP 500'); } });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace');
    expect(r.status).toBe('failed');
    expect(api.log).not.toContain('delete:100');
    expect(api.log.some((l) => l.startsWith('rename'))).toBe(false);
  });

  it('never deletes the original if upload returns no id', async () => {
    const api = mockApi({ upload: async () => 0 });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace');
    expect(r.status).toBe('failed');
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
  });

  it('never deletes the original if rename fails', async () => {
    const api = mockApi({ rename: async () => { throw new Error('rename HTTP 400'); } });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace');
    expect(r.status).toBe('partial');
    expect(r.newActivityId).toBe(555);
    expect(r.deletedOriginal).toBe(false);
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
  });

  it('reports partial when delete fails after a successful upload and rename', async () => {
    const api = mockApi({ del: async () => { throw new Error('delete HTTP 500'); } });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace');
    expect(r.status).toBe('partial');
    expect(r.deletedOriginal).toBe(false);
  });


  it('download mode makes no upload/rename/delete calls and returns patched bytes', async () => {
    const api = mockApi();
    const r = await processActivity(api, activity, TEST_PROFILE, 'download');
    expect(r.status).toBe('downloaded');
    expect(api.log).toEqual(['download:100']);
    expect(inspectFit(r.patchedBytes!).isGarmin).toBe(true);
    expect(inspectFit(r.patchedBytes!).serialNumber).toBe(TEST_PROFILE.serialNumber);
  });

  it('skips native Garmin activities without uploading or deleting', async () => {
    const api = mockApi({ source: garminFit() });
    const r = await processActivity(api, { activityId: 100, activityName: 'Indoor Cycling' }, TEST_PROFILE, 'replace');
    expect(r.status).toBe('skipped');
    expect(api.log).toEqual(['download:100']);
  });

  it('skips files with invalid CRC', async () => {
    const bad = zwiftFit();
    bad[bad.length - 1] ^= 0xff;
    const api = mockApi({ source: bad });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace');
    expect(r.status).toBe('skipped');
    expect(api.log).toEqual(['download:100']);
  });
});

describe('GarminClient', () => {
  function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fn = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    };
    return { fn, calls };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('lists activities with same-origin credentials and Garmin headers', async () => {
    const { fn, calls } = fakeFetch(() => json([{ activityId: 1, activityName: 'Zwift - A' }]));
    const c = new GarminClient({ fetchFn: fn });
    const list = await c.listActivities(0, 50);
    expect(list).toHaveLength(1);
    expect(calls[0].url).toBe('/gc-api/activitylist-service/activities/search/activities?start=0&limit=50');
    expect(calls[0].init?.credentials).toBe('include');
    const h = calls[0].init?.headers as Record<string, string>;
    expect(h.NK).toBe('NT');
    expect(h['X-Requested-With']).toBe('XMLHttpRequest');
  });

  it('parses upload success internalId', async () => {
    const { fn, calls } = fakeFetch(() =>
      json({ detailedImportResult: { uploadId: 9, successes: [{ internalId: 777 }], failures: [] } }),
    );
    const c = new GarminClient({ fetchFn: fn });
    expect(await c.uploadFit(zwiftFit(), 'x.fit')).toBe(777);
    expect(calls[0].url).toBe('/gc-api/upload-service/upload/.fit');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.body).toBeInstanceOf(FormData);
  });

  it('polls upload status when the upload is asynchronous', async () => {
    let polls = 0;
    const { fn } = fakeFetch((url) => {
      if (url.includes('/upload/status/')) {
        polls++;
        return polls < 2 ? json({ detailedImportResult: { successes: [], failures: [] } }) : json({ detailedImportResult: { successes: [{ internalId: 888 }] } });
      }
      return json({ detailedImportResult: { uploadId: 42, successes: [], failures: [] } }, 202);
    });
    const c = new GarminClient({ fetchFn: fn, sleep: async () => {} });
    expect(await c.uploadFit(zwiftFit(), 'x.fit')).toBe(888);
  });

  it('treats duplicates (409) and failures as errors', async () => {
    const dup = new GarminClient({ fetchFn: fakeFetch(() => json({ detailedImportResult: { failures: [] } }, 409)).fn });
    await expect(dup.uploadFit(zwiftFit(), 'x.fit')).rejects.toThrow(/duplicate/);
    const fail = new GarminClient({
      fetchFn: fakeFetch(() => json({ detailedImportResult: { successes: [], failures: [{ messages: [{ content: 'Invalid file' }] }] } })).fn,
    });
    await expect(fail.uploadFit(zwiftFit(), 'x.fit')).rejects.toThrow(/Invalid file/);
  });

  it('sends rename as JSON PUT and delete as DELETE', async () => {
    const { fn, calls } = fakeFetch(() => new Response(null, { status: 204 }));
    const c = new GarminClient({ fetchFn: fn });
    await c.renameActivity(5, 'Title', 'Desc');
    await c.deleteActivity(4);
    expect(calls[0].init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ activityId: 5, activityName: 'Title', description: 'Desc' });
    expect(calls[1].init?.method).toBe('DELETE');
    expect(calls[1].url).toBe('/gc-api/activity-service/activity/4');
  });

  it('reports signed-out sessions clearly', async () => {
    const c = new GarminClient({ fetchFn: fakeFetch(() => new Response('', { status: 401 })).fn });
    await expect(c.listActivities()).rejects.toThrow(/Not signed in/);
  });

  it('parseUploadResult handles variants', () => {
    expect(parseUploadResult({ detailedImportResult: { successes: [{ internalId: 3 }] } }).id).toBe(3);
    expect(parseUploadResult(null).id).toBeNull();
  });

  it('detects Zwift candidates', () => {
    expect(isZwiftCandidate({ activityId: 1, activityName: 'Zwift - X in Y' })).toBe(true);
    expect(isZwiftCandidate({ activityId: 2, activityName: 'Indoor Cycling', manufacturer: 'GARMIN' })).toBe(false);
    expect(isZwiftCandidate({ activityId: 3, activityName: 'Virtual Ride', activityType: { typeKey: 'virtual_ride' } })).toBe(true);
  });
});

describe('device detection', () => {
  it('reads a profile from a reference native Garmin file (zip or fit)', () => {
    const p = profileFromReferenceFile(zipOf(garminFit()));
    expect(p).toMatchObject({ product: 3906, serialNumber: 987654321, softwareVersion: 1500 });
    expect(() => profileFromReferenceFile(zwiftFit())).toThrow(/not recorded by a Garmin/);
  });

  it('auto-detects from a native Garmin activity, skipping Zwift rides', async () => {
    const downloads: number[] = [];
    const api = {
      async listActivities() {
        return [
          { activityId: 1, activityName: 'Zwift - A' },
          { activityId: 2, activityName: 'Indoor Cycling', manufacturer: 'GARMIN' },
        ];
      },
      async downloadOriginal(id: number) {
        downloads.push(id);
        return id === 2 ? zipOf(garminFit()) : zipOf(zwiftFit());
      },
      async listDevices() {
        return [{ unitId: 987654321, productDisplayName: 'fenix 7 Solar' }];
      },
    };
    const d = await detectDeviceFromGarmin(api);
    expect(downloads).toEqual([2]);
    expect(d.profile).toMatchObject({ product: 3906, serialNumber: 987654321, softwareVersion: 1500, label: 'fenix 7 Solar' });
  });
});

const noSleep = async () => {};

describe('replace mode and Garmin duplicate (HTTP 409)', () => {
  it('deletes the original after a duplicate, uploads the patched copy, and renames with the description fetched before delete', async () => {
    const api = mockApi({
      detail: { description: 'Fetched before delete' },
      upload: async (_b, _f, call) => {
        if (call === 1) throw duplicateError();
        return 777;
      },
    });
    const sleeps: number[] = [];
    const r = await processActivity(api, { ...activity, description: null }, TEST_PROFILE, 'replace', () => {}, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(r.status).toBe('replaced');
    expect(r.newActivityId).toBe(777);
    expect(r.deletedOriginal).toBe(true);
    expect(sleeps).toEqual([500]);
    expect(api.log).toEqual([
      'download:100',
      'detail:100',
      'upload:100_garmin.fit',
      'delete:100',
      'upload:100_garmin.fit',
      'rename:777:Zwift - Test Loop in Watopia:Fetched before delete',
    ]);
    expect(api.log.indexOf('detail:100')).toBeLessThan(api.log.indexOf('delete:100'));
  });

  it('retries once when Garmin still reports a duplicate after the original was deleted', async () => {
    const api = mockApi({
      upload: async (_b, _f, call) => {
        if (call <= 2) throw duplicateError();
        return 888;
      },
    });
    const sleeps: number[] = [];
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(r.status).toBe('replaced');
    expect(r.newActivityId).toBe(888);
    expect(sleeps).toEqual([500, 1000]);
    expect(api.log.filter((l) => l.startsWith('upload'))).toHaveLength(3);
    expect(api.log).toContain('delete:100');
    expect(api.log.at(-1)).toBe('rename:888:Zwift - Test Loop in Watopia:note');
  });

  it('restores the original FIT bytes and title when the patched upload fails after delete', async () => {
    const original = zwiftFit();
    const api = mockApi({
      source: original,
      detail: { description: 'Original notes' },
      upload: async (_b, filename, call) => {
        if (call === 1) throw duplicateError();
        if (filename.endsWith('_garmin.fit')) throw new Error('Upload failed (HTTP 500)');
        return 999;
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/automatically restored/);
    expect(r.backupBytes).toBeUndefined();
    expect(r.newActivityId).toBe(999);
    const restore = api.uploads.find((u) => u.filename === '100_original.fit');
    expect(restore).toBeTruthy();
    expect(Array.from(restore!.bytes)).toEqual(Array.from(original));
    expect(api.log).toContain('rename:999:Zwift - Test Loop in Watopia:Original notes');
  });

  it('returns the original FIT as a backup when both the patched upload and the restore fail', async () => {
    const original = zwiftFit();
    const api = mockApi({
      source: original,
      upload: async (_b, _f, call) => {
        if (call === 1) throw duplicateError();
        throw new Error('Upload failed (HTTP 500)');
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(r.backupFilename).toBe('100_original.fit');
    expect(r.backupBytes).toBeTruthy();
    expect(Array.from(r.backupBytes!)).toEqual(Array.from(original));
    expect(r.message).toMatch(/backup|saved to your computer/);
  });

  it('does not delete the original when the first upload fails for a non-duplicate reason', async () => {
    const api = mockApi({
      upload: async () => {
        throw new GarminApiError('Upload failed (HTTP 500)', 500);
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
    expect(r.backupBytes).toBeUndefined();
  });
});

describe('replace duplicate identity and keep both', () => {
  it('does not delete the original when HTTP 409 points at a different existing activity', async () => {
    const api = mockApi({
      upload: async () => {
        throw duplicateError(25514888269);
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(r.deletedOriginal).toBe(false);
    expect(r.message).toBe('A matching activity already exists on Garmin Connect (#25514888269). Original left untouched.');
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
    expect(api.uploads).toHaveLength(1);
  });

  it('does not delete the original when HTTP 409 does not identify the conflicting activity', async () => {
    const api = mockApi({
      upload: async () => {
        throw new GarminApiError('Garmin reports this activity already exists (duplicate, HTTP 409): Duplicate Activity', 409, undefined, true);
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
    expect(r.message).toMatch(/Original left untouched/);
  });

  it('deletes the original only when HTTP 409 points at the original activity, then uploads and renames', async () => {
    const api = mockApi({
      upload: async (_b, _f, call) => {
        if (call === 1) throw duplicateError(100);
        return 777;
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('replaced');
    expect(r.newActivityId).toBe(777);
    expect(api.log).toEqual([
      'download:100',
      'upload:100_garmin.fit',
      'delete:100',
      'upload:100_garmin.fit',
      'rename:777:Zwift - Test Loop in Watopia:note',
    ]);
  });

  it('rolls back by restoring the original when the patched upload fails after deleting the original', async () => {
    const api = mockApi({
      upload: async (_b, filename, call) => {
        if (call === 1) throw duplicateError(100);
        if (filename.endsWith('_garmin.fit')) throw new Error('Upload failed (HTTP 500)');
        return 999;
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'replace', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/automatically restored/);
    expect(r.newActivityId).toBe(999);
    expect(api.log).toContain('delete:100');
  });

  it('keep mode uploads and renames the patched copy without deleting the original', async () => {
    const api = mockApi();
    const r = await processActivity(api, activity, TEST_PROFILE, 'keep');
    expect(r.status).toBe('kept-both');
    expect(r.newActivityId).toBe(555);
    expect(r.deletedOriginal).toBe(false);
    expect(api.log).toEqual(['download:100', 'upload:100_garmin.fit', 'rename:555:Zwift - Test Loop in Watopia:note']);
  });

  it('keep mode leaves the original untouched on a duplicate', async () => {
    const api = mockApi({
      upload: async () => {
        throw duplicateError(100);
      },
    });
    const r = await processActivity(api, activity, TEST_PROFILE, 'keep', () => {}, { sleep: noSleep });
    expect(r.status).toBe('failed');
    expect(api.log.some((l) => l.startsWith('delete'))).toBe(false);
    expect(r.message).toMatch(/Original left untouched/);
  });

  it('snapshots existing activity ids and passes the start time into uploadFit', async () => {
    const seen: Array<{ start?: string; excluded: number[] }> = [];
    const api = mockApi();
    api.listActivities = async () => [
      { activityId: 100, activityName: 'Zwift - Test Loop in Watopia', startTimeLocal: '2026-12-20 07:15:00' },
      { activityId: 42, activityName: 'Other', startTimeLocal: '2026-12-19 07:15:00' },
    ];
    const originalUpload = api.uploadFit.bind(api);
    api.uploadFit = async (bytes, filename, lookup) => {
      seen.push({ start: lookup?.matchStartTimeLocal, excluded: [...(lookup?.excludeIds ?? [])].sort((a, b) => a - b) });
      return originalUpload(bytes, filename);
    };
    const r = await processActivity(
      api,
      { ...activity, startTimeLocal: '2026-12-20 07:15:00' },
      TEST_PROFILE,
      'keep',
    );
    expect(r.status).toBe('kept-both');
    expect(seen).toEqual([{ start: '2026-12-20 07:15:00', excluded: [42, 100] }]);
  });
});

describe('upload snapshot date window', () => {
  it('snapshots pre-existing activities on an older ride date using startDate/endDate', async () => {
    const listCalls: Array<[number, number, { startDate?: string; endDate?: string } | undefined]> = [];
    const seen: Array<{ start?: string; excluded: number[] }> = [];
    const api = mockApi();
    api.listActivities = async (start = 0, limit = 50, opts) => {
      listCalls.push([start, limit, opts]);
      return [
        { activityId: 100, activityName: 'Zwift - Test Loop in Watopia', startTimeLocal: '2026-11-29 19:38:29' },
        { activityId: 77, activityName: 'Earlier patched copy', startTimeLocal: '2026-11-29 19:38:29' },
      ];
    };
    const originalUpload = api.uploadFit.bind(api);
    api.uploadFit = async (bytes, filename, lookup) => {
      seen.push({ start: lookup?.matchStartTimeLocal, excluded: [...(lookup?.excludeIds ?? [])].sort((a, b) => a - b) });
      return originalUpload(bytes, filename);
    };
    const r = await processActivity(
      api,
      { ...activity, startTimeLocal: '2026-11-29 19:38:29' },
      TEST_PROFILE,
      'replace',
      () => {},
      { sleep: noSleep },
    );
    expect(r.status).toBe('replaced');
    expect(listCalls).toEqual([[0, 25, { startDate: '2026-11-28', endDate: '2026-11-30' }]]);
    expect(seen[0]).toEqual({ start: '2026-11-29 19:38:29', excluded: [77, 100] });
  });

  it('snapshots without a date filter when the ride has no start time', async () => {
    const listCalls: Array<unknown> = [];
    const api = mockApi();
    api.listActivities = async (_start, _limit, opts) => {
      listCalls.push(opts);
      return [];
    };
    await processActivity(api, activity, TEST_PROFILE, 'keep');
    expect(listCalls).toEqual([undefined]);
  });
});
