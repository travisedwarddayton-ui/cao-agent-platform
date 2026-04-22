"""Citrix StoreFront + HTML5 IWCS client.

Layered design:
  - StoreFront login + app launch use DOM selectors. The StoreFront login form
    has stable IDs (mock and real HTML5 Receiver); we drive it via Playwright.
  - Interactions *inside* the IWCS canvas use the vision agent — it receives
    screenshots and emits click/type/key events. No hardcoded coordinates, no
    selectors, no mock-specific observability endpoints.

One instance of ``CitrixClient`` keeps a warm Citrix session open across many
``verify_customer`` / ``deposit`` calls, amortizing the StoreFront login cost.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import anthropic
from playwright.sync_api import (
    sync_playwright, Browser, BrowserContext, Page,
    TimeoutError as PwTimeout,
)

from .vision_agent import VisionAgent, VisionAgentError, MaxStepsExceeded

log = logging.getLogger(__name__)


# ─── Result types ────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class WalletRecord:
    phone:    str                     # digits-only
    customer: Optional[str]           # None if IWCS did not return a name
    balance:  Optional[float]         # None if not found


@dataclass(frozen=True)
class DepositOutcome:
    phone:           str
    amount:          float
    balance_before:  Optional[float]
    balance_after:   Optional[float]
    evidence_path:   Optional[Path]
    error:           Optional[str]


# ─── DOM selectors for the deterministic parts (login, app launch) ──────────

@dataclass(frozen=True)
class CitrixSelectors:
    username_input:  str = "#username"
    password_input:  str = "#password"
    login_button:    str = "#login-btn"
    iwcs_tile:       str = "#tile-iwcs"


# ─── Errors ──────────────────────────────────────────────────────────────────

class CitrixError(RuntimeError):
    """Base error for Citrix client."""


class CitrixLoginError(CitrixError):
    """StoreFront login failed."""


class CitrixLaunchError(CitrixError):
    """IWCS app tile launch failed."""


class WriteOperationDisabled(CitrixError):
    """Raised when deposit() is called on a client configured read_only=True."""


# ─── Client ──────────────────────────────────────────────────────────────────

class CitrixClient:
    """Warm Citrix session + vision-driven IWCS agent.

    Use as a context manager, or call ``open()`` / ``close()`` explicitly.
    """

    def __init__(
        self,
        base_url:         str,
        username:         str,
        password:         str,
        *,
        headless:         bool = True,
        insecure:         bool = False,
        selectors:        CitrixSelectors = CitrixSelectors(),
        vision_agent:     Optional[VisionAgent] = None,
        read_only:        bool = False,
        screenshots_dir:  Optional[Path] = None,
    ) -> None:
        if not base_url: raise ValueError("base_url is required")
        if not username: raise ValueError("username is required")
        if not password: raise ValueError("password is required")
        self.base_url    = base_url.rstrip("/")
        self.username    = username
        self.password    = password
        self.headless    = headless
        self.insecure    = insecure
        self.selectors   = selectors
        self.read_only   = read_only
        self.vision      = vision_agent or VisionAgent()
        self.screenshots_dir = screenshots_dir
        if screenshots_dir:
            Path(screenshots_dir).mkdir(parents=True, exist_ok=True)

        self._pw      = None
        self._browser: Optional[Browser] = None
        self._ctx:     Optional[BrowserContext] = None
        self._page:    Optional[Page] = None
        self._session_open = False

    # ── lifecycle ────────────────────────────────────────────────────────────

    def open(self) -> "CitrixClient":
        self._pw = sync_playwright().start()
        self._browser = self._pw.chromium.launch(headless=self.headless)
        self._ctx = self._browser.new_context(
            ignore_https_errors=self.insecure,
            viewport={"width": 1280, "height": 800},
        )
        self._page = self._ctx.new_page()
        return self

    def close(self) -> None:
        try:
            if self._browser:
                self._browser.close()
        finally:
            if self._pw:
                self._pw.stop()
            self._browser = None
            self._pw = None

    def __enter__(self) -> "CitrixClient":  return self.open()
    def __exit__(self, *exc)              -> None: self.close()

    def _require_page(self) -> Page:
        if not self._page:
            raise CitrixError("client is not open; call open() or use as context manager")
        return self._page

    # ── deterministic phase: StoreFront login + app launch ───────────────────

    def login(self) -> None:
        p = self._require_page()
        log.info("StoreFront login at %s", self.base_url)
        p.goto(f"{self.base_url}/Citrix/StoreWeb/", wait_until="domcontentloaded")
        p.fill(self.selectors.username_input, self.username)
        p.fill(self.selectors.password_input, self.password)
        try:
            with p.expect_navigation(wait_until="domcontentloaded", timeout=15_000):
                p.click(self.selectors.login_button)
        except PwTimeout as err:
            raise CitrixLoginError(
                f"StoreFront login did not navigate after submit (url={p.url}). "
                "Check credentials or DOM selectors for this deployment."
            ) from err
        if "StoreWeb" not in p.url:
            raise CitrixLoginError(f"StoreFront login failed — post-submit url is {p.url}")

    def launch_iwcs(self) -> None:
        p = self._require_page()
        if "/apps" not in p.url:
            p.goto(f"{self.base_url}/Citrix/StoreWeb/apps", wait_until="domcontentloaded")
        log.info("launching IWCS app tile")
        try:
            with p.expect_navigation(wait_until="domcontentloaded", timeout=15_000):
                p.click(self.selectors.iwcs_tile)
        except PwTimeout as err:
            raise CitrixLaunchError(
                f"IWCS tile click did not navigate (url={p.url}). "
                "Check selectors.iwcs_tile for this deployment."
            ) from err
        # Once launched, IWCS renders on the HTML5 canvas. Give the canvas a
        # moment to settle; subsequent vision calls will read it directly.
        p.wait_for_timeout(500)
        self._session_open = True

    def _ensure_session(self) -> None:
        if not self._session_open:
            self.login()
            self.launch_iwcs()

    def _reset_iwcs(self) -> None:
        """Re-launch the IWCS app tile so the canvas starts from a clean state.

        Called before every ``verify_customer`` / ``deposit`` to remove any
        stale display from the prior lookup. This is cheap (a single in-app
        navigation — StoreFront login is preserved) and makes the vision
        agent's job deterministic: it always starts looking at a fresh wallet
        UI, not the previous customer's data.
        """
        p = self._require_page()
        p.goto(f"{self.base_url}/Citrix/StoreWeb/apps", wait_until="domcontentloaded")
        try:
            with p.expect_navigation(wait_until="domcontentloaded", timeout=15_000):
                p.click(self.selectors.iwcs_tile)
        except PwTimeout as err:
            raise CitrixLaunchError(f"IWCS re-launch failed (url={p.url})") from err
        p.wait_for_timeout(300)

    # ── vision phase: IWCS canvas interactions ───────────────────────────────

    # JSON Schemas describing what the vision agent must return from done().
    _VERIFY_RESULT_SCHEMA: dict = {
        "type": "object",
        "properties": {
            "customer": {
                "type": ["string", "null"],
                "description": "Customer name as displayed by IWCS, or null if not found"
            },
            "balance": {
                "type": ["number", "null"],
                "description": "Current wallet balance in USD, or null if not found"
            },
            "notes": {
                "type": "string",
                "description": "Brief note describing what you observed (e.g. 'name and balance shown below Search button', 'IWCS showed (not found) in Customer field')"
            },
        },
        "required": ["customer", "balance", "notes"],
        "additionalProperties": False,
    }

    def verify_customer(
        self,
        phone: str,
        *,
        screenshot: Optional[str] = None,
    ) -> WalletRecord:
        """Type the phone into IWCS and read back the customer and balance.

        Uses the vision agent — no canvas coordinates or selectors are
        hardcoded. Works against the bundled mock and would work identically
        against a real HTML5 IWCS session once the StoreFront URL is swapped.
        """
        self._ensure_session()
        # Always start from a clean canvas so the agent isn't distracted by
        # a prior lookup's stale display. This is the deterministic scaffold
        # that keeps the vision loop short (3-6 steps for the happy path).
        self._reset_iwcs()
        digits = "".join(ch for ch in phone if ch.isdigit())
        if not digits:
            raise ValueError("phone must contain digits")

        p = self._require_page()
        goal = (
            f"Look up phone number {digits} in the Integrated Wallet and read back "
            f"the customer name and current balance. Steps: "
            f"(1) click anywhere on the wallet canvas to give it keyboard focus; "
            f"(2) type the digits {digits} (no spaces, no dashes); "
            f"(3) press Enter to submit the lookup; "
            f"(4) look at the canvas and call done() with the visible customer name "
            f"and balance. The balance is a dollar amount — return it as a number "
            f"(e.g. 45.00, not '$45.00'). If the canvas shows '(not found)' or no "
            f"customer is returned, call done() with customer=null and balance=null. "
            f"Do NOT click Adjust Balance or any other write button."
        )
        try:
            outcome = self.vision.run(
                p, goal, self._VERIFY_RESULT_SCHEMA, read_only=True,
            )
        except (VisionAgentError, anthropic.APIError) as err:
            raise CitrixError(f"verify_customer failed for phone={digits}: {err}") from err

        if screenshot and self.screenshots_dir:
            p.screenshot(path=str(Path(self.screenshots_dir) / screenshot))

        r = outcome.result
        customer = r.get("customer")
        balance  = r.get("balance")
        # Normalize: treat empty string or the mock's "(not found)" sentinel as None
        if isinstance(customer, str) and (not customer.strip() or customer.strip() == "(not found)"):
            customer = None
        balance_f: Optional[float] = None
        if isinstance(balance, (int, float)):
            balance_f = float(balance)

        log.info(
            "verify_customer phone=%s → customer=%r balance=%s "
            "(vision steps=%d, in=%d out=%d cache_hits=%d)",
            digits, customer, balance_f,
            outcome.steps, outcome.input_tokens, outcome.output_tokens, outcome.cache_hits,
        )
        return WalletRecord(phone=digits, customer=customer, balance=balance_f)

    def deposit(
        self,
        phone:  str,
        amount: float,
        *,
        screenshot: Optional[str] = None,
    ) -> DepositOutcome:
        """Execute a deposit in IWCS for the given phone and amount.

        Not implemented in the initial read-only agent rollout: driving the
        Adjust Balance / Submit buttons is a write operation that requires
        additional safety scaffolding (explicit confirmation, amount bounds,
        post-submit verification). The orchestrator's execute-mode path will
        call this once the write flow is designed and gated.
        """
        if self.read_only:
            raise WriteOperationDisabled(
                "deposit() is disabled — client was opened in read-only mode"
            )
        raise NotImplementedError(
            "write-mode deposit via vision agent is not implemented yet. "
            "The agent infrastructure is ready; add a write-capable goal + "
            "stricter result schema before enabling."
        )
