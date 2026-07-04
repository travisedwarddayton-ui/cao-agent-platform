"""StoreFront login subprocess entry point — thin wrapper over storefront_rpa.

Historically this file carried its own copy of the StoreFront login flow. The
flow now lives in one canonical, unit-tested module (``storefront_rpa``); this
file is just the process-isolation shim that /iwcs-full-login spawns.

Why a subprocess at all
=======================
``/iwcs-full-login`` runs Playwright's sync API, but the sidecar's ``_pw_thread``
already hosted a ``sync_playwright()`` (CitrixClient warm-up during /verify),
leaving residual asyncio-loop + greenlet state. A second ``sync_playwright()``
in that thread raises "Playwright Sync API inside the asyncio loop." Running the
StoreFront login in a fresh Python process sidesteps it entirely (~0.5-1s startup,
paid once per IWCS session re-establishment, every 20+ min in steady state).

Contract (unchanged — /iwcs-full-login depends on it)
=====================================================
Input via env:
    STOREFRONT_TARGET_URL   fully-built StoreFront Web URL (with ?clientDetection=false)
    STOREFRONT_USER/PASS    StoreFront operator credentials (from env; never hardcoded)
    STOREFRONT_URL          base URL (cookie domain)
    STOREFRONT_INSECURE     accept self-signed cert (default true)
    CITRIX_HEADLESS         headless Chromium (default true)
    ICA_OUTPUT_PATH         where to write the captured .ica
Output via stdout (one JSON object):
    {"ok": true,  "ica_size": <int>}
    {"ok": false, "error": "<string>", "ica_size": 0}
"""
from __future__ import annotations

import json
import os
import sys
import traceback


def main() -> int:
    target_url = os.environ.get("STOREFRONT_TARGET_URL", "").strip()
    ica_path = os.environ.get("ICA_OUTPUT_PATH", "").strip()

    # Build config from the subprocess env. from_env reads STOREFRONT_USER/PASS
    # (subprocess names) with STOREFRONT_USERNAME/PASSWORD as standalone
    # fallbacks, plus STOREFRONT_URL / INSECURE / CITRIX_HEADLESS / tile.
    from .storefront_rpa import StoreFrontConfig, run_login

    cfg = StoreFrontConfig.from_env()

    missing = []
    if not target_url:
        missing.append("STOREFRONT_TARGET_URL")
    if not ica_path:
        missing.append("ICA_OUTPUT_PATH")
    cfg_err = cfg.validate()
    if missing or cfg_err:
        reason = ", ".join(missing) + (f"; {cfg_err}" if cfg_err else "")
        json.dump({"ok": False, "error": f"missing config: {reason}", "ica_size": 0}, sys.stdout)
        return 2

    try:
        # target_url override: the handler already appended the store path +
        # ?clientDetection=false, so use it verbatim rather than rebuilding.
        result = run_login(cfg, ica_path, target_url=target_url)
    except Exception as err:
        traceback.print_exc(file=sys.stderr)
        json.dump({
            "ok": False,
            "error": f"{type(err).__name__}: {err}",
            "ica_size": 0,
        }, sys.stdout)
        return 1

    if result.error:
        # Surface the failure reason to the parent's log (stderr → journal).
        print(f"storefront_rpa: {result.error}", file=sys.stderr)
    json.dump(result.as_dict(), sys.stdout)
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
