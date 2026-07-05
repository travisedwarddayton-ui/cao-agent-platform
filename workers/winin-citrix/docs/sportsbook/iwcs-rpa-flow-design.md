# IWCS Deposit/Voucher RPA — end-to-end flow design (from evidence)

**Status:** design ledger, 2026-07-05. Supersedes the coordinate placeholders in
`deposit_subgraph.DEFAULT_COORDS` / `voucher_subgraph.VOUCHER_DEFAULT_COORDS`.
Grounds the build in three evidence layers, reconciled below.

## Evidence layers
1. **UI atlas** (live census, 2026-07-05, app 23.21.2.1) — `iwcs-ui-atlas.md`,
   `iwcs-coords.json`, `atlas-screens/`. Exact click points + dropdown option sets +
   the deposit/voucher recipes, captured read-only on the live console.
2. **Requirement-video evidence** (Carlos's canonical walkthrough) — encoded verbatim in
   `deposit_subgraph.py` (lines 43–54) and `voucher_subgraph.py` (lines 16–34). Gives the
   *process/decision* layer: search-by-phone, name-match, Reason format, first-deposit-only,
   match-cap $250, the "Amount to be credited" label.
3. **Current code** — `access_subgraph` (login, works), `deposit_subgraph` (shape right,
   coords/logic gaps), `voucher_subgraph` (shape right, coords/nav gaps), `iwcs_graph`
   (composition), read backend `rpa_read` (`WININ_READ_BACKEND=rpa_clipboard`, fail-closed).

## The end-to-end process (reconciled — what the RPA must do)
```
ACCESS (exists)         VPN → StoreFront → wfica → IWCS login → Customer search page
  │ gate: session_ready
  ▼
SEARCH+OPEN (GAP 1)     Customer search → enter phone → Search → results
  │                     → verify EXACTLY ONE row → open row → Customer details
  │ gate: on details AND name matches email's customer_name
  ▼
DEPOSIT (fix)           Wallet(hover)→Adjust balance
  │                     → SELECT class = "Financial adjustment"        (GAP 2)
  │                     → SELECT type  = "MFCM: Top up of credit account - manual" (GAP 2,4)
  │                     → type Amount to be credited                    (GAP 3 coords)
  │                     → (Value date defaults today — leave)           (GAP 6)
  │                     → type External reference (optional)
  │                     → type Reason  = "{Name} M/D/YYYY h:MMam Dev"
  │                     → Adjust account (single irreversible click)
  │                     → read confirmation (rpa_clipboard) → strict cents zero-check
  │ gate: posted AND is_first_deposit
  ▼
VOUCHER (fix)           back to Customer details → Manage vouchers button (GAP 5)
  │                     → Add new → SELECT type "First Time Deposit Match 2026 (FTDM 2026)"
  │                     → Original amount = min(deposit,250) → Description (if blank)
  │                     → Reason → Save (single click) → read confirmation
  ▼
TEARDOWN (always)       tear down wfica/Xvfb/VPN (iwcs_graph sink + run_iwcs try/finally)
```

## Gaps (current code → target), most-blocking first
| # | Gap | Evidence | Fix |
|---|---|---|---|
| **1** | **No customer search/open.** `iwcs_graph` goes access→deposit; deposit assumes it's already on Customer details. Nothing navigates search→results→open. | atlas `customer_search`/`search_results`; code line 46 says "done by TS graph" but the single-session graph has no such node. | New `search_subgraph`: enter phone → Search → assert 1 row → open → verify details+name. Insert between access and deposit in `iwcs_graph`. |
| **2** | **Deposit dropdowns verified, not selected.** `ensure_dropdowns` aborts unless class already = "Financial adjustment"; but the form **defaults to `Payment`/`MPCM: Cheque withdrawal`**. | atlas: class default Payment; type options per class. | Replace `ensure_dropdowns` with `select_transaction_class` + `select_transaction_type` (type-ahead→re-read→fail-closed, mirroring `voucher.set_voucher_type`), with AJAX waits. |
| **3** | **Coords all (0,0); Financial-adjustment layout shifts up ~25px** (the "Bank account" row is absent vs the Payment layout). | atlas `13-finadj-form.png`. | Generate prod `iwcs-coords.json` with the *Financial-adjustment* field coords (below). |
| **4** | **Type literal missing colon:** code `"MFCM Top up of credit account - manual"` vs live `"MFCM: Top up of credit account - manual"`. | atlas dropdown text. | Fix `deposit_subgraph.TRANSACTION_TYPE`. |
| **5** | **Voucher nav path wrong.** Code: `Wallet → Manage Promotions → Manage Vouchers` (one coord). Live: **Profile page → "Manage vouchers" button (994,269)**. | atlas `customer_profile`; Wallet menu had no direct "Manage vouchers". | Point voucher `open_manage_vouchers` at the profile action button; ensure we're on Customer details first (nav back after deposit). |
| 6 | Value date is a required field (defaults today). | atlas adjust form. | No action — leave default; document it. |
| 7 | rpa_clipboard read regions uncalibrated. | atlas header band positions. | Derive balance/name/confirmation drag-select rects from atlas; emit into coords JSON regions. Separate follow-up. |

## Production coordinates (from atlas + `13-finadj-form.png`) — 1920×1080
**Deposit (calibration keys consumed by `deposit_subgraph`/`iwcs_calibrate`):**
| key | (x,y) | source |
|---|---|---|
| `wallet_tab` | (174,128) | nav Wallet (hover to open menu) |
| `adjust_balance_item` | (215,204) | Wallet menu → Adjust balance |
| `transaction_class_dropdown` | (405,275) | |
| `transaction_type_dropdown` | (422,300) | (widens to ~462 once class=Financial adjustment) |
| `amount_input` | **(433,324)** | "Amount to be credited" — *Financial-adjustment* row (shifted up from Payment's 349) |
| `value_date_input` | (383,349) | defaults today |
| `external_ref_input` | (463,380) | |
| `reason_input` | (463,448) | |
| `adjust_account_button` | **(382,516)** | shifted up from Payment's 541 |
> Dropdown OPTION positions (popup) — class "Financial adjustment" @ (402,323);
> type "MFCM: Top up…" is the 2nd option @ (450,349). Prefer **type-ahead select**
> (`_type(literal)`+Return) over option-coord clicks (popup geometry is fragile), then
> re-read to confirm — exactly as `voucher.set_voucher_type` does.

**Search (new `search_subgraph`)** — GROUNDED in `citrix_client.verify_customer`
(vision path) + Carlos's canonical: *type phone digits → Enter → read banner*. That
is the **quick "Account number or username" box** (Enter-submit direct lookup), not the
full-form Mobile-phone + Search button. A unique phone → Customer details directly; an
ambiguous phone → results list → open row 1. The subgraph **branches on the observed
page** (rpa_clipboard reads the page title/URL):
| key | (x,y) | note |
|---|---|---|
| `quick_search_box` | (168,317) | click → ctrl+a → type digits → Enter |
| `result_row1_open` | (13,231) | only if it landed on a results list |
| `search_phone_input` (Mobile phone) | (525,336) | fallback (full-form path) |
| `search_button` | (433,453) | fallback |
| (verify) customer-name region on details banner | header band ~y185 | rpa_clipboard name-match vs email |

Branch after Enter: `…/profile/details.faces` (or banner present) → verify name → done;
`…/search/results.faces` → assert exactly 1 row → open row 1 → verify name; still on
`…/search.faces` / "(not found)" → **fail closed** (no customer).

**Voucher (calibration keys consumed by `voucher_subgraph`):**
| key | (x,y) |
|---|---|
| `manage_vouchers_item` → **profile button** | (994,269) |
| `add_new_button` | (413,349) |
| `voucher_type_dropdown` | (556,388) |
| `original_amount_input` | (414,412) |
| `description_input` | (623,435) |
| `reason_input` | (585,516) |
| `save_button` | (352,574) |

## Vision-free calibration
Because the atlas was captured by hand on the live console, we can emit the production
`/etc/winin-worker/iwcs-coords.json` **directly from this design** — no `iwcs_calibrate`
vision pass. `scripts/emit_coords.py` writes the flat calibration-format JSON from the
tables above. Re-run only if IGT ships a new IWCS release (bump the atlas first).

## Build sequence (tests-first; money-moving legs reviewed before wiring live)
1. **Coords artifact** — emit `iwcs-coords.json` (flat) from the atlas. *(data; no risk)*
2. **`search_subgraph`** — new, read-only navigation; full offline tests with a fake page. *(no money)*
3. **Deposit fixes** — `select_transaction_class`/`select_transaction_type`, coord table, colon fix; offline tests assert the click/type sequence against a fake effector. *(money — Adjust account stays a single no-retry click, fail-closed everywhere)*
4. **Voucher nav fix** — profile-button entry; offline tests.
5. **Compose** — insert `search_subgraph` into `iwcs_graph` between access and deposit; end-to-end offline test with all-fake subgraphs.
6. **rpa_clipboard regions** (gap 7) — derive + calibrate reads.
7. **Live dry-run** on a *test* account only, `is_first_deposit=False` to skip the voucher, and never click Adjust account until a supervised go.
```
```
