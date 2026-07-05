"""Deterministic reconcile subgraph — G10 Tier 3 (persistent-source backfill).

When a deposit's TRANSIENT post-submit banner could not be read — `strict_zero_check`
set "effect UNVERIFIED", or `read_confirmation` returned no `ledger_ref` — recover the
journal id from a PERSISTENT source (Balance history / Transactions search) by matching
the customer's just-posted transaction on amount + value-date + credit direction. A
missed banner becomes a non-event, WITHOUT ever guessing a ref (a wrong ref is worse
than none).

Same discipline as the deposit/voucher/search legs: living quality gates, fail-closed,
`WININ_READ_BACKEND=rpa_clipboard`, no LLM. The transaction-history LIST is not in the
atlas census, so its read is LIVE-GATED — `read_transaction_rows` returns None until the
history-list region is calibrated, and the graph fails closed rather than guessing.
"""
from __future__ import annotations

import logging
import os
from typing import Any, Optional, TypedDict

from .ocr_read import _ledger_ref_from_text
from .value_date import within_tolerance as _within_tolerance

log = logging.getLogger(__name__)

_READ_BACKEND = os.environ.get("WININ_READ_BACKEND", "rpa_clipboard").strip().lower()
_SETTLE_MS = 400
_AMT_EPSILON = 0.005   # half-cent, same as strict_zero_check


class ReconcileState(TypedDict, total=False):
    # ── Inputs (from the deposit leg's unverified / ledger-missing outcome) ──
    customer_name:   Optional[str]
    phone:           Optional[str]
    amount:          float            # the deposit amount to match
    value_date:      Optional[str]    # 'MM/dd/yyyy' — the deposit's value date (today)
    balance_after:   Optional[float]  # if the balance WAS read, cross-check against it
    idempotency_key: Optional[str]
    trigger:         Optional[str]    # why we are reconciling (audit string)
    coords:          dict
    page:            Any
    reader:          Any              # injected in tests; prod uses the rpa singleton

    # ── Derived ──
    rows:            Optional[list]
    matched:         Optional[dict]
    ledger_ref:      Optional[str]

    # ── Terminal markers ──
    reconciled:      bool
    error:           Optional[str]


class ReconcileError(Exception):
    """Local reconcile failure (kept import-light; node-testable without a display)."""


# Markers our OWN code sets when a deposit's outcome is UNKNOWN (money may have moved
# but we could not confirm it). A clean rejection banner contains none of these, so it
# is correctly a decided non-event and does NOT reconcile.
_UNKNOWN_OUTCOME_MARKERS = (
    "effect UNVERIFIED",            # strict_zero_check: landed, balance unreadable
    "submit may have landed",       # read_confirmation: read raised after the click
    "submit dispatch error",        # click_adjust_account: the click itself raised (B4)
    "pending intent recovery",      # orchestrator: a prior run's durable intent (B4)
)


def needs_reconcile(deposit_state: dict) -> bool:
    """Predicate for the orchestrator: run reconcile when the deposit's money-moving
    action was DISPATCHED (the click landed, or was issued-then-unknown, or a prior run
    left a pending intent) but we never confirmed the effect — an UNVERIFIED banner, a
    read that failed, a click that raised, or a verified move with no ledger ref. Never
    on a clean rejection (a decided non-event) or an action that was never dispatched."""
    dispatched = deposit_state.get("submitted") or deposit_state.get("submit_dispatched")
    if not dispatched:
        return False
    if deposit_state.get("effect_verified") and not deposit_state.get("ledger_ref"):
        return True
    err = deposit_state.get("error") or ""
    return any(m in err for m in _UNKNOWN_OUTCOME_MARKERS)


# ─── Pure matching core (offline-testable, no I/O) ───────────────────────────


def _is_credit(row: dict) -> bool:
    """A deposit is a credit / top-up. Exclude debit/withdrawal/down/clawback rows;
    fall back to the signed amount when the type is unknown."""
    t = str(row.get("type") or "").lower()
    if any(k in t for k in ("withdraw", "debit", "down", "clawback")):
        return False
    if any(k in t for k in ("mfcm", "top up", "top-up", "credit", "deposit", "payment")):
        return True
    amt = row.get("amount")
    return amt is None or float(amt) > 0


def match_deposit(rows, amount, value_date) -> tuple[Optional[dict], str]:
    """Find the UNAMBIGUOUS transaction matching this deposit. Returns
    (row | None, reason). Match on amount (cents-equal) + value_date (same day, when
    both present) + credit direction. 0 matches or >1 → (None, reason) — never guess."""
    if not rows:
        return None, "no transaction rows to match"
    cands = []
    for r in rows:
        a = r.get("amount")
        if a is None:
            continue
        if abs(abs(float(a)) - abs(float(amount))) > _AMT_EPSILON:
            continue
        # Value-date match with ±1 day tolerance for the midnight timezone-skew boundary
        # (B5). Uniqueness is preserved by amount+credit+customer scope: an adjacent
        # same-amount deposit makes the set ambiguous → fail closed, never a wrong pick.
        if value_date and r.get("value_date") and not _within_tolerance(r["value_date"], value_date):
            continue
        if not _is_credit(r):
            continue
        cands.append(r)
    if len(cands) == 1:
        return cands[0], ""
    if not cands:
        return None, f"no credit transaction of {amount} on {value_date} found"
    return None, f"{len(cands)} transactions match {amount}/{value_date} — ambiguous"


# ─── Read boundary (rpa_clipboard in prod; injected reader in tests) ──────────


def _reader(state: ReconcileState):
    reader = state.get("reader")
    if reader is not None:
        return reader
    if _READ_BACKEND not in ("rpa_clipboard", "rpa", "rpa+vision"):
        raise ReconcileError(f"unsupported WININ_READ_BACKEND={_READ_BACKEND!r}")
    from .rpa_read import get_reader
    return get_reader()


def _read_rows(state: ReconcileState) -> tuple[Optional[list], str]:
    """(rows | None, reason). None → history could not be read (region live-gated /
    unavailable) → the graph fails closed. Reader contract: optional
    ``read_transaction_rows(page) -> Optional[list[dict]]``."""
    try:
        reader = _reader(state)
    except ReconcileError as err:
        return None, str(err)
    if hasattr(reader, "available") and not reader.available():
        return None, "rpa_clipboard unavailable (regions uncalibrated)"
    fn = getattr(reader, "read_transaction_rows", None)
    if fn is None:
        return None, "transaction-history read unavailable (history-list region live-gated)"
    try:
        rows = fn(state.get("page"))
    except Exception as err:
        return None, f"transaction-history read error: {err}"
    return (rows if isinstance(rows, list) else None), \
        ("" if isinstance(rows, list) else "transaction history unreadable")


# ─── Nodes (living gates + steps) ────────────────────────────────────────────


def verify_reconcile_inputs(state: ReconcileState) -> ReconcileState:
    """ENTRY GATE (living node). Cannot reconcile without a target to match —
    require a positive amount, a customer identity, and a value-date anchor."""
    state.setdefault("reconciled", False)
    amt = state.get("amount")
    if not (isinstance(amt, (int, float)) and not isinstance(amt, bool) and amt > 0):
        state["error"] = f"reconcile: invalid amount {amt!r} — nothing to match"
    elif not (state.get("customer_name") or state.get("phone")):
        state["error"] = "reconcile: no customer identity to scope the history search"
    elif not state.get("value_date"):
        state["error"] = "reconcile: no value_date anchor to match the transaction"
    return state


def open_transaction_history(state: ReconcileState) -> ReconcileState:
    """Navigate to the customer's Balance history (the persistent source)."""
    if state.get("error"):
        return state
    coords = state.get("coords") or {}
    xy = coords.get("balance_history")
    if not xy or tuple(xy) == (0, 0):
        state["error"] = "reconcile: balance_history coord not calibrated — cannot open history"
        return state
    page = state["page"]
    x, y = xy
    page.mouse.click(x, y)
    page.wait_for_timeout(_SETTLE_MS)
    return state


def read_transactions(state: ReconcileState) -> ReconcileState:
    if state.get("error"):
        return state
    rows, reason = _read_rows(state)
    state["rows"] = rows
    if rows is None:
        state["error"] = f"reconcile: could not read transaction history ({reason}) — failing closed"
    return state


def match_transaction(state: ReconcileState) -> ReconcileState:
    """MATCH GATE (living node). Exactly one credit transaction matching
    amount+value_date, else fail closed — 0 → not found, >1 → ambiguous. Never guess."""
    if state.get("error"):
        return state
    matched, reason = match_deposit(state.get("rows"), state["amount"], state.get("value_date"))
    if matched is None:
        state["error"] = f"reconcile: {reason} — cannot recover the ledger ref, failing closed"
        return state
    state["matched"] = matched
    return state


def extract_and_verify(state: ReconcileState) -> ReconcileState:
    """POST GATE (living node). Recover the ref from the matched row and verify it is
    well-formed and the amounts (and balance-after, if known) agree — else fail closed."""
    if state.get("error"):
        return state
    row = state.get("matched") or {}
    ref = row.get("ledger_ref") or _ledger_ref_from_text(
        str(row.get("raw") or row.get("journal") or "")
    )
    if not ref:
        state["error"] = "reconcile: matched a transaction but no ledger ref present — failing closed"
        return state
    a = row.get("amount")
    if a is None or abs(abs(float(a)) - abs(float(state["amount"]))) > _AMT_EPSILON:
        state["error"] = (
            f"reconcile: matched-row amount {a!r} != deposit {state['amount']!r} — failing closed"
        )
        return state
    ba_exp, ba_row = state.get("balance_after"), row.get("balance_after")
    if ba_exp is not None and ba_row is not None and abs(float(ba_exp) - float(ba_row)) > _AMT_EPSILON:
        state["error"] = (
            f"reconcile: balance-after mismatch (row {ba_row} vs expected {ba_exp}) — failing closed"
        )
        return state
    state["ledger_ref"] = str(ref)
    state["reconciled"] = True
    log.info("reconcile: recovered ledger_ref=%s for amount=%s (%s)",
             ref, state.get("amount"), state.get("trigger"))
    return state


def build_reconcile_graph():
    """Compile the reconcile subgraph. langgraph imported lazily so node-level unit
    tests never require it."""
    from langgraph.graph import END, StateGraph

    b = StateGraph(ReconcileState)
    order = [
        ("verify_reconcile_inputs", verify_reconcile_inputs),   # entry gate
        ("open_transaction_history", open_transaction_history),
        ("read_transactions",       read_transactions),
        ("match_transaction",       match_transaction),         # unambiguous-match gate
        ("extract_and_verify",      extract_and_verify),        # post gate
    ]
    for name, fn in order:
        b.add_node(name, fn)
    b.set_entry_point(order[0][0])
    for (a, _), (c, _) in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge(order[-1][0], END)
    return b.compile()
