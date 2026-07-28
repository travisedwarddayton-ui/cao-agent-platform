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
from datetime import datetime, timedelta, timezone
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
    # OPERATOR BRAKE, checked per deposit. WININ_EXECUTE_ENABLED is read once at
    # runner start, so editing .env cannot stop a batch already draining; the only
    # stop was killing the process, which can land between the irreversible click
    # and the journal read-back and turn a verifiable post into an unverified one.
    from .pause_switch import writes_blocked, reason
    if writes_blocked():
        log.warning("pipeline: write refused — %s", reason())
        return False
    return _armed(state) and _in_write_window()


def _pr_date(received_at):
    """The Puerto-Rico calendar date of a UTC-ISO timestamp, or None if unparseable.
    A STABLE property of the email (its own received_at) — never the wall clock."""
    if not received_at:
        return None
    from zoneinfo import ZoneInfo
    try:
        return datetime.fromisoformat(str(received_at).replace("Z", "+00:00")).astimezone(
            ZoneInfo("America/Puerto_Rico")).date()
    except Exception:
        return None


def _stale_deposit(received_at, now_pr=None) -> bool:
    """True if this deposit email predates TODAY's PR date — an AGED deposit.

    Aged deposits are NEVER auto-posted (no-stale-recovery): when the drain horizon
    is widened past today, the runner forces write_mode=False for a stale item so it
    SYNCS / reconciles (safe, no money) and an aged 'not-there' HOLDS for human
    review instead of posting. Unknown / unparseable timestamp -> not stale (the
    default today-scoped queue only ever holds current items)."""
    d = _pr_date(received_at)
    if d is None:
        return False
    from zoneinfo import ZoneInfo
    today = (now_pr or datetime.now(ZoneInfo("America/Puerto_Rico"))).date()
    return d < today


def _deposit_key(state) -> str:
    """Deterministic, STABLE idempotency key for one deposit email — identical across
    retries (message_id + the email's own PR date). claim/settle and the IWCS ext-ref
    dedup all key on this one token. NEVER wall-clock-derived: a retry that crosses
    midnight must not mint a new key (that would defeat idempotency and permit a
    double-post). The YYYYMMDD stays parseable for the _duplicate_hit / confirm_net
    date windows and now reflects the deposit's TRUE PR date, not the server's."""
    mid = str(state.get("message_id") or "").strip()
    day = _pr_date(state.get("received_at"))
    if day is None:
        from zoneinfo import ZoneInfo
        day = datetime.now(ZoneInfo("America/Puerto_Rico")).date()
    return f"WININ-{day.strftime('%Y%m%d')}-{mid or 'dep'}"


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
    posting_ledger: Any               # durable executor idempotency store (claim/settle)
    hold_store:    Any                # refusal ledger (injectable for tests)
    refund_store:  Any                # ATH refund ledger (injectable for tests)
    hold_reason:   Optional[str]      # why we refused, when no error string exists
    not_found_reason: Optional[str]   # WHY the search failed, carried from the reader
    page:          Any
    received_at:   Optional[str]      # email timestamp — dates the stable idempotency key
    # derived
    candidates:    list
    customer_found: Optional[bool]
    session_unavailable: Optional[bool]  # the IWCS session is GONE. An outage, not a
                                         # verdict: routes to 'error', writes no hold,
                                         # and stops the drain on the first occurrence.
    matched:       bool
    picked_row_key: Optional[str]
    posted_ref:    Optional[str]
    deduped:       Optional[bool]     # True when a committed key drained the email w/o re-posting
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
        # Tell the reader how far back this deposit could possibly need. A today
        # deposit is settled from page 1-2; walking seven pages for it is ~3x the
        # work for no additional chance of a match.
        day = _pr_date(state.get("received_at"))
        if day is not None and hasattr(reader, "for_deposit_date"):
            reader.for_deposit_date(day)
        r = reader.read_customer(state["phone"], state.get("expected_name"))
        state["customer_found"] = bool(r.get("found"))
        state["candidates"] = list(r.get("candidates") or [])
        if not state["customer_found"]:
            state["not_found_reason"] = str(r.get("reason") or "")[:400]
            if r.get("session_unavailable"):
                state["session_unavailable"] = True
    except Exception as err:
        state["error"] = f"pipeline.read: {err}"
    return state


def _refund_hit(state: PipelineState) -> bool:
    """True when an ATH refund voids this deposit. Never raises into the router:
    a refund lookup that fails must not block reconciliation, it just cannot
    protect this one deposit."""
    try:
        from .refund_guard import find_refund
        r = find_refund(state.get("phone"), int(state.get("amount_cents") or 0),
                        state.get("ath_clock"), store=state.get("refund_store"))
    except Exception as err:
        log.warning("pipeline: refund lookup failed (%s) — not blocking", err)
        return False
    if r:
        state["hold_reason"] = (
            f"REFUNDED: ATH returned ${int(r.get('amount_cents') or 0)/100:.2f} to this "
            f"customer (refund msg {r.get('message_id')}, original txn "
            f"#{r.get('original_txn')}) — refusing to credit money that was sent back")
        log.warning("pipeline: %s", state["hold_reason"])
        return True
    return False


def route_after_select(state: PipelineState) -> str:
    """The safety core. A write ('post_deposit') is reachable ONLY on a clean,
    found, no-match live read with execute enabled — everything else terminates
    without moving money."""
    if state.get("error") or state.get("outcome"):
        return "finalize"                      # scrape error, or 'already' from guard
    # OUTAGE BEFORE VERDICT. A missing IWCS session tells us nothing about this
    # deposit, so it must not produce a finding about it. Before 2026-07-28 this
    # fell through to `not customer_found` and wrote "CUSTOMER NOT RESOLVED"
    # against deposits nobody had looked at — 4 at 22:36, 5 at 22:39, 10 at 19:39
    # — while `needs_review` reset the very counter meant to stop a dead session.
    # 'error' is the honest classification AND the one the drain's breaker counts.
    if state.get("session_unavailable"):
        state["error"] = (
            "pipeline: IWCS session unavailable — "
            f"{(state.get('not_found_reason') or 'no IWCS window on the display')}")
        return "finalize"
    if state.get("matched"):
        return "mark_reconciled"               # already posted -> sync only
    # REFUNDED? Every other gate asks "has this been paid?"; this one asks
    # "should it still be paid?". A customer sends $50 by ATH, ATH refunds it, and
    # the deposit email is still in our queue looking payable -- with no matching
    # credit in IWCS, precisely because the money went back. Every other gate
    # passes. Measured 2026-07-27: 24 refunds in 90 days, ingested by nothing.
    # Checked BEFORE customer_found so a refund is reported as a refund rather
    # than as a lookup failure.
    if _refund_hit(state):
        return "hold_for_review"               # money was returned -> never post
    if not state.get("customer_found"):
        why = (state.get("not_found_reason") or "").strip()
        state["hold_reason"] = (
            f"CUSTOMER NOT RESOLVED for {state.get('phone')}: "
            f"{why or 'the targeted search did not land on a customer'}")
        return "hold_for_review"               # no IWCS account -> never post
    if not _should_write(state):
        return "mark_outstanding"              # not armed OR outside PR window -> SYNC only
    return "post_deposit"                       # armed + in-window + not-there -> WRITE


def _expected_same_day_cents(state: PipelineState) -> Optional[int]:
    """Total ATH deposits this customer REQUESTED on this deposit's PR day.

    The post-commit net check compares that against what IWCS actually credited
    them that day across ALL actors. net > expected means someone else credited
    the same deposit too. Returns None when it cannot be computed, which restores
    the previous behaviour (gate skipped) rather than blocking a post on a
    bookkeeping read.
    """
    es = state.get("email_store")
    day = _pr_date(state.get("received_at"))
    phone = "".join(c for c in str(state.get("phone") or "") if c.isdigit())
    if es is None or day is None or not phone:
        return None
    try:
        from zoneinfo import ZoneInfo
        start = datetime(day.year, day.month, day.day, tzinfo=ZoneInfo("America/Puerto_Rico"))
        end = start + timedelta(days=1)
        fmt = "%Y-%m-%dT%H:%M:%SZ"
        rows = es.list_for_phone(
            phone,
            since_iso=start.astimezone(timezone.utc).strftime(fmt),
            until_iso=end.astimezone(timezone.utc).strftime(fmt)) or []
        total = sum(int(r.get("amount_cents") or 0) for r in rows)
        log.info("pipeline: expected same-day net for %s on %s = %d cent(s) from %d email(s)",
                 phone, day, total, len(rows))
        return total or None
    except Exception as err:
        log.warning("pipeline: expected-net computation failed (%s) — gate will skip", err)
        return None


def post_deposit(state: PipelineState) -> PipelineState:
    """Invoke the deposit_subgraph (its own pre_post_sync + check_no_duplicate +
    single click + OCR journal verify inside), BRACKETED by durable executor
    idempotency (posting_ledger claim/settle).

    A stable per-email key is CLAIMED before the one irreversible drive and SETTLED
    after: a verified success PROMOTES to committed; a clean no-op RELEASES the key;
    a crash / submitted-but-unverified KEEPS it pending (money may have moved — never
    auto-retry). A key already committed -> DUPLICATE -> drain the email with the prior
    ref WITHOUT re-driving IWCS (the crash-retry double-post this closes). Any other
    non-PROCEED claim -> HOLD, never post. NEVER claim posted without a journal ref."""
    if state.get("error") or state.get("outcome"):
        return state
    dg = state.get("deposit_graph")
    if dg is None:
        state["error"] = "pipeline: no deposit_graph injected"
        return state

    mid = str(state.get("message_id") or "")
    idem = (state.get("idempotency_key") or "").strip() or _deposit_key(state)
    state["idempotency_key"] = idem          # stabilize for the subgraph's date windows
    amount = (state.get("amount_cents") or 0) / 100.0

    # ── durable CLAIM before the one irreversible drive (executor idempotency) ──
    try:
        ledger = state.get("posting_ledger")
        if ledger is None:
            from .posting_ledger import get_ledger
            ledger = get_ledger()
    except Exception as err:                 # can't even open the store -> fail closed
        state["outcome"] = "needs_review"
        state["error"] = (f"pipeline.post: durable idempotency ledger unavailable "
                          f"({err}) — refusing to post (fail closed)")
        return state

    from .deposit_idempotency import (
        claim as _idem_claim, settle as _idem_settle, DUPLICATE as _DUP,
    )
    c = _idem_claim(ledger, idem, state["phone"], amount)
    if c.outcome == _DUP:
        # Already committed under this exact key — drain the email with the prior
        # ref; NO money moves. This is the crash-retry double-post being prevented.
        state["posted_ref"] = c.ledger_ref
        state["deduped"] = True
        log.warning("post_deposit: key %s already committed as %s — draining email, "
                    "NOT re-posting (double-post prevented)", idem, c.ledger_ref)
        return state
    if not c.may_execute:
        # IN_FLIGHT / COLLISION / CONCURRENT / STORE_ERROR -> hold, never post.
        state["outcome"] = "needs_review"
        state["error"] = f"pipeline.post: idempotency {c.outcome}: {c.message}"
        return state

    dep_state = {
        "phone": state["phone"],
        "amount": amount,
        "note": state.get("note") or "",
        "idempotency_key": idem,
        "external_ref": mid or idem,
        "expected_name": state.get("expected_name"),
        "page": state.get("page"),
        # WININ-001 BACKSTOP, previously dead on this route. confirm_net_reconciled
        # returns immediately unless expected_net_cents is present, and only the
        # HTTP /deposit endpoint ever supplied it -- so the actor-agnostic
        # over-credit catch never ran in the reconcile pipeline, which is the path
        # that actually posts. That gate is the durable fix for the very bug Carlos
        # found on 2026-07-22: an EMPLOYEE crediting the same deposit under a
        # different journal ref, which validate_posted_once and strict_zero_check
        # cannot see because both only prove OUR post was individually correct.
        "expected_net_cents": _expected_same_day_cents(state),
    }
    try:
        r = dg.invoke(dep_state) or {}
    except Exception as err:
        # Unknown outcome — money MAY have moved. Keep the claim PENDING (never
        # auto-retry) and surface for reconcile.
        _idem_settle(ledger, idem, submitted=True, error=str(err),
                     ledger_ref=None, crashed=True)
        state["error"] = f"pipeline.post: deposit graph threw ({err})"
        return state

    ref = r.get("ledger_ref")
    err = r.get("error")
    needs_review = bool(r.get("needs_review"))
    # A ledger_ref means money moved regardless of whether the graph set 'submitted';
    # that drives promote (clean) vs keep-pending (submitted+error) vs release (no-op).
    _idem_settle(ledger, idem, submitted=bool(r.get("submitted") or ref),
                 error=err, ledger_ref=(str(ref) if ref else None))

    if ref and not err and not needs_review:
        state["posted_ref"] = str(ref)       # clean, verified post -> drain the email
        return state
    if needs_review or ref or r.get("submitted"):
        # Money may have moved but something needs review (e.g. over-credit), OR a
        # hold: do NOT flip the email clean — the claim stays PENDING for a human.
        #
        # ALWAYS name the situation. This branch previously set a reason only when
        # `err` happened to be non-empty, so the single most consequential refusal
        # in the system -- the click landed and we could not verify it -- could
        # reach a human with nothing attached at all.
        state["outcome"] = "needs_review"
        if err:
            state["error"] = err
        if ref:
            state["hold_reason"] = (
                f"POSTED, NEEDS REVIEW: money moved (journal ref {ref}) but a check "
                f"flagged it{': ' + err if err else ''}. Verify the customer's balance "
                f"before any retry — the idempotency claim stays PENDING.")
        elif r.get("submitted"):
            state["hold_reason"] = (
                f"SUBMITTED BUT UNVERIFIED: the Adjust-account click LANDED and no "
                f"journal ref was read back{': ' + err if err else ''}. MONEY MAY HAVE "
                f"MOVED. Check IWCS by hand; never auto-retry this key.")
        else:
            state["hold_reason"] = (
                f"deposit graph held this for review{': ' + err if err else ''} — "
                f"nothing was submitted, no money moved.")
        return state
    state["error"] = (f"pipeline.post: no journal ref — refusing to claim posted "
                      f"({err or 'unknown'})")
    return state


def route_after_post(state: PipelineState) -> str:
    return "persist_posted" if state.get("posted_ref") else "finalize"


def persist_posted(state: PipelineState) -> PipelineState:
    """Drain the queue for a CONFIRMED post: flip the email with the journal ref.
    The credit row itself was already mirrored into iwcs_ledger by the deposit
    graph. Only reached with a real journal ref."""
    es = state.get("email_store")
    ref = state.get("posted_ref")
    if ref:
        _clear_hold(state)                         # posted -> a prior refusal no longer stands
    if es is not None and ref:
        try:
            es.mark_reconciled(state["message_id"], ref)
        except Exception as err:
            state["error"] = f"pipeline.persist: email flip failed ({err})"
            state["outcome"] = "error"
            return state
    state["outcome"] = "posted"
    return state


def _hold_store(state: PipelineState):
    """Injectable for tests; falls back to the lakehouse store."""
    hs = state.get("hold_store")
    if hs is not None:
        return hs
    from .hold_store import get_hold_store
    return get_hold_store()


def _clear_hold(state: PipelineState) -> None:
    """A deposit that reconciled or posted is no longer held. Best-effort: a
    failure here must never turn a successful settlement into an error."""
    try:
        _hold_store(state).clear(str(state.get("message_id") or ""))
    except Exception as err:
        log.warning("pipeline: clearing hold failed (%s)", err)


def mark_outstanding(state: PipelineState) -> PipelineState:
    state["outcome"] = "outstanding"
    _clear_hold(state)          # not-posted-yet is routine, not a refusal
    return state


def hold_for_review(state: PipelineState) -> PipelineState:
    """RECORD the refusal, don't just remember it.

    Before 2026-07-27 this set an in-memory outcome and nothing else, so the
    reason died with the run and the UI — which derives status from a single
    boolean — showed a refusal identically to a deposit that simply had not been
    posted yet. The operator could not tell "nothing to do" from "the bot stopped
    because something is wrong". Carlos asked for this directly on the 2026-07-22
    call: "These were just rejected. Why were they rejected? Where can I see that?"
    """
    state.setdefault("outcome", "needs_review")
    # hold_reason WINS over error. hold_reason is the composed, human-facing
    # explanation and already embeds the raw error where one exists; error alone is
    # a fragment ("over-credit suspected") with no indication of what it means for
    # the money or what the operator should do. Precedence was the other way round,
    # so every carefully-written reason was being overwritten by its own excerpt.
    reason = (state.get("hold_reason")
              or state.get("error")
              or "held: could not confirm this deposit against IWCS")
    try:
        _hold_store(state).record(
            message_id=str(state.get("message_id") or ""),
            phone=state.get("phone"),
            amount_cents=int(state.get("amount_cents") or 0),
            reason=str(reason),
            run_id=state.get("_run_id"),
            outcome=str(state.get("outcome")),
        )
    except Exception as err:    # visibility must never break the money path
        log.warning("pipeline: recording hold failed (%s)", err)
    return state


def finalize(state: PipelineState) -> PipelineState:
    if state.get("error") and not state.get("outcome"):
        state["outcome"] = "error"
    state.setdefault("outcome", "outstanding")
    # RECORD HOLDS FROM EVERY PATH, not just the router's.
    #
    # post_deposit sets outcome=needs_review and returns straight here, bypassing
    # hold_for_review entirely — so money-leg refusals never reached the holds
    # table and were invisible on the Finance view. Those are the refusals that
    # matter MOST: "the click landed and we could not verify it" is the single
    # worst state this system can reach, and it was the least visible.
    if state.get("outcome") == "needs_review":
        try:
            hold_for_review(state)
        except Exception as err:
            log.warning("pipeline.finalize: recording hold failed (%s)", err)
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
        if state.get("outcome") == "reconciled":
            _clear_hold(state)                     # settled -> a prior refusal no longer stands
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
