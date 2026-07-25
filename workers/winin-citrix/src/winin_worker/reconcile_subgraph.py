"""LangGraph: forward per-deposit reconciliation (D1).

Model (Travis): email_ledger = the QUEUE (work to do); iwcs_ledger = CURRENT
STATE (source of truth). This graph drains ONE outstanding queue item (a deposit
email) against the IWCS state, driving iwcs_ledger.is_reconciled through
false -> in_progress -> finished, and flipping the email's reconciled flag when
matched. A runner loops the queue; this graph handles a single deposit.

READ-ONLY w.r.t. money — it reconciles, it never posts. All external effects are
injected via state so the graph unit-tests fully offline with fakes:

  reader      : .read_deposits(phone) -> list[candidate dict]. In prod this wraps
                search_subgraph + ledger_scrape (targeted, per-customer) which ALSO
                upserts the rows into iwcs_ledger (is_reconciled defaults 'false').
                Each candidate: {row_key, transaction_id, credit_cents, description}.
  store       : IwcsLedgerStore-like: .set_reconciled(row_keys, state).
  email_store : .is_reconciled(message_id) -> bool ; .mark_reconciled(message_id, ref).

Nodes (fail-closed; a graph error never silently reports success):
  guard_idempotency -> targeted_read -> select_and_mark -> finalize

Terminal outcome:
  'already'     - the email was already reconciled (skipped, no work)
  'reconciled'  - matched an IWCS credit: row -> finished, email flipped
  'outstanding' - no matching IWCS credit yet: still queued (the real work)
  'error'       - a step failed conclusively; nothing was flipped
"""
from __future__ import annotations

import logging
import os
from typing import Any, Optional, TypedDict

log = logging.getLogger(__name__)

# Amount is exact (cents). The ATH-time in the IWCS note discriminates a
# customer's same-amount deposits; tolerance on the 12h clock (minutes).
_TIME_TOL_MIN = int(os.environ.get("WININ_RECON_TIME_TOL_MIN", "5"))


class ReconcileState(TypedDict, total=False):
    _run_id: Optional[str]
    _seq: Optional[int]
    # ── input: one outstanding deposit from the email queue ──
    message_id:    str
    phone:         str
    amount_cents:  int
    ath_clock:     Optional[int]   # minute-of-12h-clock of the email's ATH time (PR)
    expected_name: Optional[str]
    # ── injected effects (fakes in tests) ──
    reader:        Any
    store:         Any
    email_store:   Any
    # ── derived ──
    candidates:    list
    picked_row_key: Optional[str]
    matched:       bool
    outcome:       Optional[str]
    error:         Optional[str]


# ─── pure helpers ────────────────────────────────────────────────────────────

def _cand_clock(desc: Optional[str]):
    """Nearest-usable ATH clock position from a candidate's IWCS note, or None."""
    from .iwcs_ledger_store import parse_clock_positions
    return parse_clock_positions(desc or "")


def select_match(candidates: list, amount_cents: int, ath_clock: Optional[int]):
    """The reconciliation test (task 4). Return the single best-matching candidate
    or None. Exact amount is required; among same-amount candidates the ATH time
    breaks ties (and rejects a confidently-different-time same-amount deposit).

    Conservative: a candidate with no readable note time is KEPT (still a possible
    match) — mirrors iwcs_ledger_store.filter_by_time_proximity."""
    from .iwcs_ledger_store import clock_distance
    same_amt = [c for c in candidates if int(c.get("credit_cents") or 0) == int(amount_cents)]
    if not same_amt:
        return None
    # No ATH time on the email side -> can't discriminate; amount-only match.
    if ath_clock is None:
        return same_amt[0]
    # Otherwise EVERY same-amount candidate (even a lone one) must be time-
    # compatible: a readable, confidently-different time means it's a DIFFERENT
    # deposit (ours isn't posted yet) -> no match. Unreadable time is kept.
    best, best_gap = None, None
    for c in same_amt:
        times = _cand_clock(c.get("description"))
        if not times:
            gap = _TIME_TOL_MIN  # unreadable time: keep as a boundary candidate
        else:
            gap = min(clock_distance(t, ath_clock) for t in times)
        if gap <= _TIME_TOL_MIN and (best_gap is None or gap < best_gap):
            best, best_gap = c, gap
    return best


# ─── nodes ───────────────────────────────────────────────────────────────────

def guard_idempotency(state: ReconcileState) -> ReconcileState:
    """Task 7: never re-process a drained item. If the email is already reconciled,
    short-circuit — no read, no state change."""
    es = state.get("email_store")
    try:
        if es is not None and es.is_reconciled(state.get("message_id")):
            state["outcome"] = "already"
    except Exception as err:  # a store that can't answer must not fail the graph
        log.warning("reconcile.guard: is_reconciled check failed (%s)", err)
    return state


def targeted_read(state: ReconcileState) -> ReconcileState:
    """Task 2: read THIS customer's IWCS deposit rows (targeted, not a full scrape).
    In prod the reader also upserts them into iwcs_ledger (is_reconciled='false')."""
    if state.get("outcome") or state.get("error"):
        return state
    reader = state.get("reader")
    if reader is None:
        state["error"] = "reconcile: no IWCS reader injected — cannot read current state"
        return state
    try:
        state["candidates"] = list(reader.read_deposits(state["phone"]))
    except Exception as err:
        state["error"] = f"reconcile.targeted_read: {err}"
    return state


def select_and_mark(state: ReconcileState) -> ReconcileState:
    """Tasks 3+4: pick the matching IWCS credit and mark it in_progress. No match
    on amount+time -> picked stays None (the deposit isn't in IWCS yet)."""
    if state.get("outcome") or state.get("error"):
        return state
    cands = state.get("candidates") or []
    picked = select_match(cands, state.get("amount_cents"), state.get("ath_clock"))
    if picked is None:
        state["picked_row_key"] = None
        state["matched"] = False
        return state
    rk = picked.get("row_key")
    state["picked_row_key"] = rk
    state["matched"] = True
    store = state.get("store")
    if store is not None and rk:
        try:
            store.set_reconciled([rk], "in_progress")
        except Exception as err:  # visibility-only state; don't fail the reconcile
            log.warning("reconcile.select_and_mark: set in_progress failed (%s)", err)
    return state


def finalize(state: ReconcileState) -> ReconcileState:
    """Tasks 5+6: matched -> row finished + email flipped (queue item drained);
    no match -> outstanding (stays queued). Errors surface as outcome='error'."""
    if state.get("error"):
        state["outcome"] = "error"
        return state
    if state.get("outcome"):   # 'already' from the guard
        return state
    if state.get("matched") and state.get("picked_row_key"):
        rk = state["picked_row_key"]
        store = state.get("store")
        es = state.get("email_store")
        if store is not None:
            try:
                store.set_reconciled([rk], "finished")
            except Exception as err:
                state["error"] = f"reconcile.finalize: set finished failed ({err})"
                state["outcome"] = "error"
                return state
        if es is not None:
            try:
                es.mark_reconciled(state["message_id"], rk)
            except Exception as err:
                # ledger row is finished but the email flip failed — surface it,
                # don't claim a clean reconcile.
                state["error"] = f"reconcile.finalize: email flip failed ({err})"
                state["outcome"] = "error"
                return state
        state["outcome"] = "reconciled"
    else:
        state["outcome"] = "outstanding"
    return state


# ─── graph builder ───────────────────────────────────────────────────────────

def build_reconcile_graph():
    """Compile the forward-reconcile subgraph. langgraph imported lazily so node
    unit tests never require it."""
    from langgraph.graph import END, StateGraph

    b = StateGraph(ReconcileState)
    try:
        from .process_ledger import instrument_builder
        instrument_builder(b, "reconcile_subgraph")   # per-node process ledger
    except Exception:  # pragma: no cover - process ledger optional in tests
        pass
    order = [
        ("guard_idempotency", guard_idempotency),
        ("targeted_read",     targeted_read),
        ("select_and_mark",   select_and_mark),
        ("finalize",          finalize),
    ]
    for name, fn in order:
        b.add_node(name, fn)
    b.set_entry_point(order[0][0])
    for (a, _), (c, _) in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge(order[-1][0], END)
    return b.compile()
