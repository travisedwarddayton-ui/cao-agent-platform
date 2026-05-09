"""Tests for the operator nickname config field (D-005).

The bot's signature in the IWCS Reason field comes from
``WININ_OPERATOR_NICKNAME``. The default mirrors the canonical-workflow
doc's example ("Dev"); production deployments override via env to
whatever Carlos assigns.

Empty / whitespace-only values are rejected — a bot-driven deposit with
no signer in the audit trail is a regression worse than the manual
process it replaces.
"""
from __future__ import annotations

import pytest

from winin_worker.config import Config, ConfigError


_BASE_ENV = {
    "CAO_BASE_URL":        "https://cao.example.com",
    "WININ_WORKER_TOKEN":  "secret",
    "STOREFRONT_URL":      "http://10.101.116.41",
    "STOREFRONT_USERNAME": "iwcs_bot",
    "STOREFRONT_PASSWORD": "iwcs_pass",
    "WININ_EMAIL_SOURCE":  "http",
}


def test_default_nickname_matches_canonical_doc_placeholder() -> None:
    """Until Carlos assigns a real bot nickname, the default mirrors the
    "Dev" placeholder in `project_winin_workflow_canonical.md`. This is
    the value that flows into the IWCS Reason on every deposit."""
    cfg = Config.from_env(_BASE_ENV)
    assert cfg.operator_nickname == "Dev"


def test_explicit_nickname_overrides_default() -> None:
    """Setting WININ_OPERATOR_NICKNAME swaps the bot's signature without
    touching any other config — the path Carlos's eventual assignment
    flows through (e.g. 'A.Movil', 'BOT', or whatever he picks)."""
    env = {**_BASE_ENV, "WININ_OPERATOR_NICKNAME": "A.Movil"}
    cfg = Config.from_env(env)
    assert cfg.operator_nickname == "A.Movil"


def test_nickname_is_stripped_of_surrounding_whitespace() -> None:
    """Tolerate operator-typed leading/trailing whitespace — it would
    otherwise reach IWCS verbatim and bias every audit-row search."""
    env = {**_BASE_ENV, "WININ_OPERATOR_NICKNAME": "  Dev  "}
    cfg = Config.from_env(env)
    assert cfg.operator_nickname == "Dev"


@pytest.mark.parametrize("blank", ["", "   ", "\t", "\n"])
def test_blank_nickname_is_rejected(blank: str) -> None:
    """An empty signer is a worse audit signal than no signer at all —
    the row would look like a deposit with no trail. Refuse at startup
    rather than silently produce unsigned IWCS rows."""
    env = {**_BASE_ENV, "WININ_OPERATOR_NICKNAME": blank}
    with pytest.raises(ConfigError, match="OPERATOR_NICKNAME"):
        Config.from_env(env)
