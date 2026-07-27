"""An operator's STOP that works on a run already in flight.

The gap
=======
`WININ_EXECUTE_ENABLED` is read ONCE, at runner start (`execute = _armed()` in
ops/deposit_pipeline_run.py). Editing `.env` mid-run therefore does nothing: a
batch that is already draining keeps posting until it finishes. The only stop
available was killing the process, which can land mid-scrape or, far worse,
between the irreversible click and the journal read-back — turning a verifiable
post into an unverified one.

So the money path had no operator brake. This is that brake.

Two levels, both file-based so they work from any shell, any user, with no
restart and no IPC:

  PAUSE  ($WININ_PAUSE_FILE, default /var/lib/winin-worker/PAUSE)
      Checked between items by the drain, and again inside the write gate. A
      paused run finishes the item it is on and stops. Nothing in flight is
      abandoned, so no post is left unverified.

  STOP-WRITES ($WININ_NOWRITE_FILE, default /var/lib/winin-worker/NOWRITE)
      Refuses the WRITE only. Reads and reconciliation continue, so the queue
      keeps being classified while money stays frozen. This is the one to use
      when something looks wrong but you still want visibility.

Both are checked with a short TTL cache: the write gate is consulted per deposit
and a stat() per call is wasteful, but a stale answer must never outlive a few
seconds when an operator is trying to stop money moving.
"""

from __future__ import annotations

import os
import time
from typing import Optional

PAUSE_FILE = os.environ.get("WININ_PAUSE_FILE", "/var/lib/winin-worker/PAUSE")
NOWRITE_FILE = os.environ.get("WININ_NOWRITE_FILE", "/var/lib/winin-worker/NOWRITE")
_TTL_S = 3.0

_cache: dict[str, tuple[float, bool]] = {}


def _exists(path: str, clock=time.monotonic) -> bool:
    now = clock()
    hit = _cache.get(path)
    if hit is not None and (now - hit[0]) < _TTL_S:
        return hit[1]
    try:
        present = os.path.exists(path)
    except OSError:          # unreadable path must not be read as "safe to run"
        present = True
    _cache[path] = (now, present)
    return present


def paused() -> bool:
    """True when the operator has asked the run to stop at the next item boundary."""
    return _exists(PAUSE_FILE)


def writes_blocked() -> bool:
    """True when money must not move, even though reads may continue.

    PAUSE implies this: a run being stopped must not start a new post on its way
    out.
    """
    return _exists(NOWRITE_FILE) or paused()


def reason() -> Optional[str]:
    """A human-readable explanation for logs and hold records."""
    if _exists(PAUSE_FILE):
        return f"operator PAUSE ({PAUSE_FILE})"
    if _exists(NOWRITE_FILE):
        return f"operator STOP-WRITES ({NOWRITE_FILE})"
    return None


def clear_cache() -> None:
    """Tests only — drops the TTL cache so a flag change is seen immediately."""
    _cache.clear()
