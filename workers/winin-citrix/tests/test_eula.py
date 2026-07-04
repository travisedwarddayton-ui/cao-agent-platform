"""Tests for the conditional Citrix EULA dismissal (eula.py).

Driver-injectable: a FakeWindowOps stands in for xdotool, so we exercise
detection + the relative Accept-click + the CONDITIONAL contract (absent =
no-op success) with no Xvfb, no display, no wfica.
"""

from __future__ import annotations

import pytest

from winin_worker.eula import (
    Window,
    looks_like_eula,
    find_eula,
    accept_point,
    dismiss_eula_if_present,
)

# The dialog exactly as observed 2026-07-04.
EULA = Window("0x400014", 710, 278, 500, 523, "Citrix Workspace")
# Windows that must NOT be mistaken for the EULA.
WFICA_SMALL = Window("0x400003", 0, 0, 200, 150, "wfica")
WFICA_DOT = Window("0x400001", 10, 10, 10, 10, "wfica")
IWCS_SESSION = Window("0x500000", 0, 0, 1280, 1024, "Citrix Workspace")   # large session
DECOY_DIALOG = Window("0x900000", 700, 300, 500, 520, "Some Other App")   # right size, wrong app


class FakeWindowOps:
    def __init__(self, frames):
        # frames: list of window-lists, returned one per list_windows() call
        self._frames = list(frames)
        self.clicks: list[tuple[int, int]] = []
        self.list_calls = 0

    def list_windows(self):
        self.list_calls += 1
        idx = min(self.list_calls - 1, len(self._frames) - 1)
        return self._frames[idx]

    def click(self, x, y):
        self.clicks.append((x, y))


def no_sleep(_):
    pass


# ── detection ────────────────────────────────────────────────────────────────


def test_looks_like_eula_matches_signature():
    assert looks_like_eula(EULA) is True


@pytest.mark.parametrize("win", [WFICA_SMALL, WFICA_DOT, IWCS_SESSION, DECOY_DIALOG])
def test_looks_like_eula_rejects_non_eula(win):
    assert looks_like_eula(win) is False


def test_find_eula_ignores_session_and_helpers():
    assert find_eula([WFICA_SMALL, IWCS_SESSION, WFICA_DOT]) is None
    assert find_eula([WFICA_SMALL, EULA, IWCS_SESSION]).wid == EULA.wid


def test_accept_point_is_bottom_right_and_clear_of_cancel():
    x, y = accept_point(EULA)
    # bottom-right of the 500x523 dialog at (710,278)
    assert x == 710 + int(0.88 * 500)      # 1150
    assert y == 278 + int(0.935 * 523)     # ~767
    # Cancel sits near fx≈0.69 → our Accept x must be well to the right of it
    cancel_x = 710 + int(0.69 * 500)
    assert x - cancel_x >= 80


# ── conditional orchestration ────────────────────────────────────────────────


def test_present_first_frame_clicks_accept_once():
    ops = FakeWindowOps([[WFICA_SMALL, EULA]])
    r = dismiss_eula_if_present(ops, timeout=5, poll=1, sleep=no_sleep)
    assert r.present and r.accepted
    assert ops.clicks == [accept_point(EULA)]      # exactly one click, at Accept


def test_absent_is_noop_success_not_error():
    ops = FakeWindowOps([[WFICA_SMALL, IWCS_SESSION]])
    r = dismiss_eula_if_present(ops, timeout=3, poll=1, sleep=no_sleep)
    assert r.present is False
    assert r.accepted is False
    assert ops.clicks == []                        # never clicked anything
    assert "no EULA" in r.detail


def test_appears_after_a_few_polls():
    # first two polls: no EULA (still connecting); third: dialog appears
    ops = FakeWindowOps([
        [WFICA_SMALL],
        [WFICA_SMALL],
        [WFICA_SMALL, EULA],
    ])
    r = dismiss_eula_if_present(ops, timeout=10, poll=1, sleep=no_sleep)
    assert r.present and r.accepted
    assert ops.clicks == [accept_point(EULA)]
    assert ops.list_calls == 3


def test_never_appears_within_timeout_stops_polling():
    ops = FakeWindowOps([[WFICA_SMALL]])
    r = dismiss_eula_if_present(ops, timeout=3, poll=1, sleep=no_sleep)
    assert not r.present and not r.accepted
    # polled timeout/poll + 1 times, then gave up — no infinite loop
    assert ops.list_calls == 4


def test_decoy_same_size_wrong_app_not_accepted():
    ops = FakeWindowOps([[DECOY_DIALOG]])
    r = dismiss_eula_if_present(ops, timeout=2, poll=1, sleep=no_sleep)
    assert not r.accepted and ops.clicks == []
