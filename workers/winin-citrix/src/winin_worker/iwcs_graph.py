"""End-to-end IWCS RPA graph: ACCESS → DEPOSIT → (conditional) VOUCHER.

This is the single LangGraph that drives the *entire* winin RPA — the platform
rule that all RPA is LangGraph-driven applies to getting to the console just as
much as to what we do once there. It composes three compiled subgraphs:

    access_subgraph   VPN → StoreFront → wfica → EULA → IWCS login   (session up)
        │  gate: session_ready?  ── no ─────────────────────────────► teardown
        ▼
    search_subgraph   phone → quick lookup → open customer → name-match
        │  gate: customer_found AND name matched?  ── no ───────────► teardown
        ▼
    deposit_subgraph  Adjust Balance → select class/type → post deposit
        │  gate: deposit posted AND is_first_deposit?  ── no ───────► teardown
        ▼
    voucher_subgraph  First-Time Deposit Match voucher (min(dep,250))
        ▼
    teardown          always: tear down VPN / wfica / Xvfb           (the sink)

Composition invariants
======================
* The live wfica session must stay UP between access and the app legs — so the
  access subgraph does NOT tear down; teardown is this graph's terminal sink and
  runs on EVERY path (access fail, deposit fail, voucher fail, success).
* Conditional edges are the gates: no session → skip the app legs; deposit not
  posted or not a first deposit → skip the voucher (D-007 first-time-only).
* D-007 decoupling: a voucher failure never rolls back a posted deposit — it is
  recorded in ``voucher_result`` and is not fatal.
* Subgraphs are injected (``build_iwcs_graph(access=, deposit=, voucher=)``) so
  the whole composition unit-tests offline with fakes — no VPN, no display.

Teardown is ALSO belt-and-suspendered by the Python entrypoint's try/finally
(see ops/run_iwcs.py) so a crash mid-graph still cleans up the tunnel.
"""

from __future__ import annotations

import logging
from typing import Any, Optional, TypedDict

log = logging.getLogger(__name__)


class IWCSState(TypedDict, total=False):
    # ── Access inputs ──
    ops:              Any            # AccessOps (also used for teardown)
    iwcs_username:    str
    iwcs_password:    str
    ica_path:         str
    work_dir:         str
    tunnel_timeout:   float
    render_timeout:   float
    eula_timeout:     float
    sleep:            Any

    # ── App inputs ──
    phone:            str
    customer_name:    Optional[str]
    amount:           float
    note:             Optional[str]
    external_ref:     Optional[str]
    is_first_deposit: bool
    idempotency_key:  Optional[str]
    value_date:       Optional[str]  # deposit value date (today) — reconcile match anchor
    coords:           dict           # flat coords (nav) — reconcile opens Balance history
    page:             Any            # XvfbPage for the app legs (live console)

    # ── Sub-results (full sub-state dicts, for the caller to inspect) ──
    access_result:    dict
    search_result:    dict
    deposit_result:   dict
    reconcile_result: dict
    voucher_result:   dict

    # ── Rolled-up markers ──
    session_ready:    bool
    customer_found:   bool
    deposit_submitted: bool
    voucher_submitted: bool
    voucher_skipped:  bool
    torn_down:        bool
    error:            Optional[str]


def _sub(state: IWCSState, keys) -> dict:
    """Project the parent state down to a subgraph's input keys (present only)."""
    return {k: state[k] for k in keys if k in state}


def build_iwcs_graph(access=None, deposit=None, voucher=None, search=None, reconcile=None):
    """Compile the end-to-end IWCS graph. Subgraphs are injectable (compiled
    LangGraph objects, or any object exposing ``.invoke(state) -> state``); when
    omitted the real ones are built lazily. langgraph is imported lazily so a
    plain node/unit import never requires it."""
    from langgraph.graph import END, StateGraph

    if access is None:
        from .access_subgraph import build_access_graph
        access = build_access_graph()
    if search is None:
        from .search_subgraph import build_search_graph
        search = build_search_graph()
    if deposit is None:
        from .deposit_subgraph import build_deposit_graph
        deposit = build_deposit_graph()
    if voucher is None:
        from .voucher_subgraph import build_voucher_graph
        voucher = build_voucher_graph()
    if reconcile is None:
        from .reconcile_subgraph import build_reconcile_graph
        reconcile = build_reconcile_graph()
    from .reconcile_subgraph import needs_reconcile

    # ── Nodes (closures over the injected subgraphs) ──

    def run_access(state: IWCSState) -> IWCSState:
        state.setdefault("torn_down", False)
        sub = _sub(state, (
            "ops", "iwcs_username", "iwcs_password", "ica_path", "work_dir",
            "tunnel_timeout", "render_timeout", "eula_timeout", "sleep",
            "idempotency_key",
        ))
        res = dict(access.invoke(sub))
        state["access_result"] = res
        state["session_ready"] = bool(res.get("session_ready"))
        if not res.get("session_ready"):
            state["error"] = res.get("error") or "access: session not ready"
        return state

    def run_search(state: IWCSState) -> IWCSState:
        """Deterministic customer lookup + name-match. Runs on the live session
        after access; gates the deposit — a not-found / mismatched customer must
        never reach a money-moving leg."""
        sub = _sub(state, ("phone", "page", "idempotency_key"))
        sub["expected_name"] = state.get("customer_name")   # from the email
        res = dict(search.invoke(sub))
        state["search_result"] = res
        state["customer_found"] = bool(res.get("found"))
        if res.get("customer"):
            # The name verified ON SCREEN is authoritative for downstream audit
            # text (the deposit Reason), overriding the email's spelling.
            state["customer_name"] = res["customer"]
        if not state["customer_found"]:
            state["error"] = "search: " + str(res.get("error") or "customer not found")
        return state

    def run_deposit(state: IWCSState) -> IWCSState:
        sub = _sub(state, (
            "phone", "amount", "note", "external_ref", "idempotency_key", "page",
        ))
        res = dict(deposit.invoke(sub))
        state["deposit_result"] = res
        state["deposit_submitted"] = bool(res.get("submitted"))
        if res.get("error"):
            # Record but keep flowing to teardown; do NOT run the voucher leg.
            state["error"] = f"deposit: {res['error']}"
        return state

    def run_reconcile(state: IWCSState) -> IWCSState:
        """G10 Tier 3 handoff. If the deposit LANDED but its transient banner left
        us without a confirmed ledger ref (effect UNVERIFIED / ledger_ref missing),
        recover it from the persistent Balance-history source. On success the
        deposit is now verified — clear the recoverable error so the voucher leg can
        proceed. On failure the error stands and the voucher is skipped (never issue
        a voucher against an unverified deposit)."""
        dep = state.get("deposit_result", {})
        if not needs_reconcile(dep):
            return state
        sub = {
            "customer_name": state.get("customer_name"),
            "phone": state.get("phone"),
            "amount": state.get("amount"),
            "value_date": dep.get("value_date") or state.get("value_date"),
            "balance_after": dep.get("balance_after"),
            "idempotency_key": state.get("idempotency_key"),
            "trigger": dep.get("error") or "ledger_ref_missing",
            "page": state.get("page"),
            "coords": state.get("coords"),
        }
        res = dict(reconcile.invoke(sub))
        state["reconcile_result"] = res
        if res.get("reconciled"):
            dep["ledger_ref"] = res.get("ledger_ref")
            dep["effect_verified"] = True
            if "effect UNVERIFIED" in (state.get("error") or ""):
                state["error"] = None            # deposit confirmed after the fact
            log.info("reconcile recovered ledger_ref=%s — deposit effect confirmed",
                     res.get("ledger_ref"))
        else:
            log.warning("reconcile failed closed (deposit stays unverified): %s",
                        res.get("error"))
            if not state.get("error"):
                state["error"] = f"deposit unverified; reconcile failed: {res.get('error')}"
        return state

    def run_voucher(state: IWCSState) -> IWCSState:
        dep = state.get("deposit_result", {})
        sub = _sub(state, (
            "phone", "customer_name", "is_first_deposit", "note",
            "idempotency_key", "page",
        ))
        sub["deposit_amount"] = state.get("amount")
        res = dict(voucher.invoke(sub))
        state["voucher_result"] = res
        state["voucher_submitted"] = bool(res.get("submitted"))
        state["voucher_skipped"] = bool(res.get("skipped"))
        # D-007: a voucher failure is NON-FATAL — the deposit already posted.
        if res.get("error"):
            log.warning("voucher leg failed (deposit %s already posted): %s",
                        dep.get("ledger_ref"), res["error"])
        return state

    def teardown(state: IWCSState) -> IWCSState:
        """The common sink — always tears the session down, ignoring error."""
        ops = state.get("ops")
        if ops is not None:
            try:
                ops.teardown()
            except Exception as err:  # cleanup must not mask the real outcome
                log.error("teardown failed: %s", err)
        state["torn_down"] = True
        return state

    # ── Gates (conditional edges) ──

    def after_access(state: IWCSState) -> str:
        return "run_search" if state.get("session_ready") and not state.get("error") else "teardown"

    def after_search(state: IWCSState) -> str:
        # Only run the deposit once the customer is found AND name-matched.
        return "run_deposit" if state.get("customer_found") and not state.get("error") else "teardown"

    def after_deposit(state: IWCSState) -> str:
        # Run the voucher ONLY on a posted deposit that is a first deposit.
        if state.get("deposit_submitted") and not state.get("error") and state.get("is_first_deposit"):
            return "run_voucher"
        return "teardown"

    b = StateGraph(IWCSState)
    b.add_node("run_access", run_access)
    b.add_node("run_search", run_search)
    b.add_node("run_deposit", run_deposit)
    b.add_node("run_reconcile", run_reconcile)
    b.add_node("run_voucher", run_voucher)
    b.add_node("teardown", teardown)

    b.set_entry_point("run_access")
    b.add_conditional_edges("run_access", after_access,
                            {"run_search": "run_search", "teardown": "teardown"})
    b.add_conditional_edges("run_search", after_search,
                            {"run_deposit": "run_deposit", "teardown": "teardown"})
    # Deposit → reconcile (no-op unless the effect was unverified) → voucher gate.
    b.add_edge("run_deposit", "run_reconcile")
    b.add_conditional_edges("run_reconcile", after_deposit,
                            {"run_voucher": "run_voucher", "teardown": "teardown"})
    b.add_edge("run_voucher", "teardown")
    b.add_edge("teardown", END)
    return b.compile()
