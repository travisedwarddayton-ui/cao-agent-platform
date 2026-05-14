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
    """What we read off the IWCS customer banner.

    Frame 020 of the 2026-04-22 walkthrough shows ~20 fields. We model
    the ones that are regulatorily significant for sportsbook ops (G-6).
    All compliance fields default to None → "unknown" → wallet_compliance_block
    treats them as a refusal so we never silently deposit on missing reads.
    """
    phone:    str                       # digits-only
    customer: Optional[str]             # None if IWCS did not return a name
    balance:  Optional[float]           # None if not found
    # Compliance reads (G-6). None == not yet read / unknown == refuse.
    account_status:     Optional[str]   = None    # 'Open' / 'Closed' / 'Suspended'
    can_log_on:         Optional[bool]  = None    # IWCS shows yes/no
    excluded_areas:     Optional[str]   = None    # '' = no exclusions
    suspension:         Optional[str]   = None    # '' = no suspension
    failed_clawbacks:   Optional[str]   = None    # 'RS/PM' format, e.g. '0/0'
    verification_state: Optional[str]   = None    # 'Done manually' etc.
    language:           Optional[str]   = None    # customer language preference


def wallet_compliance_block(wr: "WalletRecord") -> Optional[str]:
    """Return a refusal reason if the customer banner shows any
    flag that should block a deposit; None when the row is clean (G-6).

    Conservative posture: missing / unparseable fields → refuse. The
    cost of a false positive is "operator investigates"; the cost of
    a false negative is a regulatory violation (depositing to a
    closed / locked / self-excluded customer).
    """
    # account_status MUST be 'Open' (case-insensitive).
    status = (wr.account_status or "").strip()
    if not status:
        return "compliance: account_status not read — refusing"
    if status.lower() != "open":
        return f"compliance: account_status is {status!r} (must be Open) — refusing"

    # can_log_on MUST be True. None → unknown → refuse.
    if wr.can_log_on is None:
        return "compliance: can_log_on not read — refusing"
    if wr.can_log_on is not True:
        return "compliance: customer cannot log on (account is locked) — refusing"

    # excluded_areas MUST be empty.
    if wr.excluded_areas is None:
        return "compliance: excluded_areas not read — refusing"
    if wr.excluded_areas.strip():
        return f"compliance: customer has excluded areas {wr.excluded_areas!r} (self-exclusion) — refusing"

    # suspension MUST be empty.
    if wr.suspension is None:
        return "compliance: suspension not read — refusing"
    if wr.suspension.strip():
        return f"compliance: active suspension ({wr.suspension!r}) — refusing"

    # failed_clawbacks must be parseable AND zero/zero.
    fc = (wr.failed_clawbacks or "").strip()
    if not fc:
        return "compliance: failed_clawbacks not read — refusing"
    # Accepted format: "<int>/<int>" — both must be 0.
    import re as _re
    m = _re.match(r"^\s*(\d+)\s*/\s*(\d+)\s*$", fc)
    if not m:
        return f"compliance: failed_clawbacks {fc!r} not in 'N/N' format — refusing"
    rs, pm = int(m.group(1)), int(m.group(2))
    if rs > 0 or pm > 0:
        return f"compliance: customer has failed clawbacks ({fc}) — refusing"

    return None


@dataclass(frozen=True)
class DepositOutcome:
    phone:           str
    amount:          float
    balance_before:  Optional[float]
    balance_after:   Optional[float]
    evidence_path:   Optional[Path]
    error:           Optional[str]
    # IWCS journal entry / transaction reference number captured from the
    # post-submit confirmation banner. None when IWCS shows no such number
    # (some Adjust Balance variants don't), or when the vision agent
    # couldn't read it. Threads through to winin_customers.transactions[i].
    # execution.txId for cross-system audit backlinks.
    ledger_ref:      Optional[str] = None


@dataclass(frozen=True)
class OperatorRoleCheckResult:
    """Outcome of CitrixClient.verify_operator_role (G-4).

    The startup guard probes whether the configured bot operator can
    actually see the Adjust Balance and Manage Vouchers entry points
    on a known-good customer. If either is missing, the role is wrong
    (e.g. Back-Office instead of Terminal Operator) and execute mode
    must NOT be entered.
    """
    ok:                       bool
    adjust_balance_visible:   bool
    manage_vouchers_visible:  bool
    notes:                    str
    error:                    Optional[str]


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

        # If StoreFront's session cookie is still valid (e.g. /iwcs-full-login
        # ran recently and left a valid auth ticket in this browser context,
        # OR the prior verify_customer left us mid-flow on a logged-in page),
        # the goto above redirects past the login form. In that case there's
        # no #username field to fill — skip credential typing and proceed
        # directly to launch_iwcs.
        #
        # Pre-fix this hung 30s on p.fill("#username", ...) every /verify
        # call when the cookie was valid, returning HTTP 500 to the caller
        # and silently keeping the system broken.
        try:
            p.wait_for_selector(self.selectors.username_input, state="visible", timeout=3_000)
            login_form_present = True
        except PwTimeout:
            login_form_present = False
            log.info("StoreFront login skipped — session already valid (url=%s)", p.url)

        if login_form_present:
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
    # G-6: extended to read compliance-significant fields off the IWCS
    # customer banner. All compliance fields are nullable — when the agent
    # cannot read them, the downstream `wallet_compliance_block` treats
    # null as a refusal (conservative posture; we never silently deposit
    # on missing reads).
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
            "account_status": {
                "type": ["string", "null"],
                "description": "Value of the 'Account status:' field on the customer banner — 'Open', 'Closed', 'Suspended', etc. Null if you cannot locate the field."
            },
            "can_log_on": {
                "type": ["boolean", "null"],
                "description": "Value of the 'Can log on:' field on the customer banner — true if it reads 'yes', false if 'no', null if you cannot locate the field."
            },
            "excluded_areas": {
                "type": ["string", "null"],
                "description": "Value of the 'Excluded areas:' field — the literal text shown (empty string if blank). Null if you cannot locate the field."
            },
            "suspension": {
                "type": ["string", "null"],
                "description": "Value of the 'Suspension:' field — empty string when no suspension is shown. Null if you cannot locate the field."
            },
            "failed_clawbacks": {
                "type": ["string", "null"],
                "description": "Value of the 'Failed clawbacks (RS/PM):' field, e.g. '0/0', '1/2'. Null if you cannot locate the field."
            },
            "verification_state": {
                "type": ["string", "null"],
                "description": "Value of the 'Verification state:' field, e.g. 'Done manually'. Null if you cannot locate the field."
            },
            "language": {
                "type": ["string", "null"],
                "description": "Value of the 'Language:' field, e.g. 'USA English' or 'Spanish'. Null if you cannot locate the field."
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
            f"the customer name, current balance, AND the compliance fields on the "
            f"customer banner. Steps: "
            f"(1) click anywhere on the wallet canvas to give it keyboard focus; "
            f"(2) type the digits {digits} (no spaces, no dashes); "
            f"(3) press Enter to submit the lookup; "
            f"(4) look at the customer-info banner that appears at the top of the "
            f"page and call done() with the visible values for: "
            f"  - customer (full name) "
            f"  - balance (Trading balance, as a number; no $ sign) "
            f"  - account_status (the 'Account status:' field — typically 'Open') "
            f"  - can_log_on (the 'Can log on:' field — true if 'yes', false if 'no') "
            f"  - excluded_areas (the 'Excluded areas:' field — the literal text "
            f"    shown; empty string when blank) "
            f"  - suspension (the 'Suspension:' field — empty string when blank) "
            f"  - failed_clawbacks (the 'Failed clawbacks (RS/PM):' field — e.g. '0/0') "
            f"  - verification_state (the 'Verification state:' field) "
            f"  - language (the 'Language:' field) "
            f"For ANY field you cannot clearly read, return null — do NOT guess. "
            f"If the canvas shows '(not found)' or no customer is returned, call "
            f"done() with all fields set to null. "
            f"Do NOT click Adjust Balance or any other write button. "
            f"Do NOT click anything other than the search input and Enter."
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

        # G-6 compliance reads. Each is forwarded onto the WalletRecord
        # untouched (None when the agent could not read it). The downstream
        # `wallet_compliance_block` is the gate that interprets these.
        def _str_or_none(v: object) -> Optional[str]:
            return v if isinstance(v, str) else None

        def _bool_or_none(v: object) -> Optional[bool]:
            return v if isinstance(v, bool) else None

        log.info(
            "verify_customer phone=%s → customer=%r balance=%s status=%r can_log_on=%s "
            "(vision steps=%d, in=%d out=%d cache_hits=%d)",
            digits, customer, balance_f,
            r.get("account_status"), r.get("can_log_on"),
            outcome.steps, outcome.input_tokens, outcome.output_tokens, outcome.cache_hits,
        )
        return WalletRecord(
            phone=digits, customer=customer, balance=balance_f,
            account_status     = _str_or_none(r.get("account_status")),
            can_log_on         = _bool_or_none(r.get("can_log_on")),
            excluded_areas     = _str_or_none(r.get("excluded_areas")),
            suspension         = _str_or_none(r.get("suspension")),
            failed_clawbacks   = _str_or_none(r.get("failed_clawbacks")),
            verification_state = _str_or_none(r.get("verification_state")),
            language           = _str_or_none(r.get("language")),
        )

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
            "ledger_ref": {
                "type": ["string", "null"],
                "description": "IWCS journal entry / transaction reference number shown on the post-submit confirmation (often a numeric or alphanumeric ID labelled 'Transaction ID', 'Reference', 'Journal #', or shown beside the success banner). Null if no such number is visible.",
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
        "required": ["submitted", "balance_after", "confirmation_text", "ledger_ref", "error_text", "notes"],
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
        external_ref:   Optional[str] = None,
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

        # G-5: Reason field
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
        else:
            reason_step = ""
            reason_invariant = ""

        # G-8: External reference field. Cross-system traceability — the
        # caller usually passes the originating Gmail messageId so an
        # IWCS auditor can backlink directly to the source email.
        if external_ref and str(external_ref).strip():
            ext_clean = str(external_ref).strip()
            ext_ref_step = (
                f"(5c) find the field labelled 'External reference' on the "
                f"Adjust Balance form and type this exact string into it: "
                f"\"{ext_clean}\". This is the cross-system audit reference. "
            )
        else:
            ext_clean = ""
            ext_ref_step = ""

        # Allowed-fields clause assembled from whichever optional fields
        # were enabled so the do-not-modify guard doesn't block them.
        allowed_parts = [
            "the 'Transaction class' dropdown",
            "the 'Transaction type' dropdown",
            "the amount/value field",
        ]
        if reason_step:
            allowed_parts.append("the Reason field")
        if ext_ref_step:
            allowed_parts.append("the 'External reference' field")
        # Oxford-comma + 'and' join.
        if len(allowed_parts) == 1:
            allowed_fields = allowed_parts[0]
        elif len(allowed_parts) == 2:
            allowed_fields = " and ".join(allowed_parts)
        else:
            allowed_fields = ", ".join(allowed_parts[:-1]) + ", and " + allowed_parts[-1]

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
            f"{ext_ref_step}"
            f"(6) click the final Submit/Confirm button on the Adjust Balance form ONCE; "
            f"(7) wait for the canvas to update, then read the new balance, any "
            f"confirmation or error text, AND any IWCS transaction reference / "
            f"journal entry number shown on the confirmation (often labelled "
            f"'Transaction ID', 'Reference', 'Journal #', or similar — return "
            f"it verbatim in ledger_ref, or null if no such number is visible). "
            f"Then call done() with what you observed. "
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
        external_ref:       Optional[str] = None,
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

        # ── (3b) compliance gate (G-6) ──────────────────────────────────────
        # Customer banner may indicate the account is closed, locked,
        # self-excluded, suspended, or has failed clawbacks. Depositing in
        # any of those states is a regulatory issue. Conservative posture:
        # missing reads (None) → refuse.
        compliance_reason = wallet_compliance_block(wallet_before)
        if compliance_reason is not None:
            log.warning("deposit refused on compliance: %s (phone=%s)", compliance_reason, digits)
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=wallet_before.balance, balance_after=None,
                evidence_path=None,
                error=compliance_reason,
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
            external_ref=external_ref,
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
        ledger_ref_raw   = r.get("ledger_ref")
        error_text       = r.get("error_text")
        notes            = r.get("notes", "")
        balance_after_f: Optional[float] = (
            float(balance_after) if isinstance(balance_after, (int, float)) else None
        )
        ledger_ref: Optional[str] = (
            ledger_ref_raw.strip() if isinstance(ledger_ref_raw, str) and ledger_ref_raw.strip() else None
        )

        log.info(
            "deposit: phone=%s amount=%.2f submitted=%s before=%.2f after=%s "
            "ledger_ref=%r confirmation=%r error=%r notes=%r (vision steps=%d)",
            digits, amount, submitted, balance_before, balance_after_f,
            ledger_ref, confirmation, error_text, notes, outcome.steps,
        )

        # ── (5) Python-side delta check — never trust vision math ────────────
        if not submitted:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=balance_after_f,
                evidence_path=evidence_path,
                error=f"vision agent did not submit the form (notes: {notes!r})",
                ledger_ref=ledger_ref,
            )
        if error_text:
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=balance_after_f,
                evidence_path=evidence_path,
                error=f"IWCS reported an error: {error_text!r}",
                ledger_ref=ledger_ref,
            )
        if balance_after_f is None:
            # Submitted, but we can't confirm the new balance. Don't claim
            # success — surface the ambiguity for human reconciliation.
            return DepositOutcome(
                phone=digits, amount=amount,
                balance_before=balance_before, balance_after=None,
                evidence_path=evidence_path,
                error="deposit was submitted but post-submit balance could not be read",
                ledger_ref=ledger_ref,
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
                ledger_ref=ledger_ref,
            )
        return DepositOutcome(
            phone=digits, amount=amount,
            balance_before=balance_before, balance_after=balance_after_f,
            evidence_path=evidence_path,
            error=None,
            ledger_ref=ledger_ref,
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
        note:              Optional[str] = None,
    ) -> str:
        """Render the issue-voucher goal string for the vision agent.

        Pure function — unit-testable without spinning up Citrix. The
        prompt mirrors Carlos's 6-step manual flow on Manage Vouchers
        (transcript lines 101–110): the customer is already in context
        from the prior verify/deposit, so the agent navigates to the
        Manage Vouchers tab, hits Add new, picks the dropdown literal,
        types the amount, and saves.

        G-2: when ``note`` is non-empty, also instructs the agent to type
        the note into the voucher Reason textarea (frame 024 shows it as
        a separate field from Description).

        G-9: Description fallback — if IWCS doesn't auto-populate the
        Description field on this voucher type, the agent types it from
        the spec rather than leaving it blank.
        """
        amount_str = f"{amount:.2f}"

        # G-2: voucher Reason
        if note and note.strip():
            note_clean = note.strip()
            reason_step = (
                f"(7b) find the 'Reason' textarea on the voucher form and type "
                f"this exact string into it: \"{note_clean}\". This is the "
                f"audit-trail signal — do NOT skip. "
            )
            allowed_after = (
                "Voucher type, Original amount, Description (only if blank), "
                "and Reason"
            )
        else:
            reason_step = ""
            allowed_after = (
                "Voucher type, Original amount, and Description (only if blank)"
            )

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
            f"(6) check the 'Description' field. If IWCS auto-populated it "
            f"to \"{description}\" or similar, leave it. If the Description "
            f"field is blank after selecting the voucher type, type "
            f"\"{description}\" into it; "
            f"(7) leave 'Expiry date' blank (IWCS expires the voucher "
            f"automatically per voucher type); "
            f"{reason_step}"
            f"(8) click the 'Save' button on the voucher form ONCE; "
            f"(9) wait for the canvas to update, then read any "
            f"confirmation or error text and call done() with what you "
            f"observed. "
            f"CRITICAL: click 'Add new' and 'Save' AT MOST ONCE each. "
            f"Do NOT click them again even if you think nothing happened. "
            f"Do NOT modify any field other than {allowed_after}. "
            f"Do NOT click any unrelated button (Cancel, Clear, "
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
        note:            Optional[str]  = None,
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
            note=note,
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

    # ─── Operator-role startup guard (G-4) ─────────────────────────────────

    _OPERATOR_ROLE_CHECK_SCHEMA: dict = {
        "type": "object",
        "properties": {
            "adjust_balance_visible": {
                "type": "boolean",
                "description": "True iff the 'Adjust Balance' button is visible on the customer's wallet page.",
            },
            "manage_vouchers_visible": {
                "type": "boolean",
                "description": "True iff a 'Manage Vouchers' link / tab / menu item is visible (Wallet menu, top-nav, or Manage Promotions).",
            },
            "notes": {
                "type": "string",
                "description": "One-sentence description of what you observed.",
            },
        },
        "required": ["adjust_balance_visible", "manage_vouchers_visible", "notes"],
        "additionalProperties": False,
    }

    def verify_operator_role(self, test_phone: str) -> OperatorRoleCheckResult:
        """Cheap detective control: confirm the configured operator can
        see Adjust Balance + Manage Vouchers on a known-good customer.

        The orchestrator calls this BEFORE flipping into execute mode
        for the first time on a given CitrixClient instance. If the
        configured credentials happen to bind to an account with the
        wrong BTI Operator role (e.g. a Back-Office user), the deposit
        form won't render the right buttons and we'd waste rows
        discovering it row-by-row.

        Pure read — never enters write paths regardless of read_only.
        Returns a structured result; never raises.

        **Caching:** once a check passes for a given (client, phone)
        combination, the result is cached for the lifetime of the
        client. The role doesn't change cycle-over-cycle; we don't
        burn vision tokens every poll interval. A failure is NOT
        cached — failures retry on the next call so a transient
        Citrix glitch doesn't permanently lock the supervisor out of
        execute mode.
        """
        cache_key = ("verify_operator_role", test_phone)
        cached = getattr(self, "_role_check_cache", {}).get(cache_key)
        if cached is not None and cached.ok:
            log.debug("verify_operator_role: cache hit for phone=%s", test_phone)
            return cached
        digits = "".join(ch for ch in test_phone if ch.isdigit())
        if not digits:
            return OperatorRoleCheckResult(
                ok=False, adjust_balance_visible=False, manage_vouchers_visible=False,
                notes="", error="test_phone has no digits",
            )

        try:
            self._ensure_session()
            self._reset_iwcs()
            p = self._require_page()
            goal = (
                f"This is a startup health check — DO NOT click any write "
                f"buttons. Look up phone number {digits} in the Integrated "
                f"Wallet. Steps: "
                f"(1) click anywhere on the wallet canvas to give it focus; "
                f"(2) type the digits {digits} (no spaces, no dashes); "
                f"(3) press Enter to submit the lookup; "
                f"(4) inspect the resulting customer page and call done() "
                f"with two boolean observations: "
                f"  - adjust_balance_visible: is the 'Adjust Balance' "
                f"    button visible on the page? "
                f"  - manage_vouchers_visible: is a 'Manage Vouchers' "
                f"    entry point visible (a link, tab, or menu item — "
                f"    typically under Wallet or Manage Promotions)? "
                f"Also include a one-sentence notes string. "
                f"Do NOT click Adjust Balance, Add new, Save, or any "
                f"write button. This is read-only."
            )
            outcome = self.vision.run(
                p, goal, self._OPERATOR_ROLE_CHECK_SCHEMA, read_only=True,
            )
        except (VisionAgentError, anthropic.APIError) as err:
            return OperatorRoleCheckResult(
                ok=False, adjust_balance_visible=False, manage_vouchers_visible=False,
                notes="", error=f"role check failed: {err!s}",
            )

        r = outcome.result
        ab = bool(r.get("adjust_balance_visible"))
        mv = bool(r.get("manage_vouchers_visible"))
        notes = r.get("notes", "") or ""
        result = OperatorRoleCheckResult(
            ok=ab and mv,
            adjust_balance_visible=ab,
            manage_vouchers_visible=mv,
            notes=notes,
            error=None if (ab and mv) else (
                f"insufficient operator role — adjust_balance_visible={ab}, "
                f"manage_vouchers_visible={mv}. Notes: {notes!r}"
            ),
        )
        # Cache success only — a failure may be transient (Citrix flake);
        # retrying on the next cycle is the safe behaviour.
        if result.ok:
            cache = getattr(self, "_role_check_cache", None)
            if cache is None:
                cache = {}
                self._role_check_cache = cache  # type: ignore[attr-defined]
            cache[cache_key] = result
        return result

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
