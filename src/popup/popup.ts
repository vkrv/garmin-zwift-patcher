import { inspectFit } from '../fit/inspect';
import { AlreadyGarminError, decodeSoftwareVersion, encodeSoftwareVersion, patchFit } from '../fit/patch';
import { extractFit } from '../fit/zip';
import { GARMIN_DEVICE_PRESETS, presetName } from '../garmin/devices';
import { profileFromReferenceFile } from '../garmin/detect';
import type { ActivitySummary } from '../garmin/api';
import { describeProfile, loadSettings, saveSettings, type PatchMode, type Settings, type StoredProfile } from '../shared/settings';
import { downloadBytes, el, formatDistance, formatDuration, readFileBytes, setChildren, setStatus } from '../shared/dom';
import type { ContentRequest, ContentResponse, SkippedActivity } from '../shared/messages';
import { finalStatusLabel, isBadStatus, isRunProgress, newRunId, summaryLabel, type RunProgress } from '../shared/progress';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

let settings: Settings;
let garminTabId: number | null = null;
let activities: ActivitySummary[] = [];
let skipped: SkippedActivity[] = [];
let scannedCount = 0;
let scanned = false;
let activeScanTab: 'needs' | 'skipped' = 'needs';
/** Run id of the patch run started from this popup, while it is running. */
let activeRunId: string | null = null;

// ---------------- live per-ride status rows ----------------

type RowKind = 'working' | 'ok' | 'error' | 'warn';
const rideRows = new Map<number, HTMLElement>();

function setRideRow(activityId: number, text: string, kind: RowKind): void {
  const node = rideRows.get(activityId);
  if (!node) return;
  node.textContent = text;
  node.className = 'ride-status ' + kind;
}

function rowKindFor(status: NonNullable<RunProgress['status']>): RowKind {
  if (isBadStatus(status)) return 'error';
  if (status === 'skipped') return 'warn';
  return 'ok';
}

function onRunProgress(msg: unknown): void {
  if (!isRunProgress(msg) || !activeRunId || msg.runId !== activeRunId) return;
  if (msg.step === 'result' && msg.status) {
    setRideRow(msg.activityId, msg.message || finalStatusLabel(msg.status), rowKindFor(msg.status));
    setStatus($('#garmin-status'), summaryLabel(msg.index, msg.total, `${msg.activityName}: ${msg.message}`));
    return;
  }
  setRideRow(msg.activityId, msg.message, 'working');
  setStatus($('#garmin-status'), summaryLabel(msg.index, msg.total, msg.message));
}

type RuntimeApi = {
  onMessage?: { addListener(fn: (msg: unknown, sender: unknown) => void): void };
};

type TabsApi = {
  query(q: { active: boolean; currentWindow: boolean }): Promise<Array<{ id?: number; url?: string }>>;
  sendMessage(tabId: number, msg: unknown): Promise<unknown>;
};
const ext = ((globalThis as unknown as { browser?: unknown; chrome?: unknown }).browser ??
  (globalThis as unknown as { chrome?: unknown }).chrome) as { tabs: TabsApi; runtime?: RuntimeApi };

async function sendToGarmin<T extends ContentResponse>(msg: ContentRequest): Promise<T> {
  if (garminTabId === null) throw new Error('Open connect.garmin.com in the active tab first.');
  try {
    const res = (await ext.tabs.sendMessage(garminTabId, msg)) as T | undefined;
    if (!res) throw new Error('No response from the Garmin Connect page. Reload the page and try again.');
    return res;
  } catch (e) {
    throw new Error(`Could not talk to the Garmin Connect page (${e instanceof Error ? e.message : String(e)}). Reload the page and try again.`);
  }
}

function setProfileSummary() {
  $('#profile-summary').textContent = describeProfile(settings.profile);
  const cur = $('#device-current');
  cur.textContent = settings.profile ? describeProfile(settings.profile) : 'Not configured — choose a method below';
  cur.classList.toggle('unset', !settings.profile);
}

function setupTabs() {
  document.querySelectorAll<HTMLButtonElement>('nav.tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('section.tab').forEach((s) => s.classList.toggle('active', s.id === `tab-${btn.dataset.tab}`));
    });
  });
}

function setupMethodTabs() {
  document.querySelectorAll<HTMLButtonElement>('.seg button[data-setup]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('.seg button[data-setup]').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', String(b === btn));
      });
      document.querySelectorAll<HTMLElement>('.setup-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.setupPane !== btn.dataset.setup));
    });
  });
}

function selectedMode(): PatchMode {
  return (document.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value as PatchMode) ?? 'download';
}

// ---------- Garmin Connect tab ----------

function isGarminReason(code: SkippedActivity['reasonCode']): boolean {
  return code === 'already-garmin' || code === 'garmin-copy-of-candidate' || code === 'garmin-activity-same-time';
}

function renderSkipped() {
  const list = $('#skipped-list');
  if (!skipped.length) {
    setChildren(list, el('p', { class: 'muted', text: 'Every scanned ride needs patching.' }));
    return;
  }
  setChildren(
    list,
    ...skipped.map((sk) =>
      el(
        'div',
        { class: 'skipped' },
        el('span', { class: 'title', text: String(sk.activity.activityName ?? '') || '(untitled activity)' }),
        el('span', {
          class: 'meta muted',
          text: [String(sk.activity.startTimeLocal ?? ''), formatDistance(sk.activity.distance), formatDuration(sk.activity.duration), '#' + sk.activity.activityId]
            .filter(Boolean)
            .join(' · '),
        }),
        el('span', { class: isGarminReason(sk.reasonCode) ? 'skip-reason garmin' : 'skip-reason', text: sk.reason }),
      ),
    ),
  );
}

/** Show the scan tabs after a scan and switch between "Needs patching" and "No patch needed". */
function applyScanTab() {
  const tabs = $('#scan-tabs');
  const showSkipped = scanned && activeScanTab === 'skipped';
  tabs.classList.toggle('hidden', !scanned);
  tabs.querySelectorAll<HTMLButtonElement>('button[data-scan-tab]').forEach((b) => {
    const active = (b.dataset.scanTab === 'skipped') === showSkipped;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.textContent =
      b.dataset.scanTab === 'skipped' ? 'No patch needed (' + skipped.length + ')' : 'Needs patching (' + activities.length + ')';
  });
  $('#activity-list').classList.toggle('hidden', showSkipped);
  $('#skipped-list').classList.toggle('hidden', !showSkipped);
  // The patch action belongs to the "Needs patching" tab only.
  const actions = document.querySelector<HTMLElement>('#garmin-panel .row.actions');
  if (actions) actions.classList.toggle('hidden', showSkipped);
}

function setupScanTabs() {
  $('#scan-tabs').querySelectorAll<HTMLButtonElement>('button[data-scan-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      activeScanTab = b.dataset.scanTab === 'skipped' ? 'skipped' : 'needs';
      applyScanTab();
    });
  });
}

function renderActivities() {
  const list = $('#activity-list');
  rideRows.clear();
  if (!activities.length) {
    if (skipped.length) {
      setChildren(
        list,
        el('p', { class: 'all-set', text: 'All scanned rides are already set' }),
        el('p', { class: 'muted', text: 'Open “No patch needed (' + skipped.length + ')” to see why each ride was skipped.' }),
      );
    } else {
      setChildren(list, el('p', { class: 'muted', text: 'No Zwift / virtual rides found in the scanned activities.' }));
    }
  } else {
    setChildren(
      list,
      ...activities.map((a, i) => {
        const cb = el('input', { attrs: { type: 'checkbox', 'data-idx': String(i) } });
        cb.checked = true;
        cb.addEventListener('change', updatePatchButton);
        const rowStatus = el('span', { class: 'ride-status' });
        rideRows.set(Number(a.activityId), rowStatus);
        return el(
          'label',
          { class: 'activity' },
          cb,
          el('span', { class: 'title', text: String(a.activityName ?? '') }),
          el('span', {
            class: 'meta muted',
            text: `${String(a.startTimeLocal ?? '')} · ${formatDistance(a.distance)} · ${formatDuration(a.duration)}`,
          }),
          rowStatus,
        );
      }),
    );
  }
  renderSkipped();
  applyScanTab();
  updatePatchButton();
}

function selectedActivities(): ActivitySummary[] {
  return [...$('#activity-list').querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map(
    (c) => activities[Number(c.dataset.idx)],
  );
}

function updatePatchButton() {
  const btn = $('#patch-selected') as HTMLButtonElement;
  const hint = $('#patch-hint');
  const n = selectedActivities().length;
  let reason = '';
  if (!settings.profile) reason = 'Set up your Garmin device in Device Setup first';
  else if (!scanned) reason = 'Click “Scan recent rides” to find Zwift rides';
  else if (!activities.length) reason = 'No Zwift rides found to patch';
  else if (n === 0) reason = 'Select at least one Zwift ride';
  btn.disabled = reason !== '';
  hint.textContent = reason;
  btn.title = reason;
}

function appendResult(text: string, cls = '') {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = text;
  $('#results').appendChild(li);
}

async function scan() {
  const status = $('#garmin-status');
  setStatus(status, 'Scanning recent rides…');
  try {
    const limit = Number(($('#scan-limit') as HTMLSelectElement).value) || 50;
    const res = await sendToGarmin<ContentResponse>({ type: 'gzp:list', limit });
    if (!res.ok) throw new Error(res.error);
    activities = (res.activities ?? []) as ActivitySummary[];
    skipped = (res.skipped ?? []) as SkippedActivity[];
    scannedCount = typeof res.scanned === 'number' ? res.scanned : activities.length + skipped.length;
    scanned = true;
    activeScanTab = 'needs';
    renderActivities();
    setStatus(
      status,
      'Scanned ' + scannedCount + ' · ' + activities.length + ' need' + (activities.length === 1 ? 's' : '') + ' patching · ' + skipped.length + ' no patch needed',
      activities.length ? 'ok' : 'muted',
    );
  } catch (e) {
    setStatus(status, e instanceof Error ? e.message : String(e), 'error');
    updatePatchButton();
  }
}

async function patchSelected() {
  const chosen = selectedActivities();
  if (!chosen.length) return;
  if (!settings.profile) {
    setStatus($('#garmin-status'), 'Set up your Garmin device in Device Setup first.', 'error');
    return;
  }
  const mode = selectedMode();
  if (mode === 'replace' && !confirm(`Replace ${chosen.length} ride(s)? The patched file is verified first. If Garmin rejects it as a duplicate, the original is removed and the patched copy is uploaded; if that upload fails, the original is restored automatically.`)) return;
  await saveSettings({ mode });
  $('#results').replaceChildren();
  ($('#patch-selected') as HTMLButtonElement).disabled = true;
  for (const node of rideRows.values()) {
    node.textContent = '';
    node.className = 'ride-status';
  }
  for (const a of chosen) setRideRow(Number(a.activityId), 'Queued…', 'working');
  const runId = newRunId();
  activeRunId = runId;
  setStatus($('#garmin-status'), summaryLabel(1, chosen.length, 'Starting…'));
  try {
    const res = await sendToGarmin<ContentResponse>({
      type: 'gzp:process',
      ids: chosen.map((a) => Number(a.activityId)),
      mode,
      runId,
    });
    activeRunId = null; // ignore any late progress updates once the run has finished
    if (!res.ok) throw new Error(res.error);
    let anyBad = false;
    for (const r of res.results ?? []) {
      if (r.patchedBytes && r.patchedFilename) downloadBytes(new Uint8Array(r.patchedBytes), r.patchedFilename);
      if (r.backupBytes && r.backupFilename) downloadBytes(new Uint8Array(r.backupBytes), r.backupFilename);
      if (r.status === 'failed' || r.status === 'partial') anyBad = true;
      appendResult(`${r.activityName}: ${r.status} — ${r.message}`, r.status);
    }
    if (anyBad) setStatus($('#garmin-status'), 'Finished with errors — see the results below.', 'error');
    else setStatus($('#garmin-status'), 'Done.', 'ok');
  } catch (e) {
    setStatus($('#garmin-status'), e instanceof Error ? e.message : String(e), 'error');
  } finally {
    activeRunId = null;
    updatePatchButton();
  }
}

async function detectGarminTab() {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined && tab.url && /^https:\/\/connect\.garmin\.com\//.test(tab.url)) {
      garminTabId = tab.id;
      $('#garmin-panel').classList.remove('hidden');
      $('#garmin-not-on-site').classList.add('hidden');
      updatePatchButton();
      return;
    }
  } catch {
    /* ignore */
  }
  garminTabId = null;
  $('#garmin-panel').classList.add('hidden');
  $('#garmin-not-on-site').classList.remove('hidden');
}

// ---------- Offline patcher ----------

function offlineTable(before: ReturnType<typeof inspectFit>, after: ReturnType<typeof inspectFit>): HTMLTableElement {
  const rows: Array<[string, unknown, unknown]> = [
    ['Manufacturer', before.manufacturer, after.manufacturer],
    ['Product', before.product, after.product],
    ['Serial', before.serialNumber, after.serialNumber],
    ['Software', decodeSoftwareVersion(before.softwareVersion), decodeSoftwareVersion(after.softwareVersion)],
    ['CRC valid', before.fileCrcValid, after.fileCrcValid && after.headerCrcValid],
  ];
  return el(
    'table',
    {},
    el('tr', {}, el('th'), el('th', { text: 'Before' }), el('th', { text: 'After' })),
    ...rows.map(([k, b, a]) => el('tr', {}, el('td', { text: k }), el('td', { text: String(b) }), el('td', { text: String(a) }))),
  );
}

async function patchOfflineFile(file: File) {
  const out = $('#offline-result');
  out.classList.remove('hidden');
  setChildren(out, el('p', { class: 'muted', text: 'Patching…' }));
  try {
    if (!settings.profile) throw new Error('Set up your Garmin device in Device Setup first.');
    const bytes = await readFileBytes(file);
    const { fit, entryName } = extractFit(bytes);
    const before = inspectFit(fit);
    if (before.isGarmin) throw new AlreadyGarminError();
    const patched = patchFit(fit, settings.profile);
    const after = inspectFit(patched.bytes);
    const nameBase = (entryName ?? file.name).replace(/\.(fit|zip)$/i, '');
    const filename = `${nameBase}_garmin.fit`;
    downloadBytes(patched.bytes, filename);
    setChildren(
      out,
      el('p', {}, el('strong', { text: `Patched ${file.name}` }), ` → downloaded `, el('code', { text: filename })),
      offlineTable(before, after),
      el('p', { class: 'muted', text: `${patched.changedFields.length} metadata fields changed; file size unchanged (${patched.bytes.length} bytes).` }),
    );
  } catch (e) {
    if (e instanceof AlreadyGarminError) {
      setChildren(
        out,
        el(
          'div',
          { class: 'refusal', attrs: { role: 'status' } },
          el('p', { class: 'refusal-title', text: 'This is already a native Garmin ride — nothing to patch.' }),
          el('p', { class: 'refusal-detail muted' }, el('code', { text: 'file_id.manufacturer = 1' }), ` · ${file.name}`),
        ),
      );
      return;
    }
    setChildren(out, el('div', { class: 'status error', text: e instanceof Error ? e.message : String(e), attrs: { role: 'alert' } }));
  }
}

function wireDropzone(zoneSel: string, inputSel: string, handler: (f: File) => void) {
  const zone = $(zoneSel);
  const input = $<HTMLInputElement>(inputSel);
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') input.click();
  });
  input.addEventListener('change', () => {
    if (input.files?.[0]) handler(input.files[0]);
    input.value = '';
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag');
    const f = (e as DragEvent).dataTransfer?.files?.[0];
    if (f) handler(f);
  });
}

// ---------- Device setup ----------

function fillProfileForm(p: StoredProfile | null) {
  if (!p) return;
  ($('#product-input') as HTMLInputElement).value = String(p.product);
  ($('#serial-input') as HTMLInputElement).value = String(p.serialNumber);
  ($('#fw-input') as HTMLInputElement).value = decodeSoftwareVersion(p.softwareVersion);
  ($('#label-input') as HTMLInputElement).value = p.label ?? '';
  const sel = $('#preset-select') as HTMLSelectElement;
  sel.value = GARMIN_DEVICE_PRESETS.some((d) => d.product === p.product) ? String(p.product) : '';
}

async function storeProfile(p: StoredProfile, statusSel: string, note = '') {
  settings = await saveSettings({ profile: p });
  setProfileSummary();
  fillProfileForm(p);
  setStatus($(statusSel), `Saved: ${describeProfile(p)}${note ? ' — ' + note : ''}`, 'ok');
  updatePatchButton();
}

async function detectFromGarmin() {
  const status = $('#detect-status');
  setStatus(status, 'Checking device profile…');
  try {
    const res = await sendToGarmin<ContentResponse>({ type: 'gzp:detect' });
    if (!res.ok) throw new Error(res.error);
    if (!res.profile) throw new Error('Detection returned no profile');
    await storeProfile(res.profile, '#detect-status', `from activity "${res.sourceActivityName ?? ''}"`);
  } catch (e) {
    setStatus(status, e instanceof Error ? e.message : String(e), 'error');
  }
}

async function loadReference(file: File) {
  try {
    const p = profileFromReferenceFile(await readFileBytes(file));
    await storeProfile({ ...p, source: 'file' }, '#ref-status');
  } catch (e) {
    setStatus($('#ref-status'), e instanceof Error ? e.message : String(e), 'error');
  }
}

async function saveManual() {
  try {
    const product = Number(($('#product-input') as HTMLInputElement).value);
    const serialNumber = Number(($('#serial-input') as HTMLInputElement).value);
    const fwText = ($('#fw-input') as HTMLInputElement).value;
    if (!($('#product-input') as HTMLInputElement).value) throw new Error('Enter a product ID or pick a model.');
    if (!($('#serial-input') as HTMLInputElement).value) throw new Error('Enter your device unit ID / serial number.');
    if (!fwText.trim()) throw new Error('Enter the firmware version, e.g. 28.08.');
    const softwareVersion = encodeSoftwareVersion(fwText);
    const label = ($('#label-input') as HTMLInputElement).value.trim() || presetName(product) || `Garmin product ${product}`;
    const p: StoredProfile = { manufacturer: 1, product, serialNumber, softwareVersion, label, source: 'manual' };
    if (!Number.isInteger(serialNumber) || serialNumber < 0 || serialNumber > 0xffffffff) throw new Error('Serial number must be a 32-bit unsigned integer.');
    await storeProfile(p, '#manual-status');
  } catch (e) {
    setStatus($('#manual-status'), e instanceof Error ? e.message : String(e), 'error');
  }
}

function setupPresets() {
  const sel = $('#preset-select') as HTMLSelectElement;
  setChildren(
    sel,
    el('option', { text: '— choose a model —', attrs: { value: '' } }),
    ...GARMIN_DEVICE_PRESETS.map((d) => el('option', { text: `${d.name} (${d.product})`, attrs: { value: String(d.product) } })),
  );
  sel.addEventListener('change', () => {
    if (!sel.value) return;
    ($('#product-input') as HTMLInputElement).value = sel.value;
    const label = $('#label-input') as HTMLInputElement;
    if (!label.value) label.value = presetName(Number(sel.value)) ?? '';
  });
}

async function init() {
  ext.runtime?.onMessage?.addListener((msg) => onRunProgress(msg));
  settings = await loadSettings();
  setupTabs();
  setupScanTabs();
  setupMethodTabs();
  setupPresets();
  setProfileSummary();
  fillProfileForm(settings.profile);
  const modeRadio = document.querySelector<HTMLInputElement>(`input[name="mode"][value="${settings.mode}"]`);
  if (modeRadio) modeRadio.checked = true;
  document.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach((r) =>
    r.addEventListener('change', () => {
      if (r.checked) void saveSettings({ mode: r.value as PatchMode }).then((s) => (settings = s));
    }),
  );

  await detectGarminTab();
  $('#scan-btn').addEventListener('click', scan);
  $('#patch-selected').addEventListener('click', patchSelected);
  wireDropzone('#dropzone', '#offline-file', patchOfflineFile);
  wireDropzone('#ref-dropzone', '#ref-file', loadReference);
  $('#detect-btn').addEventListener('click', detectFromGarmin);
  $('#save-manual').addEventListener('click', saveManual);
  if (!settings.profile) {
    document.querySelector<HTMLButtonElement>('nav.tabs button[data-tab="device"]')?.click();
  }
}

void init();
