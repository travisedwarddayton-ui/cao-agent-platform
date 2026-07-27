"""M-1: the live pre-post sync must be ON by default, and must fail closed.

The gap it closes is not hypothetical. On 2026-07-22 the sync was off, so
`check_no_duplicate` reasoned over a mirror up to 5 minutes stale, an employee's
manual credit was invisible, and the bot credited the same deposit a second time
(Hector / Manuel / Luis, gap G5 / WININ-001).

These tests pin three things:
  * default ON        — absence of config must not silently re-open that gap
  * fail CLOSED       — a sync that raises must block the post, never wave it through
  * rollback works    — an explicit off switch still exists and is honoured
"""
from __future__ import annotations

import pytest

from winin_worker.deposit_subgraph import _prepost_sync_enabled, pre_post_sync


class TestDefaultOn:
    def test_enabled_when_unset(self, monkeypatch) -> None:
        """No env var at all -> ON. The unconfigured state must be the safe one."""
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
        assert _prepost_sync_enabled() is True

    @pytest.mark.parametrize("val", ["off", "0", "false", "no", "OFF", "False"])
    def test_explicit_off_is_honoured(self, monkeypatch, val: str) -> None:
        """The rollback path stays available and case-insensitive."""
        monkeypatch.setenv("WININ_PREPOST_SYNC", val)
        assert _prepost_sync_enabled() is False

    @pytest.mark.parametrize("val", ["1", "true", "on", "yes", ""])
    def test_anything_else_is_on(self, monkeypatch, val: str) -> None:
        monkeypatch.setenv("WININ_PREPOST_SYNC", val)
        assert _prepost_sync_enabled() is True


class TestFailsClosed:
    def test_sync_failure_blocks_the_post(self, monkeypatch) -> None:
        """A sync that raises must set an error, so the click is never reached.

        This is the whole point: if we cannot prove non-duplicate against current
        state, we do not post. A silent pass-through here would be the 07-22 bug.
        """
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)

        def boom(_phone, _page):
            raise RuntimeError("ledger scrape failed: session dead")

        state = {"phone": "7871234567", "amount": 25.0, "page": object(),
                 "_sync_fn": boom}
        out = pre_post_sync(dict(state))
        assert out.get("error"), "a failed pre-post sync must fail CLOSED"
        assert "sync" in out["error"].lower()

    def test_missing_phone_fails_closed(self, monkeypatch) -> None:
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
        out = pre_post_sync({"phone": "", "page": object(), "_sync_fn": lambda *a: None})
        assert out.get("error")

    def test_clean_sync_passes_through(self, monkeypatch) -> None:
        """A successful sync leaves no error — the post may proceed to the next gate."""
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
        calls = []
        out = pre_post_sync({"phone": "787-123-4567", "page": object(),
                             "_sync_fn": lambda p, _pg, expected_name=None: calls.append(p)})
        assert not out.get("error")
        assert calls == ["7871234567"], "phone must be normalised to digits"


class TestNonPostingPathsUnaffected:
    def test_observe_only_never_navigates(self, monkeypatch) -> None:
        """Dry runs must not drive Citrix, regardless of the flag."""
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
        calls = []
        out = pre_post_sync({"phone": "7871234567", "observe_only": True,
                             "page": object(), "_sync_fn": lambda *a: calls.append(1)})
        assert calls == []
        assert not out.get("error")

    def test_prior_error_passes_through(self, monkeypatch) -> None:
        monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
        out = pre_post_sync({"phone": "7871234567", "error": "earlier gate failed",
                             "page": object(), "_sync_fn": lambda *a: None})
        assert out["error"] == "earlier gate failed"


class TestPrePostSyncIdentityGate:
    """The pre-post sync must navigate WITH the name gate.

    The search call had `expected_name: None` hardcoded, so this helper navigated
    to a customer with identity checking disabled — and since pre_post_sync became
    default-ON earlier today, that path now runs before EVERY armed post.

    The damage is not a bad post directly, it is a bad MIRROR: the helper scrapes
    whatever customer it lands on, verify_and_store files those rows under the
    REQUESTED phone, and check_no_duplicate then reasons over another customer's
    history to decide whether this deposit is already paid.
    """

    def test_the_name_reaches_the_sync(self) -> None:
        seen = {}

        def fake_sync(phone, page, expected_name=None):
            seen["phone"], seen["name"] = phone, expected_name

        pre_post_sync({"phone": "7879556328", "expected_name": "pedro velazquez",
                       "page": object(), "_sync_fn": fake_sync})
        assert seen["name"] == "pedro velazquez", \
            "the identity gate must not be disabled on the pre-post navigation"

    def test_absent_name_still_works(self) -> None:
        """Not every deposit email carries a name; the sync must still run."""
        out = pre_post_sync({"phone": "7879556328", "page": object(),
                             "_sync_fn": lambda p, pg, expected_name=None: None})
        assert not out.get("error")
