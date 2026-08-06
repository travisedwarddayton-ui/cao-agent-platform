"""Forward-reconcile RUNNER (D1 tasks 1 + 7-runner + 8).

Drains the outstanding email QUEUE against the IWCS current STATE by invoking the
per-deposit reconcile subgraph (reconcile_subgraph) for each queue item. Read-only
w.r.t. money.

  build_queue(email_store) -> [item, ...]        # task 1
  reconcile_queue(items, reader, store, email_store)   # task 8 (loops the graph)

Idempotency / resumability (task 7):
  - the queue is `reconciled = false` rows only (already-drained never re-enter);
  - the subgraph's guard is a second belt (skips an item that got reconciled since);
  - a run of session errors STOPS the batch (mirrors the scrape's 5-strike guard)
    so we never churn a dead IWCS session.

All effects are injected, so the runner unit-tests offline with fakes. In prod
the reader wraps search_subgraph + ledger_scrape (targeted, per-customer), the
store is IwcsLedgerStore, and the email_store reads/writes sportsbook_emails.
"""
from __future__ import annotations

import logging
import re
import time
from datetime import datetime
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

from .reconcile_subgraph import (
    guard_idempotency, targeted_read, select_and_mark, finalize, select_match,
)

log = logging.getLogger(__name__)
_PR = ZoneInfo("America/Puerto_Rico")


def _digits(s) -> str:
    return re.sub(r"\D", "", str(s or ""))


def ath_clock_from_received(received_at: Optional[str]) -> Optional[int]:
    """12-hour clock position (0..719 min) of an email's ATH time, in PR local
    time — the discriminator that lines up with the ATH time in the IWCS note.
    Returns None if the timestamp can't be parsed."""
    if not received_at:
        return None
    try:
        dt = datetime.fromisoformat(str(received_at).replace("Z", "+00:00")).astimezone(_PR)
        return (dt.hour % 12) * 60 + dt.minute
    except Exception:
        return None


def email_to_item(row: dict) -> dict:
    """Build one reconcile queue item from a sportsbook_emails row."""
    amt = row.get("amount_usd")
    try:
        cents = int(round(float(amt) * 100))
    except Exception:
        cents = 0
    return {
        "message_id":   row.get("message_id"),
        "phone":        _digits(row.get("phone")),
        "amount_cents": cents,
        "ath_clock":    ath_clock_from_received(row.get("received_at")),
        "expected_name": row.get("customer_name"),
        "received_at":  row.get("received_at"),   # carried for the aged-deposit guard
    }


def build_queue(email_store: Any, limit: Optional[int] = None,
                since_iso: Optional[str] = None,
                until_iso: Optional[str] = None) -> list[dict]:
    """Task 1: the outstanding queue = sportsbook_emails where reconciled == false.
    email_store.list_outstanding(...) yields those rows, newest-first. since_iso/
    until_iso override the store's default (today-only) scope for a wider drain."""
    rows = email_store.list_outstanding(
        limit=limit, since_iso=since_iso, until_iso=until_iso) or []
    return [email_to_item(r) for r in rows]


def drain_full_queue(
    email_store: Any,
    invoke: Callable[[dict], dict],
    *,
    chunk: int = 25,
    stop_after_session_errors: int = 5,
    max_items: Optional[int] = None,
    max_seconds: Optional[float] = None,
    since_iso: Optional[str] = None,
    until_iso: Optional[str] = None,
    on_result: Optional[Callable[[dict, dict], None]] = None,
    clock: Optional[Callable[[], float]] = None,
) -> tuple[dict, list]:
    """Drain the ENTIRE outstanding queue to empty — not a single <=chunk pass.

    Each round re-fetches list_outstanding and processes only the ids NOT yet SEEN
    this run, in slices of `chunk`, until a fetch yields no unseen items. Every item
    is attempted EXACTLY ONCE per run: held / errored / still-outstanding items keep
    reconciled == false and therefore reappear in list_outstanding, but the `seen`
    set stops them re-looping — so the drain always terminates. Re-fetching (rather
    than iterating one frozen list) lets items reconciled by the background ledger
    sync, and genuinely-new arrivals, be reflected mid-run.

    Guards (any -> stop, recorded in summary['stop_reason']):
      * `stop_after_session_errors` consecutive errors -> a dead IWCS session,
      * `max_items` distinct attempts   -> a rollback / blast-radius cap,
      * `max_seconds` wall-clock budget -> keeps one run well under the session ceiling.
    Per-item money gates live in `invoke` (the pipeline); this loop moves no money.
    """
    clock = clock or time.monotonic
    t0 = clock()
    seen: set = set()
    summary = {"total": 0, "reconciled": 0, "posted": 0, "outstanding": 0,
               "needs_review": 0, "already": 0, "error": 0,
               "rounds": 0, "stopped_early": False, "stop_reason": None}
    results: list = []
    consec_err = 0
    while True:
        from .pause_switch import paused, reason as pause_reason
        if paused():
            log.warning("drain: stopping at item boundary — %s", pause_reason())
            summary["stopped_early"] = True
            summary["stop_reason"] = "operator_pause"
            break
        if max_seconds is not None and (clock() - t0) >= max_seconds:
            summary["stopped_early"] = True
            summary["stop_reason"] = "max_seconds"
            break
        rows = build_queue(email_store, since_iso=since_iso, until_iso=until_iso)
        fresh = [it for it in rows if it.get("message_id") not in seen]
        if not fresh:
            break                                   # fully drained
        batch = fresh[:chunk] if chunk else fresh
        summary["rounds"] += 1
        stop = False
        for item in batch:
            seen.add(item.get("message_id"))        # attempted-once, whatever the outcome
            try:
                out = invoke(item)
            except Exception as err:                # invoker blew up -> treat as an error item
                out = {"outcome": "error", "error": str(err)}
            oc = out.get("outcome") or "error"
            summary["total"] += 1
            summary[oc] = summary.get(oc, 0) + 1
            results.append((item, out))
            if on_result:
                try:
                    on_result(item, out)
                except Exception:                   # a reporter must never break the drain
                    pass
            # AN OUTAGE IS NOT A PER-ITEM OUTCOME. `stop_after_session_errors`
            # needs FIVE in a row, and a chunk is often three: on 2026-07-28 the
            # session died and every tick quietly consumed its whole chunk without
            # the breaker ever reaching the threshold. There is nothing to learn
            # from item two when item one could not see the application, so stop
            # on the FIRST one and leave the queue untouched for the warmkeeper.
            if out.get("session_unavailable"):
                summary["stopped_early"] = True
                summary["stop_reason"] = "session_unavailable"
                log.warning("drain_full_queue: IWCS session unavailable — stopping, "
                            "no further items attempted this run")
                stop = True
                break
            if oc == "error":
                consec_err += 1
                if stop_after_session_errors and consec_err >= stop_after_session_errors:
                    summary["stopped_early"] = True
                    summary["stop_reason"] = "session_errors"
                    log.warning("drain_full_queue: %d consecutive errors — stopping (session likely dead)",
                                consec_err)
                    stop = True
                    break
            else:
                consec_err = 0
            if max_items is not None and summary["total"] >= max_items:
                summary["stopped_early"] = True
                summary["stop_reason"] = "max_items"
                stop = True
                break
        if stop:
            break
    return summary, results


def _credit_ref(c: dict) -> str:
    """Stable, UNIQUE 1:1 link id for a mirror credit row = its row_key.

    NOTE (verified against real iwcs_ledger data): the IWCS ``reference`` field is the
    generic type label ``"top-up"`` for EVERY credit — it is NOT unique, so it must
    never be the claim key (that would let one 'top-up' claim exclude all credits).
    row_key is the per-row unique id, and it is exactly what the existing
    reconcile_subgraph.finalize already stores as the email's reconciled_ref."""
    return str(c.get("row_key") or c.get("ext_reference") or "")


def _email_date(item):
    """The deposit email's calendar date, for the balance-delta date window."""
    from datetime import datetime
    for k in ("received_at", "ath_timestamp"):
        v = item.get(k)
        if not v:
            continue
        try:
            return datetime.fromisoformat(str(v).replace("Z", "+00:00")).date()
        except Exception:
            continue
    return None


def mirror_reconcile(
    email_store: Any,
    ledger_store: Any,
    *,
    since_iso: Optional[str] = None,
    until_iso: Optional[str] = None,
    on_result: Optional[Callable[[dict, dict], None]] = None,
) -> tuple[dict, list]:
    """FAST reconcile with NO IWCS UI — the mirror-first status pass.

    The ledger-sync cron already live-scrapes each customer into the iwcs_ledger
    MIRROR every 5 min, so reconcile has no business re-driving IWCS: it just matches
    each outstanding deposit email against that mirror and LINKS the already-credited
    ones. Pure in-memory match -> seconds, not minutes.

      ORDER : FIFO — list_outstanding is oldest-first, so the longest-waiting request
              is reconciled first (and claims the credit first).
      DONE  : ONE link. mark_reconciled(message_id, ref) writes reconciled_ref (the
              source of truth) AND the credit row is set is_reconciled='finished' so
              the sportsbook-ledger UI's "Done" agrees — written together, not two
              flags that can drift.
      1:1   : each credit is claimed by AT MOST one email (durable claimed_refs across
              runs + a per-pass claimed set). Two requests for one credit -> the older
              claims it, the newer stays outstanding (no over-reconcile). This also
              HEALS prior drift: a 'finished' credit with no email link is unclaimed,
              so the oldest matching request now links it.

    Moves NO money and posts nothing. Emails with no unclaimed matching credit stay
    outstanding (that is the genuine work the armed/live path handles)."""
    rows = email_store.list_outstanding(since_iso=since_iso, until_iso=until_iso) or []
    items = [email_to_item(r) for r in rows]                      # normalize (FIFO order preserved)
    claimed = {str(x) for x in (email_store.claimed_refs(
        since_iso=since_iso, until_iso=until_iso) or [])}
    cache: dict = {}
    summary = {"total": 0, "reconciled": 0, "outstanding": 0}
    results: list = []
    for it in items:
        summary["total"] += 1
        phone = it.get("phone") or ""
        if phone not in cache:
            try:
                # Annotate BEFORE filtering: the balance delta is computed from
                # the row immediately before, so dropping claimed rows first
                # would break adjacency and make a delta span two transactions.
                from .reconcile_subgraph import annotate_balance_delta
                cache[phone] = annotate_balance_delta(
                    list(ledger_store.ledger_for(phone=phone) or []))
            except Exception as err:
                log.warning("mirror_reconcile: ledger_for(%s) failed (%s)", phone, err)
                cache[phone] = []
        avail = [c for c in cache[phone] if _credit_ref(c) not in claimed]
        picked = select_match(avail, it.get("amount_cents"), it.get("ath_clock"),
                              email_date=_email_date(it))
        if picked is not None:
            ref = _credit_ref(picked)
            email_store.mark_reconciled(it.get("message_id"), ref)   # LINK (source of truth)
            rk = picked.get("row_key")
            if rk:
                try:
                    ledger_store.set_reconciled([rk], "finished")    # UI 'Done' agrees
                except Exception as err:
                    log.warning("mirror_reconcile: set_reconciled(%s) failed (%s)", rk, err)
            # A SETTLED DEPOSIT IS NOT A REFUSAL. The live path clears the hold
            # when it reconciles (deposit_pipeline.run_pipeline_once); this path
            # never did, so a deposit held for an infrastructure failure and
            # later linked here kept showing "CUSTOMER NOT RESOLVED" on the
            # operator's view for money that had already landed.
            #
            # Measured 2026-07-29: 8 of the 13 open holds were on deposits with
            # reconciled=true. That is the exact inverse of the question this
            # table was built to answer on the 2026-07-22 call ("these were just
            # rejected — why?"), and it is worse than silence: a refusal the
            # operator cannot act on, attached to money that settled.
            #
            # Safe by construction: this only ever clears a hold on a deposit the
            # mirror has just linked to a real credit. A genuine refusal is by
            # definition NOT reconciled, so it cannot be cleared here.
            # Best-effort — visibility must never break the money path.
            try:
                from .hold_store import get_hold_store
                get_hold_store().clear(str(it.get("message_id") or ""))
            except Exception as err:
                log.warning("mirror_reconcile: clearing hold for %s failed (%s)",
                            it.get("message_id"), err)
            claimed.add(ref)                                         # 1:1 within this pass
            out = {"outcome": "reconciled", "ref": ref}
            summary["reconciled"] += 1
        else:
            out = {"outcome": "outstanding"}
            summary["outstanding"] += 1
        results.append((it, out))
        if on_result:
            try:
                on_result(it, out)
            except Exception:
                pass
    return summary, results


def run_one(state: dict) -> dict:
    """Invoke the reconcile node chain once (langgraph-free — same order as
    build_reconcile_graph). Used as the default per-item invoker so the runner
    is testable without langgraph; prod can pass the compiled graph's .invoke."""
    for fn in (guard_idempotency, targeted_read, select_and_mark, finalize):
        state = fn(state)
    return state


def reconcile_queue(
    items: list[dict],
    reader: Any,
    store: Any,
    email_store: Any,
    *,
    invoke: Optional[Callable[[dict], dict]] = None,
    limit: Optional[int] = None,
    stop_after_session_errors: int = 5,
    on_result: Optional[Callable[[dict, dict], None]] = None,
) -> tuple[dict, list]:
    """Task 8: drain the queue. Returns (summary, results). Per-item isolated — one
    failure never aborts the batch — but a RUN of session errors stops early so a
    dead IWCS session isn't churned."""
    invoke = invoke or run_one
    todo = items[:limit] if limit else items
    summary = {"total": 0, "reconciled": 0, "outstanding": 0, "already": 0,
               "error": 0, "stopped_early": False}
    results: list = []
    consec_err = 0
    for item in todo:
        state = {**item, "reader": reader, "store": store, "email_store": email_store}
        try:
            out = invoke(state)
        except Exception as err:  # invoker itself blew up — treat as an error item
            out = {"outcome": "error", "error": str(err)}
        oc = out.get("outcome") or "error"
        summary["total"] += 1
        summary[oc] = summary.get(oc, 0) + 1
        results.append((item, out))
        if on_result:
            try:
                on_result(item, out)
            except Exception:  # a reporter must never break the drain
                pass
        if out.get("session_unavailable"):      # outage — see drain_full_queue
            summary["stopped_early"] = True
            summary["stop_reason"] = "session_unavailable"
            log.warning("reconcile_queue: IWCS session unavailable — stopping")
            break
        if oc == "error":
            consec_err += 1
            if stop_after_session_errors and consec_err >= stop_after_session_errors:
                summary["stopped_early"] = True
                log.warning("reconcile_queue: %d consecutive errors — stopping (session likely dead)",
                            consec_err)
                break
        else:
            consec_err = 0
    return summary, results
