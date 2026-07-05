# Consume the sidecar idempotency guard in the TS deposit graph

Status: implemented 2026-07-05 · branch `feat/winin-rpa-clipboard-read`

## Evaluation of the gap

The Python sidecar now owns executor-local idempotency: `/deposit` runs `claim()` before
driving IWCS and echoes a `duplicate` flag (+ prior `ledger_ref`); `/find-deposit` exposes
the executor ledger by key (`absent` | `pending` | `committed`). The TS deposit-graph
(`deposit-graph.ts`) — the sole orchestrator — did **not** consume either. That was not
merely "unwired"; it was **actively harmful**:

- `DepositReceipt` had no `duplicate` field, and `executeDepositNode` read the `/deposit`
  response as an ordinary deposit. On a sidecar **DUPLICATE** (committed prior) the response
  is `duplicate=true, ledger_ref=<prior>, error=null, balance_after=null`. The node saw
  `error===null` → treated it as success, captured `balanceAfter=null`, then
  `balanceDriftCheck` computed `drift = 0 − amount = −amount` → **false `balance_drift`
  failure.** A correct idempotent replay (TS retrying after a lost `/deposit` response) was
  recorded as a *failed* deposit — which invites an operator re-post → the exact double
  credit the guard exists to prevent.
- `checkAlreadyDoneManually` relied solely on the slow, vision-driven IWCS Balance-history
  scrape (`listCustomerBalanceHistory`), which is VPN- and region-calibration-blocked. The
  cheap, deterministic `/find-deposit` — which specifically answers "did the bot already
  commit *this exact key*?" — went unused.

The two idempotency layers existed but did not talk. The executor guarded itself against its
own retries; the orchestrator ignored the guard and mis-scored its output.

## Fix — consume the guard at two graph nodes + extend the driver contract

### Driver (`iwcs-driver.ts`, `iwcs-driver-citrix.ts`)
- `DepositReceipt` gains `duplicate?: boolean`.
- New `FindDepositReceipt { idempotencyKey; status: 'absent'|'pending'|'committed';
  ledgerRef; amount; endpointImplemented; error }`.
- `IwcsDriver.findDeposit({idempotencyKey})`. `CitrixSidecarDriver` → POST `/find-deposit`
  (30 s; 404 → `endpointImplemented:false`). `NotImplementedDriver` degrades cleanly.
- Free-function wrapper `findDeposit` exported for the graph.

### Node `check_already_done` — fast executor-ledger pre-check *before* the scrape
`/find-deposit` is a local read that catches the "bot already wrote this key" case and works
even when the Balance-history region is VPN-blocked. Run it first; the scrape stays for the
*manual*-deposit case (Carlos).

    key = s.idempotencyKey
    if key present:
      fd = findDeposit({idempotencyKey})
      endpointImplemented & !error:
        committed → SAVED terminal  (outcome 'saved', reasonCode 'saved',
                                     ledgerRef fd.ledgerRef, duplicateOfLedgerRef set)
        pending   → FAILED terminal (reasonCode 'deposit_in_flight' — verify before retry)
        absent    → fall through to the Balance-history scrape
      else (not implemented / error / throw):
        note duplicateCheckSkippedReason, fall through to the scrape
    # existing Balance-history scrape unchanged (manual-deposit protection)

Routing: `check_already_done` edge becomes `continueOrCompleteIfTerminal('execute_deposit')`
so a `committed → saved` routes to `complete_audit`, never to `execute_deposit`.

### Node `execute_deposit` — consume the `duplicate` echo (race backstop)
Covers the window where `/find-deposit` said `absent` but a concurrent run committed before
this call reached the sidecar claim (and the case where the sidecar predates `/find-deposit`).

    receipt.duplicate && !receipt.error          → SAVED  (idempotent replay, ledgerRef echoed)
    receipt.duplicate &&  receipt.error          → FAILED 'deposit_in_flight' (money may have moved; NO retry)
    receipt.error starts 'idempotency collision' → FAILED 'idempotency_collision' (quarantine-worthy)
    receipt.error (other)                        → FAILED 'iwcs_execute_failed' (existing)
    else                                         → normal capture

Routing: `execute_deposit` edge becomes `continueOrCompleteIfTerminal('balance_drift_check')`
so a `duplicate → saved` bypasses the drift check (the anti-regression for the false-drift
bug). Both router swaps are behaviour-preserving for existing flows — those nodes never set
`outcome:'saved'` today, so `continueOrCompleteIfTerminal` and `continueOrAbort` are
identical for them.

### State + types
- New annotation `duplicateOfLedgerRef: string | null` (provenance → graph result / console).
- New `WininDepositReason` codes: `deposit_in_flight`, `idempotency_collision`.

## Quality gates (Vitest)
`tests/winin-deposit-graph.test.ts`:
1. find-deposit `committed` → ends `saved`, ledgerRef echoed, `executeDeposit` NOT called,
   drift NOT run.
2. find-deposit `pending` → `failed`/`deposit_in_flight`, `executeDeposit` NOT called.
3. find-deposit `absent` → falls through to the Balance-history scrape (existing path).
4. find-deposit `endpointImplemented:false` → degrades, scrape runs, `duplicateCheckSkippedReason` set.
5. find-deposit throws → degrades to scrape (no hard fail).
6. execute `duplicate && !error` → `saved`, ledgerRef, **drift check NOT run** (regression guard).
7. execute `duplicate && error` → `failed`/`deposit_in_flight`.
8. execute collision error → `failed`/`idempotency_collision`.
9. existing happy path unchanged (find-deposit `absent` default).

`tests/winin-citrix-driver.test.ts`:
10. `findDeposit`: 404 → `endpointImplemented:false`; happy → parses `status`/`ledgerRef`;
    `/deposit` duplicate response → `duplicate` surfaced on the receipt.
