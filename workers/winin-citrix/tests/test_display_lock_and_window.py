"""Items 3 and 4 of the money-path readiness list.

4. One driver at a time on the shared Citrix display. The cron wrappers flock
   ledger/.sync.lock, which serialises the CRONS but not the agents container,
   which calls the sidecar on its own schedule. Measured 2026-07-27: a ledger
   sync and an app-driven /verify interleaved node-by-node ~0.5s apart and the
   scrape read a third customer's details page.

3. The 8PM-6AM PR write window lived only in deposit_pipeline (the cron path).
   /deposit checked execute_enabled and nothing else, so an armed sidecar would
   post at any hour to any caller.
"""
import multiprocessing as mp
import os
import time

import pytest

from winin_worker.display_lock import DisplayBusy, display_lock


@pytest.fixture(autouse=True)
def _tmp_lock(tmp_path, monkeypatch):
    monkeypatch.setattr("winin_worker.display_lock.LOCK_PATH",
                        str(tmp_path / "display.lock"))


def test_uncontended_acquire_is_immediate():
    with display_lock(timeout_s=1, owner="t"):
        pass


def test_reentrant_sequential_acquire_works():
    for _ in range(3):
        with display_lock(timeout_s=1, owner="t"):
            pass


def _hold(path, seconds, ready):
    import winin_worker.display_lock as D
    D.LOCK_PATH = path
    with D.display_lock(timeout_s=5, owner="holder"):
        ready.set()
        time.sleep(seconds)


def test_a_second_PROCESS_is_excluded(tmp_path):
    """Cross-process is the whole point: the colliding drivers are separate
    processes, so a threading.Lock would not have prevented anything."""
    path = str(tmp_path / "display.lock")
    import winin_worker.display_lock as D
    D.LOCK_PATH = path
    ready = mp.Event()
    p = mp.Process(target=_hold, args=(path, 2.0, ready))
    p.start()
    try:
        assert ready.wait(5), "holder never acquired"
        with pytest.raises(DisplayBusy):
            with display_lock(timeout_s=0.5, owner="waiter"):
                pass
    finally:
        p.join(10)


def test_busy_raises_rather_than_proceeding():
    """Fail closed. Driving the display unserialised is the thing to avoid, so a
    timeout must never fall through into the body."""
    import winin_worker.display_lock as D
    ran = []
    with display_lock(timeout_s=1, owner="outer"):
        # same process, same fd-independent flock: a nested acquire on a NEW fd
        # cannot succeed while the outer one holds it
        try:
            with display_lock(timeout_s=0.3, owner="inner"):
                ran.append("inner-body-ran")
        except DisplayBusy:
            pass
    assert ran == [], "the guarded body must not run when the display is busy"


def test_write_window_helper_is_the_one_the_pipeline_uses():
    """/deposit must not grow its own copy of the window rule."""
    import inspect
    from winin_worker import http_server
    fn = getattr(http_server.deposit, "__wrapped__", http_server.deposit)
    src = inspect.getsource(fn)
    assert "_in_write_window" in src, "/deposit does not consult the write window"


def test_deposit_is_serialised_on_the_display():
    from winin_worker import http_server
    assert getattr(http_server.deposit, "__wrapped__", None) is not None, \
        "/deposit is not wrapped by the display lock"
