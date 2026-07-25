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
from datetime import datetime
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

from .reconcile_subgraph import (
    guard_idempotency, targeted_read, select_and_mark, finalize,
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
    }


def build_queue(email_store: Any, limit: Optional[int] = None) -> list[dict]:
    """Task 1: the outstanding queue = sportsbook_emails where reconciled == false.
    email_store.list_outstanding(limit) yields those rows, newest-first."""
    rows = email_store.list_outstanding(limit=limit) or []
    return [email_to_item(r) for r in rows]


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
