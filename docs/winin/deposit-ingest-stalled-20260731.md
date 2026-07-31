# Deposit ingest is running and ingesting nothing (2026-07-31)

Status at 2026-07-31 14:46Z (10:46 AST). Measured, not inferred. Every number
below came from the running container, the running Mongo, or the container log.

## The symptom

Nothing new appears on the Winin finance surfaces. No proposals, no ledger rows.

## The poller is alive

`cao-agent-platform-agents-1` (pid 3376483 in container, started 15:02 CEST) logs:

```
[winin-poller] scheduled - every 180s, batch=25, first run in 30s
[winin-poller] sweep ok fetched=25 created=0 updated=0 saved_unread=0 refund=0 quarantined=25 parse_failed=0 duplicate=0 submit_failed=0
```

That same line repeats for every sweep since boot. Thirty five sweeps logged, all
identical. The poller is not stuck, not crashed, not skipped. It reads 25
messages every three minutes and throws all 25 away.

## Cause 1: the poller is bound to the wrong mailbox

`cao_platform.winin_deposit_source`:

```json
{"_id":"source","userId":"115099563998956967825",
 "accountId":"cdevarona5-at-gmail-com","address":"cdevarona5@gmail.com",
 "provider":"gmail","setAt":"2026-07-31T12:44:11.928Z"}
```

The money path is reading a personal Gmail, not `accounting@wininpr.com`. Nothing
in that inbox comes from `*.evertecinc.com`, `*.athmovil.com`, `*.cash.app` or
`*.square[up].com`, so `routeDepositEmail` (src/winin/source-router.ts) returns
`unknown_sender` for every message and `deposit-ingest-graph` marks all 25
`quarantined`. Correct behaviour by the router. Wrong input.

This is the exact binding failure already written up in the `/auth/logout`
comment in src/server.ts. The logout fix is deployed (present in
/app/dist/server.js, built 09:02) but it only prevents a stale binding from
outliving a session. It does not undo a wrong binding made inside a live one.

## Cause 2: the correct mailbox has a dead Google grant

`cao_platform.emailAccounts`:

```json
{"_id":"accounting-at-wininpr-com","address":"accounting@wininpr.com",
 "userId":"115099563998956967825","needsReauth":true,
 "lastRefreshError":"invalid_grant","lastRefreshErrorAt":"2026-07-31T13:30:13.596Z"}
```

So repointing `winin_deposit_source` back at `accounting-at-wininpr-com` is not
enough on its own. The refresh token for that account is revoked or expired. The
token row still exists in `oauth_tokens` (last written 2026-07-28T20:48Z), which
is why presence checks keep looking healthy. Same class of failure as the
2026-07-28 13.4 hour silent death.

Also carrying `invalid_grant` as of 13:02Z today, unrelated to the money path but
worth knowing: `travis-dayton-at-realtimedata-ai`.

## Cause 3: nothing alarms on a 100 percent quarantine rate

src/winin/poller.ts logs `sweep ok` when `fetched=25, quarantined=25, created=0`.
A sweep that ingests zero out of twenty five is not ok. There is no threshold, no
notification, no dashboard state for it. The 07-28 lesson was that a zero on a
90 per day feed is an alarm. A full quarantine sweep is a louder one, and it is
still silent.

## What has to happen

1. Someone with access to `accounting@wininpr.com` reconnects it through the CAO
   connect flow. Composio managed OAuth is disabled in this deployment
   (`COMPOSIO_GMAIL_AUTH_CONFIG` is commented out in .env), so the flow is
   first party Google OAuth at `/api/winin/emails/connect-url`. The Google
   account chooser must land on `accounting@wininpr.com`. Picking the wrong
   account at that screen is what produced Cause 1.
2. Confirm afterwards that `winin_deposit_source.address` reads
   `accounting@wininpr.com` and that `emailAccounts` for it has
   `needsReauth: false`.
3. Watch one sweep. `quarantined` should drop well below `fetched`.

## Timing note

`WININ_LIVE=true` and `WININ_MARK_READ_DISABLED=1` on the running container. The
agreed live testing window is 8PM to 6AM AST. It is currently 10:46 AST, so a
reconnect now starts real ingest inside the working day. That is a decision, not
a detail.

## Follow up work this exposes

- Alert or refuse when a sweep quarantines everything it fetched.
- Surface the bound deposit address prominently on the finance view, not only
  behind the config endpoint. A binding nobody can see is how this happened
  twice.
