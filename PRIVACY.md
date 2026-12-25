# Privacy Policy — Garmin Zwift Patcher

_Last updated: 25 December 2026_

Garmin Zwift Patcher is a free, open-source browser extension for Chrome, Edge, Brave and Firefox. It rewrites the device metadata of Zwift (and other virtual cycling) FIT files so that those rides are recorded as coming from your own Garmin device.

## Summary

**Garmin Zwift Patcher collects no personal data.** It has no servers, no accounts, no analytics and no tracking.

## What we collect

Nothing. The extension collects, transmits and sells **zero** personal or sensitive user data. Specifically, it does **not** collect:

- personally identifiable information, health, fitness or location data
- authentication information (passwords, tokens, cookies)
- web browsing history or user activity
- website content beyond what is needed to perform the patch you request
- analytics, telemetry, usage statistics or crash reports

## Network requests

The extension makes **zero external network requests** to any server other than `https://connect.garmin.com/*`. Requests to Garmin Connect are made only from a `connect.garmin.com` tab you have open, using the browser session you are already signed in with, and only to:

- list your recent activities,
- download the original FIT file of a ride you chose to patch,
- read the device details of one of your own native Garmin activities (for auto-detect),
- upload the patched FIT file, rename it, and — only in *Replace original* mode, and only after the upload and rename succeeded — delete the original Zwift entry.

No data is ever sent to the developer or to any third party.

## What is stored, and where

The extension stores only your chosen settings, locally in your browser (`chrome.storage.local` / `browser.storage.local`):

- your target Garmin device profile: product ID, serial (unit) number, software (firmware) version, and an optional label,
- your preferred patch mode (Replace original, Keep both, or Download patched .fit only).

This data never leaves your browser. You can remove it at any time by clearing the extension's storage or uninstalling the extension.

## Credentials

The extension **never requests, reads, or stores** your Garmin (or any other) username, password, cookies or tokens. It relies solely on the Garmin Connect session already present in your browser.

## Offline FIT Patcher

The **Offline Patcher** tab and the reference-file option in **Device Setup** process `.fit` / `.zip` files **100% locally in browser memory**. These files are never uploaded anywhere.

## Permissions

- `storage` — save your device profile and mode preference locally.
- `activeTab` — detect whether the current tab is Garmin Connect.
- `https://connect.garmin.com/*` — run the in-page tools and call Garmin Connect's own activity endpoints on your behalf.

## Changes

If this policy changes, the updated version will be published in this file in the project repository.

## Contact

Questions or issues: [GitHub Issues](https://github.com/vkrv/garmin-zwift-patcher/issues).

Source code: [https://github.com/vkrv/garmin-zwift-patcher](https://github.com/vkrv/garmin-zwift-patcher)
