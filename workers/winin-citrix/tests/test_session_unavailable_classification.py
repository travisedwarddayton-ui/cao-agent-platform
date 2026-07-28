"""A dead Citrix session is an OUTAGE, not a verdict about a deposit.

THE BUG THIS PINS (2026-07-28, 22:36 CEST and again at 22:39, and at 03:11-03:34,
and at 19:39):

    wfica died at 22:28. The 3-minute reconcile cron read a 53-second-old GREEN
    monitor snapshot, passed its warmth gate, and drove an EMPTY display. For each
    of four deposits, classify_screen() saw no 'Integrated Wallet' window and
    returned None, the search graph refused, and the reader reported
    found=False. route_after_select read that as "customer not resolved", routed
    to hold_for_review, and wrote a durable operator-facing refusal against a
    deposit nobody had looked at.

    Worse, `needs_review` takes the `else: consec_err = 0` branch in
    drain_full_queue, so `stop_after_session_errors` — the breaker NAMED for a
    dead session — could never fire. The run exited rc=0 with a valid SUMMARY,
    the heartbeat said ran=true, and it did it again three minutes later.

The properties below are the fix, stated as behaviour:

  1. the search graph NAMES a missing session rather than blaming the page,
  2. the reader carries that fact to its caller,
  3. the router treats it as infrastructure (outcome 'error'), never as a
     customer verdict, and writes no hold,
  4. the drain stops on the FIRST one — a session outage is not per-item,
  5. a genuine unresolvable customer still holds, exactly as before.

No IWCS, no display, no money: every boundary here is an injected fake.
"""
from types import SimpleNamespace

from winin_worker.search_subgraph import (
    assert_on_search_page, session_present, live_session_ready, normalize_layout,
)
from winin_worker.reconcile_reader import IwcsDepositReader
from winin_worker.deposit_pipeline import (
    route_after_select, finalize, pipeline_read, run_pipeline_once,
)
from winin_worker.reconcile_run import drain_full_queue


# ─── fakes ───────────────────────────────────────────────────────────────────


class FakePage:
    """Only what the gate touches: a window list and a mouse that counts clicks."""

    def __init__(self, titles):
        self.titles = list(titles)
        self.clicks = 0
        self.mouse = self

    def list_windows(self):
        return list(self.titles)

    def click(self, x, y):
        self.clicks += 1

    def wait_for_timeout(self, ms):
        pass


class FakeGraph:
    def __init__(self, ret):
        self.ret = ret
        self.seen = []

    def invoke(self, s):
        self.seen.append(s)
        return dict(self.ret)


class RecordingHoldStore:
    def __init__(self):
        self.records = []
        self.cleared = []

    def record(self, **kw):
        self.records.append(kw)

    def clear(self, message_id):
        self.cleared.append(message_id)


IWCS_DETAILS = ["Integrated Wallet :: Customer details - Google Chrome"]
DEAD_DISPLAY = []                      # what :99 looked like at 22:36
CHROME_ONLY  = ["Google Chrome", "Citrix Workspace", "Wfica_Splash"]


# ─── 1. the search graph names the session, not the page ─────────────────────


def test_session_present_reads_the_iwcs_marker_not_the_screen_name():
    assert session_present(IWCS_DETAILS) is True
    assert session_present(DEAD_DISPLAY) is False
    # a Citrix client mid-launch is NOT a session: the app window is what counts
    assert session_present(CHROME_ONLY) is False


def test_assert_on_search_page_flags_a_missing_session():
    page = FakePage(DEAD_DISPLAY)
    out = assert_on_search_page({"page": page, "coords": {}})
    assert out.get("session_unavailable") is True
    assert "session" in (out.get("error") or "").lower()
    # and it does NOT flail at a display with nothing on it
    assert page.clicks == 0


def test_assert_on_search_page_still_self_navigates_when_the_session_is_alive():
    # Session up, wrong screen: the 2026-07-23 ✕-then-Search-nav recovery must
    # still run, and this must NOT be reported as an outage.
    page = FakePage(IWCS_DETAILS)
    out = assert_on_search_page({"page": page, "coords": {}})
    assert not out.get("session_unavailable")
    assert page.clicks > 0


# ─── 1a2. the ENTRY node sees the outage first, and must name it ─────────────
#
# normalize_layout is the entry point of the search graph, two nodes upstream of
# assert_on_search_page, and normalize() returns ok=False for BOTH "the window is
# the wrong size" and "there is no window". Counted by distinct failing run over
# 2026-07-28: 94 runs died here with "IWCS window not found" against 27 that got
# as far as assert_on_search_page — so naming the outage only at the later gate
# left 78% of outage-caused holds still being written against deposits.


def _normalize_returning(reason: str):
    return lambda _disp: SimpleNamespace(ok=False, reason=reason, width=0, height=0,
                                         banner_dismissed=False)


def test_normalize_layout_names_a_missing_session(monkeypatch):
    import winin_worker.normalize_window as nw
    monkeypatch.setattr(nw, "normalize", _normalize_returning("IWCS window not found"))
    out = normalize_layout({"page": FakePage(DEAD_DISPLAY)})
    assert out.get("session_unavailable") is True
    assert "session" in (out.get("error") or "").lower()


def test_normalize_layout_still_refuses_a_mis_sized_window(monkeypatch):
    # REGRESSION: a live session at the wrong resolution is a real layout refusal
    # (a 931-wide window put the customer name where the reader found nothing,
    # 2026-07-22). It must NOT be reclassified as an outage.
    import winin_worker.normalize_window as nw
    monkeypatch.setattr(nw, "normalize",
                        _normalize_returning("window is 931x1053, expected 1920x1080"))
    out = normalize_layout({"page": FakePage(IWCS_DETAILS)})
    assert not out.get("session_unavailable")
    assert "census resolution" in (out.get("error") or "")


# ─── 1b. the batch preflight: ask ONCE, before consuming anything ────────────


class ExplodingPage:
    def list_windows(self):
        raise RuntimeError("X display ':99' is not reachable")


def test_preflight_ready_only_when_the_app_is_actually_up():
    assert live_session_ready(FakePage(IWCS_DETAILS)) == (True, IWCS_DETAILS)


def test_preflight_not_ready_on_an_empty_display():
    ready, titles = live_session_ready(FakePage(DEAD_DISPLAY))
    assert ready is False and titles == []


def test_preflight_not_ready_while_the_client_is_still_launching():
    # 22:30-22:35 on 2026-07-28: Citrix up, app not painted yet. Driving here is
    # what produced the 'visible screen is None' burst.
    ready, _ = live_session_ready(FakePage(CHROME_ONLY))
    assert ready is False


def test_preflight_survives_a_display_that_cannot_be_constructed_or_read():
    # XvfbPage asserts the display in its CONSTRUCTOR, so the runner may hold
    # None. Neither that nor a raising list_windows may take the mirror phase
    # down with it — the mirror needs no display and still reconciles.
    assert live_session_ready(None) == (False, [])
    assert live_session_ready(ExplodingPage()) == (False, [])


# ─── 1c. a live session on the wrong screen takes the LABELLED route ─────────


def test_details_page_prefers_the_labelled_route_over_blind_clicks(monkeypatch):
    """run-beb85c9626b6, 2026-07-28 23:06. Session up, screen 'details', and the
    capture shows _SEARCH_NAV opening the 'Search' DROPDOWN — 'Customer search'
    rendered and never clicked, so the page never moved and the deposit was held.
    The atlas-anchored "Back to search page" button is the route that works."""
    page = FakePage(IWCS_DETAILS)

    def fake_ensure_page(p, want, **kw):
        assert want == "search"
        p.titles = ["Integrated Wallet :: Customer search - Google Chrome"]
        return object()

    import winin_worker.page_state as ps
    monkeypatch.setattr(ps, "ensure_page", fake_ensure_page)

    out = assert_on_search_page({"page": page, "coords": {}})
    assert out.get("error") is None                 # landed on search
    assert page.clicks == 0                         # the blind route never ran


def test_blind_click_route_survives_as_the_fallback(monkeypatch):
    # If the labelled route cannot land it, today's behaviour is unchanged —
    # a fix that removed the fallback would be a regression, not an improvement.
    page = FakePage(IWCS_DETAILS)

    def boom(p, want, **kw):
        raise RuntimeError("no action row found")

    import winin_worker.page_state as ps
    monkeypatch.setattr(ps, "ensure_page", boom)

    out = assert_on_search_page({"page": page, "coords": {}})
    assert page.clicks == 2                          # ✕ then Search-nav, as before
    assert "could not reach the Customer search page" in (out.get("error") or "")
    assert not out.get("session_unavailable")        # a live session is NOT an outage


# ─── 2. the reader carries the fact ──────────────────────────────────────────


def test_reader_carries_session_unavailable_to_its_caller():
    search = FakeGraph({"found": False, "session_unavailable": True,
                        "error": "session: no IWCS window on the display"})
    reader = IwcsDepositReader(page=object(), search_graph=search,
                               scrape_graph=FakeGraph({}), candidate_source=lambda ph: [])
    r = reader.read_customer("7871111111")
    assert r["found"] is False
    assert r["session_unavailable"] is True


def test_reader_reports_a_real_lookup_miss_as_a_lookup_miss():
    search = FakeGraph({"found": False, "error": "no customer matched 7871111111"})
    reader = IwcsDepositReader(page=object(), search_graph=search,
                               scrape_graph=FakeGraph({}), candidate_source=lambda ph: [])
    r = reader.read_customer("7871111111")
    assert r["found"] is False
    assert not r.get("session_unavailable")


# ─── 3. the router calls it infrastructure, and writes no refusal ────────────


class _Reader:
    def __init__(self, ret):
        self.ret = ret

    def read_customer(self, phone, expected_name=None):
        return dict(self.ret)


def _state(**kw):
    st = {"phone": "7871111111", "amount_cents": 2000, "message_id": "m1",
          "received_at": "2026-07-28T20:00:00Z"}
    st.update(kw)
    return st


def test_session_outage_is_an_error_not_a_customer_verdict():
    holds = RecordingHoldStore()
    st = _state(hold_store=holds,
                reader=_Reader({"found": False, "candidates": [],
                                "session_unavailable": True,
                                "reason": "session: no IWCS window on the display"}))
    st = pipeline_read(st)
    assert st.get("session_unavailable") is True          # carried into pipeline state
    assert route_after_select(st) == "finalize"           # NOT hold_for_review
    st = finalize(st)
    assert st["outcome"] == "error"                       # the breaker can count this
    assert holds.records == []                            # no false refusal on the deposit


def test_customer_genuinely_not_resolved_still_holds():
    # REGRESSION. The session is alive; this customer really did not resolve.
    # That is a verdict about the deposit and must stay visible to the operator.
    holds = RecordingHoldStore()
    st = _state(hold_store=holds,
                reader=_Reader({"found": False, "candidates": [],
                                "reason": "no customer matched 7871111111"}))
    st = pipeline_read(st)
    assert not st.get("session_unavailable")
    assert route_after_select(st) == "hold_for_review"
    st = run_pipeline_once(_state(hold_store=holds, reader=_Reader(
        {"found": False, "candidates": [], "reason": "no customer matched 7871111111"})))
    assert st["outcome"] == "needs_review"
    assert len(holds.records) == 1
    assert "NOT RESOLVED" in holds.records[0]["reason"]


# ─── 4. the drain stops on the first one ─────────────────────────────────────


def _row(mid, phone, amount):
    return {"message_id": mid, "phone": phone, "amount_cents": amount * 100,
            "received_at": "2026-07-28T20:00:00Z", "reconciled": False}


class FakeEmailStore:
    def __init__(self, rows):
        self.rows = [dict(r) for r in rows]
        self.list_calls = 0

    def list_outstanding(self, **kw):
        self.list_calls += 1
        return [dict(r) for r in self.rows if not r.get("reconciled")]

    def mark_reconciled(self, mid, ref):
        for r in self.rows:
            if r["message_id"] == mid:
                r["reconciled"] = True


def test_drain_stops_on_the_first_session_outage():
    # THE 22:36 SCENARIO. Four deposits were burned; the breaker never fired
    # because every one of them came back 'needs_review'.
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(10)]
    es = FakeEmailStore(rows)
    attempted = []

    def invoke(item):
        attempted.append(item["message_id"])
        return {"outcome": "error", "session_unavailable": True,
                "error": "pipeline: IWCS session unavailable"}

    summary, _ = drain_full_queue(es, invoke, chunk=25)
    assert summary["stopped_early"] and summary["stop_reason"] == "session_unavailable"
    assert len(attempted) == 1                 # ONE probe, then stop — not 4, not 10
    assert summary["total"] == 1


def test_drain_still_works_through_ordinary_holds():
    # REGRESSION for test_drain_attempts_held_items_once_and_terminates: a real
    # hold is not an outage and must not stop the drain.
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(3)]
    es = FakeEmailStore(rows)
    summary, _ = drain_full_queue(es, lambda item: {"outcome": "needs_review"}, chunk=25)
    assert summary["total"] == 3 and summary["needs_review"] == 3
    assert not summary["stopped_early"]
