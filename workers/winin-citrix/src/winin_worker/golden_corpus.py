"""Golden corpus — real IWCS screen strings + their expected parsed values, used
by the `verify_parse_layer` money-gate node (deposit_subgraph) AND by
tests/test_golden_corpus.py.

Every record is GROUNDED in the winin walkthrough-video OCR (Mongo/JSONL
`states_2026-06-16-1217.jsonl`, frames noted per row) — no invented strings.
The point of the corpus is a *regression gate*: if a refactor breaks the shared
deterministic parse layer (the functions both read backends use), replaying these
known-good strings catches it before the RPA is ever pointed at a live money
screen. This is exactly the class of bug the 2026-07-05 dry-run found by hand
(garbled banner → a WRONG ledger id); the garbled-frame row below locks that fix
in permanently.

Import-light: pulls only the deterministic text parsers from `rpa_read`
(→ `ocr_read`); no anthropic / playwright / langgraph.
"""

from __future__ import annotations

from typing import Any

# (kind, text, expect, src) — `text` is what a tight read region copies; `expect`
# is what the parse layer must return. `src` is the video frame / state provenance.
GOLDEN: list[dict[str, Any]] = [
    # ── ledger / journal reference ──
    {"kind": "ledger_ref", "text": "Journal posted. ID=81671",
     "expect": "81671", "src": "f_01242 / s0121 (clean OCR of the real post-submit banner)"},
    {"kind": "ledger_ref", "text": "Journa! posted. 1D=81671  94000806",
     "expect": None, "src": "f_01371 / s0137 (GARBLED OCR — must fail to None, never a wrong number)"},
    {"kind": "ledger_ref", "text": "JO-86021",
     "expect": "JO-86021", "src": "canonical JO-NNNNN format"},
    {"kind": "ledger_ref", "text": "Transaction ID 1094693",
     "expect": "1094693", "src": "label-adjacent numeric id"},
    # ── page title ──
    {"kind": "page_title", "text": "Adjust balance",
     "expect": "Adjust Balance", "src": "f_01212 / s0120 (orange heading)"},
    # ── transaction routing dropdowns (the two that book the deposit) ──
    {"kind": "tx_class", "text": "Financial adjustment",
     "expect": "Financial adjustment", "src": "f_01212 / s0120"},
    {"kind": "tx_type", "text": "MFCM: Top up of credit account - manual",
     "expect": "MFCM: Top up of credit account - manual", "src": "f_01212 / s0120 (note the colon)"},
    # ── balances (strict-zero inputs) ──
    {"kind": "balance", "text": "0.75 USD",
     "expect": 0.75, "src": "s0120 Trading balance BEFORE"},
    {"kind": "balance", "text": "130.75 USD",
     "expect": 130.75, "src": "s0121 Trading balance AFTER (0.75 + 130.00)"},
    # ── voucher leg (D-007) ──
    {"kind": "voucher_type", "text": "First Time Deposit Match 2026 (FTDM 2026)",
     "expect": "First Time Deposit Match 2026 (FTDM 2026)", "src": "manage-vouchers type option 6"},
    {"kind": "voucher_type", "text": "$100.00 No-Sweat Welcome Free-Be",
     "expect": None, "src": "the DEFAULT option — must NOT match FTDM (never issue wrong voucher)"},
    {"kind": "voucher_header", "text": "Manage vouchers",
     "expect": "Manage vouchers", "src": "voucher-issue-form heading"},
    {"kind": "voucher_ref", "text": "Voucher created. V-55012",
     "expect": "V-55012", "src": "post-Save confirmation banner"},
    {"kind": "voucher_ref", "text": "Voucher created (no ref shown)",
     "expect": None, "src": "no V-ref present → None, never a bare number"},
]


def _apply(kind: str, text: str) -> Any:
    """Run one corpus string through the production (rpa_clipboard) parse layer.
    Imported lazily so this module stays cheap to import."""
    from .rpa_read import (
        TRANSACTION_CLASS,
        TRANSACTION_TYPE,
        VOUCHER_HEADER,
        VOUCHER_TYPE,
        classify_title_text,
        extract_ledger_ref_text,
        extract_voucher_ref_text,
        match_canonical,
        parse_balance_text,
    )
    if kind == "ledger_ref":
        return extract_ledger_ref_text(text)
    if kind == "page_title":
        return classify_title_text(text)
    if kind == "tx_class":
        return match_canonical(text, TRANSACTION_CLASS)
    if kind == "tx_type":
        return match_canonical(text, TRANSACTION_TYPE)
    if kind == "balance":
        return parse_balance_text(text)
    if kind == "voucher_type":
        return match_canonical(text, VOUCHER_TYPE)
    if kind == "voucher_header":
        return match_canonical(text, VOUCHER_HEADER)
    if kind == "voucher_ref":
        return extract_voucher_ref_text(text)
    raise ValueError(f"unknown golden-corpus kind: {kind!r}")


def check_parse_layer() -> list[str]:
    """Replay the whole corpus through the parse layer. Returns a list of
    human-readable failure strings — EMPTY means the parse layer is healthy.
    Pure + deterministic (string parsing only); safe to call per deposit run."""
    fails: list[str] = []
    for r in GOLDEN:
        got = _apply(r["kind"], r["text"])
        if got != r["expect"]:
            fails.append(
                f"{r['kind']} [{r['src']}] {r['text']!r}: got {got!r}, expected {r['expect']!r}"
            )
    return fails
