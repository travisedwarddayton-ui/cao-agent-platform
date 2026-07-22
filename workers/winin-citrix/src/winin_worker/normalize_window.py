"""Make the live IWCS window match the atlas census layout before any RPA runs.

Why this exists (proven 2026-07-22)
===================================
Every coordinate and region rect in `winin_ui_atlas` / `iwcs-coords.json` was
captured from the 2026-07-05 census: a **maximized 1920x1080** published-Chrome
window with **no Chrome banners**. Dry runs passed because they ran against
those frozen frames. The first live session did NOT match them, in two exact,
measured ways:

1. **Window not maximized.** The live published-Chrome window came up at
   931x1053, so the page reflowed into half the width — the right-hand header
   column that the census has at x≈1575 rendered at x≈795. This is the
   horizontal break.
2. **Chrome "set as default" nag banner.** Present live, absent in the census,
   ~56px tall — it pushes the whole page down. This is the vertical break.

After maximizing to 1920x1080 AND dismissing the banner, the live page matched
the census to within 1px on every left-anchored structural anchor (nav bar,
page heading): dx=+1, dy=0. So the atlas coordinates are correct and need no
rebuild — the live window just has to be normalized to the census layout first.

This module does that normalization, idempotently, and is the first thing the
session bring-up runs after the console renders.
"""

from __future__ import annotations

import logging
import os
import subprocess
import tempfile
from dataclasses import dataclass
from typing import Optional

log = logging.getLogger(__name__)

TARGET_W = int(os.environ.get("WININ_WINDOW_W", "1920"))
TARGET_H = int(os.environ.get("WININ_WINDOW_H", "1080"))
WINDOW_NAME = os.environ.get("WININ_WINDOW_NAME", "Integrated Wallet")


@dataclass
class NormalizeResult:
    ok: bool
    maximized: bool
    banner_dismissed: bool
    width: int
    height: int
    reason: str = ""


def _xdo(display: str, args: list[str], *, timeout: int = 15) -> str:
    r = subprocess.run(["xdotool", *args], capture_output=True, text=True,
                       env={**os.environ, "DISPLAY": display}, timeout=timeout)
    return (r.stdout or "").strip()


def _window_id(display: str) -> Optional[str]:
    out = _xdo(display, ["search", "--name", f"{WINDOW_NAME} ::"])
    return out.splitlines()[0].strip() if out else None


def _geometry(display: str, wid: str) -> tuple[int, int]:
    out = _xdo(display, ["getwindowgeometry", wid])
    w = h = 0
    for line in out.splitlines():
        line = line.strip()
        if line.startswith("Geometry:"):
            wh = line.split(":", 1)[1].strip()
            try:
                w, h = (int(n) for n in wh.split("x"))
            except ValueError:
                pass
    return w, h


def _banner_dismiss_target(display: str) -> Optional[tuple[int, int]]:
    """If the Chrome default-browser banner is up, return the (x,y) of its
    close 'x'. The banner text sits ~y115 and its close control is right-aligned
    a fixed inset from the window's right edge. Returns None when no banner is
    detected, so a normal session is a no-op."""
    try:
        from .field_locator import _tokens_from_screenshot
    except Exception:
        return None
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        path = fh.name
    try:
        subprocess.run(["import", "-window", "root", path],
                       capture_output=True, env={**os.environ, "DISPLAY": display}, timeout=20)
        toks = _tokens_from_screenshot(path)
    except Exception:
        return None
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    # The banner is present iff we see its signature text near the top.
    banner = [t for t in toks
              if t.text.strip().lower() in ("default", "browser") and t.cy < 170]
    if not banner:
        return None
    y = sum(t.cy for t in banner) // len(banner)
    # Close 'x' is inset from the right edge of the maximized window.
    return (TARGET_W - 36, y)


def normalize(display: str = ":99") -> NormalizeResult:
    """Maximize the IWCS window to the census size and dismiss the Chrome nag
    banner. Idempotent: a window already 1920x1080 with no banner is left as-is.
    """
    wid = _window_id(display)
    if not wid:
        return NormalizeResult(False, False, False, 0, 0, "IWCS window not found")

    w, h = _geometry(display, wid)
    maximized = False
    if (w, h) != (TARGET_W, TARGET_H):
        ow, oh = w, h   # capture the pre-resize size before it's overwritten
        _xdo(display, ["windowmove", wid, "0", "0"])
        _xdo(display, ["windowsize", wid, str(TARGET_W), str(TARGET_H)])
        _xdo(display, ["sleep", "1"])
        w, h = _geometry(display, wid)
        maximized = (w, h) == (TARGET_W, TARGET_H)
        log.info("normalize_window: resized to %dx%d (was %dx%d)", w, h, ow, oh)

    banner_dismissed = False
    target = _banner_dismiss_target(display)
    if target is not None:
        _xdo(display, ["mousemove", str(target[0]), str(target[1]), "click", "1"])
        _xdo(display, ["sleep", "1"])
        banner_dismissed = _banner_dismiss_target(display) is None
        log.info("normalize_window: banner dismiss clicked at %s (gone=%s)",
                 target, banner_dismissed)

    ok = (w, h) == (TARGET_W, TARGET_H)
    return NormalizeResult(
        ok=ok, maximized=maximized or ok, banner_dismissed=banner_dismissed,
        width=w, height=h,
        reason="" if ok else f"window is {w}x{h}, expected {TARGET_W}x{TARGET_H}",
    )


if __name__ == "__main__":
    import json
    r = normalize(os.environ.get("WININ_DISPLAY", ":99"))
    print(json.dumps(r.__dict__))
