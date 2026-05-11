# Winin Deposit Pipeline — Activation Sequence

**Status as of this commit:** infrastructure in production, IWCS write
path fail-closed at the connectivity stage. No customer balance can be
moved by this code until **all five** activation gates below are green.

This document lists the exact unblocks, in order, that take the
pipeline from "deployed and refusing" to "deployed and crediting." Each
gate maps to one or more specific code changes in this repo.

---

## Activation gates

| # | Gate | What's needed | Where it slots in |
|---|---|---|---|
| 1 | Bot nickname | Carlos assigns the bot a distinct IWCS operator memo (NOT `deal approved`) | `WININ_OPERATOR_MEMO` env on Cloud Run |
| 2 | Citrix creds | Username + password for Carlos's Citrix Workspace | Secret Manager: `winin-citrix-username`, `winin-citrix-password` |
| 3 | IWCS creds | Username + password for the IWCS application | Secret Manager: `winin-iwcs-username`, `winin-iwcs-password` |
| 4 | Driver implementation | `src/winin/iwcs-driver-citrix.ts` (the real driver) + update to `resolveIwcsDriver()` | Code change in this repo |
| 5 | Gmail OAuth | Refresh token for `accounting@winpr.pr` | Secret Manager: `gmail-oauth-token-accounting` |

Plus three pipeline plumbing items that are independent of activation
but must land before any email can be processed end-to-end:

| # | Plumbing | What's needed | Where |
|---|---|---|---|
| P1 | Parser samples (G-5) | 2-3 redacted `.eml` per source | Used to write `src/winin/parsers/{ath-movil,cash-app}.ts` |
| P2 | Test phone (G-4) | Real customer phone Carlos can vouch for | Health probe synthetic lookup |
| P3 | Promo catalog (G-3) | IWCS promo dropdown literals | Future Phase 9 |

---

## What this commit ships

```
src/winin/
├── types.ts              184 lines  contracts shared across the pipeline
├── audit_store.ts        180 lines  winin_deposit_events Mongo collection
├── iwcs-driver.ts        165 lines  interface + NotImplementedDriver + WININ_LIVE resolver
├── deposit-graph.ts      355 lines  12-node LangGraph (mirror of dss-commit-graph)
├── source-router.ts       95 lines  ATH-Móvil / Cash App / quarantine routing
└── idempotency.ts         50 lines  (source, transaction_ref) dedup gate

tests/
├── winin-deposit-graph.test.ts    396 lines  29 tests, every node + every guardrail
├── winin-source-router.test.ts    100 lines  12 tests, including phishing defense
└── winin-idempotency.test.ts      120 lines   6 tests, including resend defense

Plus:
- /api/winin/health endpoint reporting activation gate status
- ensureWininDepositIndexes called on server bootstrap
- docs/winin-deposit-graph.md  274 lines  design sketch with memo anchors
- docs/winin-activation.md     (this file)
```

47 new Winin-related tests pass. 84/84 total in the suite (37 CAO + 47
Winin).

---

## What's in production today vs. tomorrow

| Capability | Today | After activation |
|---|---|---|
| Graph compiles | ✅ | ✅ |
| Audit collection writes | ✅ | ✅ |
| `/api/winin/health` reports status | ✅ | ✅ |
| `runWininDepositGraph(candidate)` callable | ✅ — refuses at `vpn_failed` | ✅ — credits IWCS |
| Source router (ATH vs Cash App) | ✅ | ✅ |
| Idempotency gate (Mongo dedup) | ✅ | ✅ |
| `routeDepositEmail` quarantines phishing | ✅ | ✅ |
| Strict-zero balance verification | tested with mocks | live |
| Operator console UI | ❌ | needed before live |

The `NotImplementedDriver` is a real implementation of the `IwcsDriver`
interface. It returns `{ ok: false, error: ... }` from every method,
which the graph's nodes interpret as connectivity failure and route to
`complete_audit` with `reasonCode='vpn_failed'`. Every refusal is
written to `winin_deposit_events` with full reasoning — so even today,
the pipeline can be exercised against synthesized candidates and the
audit log proves the fail-closed behavior.

---

## Activation procedure (when Carlos provides the 5 items)

### Step 1 — Add the secrets

```bash
PROJECT=spring-iris-316216
for name in winin-citrix-username winin-citrix-password \
            winin-iwcs-username   winin-iwcs-password \
            gmail-oauth-token-accounting; do
  gcloud secrets create $name --project=$PROJECT --replication-policy=automatic
  # paste value when prompted
  gcloud secrets versions add $name --data-file=- --project=$PROJECT
done
```

### Step 2 — Bind secrets + set env

```bash
gcloud run services update cao-agent-platform \
  --region=us-east4 --project=spring-iris-316216 \
  --set-secrets WININ_CITRIX_USERNAME=winin-citrix-username:latest,\
WININ_CITRIX_PASSWORD=winin-citrix-password:latest,\
WININ_IWCS_USERNAME=winin-iwcs-username:latest,\
WININ_IWCS_PASSWORD=winin-iwcs-password:latest,\
GMAIL_OAUTH_TOKEN_ACCOUNTING=gmail-oauth-token-accounting:latest \
  --update-env-vars WININ_OPERATOR_MEMO='<bot nickname Carlos assigned>'
```

**Do NOT set `WININ_LIVE=true` yet.** That flag is for the final flip
after the real driver ships.

### Step 3 — Ship the real driver

Add `src/winin/iwcs-driver-citrix.ts` that implements `IwcsDriver`
against the Citrix HDX session. Update `resolveIwcsDriver()`:

```ts
if (process.env.WININ_LIVE === 'true') {
  _cachedDriver = new CitrixHdxIwcsDriver({
    citrixUsername: process.env.WININ_CITRIX_USERNAME!,
    citrixPassword: process.env.WININ_CITRIX_PASSWORD!,
    iwcsUsername:   process.env.WININ_IWCS_USERNAME!,
    iwcsPassword:   process.env.WININ_IWCS_PASSWORD!,
  });
  return _cachedDriver;
}
```

### Step 4 — Smoke test against the test phone (G-4)

With `WININ_LIVE=true` set on a canary revision, hit `/api/winin/health`.
Driver mode should report `live` and `activationBlockers: []`.

Then run a synthetic lookup-only probe against Carlos's vouched test
phone (NO top-up, NO balance change). Verify it returns a customer
record with the expected name.

### Step 5 — Final flip

```bash
gcloud run services update cao-agent-platform \
  --region=us-east4 --project=spring-iris-316216 \
  --update-env-vars WININ_LIVE=true
```

The first real email through the inbox listener will hit
`runWininDepositGraph`, walk all 12 nodes, write the audit row with
`reasonCode='saved'`, and reply on the email thread.

---

## Rollback

If anything goes wrong post-activation, `unset WININ_LIVE` and
redeploy. The graph immediately resumes refusing at `vpn_failed`. No
in-flight emails are lost — they remain in the queue with their
existing dedup keys and will be re-tried after the next activation.

```bash
gcloud run services update cao-agent-platform \
  --region=us-east4 --project=spring-iris-316216 \
  --remove-env-vars WININ_LIVE
```

Or use the rollback script for a full revision flip:

```bash
./scripts/rollback-cao.sh <previous-revision-name>
```
