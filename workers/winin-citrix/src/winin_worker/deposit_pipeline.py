"""LangGraph: unified deposit pipeline (sync + write).

The reconcile DETECTION is the write GATE. One per-deposit graph runs either
sync-only (no money) or write, decided by WININ_EXECUTE_ENABLED. It reuses the
reconcile detection nodes (guard_idempotency, select_and_mark) + a live read, and
routes a live-confirmed 'not there' deposit into the deposit_subgraph (the proven
post). Fail-closed everywhere: a write fires ONLY on a clean, live, found,
no-match, no-uncertain read; anything else HOLDS.

  guard_idempotency -> pipeline_read -> select_and_mark -> route ->
     matched                 -> mark_reconciled   (already posted: skip write, sync)
     scrape error            -> finalize(error)
     customer not found      -> hold_for_review    (no account -> never post)
     not-there + EXECUTE off -> mark_outstanding   (sync-only / P2)
     not-there + EXECUTE on  -> post_deposit -> persist_posted (posted)
                                 |-> needs_review / error (email NOT flipped)

All effects (reader, store, email_store, deposit_graph, page) are injected via
state, so the whole graph unit-tests offline with fakes — no IWCS, no money.
"""
from __future__ import annotations

import logging
import os
from datetime import datetime
from typing import Any, Optional, TypedDict

from .reconcile_subgraph import (
    guard_idempotency, select_and_mark, finalize as reconcile_finalize,
)

log = logging.getLogger(__name__)


def _in_write_window(now_pr=None) -> bool:
    """True inside the PR money-write window (default 8PM-6AM PR, wraps midnight).
    Bounds overridable via WININ_WRITE_WINDOW_START / _END (hours, 0-23)."""
    from zoneinfo import ZoneInfo
    start = int(os.environ.get("WININ_WRITE_WINDOW_START", "20"))
    end = int(os.environ.get("WININ_WRITE_WINDOW_END", "6"))
    h = (now_pr or datetime.now(ZoneInfo("America/Puerto_Rico"))).hour
    return (h >= start or h < end) if start > end else (start <= h < end)


def _armed(state: Optional[dict] = None) -> bool:
    """The master money kill-switch. Test seam: state['execute_enabled'] overrides."""
    if state is not None and state.get("execute_enabled") is not None:
        return bool(state["execute_enabled"])
    return os.environ.get("WININ_EXECUTE_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")


def _should_write(state: Optional[dict] = None) -> bool:
    """Write ONLY when ARMED (kill-switch) AND inside the PR write window. TIME is a
    hard money gate: outside 8PM-6AM PR the pipeline SYNCS, it never posts — so the
    process is safe to run continuously and self-selects sync vs write by the clock.
    Test seam: state['write_mode'] forces the decision deterministically."""
    if state is not None and state.get("write_mode") is not None:
        return bool(state["write_mode"])
    return _armed(state) and _in_write_window()


class PipelineState(TypedDict, total=False):
    _run_id: Optional[str]
    message_id:    str
    phone:         str
    amount_cents:  int
    ath_clock:     Optional[int]
    expected_name: Optional[str]
    note:          Optional[str]
    idempotency_key: Optional[str]
    execute_enabled: Optional[bool]   # master arm (test/override)
    write_mode:      Optional[bool]   # forced decision (test/override); else armed AND in-window
    # injected effects (fakes in tests)
    reader:        Any
    store:         Any
    email_store:   Any
    deposit_graph: Any
    page:          Any
    # derived
    candidates:    list
    customer_found: Optional[bool]
    matched:       bool
    picked_row_key: Optional[str]
    posted_ref:    Optional[str]
    outcome:       Optional[str]
    error:         Optional[str]


# ─── nodes ───────────────────────────────────────────────────────────────────

def pipeline_read(state: PipelineState) -> PipelineState:
    """Live scan of THIS customer: set candidates + customer_found. The reader's
    read_customer(phone) -> {found, candidates} also upserts iwcs_ledger (sync)."""
    if state.get("outcome") or state.get("error"):
        return state
    reader = state.get("reader")
    if reader is None:
        state["error"] = "pipeline: no IWCS reader injected"
        return state
    try:
        r = reader.read_customer(state["phone"], state.get("expected_name"))
        state["customer_found"] = bool(r.get("found"))
        state["candidates"] = list(r.get("candidates") or [])
    except Exception as err:
        state["error"] = f"pipeline.read: {err}"
    return state


def route_after_select(state: PipelineState) -> str:
    """The safety core. A write ('post_deposit') is reachable ONLY on a clean,
    found, no-match live read with execute enabled — everything else terminates
    without moving money."""
    if state.get("error") or state.get("outcome"):
        return "finalize"                      # scrape error, or 'already' from guard
    if state.get("matched"):
        return "mark_reconciled"               # already posted -> sync only
    if not state.get("customer_found"):
        return "hold_for_review"               # no IWCS account -> never post
    if not _should_write(state):
        return "mark_outstanding"              # not armed OR outside PR window -> SYNC only
    return "post_deposit"                       # armed + in-window + not-there -> WRITE


def post_deposit(state: PipelineState) -> PipelineState:
    """Invoke the deposit_subgraph (its own pre_post_sync + check_no_duplicate +
    single click + OCR journal verify + persist run inside). Interpret the result;
    NEVER claim posted without a journal ref."""
    if state.get("error") or state.get("outcome"):
        return state
    dg = state.get("deposit_graph")
    if dg is None:
        state["error"] = "pipeline: no deposit_graph injected"
        return state
    mid = str(state.get("message_id") or "")
    idem = state.get("idempotency_key") or f"WININ-{datetime.now().strftime('%Y%m%d')}-{mid[:8] or 'dep'}"
    dep_state = {
        "phone": state["phone"],
        "amount": (state.get("amount_cents") or 0) / 100.0,
        "note": state.get("note") or "",
        "idempotency_key": idem,
        "external_ref": mid or idem,
        "expected_name": state.get("expected_name"),
        "page": state.get("page"),
    }
    try:
        r = dg.invoke(dep_state) or {}
    except Exception as err:
        state["error"] = f"pipeline.post: deposit graph threw ({err})"
        return state
    ref = r.get("ledger_ref")
    if ref:
        state["posted_ref"] = str(ref)
        return state
    # No journal ref -> nothing moved (or a safety hold). Distinguish review from error.
    if r.get("needs_review"):
        state["outcome"] = "needs_review"
    else:
        state["error"] = f"pipeline.post: no journal ref — refusing to claim posted ({r.get('error') or 'unknown'})"
    return state


def route_after_post(state: PipelineState) -> str:
    return "persist_posted" if state.get("posted_ref") else "finalize"


def persist_posted(state: PipelineState) -> PipelineState:
    """Drain the queue for a CONFIRMED post: flip the email with the journal ref.
    The credit row itself was already mirrored into iwcs_ledger by the deposit
    graph. Only reached with a real journal ref."""
    es = state.get("email_store")
    ref = state.get("posted_ref")
    if es is not None and ref:
        try:
            es.mark_reconciled(state["message_id"], ref)
        except Exception as err:
            state["error"] = f"pipeline.persist: email flip failed ({err})"
            state["outcome"] = "error"
            return state
    state["outcome"] = "posted"
    return state


def mark_outstanding(state: PipelineState) -> PipelineState:
    state["outcome"] = "outstanding"
    return state


def hold_for_review(state: PipelineState) -> PipelineState:
    state.setdefault("outcome", "needs_review")
    return state


def finalize(state: PipelineState) -> PipelineState:
    if state.get("error") and not state.get("outcome"):
        state["outcome"] = "error"
    state.setdefault("outcome", "outstanding")
    return state


# ─── langgraph-free runner (testable without langgraph) ──────────────────────

def run_pipeline_once(state: PipelineState) -> PipelineState:
    """Same order as the compiled graph; used as the default per-item invoker so the
    pipeline runs without langgraph."""
    state = guard_idempotency(state)
    state = pipeline_read(state)
    state = select_and_mark(state)
    nxt = route_after_select(state)
    if nxt == "mark_reconciled":
        state = reconcile_finalize(state)          # matched: finished + email flip -> 'reconciled'
    elif nxt == "mark_outstanding":
        state = mark_outstanding(state)
    elif nxt == "hold_for_review":
        state = hold_for_review(state)
    elif nxt == "post_deposit":
        state = post_deposit(state)
        state = persist_posted(state) if route_after_post(state) == "persist_posted" else finalize(state)
    else:
        state = finalize(state)
    return state


# ─── graph builder ───────────────────────────────────────────────────────────

def build_deposit_pipeline():
    from langgraph.graph import END, StateGraph

    b = StateGraph(PipelineState)
    b.add_node("guard_idempotency", guard_idempotency)
    b.add_node("pipeline_read",     pipeline_read)
    b.add_node("select_and_mark",   select_and_mark)
    b.add_node("mark_reconciled",   reconcile_finalize)
    b.add_node("mark_outstanding",  mark_outstanding)
    b.add_node("hold_for_review",   hold_for_review)
    b.add_node("post_deposit",      post_deposit)
    b.add_node("persist_posted",    persist_posted)
    b.add_node("finalize",          finalize)

    b.set_entry_point("guard_idempotency")
    b.add_edge("guard_idempotency", "pipeline_read")
    b.add_edge("pipeline_read",     "select_and_mark")
    b.add_conditional_edges("select_and_mark", route_after_select, {
        "mark_reconciled": "mark_reconciled",
        "mark_outstanding": "mark_outstanding",
        "hold_for_review": "hold_for_review",
        "post_deposit": "post_deposit",
        "finalize": "finalize",
    })
    b.add_conditional_edges("post_deposit", route_after_post, {
        "persist_posted": "persist_posted",
        "finalize": "finalize",
    })
    for n in ("mark_reconciled", "mark_outstanding", "hold_for_review", "persist_posted", "finalize"):
        b.add_edge(n, END)
    return b.compile()
