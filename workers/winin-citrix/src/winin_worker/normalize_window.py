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
    alerts_dismissed: int = 0


def _xdo(display: str, args: list[str], *, timeout: int = 15) -> str:
    r = subprocess.run(["xdotool", *args], capture_output=True, text=True,
                       env={**os.environ, "DISPLAY": display}, timeout=timeout)
    return (r.stdout or "").strip()


# Signatures that identify the published IWCS Chrome window, in order of
# confidence. The title is NOT stable: IWCS pages normally render
# "Integrated Wallet :: <page>", but when a page does not set a <title> Chrome
# falls back to the bare URL — observed live 2026-07-27 as
# "10.101.114.34:8080/iwcs/jsps/cs/profile/details.faces - Google". With only the
# title signature, _window_id returned None, normalize refused ("IWCS window not
# found"), and EVERY queue item failed closed to needs_review — a healthy session
# reading as a dead one. The URL path is the same window by another name.
_WINDOW_SIGNATURES = (
    f"{WINDOW_NAME} ::",     # "Integrated Wallet ::" — the normal page title
    r"/iwcs/jsps/",          # title fell back to the URL
    r"iwcs/",                # any IWCS URL shape
)


def _window_id(display: str) -> Optional[str]:
    """The published IWCS window id, or None. Tries each signature in turn so a
    title-less page cannot make a live window invisible to the RPA."""
    for sig in _WINDOW_SIGNATURES:
        out = _xdo(display, ["search", "--name", sig])
        if out and out.splitlines():
            wid = out.splitlines()[0].strip()
            if sig != _WINDOW_SIGNATURES[0]:
                log.info("normalize: IWCS window matched by fallback signature %r "
                         "(title did not carry '%s ::')", sig, WINDOW_NAME)
            return wid
    return None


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


def _alert_present(display: str) -> bool:
    """True iff a Chrome JavaScript ``alert()`` dialog is currently up.

    Why this matters (proven 2026-07-22)
    ------------------------------------
    IWCS pops a native Chrome dialog "``<origin>`` says / Please specify at least
    one search criteria" whenever Search is clicked with every field empty (which
    happens when a phone fails to land in the Mobile-phone box). That dialog is
    MODAL: it dims the whole page and blocks all interaction. Nothing dismissed it,
    so once it appeared EVERY subsequent lookup fail-closed at "OCR anchor 'Mobile
    phone' not found" — the entire deposit queue froze behind one dialog.

    Detection is the "``<origin>`` says" header Chrome paints atop every JS
    alert(); the OK button's white-on-blue label does NOT OCR reliably, so we do
    NOT try to locate it — dismissal is by keyboard (see dismiss_blocking_alerts).
    """
    try:
        from .field_locator import _tokens_from_screenshot
    except Exception:
        return False
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        path = fh.name
    try:
        subprocess.run(["import", "-window", "root", path],
                       capture_output=True, env={**os.environ, "DISPLAY": display}, timeout=20)
        toks = _tokens_from_screenshot(path)
    except Exception:
        return False
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    return any(t.text.strip().lower().rstrip(".") == "says" and t.cy < 260 for t in toks)


def dismiss_blocking_alerts(display: str, max_rounds: int = 4) -> int:
    """Dismiss any stuck Chrome JS alert() dialog(s). Returns how many were
    cleared. A no-op (returns 0) on a clean screen, so it is safe to call on
    every bring-up / before every lookup.

    Dismissal method (proven live 2026-07-22): activate the IWCS window, then send
    Return to the FOCUSED dialog (``key --clearmodifiers Return``, NOT
    ``key --window`` which targets the page and does not reach the dialog). Enter
    accepts the alert's default OK button. Escape is sent as a belt-and-braces
    fallback for confirm()-style dialogs.
    """
    cleared = 0
    for _ in range(max_rounds):
        if not _alert_present(display):
            break
        wid = _window_id(display)
        if wid:
            _xdo(display, ["windowactivate", "--sync", wid])
        _xdo(display, ["key", "--clearmodifiers", "Return"])
        _xdo(display, ["sleep", "1"])
        if _alert_present(display):
            # Some dialogs default-focus Cancel; Escape closes those too.
            _xdo(display, ["key", "--clearmodifiers", "Escape"])
            _xdo(display, ["sleep", "1"])
        cleared += 1
        log.warning("normalize_window: dismissed a stuck JS alert() via keyboard")
    return cleared


def _dismiss_save_password_bubble(display: str) -> bool:
    """Dismiss Chrome's "Save password?" bubble if it is up. It appears after the
    login submit, steals keyboard focus, and covers the top-right compliance
    banner. Escape closes it without saving. No-op when absent. Returns True if a
    bubble was detected."""
    try:
        from .field_locator import _tokens_from_screenshot
    except Exception:
        return False
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        path = fh.name
    try:
        subprocess.run(["import", "-window", "root", path],
                       capture_output=True, env={**os.environ, "DISPLAY": display}, timeout=20)
        toks = _tokens_from_screenshot(path)
    except Exception:
        return False
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    # Signature: Chrome paints "Save password?" top-right (cy < 260, cx > 1200).
    present = any(t.text.strip().lower().rstrip("?") == "password"
                  and t.cy < 260 and t.cx > 1200 for t in toks)
    if not present:
        return False
    # Escape does NOT reliably close Chrome's save-password bubble (proven
    # 2026-07-23: the log said "dismissed (Esc)" yet the bubble stayed up and
    # kept intercepting the next click -> "click did not land on Balance
    # history"). Click the "Never" button (OCR-located, top-right of the bubble),
    # which definitively dismisses it without saving; fall back to "thanks"
    # ("No thanks"), then Esc as a last resort.
    for label in ("never", "thanks"):
        btn = [t for t in toks
               if t.text.strip().lower().strip(".,!") == label
               and t.cy < 440 and t.cx > 1200]
        if btn:
            b = btn[0]
            _xdo(display, ["mousemove", str(int(b.cx)), str(int(b.cy)), "click", "1"])
            _xdo(display, ["sleep", "1"])
            log.warning("normalize_window: dismissed Chrome 'Save password?' bubble (clicked %s)", label)
            return True
    _xdo(display, ["key", "--clearmodifiers", "Escape"])
    _xdo(display, ["sleep", "1"])
    log.warning("normalize_window: dismissed Chrome 'Save password?' bubble (Esc fallback)")
    return True


def normalize(display: str = ":99") -> NormalizeResult:
    """Maximize the IWCS window to the census size, clear any stuck JS alert
    dialog, and dismiss the Chrome nag banner. Idempotent: a clean, already
    1920x1080 window is left as-is.
    """
    wid = _window_id(display)
    if not wid:
        return NormalizeResult(False, False, False, 0, 0, "IWCS window not found")

    # Focus the window so keystrokes land in the page's inputs. The Chrome
    # "Save password?" bubble that pops after login STEALS focus, so the phone
    # typed into nowhere and the search "landed on search" with no result
    # (proven 2026-07-22). Activate first, then dismiss that bubble (Esc) so it
    # neither steals focus nor covers the compliance banner.
    _xdo(display, ["windowactivate", "--sync", wid])
    _dismiss_save_password_bubble(display)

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

    # Clear a stuck JS alert() BEFORE reading the page — while it is up it dims
    # the whole console and every OCR anchor read (banner, form, name) fails.
    alerts_dismissed = dismiss_blocking_alerts(display)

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
        alerts_dismissed=alerts_dismissed,
    )


if __name__ == "__main__":
    import json
    r = normalize(os.environ.get("WININ_DISPLAY", ":99"))
    print(json.dumps(r.__dict__))
