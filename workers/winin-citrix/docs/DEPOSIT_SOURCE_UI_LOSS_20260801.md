# The only control that could arm the deposit poller was deleted by a bug fix

**2026-08-01.** Asked where the connect-inbox button was on the Sportsbook Finance page.
It was not there. It had not been there since 2026-07-25, and it was absent from all
three golden checkpoints.

## What was actually on disk

`public/app.js` contained exactly one occurrence of `renderWininInboxSetup` — the
definition at line 3685. Zero call sites. The same held at `golden-2026-07-27`,
`golden-2026-07-27.2`, `golden-2026-07-27.3` and `main`, and in the running
`cao-agent-platform-agents-1` container, whose `public/app.js` was byte-identical to
`main` (md5 `99b2006095457e277b8b7418792f4da7`).

`renderWininConnectedBanner` (line 3749) was orphaned the same way. That one carried the
`disconnect` link, the `force sweep now` link and the `preview` link.

So a grep for the button's renderer found it, the UI did not have it, and both facts were
true at once.

## How it went

Commit `84158e0`, 2026-07-25 — *"sportsbook: Finance tab = IWCS ledger (source of truth),
today (PR)"*. `loadWininLedger()` used to open with:

```js
const cfgResp = await fetch('/api/winin/emails/config');
if (!cfgResp.ok) throw new Error(`emails/config ${cfgResp.status}`);
const cfg = await cfgResp.json();
if (!cfg.configured || !cfg.tokenPresent) { renderWininInboxSetup(cfg); return; }
...
renderWininConnectedBanner(cfg);
```

That `throw` surfaced as **"Failed to load ledger: emails/config 502"** and killed the whole
tab. The fix repointed the ledger at the lakehouse and deleted the fetch. Both banner
renderers were consumers of the `cfg` object that fetch produced, so both went with it.

The commit message says *"Same Finance pattern kept (connection banner + summary tiles +
styled table + footer + 4s refresh)"*. That claim is true of `#winin-conn-banner` — the
IWCS tunnel banner painted by `pollWininConnection()`. It is a **different banner** from
`#winin-source-banner`, the inbox one, which was not kept. Two things named "the connection
banner"; one survived; the message recorded the survivor.

Worth recording: the route it was blamed on could not have caused the crash it was blamed
for. `/api/winin/emails/config` at `84158e0^` reads Mongo only — `getWininDepositSource()`
plus `hasToken()`, with the Composio status call already wrapped in `.catch()`. It holds no
reference to `WININ_SIDECAR_URL`. The sidecar coupling was real, but it lived in the
`/api/winin/ledger` routes. The config fetch was swept out next to it.

## What it cost

`winin_deposit_source` holds **0 documents**. `src/winin/poller.ts:77` reads it, finds
nothing, and returns `skel('no_source')`:

```
[winin-poller] sweep skipped (no_source)      × 334 since container start 2026-07-31 19:33
```

Every 180 seconds, for as long as the logs go back, and the empty collection predates the
container. The `POST /api/winin/emails/config` route that sets the designation was never
removed — but the connect flow and the connected banner were the only two callers of it in
the entire frontend. Deleting them left the backend intact and unreachable.

`oauth_tokens` still holds a live row for `accounting-at-wininpr-com` (updated 2026-07-28).
Nothing needs re-consenting. Only the designation is missing.

## Why nothing alerted

Deposit-email ingest has two independent paths, and only one of them broke:

| path | mechanism | state |
|---|---|---|
| `gmail_ledger_sync.mjs` | host cron every 3 min → `/ingest-emails` on :8140 → `CAO.sportsbook_emails` | healthy, 20,651 rows |
| `src/winin/poller.ts` | in-app, every 180s, needs `winin_deposit_source` | inert, `no_source` |

GOLDEN.md's *"The Gmail poller is healthy and still feeding the queue"* is a true statement
about the first path. The Finance tab kept rendering a correct, fresh ledger throughout,
because the ledger reads the lakehouse that the first path fills. A healthy surface sat
directly on top of a dead one.

This is the failure family GOLDEN.md already names: **empty-but-true signals, and guards
that cannot fire.** Add to it: *a control whose deletion is invisible because a second path
covers for it.*

## The fix

`#winin-inbox-slot`, its own div above the summary strip, painted by
`syncWininInboxBanner()`:

- decoupled from the ledger load — a non-200 on `/config` now leaves the slot alone
  instead of throwing into the ledger's error path, which is the coupling that got the
  button deleted in the first place
- connected + live token → the chip, with `disconnect` / `force sweep` / `preview` back
- otherwise → the connect card, which no longer takes the page over; the ledger reads a
  different feed and must never be hidden by an unset OAuth designation
- 30s TTL, because the ledger ticks at 4s and the config read costs two Mongo lookups

`tests/winin-inbox-connect-button.test.ts` drives the real `public/app.js` in a VM with a
DOM stub. Seven cases, including one that fails if either renderer is ever left with a
single occurrence in the file again. Verified to fail 7/7 against `main` and pass 7/7
against the fix.

## Still open

The button being back does not arm anything. `winin_deposit_source` is still empty, and
designating a source starts the ingest graph producing deposit proposals. That is a
money-path decision and it is Travis's to make, from the UI, deliberately.
`WININ_EXECUTE_ENABLED` remains unset, so no posting either way.
