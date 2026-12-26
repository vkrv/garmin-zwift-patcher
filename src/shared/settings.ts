import type { DeviceProfile } from '../fit/patch';

export type PatchMode = 'replace' | 'keep' | 'download';

export interface StoredProfile extends DeviceProfile {
  /** Friendly name, e.g. "fēnix 7 Solar". */
  label?: string;
  source?: 'auto' | 'file' | 'manual';
}

export interface Settings {
  profile: StoredProfile | null;
  mode: PatchMode;
}

/** Safe default: download the patched .fit only, never change anything on Garmin Connect. */
export const DEFAULT_SETTINGS: Settings = { profile: null, mode: 'download' };

const KEY = 'gzp.settings.v1';

type StorageArea = {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};

function area(): StorageArea | null {
  const g = globalThis as unknown as { chrome?: { storage?: { local?: StorageArea } }; browser?: { storage?: { local?: StorageArea } } };
  return g.browser?.storage?.local ?? g.chrome?.storage?.local ?? null;
}

let memoryFallback: Settings = { ...DEFAULT_SETTINGS };

function normalizeMode(mode: unknown): PatchMode {
  return mode === 'replace' || mode === 'keep' ? mode : 'download';
}

function normalizeSettings(s: Settings & { mode?: unknown }): Settings {
  return { ...s, mode: normalizeMode(s.mode) };
}

export async function loadSettings(): Promise<Settings> {
  const a = area();
  if (!a) return { ...memoryFallback };
  try {
    const res = await a.get(KEY);
    const s = res[KEY] as (Partial<Settings> & { mode?: unknown }) | undefined;
    return normalizeSettings({ ...DEFAULT_SETTINGS, ...(s ?? {}) });
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...patch });
  const a = area();
  if (!a) memoryFallback = next;
  else await a.set({ [KEY]: next });
  return next;
}

export function onSettingsChanged(cb: (s: Settings) => void): void {
  const g = globalThis as unknown as {
    chrome?: { storage?: { onChanged?: { addListener(fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void } } };
  };
  g.chrome?.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[KEY]) cb(normalizeSettings({ ...DEFAULT_SETTINGS, ...((changes[KEY].newValue as Partial<Settings>) ?? {}) }));
  });
}

export function describeProfile(p: StoredProfile | null): string {
  if (!p) return 'No target device configured';
  const fw = `${Math.floor(p.softwareVersion / 100)}.${String(p.softwareVersion % 100).padStart(2, '0')}`;
  return `${p.label ?? `Product ${p.product}`} · product ${p.product} · unit ${p.serialNumber} · fw ${fw}`;
}
