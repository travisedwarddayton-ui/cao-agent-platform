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

    ledger:           Any            # injected PostingLedger (tests); prod uses singleton
    remediation_queue: Any           # injected RemediationQueue (tests); prod singleton

    # ── Sub-results (full sub-state dicts, for the caller to inspect) ──
    access_result:    dict
    search_result:    dict
    compliance_result: dict
    deposit_result:   dict
    reconcile_result: dict
    voucher_result:   dict

    # ── Rolled-up markers ──
    session_ready:    bool
    customer_found:   bool
    compliance_approved: bool
    deposit_duplicate: bool
    deposit_recovery: bool
    posting_recorded: bool
    remediation_enqueued: list
    deposit_submitted: bool
    voucher_submitted: bool
    voucher_skipped:  bool
    torn_down:        bool
    error:            Optional[str]


def _sub(state: IWCSState, keys) -> dict:
    """Project the parent state down to a subgraph's input keys (present only)."""
    return {k: state[k] for k in keys if k in state}


def build_iwcs_graph(access=None, deposit=None, voucher=None, search=None,
                     reconcile=None, compliance=None):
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
    if compliance is None:
        from .compliance_subgraph import build_compliance_graph
        compliance = build_compliance_graph()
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

    def check_idempotency(state: IWCSState) -> IWCSState:
        """IDEMPOTENCY GATE (B2). Before ANY money moves — and before the velocity
        preflight, so a replay is never miscounted against its own prior entry — ask the
        durable ledger whether this idempotency_key already committed. A hit is a SAFE
        REPLAY: surface the prior ledger_ref and short-circuit to teardown WITHOUT
        re-posting (no double money move; the voucher is skipped too, since a prior run
        owns it). A store-read error FAILS CLOSED — we cannot prove non-duplicate, so we
        do not post."""
        state.setdefault("deposit_duplicate", False)
        key = (state.get("idempotency_key") or "").strip()
        if not key:
            return state    # compliance's entry gate also enforces this; nothing to check
        try:
            ledger = state.get("ledger")
            if ledger is None:
                from .posting_ledger import get_ledger
                ledger = get_ledger()
            prior = ledger.find_by_key(key)
        except Exception as err:
            state["error"] = f"idempotency: check unavailable ({err}) — failing closed, not posting"
            return state
        if prior is None:
            return state

        # KEY-COLLISION GUARD. An idempotency_key identifies ONE request; a hit is only a
        # replay if it is the SAME request. If the prior entry's customer or amount differ
        # from THIS request, the key was reused for a different deposit — treating it as a
        # replay would silently skip a legitimate deposit (and return a wrong ledger_ref).
        # Never assume the key is globally unique: verify, else FAIL CLOSED.
        from .posting_ledger import STATUS_COMMITTED, _to_cents
        cur_cid = str(state.get("phone") or state.get("customer_name") or "")
        try:
            cur_cents = _to_cents(state.get("amount"))
        except (TypeError, ValueError):
            cur_cents = None
        if prior.customer_id != cur_cid or cur_cents is None or prior.amount_cents != cur_cents:
            state["error"] = (
                f"idempotency: key={key} collides with a DIFFERENT prior request "
                f"(prior customer={prior.customer_id!r}/{prior.amount_cents}c vs this "
                f"{cur_cid!r}/{cur_cents}c) — failing closed, not posting"
            )
            log.error("idempotency: KEY COLLISION on key=%s — prior %s/%sc != this %s/%sc",
                      key, prior.customer_id, prior.amount_cents, cur_cid, cur_cents)
            return state

        if prior.status == STATUS_COMMITTED:
            # A committed prior post → SAFE REPLAY. Skip deposit AND voucher.
            state["deposit_duplicate"] = True
            state["deposit_submitted"] = True
            state["deposit_result"] = {
                "submitted": True, "effect_verified": True, "duplicate": True,
                "ledger_ref": prior.ledger_ref, "amount": prior.amount_cents / 100.0,
                "value_date": prior.value_date,
            }
            log.warning("idempotency: replay of key=%s already committed as ledger_ref=%s "
                        "— skipping deposit AND voucher (already processed)",
                        key, prior.ledger_ref)
        else:
            # A PENDING intent from a prior run that DIED before confirming (B4 recovery).
            # Money MAY have moved. Do NOT re-post; hand to reconcile to learn the truth
            # from Balance history. Synthesize a deposit_result so needs_reconcile fires.
            state["deposit_recovery"] = True
            state["deposit_submitted"] = True
            state["value_date"] = prior.value_date or state.get("value_date")
            state["deposit_result"] = {
                "submitted": True, "submit_dispatched": True,
                "error": "pending intent recovery: prior run dispatched but never confirmed",
                "value_date": prior.value_date, "amount": prior.amount_cents / 100.0,
            }
            log.warning("idempotency: PENDING intent for key=%s from a prior run — routing "
                        "to reconcile (money may have moved), NOT re-posting", key)
        return state

    def run_compliance(state: IWCSState) -> IWCSState:
        """AML / velocity PREFLIGHT (B1). Runs after the customer is matched, before the
        money-moving deposit. A withheld approval — over a cap, a structuring pattern, or
        an unreadable velocity history — blocks the deposit and routes to teardown. A
        blocked deposit is a safe non-event; an un-limited money move is not."""
        sub = _sub(state, (
            "phone", "customer_name", "amount", "value_date", "idempotency_key",
            "ledger",
        ))
        sub["customer_id"] = state.get("phone")   # phone is the stable per-customer key
        res = dict(compliance.invoke(sub))
        state["compliance_result"] = res
        state["compliance_approved"] = bool(res.get("approved"))
        if not res.get("approved"):
            state["error"] = "compliance: " + str(
                res.get("block_reason") or res.get("error") or "deposit not authorised")
        return state

    def run_deposit(state: IWCSState) -> IWCSState:
        # VALUE-DATE STAMP (B5). IWCS assigns the value date server-side; reconcile matches
        # on it, so it must equal TODAY in the server timezone. Stamp it deterministically
        # if absent; if the caller supplied one, validate it and FAIL CLOSED on garbage —
        # a bad anchor would make a real credit un-matchable.
        from .value_date import is_valid_value_date, stamp_today
        vd = (state.get("value_date") or "").strip()
        if not vd:
            state["value_date"] = stamp_today()
        elif not is_valid_value_date(vd):
            state["error"] = f"deposit: invalid value_date {vd!r} (want MM/DD/YYYY) — not posting"
            return state

        # DURABLE PENDING INTENT + ATOMIC CLAIM (B4 crash safety + concurrency guard).
        # Record a PENDING posting BEFORE the money-moving leg. This write is also the
        # SERIALIZATION POINT that closes check_idempotency's check-then-act window: the
        # ledger's idempotency_key is a PRIMARY KEY, so `record` is atomic INSERT-OR-IGNORE
        # and returns False when the key already exists. check_idempotency saw no prior, so
        # an existing row here means a CONCURRENT run claimed this key in the tiny window
        # between the check and now — this run LOST the race and must NOT also post (that
        # would be a double deposit). Whoever wins the insert owns the deposit; the loser
        # fails closed. Velocity ignores pending rows, so this never inflates limits. A
        # write error (store down) also fails closed — an unrecoverable post is worse.
        key = (state.get("idempotency_key") or "").strip()
        cid = state.get("phone") or state.get("customer_name")
        if key and cid:
            try:
                from .posting_ledger import STATUS_PENDING, LedgerEntry, now_epoch
                ledger = state.get("ledger")
                if ledger is None:
                    from .posting_ledger import get_ledger
                    ledger = get_ledger()
                claimed = ledger.record(LedgerEntry.make(
                    idempotency_key=key, customer_id=str(cid),
                    customer_name=state.get("customer_name"), amount=state.get("amount"),
                    ts=now_epoch(), value_date=state.get("value_date"),
                    status=STATUS_PENDING))
            except Exception as err:
                state["error"] = f"deposit: pending-intent write failed ({err}) — not posting"
                return state
            if not claimed:
                state["error"] = (
                    f"deposit: idempotency_key={key} already claimed (concurrent run won "
                    "the race) — not posting a second time"
                )
                log.error("deposit: LOST idempotency claim on key=%s — refusing to double-post", key)
                return state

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

    def record_posting(state: IWCSState) -> IWCSState:
        """POST-COMMIT LEDGER WRITE (B1 substrate; B4 promote). Once — and only once — a
        deposit's effect is CONFIRMED (verified inline or recovered by reconcile), commit
        it in the durable ledger so future velocity checks count it and a re-run is
        de-duplicable. run_deposit wrote a PENDING intent first, so the normal path
        PROMOTES that row to committed; only if no pending row exists do we insert.
        Idempotent and NON-FATAL: money already moved, so a record failure is logged
        loudly but must not mask the committed deposit."""
        state.setdefault("posting_recorded", False)
        dep = state.get("deposit_result", {})
        confirmed = bool(dep.get("effect_verified")) and bool(dep.get("submitted"))
        key = (state.get("idempotency_key") or "").strip()
        cid = state.get("phone") or state.get("customer_name")
        if not (confirmed and key and cid):
            return state
        try:
            from .posting_ledger import LedgerEntry, now_epoch
            ledger = state.get("ledger")
            if ledger is None:
                from .posting_ledger import get_ledger
                ledger = get_ledger()
            ref = dep.get("ledger_ref")
            promoted = ledger.promote(key, ledger_ref=ref)   # pending intent → committed
            if not promoted:
                # No pending row (e.g. intent write was skipped) — insert committed.
                ledger.record(LedgerEntry.make(
                    idempotency_key=key, customer_id=str(cid),
                    customer_name=state.get("customer_name"),
                    amount=state.get("amount"), ts=now_epoch(),
                    value_date=dep.get("value_date") or state.get("value_date"),
                    ledger_ref=ref))
            state["posting_recorded"] = True
            log.info("posting committed (promoted=%s) key=%s amount=%s ref=%s",
                     promoted, key, state.get("amount"), ref)
        except Exception as err:   # post-commit: cannot un-move money — log, don't mask
            log.error("posting_ledger commit FAILED (deposit stands): %s", err)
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

    def triage_remediation(state: IWCSState) -> IWCSState:
        """REMEDIATION TRIAGE (B3). The single funnel into teardown. Classify the terminal
        state for UNRECOVERABLE money-risk the automation could not resolve, and durably
        enqueue each for human follow-up — so a stuck money-state is captured, not lost in
        an ephemeral error string. Benign outcomes (clean success, safe replay, pre-money
        abort) enqueue nothing. NON-FATAL: an enqueue failure is logged, never masks the
        real outcome (and money already moved cannot be un-moved here)."""
        state.setdefault("remediation_enqueued", [])
        try:
            from .remediation_queue import classify_remediation, now_epoch
            items = classify_remediation(state, now_epoch())
        except Exception as err:
            log.error("remediation: classification failed (state stands): %s", err)
            return state
        if not items:
            return state
        try:
            queue = state.get("remediation_queue")
            if queue is None:
                from .remediation_queue import get_queue
                queue = get_queue()
            enqueued = []
            for it in items:
                if queue.enqueue(it):
                    enqueued.append(it.kind)
            state["remediation_enqueued"] = [it.kind for it in items]
            log.warning("remediation: triaged %d item(s) (new=%s): %s",
                        len(items), enqueued, state["remediation_enqueued"])
        except Exception as err:   # durable capture is best-effort; never mask the outcome
            log.error("remediation: enqueue failed (state stands): %s", err)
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
        # Once the customer is found AND name-matched, check for an idempotent replay
        # BEFORE any money-safety work.
        return "check_idempotency" if state.get("customer_found") and not state.get("error") else "teardown"

    def after_idempotency(state: IWCSState) -> str:
        # A store error fails closed. A committed replay is a safe non-event → teardown,
        # no re-post. A PENDING intent from a dead prior run → straight to reconcile to
        # learn if money moved (never re-post). Otherwise proceed to the AML preflight.
        if state.get("error"):
            return "teardown"
        if state.get("deposit_recovery"):
            return "run_reconcile"
        if state.get("deposit_duplicate"):
            return "teardown"
        return "run_compliance"

    def after_compliance(state: IWCSState) -> str:
        # Only run the money-moving deposit once compliance APPROVED it.
        return "run_deposit" if state.get("compliance_approved") and not state.get("error") else "teardown"

    def after_deposit(state: IWCSState) -> str:
        # Run the voucher ONLY on a posted first deposit — and NEVER on a crash-recovery
        # pass (a prior run may already own the voucher; auto-issuing risks a double).
        if (state.get("deposit_submitted") and not state.get("error")
                and state.get("is_first_deposit") and not state.get("deposit_recovery")):
            return "run_voucher"
        return "teardown"

    b = StateGraph(IWCSState)
    b.add_node("run_access", run_access)
    b.add_node("run_search", run_search)
    b.add_node("check_idempotency", check_idempotency)
    b.add_node("run_compliance", run_compliance)
    b.add_node("run_deposit", run_deposit)
    b.add_node("run_reconcile", run_reconcile)
    b.add_node("record_posting", record_posting)
    b.add_node("run_voucher", run_voucher)
    b.add_node("triage_remediation", triage_remediation)
    b.add_node("teardown", teardown)

    b.set_entry_point("run_access")
    # Every path funnels through triage_remediation (the money-risk capture) into
    # teardown (the cleanup sink). triage is a no-op on benign outcomes.
    b.add_conditional_edges("run_access", after_access,
                            {"run_search": "run_search", "teardown": "triage_remediation"})
    # Search → idempotency replay check → AML/velocity preflight → (approved?) deposit.
    b.add_conditional_edges("run_search", after_search,
                            {"check_idempotency": "check_idempotency", "teardown": "triage_remediation"})
    b.add_conditional_edges("check_idempotency", after_idempotency,
                            {"run_compliance": "run_compliance",
                             "run_reconcile": "run_reconcile",   # B4 pending-intent recovery
                             "teardown": "triage_remediation"})
    b.add_conditional_edges("run_compliance", after_compliance,
                            {"run_deposit": "run_deposit", "teardown": "triage_remediation"})
    # Deposit → reconcile (no-op unless unverified) → record posting → voucher gate.
    b.add_edge("run_deposit", "run_reconcile")
    b.add_edge("run_reconcile", "record_posting")
    b.add_conditional_edges("record_posting", after_deposit,
                            {"run_voucher": "run_voucher", "teardown": "triage_remediation"})
    b.add_edge("run_voucher", "triage_remediation")
    b.add_edge("triage_remediation", "teardown")
    b.add_edge("teardown", END)
    return b.compile()
