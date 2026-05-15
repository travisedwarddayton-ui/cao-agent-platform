# CAO Uber Bridge

A 50-line Chrome extension that hands the operator's logged-in Uber Eats
Manager session to the CAO platform so weekly payout reconciliations can
run on the server.

## Install (one time, ~30 seconds)

1. Open `chrome://extensions` in Chrome.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked**.
4. Pick this folder (`extension/cao-uber-bridge/`).
5. A 🥡 icon appears in Chrome's toolbar. (If hidden, pin it from the
   puzzle-piece menu next to the address bar.)

## Configure (one time, ~30 seconds)

1. Sign in to the CAO dashboard (Google OAuth, as usual).
2. Click the **Uber** agent in the sidebar.
3. Click **"Set up extension"** at the top of the page.
4. Copy the **server URL** and **bearer token** shown.
5. Click the 🥡 toolbar icon → **Options** (link at the bottom of the
   popup), paste both values, click **Save**.

## Use (every 30–90 days, when the Uber session expires)

1. In the same Chrome, open `merchants.ubereats.com` and sign in.
   (Residential IP + real browser → Uber clears its puzzle, or
   one-tap if you use "Continue with Google".)
2. Click the 🥡 toolbar icon.
3. Click **Sync to CAO**.
4. The popup confirms `Connected · N cookies · ledger: X ensured`.
5. Switch to the CAO dashboard tab. Transactions are populated and ready
   to approve.

That's the whole loop. The extension reads cookies for `*.uber.com` and
`*.ubereats.com` only — declared in the manifest. It cannot read Gmail,
banking, or any other domain.

## What gets sent

Just the Uber session cookies, reshaped into the same Playwright
storage-state JSON shape the CAO server already accepts:

```json
{
  "json": {
    "cookies": [
      { "name": "sid", "value": "...", "domain": ".uber.com",
        "path": "/", "expires": 1781730000, "httpOnly": true,
        "secure": true, "sameSite": "None" },
      ...
    ],
    "origins": []
  }
}
```

POSTed to `POST /api/uber-reconciliation/storage-state/upload` with
`Authorization: Bearer <your token>`. Server persists to Mongo and
auto-populates the ledger.

## Privacy / security

- No credentials. The extension never sees a password — Amy types them
  on uber.com directly (or clicks "Continue with Google"); the extension
  only reads the *resulting* session cookies.
- No disk writes. Cookies go straight `chrome.cookies` → HTTPS POST → Mongo.
- No third-party network. The extension contacts only your CAO server.
- Revoke any time by clicking **Revoke** on the CAO setup screen — the
  bearer token stops working immediately. Or remove the extension via
  `chrome://extensions`.

## File layout

```
manifest.json   — MV3 manifest, host_permissions
background.js   — service worker: collect cookies, POST to CAO
popup.html/js   — toolbar popup (status + Sync button)
options.html/js — first-run config (server URL + bearer token)
icons/          — 16/48/128 toolbar icons
```
