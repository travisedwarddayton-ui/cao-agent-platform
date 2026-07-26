"""NO-MONEY validation of the live pre-post duplicate gate (WININ-001 / C1).

Runs the two money-gate nodes — `pre_post_sync` (live per-customer scrape) then
`check_no_duplicate` — for each deposit and HALTS with the verdict. It NEVER
constructs a post node, so money cannot move; the live entry also forces
`WININ_EXECUTE_ENABLED=false`.

Why a dedicated path and not the deposit graph's `observe_only` dry run: that path
returns early from BOTH `pre_post_sync` and `check_no_duplicate`, so it skips the
very gate under test. Here we invoke the two nodes directly on a real page.

The DAG's "ONE no-money live validation" for C1 = replay today's oracle and assert
the gate REFUSES the already-posted deposits and PASSES the genuinely-outstanding
ones. `build_oracle` builds that labeled set from the lakehouse; the runner
(`run_validation`) compares each verdict to its label. All effects (the live sync,
the mirror store) are injectable, so the logic unit-tests offline.
"""
from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

_PR = ZoneInfo("America/Puerto_Rico")


def _digits(s) -> str:
    return re.sub(r"\D", "", str(s or ""))


def note_from_received(received_at: Optional[str], amount_cents: int) -> str:
    """Synthesize the ATH note the gate parses a clock time from, using the email's
    ATH time in PR local — mirrors the note the bot writes and the employee copies,
    so the gate's ATH-time discriminator is exercised, not bypassed."""
    try:
        dt = datetime.fromisoformat(str(received_at).replace("Z", "+00:00")).astimezone(_PR)
        stamp = dt.strftime("%-m/%-d/%Y %-I:%M %p")
    except Exception:
        stamp = ""
    return (f"ATH Movil {stamp} ${amount_cents / 100:.2f}").strip()


def build_state(item: dict, page: Any) -> dict:
    """DepositState with just enough for pre_post_sync + check_no_duplicate.

    external_ref = message_id so `find_by_ext_reference` MISSES — these are any-actor
    MANUAL credits, not our own re-posts, so the amount+ATH-time path is what must do
    the detecting (exactly the case C1 protects). idempotency_key dates the deposit
    to today (PR) so the `not_before` floor is correct."""
    mid = str(item.get("message_id") or "")
    today = datetime.now(_PR).strftime("%Y%m%d")
    cents = int(item.get("amount_cents") or 0)
    return {
        "phone": _digits(item.get("phone")),
        "amount": cents / 100.0,
        "idempotency_key": f"WININ-{today}-{mid[:6] or 'oracle'}",
        "note": note_from_received(item.get("received_at"), cents),
        "external_ref": mid or "oracle-no-ext",
        "page": page,
    }


def evaluate_gate(item: dict, *, page: Any = None,
                  sync_fn: Optional[Callable] = None,
                  dup_store: Any = None) -> dict:
    """Run `pre_post_sync` -> `check_no_duplicate` directly and return the verdict.
    NEVER reaches a post node → money cannot move. Injected `sync_fn` / `dup_store`
    make this offline-testable (no live session, no lakehouse)."""
    from . import deposit_subgraph
    st = build_state(item, page)
    if sync_fn is not None:
        st["_sync_fn"] = sync_fn
    if dup_store is not None:
        st["_dup_store"] = dup_store
    st = deposit_subgraph.pre_post_sync(st)
    sync_failed = bool(st.get("error"))     # a failed live sync fails closed → refuse
    st = deposit_subgraph.check_no_duplicate(st)
    err = st.get("error")
    return {
        "message_id": item.get("message_id"),
        "phone": st["phone"],
        "amount": st["amount"],
        "verdict": "refuse" if err else "pass",
        "needs_review": bool(st.get("needs_review")),
        "sync_failed": sync_failed,
        "reason": err or "",
    }


def run_validation(items: list[dict], *, page: Any = None,
                   sync_fn: Optional[Callable] = None, dup_store: Any = None,
                   on_result: Optional[Callable[[dict, dict], None]] = None
                   ) -> tuple[dict, list]:
    """Evaluate each labeled item and compare the verdict to `item['expected']`
    ('refuse' | 'pass'; None = unlabeled). Returns (summary, results). Per-item
    isolated — one bad item never aborts the batch."""
    summary = {"total": 0, "correct": 0, "wrong": 0,
               "refuse": 0, "pass": 0, "sync_failed": 0}
    results: list = []
    for item in items:
        try:
            r = evaluate_gate(item, page=page, sync_fn=sync_fn, dup_store=dup_store)
        except Exception as err:
            r = {"message_id": item.get("message_id"), "phone": _digits(item.get("phone")),
                 "amount": (item.get("amount_cents") or 0) / 100.0, "verdict": "error",
                 "needs_review": False, "sync_failed": False, "reason": str(err)}
        exp = item.get("expected")
        r["expected"] = exp
        r["ok"] = (exp is None) or (r["verdict"] == exp)
        summary["total"] += 1
        summary[r["verdict"]] = summary.get(r["verdict"], 0) + 1
        summary["correct" if r["ok"] else "wrong"] += 1
        if r.get("sync_failed"):
            summary["sync_failed"] += 1
        results.append(r)
        if on_result:
            try:
                on_result(item, r)
            except Exception:
                pass
    return summary, results


def pr_day_window(day=None) -> tuple[str, str]:
    """(since_utc_iso, until_utc_iso) half-open window for a PR calendar day.
    `day` is a datetime.date, a 'YYYY-MM-DD' string, or None (today PR). Pure —
    unit-testable without the lakehouse."""
    if day is None:
        d = datetime.now(_PR).date()
    elif isinstance(day, str):
        d = datetime.strptime(day, "%Y-%m-%d").date()
    else:
        d = day
    start = datetime(d.year, d.month, d.day, tzinfo=_PR).astimezone(timezone.utc)
    end = start + timedelta(days=1)
    return (start.strftime("%Y-%m-%dT%H:%M:%SZ"), end.strftime("%Y-%m-%dT%H:%M:%SZ"))


def build_oracle(lake_uri: Optional[str] = None, day=None) -> list[dict]:
    """A PR day's gmail deposits as a labeled oracle: reconciled emails -> expect
    the gate to REFUSE (already posted in IWCS); outstanding -> expect PASS.
    `day` defaults to today PR; pass e.g. '2026-07-25' to validate against a prior
    day's bench when today is empty (early morning / pre-business-hours)."""
    import lancedb
    uri = lake_uri or os.environ.get(
        "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
    since, until = pr_day_window(day)
    rows = lancedb.connect(uri).open_table("sportsbook_emails").search().where(
        f"parse_ok = true AND received_at >= '{since}' AND received_at < '{until}'"
    ).limit(100000).to_list()
    items = []
    for r in rows:
        try:
            cents = int(round(float(r.get("amount_usd") or 0) * 100))
        except Exception:
            cents = 0
        items.append({
            "message_id": r.get("message_id"), "phone": r.get("phone"),
            "amount_cents": cents, "received_at": r.get("received_at"),
            "expected": "refuse" if r.get("reconciled") else "pass",
        })
    return items
