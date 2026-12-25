import { afterEach, describe, expect, it } from 'vitest';
import { GarminClient, GarminApiError, readCsrfToken } from '../src/garmin/api';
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
