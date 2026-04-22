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
    storefront_url:     str    # e.g. https://10.101.116.41  (no trailing slash)
    storefront_user:    str    # username for StoreFront login form
    storefront_pass:    str    # password for StoreFront login form
    storefront_insecure: bool  # True to accept self-signed certs (FortiGate/StoreFront)

    # Email source
    email_source:       str    # "filesystem" for now; "gmail" when that's wired up
    email_source_path:  Optional[Path]  # for filesystem source: directory of *.json emails

    # Runtime behavior
    poll_interval_seconds: float      # how often to poll for approved deposits
    citrix_headless:       bool       # headless Chromium (True in prod, False for dev)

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

        return Config(
            cao_base_url      = cao_base_url,
            cao_worker_token  = require("WININ_WORKER_TOKEN"),
            storefront_url    = require("STOREFRONT_URL").rstrip("/"),
            storefront_user   = require("STOREFRONT_USERNAME"),
            storefront_pass   = require("STOREFRONT_PASSWORD"),
            storefront_insecure = to_bool(optional("STOREFRONT_INSECURE", "true"), default=True),
            email_source      = email_source,
            email_source_path = source_path,
            poll_interval_seconds = poll_interval,
            citrix_headless   = to_bool(optional("CITRIX_HEADLESS", "true"), default=True),
        )
