/**
 * Minimal Garmin Connect client that runs inside a signed-in connect.garmin.com tab.
 * All requests are same-origin and use the browser's existing session cookies;
 * nothing is sent anywhere except connect.garmin.com.
 */

export interface ActivitySummary {
  activityId: number;
  activityName: string;
  description?: string | null;
  startTimeLocal?: string;
  distance?: number;
  duration?: number;
  activityType?: { typeKey?: string; typeId?: number } | null;
  manufacturer?: string | null;
  deviceId?: number | null;
  [key: string]: unknown;
}

export interface RegisteredDevice {
  deviceId?: number;
  productDisplayName?: string;
  displayName?: string;
  product?: number;
  unitId?: number;
  [key: string]: unknown;
}

export class GarminApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'GarminApiError';
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GarminClientOptions {
  baseUrl?: string;
  fetchFn?: FetchLike;
  /** Delay function used for polling (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  uploadPollAttempts?: number;
  uploadPollIntervalMs?: number;
}

const API = '/gc-api';

export class GarminClient {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollAttempts: number;
  private readonly pollInterval: number;

  constructor(opts: GarminClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? '';
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollAttempts = opts.uploadPollAttempts ?? 15;
    this.pollInterval = opts.uploadPollIntervalMs ?? 1500;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      ...extra,
    };
    // Garmin Connect requires these on every /gc-api request (GET, POST, PUT, DELETE).
    h['NK'] = 'NT';
    h['X-Requested-With'] = 'XMLHttpRequest';
    const csrf = readCsrfToken();
    if (csrf) h['connect-csrf-token'] = csrf;
    else delete h['connect-csrf-token'];
    return h;
  }

  private async request(path: string, init: RequestInit = {}, extraHeaders: Record<string, string> = {}): Promise<Response> {
    const res = await this.fetchFn(this.baseUrl + path, {
      credentials: 'include',
      ...init,
      headers: { ...((init.headers as Record<string, string>) ?? {}), ...this.headers(extraHeaders) },
    });
    if (res.status === 401) {
      throw new GarminApiError('Not signed in to Garmin Connect (HTTP 401). Sign in and try again.', 401);
    }
    if (res.status === 403) {
      throw new GarminApiError(
        readCsrfToken()
          ? 'Garmin Connect rejected the request (HTTP 403). Reload the page or sign in again.'
          : 'Garmin Connect rejected the request (HTTP 403 — missing CSRF token). Reload connect.garmin.com and try again.',
        403,
      );
    }
    return res;
  }

  private async json<T>(res: Response, what: string): Promise<T> {
    const text = await res.text();
    if (!res.ok) throw new GarminApiError(`${what} failed (HTTP ${res.status})${summarize(text)}`, res.status, text);
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GarminApiError(`${what}: unexpected non-JSON response`, res.status, text.slice(0, 300));
    }
  }

  async listActivities(start = 0, limit = 50): Promise<ActivitySummary[]> {
    const res = await this.request(`${API}/activitylist-service/activities/search/activities?start=${start}&limit=${limit}`);
    const data = await this.json<unknown>(res, 'Listing activities');
    if (Array.isArray(data)) return data as ActivitySummary[];
    if (data && typeof data === 'object' && Array.isArray((data as { activityList?: unknown }).activityList)) {
      return (data as { activityList: ActivitySummary[] }).activityList;
    }
    return [];
  }

  async getActivity(id: number): Promise<ActivitySummary> {
    const res = await this.request(`${API}/activity-service/activity/${id}`);
    return this.json<ActivitySummary>(res, `Loading activity ${id}`);
  }

  /** Download the original uploaded file (usually a ZIP containing one .fit). */
  async downloadOriginal(id: number): Promise<Uint8Array> {
    const res = await this.request(`${API}/download-service/files/activity/${id}`, {}, { Accept: '*/*' });
    if (!res.ok) throw new GarminApiError(`Downloading activity ${id} failed (HTTP ${res.status})`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Upload a .fit file. Returns the new activity id. */
  async uploadFit(bytes: Uint8Array, filename: string): Promise<number> {
    const form = new FormData();
    const blob = new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
    form.append('file', blob, filename);
    const res = await this.request(`${API}/upload-service/upload/.fit`, { method: 'POST', body: form });
    if (res.status === 409) {
      const text = await res.text();
      throw new GarminApiError(`Garmin reports this activity already exists (duplicate, HTTP 409)${summarize(text)}`, 409, text);
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok && res.status !== 202) {
      throw new GarminApiError(`Upload failed (HTTP ${res.status})${summarize(text)}`, res.status, text);
    }
    const parsed = parseUploadResult(data);
    if (parsed.failure) throw new GarminApiError(`Upload rejected by Garmin: ${parsed.failure}`, res.status, text);
    if (parsed.id) return parsed.id;
    if (parsed.uploadId) {
      const id = await this.pollUpload(parsed.uploadId);
      if (id) return id;
    }
    throw new GarminApiError('Upload finished but Garmin did not return a new activity id', res.status, text);
  }

  private async pollUpload(uploadId: number | string): Promise<number | null> {
    for (let i = 0; i < this.pollAttempts; i++) {
      await this.sleep(this.pollInterval);
      const res = await this.request(`${API}/upload-service/upload/status/${uploadId}`);
      if (res.status === 404) continue;
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      const parsed = parseUploadResult(data);
      if (parsed.failure) throw new GarminApiError(`Upload rejected by Garmin: ${parsed.failure}`, res.status, text);
      if (parsed.id) return parsed.id;
    }
    return null;
  }

  /** Set the activity name (and optionally description) with a partial update. */
  async renameActivity(id: number, activityName: string, description?: string | null): Promise<void> {
    const body: Record<string, unknown> = { activityId: id, activityName };
    if (description !== undefined && description !== null && description !== '') body.description = description;
    const res = await this.request(
      `${API}/activity-service/activity/${id}`,
      { method: 'PUT', body: JSON.stringify(body) },
      { 'Content-Type': 'application/json' },
    );
    if (!res.ok) {
      const text = await res.text();
      throw new GarminApiError(`Renaming activity ${id} failed (HTTP ${res.status})${summarize(text)}`, res.status, text);
    }
  }

  async deleteActivity(id: number): Promise<void> {
    const res = await this.request(`${API}/activity-service/activity/${id}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 204) {
      const text = await res.text();
      throw new GarminApiError(`Deleting activity ${id} failed (HTTP ${res.status})${summarize(text)}`, res.status, text);
    }
  }

  async listDevices(): Promise<RegisteredDevice[]> {
    const res = await this.request(`${API}/device-service/deviceregistration/devices`);
    const data = await this.json<unknown>(res, 'Listing devices');
    return Array.isArray(data) ? (data as RegisteredDevice[]) : [];
  }
}

export function parseUploadResult(data: unknown): { id: number | null; uploadId: number | string | null; failure: string | null } {
  const out = { id: null as number | null, uploadId: null as number | string | null, failure: null as string | null };
  if (!data || typeof data !== 'object') return out;
  const root = data as Record<string, unknown>;
  const detail = (root.detailedImportResult ?? root) as Record<string, unknown>;
  const successes = Array.isArray(detail.successes) ? (detail.successes as Array<Record<string, unknown>>) : [];
  const failures = Array.isArray(detail.failures) ? (detail.failures as Array<Record<string, unknown>>) : [];
  for (const s of successes) {
    const id = Number(s.internalId ?? s.activityId);
    if (Number.isFinite(id) && id > 0) {
      out.id = id;
      break;
    }
  }
  if (!out.id) {
    const id = Number(root.activityId ?? detail.activityId);
    if (Number.isFinite(id) && id > 0) out.id = id;
  }
  if (failures.length) {
    const f = failures[0];
    const msgs = Array.isArray(f.messages) ? (f.messages as Array<Record<string, unknown>>).map((m) => String(m.content ?? m.code ?? '')).filter(Boolean) : [];
    out.failure = msgs.join('; ') || 'unknown error';
  }
  const up = detail.uploadId ?? root.uploadId;
  if (typeof up === 'number' || typeof up === 'string') out.uploadId = up;
  return out;
}

function summarize(text: string): string {
  const t = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? `: ${t.slice(0, 160)}` : '';
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]) || null;
  } catch {
    return m[1] || null;
  }
}

/**
 * Garmin Connect keeps its CSRF token in <meta name="csrf-token"> in document.head
 * (not in cookies). Read it from the meta tag first, then fall back to cookies.
 */
export function readCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content')?.trim();
    if (meta) return meta;
  } catch {
    /* no DOM query support */
  }
  return readCookie('connect-csrf-token') ?? readCookie('CSRF-TOKEN');
}

/** Heuristic: is this activity list entry a Zwift / virtual ride candidate? */
export function isZwiftCandidate(a: ActivitySummary): boolean {
  const name = String(a.activityName ?? '');
  const manufacturer = String(a.manufacturer ?? '').toUpperCase();
  const typeKey = String(a.activityType?.typeKey ?? '');
  if (manufacturer === 'GARMIN') return false;
  if (/zwift/i.test(name)) return true;
  if (manufacturer === 'ZWIFT') return true;
  if (typeKey === 'virtual_ride' && manufacturer !== 'GARMIN') return true;
  return false;
}
