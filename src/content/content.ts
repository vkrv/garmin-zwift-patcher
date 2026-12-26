import { GarminClient, isZwiftCandidate, type ActivitySummary } from '../garmin/api';
import { detectDeviceFromGarmin } from '../garmin/detect';
import { processActivity, type PatchMode, type PipelineProgress, type PipelineResult } from '../garmin/pipeline';
import { describeProfile, loadSettings, onSettingsChanged, saveSettings, type Settings } from '../shared/settings';
import { downloadBytes, el, formatDistance, formatDuration, setChildren, setStatus } from '../shared/dom';
import type { ContentRequest, ContentResponse, SerializedResult } from '../shared/messages';
import { finalStatusLabel, isBadStatus, summaryLabel, type RunProgress } from '../shared/progress';

const client = new GarminClient();
let settings: Settings;
let recentCache: ActivitySummary[] = [];

const HOST_ID = 'gzp-host';

// ---------------- data helpers ----------------

async function listCandidates(limit: number): Promise<ActivitySummary[]> {
  const all = await client.listActivities(0, limit);
  recentCache = all;
  return all.filter(isZwiftCandidate);
}

const detailCache = new Map<number, Promise<ActivitySummary>>();

/** Load one activity's metadata once (cached per page session), normalising the detail-endpoint shape. */
function findActivity(id: number): Promise<ActivitySummary> {
  const cached = recentCache.find((a) => Number(a.activityId) === id);
  if (cached) return Promise.resolve(cached);
  let pending = detailCache.get(id);
  if (!pending) {
    pending = loadActivity(id).catch((e) => {
      detailCache.delete(id);
      throw e;
    });
    detailCache.set(id, pending);
  }
  return pending;
}

async function loadActivity(id: number): Promise<ActivitySummary> {
  let detailError: unknown = null;
  try {
    const detail = await client.getActivity(id);
    const d = detail as Record<string, unknown>;
    const meta = (d.metadataDTO ?? {}) as Record<string, unknown>;
    return {
      ...detail,
      activityId: id,
      activityName: String(detail.activityName ?? ''),
      description: (detail.description as string | null | undefined) ?? null,
      activityType: (d.activityTypeDTO as ActivitySummary['activityType']) ?? detail.activityType ?? null,
      manufacturer: detail.manufacturer ?? (meta.manufacturer as string | null | undefined) ?? null,
    };
  } catch (e) {
    detailError = e;
  }
  try {
    const list = await client.listActivities(0, 100);
    recentCache = list;
    const found = list.find((a) => Number(a.activityId) === id);
    if (found) return found;
  } catch {
    /* report the original detail error below */
  }
  if (detailError) throw detailError;
  throw new Error(`Activity ${id} not found`);
}

/** True when Garmin Connect reports the activity as recorded by a Garmin device. */
function isNativeGarminActivity(a: ActivitySummary): boolean {
  return String(a.manufacturer ?? '').toUpperCase() === 'GARMIN';
}

function serialize(r: PipelineResult): SerializedResult {
  const { patchedBytes, backupBytes, ...rest } = r;
  const out: SerializedResult = { ...rest };
  if (patchedBytes) out.patchedBytes = Array.from(patchedBytes);
  if (backupBytes) out.backupBytes = Array.from(backupBytes);
  return out;
}

interface RunHooks {
  /** A pipeline step started for ride `index` (1-based) of `total`. */
  onStep?: (p: PipelineProgress, index: number, total: number, activity: ActivitySummary) => void;
  /** Ride `index` (1-based) of `total` finished. */
  onResult?: (r: PipelineResult, index: number, total: number) => void;
}

async function runMany(acts: ActivitySummary[], mode: PatchMode, hooks: RunHooks = {}): Promise<PipelineResult[]> {
  if (!settings.profile) throw new Error('No target device configured. Open the extension popup → Device Setup.');
  const out: PipelineResult[] = [];
  const total = acts.length;
  for (let i = 0; i < total; i++) {
    const a = acts[i];
    const r = await processActivity(client, a, settings.profile, mode, (p) => hooks.onStep?.(p, i + 1, total, a));
    if (r.patchedBytes && r.patchedFilename) downloadBytes(r.patchedBytes, r.patchedFilename);
    if (r.backupBytes && r.backupFilename) downloadBytes(r.backupBytes, r.backupFilename);
    out.push(r);
    hooks.onResult?.(r, i + 1, total);
  }
  return out;
}

// ---------------- live per-ride status rows (in-page panel) ----------------

type RowKind = 'working' | 'ok' | 'error' | 'warn';

/** Status element under each ride shown in the currently open panel, keyed by activity id. */
let panelRideRows = new Map<number, HTMLElement>();

function setRideRow(activityId: number, text: string, kind: RowKind): void {
  const node = panelRideRows.get(activityId);
  if (!node) return;
  node.textContent = text;
  node.className = 'ride-status ' + kind;
}

function rowKindFor(status: PipelineResult['status']): RowKind {
  if (isBadStatus(status)) return 'error';
  if (status === 'skipped') return 'warn';
  return 'ok';
}

/** Hooks that keep the open panel's ride rows and summary line up to date. */
function panelHooks(
  summary: (text: string) => void,
  onResult?: (r: PipelineResult) => void,
): RunHooks {
  return {
    onStep: (p, index, total) => {
      setRideRow(p.activityId, p.message, 'working');
      summary(summaryLabel(index, total, p.message));
    },
    onResult: (r, index, total) => {
      const label = finalStatusLabel(r.status);
      setRideRow(r.activityId, isBadStatus(r.status) || r.status === 'skipped' ? `${label} — ${r.message}` : label, rowKindFor(r.status));
      summary(summaryLabel(index, total, `${r.activityName}: ${label}`));
      onResult?.(r);
    },
  };
}

// ---------------- messaging (popup) ----------------

const runtime = ((globalThis as unknown as { browser?: { runtime?: unknown }; chrome?: { runtime?: unknown } }).browser ??
  (globalThis as unknown as { chrome?: { runtime?: unknown } }).chrome)?.runtime as
  | {
      onMessage: { addListener(fn: (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean | void): void };
      sendMessage?(msg: unknown): Promise<unknown> | void;
    }
  | undefined;

/** Send a live progress update to the extension popup (ignored when the popup is closed). */
function broadcastProgress(update: RunProgress): void {
  try {
    const sent = runtime?.sendMessage?.(update);
    if (sent && typeof (sent as Promise<unknown>).catch === 'function') (sent as Promise<unknown>).catch(() => {});
  } catch {
    /* popup closed */
  }
}

async function handleMessage(msg: ContentRequest): Promise<ContentResponse> {
  settings = await loadSettings();
  switch (msg.type) {
    case 'gzp:ping':
      return { ok: true };
    case 'gzp:list':
      return { ok: true, activities: await listCandidates(msg.limit || 50) };
    case 'gzp:detect': {
      const d = await detectDeviceFromGarmin(client);
      settings = await saveSettings({ profile: d.profile });
      return { ok: true, profile: d.profile, sourceActivityName: d.sourceActivityName };
    }
    case 'gzp:process': {
      const acts: ActivitySummary[] = [];
      for (const id of msg.ids) acts.push(await findActivity(id));
      const runId = msg.runId;
      const panel = panelHooks((t) => {
        const node = document.getElementById(HOST_ID)?.shadowRoot?.querySelector<HTMLElement>('.progress');
        if (node) setStatus(node, t);
      });
      for (const a of acts) setRideRow(Number(a.activityId), 'Queued…', 'working');
      const results = await runMany(acts, msg.mode, {
        onStep: (p, index, total, a) => {
          panel.onStep?.(p, index, total, a);
          if (runId) {
            broadcastProgress({
              type: 'gzp:progress',
              runId,
              activityId: p.activityId,
              index,
              total,
              activityName: String(a.activityName ?? ''),
              step: p.step,
              message: p.message,
            });
          }
        },
        onResult: (r, index, total) => {
          panel.onResult?.(r, index, total);
          if (runId) {
            broadcastProgress({
              type: 'gzp:progress',
              runId,
              activityId: r.activityId,
              index,
              total,
              activityName: r.activityName,
              step: 'result',
              message: finalStatusLabel(r.status),
              status: r.status,
            });
          }
        },
      });
      return { ok: true, results: results.map(serialize) };
    }
    default:
      return { ok: false, error: 'Unknown request' };
  }
}

runtime?.onMessage.addListener((msg, _sender, sendResponse) => {
  const m = msg as ContentRequest;
  if (!m || typeof m.type !== 'string' || !m.type.startsWith('gzp:')) return;
  handleMessage(m)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) } satisfies ContentResponse));
  return true; // async response
});

// ---------------- in-page UI (shadow DOM) ----------------

const CSS = `
  :host { all: initial; }
  .fab { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; background: #0b6bcb; color: #fff; border: 0;
    border-radius: 24px; padding: 10px 16px; font: 600 14px/1.2 system-ui, sans-serif; box-shadow: 0 4px 14px rgba(0,0,0,.25); cursor: pointer; }
  .fab:hover { background: #0958a8; }
  .panel { position: fixed; top: 0; right: 0; bottom: 0; width: 400px; max-width: 100vw; z-index: 2147483001; background: #fff; color: #1d2330;
    box-shadow: -6px 0 24px rgba(0,0,0,.2); font: 13px/1.45 system-ui, sans-serif; display: flex; flex-direction: column; }
  .panel header { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid #e3e7ee; }
  .panel h2 { margin: 0; font-size: 16px; }
  .panel .body { padding: 12px 16px; overflow: auto; flex: 1; }
  .close { background: none; border: 0; font-size: 22px; cursor: pointer; color: #555; }
  .muted { color: #667085; }
  .row { display: flex; gap: 8px; align-items: center; margin: 8px 0; flex-wrap: wrap; }
  button.primary { background: #0b6bcb; color: #fff; border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; font-weight: 600; }
  button.primary[disabled] { opacity: .5; cursor: not-allowed; }
  button.secondary { background: #eef2f7; color: #1d2330; border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; }
  fieldset.modes { border: 1px solid #e3e7ee; border-radius: 8px; margin: 8px 0; padding: 4px 6px 6px; }
  fieldset.modes legend { font-weight: 600; font-size: 12px; color: #556; padding: 0 4px; }
  .mode { display: grid; grid-template-columns: 16px 1fr; gap: 8px; align-items: start; padding: 5px 6px; border-radius: 6px; cursor: pointer; }
  .mode:hover { background: #f3f6fb; }
  .mode input { margin: 3px 0 0; }
  .mode:has(input:checked) { background: #eef5fd; }
  .mode-warn:has(input:checked) { background: #fff4ed; }
  .mode-text { display: flex; flex-direction: column; min-width: 0; }
  .mode-title { font-weight: 700; white-space: nowrap; display: flex; align-items: center; gap: 6px; }
  .mode-sub { font-size: 12px; color: #667085; overflow-wrap: anywhere; word-break: break-word; }
  .mode-sub.warn { color: #b54708; }
  .pill { display: inline-block; font-size: 10.5px; font-weight: 700; line-height: 1; padding: 3px 6px; border-radius: 999px; white-space: nowrap; }
  .pill-warn { background: #fef0c7; color: #93370d; border: 1px solid #f7d58a; }
  .activity { display: grid; grid-template-columns: 20px 1fr; padding: 6px 0; border-bottom: 1px solid #f0f2f6; }
  .activity .meta { grid-column: 2; color: #667085; font-size: 12px; }
  .ride-card { border: 1px solid #e3e7ee; border-radius: 8px; padding: 8px 10px; margin: 8px 0; }
  .ride-card .name { font-weight: 700; }
  .ride-card .meta { color: #667085; font-size: 12px; }
  .badge { display: block; margin-top: 6px; padding: 4px 8px; border-radius: 6px; font-weight: 600; font-size: 12.5px; }
  .badge.native { background: #ecfdf3; color: #067647; border: 1px solid #abefc6; }
  .badge.zwift { background: #eef5fd; color: #0b4f96; border: 1px solid #cfe0f5; }
  .hint { font-size: 12px; color: #667085; }
  .hint:empty { display: none; }
  .ride-status { display: block; grid-column: 2; margin-top: 3px; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; word-break: break-word; }
  .ride-card .ride-status { grid-column: auto; }
  .ride-status:empty { display: none; }
  .ride-status.working { color: #0b4f96; }
  .ride-status.ok { color: #067647; }
  .ride-status.warn { color: #b54708; }
  .ride-status.error { color: #b42318; }
  .status { margin: 6px 0; font-size: 12.5px; overflow-wrap: anywhere; word-break: break-word; }
  .status:empty { display: none; }
  .status.ok { color: #067647; }
  .status.error { color: #b42318; background: #fef3f2; border: 1px solid #fecdca; border-left: 4px solid #d92d20;
    border-radius: 6px; padding: 7px 10px; font-weight: 600; }
  ul.results { list-style: none; padding: 0; margin: 8px 0; }
  ul.results li { padding: 4px 0; border-bottom: 1px solid #f0f2f6; overflow-wrap: anywhere; word-break: break-word; }
  li.failed, li.partial { color: #b42318; }
  li.replaced, li.kept-both, li.downloaded { color: #067647; }
  li.skipped { color: #b54708; }
  .profile { background: #f5f8fc; border-radius: 6px; padding: 6px 8px; margin: 6px 0; }
`;

let shadow: ShadowRoot | null = null;

function ensureHost(): ShadowRoot {
  let host = document.getElementById(HOST_ID);
  if (!host || !shadow) {
    host = document.createElement('div');
    host.id = HOST_ID;
    document.documentElement.appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);
  }
  return shadow;
}

type PageKind = 'activity' | 'activities' | 'other';

function pageKind(path = location.pathname): { kind: PageKind; id?: number } {
  const m = path.match(/\/(?:app|modern)\/activity\/(\d+)/);
  if (m) return { kind: 'activity', id: Number(m[1]) };
  if (/\/(?:app|modern)\/activities\/?$/.test(path)) return { kind: 'activities' };
  return { kind: 'other' };
}

function renderFab() {
  const root = ensureHost();
  root.querySelectorAll('.fab').forEach((e) => e.remove());
  const page = pageKind();
  if (page.kind === 'other') {
    root.querySelector('.panel')?.remove();
    return;
  }
  const btn = document.createElement('button');
  btn.className = 'fab';
  btn.textContent = page.kind === 'activity' ? 'Patch to Garmin Device' : 'Patch Zwift Rides';
  btn.addEventListener('click', () => {
    if (page.kind === 'activity' && page.id) openPanel([page.id]);
    else openPanel(null);
  });
  root.appendChild(btn);
}

const MODE_OPTIONS: Array<{ value: PatchMode; title: string; sub: string; warn?: boolean }> = [
  { value: 'download', title: 'Download only', sub: 'Save the patched .fit; nothing changes on Garmin' },
  { value: 'keep', title: 'Keep both', sub: 'Upload the patched copy and keep the original' },
  { value: 'replace', title: 'Replace original', sub: 'Replaces original with verified patched copy (auto-restores on error)', warn: true },
];

function modeFieldset(name: string): HTMLFieldSetElement {
  const fs = el('fieldset', { class: 'modes' }, el('legend', { text: 'Mode' }));
  for (const o of MODE_OPTIONS) {
    const input = el('input', { attrs: { type: 'radio', name, value: o.value } });
    input.checked = settings.mode === o.value;
    const title = el('span', { class: 'mode-title', text: o.title }, o.warn ? el('span', { class: 'pill pill-warn', text: 'Deletes original' }) : null);
    fs.appendChild(
      el(
        'label',
        { class: o.warn ? 'mode mode-warn' : 'mode' },
        input,
        el('span', { class: 'mode-text' }, title, el('span', { class: o.warn ? 'mode-sub warn' : 'mode-sub', text: o.sub })),
      ),
    );
  }
  return fs;
}

function rideMeta(a: ActivitySummary): string {
  return [String(a.startTimeLocal ?? ''), formatDistance(a.distance), formatDuration(a.duration), '#' + a.activityId].filter(Boolean).join(' · ');
}

async function openPanel(singleIds: number[] | null) {
  settings = await loadSettings();
  const root = ensureHost();
  root.querySelector('.panel')?.remove();
  const single = !!singleIds;

  const close = el('button', { class: 'close', text: '×', title: 'Close' });
  const profileBox = el('div', { class: 'profile muted', text: 'Target: ' + describeProfile(settings.profile) });
  const noProfile = settings.profile
    ? null
    : el('div', { class: 'status error', text: 'No target device configured. Open the extension popup → Device Setup.', attrs: { role: 'alert' } });
  const modes = modeFieldset('gzp-mode');
  const scanBtn = el('button', { class: 'secondary scan', text: single ? 'Reload' : 'Scan recent rides' });
  // The ONE status/error area for this panel.
  const status = el('div', { class: 'status muted' });
  const list = el('div', { class: 'list' });
  const go = el('button', { class: 'primary go', text: single ? 'Patch this ride' : 'Patch selected' }) as HTMLButtonElement;
  go.disabled = true;
  const hint = el('span', { class: 'hint' });
  const progress = el('div', { class: 'status muted progress', attrs: { role: 'status', 'aria-live': 'polite' } });
  const results = el('ul', { class: 'results' });

  const panel = el(
    'div',
    { class: 'panel' },
    el('header', {}, el('h2', { text: single ? 'Patch this ride' : 'Patch Zwift rides' }), close),
    el('div', { class: 'body' }, profileBox, noProfile, modes, el('div', { class: 'row' }, scanBtn), status, list, el('div', { class: 'row' }, go, hint), progress, results),
  );
  root.appendChild(panel);
  close.addEventListener('click', () => panel.remove());

  let items: ActivitySummary[] = [];
  let singleNative = false;
  let loadFailed = false;
  let busy = false;
  panelRideRows = new Map<number, HTMLElement>();
  const rideStatus = (a: ActivitySummary) => {
    const node = el('span', { class: 'ride-status' });
    panelRideRows.set(Number(a.activityId), node);
    return node;
  };

  const selected = (): ActivitySummary[] => {
    if (single) return singleNative || loadFailed ? [] : items;
    return [...list.querySelectorAll<HTMLInputElement>('input[type=checkbox]:checked')].map((c) => items[Number(c.dataset.idx)]);
  };

  const refreshGo = () => {
    let reason = '';
    if (!settings.profile) reason = 'Set up your Garmin device in Device Setup first';
    else if (singleNative) reason = 'Nothing to patch — this ride is already from a Garmin device';
    else if (loadFailed) reason = 'Could not load this ride';
    else if (!items.length) reason = single ? 'Loading…' : 'No Zwift rides to patch';
    else if (selected().length === 0) reason = 'Select at least one Zwift ride';
    go.disabled = busy || reason !== '';
    hint.textContent = reason;
    go.title = reason;
  };

  const renderList = () => {
    if (single) {
      const a = items[0];
      if (!a) {
        list.replaceChildren();
        return;
      }
      singleNative = isNativeGarminActivity(a);
      const card = el(
        'div',
        { class: 'ride-card' },
        el('div', { class: 'name', text: String(a.activityName ?? '') }),
        el('div', { class: 'meta', text: rideMeta(a) }),
        rideStatus(a),
        singleNative
          ? el('div', { class: 'badge native', text: 'Already recorded by a Garmin device — nothing to patch' })
          : el('div', {
              class: 'badge zwift',
              text: isZwiftCandidate(a) ? 'Zwift / virtual ride — can be patched' : 'Not recorded by a Garmin device — can be patched',
            }),
      );
      setChildren(list, card);
    } else if (!items.length) {
      setChildren(list, el('p', { class: 'muted', text: 'No Zwift / virtual rides found.' }));
    } else {
      setChildren(
        list,
        ...items.map((a, i) => {
          const cb = el('input', { attrs: { type: 'checkbox', 'data-idx': String(i) } });
          cb.checked = true;
          cb.addEventListener('change', refreshGo);
          return el('label', { class: 'activity' }, cb, el('span', { text: String(a.activityName ?? '') }), el('span', { class: 'meta', text: rideMeta(a) }), rideStatus(a));
        }),
      );
    }
    refreshGo();
  };

  const scan = async () => {
    setStatus(status, singleIds ? 'Loading ride…' : 'Scanning recent rides…');
    loadFailed = false;
    try {
      if (singleIds) {
        items = [];
        for (const id of singleIds) items.push(await findActivity(id));
      } else {
        items = await listCandidates(50);
      }
      renderList();
      if (single) setStatus(status, '');
      else setStatus(status, items.length + ' ride' + (items.length === 1 ? '' : 's'));
    } catch (e) {
      loadFailed = true;
      items = [];
      list.replaceChildren();
      setStatus(status, e instanceof Error ? e.message : String(e), 'error');
      refreshGo();
    }
  };
  scanBtn.addEventListener('click', () => {
    if (singleIds) for (const id of singleIds) detailCache.delete(id);
    void scan();
  });

  go.addEventListener('click', async () => {
    const chosen = selected();
    if (!chosen.length) return;
    const mode = (panel.querySelector<HTMLInputElement>('input[name="gzp-mode"]:checked')?.value as PatchMode) ?? 'download';
    if (
      mode === 'replace' &&
      !confirm('Replace ' + chosen.length + ' ride(s)? The patched file is verified first. If Garmin rejects it as a duplicate, the original is removed and the patched copy is uploaded; if that upload fails, the original is restored automatically.')
    )
      return;
    settings = await saveSettings({ mode });
    busy = true;
    go.disabled = true;
    results.replaceChildren();
    for (const node of panelRideRows.values()) {
      node.textContent = '';
      node.className = 'ride-status';
    }
    for (const a of chosen) setRideRow(Number(a.activityId), 'Queued…', 'working');
    setStatus(progress, summaryLabel(1, chosen.length, 'Starting…'));
    try {
      let anyBad = false;
      await runMany(
        chosen,
        mode,
        panelHooks(
          (t) => setStatus(progress, t),
          (r) => {
            if (r.status === 'failed' || r.status === 'partial') anyBad = true;
            results.appendChild(el('li', { class: r.status, text: r.activityName + ': ' + r.status + ' — ' + r.message }));
          },
        ),
      );
      if (anyBad) setStatus(progress, 'Finished with errors — see the results below.', 'error');
      else setStatus(progress, 'Done. Reload the page to see the updated activity list.', 'ok');
    } catch (e) {
      setStatus(progress, e instanceof Error ? e.message : String(e), 'error');
    } finally {
      busy = false;
      refreshGo();
    }
  });

  refreshGo();
  await scan();
}

// ---------------- SPA route handling ----------------

let lastPath = location.pathname;
function onRouteMaybeChanged() {
  if (location.pathname !== lastPath) {
    lastPath = location.pathname;
    ensureHost().querySelector('.panel')?.remove();
    renderFab();
  } else if (!document.getElementById(HOST_ID)) {
    shadow = null;
    renderFab();
  }
}

async function start() {
  settings = await loadSettings();
  onSettingsChanged((s) => (settings = s));
  renderFab();
  const observer = new MutationObserver(() => onRouteMaybeChanged());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(onRouteMaybeChanged, 1000);
  window.addEventListener('popstate', onRouteMaybeChanged);
}

void start();
