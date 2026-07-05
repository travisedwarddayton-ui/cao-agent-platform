# G7-live — turnkey capture spec for the 6 remaining read regions

**Status (2026-07-05):** 12/18 read regions calibrated offline (self-verified). The 6
below are the *only* uncalibrated regions. They are **not offline-derivable**: they
render solely on a **post-mutation** page (after a real *Adjust account* / *Save
voucher*), and the atlas census correctly never performed a mutating click — so no
retained frame contains them (verified: 0 banner states across all 29 census frames).

This spec makes the supervised live pass a **single minimal session**: capture 3
screenshots at 1920×1080, drop them in, run the self-verify. The banner *formats* are
already grounded from the walkthrough video (see `golden_corpus.py`), so each derived
rect can be self-verified against a known-good parser output — no guessing.

## The 6 regions, by the state that produces them

| # | region_key | produced by | reach it | expected read (grounded) | self-verify parser |
|---|---|---|---|---|---|
| 1 | `confirmation_region` | deposit success | test acct → Adjust balance → Financial adjustment / MFCM → Adjust account | balance-after / "adjusted" banner | `parse_balance_text` / `extract_error_text` |
| 2 | `ledger_ref_region` **(G10-T1)** | deposit success | (same page, post-Adjust) | `Journal posted. ID=<n>` → `<n>` | `_ledger_ref_from_text` (golden: `ID=81671`→`81671`) |
| 3 | `error_region` | deposit **rejection** | force a reject (e.g. invalid/over-limit amount on the test acct) | `<reason>` banner | `extract_error_text` |
| 4 | `voucher_confirmation_region` | voucher success | test acct → Manage vouchers → Add new → FTDM 2026 → Save | "Voucher created…" banner | `extract_error_text` / presence |
| 5 | `voucher_ref_region` | voucher success | (same page, post-Save) | `Voucher created. V-<n>` → `V-<n>` | `extract_voucher_ref_text` (golden: `V-55012`) |
| 6 | `voucher_error_region` | voucher **rejection** | force a reject (e.g. cap/eligibility) | `<reason>` banner | `extract_error_text` |

→ **3 capture states:** (A) post-deposit-success, (B) post-voucher-success,
(C) one rejection page (covers both error regions if the banner sits in the same spot;
otherwise capture a deposit reject + a voucher reject).

### Harness is ARMED for 4 of the 6 (2026-07-05)

`region_calibration.py` now carries grounded `LIVE_REGION_SPECS` for the 4 banners whose
anchor + parser are known from `golden_corpus` — **ledger_ref_region, confirmation_region,
voucher_ref_region, voucher_confirmation_region**. The turnkey pass is now just:

1. Drop `A-deposit-confirm.png` and `B-voucher-confirm.png` (1920×1080) into the screens dir.
2. Re-run `python -m winin_worker.region_calibration --screens <dir>`.

The SAME derive→self-verify→persist graph boxes each banner line (`mode: "line"`), reads it
back through the production parser, and commits the rect **only if a well-formed value comes
out** (a mis-placed box → parser returns None → fail closed). Offline, with the frames absent,
each is reported `awaiting live capture` — armed, never fabricated. The 2 **rejection** banners
(`error_region`, `voucher_error_region`) stay operator-supplied: their banner text was never
observed, so per NEVER-ASSUME the operator passes `find`+`expect` at capture rather than the
harness guessing.

## The one-pass procedure (turnkey)

1. **Supervised, on a TEST account only.** This is the single sanctioned mutating pass.
   Honour the hard rules: one VPN attempt on explicit go-ahead, no rapid reconnect; do
   **not** run the mutation on the shared `c.devarona` lockout account; "you shall not
   deposit" is lifted ONLY here, ONLY on the test account, ONLY with a supervised go.
2. Capture each state as a full-screen **1920×1080** PNG (same surface as the census:
   Citrix HDX published Chrome on Xvfb `:99`). Name them e.g. `A-deposit-confirm.png`,
   `B-voucher-confirm.png`, `C-reject.png`; drop into `docs/sportsbook/atlas-screens/`
   (or a `live-frames/` dir) — they may contain PII, so keep them **local-only** (the
   `winin_ui_atlas` private-store convention), not committed.
3. Derive + self-verify each rect the same way the other 12 were done: OCR the banner
   text, box the value, read it back through the parser above, confirm it equals the
   expected output. Only a rect that reads back the right value gets committed.
4. Emit to `iwcs-coords.prod.json` (move each key out of `_meta.regions_todo`), re-run
   `ops/ingest_winin_atlas.py`, and update `test_coords_contract.py`
   (`LIVE_REGIONS` → shrink; the invariant `OFFLINE|NAME|LIVE == REGION_KEYS` must hold).

## G10 ledger note — Tier-1 region vs Tier-3 reconcile

**G10-T1 (`ledger_ref_region`, region #2 above)** must be a **tight** rectangle around
just `Journal posted. ID=<n>` so the clipboard copies the id verbatim (zero OCR error —
the offline tesseract pass *missed* this 5-digit id). Calibrate it on the post-Adjust
success frame during the same live pass.

**If it is still missed at runtime**, the deposit fails closed ("effect UNVERIFIED") and
the now-wired **Tier-3 reconcile** (`reconcile_subgraph`, invoked from `iwcs_graph`
via `needs_reconcile`) recovers the id from **Balance history** by matching
amount + value-date + credit-direction — a single unambiguous match or fail closed.
So Tier-1 is the fast path; Tier-3 is the safety net; Tier-2 (the parser) is done.
Calibrating the Balance-history LIST region is the remaining live piece that turns the
reconcile reads on (`read_transaction_rows` returns None until then).

## Safe degradation until then (why this is not blocking)

With these 6 uncalibrated, the reads **fail closed** (tested), and the RPA degrades
safely rather than guessing:

- **Deposit ledger ref:** `_ledger_ref_from_text` returns `None` on an unreadable/garbled
  banner → **reconcile backfill (G10 Tier 3)**, never a wrong number. A wrong ref is
  worse than none.
- **Deposit confirmation/error:** an error banner is a *trustworthy* read; absence fails
  closed. No money-state is inferred without a confirmed read.
- **Voucher confirmation/ref:** voucher failure is **non-fatal (D-007)** — the Save fired
  and is recorded; a missing V-ref is captured by reconcile, not blocked on.

So the deposit/voucher legs run and stay safe today; these 6 regions only add the live
post-action *reads*, and the mitigations above cover their absence. **Blocked on: the
supervised live session (winin VPN wait-state) — engineering is turnkey.**
