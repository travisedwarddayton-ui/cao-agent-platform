"""Deterministic StoreFront login RPA — one canonical implementation.

The winin prod path renders IWCS as a native Citrix session: StoreFront Web
issues an ``application/x-ica`` launch file, ``wfica`` consumes it and paints the
published app into Xvfb :99, and the deposit subgraph drives it with xdotool +
the deterministic ``rpa_clipboard`` reader. This module owns the step that gets
us the ``.ica``: authenticating to StoreFront Web and capturing the launch file.

Why this module exists
======================
The exact same login→tile→.ica flow was copy-pasted across five call sites
(storefront_login.py, citrix_client.login, and three http_server handlers), each
re-deriving the selectors, the Receiver-detection cookies, and the "Not Now"
interstitial handling. That is drift-prone and none of it was unit-tested. This
consolidates the flow into one deterministic, testable RPA.

Determinism / RPA posture
=========================
- **DOM automation, not pixels/vision.** Stable StoreFront selectors
  (``input#username`` / ``input#password`` / ``Log On`` / the ``PR-ST-IWCS``
  tile / ``Open``) — the same class of automation UiPath/AA call web RPA. No
  screenshot reading.
- **Single attempt, no retry.** StoreFront auth hits a shared AD account; a
  retry loop is exactly what triggers a FortiGate/AD lockout. We try once and
  fail closed. A failure that looks credential-related is flagged
  (``auth_failure=True``) so the caller can trip its AuthFailureLatch.
- **Injectable driver.** The browser work sits behind a small ``PageDriver``
  protocol. Production uses ``PlaywrightDriver``; tests inject a scripted fake,
  so the orchestration (sequence, skip-when-session-valid, fail-closed
  classification, .ica validation, no-retry) is verified without a browser,
  network, or live StoreFront.

The value parsers and the flow orchestration are pure and take the driver as a
parameter, so they unit-test without Playwright or a live IWCS. See
tests/test_storefront_rpa.py.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from typing import Optional, Protocol

log = logging.getLogger(__name__)


# ─── Configuration ───────────────────────────────────────────────────────────


@dataclass(frozen=True)
class StoreFrontConfig:
    """Everything the login RPA needs. Built from env or a Config object."""

    storefront_url:  str          # e.g. https://10.101.116.41 (no trailing slash)
    username:        str          # StoreFront operator login (from env; never hardcoded)
    password:        str
    store_path:      str = "/Citrix/StoreWeb"   # Winin: /Citrix/PR-STWeb
    insecure:        bool = True                 # accept self-signed StoreFront cert
    headless:        bool = True
    tile_name:       str = "PR-ST-IWCS"          # published IWCS app tile label

    @property
    def target_url(self) -> str:
        return build_target_url(self.storefront_url, self.store_path)

    @staticmethod
    def from_env(env: Optional[dict] = None) -> "StoreFrontConfig":
        e = dict(os.environ if env is None else env)

        def first(*names: str) -> str:
            for n in names:
                v = e.get(n)
                if v:
                    return v
            return ""

        def as_bool(name: str, default: bool) -> bool:
            v = (e.get(name) or "").strip().lower()
            if v in ("1", "true", "yes", "on"):
                return True
            if v in ("0", "false", "no", "off"):
                return False
            return default

        url = first("STOREFRONT_URL").rstrip("/")
        # The http_server subprocess contract passes STOREFRONT_USER/PASS; when
        # run standalone from .env the names are STOREFRONT_USERNAME/PASSWORD.
        user = first("STOREFRONT_USER", "STOREFRONT_USERNAME")
        pw = first("STOREFRONT_PASS", "STOREFRONT_PASSWORD")
        store_path = first("STOREFRONT_STORE_PATH") or "/Citrix/StoreWeb"
        tile = first("WININ_IWCS_TILE") or "PR-ST-IWCS"
        return StoreFrontConfig(
            storefront_url=url,
            username=user,
            password=pw,
            store_path="/" + store_path.strip("/"),
            insecure=as_bool("STOREFRONT_INSECURE", True),
            headless=as_bool("CITRIX_HEADLESS", True),
            tile_name=tile,
        )

    def validate(self) -> Optional[str]:
        """Return an error string if required fields are missing, else None."""
        if not self.storefront_url:
            return "STOREFRONT_URL is required"
        if not self.username:
            return "STOREFRONT_USER/STOREFRONT_USERNAME is required"
        if not self.password:
            return "STOREFRONT_PASS/STOREFRONT_PASSWORD is required"
        return None


def build_target_url(storefront_url: str, store_path: str) -> str:
    """The StoreFront Web entry URL. ``clientDetection=false`` skips the
    Receiver-detection dance (we set the detection cookies ourselves), landing
    straight on the login form / app list."""
    base = storefront_url.rstrip("/")
    path = "/" + store_path.strip("/")
    return f"{base}{path}/?clientDetection=false"


# ─── .ica validation (pure) ──────────────────────────────────────────────────


def looks_like_ica(data: bytes | str) -> bool:
    """True when ``data`` is a plausible Citrix ICA launch file rather than an
    HTML error page or an empty download. Real .ica is INI-shaped: it opens with
    a ``[section]`` and carries a ``[WFClient]`` or ``[ApplicationServers]``
    block. Guards wfica from being handed a login-timeout HTML body."""
    if isinstance(data, bytes):
        text = data.decode("utf-8", errors="replace")
    else:
        text = data
    t = text.lstrip("﻿ \t\r\n")
    if len(t) < 40 or not t.startswith("["):
        return False
    low = t.lower()
    if "<html" in low or "<!doctype" in low:
        return False
    return "[wfclient]" in low or "[applicationservers]" in low or "[encoding]" in low


# ─── Result ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class StoreFrontLoginResult:
    """Structured outcome of one StoreFront login + .ica capture attempt."""

    ok:               bool
    logged_in:        bool                 # auth succeeded OR session already valid
    login_form_shown: bool                 # was a credential form presented this run
    tile_found:       bool
    ica_path:         Optional[str] = None
    ica_size:         int = 0
    error:            Optional[str] = None
    auth_failure:     bool = False         # failure looks credential/account-state related

    def as_dict(self) -> dict:
        # Mirrors the storefront_login.py subprocess stdout contract used by
        # /iwcs-full-login: {"ok", "ica_size", "error"}.
        return {"ok": self.ok, "ica_size": self.ica_size, "error": self.error}


# ─── Driver protocol (the only browser surface the flow touches) ─────────────


class PageDriver(Protocol):
    """The minimal set of deterministic operations the login flow needs. The
    real implementation is Playwright; tests provide a scripted fake."""

    def open(self) -> None: ...
    def close(self) -> None: ...
    def goto(self, url: str) -> None: ...
    def login_form_visible(self, timeout_ms: int) -> bool: ...
    def fill_credentials(self, username: str, password: str) -> None: ...
    def submit_login(self) -> None: ...
    def wait_password_cleared(self, timeout_ms: int) -> bool: ...
    def username_field_present(self) -> bool: ...
    def dismiss_not_now(self) -> None: ...
    def wait_for_tile(self, tile_name: str, timeout_ms: int) -> bool: ...
    def open_tile_capture_ica(self, tile_name: str, out_path: str, timeout_ms: int) -> int: ...


# ─── The flow (deterministic, single-attempt, fail-closed) ───────────────────


def login_and_capture_ica(
    driver: PageDriver,
    cfg: StoreFrontConfig,
    out_path: str,
    *,
    target_url: Optional[str] = None,
    login_timeout_ms: Optional[int] = None,
    tile_timeout_ms: Optional[int] = None,
    ica_timeout_ms: Optional[int] = None,
) -> StoreFrontLoginResult:
    """Drive one StoreFront login and capture the IWCS ``.ica``.

    The driver is assumed already opened. Exactly ONE credential submission is
    performed (no retry). ``target_url`` overrides ``cfg.target_url`` (the
    /iwcs-full-login subprocess passes a pre-built URL). Returns a structured
    result; never raises for an expected failure mode — the caller decides what
    to do (e.g. trip a latch on ``auth_failure``).

    Tile/ICA waits are env-tunable — over a freshly-established FortiGate tunnel
    the StoreFront apps grid + .ica issue can be slow (observed: tile 'still
    loading' past 15s). None ⇒ read env (generous defaults) so a marginal tunnel
    doesn't false-fail. These waits are non-mutating (no extra credential
    submission), so a bigger timeout is lockout-safe."""
    login_timeout_ms = login_timeout_ms if login_timeout_ms is not None \
        else int(os.environ.get("WININ_SF_LOGIN_TIMEOUT_MS", "60000"))
    tile_timeout_ms = tile_timeout_ms if tile_timeout_ms is not None \
        else int(os.environ.get("WININ_SF_TILE_TIMEOUT_MS", "120000"))
    ica_timeout_ms = ica_timeout_ms if ica_timeout_ms is not None \
        else int(os.environ.get("WININ_SF_ICA_TIMEOUT_MS", "90000"))
    driver.goto(target_url or cfg.target_url)

    # Present the credential form only if StoreFront actually shows one. When a
    # prior /iwcs-full-login left a valid StoreFront auth cookie, the goto lands
    # past the form — typing credentials would hang on a missing #username.
    form_shown = driver.login_form_visible(3_000)
    if form_shown:
        driver.fill_credentials(cfg.username, cfg.password)
        driver.submit_login()                                   # ← the ONE attempt
        cleared = driver.wait_password_cleared(login_timeout_ms)
        if not cleared and driver.username_field_present():
            # Still on the login form after submit ⇒ StoreFront rejected us.
            # Flag as auth_failure so the caller trips its lockout latch.
            return StoreFrontLoginResult(
                ok=False, logged_in=False, login_form_shown=True, tile_found=False,
                error=("StoreFront login rejected — credentials or account state "
                       f"(user={cfg.username!r}). No retry (lockout-safe)."),
                auth_failure=True,
            )

    # Dismiss the password-expiry / upsell "Not Now" interstitial if present.
    driver.dismiss_not_now()

    if not driver.wait_for_tile(cfg.tile_name, tile_timeout_ms):
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=form_shown, tile_found=False,
            error=(f"published tile {cfg.tile_name!r} did not appear after login "
                   "(wrong operator role, renamed app, or store still loading)."),
        )

    ica_size = driver.open_tile_capture_ica(cfg.tile_name, out_path, ica_timeout_ms)
    if ica_size <= 0:
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=form_shown, tile_found=True,
            ica_path=None, ica_size=0,
            error=(".ica download did not fire — StoreFront may have opened an "
                   "HTML5 session instead of issuing a native launch file."),
        )

    # Validate the bytes so we never hand wfica an HTML error page.
    try:
        with open(out_path, "rb") as fh:
            head = fh.read(4096)
    except OSError as err:
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=form_shown, tile_found=True,
            ica_path=out_path, ica_size=ica_size,
            error=f".ica saved but unreadable: {err}",
        )
    if not looks_like_ica(head):
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=form_shown, tile_found=True,
            ica_path=out_path, ica_size=ica_size,
            error=(f".ica content is not a valid Citrix launch file ({ica_size} "
                   "bytes) — likely an HTML error/timeout page. Refusing handoff."),
        )

    log.info("storefront_rpa: login ok, captured %d-byte .ica at %s", ica_size, out_path)
    return StoreFrontLoginResult(
        ok=True, logged_in=True, login_form_shown=form_shown, tile_found=True,
        ica_path=out_path, ica_size=ica_size, error=None,
    )


def run_login(
    cfg: StoreFrontConfig,
    out_path: str,
    driver: Optional[PageDriver] = None,
    *,
    target_url: Optional[str] = None,
) -> StoreFrontLoginResult:
    """Open a driver (default: Playwright), run the login+capture, close it.

    Pass a fake ``driver`` in tests. When ``driver`` is None, a real
    ``PlaywrightDriver`` is constructed from ``cfg``."""
    err = cfg.validate()
    if err:
        return StoreFrontLoginResult(
            ok=False, logged_in=False, login_form_shown=False, tile_found=False,
            error=err,
        )
    # run_login owns the full driver lifecycle (open + close), for both the
    # real Playwright driver and an injected one. Callers that want to manage
    # their own driver lifecycle should call login_and_capture_ica directly.
    d = driver if driver is not None else PlaywrightDriver(cfg)
    d.open()
    try:
        return login_and_capture_ica(d, cfg, out_path, target_url=target_url)
    finally:
        try:
            d.close()
        except Exception as close_err:  # pragma: no cover - cleanup best-effort
            log.warning("storefront_rpa: driver close failed: %s", close_err)


# ─── wfica handoff helpers (pure command build + thin spawn) ─────────────────

WFICA_BIN = "/opt/Citrix/ICAClient/wfica"
ICAROOT = "/opt/Citrix/ICAClient"


def build_wfica_command(ica_path: str, wfica_bin: str = WFICA_BIN) -> list[str]:
    """The argv to render a captured .ica into the current DISPLAY. Pure so the
    command shape is unit-testable without spawning Citrix."""
    return [wfica_bin, ica_path]


def wfica_env(display: str = ":99", home: str = "/var/lib/winin-worker") -> dict:
    """Environment for wfica: pin DISPLAY + ICAROOT, and redirect HOME to a
    writable path (systemd ProtectHome hides the real home; wfica needs to
    create ~/.ICAClient and ~/.cache)."""
    env = os.environ.copy()
    env["DISPLAY"] = display
    env["ICAROOT"] = ICAROOT
    env["HOME"] = home
    return env


# ─── Real Playwright driver (lazy import; not needed for tests) ──────────────


@dataclass
class PlaywrightDriver:
    """PageDriver backed by headless Chromium via Playwright. All Playwright
    imports are lazy so this module (and its tests) import without Playwright
    installed."""

    cfg: StoreFrontConfig
    _pw: object = field(default=None, repr=False)
    _browser: object = field(default=None, repr=False)
    _ctx: object = field(default=None, repr=False)
    _page: object = field(default=None, repr=False)

    _USER_AGENT = (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
    )

    def open(self) -> None:
        from playwright.sync_api import sync_playwright
        self._pw = sync_playwright().start()
        self._browser = self._pw.chromium.launch(headless=self.cfg.headless)
        self._ctx = self._browser.new_context(
            ignore_https_errors=self.cfg.insecure,
            user_agent=self._USER_AGENT,
            accept_downloads=True,
        )
        # Skip the Receiver client-detection interstitial deterministically.
        self._ctx.add_cookies([
            {"name": "CtxsClientDetectionDone", "value": "true", "url": self.cfg.storefront_url},
            {"name": "CtxsHasUpgradeBeenShown", "value": "true", "url": self.cfg.storefront_url},
        ])
        self._page = self._ctx.new_page()

    def close(self) -> None:
        try:
            if self._browser:
                self._browser.close()
        finally:
            if self._pw:
                self._pw.stop()
            self._pw = self._browser = self._ctx = self._page = None

    def goto(self, url: str) -> None:
        # The FIRST navigation over a freshly-established FortiGate tunnel can be
        # slow (observed: 428KB transferring but domcontentloaded not firing in
        # 20s). This goto is PRE-AUTH — no credentials are submitted here — so it
        # is safe to retry. Generous timeout + a few retries; both env-tunable.
        timeout = int(os.environ.get("WININ_SF_GOTO_TIMEOUT_MS", "60000"))
        attempts = max(1, int(os.environ.get("WININ_SF_GOTO_ATTEMPTS", "3")))
        last_err = None
        for i in range(attempts):
            try:
                self._page.goto(url, wait_until="domcontentloaded", timeout=timeout)
                return
            except Exception as err:  # pre-auth navigation only — retry is lockout-safe
                last_err = err
                log.warning("storefront goto attempt %d/%d timed out (%s)", i + 1, attempts, err)
        raise last_err

    def login_form_visible(self, timeout_ms: int) -> bool:
        from playwright.sync_api import TimeoutError as PwTimeout
        try:
            self._page.wait_for_selector("input#username", state="visible", timeout=timeout_ms)
            return True
        except PwTimeout:
            return False

    def fill_credentials(self, username: str, password: str) -> None:
        self._page.fill("input#username", username)
        self._page.fill("input#password", password)

    def submit_login(self) -> None:
        self._page.locator("text=Log On").first.click()

    def wait_password_cleared(self, timeout_ms: int) -> bool:
        try:
            self._page.wait_for_function(
                "() => !document.querySelector('input#password') || "
                "!document.querySelector('input#password').offsetParent",
                timeout=timeout_ms,
            )
            return True
        except Exception:
            return False

    def username_field_present(self) -> bool:
        try:
            return self._page.locator("input#username").first.is_visible(timeout=1_000)
        except Exception:
            return False

    def dismiss_not_now(self) -> None:
        try:
            not_now = self._page.locator("text=Not Now").first
            if not_now.is_visible(timeout=3_000):
                not_now.click()
                self._page.wait_for_timeout(2_000)
        except Exception:
            pass

    def wait_for_tile(self, tile_name: str, timeout_ms: int) -> bool:
        # ATTACHED, not VISIBLE. StoreFront renders this tile more than once (it
        # appears under both Favorites and Apps — count was 2 on 2026-07-28), and
        # when the store is loading slowly the first match can be present in the
        # DOM while not yet passing Playwright's visibility test. The old
        # state="visible" then reported the tile ABSENT while it was plainly on
        # the page, producing
        #     published tile 'PR-ST-IWCS' did not appear after login
        #     (wrong operator role, renamed app, or store still loading)
        # and the third cause was the true one. That turned a slow StoreFront into
        # a total inability to rebuild the session, unattended, for over an hour.
        #
        # A tile in the DOM is enough: open_tile_capture_ica clicks with
        # force=True, which does not require visibility either.
        try:
            self._page.wait_for_selector(f"text={tile_name}", state="attached",
                                         timeout=timeout_ms)
            return True
        except Exception:
            return False

    def open_tile_capture_ica(self, tile_name: str, out_path: str, timeout_ms: int) -> int:
        # The tile label toggles a details panel exposing Open; then Open fires
        # the application/x-ica download (streamed to the download manager, so
        # we use the download event rather than response.body()).
        # force=True on both clicks: same reasoning as wait_for_tile. The tile
        # renders more than once and, on a slow store, the match Playwright picks
        # can fail its actionability check while being perfectly clickable. This
        # exact sequence (force-click the tile, then force-click Open inside the
        # download expectation) is what recovered the session by hand on
        # 2026-07-28 after the unforced path had failed four times running.
        self._page.locator(f"text={tile_name}").first.click(force=True, timeout=30_000)
        try:
            self._page.wait_for_selector("text=Open", state="attached", timeout=8_000)
        except Exception:
            pass
        try:
            with self._page.expect_download(timeout=timeout_ms) as dl_info:
                self._page.locator("text=Open").first.click(force=True, timeout=30_000)
            dl = dl_info.value
            os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
            dl.save_as(out_path)
            return os.path.getsize(out_path)
        except Exception as err:
            log.warning("storefront_rpa: .ica download failed: %s", err)
            return 0


# ─── Subprocess budget (2026-08-04) ──────────────────────────────────────────
#
# /iwcs-full-login runs this module in a child process and kills it on a timeout.
# That timeout used to be a hardcoded `timeout=90` in http_server.py while the
# waits BELOW total 450s, so the parent killed the child before it could either
# succeed or report a real error. Every auth-latch trip in the log traces here:
# seven of them, three on 2026-08-04 alone, each one 503ing the entire money path
# until the worker was restarted, with the monitor still reading GREEN.
#
# The drift was a one-sided fix. e0054ed introduced `timeout=90`; 5e22c2f then
# raised the tile/ICA waits for a marginal FortiGate tunnel — reasoning
# explicitly that they are "non-mutating (no extra credential submission), so a
# bigger timeout is lockout-safe" — and never touched the parent. Correct
# reasoning, applied to one half of a pair.
#
# It is worse than a slow login: the kill can land AFTER the credential
# submission but before the outcome is confirmed, leaving a partial auth against
# the SHARED AD account. That is precisely the lockout risk the generous child
# waits were chosen to avoid.
#
# So the parent no longer carries its own number. It DERIVES one from the same
# env vars the child reads, which makes the contradiction unrepresentable rather
# than merely fixed.
#
# NOTE the goto retry: it is attempted WININ_SF_GOTO_ATTEMPTS times (default 3),
# so the navigation phase alone is 180s, not 60s. An earlier hand-written record
# of these numbers put the total at 330s by missing exactly that.

SUBPROCESS_OVERHEAD_S = int(os.environ.get("WININ_SF_SUBPROCESS_OVERHEAD_S", "30"))


def child_budget_seconds() -> int:
    """Worst-case wall clock for one ``run_login()``, from the SAME env vars it
    reads. Keep this function beside those reads — if a wait is added below and
    not added here, ``test_parent_timeout_exceeds_child_budget`` fails."""
    goto = int(os.environ.get("WININ_SF_GOTO_TIMEOUT_MS", "60000"))
    attempts = max(1, int(os.environ.get("WININ_SF_GOTO_ATTEMPTS", "3")))
    login = int(os.environ.get("WININ_SF_LOGIN_TIMEOUT_MS", "60000"))
    tile = int(os.environ.get("WININ_SF_TILE_TIMEOUT_MS", "120000"))
    ica = int(os.environ.get("WININ_SF_ICA_TIMEOUT_MS", "90000"))
    return (goto * attempts + login + tile + ica) // 1000


def subprocess_timeout_seconds() -> int:
    """What the PARENT should wait before killing the child.

    Derived, never hand-set. ``WININ_SF_SUBPROCESS_TIMEOUT_S`` forces a value for
    an operator who needs one, and is the only way to reintroduce the bug — which
    is now a deliberate act rather than an accident of drift.
    """
    override = os.environ.get("WININ_SF_SUBPROCESS_TIMEOUT_S", "").strip()
    if override:
        return max(1, int(override))
    return child_budget_seconds() + SUBPROCESS_OVERHEAD_S
