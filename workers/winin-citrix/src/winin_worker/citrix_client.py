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


@dataclass(frozen=True)
class VoucherOutcome:
    """Result of a single Manage Vouchers → Add new flow (D-007).

    Decoupled from DepositOutcome on purpose: the voucher action runs
    AFTER the deposit posts, in a separate IWCS form, and a voucher
    failure must NOT roll back a successful deposit. The orchestrator
    surfaces both outcomes to the ledger so the audit trail captures
    "deposit ok, voucher pending manual issuance" cleanly.
    """
    phone:              str
    voucher_type:       str       # the dropdown literal we picked
    amount:             float
    submitted:          bool
    confirmation_text:  Optional[str]
    error:              Optional[str]
    evidence_path:      Optional[Path]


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
        store_path:       str = "/Citrix/StoreWeb",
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
        # Per-deployment StoreFront store path. The Citrix installer defaults
        # to "/Citrix/StoreWeb" (this is what the test mock uses); production
        # deployments rename the store. Winin's store is "/Citrix/PR-STWeb"
        # (verified live 2026-04-28). Configurable per-deployment via env.
        self.store_path  = "/" + store_path.strip("/")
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
        log.info("StoreFront login at %s%s", self.base_url, self.store_path)
        p.goto(f"{self.base_url}{self.store_path}/", wait_until="domcontentloaded")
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
        # Post-login URL must still be inside the configured store.
        if self.store_path.lstrip("/") not in p.url:
            raise CitrixLoginError(f"StoreFront login failed — post-submit url is {p.url}")

    def launch_iwcs(self) -> None:
        p = self._require_page()
        if "/apps" not in p.url:
            p.goto(f"{self.base_url}{self.store_path}/apps", wait_until="domcontentloaded")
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
        p.goto(f"{self.base_url}{self.store_path}/apps", wait_until="domcontentloaded")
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

    # JSON schema for the deposit goal — describes what the vision agent must
    # observe after pressing the final submit button. We do NOT trust the agent
    # to compute deltas; Python compares balance_before / balance_after itself.
    _DEPOSIT_RESULT_SCHEMA: dict = {
        "type": "object",
        "properties": {
            "submitted": {
                "type": "boolean",
                "description": "True only if you actually clicked the final Submit/Confirm button on the Adjust Balance form. False if the form was opened but never confirmed.",
            },
            "balance_after": {
                "type": ["number", "null"],
                "description": "Wallet balance the canvas displays AFTER the submit. Read it as a number (no $ sign). Null if you cannot read it.",
            },
            "confirmation_text": {
                "type": ["string", "null"],
                "description": "Verbatim text of any success banner the canvas shows (e.g. 'Deposit successful', 'Transaction completed'). Null if no such text appears.",
            },
            "error_text": {
                "type": ["string", "null"],
                "description": "Verbatim text of any error/red-banner the canvas shows. Null if none.",
            },
            "notes": {
                "type": "string",
                "description": "One-sentence description of what you observed.",
            },
        },
        "required": ["submitted", "balance_after", "confirmation_text", "error_text", "notes"],
        "additionalProperties": False,
    }

    # ─── Adjust Balance dropdown constants (D-004) ───────────────────────
    #
    # The two dropdowns on IWCS's Adjust Balance form Carlos confirmed
    # on the 2026-04-22 walkthrough (frame 020 of the recording). These
    # are the values the bot MUST select — picking anything else would
    # silently book the deposit to the wrong transaction class or type.
    #
    # Hardcoded here, not in config: these are tied to the IWCS form
    # layout, not to a specific customer or operator. They apply to
    # every Winin cash deposit. If IWCS ever changes the dropdown
    # labels, the safe behaviour is for the goal to refuse — the
    # vision agent's not-found path returns submitted=false and the
    # operator investigates.
    ADJUST_BALANCE_TRANSACTION_CLASS = "Financial adjustment"
    ADJUST_BALANCE_TRANSACTION_TYPE  = "MFCM Top up of credit account - manual"

    @staticmethod
    def _build_deposit_goal(
        *,
        digits:         str,
        amount:         float,
        customer:       str,
        balance_before: float,
        note:           Optional[str],
    ) -> str:
        """Render the deposit goal string the vision agent receives.

        Pure function — no I/O, no state. Extracted so the goal text can be
        unit-tested without spinning up a real Citrix session.

        D-005: when ``note`` is non-empty, the goal includes step (5b)
        instructing the agent to type the note verbatim into the Reason
        field. When ``note`` is None or whitespace, the Reason step is
        omitted so the agent doesn't go hunting for a field that may not
        always exist on a given IWCS form variant.

        D-004: the goal pins the two Adjust Balance dropdowns
        (Transaction class = 'Financial adjustment', Transaction type =
        'MFCM Top up of credit account - manual') in step (4b). Failing
        to verify these would risk silently booking deposits to the
        wrong category if IWCS's UI defaults ever change.
        """
        amount_str = f"{amount:.2f}"
        tx_class = CitrixClient.ADJUST_BALANCE_TRANSACTION_CLASS
        tx_type  = CitrixClient.ADJUST_BALANCE_TRANSACTION_TYPE
        if note and note.strip():
            note_clean = note.strip()
            reason_step = (
                f"(5b) find the field labelled 'Reason' on the Adjust Balance "
                f"form and type this exact string into it: \"{note_clean}\". "
                f"Do NOT modify any other text in that field. "
                f"Do NOT skip this step — it is the audit-trail signal. "
            )
            reason_invariant = (
                f" The Reason field MUST contain \"{note_clean}\" before "
                f"step (6) is performed."
            )
            allowed_fields = (
                "the 'Transaction class' dropdown, the 'Transaction type' "
                "dropdown, the amount/value field, and the Reason field"
            )
        else:
            reason_step = ""
            reason_invariant = ""
            allowed_fields = (
                "the 'Transaction class' dropdown, the 'Transaction type' "
                "dropdown, and the amount/value field"
            )

        return (
            f"Execute a deposit of ${amount_str} for the customer with phone "
            f"number {digits}. The customer is '{customer}' with "
            f"current balance ${balance_before:.2f}. "
            f"Steps: "
            f"(1) click anywhere on the wallet canvas to give it keyboard focus; "
            f"(2) type the digits {digits} (no spaces, no dashes); "
            f"(3) press Enter to submit the lookup and confirm the customer name "
            f"'{customer}' is shown; "
            f"(4) click the 'Adjust Balance' button (typically blue) ONCE; "
            f"(4b) on the Adjust Balance form, verify that the 'Transaction "
            f"class' dropdown reads exactly \"{tx_class}\" and the "
            f"'Transaction type' dropdown reads exactly \"{tx_type}\". "
            f"If a dropdown shows a different value, click it and pick the "
            f"option whose label matches exactly. If neither dropdown contains "
            f"the expected option, call done() with submitted=false and "
            f"error_text=\"dropdown does not contain '{tx_class}' or '{tx_type}'\" "
            f"— do NOT pick a similar option. "
            f"(5) in the resulting form, find the amount/value field and type {amount_str}; "
            f"{reason_step}"
            f"(6) click the final Submit/Confirm button on the Adjust Balance form ONCE; "
            f"(7) wait for the canvas to update, then read the new balance and any "
            f"confirmation or error text and call done() with what you observed. "
            f"CRITICAL: click Adjust Balance and the final Submit button AT MOST ONCE each. "
            f"Do NOT click them again even if you think nothing happened — wait for the "
            f"UI to settle. Do NOT modify any field other than {allowed_fields}. "
            f"Do NOT click any unrelated button (Cancel, Close, Logout, etc.). "
            f"The 'Transaction class' MUST equal \"{tx_class}\" and the "
            f"'Transaction type' MUST equal \"{tx_type}\" before step (6) is performed."
            f"{reason_invariant}"
        )

    def deposit(
        self,
        phone:  str,
        amount: float,
        *,
        note:               Optional[str] = None,
        screenshot:         Optional[str] = None,
        max_amount:         float = 5000.0,
    ) -> DepositOutcome:
        """Execute a deposit in IWCS for the given phone and amount.

        Pipeline (D9 safety scaffolding):
          1. Refuse if read_only=True (kill switch #1).
          2. Validate amount bounds: 0.01 <= amount <= max_amount.
          3. verify_customer(phone) — confirms the customer exists and gives
             us balance_before. This is a pure read; if the customer is not
             found, we abort BEFORE any write.
          4. Run the vision agent with the deposit goal — single attempt, no
             retry. The agent clicks Adjust Balance, types the amount, clicks
             the final Submit/Confirm, and reports back what it saw.
          5. Compare balance_after - balance_before to amount (Python-side
             arithmetic, vision agent never does math). Mark error if mismatch.

        Returns a DepositOutcome with balance_before/after, evidence path,
        and an error string (None on success).
        """
        if self.read_only:
            raise WriteOperationDisabled(
                "deposit() is disabled — client was opened in read-only mode"
            )

        # ── (2) bounded amount guards ────────────────────────────────────────
        if not isinstance(amount, (int, float)):
            raise ValueError(f"amount must be numeric, got {type(amount).__name__}")
        if amount <= 0:
            raise ValueError(f"amount must be positive, got {amount}")
        if amount > max_amount:
            raise ValueError(
                f"amount {amount} exceeds max_amount {max_amount} — "
                f"refusing to submit without explicit override"
            )
        # IWCS deals in cents; reject sub-cent precision so we don't quietly
        # round and submit the wrong value.
        if round(amount, 2) != amount:
            raise ValueError(f"amount {amount} has sub-cent precision — round to cents first")

        digits = "".join(ch for ch in phone if ch.isdigit())
        if not digits:
            raise ValueError("phone must contain digits")

        log.info("deposit: phone=%s amount=%.2f (max=%.2f)", digits, amount, max_amount)

        # ── (3) read balance_before via the existing read-only path ──────────
        # verify_customer already does its own _ensure_session + _reset_iwcs.
        before_shot = f"deposit_before_{digits}.png" if (screenshot and self.screenshots_dir) else None
        wallet_before = self.verify_customer(digits, screenshot=before_shot)
        if wallet_before.customer is None:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=None, balance_after=None,
                evidence_path=None,
                error=f"customer not found in IWCS for phone {digits} — refusing to deposit",
            )
        balance_before = wallet_before.balance
        if balance_before is None:
            # Can't safely deposit if we can't read the starting balance — the
            # post-write delta check would be meaningless.
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=None, balance_after=None,
                evidence_path=None,
                error=f"could not read balance_before for {digits} — refusing to deposit",
            )

        # ── (4) execute the vision-driven write — single attempt, no retry ───
        # _ensure_session + _reset_iwcs again so we start the write phase from
        # a clean canvas (the verify above left the customer record displayed,
        # which is exactly what we want, but verify_customer also navigated to
        # /apps in _reset_iwcs — re-run to be sure we're inside IWCS).
        self._ensure_session()
        self._reset_iwcs()

        p = self._require_page()
        goal = self._build_deposit_goal(
            digits=digits,
            amount=amount,
            customer=wallet_before.customer,
            balance_before=balance_before,
            note=note,
        )

        try:
            outcome = self.vision.run(
                p, goal, self._DEPOSIT_RESULT_SCHEMA, read_only=False,
            )
        except (VisionAgentError, anthropic.APIError) as err:
            # Write may have happened or not — we genuinely don't know. Read
            # back the balance ourselves to find out, then surface the
            # ambiguity to the caller.
            after_balance = self._safe_read_balance_after(digits)
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=after_balance,
                evidence_path=None,
                error=(
                    f"vision agent raised during deposit submit: {err!s}. "
                    f"Post-failure balance read = {after_balance}. "
                    f"Manual reconciliation required before any retry."
                ),
            )

        evidence_path: Optional[Path] = None
        if screenshot and self.screenshots_dir:
            evidence_path = Path(self.screenshots_dir) / screenshot
            p.screenshot(path=str(evidence_path))

        r = outcome.result
        submitted        = bool(r.get("submitted"))
        balance_after    = r.get("balance_after")
        confirmation     = r.get("confirmation_text")
        error_text       = r.get("error_text")
        notes            = r.get("notes", "")
        balance_after_f: Optional[float] = (
            float(balance_after) if isinstance(balance_after, (int, float)) else None
        )

        log.info(
            "deposit: phone=%s amount=%.2f submitted=%s before=%.2f after=%s "
            "confirmation=%r error=%r notes=%r (vision steps=%d)",
            digits, amount, submitted, balance_before, balance_after_f,
            confirmation, error_text, notes, outcome.steps,
        )

        # ── (5) Python-side delta check — never trust vision math ────────────
        if not submitted:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=balance_after_f,
                evidence_path=evidence_path,
                error=f"vision agent did not submit the form (notes: {notes!r})",
            )
        if error_text:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=balance_after_f,
                evidence_path=evidence_path,
                error=f"IWCS reported an error: {error_text!r}",
            )
        if balance_after_f is None:
            # Submitted, but we can't confirm the new balance. Don't claim
            # success — surface the ambiguity for human reconciliation.
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=None,
                evidence_path=evidence_path,
                error="deposit was submitted but post-submit balance could not be read",
            )
        delta = round(balance_after_f - balance_before, 2)
        if abs(delta - amount) > 0.005:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=balance_after_f,
                evidence_path=evidence_path,
                error=(
                    f"balance delta {delta:+.2f} does not match amount {amount:+.2f} "
                    f"(before={balance_before:.2f}, after={balance_after_f:.2f}, "
                    f"confirmation={confirmation!r}). Manual reconciliation required."
                ),
            )
        return DepositOutcome(
            phone=digits, amount=amount,
            balance_before=balance_before, balance_after=balance_after_f,
            evidence_path=evidence_path,
            error=None,
        )

    # ─── FTDM voucher issuance (D-007) ─────────────────────────────────────
    #
    # Separate from deposit() on purpose: the voucher form is a different
    # IWCS surface (Manage Promotions → Manage Vouchers, frame 024 of the
    # 2026-04-22 walkthrough) and must not be coupled to deposit success
    # — a voucher failure should NOT roll back a posted deposit.
    #
    # Login lifecycle: reuses the warm Citrix session via _ensure_session()
    # / _reset_iwcs() exactly like deposit() does. No new login attempts,
    # no retry loops.

    _VOUCHER_RESULT_SCHEMA: dict = {
        "type": "object",
        "properties": {
            "submitted": {
                "type": "boolean",
                "description": "True only if you actually clicked the final Save button on the Add Voucher form. False if the form was opened but never confirmed.",
            },
            "confirmation_text": {
                "type": ["string", "null"],
                "description": "Verbatim text of any success banner the canvas shows (e.g. 'Voucher created'). Null if no such text appears.",
            },
            "error_text": {
                "type": ["string", "null"],
                "description": "Verbatim text of any error/red-banner the canvas shows. Null if none.",
            },
            "notes": {
                "type": "string",
                "description": "One-sentence description of what you observed.",
            },
        },
        "required": ["submitted", "confirmation_text", "error_text", "notes"],
        "additionalProperties": False,
    }

    @staticmethod
    def _build_voucher_goal(
        *,
        digits:            str,
        customer:          str,
        voucher_type:      str,
        description:       str,
        amount:            float,
    ) -> str:
        """Render the issue-voucher goal string for the vision agent.

        Pure function — unit-testable without spinning up Citrix. The
        prompt mirrors Carlos's 6-step manual flow on Manage Vouchers
        (transcript lines 101–110): the customer is already in context
        from the prior verify/deposit, so the agent navigates to the
        Manage Vouchers tab, hits Add new, picks the dropdown literal,
        types the amount, and saves. Description is type-driven; expiry
        is left blank (IWCS auto-expires per voucher type).
        """
        amount_str = f"{amount:.2f}"
        return (
            f"Issue a First-Time-Deposit-Match voucher of ${amount_str} for "
            f"the customer with phone number {digits}, '{customer}'. "
            f"Steps: "
            f"(1) navigate from the customer's wallet view to "
            f"'Manage Promotions' → 'Manage Vouchers' (use the top-nav links "
            f"or the Wallet menu — do NOT log out, do NOT change customer); "
            f"(2) confirm the page header reads 'Manage vouchers' AND the "
            f"customer name shown is still '{customer}'; if either is wrong, "
            f"call done() with submitted=false and error_text describing what "
            f"you see; "
            f"(3) click the 'Add new' button ONCE; "
            f"(4) in the resulting form, find the 'Voucher type' dropdown "
            f"and select the option whose label is exactly: "
            f"\"{voucher_type}\". If that exact option is not in the dropdown, "
            f"call done() with submitted=false and error_text=\"voucher type "
            f"'{voucher_type}' not in dropdown\" — do NOT pick a similar one; "
            f"(5) find the 'Original amount' field and type {amount_str} "
            f"(no $ sign, no commas); "
            f"(6) the 'Description' field should auto-populate to "
            f"\"{description}\" — leave it as IWCS sets it; "
            f"(7) leave 'Expiry date' blank (IWCS expires the voucher "
            f"automatically per voucher type); "
            f"(8) click the 'Save' button on the voucher form ONCE; "
            f"(9) wait for the canvas to update, then read any "
            f"confirmation or error text and call done() with what you "
            f"observed. "
            f"CRITICAL: click 'Add new' and 'Save' AT MOST ONCE each. "
            f"Do NOT click them again even if you think nothing happened. "
            f"Do NOT modify any field other than Voucher type and Original "
            f"amount. Do NOT click any unrelated button (Cancel, Clear, "
            f"Logout, Search). The customer in context MUST remain "
            f"'{customer}' from start to finish."
        )

    def issue_voucher(
        self,
        phone:           str,
        voucher_type:    str,
        amount:          float,
        *,
        description:     str            = "",
        screenshot:      Optional[str]  = None,
    ) -> VoucherOutcome:
        """Issue a voucher of the given type and amount for the customer.

        Pre-condition: the customer must already be loaded in IWCS context
        from a prior verify_customer / deposit. This method does NOT
        re-look-up the customer — that would introduce extra Citrix
        round-trips and (worse) re-trigger the lookup form which can
        clear deposit state on some IWCS variants.

        Returns a VoucherOutcome whose ``error`` is non-null on any
        problem. Never raises out of the vision agent — wraps it like
        deposit() does so the orchestrator can record the outcome on
        the ledger and continue.
        """
        if self.read_only:
            raise WriteOperationDisabled(
                "issue_voucher() is disabled — client was opened in read-only mode"
            )

        if not isinstance(amount, (int, float)) or amount <= 0:
            raise ValueError(f"voucher amount must be positive number, got {amount!r}")
        if round(amount, 2) != amount:
            raise ValueError(
                f"voucher amount {amount} has sub-cent precision — round to cents first"
            )
        if not voucher_type or not voucher_type.strip():
            raise ValueError("voucher_type is required (the IWCS dropdown literal)")

        digits = "".join(ch for ch in phone if ch.isdigit())
        if not digits:
            raise ValueError("phone must contain digits")

        log.info(
            "issue_voucher: phone=%s type=%r amount=%.2f",
            digits, voucher_type, amount,
        )

        # Reuse the warm session — no fresh login.
        self._ensure_session()
        # NOTE: deliberately NOT calling self._reset_iwcs() here. Voucher
        # issuance assumes the customer is already in context from the
        # immediately-preceding deposit. _reset_iwcs would navigate back
        # to /apps and force a re-launch, which (a) costs a Citrix round
        # trip and (b) drops the customer context that the goal text
        # explicitly relies on.

        p = self._require_page()
        goal = self._build_voucher_goal(
            digits=digits,
            customer="(already in context)",  # see goal text — agent verifies
            voucher_type=voucher_type,
            description=description,
            amount=amount,
        )

        try:
            outcome = self.vision.run(
                p, goal, self._VOUCHER_RESULT_SCHEMA, read_only=False,
            )
        except (VisionAgentError, anthropic.APIError) as err:
            return VoucherOutcome(
                phone=digits,
                voucher_type=voucher_type,
                amount=amount,
                submitted=False,
                confirmation_text=None,
                error=(
                    f"vision agent raised during voucher issue: {err!s}. "
                    f"Manual reconciliation required — verify in IWCS Manage "
                    f"Vouchers whether the voucher was created."
                ),
                evidence_path=None,
            )

        evidence_path: Optional[Path] = None
        if screenshot and self.screenshots_dir:
            evidence_path = Path(self.screenshots_dir) / screenshot
            p.screenshot(path=str(evidence_path))

        r = outcome.result
        submitted        = bool(r.get("submitted"))
        confirmation     = r.get("confirmation_text")
        error_text       = r.get("error_text")
        notes            = r.get("notes", "")

        if not submitted:
            return VoucherOutcome(
                phone=digits, voucher_type=voucher_type, amount=amount,
                submitted=False, confirmation_text=confirmation,
                error=(error_text or notes or "voucher form not submitted"),
                evidence_path=evidence_path,
            )

        if error_text:
            return VoucherOutcome(
                phone=digits, voucher_type=voucher_type, amount=amount,
                submitted=True, confirmation_text=confirmation,
                error=f"IWCS reported: {error_text}",
                evidence_path=evidence_path,
            )

        log.info(
            "issue_voucher OK: phone=%s type=%r amount=%.2f confirmation=%r",
            digits, voucher_type, amount, confirmation,
        )
        return VoucherOutcome(
            phone=digits, voucher_type=voucher_type, amount=amount,
            submitted=True, confirmation_text=confirmation,
            error=None, evidence_path=evidence_path,
        )

    def _safe_read_balance_after(self, phone: str) -> Optional[float]:
        """Best-effort post-failure balance read so the operator has a starting
        point for manual reconciliation. Never raises — returns None on any
        error. Caller already in an error path; we don't want to compound it."""
        try:
            wr = self.verify_customer(phone)
            return wr.balance
        except Exception as err:
            log.warning("post-failure balance read for %s failed: %s", phone, err)
            return None
