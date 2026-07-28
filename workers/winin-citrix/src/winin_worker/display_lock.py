"""One driver at a time on the shared Citrix display.

THE PROBLEM
    There is exactly one IWCS session, rendered on one Xvfb display, and more than
    one thing drives it:

      - ops/run_reconcile.sh   -> deposit_pipeline_run.py, drives the graphs
                                  IN-PROCESS
      - ops/run_ledger_sync.sh -> the sidecar over HTTP
      - the agents container   -> the sidecar over HTTP, on its own schedule,
                                  answering to nobody's cron

    The cron wrappers flock `ledger/.sync.lock`, which serialises THEM. It does
    not cover the app. Observed live on 2026-07-27: a ledger sync for one phone
    and an app-driven /verify for a different phone interleaved node-by-node
    about 0.5s apart, and the scrape read a THIRD customer's details page --
    `name="Christopher '" balance=20.69` -- while believing it was looking at the
    customer it had searched for. The identity gate caught it and refused, which
    is the only reason that was a wasted run rather than a wrong answer.

    Reads that land on the wrong customer are recoverable. `click_adjust_account`
    landing on the wrong customer is not. This lock exists so the money path
    cannot be interleaved by a driver that does not know it is there.

WHY NOT REUSE .sync.lock
    run_ledger_sync.sh takes `.sync.lock` and THEN calls the sidecar. If the
    sidecar took the same lock it would wait for a holder that is waiting for it:
    a deadlock, every ledger tick. So `.sync.lock` keeps its current job
    (scheduling: which cron gets to run) and this is a separate, narrower lock
    held only across actual display work.

FAIL CLOSED
    Acquisition has a timeout and raises DisplayBusy rather than proceeding
    unserialised. A caller that cannot get the display must not drive it anyway:
    that is the exact behaviour this module exists to prevent.
"""
from __future__ import annotations

import contextlib
import errno
import fcntl
import logging
import os
import time
from typing import Iterator, Optional

log = logging.getLogger(__name__)

LOCK_PATH = os.environ.get("WININ_DISPLAY_LOCK", "/var/lib/winin-worker/.display.lock")
# A ledger scrape walks up to ~7 pages at roughly 65s per customer, so a caller
# arriving mid-scrape has to be willing to wait minutes, not seconds. Beyond that
# the honest answer is "busy, come back", not a longer queue.
#
# 180s was too short and produced avoidable 503s: measured 2026-07-28, a single
# /verify waited 2m55s just to ACQUIRE (20:03:34 -> 20:06:29), so a waiter queued
# behind one verify plus one reconcile timed out through no fault of its own. The
# waiter budget has to exceed a legitimate holder's work, or serialisation reads
# as failure. 600s covers a full scrape plus a queued verify ahead of it.
DEFAULT_TIMEOUT_S = float(os.environ.get("WININ_DISPLAY_LOCK_TIMEOUT_S", "600"))


class DisplayBusy(RuntimeError):
    """Another driver holds the Citrix display. Never proceed anyway."""


@contextlib.contextmanager
def display_lock(*, timeout_s: Optional[float] = None,
                 owner: str = "") -> Iterator[None]:
    """Hold the single-display lock for the duration of the block.

    Cross-PROCESS by design (flock), because the drivers are separate processes:
    a threading.Lock would serialise the sidecar's own workers and leave the cron
    and the app free to collide, which is the collision that actually happened.
    """
    timeout = DEFAULT_TIMEOUT_S if timeout_s is None else timeout_s
    try:
        os.makedirs(os.path.dirname(LOCK_PATH), exist_ok=True)
    except OSError:
        pass
    fh = open(LOCK_PATH, "a+")
    deadline = time.monotonic() + timeout
    waited = False
    try:
        while True:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as err:
                if err.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                if time.monotonic() >= deadline:
                    raise DisplayBusy(
                        f"another driver has held the Citrix display for >{timeout:.0f}s "
                        f"(waiter={owner or 'unknown'}); refusing to drive it concurrently"
                    ) from None
                if not waited:
                    log.info("display_lock: busy, waiting (owner=%r)", owner)
                    waited = True
                time.sleep(0.25)
        if waited:
            log.info("display_lock: acquired after wait (owner=%r)", owner)
        try:
            fh.write(f"{os.getpid()} {owner}\n")
            fh.flush()
        except OSError:
            pass
        yield
    finally:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        finally:
            fh.close()
