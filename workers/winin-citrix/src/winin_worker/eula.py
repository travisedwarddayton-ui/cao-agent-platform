"""Conditional one-time Citrix Workspace EULA dismissal.

On first `wfica` launch on a fresh ICAClient profile, the client paints a
modal "Do you accept the EULA?" dialog BEFORE it connects to the published
IWCS app. Once accepted it persists in ``$HOME/.ICAClient`` and never
reappears — so this step must be CONDITIONAL: probe for the dialog, click
Accept only if it is actually present, and treat "not present" as a normal,
non-error outcome (already accepted, or wfica went straight to the session).

Observed signature (2026-07-04, icaclient 24.2.0.65, Xvfb :99):
  window name "Citrix Workspace", size 500x523, Accept button bottom-right,
  Cancel to its left. Detection is by name + small-dialog geometry; the Accept
  click is computed RELATIVE to the dialog's own geometry so it survives the
  dialog opening at a different position or a minor size change.

Import-light (stdlib only) and driver-injectable so it unit-tests without
Xvfb/xdotool.
"""

from __future__ import annotations

import logging
import subprocess
import time
from dataclasses import dataclass
from typing import Optional, Protocol, Sequence

log = logging.getLogger(__name__)

# ── EULA dialog signature ────────────────────────────────────────────────────
EULA_NAME_SUBSTR = "citrix workspace"   # WM_NAME of the dialog frame
EULA_W_RANGE = (400, 720)               # small dialog, NOT the full IWCS session
EULA_H_RANGE = (420, 720)
# Accept button position as a fraction of the dialog (bottom-right). Cancel sits
# to its left (~0.69), so 0.88 has a safe margin and won't hit Cancel.
ACCEPT_FX = 0.88
ACCEPT_FY = 0.935


@dataclass(frozen=True)
class Window:
    wid: str
    x: int
    y: int
    w: int
    h: int
    name: str


class WindowOps(Protocol):
    """Injectable seam over the display. Real impl shells out to xdotool;
    tests inject a fake."""
    def list_windows(self) -> Sequence[Window]: ...
    def click(self, x: int, y: int) -> None: ...


@dataclass(frozen=True)
class EulaResult:
    present: bool
    accepted: bool
    detail: str

    def as_dict(self) -> dict:
        return {"present": self.present, "accepted": self.accepted, "detail": self.detail}


# ── pure helpers ──────────────────────────────────────────────────────────────


def looks_like_eula(win: Window) -> bool:
    """True iff the window matches the Citrix EULA dialog signature (name +
    small-dialog geometry). Deliberately excludes the large IWCS session window
    and the tiny wfica helper windows."""
    if EULA_NAME_SUBSTR not in (win.name or "").lower():
        return False
    return (EULA_W_RANGE[0] <= win.w <= EULA_W_RANGE[1]
            and EULA_H_RANGE[0] <= win.h <= EULA_H_RANGE[1])


def find_eula(windows: Sequence[Window]) -> Optional[Window]:
    for w in windows:
        if looks_like_eula(w):
            return w
    return None


def accept_point(win: Window) -> tuple[int, int]:
    """Absolute (x, y) of the Accept button, computed from the dialog's own
    geometry so it tracks the dialog wherever it opens."""
    return (int(win.x + ACCEPT_FX * win.w), int(win.y + ACCEPT_FY * win.h))


# ── orchestration ─────────────────────────────────────────────────────────────


def dismiss_eula_if_present(
    ops: WindowOps,
    *,
    timeout: float = 20.0,
    poll: float = 1.0,
    sleep=time.sleep,
) -> EulaResult:
    """CONDITIONAL EULA dismissal. Poll up to ``timeout`` seconds for the Citrix
    EULA dialog. If it appears, click Accept (relative to its geometry) and
    return present+accepted. If it never appears, return present=False — a
    normal outcome (already accepted / straight to session), NOT an error.

    Never clicks anything but a positively-identified EULA dialog, so a spurious
    run on an already-accepted session is a safe no-op."""
    waited = 0.0
    while True:
        win = find_eula(ops.list_windows())
        if win is not None:
            x, y = accept_point(win)
            log.info("eula: dialog %s (%dx%d+%d+%d) — clicking Accept at (%d,%d)",
                     win.wid, win.w, win.h, win.x, win.y, x, y)
            ops.click(x, y)
            return EulaResult(True, True, f"accepted Citrix EULA at ({x},{y})")
        if waited >= timeout:
            return EulaResult(False, False, f"no EULA dialog within {timeout:.0f}s (already accepted or none)")
        sleep(poll)
        waited += poll


# ── real xdotool-backed WindowOps ─────────────────────────────────────────────


class XdotoolWindowOps:
    """Production WindowOps: enumerate Citrix windows on the Xvfb display."""

    def __init__(self, display: str = ":99"):
        self.display = display

    def _run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["xdotool", *args],
            capture_output=True, text=True,
            env={"DISPLAY": self.display, "PATH": "/usr/bin:/bin"},
        )

    def list_windows(self) -> list[Window]:
        # Narrow to Citrix-named windows (regex, case-insensitive-ish).
        r = self._run("search", "--onlyvisible", "--name", "[Cc]itrix")
        wins: list[Window] = []
        for wid in r.stdout.split():
            g = self._run("getwindowgeometry", "--shell", wid).stdout
            d: dict[str, str] = {}
            for line in g.splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    d[k.strip()] = v.strip()
            name = self._run("getwindowname", wid).stdout.strip()
            try:
                wins.append(Window(wid, int(d.get("X", 0)), int(d.get("Y", 0)),
                                   int(d.get("WIDTH", 0)), int(d.get("HEIGHT", 0)), name))
            except ValueError:  # pragma: no cover - malformed geometry
                continue
        return wins

    def click(self, x: int, y: int) -> None:
        self._run("mousemove", str(x), str(y))
        time.sleep(0.2)
        self._run("click", "1")
