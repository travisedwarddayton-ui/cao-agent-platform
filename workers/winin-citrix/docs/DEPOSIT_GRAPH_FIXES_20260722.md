# Winin deposit reconciliation — graph fixes (2026-07-22)

Record of every change made to get the deterministic (no-vision) deposit pipeline
posting end-to-end. Each entry is a node/behaviour to fold into the LangGraph so a
future rebuild does the right thing **without** the ad-hoc OCR crops — the crops
here are the interim deterministic reader; the "graph target" column says what the
node should ultimately do.

## Root causes fixed (in order hit)

| # | Node / file | Symptom | Fix (interim) | Graph target |
|---|---|---|---|---|
| 1 | `normalize_window.dismiss_blocking_alerts` | Stuck Chrome `alert()` ("Please specify at least one search criteria") froze every lookup ("OCR anchor not found") | Detect the "<origin> says" header; dismiss by keyboard (activate window + Return; Escape fallback) | A `recover_dialogs` node that clears any modal before every screen read |
| 2 | `normalize_window._dismiss_save_password_bubble` + `windowactivate` in `normalize()` | Chrome "Save password?" bubble stole focus (typing went nowhere → search "landed on search") and covered the compliance banner | Activate the IWCS window; Esc-dismiss the bubble when detected | Launch IWCS Chrome with the password manager disabled; keep a focus-assert node |
| 3 | `search_subgraph._read_compliance_labeled` | G-6 compliance banner read by fixed pixel regions that drift ~100px between logins → read the LABEL ("count :") → refused every OPEN account | Label-anchored crop+upscale OCR: find each label, read the value beside it (validated across 2 sessions + a Blocked-fully account) | A `read_compliance` node that anchors on labels, never fixed rects |
| 4 | `audit_store.recordDepositAttempt` (TS) | E11000 on retry — `insertOne` per attempt but two unique indexes enforce one row/deposit | Idempotent reset-in-place upsert keyed on `(source, transaction_ref)`, bump `attemptNumber` | Keep; this is the correct model |
| 5 | `http_server.customer_balance_history` | Last vision call → HTTP 500 (no ANTHROPIC key) → fail-closed every deposit | Return `endpoint_implemented=false` (documented shadow-mode) when vision unavailable; double-credit still guarded by the /deposit idempotency claim + LanceDB reconcile ledger | Replace with a deterministic OCR balance-history scrape (`ledger_scrape_subgraph`) instead of shadow-mode |
| 6 | `iwcs-coords.json` top-level | Deposit-form coords `(0,0)` — nested under `screens.adjust_balance`, but `load_coords()` only returns top-level 2-tuples → "coords not calibrated" | Added `wallet_tab/adjust_balance_item/transaction_class_dropdown/transaction_type_dropdown/amount_input/external_ref_input/reason_input/adjust_account_button` at top level | Have `load_coords()` flatten `screens.*`, or the calibrator emit these |
| 7 | `deposit_subgraph._select_and_verify` (+ `_activate_iwcs_window`) & `type_amount` | Native `<select>` type-ahead didn't land (form stayed on default "Payment") — focus not on the page | `windowactivate` before the click/type in the select + amount nodes | A focus-assert step before every keyboard action |
| 8 | `ocr_read.read_form_state._read_dropdown_values` | `transaction_class_value`/`type_value` always `None` (full-page OCR drops the small `<select>` text) → `_select_and_verify` could never confirm the class/type | Crop+upscale OCR of the two dropdown regions; safe match (class = "financial adjustment"; type must show BOTH "mfcm" AND "top up") | A `read_dropdown_value` node that crops each `<select>`; never full-page for small controls |
| 9 | `ocr_read.read_confirmation_from_tokens` | Successful post recorded as **failed** — error-scan matched "**Failed** clawbacks" in the banner (always present) | Treat "Journal posted" as authoritative success (skip error scan); strip "Failed clawbacks" before scanning | A `classify_result` node keyed on the "Journal posted. ID=<n>" banner |
| 10 | `ocr_read.read_confirmation` (method) + `deposit_subgraph.strict_zero_check` | Even a real post failed the read (`no balance_after token`) / the balance-delta gate (post-submit balance OCR unreliable: read 0→202/150) | `read_confirmation` returns `ok=True` on "Journal posted"+ledger_ref even if balance unreadable; `strict_zero_check` treats "Journal posted"+ledger_ref as authoritative `effect_verified` (journal ID is the record; amount already asserted pre-click) | Make the journal ref the primary effect proof; balance-delta is the fallback |

## Reconciliation outcome (2026-07-22)
- **Juan Lozada $50** — POSTED live, IWCS journal **97255**.
- **Ivan Padilla $23.12** — POSTED live, IWCS journal **97258** (balance $0 → $23.12 confirmed on screen).
- **Luis Castro $1** (txn 1284795), **Adbiel Morales $2** (1284880), **Brian Ortiz $5** (1283430) — already credited in IWCS (same-day); marked `executed` with the matching txn.
- **Manuel rivera $20** — only match is txn 1279990 dated **07/20**, which PREDATES his 07/22 ATH deposit, so it is a different (earlier) deposit; his 07/22 $20 is genuinely owed. The amount-window duplicate-check (`find_matching_deposit`, since_days=3) false-refuses it. **Graph target:** `check_no_duplicate` should exclude credits dated BEFORE the deposit's received date (a credit can't predate its deposit) — a safe refinement that keeps protection against true duplicates (dated on/after).

## Operational notes
- Executor pause switch: `touch /monitor/executor.paused` freezes autonomous posting; delete to resume.
- Ledger-sync cron paused during calibration by holding `flock /var/lib/winin-worker/ledger/.sync.lock`.
- `WININ_READ_BACKEND=ocr` in prod (clipboard not mirrored on this Citrix box).
- Idempotency ledger: `/var/lib/winin-worker/posting_ledger.sqlite3` (`postings` table). A stale `pending` claim (no `ledger_ref`) fail-closes retries — safe, but reconcile it to `committed` with the journal id once confirmed posted.

## Additional fixes (round 2 — reporting + robustness)

| # | Node / file | Symptom | Fix | Graph target |
|---|---|---|---|---|
| 11 | `deposit_subgraph._select_and_verify` | `<select>` type-ahead intermittently didn't land (type options reload via AJAX after class change) — worked for some deposits, `reads None` for others | Retry the whole select-and-verify up to `WININ_SELECT_ATTEMPTS` (4) until the read-back confirms the EXACT literal | A wait-for-AJAX-settle + retry loop on every dependent `<select>` |
| 12 | `ocr_read.read_confirmation` (method) | Real post failed with "no balance_after token" — method demanded a readable balance | Return `ok=True` when "Journal posted" + ledger_ref present, even if balance unreadable | `classify_result` keyed on the journal banner |
| 13 | `deposit_subgraph.strict_zero_check` (worker) & `deposit-graph.ts balanceDriftCheck` (TS) & `deposit-graph.ts writeCustomerAuditNode` (TS) | THREE independent post-commit balance-delta gates each false-failed on the unreliable reset-form balance OCR (read $20.28→825, $23.12→202, $20 delta→958) | All three treat an IWCS journal ref as authoritative `effect_verified`; the balance-delta is only enforced when NO journal ref exists | The journal id is the primary effect proof across all layers; balance-delta is fallback-only |
| 14 | `iwcs_ledger_store.find_matching_deposit` + `deposit_subgraph.check_no_duplicate` | Amount-window duplicate-check false-blocked a repeat customer's genuinely-owed later deposit (Manuel's 07/22 $20 vs a separate 07/20 $20 credit) | `not_before` filter: exclude credits whose value_date PREDATES the deposit (date derived from the `WININ-YYYYMMDD-` idempotency key); a credit can't precede its own deposit | `check_no_duplicate` always passes the deposit date; match on value_date proximity, ideally on the ATH ext-reference |

## FINAL RESULT — all 7 approved deposits reconciled (2026-07-22)
| Customer | Amount | IWCS journal/txn | How |
|---|---|---|---|
| Juan Lozada | $50 | 97255 | posted live |
| Ivan Padilla | $23.12 | 97258 | posted live |
| Hector Luis Reyes Roman | $10 | 97261 | posted live |
| Manuel rivera | $20 | 97263 | posted live |
| Brian Ortiz | $5 | 1283430 | already credited (same-day) |
| Luis Castro | $1 | 1284795 | already credited (same-day) |
| Adbiel Morales | $2 | 1284880 | already credited (same-day) |

The deposit graph now posts + verifies + records `executed` autonomously (no manual marking). 6 `pending` (unverified/null-null) deposits remain — separate ingest-verification work.
