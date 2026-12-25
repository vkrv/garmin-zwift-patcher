import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { inspectFit } from '../src/fit/inspect';
import { patchFit } from '../src/fit/patch';
import { GarminClient, isZwiftCandidate, parseUploadResult } from '../src/garmin/api';
import { processActivity, type PipelineApi } from '../src/garmin/pipeline';
import { detectDeviceFromGarmin, profileFromReferenceFile } from '../src/garmin/detect';
import { TEST_PROFILE, buildFit, recordMsg, zwiftDeviceInfo, zwiftFileId } from './helpers/synth';

const zwiftFit = () => buildFit([zwiftFileId(), zwiftDeviceInfo(), recordMsg()]);
const garminFit = () => patchFit(zwiftFit(), { product: 3906, serialNumber: 987654321, softwareVersion: 1500 }).bytes;
const zipOf = (fit: Uint8Array) => zipSync({ '123_ACTIVITY.fit': fit });

interface Calls {
  log: string[];
}

function mockApi(opts: {
  source?: Uint8Array;
  upload?: () => Promise<number>;
  rename?: () => Promise<void>;
  del?: () => Promise<void>;
} = {}): PipelineApi & Calls {
  const log: string[] = [];
  return {
    log,
    async downloadOriginal(id) {
      log.push(`download:${id}`);
      return zipOf(opts.source ?? zwiftFit());
    },
    async uploadFit() {
      log.push('upload');
      return opts.upload ? opts.upload() : 555;
    },
    async renameActivity(id, name) {
      log.push(`rename:${id}:${name}`);
      if (opts.rename) await opts.rename();
    },
    async deleteActivity(id) {
      log.push(`delete:${id}`);
      if (opts.del) await opts.del();
    },
  };
}

const activity = { activityId: 100, activityName: 'Zwift - Test Loop in Watopia', description: 'note' };

describe('pipeline safety', () => {
  it('replace mode: download → upload → rename → delete, in that order', () => {
    const api = mockApi();
    return processActivity(api, activity, TEST_PROFILE, 'replace').then((r) => {
      expect(r.status).toBe('replaced');
      expect(r.newActivityId).toBe(555);
      expect(r.deletedOriginal).toBe(true);
      expect(api.log).toEqual(['download:100', 'upload', 'rename:555:Zwift - Test Loop in Watopia', 'delete:100']);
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

  it('keep mode uploads and renames but never deletes', async () => {
    const api = mockApi();
    const r = await processActivity(api, activity, TEST_PROFILE, 'keep');
    expect(r.status).toBe('kept-both');
    expect(api.log).toEqual(['download:100', 'upload', 'rename:555:Zwift - Test Loop in Watopia']);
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
