import { inspectFit } from '../fit/inspect';
import { decodeSoftwareVersion, encodeSoftwareVersion, patchFit } from '../fit/patch';
import { extractFit } from '../fit/zip';
import { GARMIN_DEVICE_PRESETS, presetName } from '../garmin/devices';
import { profileFromReferenceFile } from '../garmin/detect';
import type { ActivitySummary } from '../garmin/api';
import { describeProfile, loadSettings, saveSettings, type PatchMode, type Settings, type StoredProfile } from '../shared/settings';
import { downloadBytes, escapeHtml, formatDistance, formatDuration, readFileBytes } from '../shared/dom';
import type { ContentRequest, ContentResponse } from '../shared/messages';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

let settings: Settings;
let garminTabId: number | null = null;
let activities: ActivitySummary[] = [];

type TabsApi = {
  query(q: { active: boolean; currentWindow: boolean }): Promise<Array<{ id?: number; url?: string }>>;
  sendMessage(tabId: number, msg: unknown): Promise<unknown>;
};
const ext = ((globalThis as unknown as { browser?: unknown; chrome?: unknown }).browser ??
  (globalThis as unknown as { chrome?: unknown }).chrome) as { tabs: TabsApi };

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
  $('#device-current').textContent = describeProfile(settings.profile);
}

function setupTabs() {
  document.querySelectorAll<HTMLButtonElement>('nav.tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('section.tab').forEach((s) => s.classList.toggle('active', s.id === `tab-${btn.dataset.tab}`));
    });
  });
}

function selectedMode(): PatchMode {
  return (document.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value as PatchMode) ?? 'replace';
}

// ---------- Garmin Connect tab ----------

function renderActivities() {
  const list = $('#activity-list');
  if (!activities.length) {
    list.innerHTML = '<p class="muted">No Zwift / virtual rides found in the scanned activities.</p>';
    return;
  }
  list.innerHTML = activities
    .map(
      (a, i) => `<label class="activity">
        <input type="checkbox" data-idx="${i}" checked />
        <span class="title">${escapeHtml(String(a.activityName ?? ''))}</span>
        <span class="meta muted">${escapeHtml(String(a.startTimeLocal ?? ''))} · ${formatDistance(a.distance)} · ${formatDuration(a.duration)}</span>
      </label>`,
    )
    .join('');
  updatePatchButton();
  list.querySelectorAll('input[type="checkbox"]').forEach((c) => c.addEventListener('change', updatePatchButton));
}

function selectedActivities(): ActivitySummary[] {
  return [...$('#activity-list').querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map(
    (c) => activities[Number(c.dataset.idx)],
  );
}

function updatePatchButton() {
  ($('#patch-selected') as HTMLButtonElement).disabled = selectedActivities().length === 0;
}

function appendResult(text: string, cls = '') {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = text;
  $('#results').appendChild(li);
}

async function scan() {
  const status = $('#garmin-status');
  status.textContent = 'Scanning…';
  try {
    const limit = Number(($('#scan-limit') as HTMLSelectElement).value) || 50;
    const res = await sendToGarmin<ContentResponse>({ type: 'gzp:list', limit });
    if (!res.ok) throw new Error(res.error);
    activities = (res.activities ?? []) as ActivitySummary[];
    renderActivities();
    status.textContent = `${activities.length} candidate ride${activities.length === 1 ? '' : 's'} found`;
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
  }
}

async function patchSelected() {
  const chosen = selectedActivities();
  if (!chosen.length) return;
  if (!settings.profile) {
    $('#garmin-status').textContent = 'Configure your target device in Device Setup first.';
    return;
  }
  const mode = selectedMode();
  if (mode === 'replace' && !confirm(`Replace ${chosen.length} ride(s)? The patched copy is uploaded and renamed first; the original Zwift entry is deleted only after that succeeds.`)) return;
  await saveSettings({ mode });
  $('#results').innerHTML = '';
  ($('#patch-selected') as HTMLButtonElement).disabled = true;
  $('#garmin-status').textContent = 'Working…';
  try {
    const res = await sendToGarmin<ContentResponse>({
      type: 'gzp:process',
      ids: chosen.map((a) => Number(a.activityId)),
      mode,
    });
    if (!res.ok) throw new Error(res.error);
    for (const r of res.results ?? []) {
      if (r.patchedBytes && r.patchedFilename) downloadBytes(new Uint8Array(r.patchedBytes), r.patchedFilename);
      appendResult(`${r.activityName}: ${r.status} — ${r.message}`, r.status);
    }
    $('#garmin-status').textContent = 'Done.';
  } catch (e) {
    $('#garmin-status').textContent = e instanceof Error ? e.message : String(e);
  } finally {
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

async function patchOfflineFile(file: File) {
  const out = $('#offline-result');
  out.classList.remove('hidden');
  out.innerHTML = '<p class="muted">Patching…</p>';
  try {
    if (!settings.profile) throw new Error('Configure your target device in Device Setup first.');
    const bytes = await readFileBytes(file);
    const { fit, entryName } = extractFit(bytes);
    const before = inspectFit(fit);
    const patched = patchFit(fit, settings.profile);
    const after = inspectFit(patched.bytes);
    const nameBase = (entryName ?? file.name).replace(/\.(fit|zip)$/i, '');
    const filename = `${nameBase}_garmin.fit`;
    downloadBytes(patched.bytes, filename);
    out.innerHTML = `<p><strong>Patched ${escapeHtml(file.name)}</strong> → downloaded <code>${escapeHtml(filename)}</code></p>
      <table>
        <tr><th></th><th>Before</th><th>After</th></tr>
        <tr><td>Manufacturer</td><td>${before.manufacturer}</td><td>${after.manufacturer}</td></tr>
        <tr><td>Product</td><td>${before.product}</td><td>${after.product}</td></tr>
        <tr><td>Serial</td><td>${before.serialNumber}</td><td>${after.serialNumber}</td></tr>
        <tr><td>Software</td><td>${decodeSoftwareVersion(before.softwareVersion)}</td><td>${decodeSoftwareVersion(after.softwareVersion)}</td></tr>
        <tr><td>CRC valid</td><td>${before.fileCrcValid}</td><td>${after.fileCrcValid && after.headerCrcValid}</td></tr>
      </table>
      <p class="muted">${patched.changedFields.length} metadata fields changed; file size unchanged (${patched.bytes.length} bytes).</p>`;
  } catch (e) {
    out.innerHTML = `<p class="error">${escapeHtml(e instanceof Error ? e.message : String(e))}</p>`;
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
  $(statusSel).textContent = `Saved: ${describeProfile(p)}${note ? ' — ' + note : ''}`;
}

async function detectFromGarmin() {
  const status = $('#detect-status');
  status.textContent = 'Looking for a native Garmin activity…';
  try {
    const res = await sendToGarmin<ContentResponse>({ type: 'gzp:detect' });
    if (!res.ok) throw new Error(res.error);
    if (!res.profile) throw new Error('Detection returned no profile');
    await storeProfile(res.profile, '#detect-status', `from activity "${res.sourceActivityName ?? ''}"`);
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
  }
}

async function loadReference(file: File) {
  try {
    const p = profileFromReferenceFile(await readFileBytes(file));
    await storeProfile({ ...p, source: 'file' }, '#ref-status');
  } catch (e) {
    $('#ref-status').textContent = e instanceof Error ? e.message : String(e);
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
    $('#manual-status').textContent = e instanceof Error ? e.message : String(e);
  }
}

function setupPresets() {
  const sel = $('#preset-select') as HTMLSelectElement;
  sel.innerHTML =
    '<option value="">— choose a model —</option>' +
    GARMIN_DEVICE_PRESETS.map((d) => `<option value="${d.product}">${escapeHtml(d.name)} (${d.product})</option>`).join('');
  sel.addEventListener('change', () => {
    if (!sel.value) return;
    ($('#product-input') as HTMLInputElement).value = sel.value;
    const label = $('#label-input') as HTMLInputElement;
    if (!label.value) label.value = presetName(Number(sel.value)) ?? '';
  });
}

async function init() {
  settings = await loadSettings();
  setupTabs();
  setupPresets();
  setProfileSummary();
  fillProfileForm(settings.profile);
  const modeRadio = document.querySelector<HTMLInputElement>(`input[name="mode"][value="${settings.mode}"]`);
  if (modeRadio) modeRadio.checked = true;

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
