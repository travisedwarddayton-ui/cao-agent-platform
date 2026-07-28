#!/usr/bin/env python3
"""LIVE unified deposit pipeline runner (sync + write).

Drains the FULL outstanding email-deposit queue through deposit_pipeline: each is
scanned live against IWCS, already-posted ones are reconciled (synced), and
genuinely-not-there ones are POSTED — but ONLY when WININ_EXECUTE_ENABLED=true.

Full drain (not a 25-item nibble): the run re-fetches the outstanding queue and
processes every item once — held / errored items are attempted once and recorded
so they never re-loop — until the queue is empty or a guard trips. Guards:
5 consecutive errors (dead session), WININ_RECON_MAX_SECONDS wall-clock (default
3000s), WININ_RECON_MAX_ITEMS (rollback cap; unset = unlimited).

Default is SYNC-ONLY (no money): a dry run that classifies each deposit
reconciled / outstanding / needs_review / already. That is the L3 validation — run
it first, confirm the classification is right, THEN arm.

  python ops/deposit_pipeline_run.py [chunk]                     # SYNC-ONLY (no money)
  WININ_EXECUTE_ENABLED=true python ops/deposit_pipeline_run.py   # ARMED: drain + post

Env knobs:
  WININ_RECON_LIMIT         re-fetch chunk size per round        (default 25)
  WININ_RECON_MAX_ITEMS     hard cap on distinct attempts        (default unset)
  WININ_RECON_MAX_SECONDS   wall-clock budget for one run        (default 3000)
  WININ_RECON_LOOKBACK_DAYS widen the queue past today; aged     (default 0=today)
                            items SYNC only, never auto-post (no-stale-recovery)

Assumes a warm :99 IWCS session. Fail-closed throughout (see deposit_pipeline):
a write fires only on a live-confirmed found + no-match read.
"""
import os
import sys
import json

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
os.environ.setdefault("WININ_READ_BACKEND", "ocr")
os.environ.setdefault("WININ_PROCESS_LEDGER", "on")


def _widen_window(lookback_days: int):
    """(since_iso, until_iso) for a drain that reaches `lookback_days` before today.
    lookback_days == 0 -> (None, None): the store keeps its default today-only scope."""
    if lookback_days <= 0:
        return None, None
    from datetime import datetime, timedelta, timezone
    from winin_worker.sportsbook_email_store import _pr_today_utc_window
    today_start, today_end = _pr_today_utc_window()
    ts = datetime.strptime(today_start, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    since = (ts - timedelta(days=lookback_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return since, today_end


def main() -> int:
    # argv[1] / WININ_RECON_LIMIT is now the re-fetch CHUNK size, not a hard cap:
    # the run drains the FULL outstanding queue, chunk items per round.
    chunk = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("WININ_RECON_LIMIT", "25"))
    _mi = os.environ.get("WININ_RECON_MAX_ITEMS")
    max_items = int(_mi) if _mi else None                       # unset -> unlimited (full drain)
    max_seconds = int(os.environ.get("WININ_RECON_MAX_SECONDS", "3000"))   # 50m wall-clock valve
    lookback_days = int(os.environ.get("WININ_RECON_LOOKBACK_DAYS", "0"))  # 0 -> today only (safe default)

    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.iwcs_ledger_store import IwcsLedgerStore
    from winin_worker.sportsbook_email_store import SportsbookEmailStore
    from winin_worker.reconcile_reader import IwcsDepositReader
    from winin_worker.reconcile_run import drain_full_queue, mirror_reconcile
    from winin_worker.deposit_pipeline import run_pipeline_once, _in_write_window, _stale_deposit
    from winin_worker.deposit_subgraph import DEPOSIT_GRAPH

    # `execute` is the master arm; the pipeline ALSO gates each write on the PR
    # window, so outside 8PM-6AM PR this syncs even when armed. TIME is the gate.
    execute = os.environ.get("WININ_EXECUTE_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")
    in_win = _in_write_window()
    mode = ("WRITE (armed + in PR window)" if (execute and in_win)
            else "SYNC (armed, PR window CLOSED)" if execute
            else "SYNC-ONLY (not armed)")
    # XvfbPage asserts the display is alive IN ITS CONSTRUCTOR, so a dead :99 used
    # to abort the whole run here — before the MIRROR phase, which needs no display
    # at all and is the half of reconciliation that still works during an outage.
    # A missing display is a reason to skip the LIVE scan, not a reason to stop
    # reconciling what the mirror can already settle.
    try:
        page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))
    except Exception as err:
        page = None
        print(f"[pipeline] display unreachable ({err}) — mirror only, no live scan", flush=True)
    store = IwcsLedgerStore()
    email_store = SportsbookEmailStore()
    reader = IwcsDepositReader(page=page)
    since_iso, until_iso = _widen_window(lookback_days)

    print(f"[pipeline] mode={mode} drain=FULL chunk={chunk} "
          f"lookback_days={lookback_days} max_items={max_items} max_seconds={max_seconds}", flush=True)

    def invoke(item):
        # Aged (pre-today) deposits: SYNC/reconcile only, never auto-post (no-stale-
        # recovery). write_mode=False forces the sync branch; today's items keep the
        # normal arm+window decision (write_mode unset).
        state = {**item, "note": item.get("note") or "",
                 "reader": reader, "store": store, "email_store": email_store,
                 "deposit_graph": DEPOSIT_GRAPH, "page": page,
                 "execute_enabled": execute}
        if _stale_deposit(item.get("received_at")):
            state["write_mode"] = False
        # Hold the display for THIS item only. The cron wrappers' .sync.lock
        # serialises the crons against each other but not against the agents
        # container, which calls the sidecar on its own schedule -- measured
        # 2026-07-27, that produced two drivers interleaving on one screen ~0.5s
        # apart and a scrape reading a third customer's page.
        #
        # Per-item, not per-run: a full drain is many customers at ~65s each, and
        # holding the display across all of them would starve the sidecar for
        # minutes. Between items is a safe place to yield; mid-item is not.
        from winin_worker.display_lock import display_lock
        with display_lock(owner="reconcile_pipeline"):
            return run_pipeline_once(state)

    def on_result(item, out):
        oc = out.get("outcome") or "error"
        print(f"  {item.get('phone')} ${item.get('amount_cents', 0)/100:.2f} -> {oc}"
              + (f" ref={out.get('posted_ref')}" if out.get("posted_ref") else "")
              + (f" ({out.get('error')})" if out.get("error") else ""), flush=True)

    # ── Phase 1: FAST mirror reconcile (no IWCS UI) — link already-credited, FIFO, 1:1.
    # The 5-min ledger-sync keeps the mirror fresh, so reconcile is a pure in-memory
    # match: it drains everything already credited without driving Citrix. ──
    def on_mirror(item, out):
        if out.get("outcome") == "reconciled":
            print(f"  {item.get('phone')} ${item.get('amount_cents', 0)/100:.2f} "
                  f"-> reconciled(mirror) ref={out.get('ref')}", flush=True)
    m_summary, _ = mirror_reconcile(email_store, store,
                                    since_iso=since_iso, until_iso=until_iso,
                                    on_result=on_mirror)
    print(f"[pipeline] MIRROR reconciled={m_summary['reconciled']} "
          f"outstanding={m_summary['outstanding']} of {m_summary['total']}", flush=True)

    # ── Phase 2: LIVE scan of whatever the mirror could not settle. Runs whether or
    # not we are armed.
    #
    # This gate used to read `if execute:`, which silently turned an unarmed run
    # into mirror-only and BROKE reconciliation. Measured: the 2026-07-26 23:04
    # edit landed, and the 23:17 cron tick was the first to report
    # "mode": "mirror-only" — reconciled fell from 12/20 and 4/14 (live) to 2, then
    # to 0 on every subsequent run, with outstanding climbing instead of clearing.
    #
    # The reason it broke is that mirror-only reconciliation can only ever be as
    # good as the mirror, and the mirror covers 92 of 1,072 customers and was
    # truncated at ~30 rows each. A deposit credited in IWCS but absent from the
    # mirror reads as "outstanding" — the exact false negative the LIVE scan
    # exists to prevent.
    #
    # ARMED is about WRITING, not about LOOKING. Reading IWCS moves no money: the
    # write is gated inside the pipeline (`_should_write` = armed AND in window),
    # per-item fail-closed checks, and the stale-deposit hold above. So an unarmed
    # run does the full live scan and settles what it finds, and simply never
    # reaches post_deposit. ──
    # ── PREFLIGHT: is there anything to read? ──────────────────────────────────
    # The cron's warmth gate is the monitor's latest.json, sampled every 5 minutes.
    # On 2026-07-28 a 53-second-old GREEN admitted this run into a session that had
    # already died, and the drain consumed its whole chunk against an empty display,
    # writing a false "CUSTOMER NOT RESOLVED" against each deposit. One xwininfo
    # call closes that window. Read-only, so it needs no display lock: it cannot
    # disturb another driver, and it costs milliseconds against a ~65s-per-item drain.
    #
    # The MIRROR phase above still counts — it never touches the UI, so its
    # reconciliations are real and are reported even when the session is gone.
    from winin_worker.search_subgraph import live_session_ready
    ready, titles = live_session_ready(page)
    if not ready:
        summary = {"total": 0, "reconciled": m_summary["reconciled"], "posted": 0,
                   "outstanding": 0, "needs_review": 0, "already": 0, "error": 0,
                   "rounds": 0, "stopped_early": True,
                   "stop_reason": "session_unavailable",
                   "mirror_reconciled": m_summary["reconciled"],
                   "mode": "live+write" if execute else "live-sync"}
        print(f"[pipeline] PREFLIGHT: no IWCS window on the display — skipping the "
              f"live scan, 0 deposits touched. Windows seen: {titles or '[]'}", flush=True)
        print("[pipeline] SUMMARY " + json.dumps(summary), flush=True)
        return 0

    summary, _ = drain_full_queue(
        email_store, invoke,
        chunk=chunk, stop_after_session_errors=5,
        max_items=max_items, max_seconds=max_seconds,
        since_iso=since_iso, until_iso=until_iso,
        on_result=on_result,
    )
    summary["reconciled"] = summary.get("reconciled", 0) + m_summary["reconciled"]
    summary["mirror_reconciled"] = m_summary["reconciled"]
    summary["mode"] = "live+write" if execute else "live-sync"
    print("[pipeline] SUMMARY " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
