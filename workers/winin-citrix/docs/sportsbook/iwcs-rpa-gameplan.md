# IWCS Deposit/Voucher RPA — Gameplan (2026-07-05)

**Goal today:** close the buildable gaps to make the deterministic (no-vision) IWCS
RPA end-to-end, offline-tested. Each gap below is specified as **Inputs → Work →
Outputs → Expectations (acceptance)**. Ordering = execution order. Everything except
the *live dry-run* is doable offline now (the HDX session is down; a live session is
needed only for region calibration + the supervised dry-run — see "Live gate").

**Ground rules (invariants for every task):**
- No OCR/vision at runtime (`WININ_READ_BACKEND=rpa_clipboard`), fail-closed on any unread value.
- Every irreversible click (Adjust account / Save) fires **at most once**, no retry.
- Import-light modules (no `anthropic` at import) so nodes test offline.
- Tests-first; money-moving legs land with offline tests before any live run.
- Coordinates come only from the atlas (`iwcs-ui-atlas.md` / `iwcs-coords.prod.json`); never guess.

Source of truth for the gaps: `iwcs-rpa-flow-design.md`. Status legend: ✅ done · 🔨 today · ⏸ live-gated.

---

## G1 — Deterministic customer search  ✅ (built; wiring is G5)
- **Inputs:** `phone`, `expected_name` (from email), `page` (XvfbPage), coords `quick_search_box`/`result_row1_open`, rpa reader (name/balance).
- **Outputs:** `src/winin_worker/search_subgraph.py` + `tests/test_search_subgraph.py` (14 tests).
- **Expectations:** ✅ quick-box "type digits→Enter"; branch on window title (details / results→open row1 / not-found); **name-match safety gate** fail-closed; no clicks on uncalibrated/no-digits/wrong-page. Done — remaining work is composition (G5) + live region calibration (G7).

> **Progress (2026-07-05) — latest:** G6 ✅ + G7 offline ✅ (197 tests green).
> G6 repointed the voucher leg's `open_manage_vouchers` to the real path — click
> the global **Profile** nav (113,128) to return to Customer details after the
> deposit (we land on the Wallet 'Adjust balance' screen), THEN click the
> **Manage vouchers** action button (994,269); the old "Wallet → Manage Promotions
> → Manage Vouchers" submenu never existed. Added `profile_nav` to the voucher
> coords + emitter + prod file + contract test, and a nav-order test. G7 offline
> scaffolded the emitter's read-region mechanism WITHOUT fabricating rectangles:
> 9 of 10 regions can't be honestly derived offline (value boxes were never
> measured; the confirmation/error banners were never rendered — atlas TODOs), so
> the emitter writes a `_meta.regions_todo` live-calibration checklist and emits
> **no `*_region` tuples** → `load_regions()` yields none → reads **fail closed**
> until a supervised live pass measures them. Two contract tests guard this
> (all REGION_KEYS in the checklist; no malformed/fabricated rect committed).
> **`iwcs_calibrate` tidy ✅ — and it was NOT cosmetic:** `load_coords` iterated
> every key as a point, so it **KeyError-crashed on the `_meta` dict** in the
> emitted file. Caught by the subgraphs' defensive load, that silently dropped
> EVERY real coord back to the (0,0) placeholder → the emitted coords file was
> effectively **unusable by the click path** (fail-closed, but nothing would ever
> run). Fixed `load_coords` to skip `_meta`/region-rects/malformed and return only
> 2-tuples (now loads 21 points from the prod file), and moved VisionAgent/XvfbPage
> to lazy imports so `load_coords` is import-light (no more "anthropic missing"
> warning; imports clean on bare python3). Added `tests/test_iwcs_calibrate_load.py`
> (3 regression tests). **200 tests green.**
> **Remaining:** G7 **live** (⏸ region calibration + supervised dry-run — LIVE-
> GATED). Follow-up flagged: atlas voucher-type option 6 reads
> `First Time Deposit Match 2026` but code constant is `...2026 (FTDM 2026)` — and
> there are THREE FTDM options (-$350 / 2026 / -$250); the exact live label must
> be confirmed during the live pass (fail-closed today, so safe).
>
> **Progress (2026-07-05) — earlier:** G3 ✅ + the `reason_input` key-collision fix ✅
> + G5 ✅ (140 tests green). G3 added `test_coords_contract.py` (guards that the
> emitted prod coords cover every subgraph key, non-(0,0), amount at the
> Financial-adjustment row, collision resolved); the collision fix renamed the
> voucher Reason key to `voucher_reason_input`; G5 wired `search_subgraph` into
> `iwcs_graph` as `run_access → run_search → run_deposit → …`, gating money legs
> on `customer_found` and threading the on-screen name downstream. **Remaining:**
> G6 (voucher nav → Profile button) offline; G7 (region rects) offline emit + live
> calibration; the `iwcs_calibrate` clean-import tidy.
>
> **Progress (2026-07-05):** G2 ✅, G4 ✅, G9 ✅ landed together (110 tests green).
> G2 replaced verify-only `ensure_dropdowns` with `select_transaction_class` +
> `select_transaction_type` (select→reread→fail-closed); G9 made `deposit_subgraph`
> import-light (lazy vision, local `DepositReadError`) so it node-tests offline; G4
> fixed the colon in `deposit_subgraph` + `ocr_read`. Two tests prove the graph now
> *types* both literals and stops before any money on a mismatch.
> **Follow-ups surfaced:** legacy vision-path literals still no-colon
> (`citrix_client.py:543`, `http_server.py:579/2619`, `test_deposit_goal`) — the path
> we're replacing, flagged not fixed; and `iwcs_calibrate.load_coords` still transitively
> imports the vision chain (caught gracefully) — a clean-import tidy for later.

## G2 — Deposit: SELECT the dropdowns (not just verify)  ✅ **done (money-moving core)**
- **Inputs:** on Customer details (from G1); atlas facts — class defaults `Payment`, must set `Financial adjustment` then `MFCM: Top up of credit account - manual`; AJAX reload between class→type; coords `transaction_class_dropdown` (405,275), `transaction_type_dropdown` (422,300); the select→reread→fail-closed pattern from `voucher.set_voucher_type`.
- **Work:** replace `deposit_subgraph.ensure_dropdowns` with `select_transaction_class` + `select_transaction_type` nodes: open dropdown → type-ahead the literal (or click option coord) → wait AJAX → **re-read via rpa_clipboard** → refuse if not exactly the literal. Insert `wait` after class select before reading type options.
- **Outputs:** edited `deposit_subgraph.py` (new nodes, edited graph edges); `tests/test_deposit_subgraph.py` cases for select-happy, class-mismatch-refuse, type-mismatch-refuse, AJAX-order.
- **Expectations:** given a form defaulting to `Payment`, the graph ends with class=`Financial adjustment`, type=`MFCM: Top up of credit account - manual`, verified by re-read; on any mismatch it **aborts before typing the amount** (never mis-books); Adjust account still single-click.

## G3 — Deposit: correct coords + fin-adjustment layout  ✅ done
- **Inputs:** `iwcs-coords.prod.json` (emitted); the ~25px upward shift (Bank-account row absent): amount **(433,324)**, value_date (383,349), external_ref (463,380), reason (463,448), Adjust account **(382,516)**.
- **Work:** point deposit_subgraph at the emitted coords (deploy path `/etc/winin-worker/iwcs-coords.json`); update `iwcs_calibrate.REQUIRED_KEYS`/`DEFAULT_COORDS` to the new key set (add `value_date_input`).
- **Outputs:** updated `DEFAULT_COORDS` + key list; coords file consumed at load.
- **Expectations:** `load_coords()` returns non-(0,0) for every deposit key; `type_amount` targets (433,324); no key is (0,0) at runtime → no corner-clicks.

## G4 — Deposit: fix the type literal (colon)  🔨 (1-line, rides with G2)
- **Inputs:** live literal `"MFCM: Top up of credit account - manual"` (atlas) vs code `"MFCM Top up…"`.
- **Work:** fix `deposit_subgraph.TRANSACTION_TYPE`; also confirm `ocr_read.TRANSACTION_TYPE` / `rpa_read` canonical match.
- **Outputs:** corrected constant(s).
- **Expectations:** the select→reread in G2 matches on the exact colon-form literal; no fuzzy coercion masking a real mismatch.

## G5 — Compose: wire search into `iwcs_graph` + key alignment  ✅ done
- **Inputs:** `search_subgraph` (G1); `iwcs_graph` composition (access→deposit→voucher→teardown); state keys `phone`, `customer_name`→`expected_name`, `page`.
- **Work:** insert `run_search` node between `run_access` and `run_deposit` with a gate (`found` → deposit, else → teardown); thread `expected_name` from `customer_name`; align coord-key names between `iwcs-coords.prod.json` and the subgraphs; resolve the **`reason_input` key collision** (voucher adopts `voucher_reason_input`).
- **Outputs:** edited `iwcs_graph.py` (+ injected `search=`), edited `voucher_subgraph` coord key; `tests/test_iwcs_graph.py` end-to-end with all-fake subgraphs incl. search-fail→teardown.
- **Expectations:** access-ok→search-ok→deposit runs; search-not-found→teardown (no deposit); voucher still gated on posted+first-deposit; offline test green with fakes.

## G6 — Voucher: correct navigation path  ✅ done
- **Inputs:** atlas — voucher entry is **Profile "Manage vouchers" button (994,269)**, not `Wallet → Manage Promotions → Manage Vouchers`; after a deposit we're on Adjust balance, so must return to Customer details first.
- **Work:** repointed `voucher.open_manage_vouchers` — click the global **Profile** nav `profile_nav` (113,128) to return to Customer details, THEN click the Manage vouchers action button (994,269). Added `profile_nav` to `VOUCHER_DEFAULT_COORDS`, `emit_coords.VOUCHER`, the prod file, and both contract + subgraph key sets. Fixed the module docstring's wrong nav path.
- **Outputs:** edited `voucher_subgraph.py` (`open_manage_vouchers`, coords, docstring), `scripts/emit_coords.py`, regenerated `iwcs-coords.prod.json`; `tests/test_voucher_subgraph.py` `test_open_manage_vouchers_returns_via_profile_then_button` (Profile-before-button order, exactly two nav clicks); `tests/test_coords_contract.py` `profile_nav` added to `VOUCHER_KEYS`.
- **Expectations:** ✅ from post-deposit state the voucher leg returns via Profile then reaches the add-new form deterministically; a wrong landing fails closed at `verify_voucher_form` before any Save; Save single-click; first-deposit gate + $250 cap unchanged.

## G12 — Voucher leg: real deterministic READ coverage + quality gates  ✅ done
**Bug found via the coverage audit:** `voucher_subgraph` read `voucher_form` by
calling `reader.read_form_state()` — which returns *deposit* fields
(`form_visible/page_title/tx_class…`), not the `header/customer_name/
voucher_type_value/description_value/save_button_present` the voucher leg expects.
Under `rpa_clipboard` every voucher field came back `None` → `verify_voucher_form`
always failed closed. **The voucher leg only worked under the vision backend.**
- **New reader methods** `read_voucher_form` + `read_voucher_confirmation` in
  `rpa_read`, backed by **8 new voucher regions** (REGION_KEYS 10→18). `_rpa_try`
  now dispatches to them. `VOUCHER_TYPE` is single-sourced in `ocr_read` (shared
  with the reader so the on-screen exact-match can't drift). Added a label-anchored
  `extract_voucher_ref_text` (V-NNNNN; never a bare number). **Proven end-to-end:**
  the real reader now returns `header='Manage vouchers'`, `save_button_present=True`,
  the voucher-type value — where it returned all-`None` before.
- **Region calibration extended:** 4 voucher form regions (header, save, type,
  description) **offline-derived + self-verified** from `voucher-issue-form.png`
  (fixed a strip bug that ate the leading 'v' of "vouchers"). The 4 post-Save /
  PII regions stay live. Grand total now **10 regions offline-verified, 8 live**.
- **Two quality gates as LIVING NODES** (hard rule), mirroring the deposit leg:
  `verify_voucher_reads` (entry — golden-corpus self-check incl. the "$100 default
  must NOT match FTDM" and garbled-V-ref→None cases) + `assert_voucher_ready`
  (pre-commit, sole predecessor of `click_save`: save coord calibrated · amount ≤
  $250 cap · type verified this run · form verified · idempotency_key present).
  No `assert`, fail-closed, no retry. Voucher graph now **14 nodes**.
- Golden corpus + contract/calibration/reader tests updated; voucher gate topology
  + behaviour tests added. **223 tests green.**

## G7b — Read regions DERIVED offline via OCR-geometry  ✅ 6/10 done (was "all live")
**Premise overturned:** the atlas screenshots are **1920×1080 (runtime resolution)**,
so region rectangles can be DERIVED offline from them — not eyeballed live.
`region_calibration.py` (a LangGraph: derive → **self-verify gate** → persist →
report): OCR each shot with word geometry (tesseract TSV), anchor each region on a
label/value, compute a tight bbox, then **self-verify** by reading the box back
through the PRODUCTION parser and requiring it equals the expected value — a loose/
wrong box is refused, not written. OCR only DERIVES geometry (setup); runtime still
reads via clipboard drag-select (no OCR on the money path).
- **6 regions self-verified offline + written to the prod file:** page_title,
  submit_button, tx_class_value, tx_type_value, balance, balance_after. Proven
  end-to-end: the real `RPAClipboardReader` (fed the derived regions) returns
  `form_visible=True` (title=Adjust Balance, submit=Adjust account, class=Financial
  adjustment) and `balance=8.28` → **the deposit form-gate + balance/strict-zero
  read path is UNBLOCKED offline.**
- **tx_type box** derived from the clean default screenshot's closed `<select>`
  (type-row Y is identical in Payment/fin-adjustment layouts) and widened to the
  form-column edge (700) so the long MFCM value can't be clipped — while staying
  left of the read-only balance panel (x≈709). Content-sized `<select>` handled.
- **4 regions still need the live pass** (correctly NOT fabricated): customer_name
  (banner value PII-redacted in the shots), confirmation / ledger_ref / error
  (post-submit banners never rendered read-only). The SAME graph derives these
  from a live capture during the supervised dry-run — the live step is now "run the
  graph, it self-verifies," not "eyeball pixels."
- `emit_coords.py` preserves calibrated regions on re-run; tests:
  `test_region_calibration.py` (derive+self-verify+reader proof, skips w/o
  tesseract) + updated `test_coords_contract.py`. **218 tests green.**

## G7 — rpa_clipboard read regions  ✅ offline (scaffold + checklist) · ⏸ live (calibrate)
- **Inputs:** `rpa_read.REGION_KEYS` (10); atlas anchors (header band y≈174–235, heading band, field rows). **Honest finding:** the read-only atlas measured click points + banner *shapes*, NOT tight value bounding boxes; the confirmation/error/ledger banners were never rendered (atlas TODOs). So 9/10 regions can't be derived offline without guessing.
- **Work (offline, done):** extended `emit_coords.py` with a region mechanism that writes a `_meta.regions_status="UNCALIBRATED"` + `_meta.regions_todo` **live-calibration checklist** (per-region atlas anchor hint) and — per **NEVER ASSUME** — emits **no fabricated `*_region` rectangles**. `load_regions()` yields none → every deterministic read **fails closed** until live tuning. Two contract tests guard it (`test_regions_uncalibrated_and_fail_closed`, `test_any_future_region_rect_is_well_formed`).
- **Work (live, ⏸):** on a supervised session, drag-select and tighten each rectangle per the checklist (bind `balance_region` to the **Trading** balance only; census the confirmation dialog **first** for confirmation/ledger/error), confirming Ctrl+C copies exactly the value (sentinel never survives).
- **Outputs:** ✅ `_meta.regions_todo` in `iwcs-coords.prod.json`; extended `emit_coords.py`; contract tests. ⏸ calibrated rects added live.
- **Expectations:** offline ✅ — checklist covers all 10 REGION_KEYS, no malformed/fabricated rect, reads fail closed. live ⏸ — each region copies the exact IWCS value. **Name-match gate (G1) and deposit/voucher confirmations depend on this for live.**

## G8 — Value date  ✅ no-op (documented)
- **Inputs/Outputs/Expectations:** field is required, defaults to today; RPA leaves it untouched. No code. Documented so a future reader doesn't "fix" it.

## G9 — (structural) `deposit_subgraph` import-light refactor  🔧 optional
- **Inputs:** current top-level `from .vision_agent import VisionAgent` forces `anthropic` at import (blocks offline node tests).
- **Work:** lazy-import the vision fallback (as voucher/search do).
- **Outputs:** edited imports; `test_deposit_subgraph` collectable without anthropic.
- **Expectations:** deposit nodes import + test offline like search/voucher; no behavior change.

## G10 — Ledger/journal-ref capture robustness (from the video dry-run)
**Evidence:** the real post-submit banner is **`Journal posted. ID=81671`** (video
2026-06-16, frame `f_01242`). The old parser missed it (`_JO_RE` wanted `JO-`;
`_TXNID_RE` wanted `\d{6,}` but the id is 5 digits). Success detection is robust
already (balance delta + `strict_zero_check`); the id is **audit/non-repudiation**
and must **fail-open** (record posted + `needs_backfill`, **never retry** → no double-post).
Three-tier design:
- **Tier 2 — parser ✅ done + hardened.** Added a shared `_ledger_ref_from_text`
  (in `ocr_read`, reused by `rpa_read` — one copy, no drift): `JO-NNNNN` →
  `Journal posted. ID=N` → labelled `ID=N` → **label-adjacent** numeric id. **Every
  tier requires a ledger label — never a bare digit run.** *Validation caught a real
  defect:* on garbled frame `f_01371` the banner OCR'd as `Journa! posted. 1D=81671`
  and the original bare-`\d{6,}` fallback grabbed a WRONG `94000806` (footer glyph).
  Replaced it with a label-gated regex, so a garbled read now returns **None → Tier 3
  backfill** rather than a fabricated ref (invariant: *a wrong ref is worse than none*).
  Re-validated on the two real post-submit frames: clean `f_01242` → `81671`; garbled
  `f_01371` → `None`. Tests grounded on those exact strings. **203 green.**
- **Tier 1 — read characters not pixels  ⏸ (rides with G7-live).** Calibrate a tight
  `ledger_ref_region` on the **clipboard** path so `xclip` copies the literal
  `Journal posted. ID=81671` (zero OCR error — the tesseract dry-run *missed* that
  small green line entirely). Primary capture mechanism; OCR stays opt-in fallback.
- **Tier 3 — persistent-source backfill  🔨 (reconcile-graph).** If the transient
  banner read is empty, recover the id from **Balance history / Transactions search**
  (atlas: Balance history 819,269; Wallet→Transactions search 231,152) by matching
  customer + amount + value-date + the verified balance-after. Makes a missed banner
  a non-event. **Not yet built** — tracked as reconcile backlog.

## G11 — Money quality gates as LIVING GRAPH NODES  ✅ done
**Hard rule (user):** the gates ARE nodes in the LangGraph — not decorators,
wrappers, or external scripts. Two added to `deposit_subgraph`:
- **`verify_parse_layer` (entry node).** Before touching the console, replays a
  **golden corpus** of real IWCS strings (`golden_corpus.py`, grounded in the
  walkthrough-video OCR incl. the garbled-banner→`None` case) through the shared
  deterministic parse layer; any mismatch → fail closed (no deposit on an unsound
  reader). Pure strings, negligible cost.
- **`assert_ready_to_post` (pre-commit node), sits IMMEDIATELY before the one
  irreversible click** (topology-tested: `click_adjust_account`'s only predecessor).
  Re-asserts: amount_input/adjust_account_button calibrated · amount positive &
  ≤ `WININ_MAX_DEPOSIT` (new hard cap, default $500) · idempotency_key present ·
  transaction class+type **verified this run** (select nodes now stash
  `_tx_*_verified`) · balance_before captured. Any failure → `state['error']` →
  the click skips. **No `assert`** (‑O strips it); explicit fail-closed raises only.
- **Division of labour:** the pre-commit gate BOUNDS THE INTENT; `strict_zero_check`
  VERIFIES THE EFFECT (delta==amount) after — together they bracket the click.
- **Also fixed:** `read_balance_before` was missing the `error` short-circuit every
  other node has (would fire a read / clobber the root-cause error after an
  entry-gate abort); and `_tx_*_verified`/`_tx_*_value` are now DECLARED in
  `DepositState` (langgraph drops undeclared keys across nodes — the old
  `_tx_class_value` stash was silently dropped, set-but-never-read).
- **CI form:** `tests/test_golden_corpus.py` replays the same corpus as a build
  gate — the automated version of the manual dry-run. Deposit graph is now **15
  nodes** (topology + gate-behaviour tests: over-cap abort, missing-key abort,
  parse-regression entry abort, verified-class requirement). **211 tests green.**

**Design note (assertions):** test-time `assert` = the CI quality gate (use freely);
runtime safety = a node that REFUSES the action, never a bare `assert`. Anti-pattern
avoided: no gate hard-crashes post-commit and none triggers a retry.

---

## Execution order today  — ✅ ALL OFFLINE GAPS CLOSED
1. **G2 + G3 + G4** (deposit dropdown-select + coords + colon) — the money-moving core. ✅
2. **G5** (wire search into the graph + key-collision fix) — end-to-end. ✅
3. **G6** (voucher nav fix). ✅
4. **G7 offline** (region scaffold + live checklist) + **G9** (import-light). ✅
5. Stop before any live action. ✅ — nothing offline remains except the optional
   `iwcs_calibrate` clean-import tidy (cosmetic: drops the "anthropic missing"
   warning). Everything else needs the ⏸ supervised live session.

**Final offline status: 223 tests green** (6 pre-existing collection errors are the
legacy vision/playwright chain being replaced — untouched by this work).

## Video dry-run (2026-07-05) — procedure validated against Carlos's walkthrough
OCR-grounded (PaddleOCR frame-states + independent tesseract) on video
`2026-06-16-1217` (Yamil Moreira, $130). The `deposit_subgraph` node sequence is a
**1:1 match** to the observed procedure; the class/type literals compare **equal** to
the on-screen OCR (`Financial adjustment` / `MFCM: Top up of credit account - manual`),
the fin-adjustment layout (no Bank-account row) is confirmed, and strict-zero math
holds exactly (0.75 + 130.00 = 130.75). The only defect found — ledger-ref capture —
is now **G10 Tier 2 ✅**; Tier 1/3 tracked above. See `docs/sportsbook/` dry-run notes.

## Live gate (NOT today unless a supervised session is stood up)
Re-establishing the HDX session carries the single-login **lockout risk** and needs a
fresh VPN + login. It's required only for: **G7 live region calibration** (incl.
**G10 Tier 1** tight `ledger_ref_region`) and the **supervised dry-run** (test account,
`is_first_deposit=False` to skip the voucher, Adjust account NEVER clicked until an
explicit go). All offline code + tests proceed without it.

## Definition of done (today)
- G2/G3/G4/G5/G6 landed with **offline tests green** (deposit select, graph compose,
  voucher nav), the coord-key collision resolved, and the deposit graph provably ends
  in the correct dropdown state or fails closed.
- `iwcs_graph` runs access→search→deposit→(voucher)→teardown end-to-end against fakes.
- A short "ready for live calibration" note listing exactly what the next live session must do.
