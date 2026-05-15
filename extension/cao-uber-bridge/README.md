# CAO Uber Bridge

A tiny Chrome extension that hands the operator's logged-in Uber Eats
Manager session to the CAO platform so weekly payout reconciliations run
automatically. Zero config — install and click.

## Install (one time)

1. Open `chrome://extensions` in Chrome.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked**.
4. Pick the `extension/cao-uber-bridge/` folder in the CAO repo.
5. A 🥡 icon appears in Chrome's toolbar. (Pin it via the puzzle-piece menu
   if it doesn't show.)

That's the only setup. No URL to type, no token to paste.

## Each session (every 30–90 days, when the Uber session expires)

1. In the **same** Chrome, sign in to the CAO dashboard (Google OAuth, as
   usual).
2. In the same Chrome, open `merchants.ubereats.com` and sign in. Use
   **Continue with Google** to skip Uber's puzzle.
3. Click the 🥡 toolbar icon → **Sync to CAO**.
4. Popup confirms `Connected · N cookies · ledger: X ensured`.
5. Switch to the CAO dashboard tab; transaction cards have appeared.
   Click **Approve & post** on each row you want committed to R365.

## What it does

On **Sync to CAO**, the extension:

1. Reads the operator's CAO session cookie (`connect.sid`) via the
   `chrome.cookies` API — the one part of the browser sandbox extensions
   are allowed to access.
2. Reads all cookies for `*.uber.com` and `*.ubereats.com`.
3. Reshapes them into Playwright `storageState` JSON format.
4. POSTs to the CAO server with the session cookie as `Authorization:
   Bearer …` (the server unsigns it + looks up the session in Mongo).
5. Server persists the Uber cookies → ledger auto-populates → preview
   fan-out fires → cards appear on the dashboard.

No password ever flows through the extension. No file is written to disk.
The only network the extension contacts is your CAO server.

## Permissions

Declared in `manifest.json`:

```json
"permissions":      ["cookies", "storage"],
"host_permissions": [
  "https://*.uber.com/*",
  "https://*.ubereats.com/*",
  "https://cao-agent-platform-we53kffunq-uk.a.run.app/*",
  "https://cao-agent-platform-932864517975.us-east4.run.app/*"
]
```

The extension can read cookies only for those four hosts. Not Gmail, not
banking, not anything else.

## File layout

```
manifest.json   — MV3 manifest with the four allowed hosts
background.js   — service worker: collect cookies + POST to CAO
popup.html/js   — toolbar popup (status + Sync button)
icons/          — 16/48/128 toolbar icons
```
