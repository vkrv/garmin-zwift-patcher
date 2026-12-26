import { afterEach, describe, expect, it } from 'vitest';
import { GarminClient, GarminApiError, dateWindowForStartTime, parseUploadResult, readCsrfToken } from '../src/garmin/api';
import { DEFAULT_SETTINGS, loadSettings } from '../src/shared/settings';

type Call = { url: string; init: RequestInit; headers: Record<string, string> };

function stubDocument(opts: { meta?: string | null; cookie?: string }) {
  (globalThis as unknown as { document?: unknown }).document = {
    cookie: opts.cookie ?? '',
    querySelector(sel: string) {
      if (sel === 'meta[name="csrf-token"]' && opts.meta !== undefined && opts.meta !== null) {
        return { getAttribute: (n: string) => (n === 'content' ? opts.meta : null) };
      }
      return null;
    },
  };
}

afterEach(() => {
  delete (globalThis as unknown as { document?: unknown }).document;
});

function recordingFetch(status = 200, body = '[]') {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init, headers: (init.headers ?? {}) as Record<string, string> });
    return new Response(status === 204 ? null : body, { status });
  };
  return { calls, fetchFn };
}

describe('Garmin Connect CSRF token', () => {
  it('reads connect-csrf-token from <meta name="csrf-token">', () => {
    stubDocument({ meta: '  meta-token-123  ' });
    expect(readCsrfToken()).toBe('meta-token-123');
  });

  it('prefers the meta tag over cookies', () => {
    stubDocument({ meta: 'from-meta', cookie: 'connect-csrf-token=from-cookie' });
    expect(readCsrfToken()).toBe('from-meta');
  });

  it('falls back to cookies when the meta tag is missing or empty', () => {
    stubDocument({ cookie: 'a=1; connect-csrf-token=cookie-token; b=2' });
    expect(readCsrfToken()).toBe('cookie-token');
    stubDocument({ meta: '   ', cookie: 'CSRF-TOKEN=legacy-token' });
    expect(readCsrfToken()).toBe('legacy-token');
    stubDocument({});
    expect(readCsrfToken()).toBeNull();
  });

  it('sends the meta CSRF token plus NK: NT and X-Requested-With on every method', async () => {
    stubDocument({ meta: 'meta-token-abc' });
    const { calls, fetchFn } = recordingFetch(200, '{"activityId": 1, "activityName": "x"}');
    const client = new GarminClient({ fetchFn, sleep: async () => {} });
    await client.listActivities();
    await client.getActivity(1);
    await client.downloadOriginal(1);
    await client.renameActivity(1, 'New name');
    await client.deleteActivity(1);
    await client.listDevices();
    // upload
    const up = recordingFetch(200, JSON.stringify({ detailedImportResult: { successes: [{ internalId: 77 }] } }));
    const uploader = new GarminClient({ fetchFn: up.fetchFn });
    expect(await uploader.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit')).toBe(77);

    const methods = [...calls.map((c) => String(c.init.method ?? 'GET')), ...up.calls.map((c) => String(c.init.method ?? 'GET'))];
    expect(methods).toEqual(expect.arrayContaining(['GET', 'PUT', 'DELETE', 'POST']));
    for (const c of [...calls, ...up.calls]) {
      expect(c.url.startsWith('/gc-api/')).toBe(true);
      expect(c.headers['connect-csrf-token']).toBe('meta-token-abc');
      expect(c.headers['NK']).toBe('NT');
      expect(c.headers['X-Requested-With']).toBe('XMLHttpRequest');
      expect(c.init.credentials).toBe('include');
    }
  });

  it('still sends NK and X-Requested-With when no CSRF token exists', async () => {
    stubDocument({});
    const { calls, fetchFn } = recordingFetch();
    await new GarminClient({ fetchFn }).listActivities();
    expect(calls[0].headers['NK']).toBe('NT');
    expect(calls[0].headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(calls[0].headers['connect-csrf-token']).toBeUndefined();
  });
});

describe('Garmin Connect auth error messages', () => {
  async function errorFor(status: number): Promise<GarminApiError> {
    const { fetchFn } = recordingFetch(status, '');
    try {
      await new GarminClient({ fetchFn }).listActivities();
    } catch (e) {
      return e as GarminApiError;
    }
    throw new Error('expected failure');
  }

  it('reports HTTP 401 as not signed in', async () => {
    stubDocument({ meta: 'tok' });
    const e = await errorFor(401);
    expect(e).toBeInstanceOf(GarminApiError);
    expect(e.status).toBe(401);
    expect(e.message).toBe('Not signed in to Garmin Connect (HTTP 401). Sign in and try again.');
  });

  it('reports HTTP 403 with a missing-CSRF hint when no token was found', async () => {
    stubDocument({});
    const e = await errorFor(403);
    expect(e.status).toBe(403);
    expect(e.message).toBe('Garmin Connect rejected the request (HTTP 403 — missing CSRF token). Reload connect.garmin.com and try again.');
  });

  it('reports HTTP 403 differently when a CSRF token was sent', async () => {
    stubDocument({ meta: 'tok' });
    const e = await errorFor(403);
    expect(e.status).toBe(403);
    expect(e.message).toBe('Garmin Connect rejected the request (HTTP 403). Reload the page or sign in again.');
    expect(e.message).not.toMatch(/Not signed in/);
  });

  it('includes the real HTTP status on other failures', async () => {
    stubDocument({ meta: 'tok' });
    const e = await errorFor(500);
    expect(e.status).toBe(500);
    expect(e.message).toContain('HTTP 500');
  });
});

describe('default settings', () => {
  it("defaults the patch mode to 'download' (safe: never deletes rides)", async () => {
    expect(DEFAULT_SETTINGS.mode).toBe('download');
    expect((await loadSettings()).mode).toBe('download');
  });
});

describe('GarminApiError duplicate detection and clean messages', () => {
  const dupBody = JSON.stringify({
    detailedImportResult: {
      uploadId: 1,
      successes: [],
      failures: [{ messages: [{ code: 202, content: 'Duplicate Activity' }] }],
    },
  });

  it('marks HTTP 409 as a duplicate and uses Garmin failure content instead of raw JSON', async () => {
    const c = new GarminClient({ fetchFn: async () => new Response(dupBody, { status: 409 }) });
    try {
      await c.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit');
      throw new Error('expected duplicate');
    } catch (e) {
      const err = e as GarminApiError;
      expect(err).toBeInstanceOf(GarminApiError);
      expect(err.status).toBe(409);
      expect(err.isDuplicate).toBe(true);
      expect(err.message).toContain('Duplicate Activity');
      expect(err.message).not.toContain('detailedImportResult');
      expect(err.message).not.toContain('{');
    }
  });

  it('marks Garmin failure code 202 / Duplicate Activity as a duplicate even without HTTP 409', async () => {
    const c = new GarminClient({ fetchFn: async () => new Response(dupBody, { status: 200 }) });
    try {
      await c.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit');
      throw new Error('expected duplicate');
    } catch (e) {
      const err = e as GarminApiError;
      expect(err).toBeInstanceOf(GarminApiError);
      expect(err.isDuplicate).toBe(true);
      expect(err.message).toContain('Duplicate Activity');
      expect(err.message).not.toContain('detailedImportResult');
    }
  });

  it('does not append raw JSON when Garmin returns an unstructured JSON error', async () => {
    const c = new GarminClient({
      fetchFn: async () => new Response(JSON.stringify({ detailedImportResult: { failures: [] }, noise: 'x'.repeat(40) }), { status: 500 }),
    });
    try {
      await c.listActivities();
      throw new Error('expected failure');
    } catch (e) {
      const err = e as GarminApiError;
      expect(err.message).toContain('HTTP 500');
      expect(err.message).not.toContain('detailedImportResult');
      expect(err.message).not.toContain('{');
      expect(err.isDuplicate).toBe(false);
    }
  });
});

describe('stored patch mode migration', () => {
  it("keeps a previously stored 'keep' mode", async () => {
    (globalThis as unknown as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          async get() {
            return { 'gzp.settings.v1': { profile: null, mode: 'keep' } };
          },
          async set() {},
        },
      },
    };
    try {
      const { loadSettings } = await import('../src/shared/settings');
      expect((await loadSettings()).mode).toBe('keep');
    } finally {
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
    }
  });
});

describe('asynchronous upload status and duplicate activity id', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const creationDate = '2026-12-26 20:42:12.345 GMT';
  const creationDateMs = Date.parse(creationDate);
  const uploadId = 520290770474;

  it('polls /upload/status/{creationDateMs}/{uploadId} after HTTP 202 and returns internalId', async () => {
    const calls: string[] = [];
    const c = new GarminClient({
      sleep: async () => {},
      fetchFn: async (url) => {
        calls.push(url);
        if (url.includes('/upload/status/')) {
          return json({ detailedImportResult: { successes: [{ internalId: 4242 }], failures: [] } });
        }
        return json(
          {
            detailedImportResult: {
              uploadId,
              creationDate,
              successes: [],
              failures: [],
            },
          },
          202,
        );
      },
    });
    expect(await c.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit')).toBe(4242);
    expect(calls.some((u) => u === `/gc-api/upload-service/upload/status/${creationDateMs}/${uploadId}`)).toBe(true);
    expect(calls.some((u) => u === `/gc-api/upload-service/upload/status/${uploadId}`)).toBe(false);
  });

  it('falls back to listActivities when the status endpoint returns 404', async () => {
    const calls: string[] = [];
    const c = new GarminClient({
      sleep: async () => {},
      fetchFn: async (url) => {
        calls.push(url);
        if (url.includes('/upload/status/')) return new Response('', { status: 404 });
        if (url.includes('/activitylist-service/')) {
          return json([
            { activityId: 100, activityName: 'Zwift - Test', startTimeLocal: '2026-12-20 07:15:00.0' },
            { activityId: 555, activityName: 'Zwift - Test', startTimeLocal: '2026-12-20 07:15:00.123' },
            { activityId: 9, activityName: 'Other', startTimeLocal: '2026-12-21 08:00:00' },
          ]);
        }
        return json(
          { detailedImportResult: { uploadId, creationDate, successes: [], failures: [] } },
          202,
        );
      },
    });
    const id = await c.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit', {
      matchStartTimeLocal: '2026-12-20 07:15:00',
      excludeIds: new Set([100]),
    });
    expect(id).toBe(555);
    expect(calls.filter((u) => u.includes('/upload/status/'))).toHaveLength(1);
    expect(calls.some((u) => u.includes('limit=25'))).toBe(true);
  });

  it('checks listActivities after a couple of empty status responses', async () => {
    let statusCalls = 0;
    const c = new GarminClient({
      sleep: async () => {},
      fetchFn: async (url) => {
        if (url.includes('/upload/status/')) {
          statusCalls++;
          return json({ detailedImportResult: { successes: [], failures: [] } });
        }
        if (url.includes('/activitylist-service/')) {
          return json([{ activityId: 777, activityName: 'Patched', startTimeLocal: '2026-12-20 07:15:00' }]);
        }
        return json({ detailedImportResult: { uploadId, creationDate, successes: [], failures: [] } }, 202);
      },
    });
    expect(
      await c.uploadFit(new Uint8Array([1]), 'a.fit', {
        matchStartTimeLocal: '2026-12-20T07:15:00.000',
        excludeIds: new Set([100]),
      }),
    ).toBe(777);
    expect(statusCalls).toBeGreaterThanOrEqual(3);
  });

  it('extracts duplicateActivityId from HTTP 409 failures[0].internalId', async () => {
    const body = {
      detailedImportResult: {
        uploadId: 1,
        successes: [],
        failures: [{ internalId: 25514888269, messages: [{ code: 202, content: 'Duplicate Activity' }] }],
      },
    };
    const c = new GarminClient({ fetchFn: async () => json(body, 409) });
    try {
      await c.uploadFit(new Uint8Array([1]), 'a.fit');
      throw new Error('expected duplicate');
    } catch (e) {
      const err = e as GarminApiError;
      expect(err).toBeInstanceOf(GarminApiError);
      expect(err.isDuplicate).toBe(true);
      expect(err.duplicateActivityId).toBe(25514888269);
      expect(err.message).not.toContain('{');
    }
  });
});

describe('date-range activity list fallback for older rides', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const creationDate = '2026-12-26 20:42:12.345 GMT';
  const uploadId = 520290770474;

  it('dateWindowForStartTime returns the ride date ±1 day across month and year boundaries', () => {
    expect(dateWindowForStartTime('2026-11-29 19:38:29')).toEqual({ startDate: '2026-11-28', endDate: '2026-11-30' });
    expect(dateWindowForStartTime('2026-11-29T19:38:29.0')).toEqual({ startDate: '2026-11-28', endDate: '2026-11-30' });
    expect(dateWindowForStartTime('2026-12-01 00:10:00')).toEqual({ startDate: '2026-11-30', endDate: '2026-12-02' });
    expect(dateWindowForStartTime('2026-01-01 08:00:00')).toEqual({ startDate: '2025-12-31', endDate: '2026-01-02' });
    expect(dateWindowForStartTime('2024-02-29 08:00:00')).toEqual({ startDate: '2024-02-28', endDate: '2024-03-01' });
    expect(dateWindowForStartTime('')).toBeNull();
    expect(dateWindowForStartTime(undefined)).toBeNull();
    expect(dateWindowForStartTime('not a date')).toBeNull();
    expect(dateWindowForStartTime('2026-02-30 08:00:00')).toBeNull();
  });

  it('listActivities appends startDate and endDate only when provided', async () => {
    const urls: string[] = [];
    const c = new GarminClient({
      fetchFn: async (url) => {
        urls.push(url);
        return json([]);
      },
    });
    await c.listActivities(0, 25);
    await c.listActivities(0, 25, { startDate: '2026-11-28', endDate: '2026-11-30' });
    expect(urls[0]).toBe('/gc-api/activitylist-service/activities/search/activities?start=0&limit=25');
    expect(urls[1]).toBe(
      '/gc-api/activitylist-service/activities/search/activities?start=0&limit=25&startDate=2026-11-28&endDate=2026-11-30',
    );
  });

  it('parses Garmin creationDate "YYYY-MM-DD HH:MM:SS.mmm GMT" into epoch ms', () => {
    const parsed = parseUploadResult({ detailedImportResult: { uploadId, creationDate, successes: [], failures: [] } });
    expect(parsed.uploadId).toBe(uploadId);
    expect(parsed.creationDateMs).toBe(Date.UTC(2026, 11, 26, 20, 42, 12, 345));
  });

  it('finds an older uploaded ride by filtering the activity list to its date window', async () => {
    const listUrls: string[] = [];
    const c = new GarminClient({
      sleep: async () => {},
      fetchFn: async (url) => {
        if (url.includes('/upload/status/')) return new Response('', { status: 404 });
        if (url.includes('/activitylist-service/')) {
          listUrls.push(url);
          // Unfiltered list only contains the newest activities; the Nov 29 ride is only returned when filtered.
          if (!url.includes('startDate=')) {
            return json([{ activityId: 900, activityName: 'Recent', startTimeLocal: '2026-12-25 07:00:00' }]);
          }
          return json([
            { activityId: 100, activityName: 'Zwift - Old', startTimeLocal: '2026-11-29 19:38:29' },
            { activityId: 556, activityName: 'Zwift - Old', startTimeLocal: '2026-11-29 19:38:29.0' },
          ]);
        }
        return json({ detailedImportResult: { uploadId, creationDate, successes: [], failures: [] } }, 202);
      },
    });
    const id = await c.uploadFit(new Uint8Array([1, 2, 3]), 'a.fit', {
      matchStartTimeLocal: '2026-11-29 19:38:29',
      excludeIds: new Set([100]),
    });
    expect(id).toBe(556);
    expect(listUrls.length).toBeGreaterThan(0);
    for (const u of listUrls) {
      expect(u).toContain('limit=25');
      expect(u).toContain('startDate=2026-11-28');
      expect(u).toContain('endDate=2026-11-30');
    }
  });
});
