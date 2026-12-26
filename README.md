# Garmin Zwift Patcher

A free, open-source, **zero-AI**, **privacy-first** Manifest V3 browser extension for
**Chrome, Edge, Brave and Firefox**. It patches Zwift (and other virtual cycling) rides
directly inside [Garmin Connect](https://connect.garmin.com) so they are recorded as if
they came from *your own* Garmin device and count toward Garmin badges and challenges.

No servers, no accounts, no analytics, no AI. Everything runs locally in your browser,
and the only site the extension talks to is `connect.garmin.com` (using the session you
are already signed in with).

## What it does

Zwift uploads rides to Garmin Connect with Zwift as the manufacturer
(`file_id.manufacturer = 260`). Garmin badges and some challenges only count activities
recorded by Garmin devices. This extension rewrites **only the device metadata** of the
FIT file, in place:

| Message | Field | New value |
|---|---|---|
| `file_id` (global #0) | `manufacturer` | `1` (Garmin) |
| | `product` | your device's FIT product id |
| | `serial_number` | your device's unit id |
| `device_info` (global #23, creator entry: `device_index == 0` or `manufacturer == 260`) | `manufacturer` | `1` |
| | `product` | your device's FIT product id |
| | `serial_number` | your device's unit id |
| | `software_version` | firmware × 100 (e.g. 28.08 → 2808) |
| | `hardware_version` | `255` |
| | `device_type` | `255` |
| | `source_type` | `5` (local) |

The file length never changes. GPS/telemetry records, laps, sessions, sport/sub-sport and
developer fields are untouched, and `device_info` entries for sensors (heart-rate straps,
power meters, etc.) are preserved. The header CRC and file CRC are recomputed.

The binary patcher is a TypeScript port of a Python patcher that was verified on 26 real
Zwift rides on Garmin Connect; with the same device parameters the TypeScript output is
byte-for-byte identical to the Python output.

### Safety guards

- A file whose `file_id.manufacturer` is already `1` (native Garmin) is **never patched**.
- The original activity is deleted **only** in *Replace original* mode, and **only after**
  the patched copy was uploaded successfully (a valid new activity id was returned) **and**
  renamed to the original title. If upload or rename fails, the original stays.
- Patched files are re-verified (CRCs + patched fields) before upload.

## Install

Download the latest release zips directly (or browse all versions on the [Releases page](https://github.com/vkrv/garmin-zwift-patcher/releases/latest)):

- **Chrome / Edge / Brave:** [Download `garmin-zwift-patcher-chrome.zip`](https://github.com/vkrv/garmin-zwift-patcher/releases/latest/download/garmin-zwift-patcher-chrome.zip)
- **Firefox:** [Download `garmin-zwift-patcher-firefox.zip`](https://github.com/vkrv/garmin-zwift-patcher/releases/latest/download/garmin-zwift-patcher-firefox.zip)

### Chrome / Edge / Brave (from release zip)

1. Download [`garmin-zwift-patcher-chrome.zip`](https://github.com/vkrv/garmin-zwift-patcher/releases/latest/download/garmin-zwift-patcher-chrome.zip) and unzip it to a folder.
2. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the unzipped folder.

### Firefox

1. Download [`garmin-zwift-patcher-firefox.zip`](https://github.com/vkrv/garmin-zwift-patcher/releases/latest/download/garmin-zwift-patcher-firefox.zip).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select the downloaded `garmin-zwift-patcher-firefox.zip`
   (or `dist/firefox/manifest.json` if built from source).
4. Temporary add-ons are removed when Firefox restarts. Permanent installation requires the
   add-on to be signed by Mozilla (or installed from Firefox Add-ons once listed).

### From source

```bash
npm install
npm run build
```

Then load `dist/chrome/` unpacked (or `dist/firefox/` in Firefox).

## Usage

### 1. Configure your target device (Device Setup tab)

Pick one of three ways:

1. **Auto-detect from Garmin Connect** – with a `connect.garmin.com` tab active, the
   extension scans your recent activities for a native Garmin recording, downloads its
   original FIT file and reads the exact `product`, `serial_number` and
   `software_version`. It also reads your registered device list for a friendly name.
2. **Drop a reference file** – drop a `.fit` (or the original `.zip`) recorded by your
   Garmin device. It is parsed locally.
3. **Preset / manual** – choose a Garmin model (fēnix 7/7 Pro/8, epix, Forerunner
   255/265/955/965, Edge 530/540/830/840/1040/1050, Instinct 2/3, Venu 3, vívoactive 5)
   and enter your unit id and firmware version (e.g. `28.08`).

The profile is stored only in `chrome.storage.local` on your computer.

### 2. Patch rides

- **Popup → Garmin Connect** (with a Garmin Connect tab active): *Scan recent rides*,
  tick the rides, choose a mode and click *Patch selected*.
- **In-page**: on `connect.garmin.com/app/activities` a **Patch Zwift Rides** button opens
  a slide-over panel; on `connect.garmin.com/app/activity/<id>` a **Patch to Garmin
  Device** button patches that ride. The buttons follow Garmin Connect's single-page
  navigation.
- **Popup → Offline Patcher**: drag-and-drop a `.fit` or `.zip` to get a patched
  `.fit` download. No network requests are made.

Modes:

| Mode | Behaviour |
|---|---|
| **Replace original** | Upload patched copy → rename it to the original title → delete the original (only if the previous steps succeeded). |
| **Keep both** | Upload patched copy and rename it; keep the original. |
| **Download patched .fit only** | Patch and download locally; nothing changes on Garmin Connect. |

## Privacy

- Permissions: `storage` (to remember your device profile and mode) and `activeTab`;
  host access is limited to `https://connect.garmin.com/*`.
- No telemetry, analytics, remote code or third-party servers.
- Your Garmin credentials are never read or stored; requests reuse the browser's existing
  Garmin Connect session cookies, same-origin.
- The offline patcher and reference-file import work entirely offline.

## Development

```bash
npm install
npm test          # Vitest unit tests
npm run typecheck # TypeScript
npm run build     # dist/chrome, dist/firefox, release/*.zip
npm run icons     # regenerate PNG icons
```

### Project layout

```
src/fit/            Pure TypeScript FIT reader, CRC16, inspector and patcher (+ zip extraction)
src/garmin/api.ts   Garmin Connect same-origin client
src/garmin/pipeline.ts  Safe per-activity replace pipeline
src/garmin/detect.ts    Device auto-detection
src/garmin/devices.ts   Garmin model → FIT product id presets
src/content/        In-page buttons and slide-over panel
src/popup/          Popup UI (Garmin Connect / Offline Patcher / Device Setup)
manifests/          Chrome and Firefox MV3 manifests
scripts/            esbuild build, icon generator, zip packager
tests/              Vitest tests with synthetic FIT fixtures
```

## Disclaimer

Use this only for your own activities and in accordance with Garmin's and Zwift's terms.
The authors are not responsible for how you use it.

## License

MIT
