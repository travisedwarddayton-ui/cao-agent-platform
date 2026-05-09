"""Worker configuration, loaded from environment.

Every field is required unless marked Optional. Call ``Config.from_env()`` at
startup — it validates everything up front rather than discovering missing
settings deep inside the Citrix driver or HTTP client.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


class ConfigError(ValueError):
    """Raised when required configuration is missing or malformed."""


@dataclass(frozen=True)
class Config:
    # CAO agent platform
    cao_base_url:       str    # e.g. https://cao.example.com  (no trailing slash)
    cao_worker_token:   str    # value sent in X-Winin-Worker-Token header

    # Citrix StoreFront
    storefront_url:     str    # e.g. http://10.101.116.41  (no trailing slash)
    storefront_user:    str    # username for StoreFront login form (= IWCS operator)
    storefront_pass:    str    # password for StoreFront login form
    storefront_insecure: bool  # True to accept self-signed certs (StoreFront/FortiGate)
    storefront_store_path: str # per-deployment path; default /Citrix/StoreWeb (mock); Winin uses /Citrix/PR-STWeb
    # Citrix gateway credentials (G-1). When the bot's IT-provisioned
    # gateway login lands (D-010), these are the credentials sent to the
    # FortiGate/Citrix gateway as opposed to the StoreFront login form.
    # If not explicitly set, default to the StoreFront pair so existing
    # single-credential deployments keep working.
    gateway_user:       str
    gateway_pass:       str

    # Email source
    email_source:       str    # "filesystem" for now; "gmail" when that's wired up
    email_source_path:  Optional[Path]  # for filesystem source: directory of *.json emails

    # Runtime behavior
    poll_interval_seconds: float      # how often to poll for approved deposits
    citrix_headless:       bool       # headless Chromium (True in prod, False for dev)

    # Execute-mode (write-side) gates — both must be true before deposit() runs:
    #   1. The CitrixClient is constructed read_only=False (orchestrator decides
    #      based on execute_enabled below).
    #   2. The deposit amount is within [0.01, max_deposit_amount].
    # Default is execute_enabled=False so the worker stays in D9 read-only
    # posture until the operator explicitly turns writes on.
    execute_enabled:       bool
    max_deposit_amount:    float      # hard cap; deposit() refuses anything larger
    # G-4: optional startup health check. When set, run_execute_once
    # calls verify_operator_role(this phone) before processing any rows
    # and refuses to enter execute mode if the role check fails. Leave
    # unset to skip the check (backwards-compat).
    operator_role_check_phone: Optional[str]
    # D-005: bot's signature in the IWCS Reason field. Manual operators
    # sign with their personal nickname (Carlos uses "deal approved" per
    # the 2026-04-22 walkthrough memo, line 96). The bot signs with
    # whatever Carlos assigns it. The canonical-workflow doc uses "Dev"
    # as a placeholder example; production deployments override via env.
    # The reason this is config (not hardcoded) is twofold:
    #   1. Carlos has not yet finalized the bot's signature (open ask).
    #   2. Per-deployment: a future second operator (different LOB or
    #      shift) would have a different nickname; one env per deploy.
    operator_nickname: str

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

        cao_base_url = require("CAO_BASE_URL").rstrip("/")

        email_source = optional("WININ_EMAIL_SOURCE", "http").lower()
        if email_source not in ("filesystem", "http"):
            raise ConfigError(
                f"WININ_EMAIL_SOURCE={email_source!r} not supported. "
                f"Supported values: filesystem, http."
            )

        source_path_raw = e.get("WININ_EMAIL_SOURCE_PATH")
        if email_source == "filesystem" and not source_path_raw:
            raise ConfigError(
                "WININ_EMAIL_SOURCE_PATH is required when WININ_EMAIL_SOURCE=filesystem"
            )
        source_path = Path(source_path_raw).expanduser().resolve() if source_path_raw else None

        poll_raw = optional("WININ_POLL_INTERVAL_SECONDS", "2")
        try:
            poll_interval = float(poll_raw)
        except ValueError as err:
            raise ConfigError(f"WININ_POLL_INTERVAL_SECONDS must be numeric, got {poll_raw!r}") from err
        if poll_interval < 0.5:
            raise ConfigError("WININ_POLL_INTERVAL_SECONDS must be >= 0.5 (to avoid hammering the API)")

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
        # mirrors the canonical-workflow doc's example
        # ("ATH Movil 4/22/2026 821am Dev"). The default is a placeholder
        # only — production must set WININ_OPERATOR_NICKNAME to whatever
        # Carlos assigns.
        #
        # Distinguish UNSET (use the placeholder) from SET-TO-EMPTY
        # (operator clearly typoed). The standard `optional()` helper
        # collapses both, which would silently produce "Dev" deposits in
        # an env where the operator forgot to fill the value — that's the
        # kind of audit-trail surprise we never want.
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
            cao_base_url      = cao_base_url,
            cao_worker_token  = require("WININ_WORKER_TOKEN"),
            storefront_url    = require("STOREFRONT_URL").rstrip("/"),
            storefront_user   = sf_user,
            storefront_pass   = sf_pass,
            storefront_insecure = to_bool(optional("STOREFRONT_INSECURE", "true"), default=True),
            storefront_store_path = optional("STOREFRONT_STORE_PATH", "/Citrix/StoreWeb"),
            gateway_user      = gw_user,
            gateway_pass      = gw_pass,
            email_source      = email_source,
            email_source_path = source_path,
            poll_interval_seconds = poll_interval,
            citrix_headless   = to_bool(optional("CITRIX_HEADLESS", "true"), default=True),
            execute_enabled    = execute_enabled,
            max_deposit_amount = max_dep,
            operator_role_check_phone = (e.get("WININ_OPERATOR_ROLE_CHECK_PHONE") or None),
            operator_nickname  = nickname,
        )
