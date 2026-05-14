"""XvfbPage — quacks like a Playwright Page for VisionAgent.

The Citrix Workspace App for Linux can only render into an X display,
not directly into a Playwright browser. We run Xvfb on :99 and use this
shim so the existing VisionAgent.run() (which expects a Playwright Page)
can drive the Xvfb display unchanged.

Interface covered (the 6 surface points VisionAgent touches):

    page.screenshot(full_page=False) -> bytes
    page.mouse.click(x, y)           -> None
    page.keyboard.type(text, delay)  -> None
    page.keyboard.press(key)         -> None
    page.wait_for_timeout(ms)        -> None
    page.viewport_size               -> {"width": int, "height": int}

Backend: `import` (ImageMagick) for screenshots, `xdotool` for input.
Both are stock Debian packages installed alongside Xvfb on the VM.

Coordinate space is ROOT-display pixels — same convention VisionAgent
uses for Playwright (viewport pixels). The Xvfb root display is the
"viewport" for our purposes.
"""
from __future__ import annotations

import logging
import os
import subprocess
import time
from typing import Optional

log = logging.getLogger(__name__)


class XvfbInputError(RuntimeError):
    """Raised when xdotool/import subprocess fails."""


class _Mouse:
    """Minimal Playwright-style page.mouse surface."""

    def __init__(self, display: str) -> None:
        self.display = display

    def click(self, x: int, y: int, *, button: str = "left") -> None:
        button_n = {"left": 1, "middle": 2, "right": 3}.get(button, 1)
        # mousemove + click as two separate calls is more reliable than
        # `xdotool click` alone (which clicks wherever the cursor happens
        # to be). The --sync flag waits for the X server to ack the move.
        _xdo(self.display, ["mousemove", "--sync", str(x), str(y)])
        # 30ms settle so the GUI registers focus + hover state before click
        time.sleep(0.03)
        _xdo(self.display, ["click", str(button_n)])

    def move(self, x: int, y: int) -> None:
        _xdo(self.display, ["mousemove", "--sync", str(x), str(y)])


class _Keyboard:
    """Minimal Playwright-style page.keyboard surface."""

    def __init__(self, display: str) -> None:
        self.display = display

    def type(self, text: str, *, delay: int = 20) -> None:
        # xdotool `type` accepts a delay per character in ms. Playwright's
        # default is 0 but VisionAgent passes 20ms to avoid losing keys
        # on slow apps; honor that.
        delay = max(0, int(delay))
        _xdo(self.display, ["type", "--delay", str(delay), "--", text])

    def press(self, key: str) -> None:
        # xdotool key names: "Return", "Tab", "BackSpace", "Escape",
        # "ctrl+a", "shift+Tab" etc. Playwright's vocab is mostly the
        # same; common ones map 1:1. Caller is responsible for using
        # X11 keysym names (which is what the vision-agent system prompt
        # documents anyway).
        _xdo(self.display, ["key", key])


class XvfbPage:
    """A Playwright-Page-shaped wrapper around an Xvfb display.

    The vision agent's tool-execution methods only touch the six surface
    points above; this class implements all of them via xdotool +
    ImageMagick (`import`).

    Args:
        display: X display string, e.g. ":99". Must already be running
            (we start Xvfb as a systemd unit; this class never starts it).
        viewport: (width, height). Should match the Xvfb -screen size
            so click coordinates from the vision agent land on the right
            pixels. Default (1920, 1080) matches the xvfb.service unit.
        screenshot_format: "png" only. We always return PNG bytes.
    """

    def __init__(
        self,
        display: str = ":99",
        viewport: tuple[int, int] = (1920, 1080),
    ) -> None:
        self.display = display
        self.viewport_size = {"width": viewport[0], "height": viewport[1]}
        self.mouse = _Mouse(display)
        self.keyboard = _Keyboard(display)
        # Sanity check: display must actually be running.
        self._assert_display_alive()

    # ── Playwright Page interface ────────────────────────────────────────────

    def screenshot(self, *, full_page: bool = False) -> bytes:
        """Capture the root window as a PNG.

        full_page is accepted for API compatibility but ignored — on an X
        display, the root window IS the full page.
        """
        # `import` writes PNG to stdout when given path `png:-`. We pin
        # the display via -display rather than env so a stray DISPLAY
        # in the parent process doesn't redirect us.
        r = subprocess.run(
            ["import", "-display", self.display, "-window", "root", "png:-"],
            capture_output=True,
            timeout=15,
        )
        if r.returncode != 0:
            raise XvfbInputError(
                f"import screenshot failed (rc={r.returncode}): "
                f"{r.stderr[:400].decode('utf-8', errors='replace')}"
            )
        if not r.stdout:
            raise XvfbInputError("import returned empty PNG bytes")
        return r.stdout

    def wait_for_timeout(self, ms: int) -> None:
        """Sleep `ms` milliseconds. Matches Playwright's name + units."""
        time.sleep(max(0.001, ms / 1000.0))

    # ── Convenience extras (not used by VisionAgent — useful for tests) ──────

    def url(self) -> str:
        """The "url" of an Xvfb display is meaningless; return a marker.
        Provided so log lines that mention page.url don't crash on us."""
        return f"xvfb://{self.display}"

    def list_windows(self) -> list[str]:
        """Return the top-level window names on the display.
        Used to detect when a published Citrix app has finished launching."""
        r = subprocess.run(
            ["xwininfo", "-display", self.display, "-tree", "-root"],
            capture_output=True, text=True, timeout=10,
        )
        if r.returncode != 0:
            return []
        out = []
        for line in r.stdout.splitlines():
            line = line.strip()
            # xwininfo lists each child as: 0xXXX "Window Title": ("instance" "class") ...
            if line.startswith("0x") and '"' in line:
                # Extract the quoted title (first quoted segment)
                start = line.find('"') + 1
                end   = line.find('"', start)
                if end > start:
                    out.append(line[start:end])
        return out

    # ── internals ────────────────────────────────────────────────────────────

    def _assert_display_alive(self) -> None:
        r = subprocess.run(
            ["xdpyinfo", "-display", self.display],
            capture_output=True, timeout=5,
        )
        if r.returncode != 0:
            raise XvfbInputError(
                f"X display {self.display!r} is not reachable. "
                f"Is xvfb.service running? "
                f"({r.stderr[:200].decode('utf-8', errors='replace')})"
            )


# ── xdotool helper ──────────────────────────────────────────────────────────

def _xdo(display: str, args: list[str], *, timeout: int = 30) -> None:
    """Run `xdotool` against the given display. Raise on non-zero rc."""
    env = os.environ.copy()
    env["DISPLAY"] = display
    r = subprocess.run(
        ["xdotool"] + args,
        env=env, capture_output=True, timeout=timeout,
    )
    if r.returncode != 0:
        raise XvfbInputError(
            f"xdotool {args[0]} failed (rc={r.returncode}): "
            f"{r.stderr[:400].decode('utf-8', errors='replace')}"
        )
