"""StoreFront login Playwright runner — subprocess-isolated.

This script is the bulletproof fix for the production bug where
`/iwcs-full-login` was tripping the AuthFailureLatch on every call due to
Playwright's sync API detecting a "running asyncio loop" in `_pw_thread`.

The root cause: `_pw_thread` is shared across calls, and the first
`sync_playwright().start()` (CitrixClient.open during /verify warm-up)
leaves a non-trivial asyncio loop + greenlet state in the thread. The
SECOND `sync_playwright()` call (StoreFront login for /iwcs-full-login)
sees that residual running loop and raises:

    Error: It looks like you are using Playwright Sync API inside the
    asyncio loop. Please use the Async API instead.

Subprocess isolation kills this dead — each invocation gets a fresh
Python process with no prior asyncio/Playwright state. ~500ms-1s startup
penalty per call, paid once per IWCS session re-establishment (every
20+ minutes in steady state). Acceptable.

Invoked by `/iwcs-full-login` route handler via subprocess.run; receives
config + paths via env, returns JSON via stdout. Stderr carries any
Playwright diagnostics for the journal log.

Output (stdout, one JSON object):
    {"ok": true,  "ica_size": <int>}             # success
    {"ok": false, "error": "<string>", "ica_size": 0}   # failure
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path


def main() -> int:
    target_url       = os.environ.get("STOREFRONT_TARGET_URL", "").strip()
    storefront_user  = os.environ.get("STOREFRONT_USER", "")
    storefront_pass  = os.environ.get("STOREFRONT_PASS", "")
    storefront_url   = os.environ.get("STOREFRONT_URL", "")
    insecure         = os.environ.get("STOREFRONT_INSECURE", "true").lower() == "true"
    headless         = os.environ.get("CITRIX_HEADLESS", "true").lower() == "true"
    ica_path         = os.environ.get("ICA_OUTPUT_PATH", "")

    if not target_url or not storefront_user or not storefront_pass or not ica_path:
        json.dump({
            "ok":       False,
            "error":    "missing env: STOREFRONT_TARGET_URL/USER/PASS or ICA_OUTPUT_PATH",
            "ica_size": 0,
        }, sys.stdout)
        return 2

    # Lazy import — keep subprocess startup minimal until we actually need
    # Playwright. Also keeps this script importable for tests without
    # needing Playwright installed in the import-test environment.
    from playwright.sync_api import sync_playwright

    ica_size = 0
    try:
        pw = sync_playwright().start()
        try:
            browser = pw.chromium.launch(headless=headless)
            try:
                context = browser.new_context(
                    ignore_https_errors=insecure,
                    user_agent=(
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                        "AppleWebKit/605.1.15 (KHTML, like Gecko) "
                        "Version/17.0 Safari/605.1.15"
                    ),
                    accept_downloads=True,
                )
                context.add_cookies([
                    {"name": "CtxsClientDetectionDone",   "value": "true", "url": storefront_url},
                    {"name": "CtxsHasUpgradeBeenShown",   "value": "true", "url": storefront_url},
                ])
                page = context.new_page()
                page.goto(target_url, wait_until="domcontentloaded", timeout=20_000)
                page.wait_for_selector("input#username", state="visible", timeout=15_000)
                page.fill("input#username", storefront_user)
                page.fill("input#password", storefront_pass)
                page.locator("text=Log On").first.click()

                # Wait for the password field to disappear (login succeeded).
                try:
                    page.wait_for_function(
                        "() => !document.querySelector('input#password') || !document.querySelector('input#password').offsetParent",
                        timeout=15_000,
                    )
                except Exception:
                    pass

                # Dismiss the "Not Now" upsell modal if it appears (some
                # StoreFront UI variants surface this between login and
                # tile pickup).
                try:
                    not_now = page.locator("text=Not Now").first
                    if not_now.is_visible(timeout=3_000):
                        not_now.click()
                        page.wait_for_timeout(2_000)
                except Exception:
                    pass

                # Find + click the IWCS tile, capturing the .ica download.
                try:
                    page.wait_for_selector("text=PR-ST-IWCS", state="visible", timeout=15_000)
                except Exception:
                    # Diagnostic: dump what the page actually shows. The tile
                    # name may have drifted or a modal may be covering it.
                    # Best-effort — never let the diagnostic raise.
                    try:
                        page.screenshot(path="/tmp/storefront-debug.png", full_page=True)
                    except Exception as e2:
                        print(f"diag screenshot failed: {e2}", file=sys.stderr)
                    try:
                        body_txt = page.evaluate("() => document.body && document.body.innerText || ''")
                        print(f"--- page.innerText (first 4000 chars) ---\n{body_txt[:4000]}", file=sys.stderr)
                        print(f"--- page.url={page.url} ---", file=sys.stderr)
                    except Exception as e3:
                        print(f"diag innerText failed: {e3}", file=sys.stderr)
                    raise
                page.locator("text=PR-ST-IWCS").first.click()
                page.wait_for_selector("text=Open", state="visible", timeout=5_000)

                try:
                    with page.expect_download(timeout=20_000) as dl_info:
                        page.locator("text=Open").first.click()
                    dl = dl_info.value
                    dl.save_as(ica_path)
                    ica_size = os.path.getsize(ica_path)
                except Exception as err:
                    # .ica download failure is recoverable upstream — we
                    # return ica_size=0 and the caller decides whether
                    # to fail or fall back.
                    print(f"warning: .ica download failed: {err}", file=sys.stderr)
            finally:
                browser.close()
        finally:
            pw.stop()
    except Exception as err:
        # Print full traceback to stderr for journal diagnostics.
        traceback.print_exc(file=sys.stderr)
        json.dump({
            "ok":       False,
            "error":    f"{type(err).__name__}: {err}",
            "ica_size": 0,
        }, sys.stdout)
        return 1

    json.dump({"ok": True, "ica_size": ica_size}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
