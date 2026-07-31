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

### Verified against Google, not against our own flag

The `needsReauth` flag could itself be stale, so the refresh token was replayed
directly to Google:

```
POST https://oauth2.googleapis.com/token  (grant_type=refresh_token)
{"error":"invalid_grant","error_description":"Token has been expired or revoked."}
```

Google's own answer. The row is intact (`refresh_token` present, 103 chars,
`email: accounting@wininpr.com`) and worthless.

### The 07-28 outage was never actually recovered

`oauth_tokens._id = 115099563998956967825:accounting-at-wininpr-com` has
`updatedAt: 2026-07-28T20:48:06Z` and has not been written since. The 07-28
ingest death began at 20:49Z, one minute later. So there has been no successful
refresh and no successful reauth for the deposit mailbox in three days. Today's
13:30Z `lastRefreshErrorAt` is just the newest sweep restating a three day old
fact, not a fresh failure.

Read together with Cause 1, the sequence is one story: the mailbox died on 07-28,
the reconnect attempted today at 12:44Z landed on the wrong Google account, and
the poller has been reading a personal inbox ever since.

## The app login cookie does not help

Checked because it is the obvious hope. It does not, for two independent reasons.

**There is no app login for that address.** `cao_platform.sessions` holds 6
sessions across 3 users, and `users` holds exactly three records:
`travisedwarddayton@gmail.com`, `travis.dayton@realtimedata.ai`, and
`cdevarona5@gmail.com`. `accounting@wininpr.com` has never signed into the app.
Carlos's `users` row shows `lastLoginAt: 2026-07-31T12:43:53.776Z` as
`cdevarona5@gmail.com`, and `winin_deposit_source.setAt` is
`2026-07-31T12:44:11.928Z`. Eighteen seconds apart. He signed in personally and
the connect flow bound the account the session was already on.

**A session cookie is not a mailbox credential anyway.** `connect.sid` resolves
to a session document carrying `{userId, email, name, picture}` and nothing else.
Identity only, no Google tokens, no Gmail scope. Reading a mailbox goes through
the separate grant in `oauth_tokens`, which is why
`accounting-at-wininpr-com` exists there as its own row under Carlos's userId
(secondary linked mailbox, per src/winin/user_config.ts). Even a correct app
login as `accounting@wininpr.com` would grant identity and still not grant
`gmail.readonly`.

No Gmail cookie is captured anywhere in this deployment. `cao_extension_tokens`
is empty and the only browser extension in the repo is `cao-uber-bridge`, which
is the Uber Eats and R365 path, not Gmail.

Google has revoked the only stored credential, so an interactive consent as
`accounting@wininpr.com` is required.

**Corrected 2026-07-31 after re-grounding.** An earlier version of this section
said the password would have to come from Carlos. That was wrong and it cost
time. The accounting mailbox is layer 4 of the four-login table in the
`winin_credentials` ledger, and the password is recorded there along with the
engineered path: raw IMAP is dead because Google turned off basic auth, so the
route is the app's own Gmail OAuth flow from a logged-in cao session. Anyone with
a browser and that ledger can complete this; it does not need Carlos and it does
not need the sidecar.

### But the app login IS a full credential, and that changes the fix

Worth stating plainly because it is counterintuitive: since 839a81e the app login
is not identity only. `LOGIN_SCOPES = [...GMAIL_SCOPES, userinfo.profile]` and
`generateAuthUrl` sends `access_type: 'offline'`, `prompt: 'consent'`
(src/auth.ts). A successful login therefore returns a refresh token with Gmail
scope, routes to `persistGmailToken`, writes `oauth_tokens`, and calls
`markAccountHealthy`. So signing into the app AS `accounting@wininpr.com` really
does restore the mailbox credential in one pass. That is the better recovery
path, not a separate reconnect.

### It has not happened on this deployment

The absence of a session proves little, since sessions expire. Ownership proves
it. `registerIdentity` writes `upsertEmailAccount({_id: accountId, userId:
googleId})`, so a direct login stamps the account with THAT mailbox's own Google
sub. What is actually stored:

```
emailAccounts  _id: accounting-at-wininpr-com   userId: 115099563998956967825
               createdAt: 2026-07-21T20:48:21.026Z
emailAccounts  _id: cdevarona5-at-gmail-com     userId: 115099563998956967825
               createdAt: 2026-07-21T20:44:54.704Z
```

Same userId, and it is Carlos's personal Google sub. Three minutes and 27 seconds
apart. That is the signature of signing in as yourself and then linking the
accounting mailbox, which stores under the linking user. A login by
`accounting@wininpr.com` would have produced a fourth, distinct sub.

`users` confirms it independently: three records, none of them
`accounting@wininpr.com`, and the collection has no TTL index (only `_id_`), so
nothing ages out. `registerIdentity` upserts the user row unconditionally, before
any token branch, so even a login that failed to carry Gmail scope would have
left a permanent row. There is none.

What is remembered as "logging in with accounting@" was real, but it was the
Google consent screen for the mailbox LINK. That consent created the token on
07-21 and last refreshed it on 07-28 at 20:48Z. It is the grant Google has now
revoked.

### The Cloud Run copy is not the explanation either

`gcloud run services list` shows `cao-agent-platform` in project
`spring-iris-316216`, so a second place to log in does exist on paper. It is not
serving: `https://cao-agent-platform-we53kffunq-uc.a.run.app/` answers HTTP 500,
the `-uk` URL answers 503, the newest revision is `00004-vws` from
2026-05-17T15:21Z, and the project has billing disabled (Secret Manager refuses
with `BILLING_DISABLED`, so it cannot even read its own `cao-mongo-uri`). No
login has landed there.

## What was built (2026-07-31, not yet deployed)

Step 3 below used to be a thing a human had to remember. It is now a node on the
login graph.

`src/winin/deposit_source_binding.ts` is the decision, pure and testable in the
same shape as `source-router.ts`, because it decides which mailbox the money path
reads. `maybe_bind_deposit_source` in `src/auth/login-graph.ts` runs it after the
token branch and is the only thing that acts on it. Both branches route through
the node, so an identity-only login also produces an explicit "did not bind, here
is why" line rather than silence.

Every path is fail-closed. The default answer is "leave the deposit source
alone"; a rebind needs a positive, configured reason:

| situation | outcome |
| --- | --- |
| login carried no full-scope Gmail token | refuse, `no_gmail_grant` |
| address is in `WININ_DEPOSIT_MAILBOX` | **bind**, `designated_mailbox` |
| a designation exists, address is not in it | refuse, `not_designated` |
| no designation, address IS the bound one | **bind**, `heal_current_mailbox` |
| no designation, anything else | refuse, `no_designation` |
| binding already identical | no write, `already_bound` |
| store unreachable | refuse, login unaffected, old binding intact |

Two properties worth stating because they are the load-bearing ones. A
designation is authoritative in BOTH directions: the listed mailbox can take the
binding back from a wrong one, and nobody else can take it from a right one. And
with nothing configured, the only automatic write left is re-stamping the mailbox
that is already bound, which cannot change which inbox is read.

`WININ_DEPOSIT_MAILBOX` is config, not a Winin literal. Nothing in the module
knows what wininpr.com is; any tenant sets their own.

Covered by `tests/winin-deposit-source-binding.test.ts` (the decision) and
`tests/auth-login-binds-deposit-source.test.ts` (the wiring, real LangGraph, only
leaf deps mocked). Full suite green: 977 passed, 2 skipped, 56 files.

### Deployed 2026-07-31 ~15:10Z on explicit instruction

The window concern was raised and overruled, which is the operator's call to
make. Only the `agents` service was rebuilt and recreated
(`docker compose up -d --no-deps agents`). `winin-vpn` was deliberately not
touched and still shows `Up 7 hours (healthy)`, so the live IWCS session and its
Xvfb display survive; `mongodb` and `neo4j` were likewise left alone at 5 days
up. Verified after the swap:

```
WININ_DEPOSIT_MAILBOX=accounting@wininpr.com   (present in the new container)
/app/dist/winin/deposit_source_binding.js      (present)
maybe_bind_deposit_source                       (6 hits in dist/auth/login-graph.js)
[winin-poller] scheduled — every 180s, batch=25
:3100 → 200,  https://cao.realtimedata.ai/ → 200
```

Nothing was cleared and nothing was rebound by hand. The first sweep on the new
build still reads `fetched=25 quarantined=25 created=0`, which is correct: the
code changes what a LOGIN does, and no login has happened yet.

## The accounts page was reporting a revoked grant as "Connected"

Found 2026-07-31 15:13Z from a screenshot of `/auth/setup`, which listed
`accounting@wininpr.com` as green **Connected** at the same moment Google was
answering `invalid_grant` for it. That screen is why nobody clicked reconnect.

Cause: the server-rendered page asked `hasToken()` alone, which proves only that
a row exists in `oauth_tokens`. A revoked grant does not delete the row — the
token-refresher sets `needsReauth` on the ACCOUNT instead. `/api/email/accounts`
had already been fixed this way (`tokenPresent && !a.needsReauth`); this page
never was, so the JSON API and the HTML page disagreed about the same account.

Now it renders three states, and a broken one carries the provider's own words,
when they were first said, and its own reconnect link:

```
✅ Connected
⚠️ Reconnect needed   invalid_grant · since 2026-07-31 13:30Z   [Reconnect Gmail]
❌ No token
```

## The connect flow that caused this is now gated too

`/auth/google/callback` with `state=add:<userId>:winin` called
`setWininDepositSource` unconditionally on whatever address came back. That is
the line that bound the money path to a personal inbox at 12:44Z: the Winin
setup UI was used, and Google's chooser was already sitting on the wrong
account.

It now runs the same `decideDepositSourceBinding` as the login path, with
`explicitIntent: true`. The click is still honoured — an explicit connect IS an
operator naming the mailbox, and refusing there would deadlock first-time setup
on a fresh deployment — but `WININ_DEPOSIT_MAILBOX`, where configured, overrules
it. A refusal logs `[winin-connect] REFUSED to bind the deposit source to …`
rather than passing silently, because a quiet no-op here is how an operator ends
up believing the money path moved when it did not. The mailbox still links and
is still readable; only the deposit binding is withheld.

Deployed in the same pass. 981 tests pass.

## Disconnecting the operator, and what a session does not reach

Asked for at 15:2xZ: force the operator back through a login. Two separate
things had to happen, and knowing why is the useful part.

**Sessions.** Deleted 3 rows from `cao_platform.sessions` carrying userId
`115099563998956967825`. Travis's 3 sessions were left alone. That ends browser
access and nothing else.

**The binding is not in the session.** `winin_deposit_source` is a
deployment-wide singleton, so killing every session in the database left the
Finance view still reporting a healthy green connection to
`cdevarona5@gmail.com`: `/api/winin/emails/config` read `configured: true`, and
`tokenPresent` was genuinely true because that account's token row exists and its
`needsReauth` is false. Logging a person out does not disconnect the mailbox the
poller reads. Cleared it explicitly, with the prior value backed up first:

```json
{"_id":"source","userId":"115099563998956967825","accountId":"cdevarona5-at-gmail-com",
 "address":"cdevarona5@gmail.com","provider":"gmail","setAt":"2026-07-31T12:44:11.928Z"}
```

Consequence, and it is the designed one: the poller now returns `skel('no_source')`
and logs `sweep skipped (no_source)` instead of `sweep ok`. That is a better line
than the one it replaced, which claimed success while ingesting nothing. The
Finance view presents the connect screen rather than an empty ledger.

The IWCS side was deliberately not touched: `winin-vpn` still shows
`Up 7 hours (healthy)` and the Citrix worker still has its 6h52m of uptime.
"Connected to IWCS" is a different connection from the deposit mailbox, and
killing that session is its own outage.

## Google was never asking which account

The last hole, and the one that would have made the forced re-login pointless.
Both OAuth URLs sent `prompt=consent`, which lets Google silently reuse whatever
account the browser is already signed into and never show the chooser. That is
mechanically how the 12:44Z reconnect completed on a personal account. Forcing a
logout without fixing it would most likely have re-authenticated the same wrong
account.

Both the login URL (src/auth.ts) and the connect URL (src/email/oauth.ts) now
send `prompt=consent select_account`, and `login_hint` pre-selects the intended
address rather than merely permitting it: the reconnect button on a broken row
hints that row's own address, and the winin connect URL hints the first entry in
`WININ_DEPOSIT_MAILBOX`.

### Composio was checked as an alternative credential and is not one

Worth recording so nobody re-runs it. Composio holds ten Gmail connections for
this workspace; exactly one is `ACTIVE`, `ca_5Ex07kSuV_A4`, and `GMAIL_GET_PROFILE`
resolves it to `travisedwarddayton@gmail.com`. Every other connection is
`EXPIRED`, and none of them, active or expired, belongs to
`accounting@wininpr.com`. There is no second credential for the deposit mailbox
anywhere in this system.

### So the corrected recovery, in order

1. Sign into the app as `accounting@wininpr.com` and grant Gmail scope. This
   writes a fresh `oauth_tokens` row and clears `needsReauth`.
2. Expect the key to CHANGE. `saveToken(googleId, accountId)` writes
   `_id = ${accounting's own Google sub}:accounting-at-wininpr-com`, not the
   existing `115099563998956967825:...` row, and `upsertEmailAccount` rebinds the
   `emailAccounts` row to that new sub.
3. Repoint the deposit source. Login does NOT touch it. `setWininDepositSource`
   is only called from the winin email routes in src/server.ts, so
   `winin_deposit_source` keeps naming Carlos's userId and the personal mailbox
   until someone changes it. Ingest stays dead until step 3 is done.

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


## Driven, 2026-07-31 18:29Z: the ledger password is STALE

`scripts/connect-winin-deposit-mailbox.ts` now exists and drives the flow end to
end: real Chromium on its own X display (`:97` via xvfb-run, never `:99`), through
`/auth/login`, Google identifier, password, the unverified-app interstitial and
the consent screen, and it asserts via `/api/me` WHICH account it signed in as
before reporting anything. Same shape as scripts/login-r365.ts, which is the
as-built pattern here for a third party with no safe programmatic surface.

One attempt was made with the layer-4 value from the `winin_credentials` ledger.
Google's answer, on screen at `/tmp/winin-oauth/05-after-password.png`:

```
Welcome
accounting@wininpr.com
Enter your password
⚠ Your password was changed 3 months ago
```

So the account exists, the identifier is right, the OAuth client accepts it (the
flow reached the password challenge carrying the full gmail.readonly/modify/send
scope set), and `prompt=consent select_account` is confirmed live in the auth
URL. **Only the password is out of date** — the ledger value predates a change
made around April 2026 and has been wrong the whole time it was labelled
authoritative.

STOPPED after one attempt. No second guess was made: this repo already carries
the record of what blind credential retries cost on the IWCS side, and the rule
that came out of it is do not guess a fourth password.

What is needed is the CURRENT Google password for `accounting@wininpr.com`, or a
reset of it. With that value in hand this is one command:

```
WININ_MAILBOX_EMAIL=accounting@wininpr.com WININ_MAILBOX_PASSWORD='...' \
  xvfb-run -n 97 -s '-screen 0 1400x1000x24' \
  npx tsx scripts/connect-winin-deposit-mailbox.ts
```

That single run writes the token, clears `needsReauth`, and binds the deposit
source, and the poller picks it up within 180 seconds. None of it needs the
sidecar, the VPN, or IWCS.
