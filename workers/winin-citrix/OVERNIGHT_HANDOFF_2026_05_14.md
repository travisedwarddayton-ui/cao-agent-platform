# Overnight handoff — Winin sidecar deploy + readiness test

**Date:** 2026-05-14 ~02:30 UTC
**Branch / HEAD:** `perf-fanin-and-langgraph-2026-05-09` at `a520814`
**Cloud Run revision:** `cao-agent-platform-00053-6gz` (us-east4)
**VPN VM service:** `winin-worker.service` on `winin-vpn-gw` (us-central1-a)

## TL;DR

🟢 **Pipeline is end-to-end wired and verified.** Every layer of the
sidecar architecture is alive. The kill switches remain ON (correct
D9 posture). The remaining work to enable live deposits is **purely
configuration**, not code.

## Live probe summary

Run from any machine with `gcloud` + `WININ_WORKER_TOKEN` in env:

```bash
WININ_WORKER_TOKEN=$(gcloud secrets versions access latest --secret=winin-worker-token) \
  tsx scripts/winin-readiness-probe.ts
```

Last run output:

```
✅ PASS      TS service liveness                 HTTP 200
✅ PASS      Winin module health                 status=ok, auditRows=2
✅ PASS      IWCS driver resolution              driverMode=live
✅ PASS      Sidecar handshake (Cloud Run → VM)  session=warm executeEnabled=false nickname=Dev
⚠️  EXPECTED  Activation gate                     WININ_OPERATOR_MEMO env not set
⚠️  EXPECTED  Activation gate                     Sidecar reachable but WININ_EXECUTE_ENABLED=false
✅ PASS      Audit collection                    winin_deposit_events reachable, count=2
✅ PASS      Pending proposals view              5 pending row(s) reachable

Summary: 6 pass · 2 expected-blocker · 0 fail
⚠️  Pipeline is wired but kill switches are on (expected D9 posture).
```

## Production state observed

- **1,133 pending Winin proposals** worth **$39,659.30** ingested and parsed
  (largest individual: $1,500). All in `status: pending` awaiting approval.
- Audit collection has 2 historical rows from prior graph runs (pre-bridge).
- Sidecar `session_state: warm` — Citrix session opens lazily on first
  /verify and stays alive across requests, exactly as designed.
- Sidecar journal shows incoming traffic from `10.8.0.2` (VPC connector
  range) — Cloud Run → VPC → VM path is verifiably live.

## Cloud Run revisions deployed tonight

| Rev | Why | Status |
|-----|-----|--------|
| 00049-fkr | First TS deploy with sidecar driver code | rolled forward |
| 00051-jdh | Added VPC connector + WININ_LIVE=true env | rolled forward |
| 00052-82n | ESM `require` fix | rolled forward |
| 00053-6gz | Sidecar handshake in /api/winin/health | rolled forward |
| 00054-smb | **Current** — preflight gate prevents stuck-approved rows | **serving 100%** |

## Bugs found and fixed during dry-run (committed)

### #1: ESM `require is not defined`
- **Symptom:** `/api/winin/health` returned `driverMode: misconfigured` with
  `driverError: "require is not defined"` after setting `WININ_LIVE=true`.
- **Cause:** `resolveIwcsDriver()` used `require()` for lazy loading of
  `CitrixSidecarDriver`. The Cloud Run container is ESM (`type: module`),
  which has no `require`.
- **Fix:** Static import at the top of `iwcs-driver.ts`. Module load is
  free; the class constructor (which validates env) still only runs when
  `WININ_LIVE=true`. Committed in `c4d280a`.

### #2: Playwright sync API thread affinity
- **Symptom:** `POST /verify` returned 500 with `"It looks like you are
  using Playwright Sync API inside the asyncio loop"`.
- **Cause:** FastAPI sync route handlers run in a multi-thread pool;
  Playwright sync is bound to the thread that called
  `sync_playwright().start()`. Subsequent requests from different
  threads tripped Playwright's internal asyncio check.
- **Fix:** Replaced the singleton + `threading.Lock` with a **dedicated
  worker thread** (`_pw_thread`) that owns all Playwright operations.
  Route handlers push closures via `_pw_requests` queue and block on a
  private response queue. No asyncio. This also serializes Citrix ops
  naturally — one worker, one queue, no contention. Committed in `a520814`.

### #4: Approve handler left rows stuck at 'approved' on gate failure
- **Symptom (latent, not yet observed in prod):** if a human clicked
  Approve while `WININ_OPERATOR_MEMO` was unset, the customer-store
  row flipped to `approved` BEFORE the graph's `runGate` failed —
  leaving the row in a state that needs `/reject` or env-fix +
  `/execute` to clear.
- **Cause:** the gate ran INSIDE the graph (correct for cron/retry
  callers) but AFTER the Mongo flip (incorrect for HTTP callers).
- **Fix:** added `preflightCheck(doc)` in `approve-and-execute.ts`,
  mirroring runGate's conditions. Both `/approve` and `/execute`
  handlers call it BEFORE invoking the graph. Returns 412 with
  `activationBlocker: true` so the UI can distinguish "deferred
  pending activation" from "rejected". `runGate` stays in the graph
  as defense-in-depth for any non-HTTP caller. Committed in `e013f29`.

### #3: systemd `ProtectHome=true` hid Playwright's browser cache
- **Symptom:** After #2 was fixed, `/verify` returned 500 with
  `"BrowserType.launch: Executable doesn't exist at /home/winin/.cache/
  ms-playwright/.../chrome-headless-shell"`. The file was readable
  manually but invisible to the service.
- **Cause:** The systemd unit's `ProtectHome=true` hardening blocks
  `/home/winin/` access even though the service runs as that user.
- **Fix:** Set `PLAYWRIGHT_BROWSERS_PATH=/var/lib/winin-worker/
  playwright-browsers` in the unit (already in `ReadWritePaths`).
  Install Chromium with this env var set. Committed in `a520814`.

After all three fixes, `/verify` travels the **full** path and fails
only at `page.goto()` with `ERR_NAME_NOT_RESOLVED` because
`STOREFRONT_URL` is still a placeholder — the only remaining gate.

## Tests delivered

### tests/winin-prod-readiness.test.ts — 5 scenarios, 13 assertions

Drives `runWininDepositGraph` against the **REAL** `CitrixSidecarDriver`
code (with a fake fetch underneath). Every snake↔camel transform, bearer
header, and timeout in the production driver is exercised.

1. **Happy path** — `/healthz` ok, `/verify` clean wallet, `/deposit`
   success → graph reaches saved, `recordExecution` writes
   `executed` exactly once with correct ledgerRef/balances, audit row
   `saved/saved`, customer lock released.
2. **Compliance refusal** — `/verify` returns `compliance_block: "...Closed..."`.
   Graph refuses with `compliance_refused`, **never** calls `/deposit`,
   audit row `failed/compliance_refused`.
3. **Name mismatch** — `/verify` returns a different customer name.
   Graph refuses with `name_mismatch`, **never** calls `/deposit`.
4. **Balance drift** — `/deposit` reports success but `balance_after`
   doesn't match the email amount. TS strict-zero catches the
   over-credit; graph fails with `balance_drift`, audit row
   preserves the IWCS ledgerRef for forensics.
5. **Pattern B no-retry** — `/deposit` throws (network reset). Graph
   fails with `iwcs_execute_failed`, calls `/deposit` **EXACTLY ONCE**
   (a retry could double-credit). Audit row contains the explicit
   "DO NOT retry" message.

### scripts/winin-readiness-probe.ts — live deployment probe

8-layer end-to-end probe of the deployed system. Exit 0 when fully
wired (with EXPECTED blockers acceptable), exit 1 with operator-
actionable next steps when broken. Use for CI / cron / manual checks.

### Test counts
- TypeScript (vitest): **271 passing** (was 239 at end of prior session;
  +33 across `winin-citrix-driver` + `winin-approve-and-execute` +
  `winin-prod-readiness`)
- Python (pytest): **77 passing** (unchanged from prior session)

## Remaining activation gates (your call when ready)

In order:

1. **Get bot nickname from Carlos.** Set `WININ_OPERATOR_MEMO` on
   Cloud Run:
   ```bash
   gcloud run services update cao-agent-platform --region=us-east4 \
     --update-env-vars=WININ_OPERATOR_MEMO=<nickname>
   ```
2. **Add Citrix StoreFront credentials to Secret Manager.** Create
   `winin-citrix-username` + `winin-citrix-password` (or similar
   names matching what the VM env expects).
3. **Update the VM's `/etc/winin-worker/env`** with the real
   `STOREFRONT_URL` (likely `https://10.101.116.41`), real
   `STOREFRONT_USERNAME`, real `STOREFRONT_PASSWORD`. Replace the
   `http://placeholder-not-yet-set` and `placeholder` strings.
4. **Flip the kill switch** on the VM: set
   `WININ_EXECUTE_ENABLED=true` in the env file, then
   `sudo systemctl restart winin-worker`.
5. **Probe one customer.** Call `/role-check` with a known-good Winin
   customer phone — must return `ok=true, adjust_balance_visible=true,
   manage_vouchers_visible=true`. If false: bot's IWCS operator role
   is wrong; do NOT proceed.
6. **Re-run** `tsx scripts/winin-readiness-probe.ts` — should show
   `0 expected-blockers`, `🟢 Pipeline is execute-mode ready.`

When step 6 is green: next human-clicked Approve in the UI will
execute through the graph end-to-end against real IWCS.

## What's NOT proven (and how to think about it)

These layers cannot be verified without real Citrix creds:

- The Python vision agent's IWCS canvas reads (compliance fields,
  customer banner). Tests cover the goal builders + the result schemas,
  but vision agent prompts can only be validated against real IWCS
  rendering. **Mitigation:** strict-zero coherence check on every
  deposit; a misread compliance field defaults to `unknown` which
  refuses; a misread balance trips `balance_drift`.
- The Adjust Balance form layout. Hardcoded dropdown literals
  (`Financial adjustment`, `MFCM Top up of credit account - manual`)
  may not match exactly. **Mitigation:** the deposit goal instructs
  the vision agent to refuse rather than pick a similar option, so
  a mismatch produces `iwcs_execute_failed` with no money moved.
- Vision-agent token cost per deposit (~$0.05–0.20 at current pricing).
  Not a correctness concern; surface in observability later.

## Open items (low priority)

- The two old Cloud Run services (`cao-agents` us-central1 +
  `cao-agent-platform` us-east4) still coexist. Consolidation deferred
  per `project_cao_two_cloud_run_services.md`.
- The Winin VM has firewall rule `cao-db-access` opening 7687/27017
  to `0.0.0.0/0`. Pre-existing, not introduced today. Worth tightening
  separately.
- The Cloud Run service-account currently can read all secrets it's
  granted; tightening to per-secret IAM would be defense-in-depth.

## Files changed tonight (post-session-1 commits)

```
commit a520814 — Playwright threading fix + prod-readiness tests
  src/winin/iwcs-driver.ts                  (require → static import)
  workers/winin-citrix/src/winin_worker/http_server.py
                                            (singleton+lock → worker thread)
  workers/winin-citrix/docker/winin-worker.service
                                            (+ PLAYWRIGHT_BROWSERS_PATH)
  workers/winin-citrix/README.md            (deploy gotchas section)
  workers/winin-citrix/tests/test_http_server.py
                                            (mock _build_client_in_pw_thread)
  scripts/winin-readiness-probe.ts          (NEW — live probe)
  tests/winin-prod-readiness.test.ts        (NEW — 5 scenarios)
```

## Where to pick up

If the activation-gate path looks good: follow the 6-step list above,
re-run the probe, the system is ready.

If something looks off: the live probe is the diagnostic — its output
tells you exactly which layer is broken.

The full audit trail of tonight's work is in this branch's commit
history (`git log perf-fanin-and-langgraph-2026-05-09 -10`).
