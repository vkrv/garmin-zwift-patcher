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
  activityType?: { typeKey?: string; typeId?: number; parentTypeId?: number } | null;
  manualActivity?: boolean | null;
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
  /** True when Garmin rejected the upload because an activity with the same start time already exists. */
  readonly isDuplicate: boolean;
  /** Existing activity Garmin says the upload collided with (failures[0].internalId), when reported. */
  readonly duplicateActivityId?: number;

  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: string,
    isDuplicate?: boolean,
    duplicateActivityId?: number,
  ) {
    super(message);
    this.name = 'GarminApiError';
    this.isDuplicate = isDuplicate ?? (status === 409 || isDuplicateBody(body));
    if (typeof duplicateActivityId === 'number' && Number.isFinite(duplicateActivityId) && duplicateActivityId > 0) {
      this.duplicateActivityId = duplicateActivityId;
    }
  }
}

/** Optional hints so an asynchronous upload can be matched to the activity Garmin creates. */
export interface UploadLookup {
  /** startTimeLocal of the ride being uploaded (matched on YYYY-MM-DD HH:MM:SS). */
  matchStartTimeLocal?: string;
  /** Activity ids that already existed before this upload and must not be treated as the new copy. */
  excludeIds?: Set<number>;
  /**
   * Called once per status poll while Garmin processes an asynchronous upload.
   * `attempt` is 1-based; `elapsedMs` is the time since polling started.
   */
  onPoll?: (attempt: number, elapsedMs: number) => void;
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

  async listActivities(
    start = 0,
    limit = 50,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<ActivitySummary[]> {
    let url = `${API}/activitylist-service/activities/search/activities?start=${start}&limit=${limit}`;
    // Garmin sorts newest-first, so an older ride is only visible when the list is filtered to its dates.
    if (opts?.startDate) url += `&startDate=${encodeURIComponent(opts.startDate)}`;
    if (opts?.endDate) url += `&endDate=${encodeURIComponent(opts.endDate)}`;
    const res = await this.request(url);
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
  async uploadFit(bytes: Uint8Array, filename: string, lookup?: UploadLookup): Promise<number> {
    const form = new FormData();
    const blob = new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
    form.append('file', blob, filename);
    const res = await this.request(`${API}/upload-service/upload/.fit`, { method: 'POST', body: form });
    if (res.status === 409) {
      const text = await res.text();
      const detail = garminFailureContent(text);
      let duplicateActivityId: number | undefined;
      try {
        duplicateActivityId = parseUploadResult(text ? JSON.parse(text) : null).duplicateActivityId ?? undefined;
      } catch {
        duplicateActivityId = undefined;
      }
      throw new GarminApiError(
        `Garmin reports this activity already exists (duplicate, HTTP 409)${detail ? `: ${detail}` : ''}`,
        409,
        text,
        true,
        duplicateActivityId,
      );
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
    if (parsed.failure) {
      throw new GarminApiError(
        `Upload rejected by Garmin: ${parsed.failure}`,
        res.status,
        text,
        parsed.duplicate || res.status === 409,
        parsed.duplicateActivityId ?? undefined,
      );
    }
    if (parsed.id) return parsed.id;
    if (parsed.uploadId) {
      const id = await this.pollUpload(parsed.uploadId, parsed.creationDateMs, lookup);
      if (id) return id;
    }
    throw new GarminApiError('Upload finished but Garmin did not return a new activity id', res.status, text);
  }

  private async pollUpload(
    uploadId: number | string,
    creationDateMs?: number | null,
    lookup?: UploadLookup,
  ): Promise<number | null> {
    const hasCreation = typeof creationDateMs === 'number' && Number.isFinite(creationDateMs) && creationDateMs > 0;
    // Live Garmin Connect: status/{uploadId} returns HTTP 404. The working URL includes the upload creation time.
    const statusPath = hasCreation
      ? `${API}/upload-service/upload/status/${creationDateMs}/${uploadId}`
      : `${API}/upload-service/upload/status/${uploadId}`;
    let statusDead = false;
    const canMatch = Boolean(normalizeStartTime(lookup?.matchStartTimeLocal));
    const pollStarted = Date.now();

    for (let i = 0; i < this.pollAttempts; i++) {
      if (lookup?.onPoll) {
        try {
          lookup.onPoll(i + 1, Date.now() - pollStarted);
        } catch {
          /* progress reporting must never break an upload */
        }
      }
      await this.sleep(this.pollInterval);

      if (!statusDead) {
        const res = await this.request(statusPath);
        if (res.status === 404) {
          statusDead = true;
        } else {
          const text = await res.text();
          let data: unknown = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = null;
          }
          const parsed = parseUploadResult(data);
          if (parsed.failure) {
            throw new GarminApiError(
              `Upload rejected by Garmin: ${parsed.failure}`,
              res.status,
              text,
              parsed.duplicate || res.status === 409,
              parsed.duplicateActivityId ?? undefined,
            );
          }
          if (parsed.id) return parsed.id;
        }
      }

      // Status URL missing/404, or still empty after a couple of ticks: look for the new activity in the list.
      if (canMatch && (statusDead || i >= 2)) {
        const found = await this.findUploadedActivity(lookup!);
        if (found) return found;
      }

      if (statusDead && !canMatch) return null;
    }
    return null;
  }

  private async findUploadedActivity(lookup: UploadLookup): Promise<number | null> {
    const want = normalizeStartTime(lookup.matchStartTimeLocal);
    if (!want) return null;
    try {
      const window = dateWindowForStartTime(lookup.matchStartTimeLocal ?? '') ?? undefined;
      const list = await this.listActivities(0, 25, window);
      const matches: number[] = [];
      for (const a of list) {
        const id = Number(a.activityId);
        if (!Number.isFinite(id) || id <= 0) continue;
        if (lookup.excludeIds?.has(id)) continue;
        if (normalizeStartTime(a.startTimeLocal) !== want) continue;
        matches.push(id);
      }
      if (!matches.length) return null;
      return Math.max(...matches);
    } catch {
      return null;
    }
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

export function parseUploadResult(data: unknown): {
  id: number | null;
  uploadId: number | string | null;
  failure: string | null;
  duplicate: boolean;
  creationDateMs: number | null;
  duplicateActivityId: number | null;
} {
  const out = {
    id: null as number | null,
    uploadId: null as number | string | null,
    failure: null as string | null,
    duplicate: false,
    creationDateMs: null as number | null,
    duplicateActivityId: null as number | null,
  };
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
    const messages = Array.isArray(f.messages) ? (f.messages as Array<Record<string, unknown>>) : [];
    const msgs = messages.map((m) => String(m.content ?? m.code ?? '')).filter(Boolean);
    out.failure = msgs.join('; ') || 'unknown error';
    out.duplicate = messages.some((m) => isDuplicateMessage(m)) || isDuplicateMessage(f);
    const dupId = Number(f.internalId ?? f.activityId);
    if (Number.isFinite(dupId) && dupId > 0) out.duplicateActivityId = dupId;
  }
  const up = detail.uploadId ?? root.uploadId;
  if (typeof up === 'number' || typeof up === 'string') out.uploadId = up;
  const created = detail.creationDate ?? root.creationDate;
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) {
    out.creationDateMs = created;
  } else if (typeof created === 'string' && created.trim()) {
    const ms = Date.parse(created);
    if (Number.isFinite(ms)) out.creationDateMs = ms;
  }
  return out;
}

/**
 * Date window (YYYY-MM-DD) around a ride's startTimeLocal ("YYYY-MM-DD HH:MM:SS" or ISO),
 * widened by one day on each side so UTC/local timezone boundaries cannot hide the ride.
 * Returns null when the value does not start with a valid calendar date.
 */
export function dateWindowForStartTime(
  startTimeLocal: string | undefined | null,
): { startDate: string; endDate: string } | null {
  if (startTimeLocal === undefined || startTimeLocal === null) return null;
  const m = String(startTimeLocal).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T]|$)/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const day = Date.UTC(y, mo - 1, d);
  const check = new Date(day);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const oneDay = 24 * 60 * 60 * 1000;
  return { startDate: fmt(day - oneDay), endDate: fmt(day + oneDay) };
}

/** Compare start times on YYYY-MM-DD HH:MM:SS, ignoring milliseconds and a trailing timezone. */
export function normalizeStartTime(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const t = String(value).trim().replace('T', ' ');
  if (!t) return null;
  return t.length >= 19 ? t.slice(0, 19) : t;
}

/** Garmin failure code 202 / "Duplicate Activity" means an activity with the same start time already exists. */
function isDuplicateMessage(m: Record<string, unknown>): boolean {
  const code = m.code;
  if (code === 202 || code === '202') return true;
  const content = String(m.content ?? '');
  return /duplicate activity/i.test(content);
}

function failureMessages(data: unknown): Array<Record<string, unknown>> {
  if (!data || typeof data !== 'object') return [];
  const root = data as Record<string, unknown>;
  const detail = (root.detailedImportResult ?? root) as Record<string, unknown>;
  const failures = Array.isArray(detail.failures) ? (detail.failures as Array<Record<string, unknown>>) : [];
  const out: Array<Record<string, unknown>> = [];
  for (const f of failures) {
    if (Array.isArray(f.messages)) out.push(...(f.messages as Array<Record<string, unknown>>));
    else out.push(f);
  }
  return out;
}

/** Human-readable Garmin failure text, preferring detailedImportResult.failures[0].messages[0].content. */
export function garminFailureContent(text: string | undefined): string | null {
  if (!text) return null;
  try {
    const data = JSON.parse(text) as unknown;
    const msgs = failureMessages(data);
    const first = msgs[0];
    const content = first ? String(first.content ?? '').trim() : '';
    if (content) return content.slice(0, 200);
    if (data && typeof data === 'object') {
      const root = data as Record<string, unknown>;
      for (const key of ['message', 'error', 'errorMessage']) {
        const v = root[key];
        if (typeof v === 'string' && v.trim() && !v.trim().startsWith('{')) return v.trim().slice(0, 200);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isDuplicateBody(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const data = JSON.parse(body) as unknown;
    if (failureMessages(data).some((m) => isDuplicateMessage(m))) return true;
    return parseUploadResult(data).duplicate;
  } catch {
    return /duplicate activity/i.test(body);
  }
}

function summarize(text: string): string {
  const detail = garminFailureContent(text);
  if (detail) return `: ${detail}`;
  const trimmed = text.trim();
  // Never dump raw JSON into a user-facing error.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return '';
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
