#!/usr/bin/env python3
"""Emit the production IWCS coords JSON directly from the hand-built UI atlas —
a VISION-FREE calibration. Replaces the `iwcs_calibrate` vision pass: the atlas
(docs/sportsbook/iwcs-ui-atlas.md, captured read-only on the live 23.21.2.1
console 2026-07-05) already gives exact 1920x1080 click points, so we write the
flat calibration-format file `deposit_subgraph`/`voucher_subgraph`/`rpa_read`
consume — no Claude vision, no live session.

Values are sourced in docs/sportsbook/iwcs-rpa-flow-design.md. The Adjust-balance
field coords are the *Financial-adjustment* layout (Bank-account row absent →
fields shifted up ~25px from the Payment layout), read off atlas-screens frame
13-finadj-form.png — because the deposit path is class=Financial adjustment.

Usage:
  python scripts/emit_coords.py [--out /etc/winin-worker/iwcs-coords.json]
Default --out is docs/sportsbook/iwcs-coords.prod.json (repo copy; deploy that to
/etc/winin-worker/iwcs-coords.json on the sidecar).

Re-run ONLY after IGT ships a new IWCS release: re-census the atlas first, then
update the tables here.
"""
from __future__ import annotations

import argparse
import json
import pathlib

ATLAS_VERSION = "23.21.2.1"
CALIBRATED = "2026-07-05"

# ── Deposit leg (Adjust balance, class=Financial adjustment / MFCM top-up) ──
# Keys match deposit_subgraph.REQUIRED_KEYS + two new ones (value_date_input is
# left at its default today, but recorded for completeness).
DEPOSIT = {
    "wallet_tab":                 [174, 128],   # nav Wallet — HOVER to open menu
    "adjust_balance_item":        [215, 204],   # Wallet menu → Adjust balance
    "transaction_class_dropdown": [405, 275],
    "transaction_type_dropdown":  [422, 300],
    "amount_input":               [433, 324],   # "Amount to be credited" (fin-adj row)
    "value_date_input":           [383, 349],   # defaults today — leave
    "external_ref_input":         [463, 380],
    "reason_input":               [463, 448],   # DEPOSIT Reason (differs from voucher!)
    "adjust_account_button":      [382, 516],
}

# ── Search leg (Customer search → results/details) ──
# GROUNDED: verify_customer + Carlos's canonical do "type phone digits, press
# Enter, read the banner" — that's the QUICK 'Account number or username' box
# (Enter-submit direct lookup), NOT the full-form Mobile-phone + Search button.
# A unique phone lands directly on Customer details; an ambiguous one lands on a
# results list (open row 1). The subgraph branches on the observed page.
SEARCH = {
    "quick_search_box":    [168, 317],   # 'Account number or username' — type phone + Enter
    "result_row1_open":    [13, 231],    # leading open-icon row 1 (only if it lands on a list)
    # fallbacks (full-form path) if the quick box is ever wrong for a tenant:
    "search_phone_input":  [525, 336],   # 'Mobile phone' field
    "search_button":       [433, 453],
}

# ── Voucher leg (Profile → Manage vouchers → Add new) ──
# NOTE the namespaced voucher_reason_input — voucher_subgraph must read THIS key,
# not the deposit "reason_input" (they are different screen positions).
VOUCHER = {
    "profile_nav":            [113, 128],   # global nav 'Profile' — RETURN to Customer
                                            # details post-deposit so the action row shows
    "manage_vouchers_item":   [994, 269],   # profile action button (NOT a Wallet submenu)
    "add_new_button":         [413, 349],
    "voucher_type_dropdown":  [556, 388],
    "original_amount_input":  [414, 412],
    "description_input":      [623, 435],
    "voucher_reason_input":   [585, 516],
    "save_button":            [352, 574],
}


# ── Read-region calibration (rpa_clipboard drag-select rectangles) ──
# rpa_read copies EXACTLY one value per read by drag-selecting a tight rectangle
# [x1,y1,x2,y2] and Ctrl+C. Those rectangles bound VALUE TEXT — which the
# read-only atlas census did NOT measure: it captured click points, the header-
# band y-range, and banner *shapes*, but not the tight bounding box of, say, the
# Trading-balance number (the band shows several balances) or the customer name.
# Worse, the confirmation / error / ledger-ref banners were never even rendered
# during the census — they are explicit atlas TODOs ("Adjust account confirmation
# dialog shape ... census separately").
#
# So we DO NOT fabricate region rectangles here (NEVER ASSUME). Each region below
# records the atlas ANCHOR a live calibrator starts from and stays UNCALIBRATED
# until a supervised live pass measures the tight box. Because no `*_region`
# 4-tuple is emitted yet, rpa_read.load_regions() yields none → every
# deterministic read FAILS CLOSED until live calibration adds them. This is the
# safe default: a missing region refuses; a fabricated one could silently copy
# the wrong number.
REGIONS_STATUS = "UNCALIBRATED — live drag-select calibration required before any read is trusted"

REGIONS_TODO = {
    "balance_region":        "customer banner header band y≈174–235; bind TIGHTLY to the TRADING balance value only (band also shows Current/Promo/Unused/Withdrawal/Locked — do NOT span them).",
    "customer_name_region":  "customer banner header band y≈174–235; the full-name text only (feeds the G1 name-match safety gate).",
    "page_title_region":     "orange page heading just below the nav (y≈150–175), left-aligned x≈40–400; must copy e.g. 'Adjust Balance' / 'Customer details' / 'Manage vouchers'.",
    "submit_button_region":  "primary submit button label — deposit 'Adjust account' near (382,516); voucher 'Save' near (352,574).",
    "tx_class_value_region": "Transaction class dropdown current value, the (405,275) row (verifies class=Financial adjustment).",
    "tx_type_value_region":  "Transaction type dropdown current value, the (422,300) row (verifies MFCM top-up literal).",
    "balance_after_region":  "post-submit Trading balance — usually the same box as balance_region after the confirmation repaints; confirm live.",
    "confirmation_region":   "success banner text — SHAPE UN-CENSUSED (atlas TODO); census the confirmation dialog live FIRST, then bound it.",
    "ledger_ref_region":     "journal / transaction reference (JO-xxxxxxxx) in the confirmation — UN-CENSUSED; census live with the confirmation dialog.",
    "error_region":          "red error-banner text — UN-CENSUSED; census live.",
    # ── Voucher leg (Manage-vouchers Add-new form + result) ──
    "voucher_header_region":            "'Manage vouchers' heading (offline-derivable from voucher-issue-form.png).",
    "voucher_customer_name_region":     "customer full name in the voucher banner — PII-redacted in shots; census live.",
    "voucher_type_value_region":        "selected 'Voucher type' dropdown value (offline-derivable).",
    "voucher_description_value_region": "'Description' field value (offline-derivable).",
    "voucher_save_button_region":       "the 'Save' button label (offline-derivable).",
    "voucher_confirmation_region":      "post-Save success banner — UN-CENSUSED; census live.",
    "voucher_ref_region":               "issued voucher ref 'V-NNNNN' — UN-CENSUSED; census live.",
    "voucher_error_region":             "voucher error banner — UN-CENSUSED; census live.",
}


def build_payload() -> dict:
    payload: dict = {
        "_meta": {
            "source": "vision-free: emitted from docs/sportsbook/iwcs-ui-atlas.md",
            "app_version": ATLAS_VERSION,
            "calibrated": CALIBRATED,
            "viewport": [1920, 1080],
            "deposit_form_layout": "Financial adjustment (Bank-account row absent)",
            "regions_status": REGIONS_STATUS,
            "regions_todo": REGIONS_TODO,
        }
    }
    payload.update(DEPOSIT)
    payload.update(SEARCH)
    payload.update(VOUCHER)
    # NB: no `*_region` keys emitted — see REGIONS_TODO. load_regions() yields
    # none until a live pass adds the calibrated rectangles, so reads fail closed.
    return payload


def main() -> None:
    here = pathlib.Path(__file__).resolve().parent.parent
    default_out = here / "docs" / "sportsbook" / "iwcs-coords.prod.json"
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(default_out))
    args = ap.parse_args()
    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = build_payload()
    # Preserve any calibrated read-region rectangles already in the target file
    # (written by winin_worker.region_calibration) — this emitter owns the POINT
    # coords, not the regions, and must not clobber them on a re-run.
    if out.exists():
        old = json.loads(out.read_text())
        old_regions = {k: v for k, v in old.items()
                       if k.endswith("_region") and isinstance(v, list) and len(v) == 4}
        if old_regions:
            payload.update(old_regions)
            todo = payload["_meta"]["regions_todo"]
            for k in old_regions:
                todo.pop(k, None)
            payload["_meta"]["regions_status"] = (
                f"{len(old_regions)} region(s) calibrated; {len(todo)} still need "
                f"the live pass: {sorted(todo)}" if todo
                else f"all {len(old_regions)} regions calibrated")
    out.write_text(json.dumps(payload, indent=2))
    print(f"[emit_coords] wrote {out}")
    for group, d in (("deposit", DEPOSIT), ("search", SEARCH), ("voucher", VOUCHER)):
        print(f"  {group}:")
        for k, v in d.items():
            print(f"    {k:28s} = {tuple(v)}")
    print(f"  read regions: {REGIONS_STATUS}")
    for k, hint in REGIONS_TODO.items():
        print(f"    {k:28s} ← {hint}")


if __name__ == "__main__":
    main()
