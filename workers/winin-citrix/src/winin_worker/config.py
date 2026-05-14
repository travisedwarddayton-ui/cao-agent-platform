"""Worker configuration, loaded from environment.

After the 2026-05-14 refactor (TS LangGraph is the orchestrator), the
Python worker only owns Citrix automation behind an HTTP sidecar. Fields
that were specific to the deleted polling supervisor — CAO base URL,
worker token, email source, poll interval — have been removed.

The sidecar bearer token (``WININ_SIDECAR_TOKEN``) is intentionally NOT
read through this Config: it is consumed directly by http_server.py at
request time so a token rotation never requires restarting the Citrix
session.

Call ``Config.from_env()`` at startup — it validates everything up front
rather than discovering missing settings deep inside the Citrix driver.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Optional


class ConfigError(ValueError):
    """Raised when required configuration is missing or malformed."""


@dataclass(frozen=True)
class Config:
    # Citrix StoreFront
    storefront_url:        str    # e.g. http://10.101.116.41  (no trailing slash)
    storefront_user:       str    # username for StoreFront login form (= IWCS operator)
    storefront_pass:       str    # password for StoreFront login form
    storefront_insecure:   bool   # True to accept self-signed certs (StoreFront/FortiGate)
    storefront_store_path: str    # per-deployment path; default /Citrix/StoreWeb (mock); Winin uses /Citrix/PR-STWeb
    # Citrix gateway credentials (G-1). When the bot's IT-provisioned
    # gateway login lands (D-010), these are the credentials sent to the
    # FortiGate/Citrix gateway as opposed to the StoreFront login form.
    # If not explicitly set, default to the StoreFront pair so existing
    # single-credential deployments keep working.
    gateway_user:          str
    gateway_pass:          str

    # Runtime behavior
    citrix_headless:       bool   # headless Chromium (True in prod, False for dev)

    # Execute-mode (write-side) gate. The sidecar's /deposit and /voucher
    # endpoints refuse with an ``error`` response when this is false —
    # preserving D9 read-only posture until the operator explicitly turns
    # writes on with a service restart.
    execute_enabled:       bool
    max_deposit_amount:    float  # hard cap; CitrixClient.deposit refuses anything larger

    # G-4: optional startup-health-check phone for /role-check. Callers
    # pass the test phone in the request body, so this is only kept here
    # for reference / future operator-defaults (no longer consulted by
    # the sidecar).
    operator_role_check_phone: Optional[str]

    # D-005: bot's signature in the IWCS Reason field. Embedded in the
    # canonical reason string the TS side builds; surfaced via /healthz
    # so the operator can confirm which nickname the bot will type.
    operator_nickname:     str

    @staticmethod
    def from_env(env: Optional[dict] = None) -> "Config":
        e = dict(os.environ if env is None else env)

        def require(name: str) -> str:
            val = e.get(name)
            if not val:
                raise ConfigError(f"{name} is required (set it in the environment or .env)")
            return val

        def optional(name: str, default: str) -> str:
            return e.get(name) or default

        def to_bool(s: str, *, default: bool) -> bool:
            if s is None or s == "":
                return default
            v = s.strip().lower()
            if v in ("1", "true", "yes", "on"):  return True
            if v in ("0", "false", "no", "off"): return False
            raise ConfigError(f"invalid boolean value: {s!r}")

        execute_enabled = to_bool(optional("WININ_EXECUTE_ENABLED", "false"), default=False)
        max_dep_raw = optional("WININ_MAX_DEPOSIT_AMOUNT", "5000")
        try:
            max_dep = float(max_dep_raw)
        except ValueError as err:
            raise ConfigError(f"WININ_MAX_DEPOSIT_AMOUNT must be numeric, got {max_dep_raw!r}") from err
        if max_dep <= 0:
            raise ConfigError("WININ_MAX_DEPOSIT_AMOUNT must be positive")

        sf_user = require("STOREFRONT_USERNAME")
        sf_pass = require("STOREFRONT_PASSWORD")

        # G-1: gateway credentials. Both must be set together or neither;
        # if neither, fall back to the StoreFront pair.
        gw_user_raw = e.get("WININ_GATEWAY_USERNAME")
        gw_pass_raw = e.get("WININ_GATEWAY_PASSWORD")
        if bool(gw_user_raw) ^ bool(gw_pass_raw):
            raise ConfigError(
                "WININ_GATEWAY_USERNAME and WININ_GATEWAY_PASSWORD must be set together "
                "(or neither, in which case the StoreFront credentials are used for the gateway too)"
            )
        gw_user = gw_user_raw or sf_user
        gw_pass = gw_pass_raw or sf_pass

        # D-005: bot signature in the IWCS Reason field. Default "Dev"
        # mirrors the canonical-workflow doc's example. Production must set
        # WININ_OPERATOR_NICKNAME to whatever Carlos assigns. Distinguish
        # UNSET (use placeholder) from SET-TO-EMPTY (operator clearly typoed).
        nickname_raw = e.get("WININ_OPERATOR_NICKNAME")
        if nickname_raw is None:
            nickname = "Dev"
        else:
            nickname = nickname_raw.strip()
            if not nickname:
                raise ConfigError(
                    "WININ_OPERATOR_NICKNAME is set but empty — provide the bot's "
                    "audit nickname (e.g. 'Dev', 'A.Movil') or unset the variable to use "
                    "the canonical-doc placeholder 'Dev'."
                )

        return Config(
            storefront_url        = require("STOREFRONT_URL").rstrip("/"),
            storefront_user       = sf_user,
            storefront_pass       = sf_pass,
            storefront_insecure   = to_bool(optional("STOREFRONT_INSECURE", "true"), default=True),
            storefront_store_path = optional("STOREFRONT_STORE_PATH", "/Citrix/StoreWeb"),
            gateway_user          = gw_user,
            gateway_pass          = gw_pass,
            citrix_headless       = to_bool(optional("CITRIX_HEADLESS", "true"), default=True),
            execute_enabled       = execute_enabled,
            max_deposit_amount    = max_dep,
            operator_role_check_phone = (e.get("WININ_OPERATOR_ROLE_CHECK_PHONE") or None),
            operator_nickname     = nickname,
        )
