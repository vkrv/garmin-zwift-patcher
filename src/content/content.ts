import { GarminClient, isZwiftCandidate, type ActivitySummary } from '../garmin/api';
import { detectDeviceFromGarmin } from '../garmin/detect';
import { processActivity, type PatchMode, type PipelineResult } from '../garmin/pipeline';
import { describeProfile, loadSettings, onSettingsChanged, saveSettings, type Settings } from '../shared/settings';
import { downloadBytes, escapeHtml, formatDistance, formatDuration } from '../shared/dom';
import type { ContentRequest, ContentResponse, SerializedResult } from '../shared/messages';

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

async function findActivity(id: number): Promise<ActivitySummary> {
  const cached = recentCache.find((a) => Number(a.activityId) === id);
  if (cached) return cached;
  try {
    const detail = await client.getActivity(id);
    const d = detail as Record<string, unknown>;
    return {
      ...detail,
      activityId: id,
      activityName: String(detail.activityName ?? ''),
      description: (detail.description as string | null | undefined) ?? null,
      activityType: (d.activityTypeDTO as ActivitySummary['activityType']) ?? detail.activityType ?? null,
    };
  } catch {
    const list = await client.listActivities(0, 100);
    const found = list.find((a) => Number(a.activityId) === id);
    if (found) return found;
    throw new Error(`Activity ${id} not found`);
  }
}

function serialize(r: PipelineResult): SerializedResult {
  const { patchedBytes, ...rest } = r;
  return patchedBytes ? { ...rest, patchedBytes: Array.from(patchedBytes) } : rest;
}

async function runMany(
  acts: ActivitySummary[],
  mode: PatchMode,
  onProgress: (text: string) => void,
  onResult: (r: PipelineResult) => void,
): Promise<PipelineResult[]> {
  if (!settings.profile) throw new Error('No target device configured. Open the extension popup → Device Setup.');
  const out: PipelineResult[] = [];
  for (let i = 0; i < acts.length; i++) {
    const a = acts[i];
    const r = await processActivity(
      client,
      a,
      settings.profile,
      mode,
      (p) => onProgress(`[${i + 1}/${acts.length}] ${a.activityName}: ${p.message}`),
    );
    if (r.patchedBytes && r.patchedFilename) downloadBytes(r.patchedBytes, r.patchedFilename);
    out.push(r);
    onResult(r);
  }
  return out;
}

// ---------------- messaging (popup) ----------------

const runtime = ((globalThis as unknown as { browser?: { runtime?: unknown }; chrome?: { runtime?: unknown } }).browser ??
  (globalThis as unknown as { chrome?: { runtime?: unknown } }).chrome)?.runtime as
  | { onMessage: { addListener(fn: (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean | void): void } }
  | undefined;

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
      const results = await runMany(acts, msg.mode, () => {}, () => {});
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
  button.primary[disabled] { opacity: .5; cursor: default; }
  button.secondary { background: #eef2f7; color: #1d2330; border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; }
  fieldset { border: 1px solid #e3e7ee; border-radius: 6px; margin: 8px 0; }
  fieldset label { display: block; margin: 3px 0; }
  .activity { display: grid; grid-template-columns: 20px 1fr; padding: 6px 0; border-bottom: 1px solid #f0f2f6; }
  .activity .meta { grid-column: 2; color: #667085; font-size: 12px; }
  ul.results { list-style: none; padding: 0; margin: 8px 0; }
  ul.results li { padding: 4px 0; border-bottom: 1px solid #f0f2f6; }
  li.failed, li.partial, .error { color: #b42318; }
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
  const m = path.match(/\/app\/activity\/(\d+)/);
  if (m) return { kind: 'activity', id: Number(m[1]) };
  if (/\/app\/activities\/?$/.test(path) || /\/modern\/activities\/?$/.test(path)) return { kind: 'activities' };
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

function modeRadios(name: string): string {
  const m = settings.mode;
  return `<fieldset><legend>Mode</legend>
    <label><input type="radio" name="${name}" value="replace" ${m === 'replace' ? 'checked' : ''}/> Replace original (delete only after upload + rename succeed)</label>
    <label><input type="radio" name="${name}" value="keep" ${m === 'keep' ? 'checked' : ''}/> Keep both</label>
    <label><input type="radio" name="${name}" value="download" ${m === 'download' ? 'checked' : ''}/> Download patched .fit only</label>
  </fieldset>`;
}

async function openPanel(singleIds: number[] | null) {
  settings = await loadSettings();
  const root = ensureHost();
  root.querySelector('.panel')?.remove();
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.innerHTML = `<header><h2>${singleIds ? 'Patch this ride' : 'Patch Zwift rides'}</h2><button class="close" title="Close">×</button></header>
    <div class="body">
      <div class="profile muted">Target: ${escapeHtml(describeProfile(settings.profile))}</div>
      ${settings.profile ? '' : '<p class="error">No target device configured. Open the extension popup → Device Setup.</p>'}
      ${modeRadios('gzp-mode')}
      <div class="row"><button class="secondary scan">${singleIds ? 'Reload' : 'Scan recent rides'}</button><span class="status muted"></span></div>
      <div class="list"></div>
      <div class="row"><button class="primary go" disabled>Patch selected</button></div>
      <div class="progress muted"></div>
      <ul class="results"></ul>
    </div>`;
  root.appendChild(panel);
  panel.querySelector('.close')!.addEventListener('click', () => panel.remove());

  const list = panel.querySelector<HTMLElement>('.list')!;
  const status = panel.querySelector<HTMLElement>('.status')!;
  const go = panel.querySelector<HTMLButtonElement>('.go')!;
  const progress = panel.querySelector<HTMLElement>('.progress')!;
  const results = panel.querySelector<HTMLElement>('.results')!;
  let items: ActivitySummary[] = [];

  const selected = () =>
    [...list.querySelectorAll<HTMLInputElement>('input[type=checkbox]:checked')].map((c) => items[Number(c.dataset.idx)]);
  const refreshGo = () => (go.disabled = selected().length === 0 || !settings.profile);

  const render = () => {
    if (!items.length) {
      list.innerHTML = '<p class="muted">No Zwift / virtual rides found.</p>';
    } else {
      list.innerHTML = items
        .map(
          (a, i) => `<label class="activity"><input type="checkbox" data-idx="${i}" checked />
            <span>${escapeHtml(String(a.activityName ?? ''))}</span>
            <span class="meta">${escapeHtml(String(a.startTimeLocal ?? ''))} · ${formatDistance(a.distance)} · ${formatDuration(a.duration)} · #${a.activityId}</span></label>`,
        )
        .join('');
    }
    list.querySelectorAll('input').forEach((c) => c.addEventListener('change', refreshGo));
    refreshGo();
  };

  const scan = async () => {
    status.textContent = 'Loading…';
    try {
      if (singleIds) {
        items = [];
        for (const id of singleIds) items.push(await findActivity(id));
      } else {
        items = await listCandidates(50);
      }
      render();
      status.textContent = `${items.length} ride${items.length === 1 ? '' : 's'}`;
    } catch (e) {
      status.textContent = e instanceof Error ? e.message : String(e);
    }
  };
  panel.querySelector('.scan')!.addEventListener('click', scan);

  go.addEventListener('click', async () => {
    const chosen = selected();
    const mode = (panel.querySelector<HTMLInputElement>('input[name="gzp-mode"]:checked')?.value as PatchMode) ?? 'replace';
    if (mode === 'replace' && !confirm(`Replace ${chosen.length} ride(s)? Originals are deleted only after the patched copy is uploaded and renamed.`)) return;
    settings = await saveSettings({ mode });
    go.disabled = true;
    results.innerHTML = '';
    try {
      await runMany(
        chosen,
        mode,
        (t) => (progress.textContent = t),
        (r) => {
          const li = document.createElement('li');
          li.className = r.status;
          li.textContent = `${r.activityName}: ${r.status} — ${r.message}`;
          results.appendChild(li);
        },
      );
      progress.textContent = 'Done. Reload the page to see the updated activity list.';
    } catch (e) {
      progress.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      refreshGo();
    }
  });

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
