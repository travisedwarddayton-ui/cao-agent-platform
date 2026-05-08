"""Tests for credential separation in Config (G-1).

When the bot's Citrix gateway credentials are provisioned by IT (D-010),
they will be a different user/password pair from the IWCS operator
credentials. The Config object must support both — falling back to the
StoreFront credentials when the gateway pair isn't explicitly set so
existing single-credential deployments keep working.
"""
from __future__ import annotations

import pytest

from winin_worker.config import Config, ConfigError


_BASE_ENV = {
    "CAO_BASE_URL":       "https://cao.example.com",
    "WININ_WORKER_TOKEN": "secret",
    "STOREFRONT_URL":     "http://10.101.116.41",
    "STOREFRONT_USERNAME": "iwcs_bot",
    "STOREFRONT_PASSWORD": "iwcs_pass",
    "WININ_EMAIL_SOURCE": "http",
}


def test_gateway_credentials_default_to_storefront_pair() -> None:
    """When no gateway-specific creds are set, the gateway uses the
    StoreFront pair — this preserves the existing single-credential
    deployment behaviour."""
    cfg = Config.from_env(_BASE_ENV)
    assert cfg.gateway_user == "iwcs_bot"
    assert cfg.gateway_pass == "iwcs_pass"


def test_gateway_credentials_can_be_set_separately() -> None:
    """When the IT ticket lands and the bot has its own gateway login,
    we can configure them independently — without disturbing the IWCS
    operator credentials."""
    env = {**_BASE_ENV,
           "WININ_GATEWAY_USERNAME": "gateway_bot",
           "WININ_GATEWAY_PASSWORD": "gateway_pass"}
    cfg = Config.from_env(env)
    assert cfg.gateway_user == "gateway_bot"
    assert cfg.gateway_pass == "gateway_pass"
    # IWCS credentials unchanged.
    assert cfg.storefront_user == "iwcs_bot"
    assert cfg.storefront_pass == "iwcs_pass"


def test_partial_gateway_config_is_an_error() -> None:
    """Setting only ONE of gateway user/password is ambiguous — refuse
    rather than silently fall back."""
    env = {**_BASE_ENV, "WININ_GATEWAY_USERNAME": "gateway_bot"}
    with pytest.raises(ConfigError, match="gateway"):
        Config.from_env(env)

    env2 = {**_BASE_ENV, "WININ_GATEWAY_PASSWORD": "gateway_pass"}
    with pytest.raises(ConfigError, match="gateway"):
        Config.from_env(env2)
