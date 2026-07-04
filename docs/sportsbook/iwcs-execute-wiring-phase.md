# Phase: wire the email→deposit execute path to the deterministic IWCS RPA

**Status:** DESIGN (phase kickoff 2026-07-04). Offline wiring buildable now; the
live calibration + validation steps are gated on an explicit single-VPN go-ahead.
**Decisions locked (Travis, 2026-07-04):**
1. Execute path = **deterministic native** (`iwcs_graph` over wfica/Xvfb/xdotool),
   the path live-proven to reach IWCS today. The vision + Playwright-HTML5 path
   (`citrix_client.py`) is retired/parked for the execute leg.
2. **Live in-console calibration is in scope this phase** (deposit/voucher coords
   are `(0,0)` placeholders and must be captured on a live console).

This doc is the source-of-truth for the phase. It does NOT need the VPN to write
— only to calibrate/validate. Grounding for the flow: `docs/winin.md` (ADR log),
`docs/sportsbook/iwcs-deposit-flow-spec.md`, and the TS front-half in `src/winin/`.

---

## 1. The flow being connected (grounded, end to end)

The deposit request **is** an ATH-Móvil notification email to
`accounting@wininpr.com`; everything is in the subject (`src/winin/parser.ts`):

```
<Name>-(AAA) PPP-LLLL te pagó $AMT     (es)  |  ... paid you $AMT     (en)
You refunded $AMT to <Name>            (refund: no phone → name-match)
```

Front-half (CAO TS server, already built):
```
Gmail → poller.ts → source-router.ts → parser.ts → deposit-ingest-graph.ts
  → Mongo winin_deposits {extracted, receivedAt, verify(✓matches/⚠not-in-IWCS)}
  → Ledger UI (public/app.js renderWininLedger) → Carlos edits amount/note → APPROVE
  → approve-and-execute.ts (preflight: memo + amount cap) → mapDocToCandidate
  → deposit-graph.ts: citrix_connect → verify_customer → execute_deposit
       → balance_drift_check → complete_audit
  → iwcs-driver-citrix.ts ──HTTP──► WORKER /verify /deposit /voucher
  → /executed (txn id + balance Δ) → reconcile-graph.ts (cents-exact, ±2hr receivedAt)
```

Back-half (worker) is what THIS phase changes.

## 2. Grounded field contract (email → RPA inputs)

`approve-and-execute.mapDocToCandidate` already yields exactly what our subgraphs
consume:

| RPA input (`DepositState`/`VoucherState`) | Source | Notes |
|---|---|---|
| `phone` | `candidate.customer_phone` | 10-digit from subject; refunds carry `''` (name-match) |
| `customer_name` | `candidate.customer_name` | drives the name-match in `verify_customer` |
| `amount` | `approvedAmount ?? extracted.amount` (dollars) | Carlos override wins; cents upstream |
| `note` (IWCS Reason) | `approvedNote ?? extracted.defaultReason` | `"ATH Movil M/D/YYYY h:MM AM Devo"`, **email time** (receivedAt), PR TZ |
| `external_ref` / `idempotency_key` | `transaction_ref = emailId` | `(source,emailId)` dedup contract |
| `is_first_deposit` | **IWCS lookup, NOT the email** (`isFirstDeposit:false` at parse) | gates the voucher leg (min(dep,250)) |

HARD guardrails already upstream (keep intact): human-approval gate (D3),
`(source,emailId)` idempotency, `WININ_MAX_DEPOSIT_CENTS` cap, operator-memo
required, phone→name verify, subject-only parse (prompt-injection), audit ledger.

## 3. The change — deterministic native executor behind the HTTP contract

The TS deposit-graph calls the worker over HTTP (`iwcs-driver-citrix.ts` →
`POST /verify|/deposit|/voucher`). Keep that contract; swap the **backend** from
vision+Playwright-HTML5 to the deterministic native LangGraph.

Session model (mirrors http_server's "single Playwright thread", but native):
- **Warm session** = one `access_subgraph` run brings up wfica→IWCS on `:99`
  (VPN → StoreFront → wfica → EULA → login → Customer Search). Proven 2026-07-04.
- Per request, drive the live `:99` console with the deterministic subgraphs:
  - `/verify`  → search-by-phone + read customer name (+ first-deposit signal)
  - `/deposit` → `deposit_subgraph` (Adjust Balance leg, single submit, drift check)
  - `/voucher` → `voucher_subgraph` (first-deposit-only, min(dep,250), single Save)
- `iwcs_graph` already composes access→deposit→(conditional)voucher→teardown for
  the one-shot path; the HTTP server holds the session warm across calls instead.

Planned modules (offline-buildable, fake-driven tests, no VPN):
- `winin_worker/native_executor.py` — holds the warm access session (`:99`),
  exposes `verify(phone) / deposit(req) / voucher(req)` by invoking the subgraphs
  against an `XvfbPage(:99)`; fail-closed; single-attempt; teardown on shutdown.
- `http_server.py` — dispatch `/verify /deposit /voucher` to the native executor
  when `WININ_EXECUTOR=native` (default vision until this lands), preserving the
  exact request/response schemas so `iwcs-driver-citrix.ts` is unchanged.
- `verify` in-console node (search-by-phone → read name → first-deposit read),
  the one genuinely new subgraph piece (deposit/voucher already exist).

## 4. Prerequisite — live calibration (in scope, VPN-gated)

`iwcs_calibrate.py` must capture, on ONE live session (explicit go-ahead), the
click points + `*_region` select-rects listed in
`iwcs-deposit-flow-spec.md §4`:
- Deposit leg: `wallet_tab`, `adjust_balance_item`, `transaction_class/type_dropdown`,
  `amount_input`, `reason_input`, `external_ref_input`, `adjust_account_button`;
  regions: `balance_banner`, `page_title`, `submit_button`, `confirmation`, `ledger_ref`.
- Voucher leg: `manage_vouchers_item`, `add_new_voucher_button`,
  `voucher_type_dropdown`, `voucher_amount_input`, `voucher_submit_button`;
  regions: `voucher_form_title`, `voucher_confirmation`.
- Verify leg (new): customer-search phone field + search button + result row +
  name/first-deposit read regions.

Until calibrated, the deposit/voucher legs fail-closed at `init_coords` (correct).

## 5. Phase steps

**Reality check (from the code, 2026-07-04):** `http_server.py /deposit` ALREADY
invokes `deposit_subgraph` on `XvfbPage(:99)` — the native path. The remaining
vision holdouts on the execute surface were `/voucher` (legacy
`CitrixClient.issue_voucher`) and `/verify` (`VisionAgent`), plus the warm-session
endpoint `/iwcs-full-login` (vision login). So the plan adapts: mirror the proven
`/deposit`→subgraph pattern onto those.

- [x] **S1a (offline, DONE)**: `/voucher` → `voucher_subgraph`. New import-light
      `native_executor.run_voucher_native` (no vision/anthropic deps) drives the
      voucher subgraph on the warm `:99` session; `http_server /voucher` re-pointed
      to it, mirroring `/deposit`. Fail-closed (wrong voucher-type refused without
      touching IWCS; crash→ambiguity surfaced; not-first-deposit skips clean).
      `VoucherRequest/Response` unchanged → TS `iwcs-driver-citrix.ts` untouched.
      Tests: `test_native_executor.py` (8) incl. a contract-field drift assert. 84
      offline pass.
- [ ] S1b (offline): deterministic `verify` in-console node (search-by-phone →
      read name + first-deposit signal) via `rpa_read`/`ocr_read`; wire `/verify`
      behind `WININ_VERIFY_BACKEND=native` (vision stays default until calibrated).
- [ ] S1c (offline): re-point `/iwcs-full-login` (warm session) to `access_subgraph`
      — the proven single-attempt chain — replacing the vision login.
- [ ] S2 (offline): schema test asserting the worker request/response match the TS
      candidate (`iwcs-driver-citrix.ts` contract) 1:1.
- [ ] S3 (LIVE, one VPN go-ahead): run `iwcs_calibrate` → fill §4 coords/regions.
- [ ] S4 (LIVE, same session, observe-mode): one end-to-end dry pass (search→verify
      name→Adjust Balance form filled but NOT submitted) to validate coords.
- [ ] S5 (LIVE, staged): first real approved deposit under `WININ_MAX_DEPOSIT_CENTS`
      cap, single attempt, full audit + reconcile.

## 6. Open questions (carry from flow-spec §5)

1. First-deposit **trigger signal**: gate on our own ledger (no prior deposit) or
   read a first-deposit flag in IWCS? (`isFirstDeposit` is false from the email.)
2. Reason string exact format / `Dev`/`Devo` marker in prod.
3. Are Transaction class/type pre-set on Adjust Balance (subgraph assumes yes)?
4. Voucher expiry truly auto (no required field blocks Save)?
5. Canonical ledger-ref format (`JO-NNNNN` vs numeric txn id) for the audit key.
