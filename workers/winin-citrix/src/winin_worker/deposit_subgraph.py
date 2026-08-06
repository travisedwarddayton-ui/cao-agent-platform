"""LangGraph subgraph for the /deposit endpoint.

Background
==========
The 2026-05-19 freewheeling-VisionAgent /deposit endpoint burned 80-150
Anthropic calls per deposit, took 5-15 minutes, and routinely failed on
IWCS's hover-only Wallet dropdown because the agent's only navigation
primitive (`click(x,y)`) physically cannot keep an HTML :hover dropdown
open while the cursor traverses dead space.

This subgraph replaces the monolithic vision loop with an explicit
LangGraph state machine. ~70% of the deposit flow is deterministic
xdotool navigation against a fixed IWCS layout (1920×1080 Xvfb); the
vision agent is only invoked at the read-from-screen boundaries:

  • Reading the current trading balance from the wallet banner.
  • Confirming the Adjust Balance form is rendered (post-navigation
    sanity check).
  • Reading the post-submit balance + confirmation banner +
    ledger reference.

That reduces opus-call count per deposit from ~100 to ~4, cuts cost
from ~$15-30 to ~$0.50-1.50, and makes navigation deterministic /
testable / replayable.

Source-of-truth for coordinates
===============================
The coordinate values in DEFAULT_COORDS were calibrated against the
2026-05-19 Winin Zoom walkthrough recording. Frames are stored at:

  gs://hivemind-travis-memory-eu/evidence/cao/walkthroughs/
    2026-05-19-winin-deposit-flow/frames-1per3s/

LanceDB video_id: `2026-05-19-winin-deposit-flow` (table `frames`,
embedded via voyage-multimodal-3 — searchable via
`~/.claude/hivemind/index-frames.py search <query>`).

If IWCS changes layout, regenerate the calibration: run a single deposit
in observe mode, sample the screenshots at each node, and update
DEFAULT_COORDS. The `discover_coords` node provides an optional
vision-based fallback for safe recovery when coords look stale.

Carlos's canonical workflow (preserved verbatim, from
project_winin_workflow_canonical memory):

  7.  In IWCS, search by phone; visually verify customer's name matches
      the email.   ← done by TS graph's verify_customer node before /deposit
  8.  Wallet → Adjust Balance.
  9.  Set Transaction class = "Financial adjustment".
  10. Set Transaction type = "MFCM Top up of credit account - manual".
  11. Type deposit amount in "Amount to be credited".
  12. Type Reason in "Reason" field: "{CustomerName} M/D/YYYY h:MMam Dev".
  13. Click "Adjust account".
  14. (post-deposit) Reply to Gmail email — handled by TS notify module.
"""

from __future__ import annotations

import logging
import os
import subprocess
import time
from typing import Any, Optional, TypedDict

from langgraph.graph import END, StateGraph

from .xvfb_page import XvfbPage

log = logging.getLogger(__name__)


class DepositReadError(RuntimeError):
    """A screen read (deterministic clipboard, or the opt-in vision fallback)
    could not produce a trusted value — nodes catch this and fail closed.

    Defined locally so this module imports WITHOUT the vision_agent →
    anthropic/playwright chain; the vision fallback is lazy-imported only on the
    opt-in backend. Mirrors voucher_subgraph.VoucherError / search_subgraph.SearchError."""


# ─── State ──────────────────────────────────────────────────────────────────


class DepositState(TypedDict, total=False):
    """State threaded through the deposit subgraph."""

    _run_id:         Optional[str]   # process-ledger run correlation (traced wrapper)
    _seq:            Optional[int]
    # ── Inputs (set by the /deposit handler) ──
    phone:           str
    amount:          float
    note:            Optional[str]
    external_ref:    Optional[str]
    idempotency_key: Optional[str]
    # OBSERVE MODE: fill the Adjust Balance form and run the pre-commit money
    # gate, then STOP — the irreversible Save click is made structurally
    # unreachable (the graph routes to END instead of click_adjust_account).
    # This is the plan's S4 dry-run: prove the form fills correctly on a real
    # customer with ZERO money risk. No money can move when this is True because
    # the click node is never on the executed path.
    observe_only:    Optional[bool]
    no_effect:       Optional[bool]   # balance unchanged: the post did NOT take
    window_normalized: Optional[bool]
    observed:        Optional[bool]   # set when an observe-mode run completed the fill
    _dup_store:      Any             # test injection for the double-post gate
    # identity gate for the pre-post sync search. LangGraph drops undeclared
    # keys, so without this the name would silently arrive as None again.
    expected_name:   Optional[str]
    _sync_fn:        Any             # test injection for the P3.1 live pre-post sync
    _net_store:      Any             # test injection for the net-reconciliation gate
    expected_net_cents: Optional[int] # same-day expected ATH-deposit net (from TS)
    over_credited:   Optional[int]    # set by CONFIRM when net exceeds expected
    needs_review:    Optional[bool]

    # ── Coordinates (populated from DEFAULT_COORDS at start, optionally
    #     overridden by discover_coords on retry/fallback). All values are
    #     centers of clickable / typable regions on a 1920×1080 Xvfb. ──
    coords:          dict[str, tuple[int, int]]

    # ── Reads from the screen at each vision-touching node. ──
    balance_before:  Optional[float]
    balance_after:   Optional[float]
    confirmation_text: Optional[str]
    ledger_ref:      Optional[str]

    # ── Internal: dropdown values VERIFIED this run by the select_* nodes and
    #    re-asserted by the pre-commit gate. Declared so langgraph persists them
    #    across node boundaries (undeclared keys are dropped by the StateGraph). ──
    _tx_class_verified: Optional[str]
    _tx_type_verified:  Optional[str]
    _tx_class_value:    Optional[str]
    _tx_type_value:     Optional[str]
    _nav_attempts:      Optional[int]     # wallet→Adjust-Balance navigation tries (hover race)
    _form_confirmed:    Optional[bool]    # Adjust Balance form PROVEN on screen (verify → router)
    _amount_readback:   Optional[float]   # pre-click typed-amount read-back (type_amount → gate)
    _live_ground_ok:    Optional[bool]    # live IWCS balance grounded the save decision (ground node → gate)
    _live_balance:      Optional[float]   # the live on-form Trading balance the decision was grounded in

    # ── Terminal markers. ──
    submit_dispatched: Optional[bool] # set BEFORE the irreversible click — crash evidence
    submitted:       bool
    error:           Optional[str]
    effect_verified: Optional[bool]   # set True ONLY when the balance moved by the exact amount

    # ── Housekeeping. ──
    screenshots:     list[str]
    page:            Any           # XvfbPage — passed through, not serialized


# ─── Calibrated coordinates ─────────────────────────────────────────────────
#
# These are placeholders to be filled in from the 2026-05-19 Winin
# walkthrough frame analysis. Each (x, y) pair is the CENTER of the
# clickable / typable region. Calibration procedure documented in
# docs/sportsbook/iwcs-coordinate-calibration.md (TODO).

DEFAULT_COORDS: dict[str, tuple[int, int]] = {
    # IWCS sub-nav (after StoreFront login, on Customer details view)
    "wallet_tab":                  (0, 0),   # TODO sample frames where dropdown is closed
    "adjust_balance_item":         (0, 0),   # TODO sample frame where Wallet dropdown is open

    # Banner read region (top-of-page customer info — vision agent reads this)
    "balance_banner_region":       (0, 0),   # not for clicking; reference only

    # Adjust Balance form fields
    "transaction_class_dropdown":  (0, 0),
    "transaction_type_dropdown":   (0, 0),
    "amount_input":                (0, 0),
    "reason_input":                (0, 0),
    "external_ref_input":          (0, 0),
    "adjust_account_button":       (0, 0),
}


def _load_calibrated_coords() -> dict[str, tuple[int, int]]:
    """Try to load coords from the calibration JSON at startup. Falls back
    to DEFAULT_COORDS placeholders so test imports don't crash. Production
    sidecars MUST run ``python -m winin_worker.iwcs_calibrate`` once before
    /deposit can succeed — the placeholder (0,0) coords would xdotool-click
    in the top-left corner and bounce the subgraph off the first node."""
    try:
        from .iwcs_calibrate import load_coords
        loaded = load_coords()
    except Exception as err:
        log.warning("deposit_subgraph: couldn't import iwcs_calibrate (%s); using DEFAULT_COORDS", err)
        return dict(DEFAULT_COORDS)

    if loaded is None:
        log.warning(
            "deposit_subgraph: no calibration file found at default path — "
            "run `python -m winin_worker.iwcs_calibrate` once on the sidecar. "
            "Falling back to DEFAULT_COORDS (placeholders; /deposit will fail "
            "at wallet_tab hover)."
        )
        return dict(DEFAULT_COORDS)

    # Merge: calibrated coords win; placeholder DEFAULT_COORDS fills any keys
    # the calibration file is missing (so a partial calibration still loads).
    merged = dict(DEFAULT_COORDS)
    merged.update(loaded)
    return merged


# Eagerly-loaded coords. Picked up at module import; redeploy + restart to
# refresh. (We don't reload-per-request because the cost of a stat() syscall
# on every /deposit isn't worth it and recalibration is an explicit operation.)
_CALIBRATED_COORDS = _load_calibrated_coords()


# IWCS dropdown values. The form DEFAULTS to class="Payment" / type="MPCM:
# Cheque withdrawal"; the deposit path SELECTS these two (see select_* nodes).
# Literals verified verbatim against the live 23.21.2.1 console (atlas 2026-07-05)
# — note the COLON in the type. DO NOT change without re-confirming the live labels.
TRANSACTION_CLASS = "Financial adjustment"
TRANSACTION_TYPE  = "MFCM: Top up of credit account - manual"

# Settle time after a dropdown selection commits: JSF fires onchange → an AJAX
# round-trip reloads the dependent options / re-renders the form. Must clear the
# ~180ms-RTT Winin link plus server render before we re-read the new value.
_AJAX_SETTLE = float(os.environ.get("WININ_DEPOSIT_AJAX_SETTLE", "2.0"))

# Per-deposit ceiling in the pre-commit money gate (assert_ready_to_post).
#
# NO CAP by default (owner decision, 2026-07-27). Previously 500.0, while
# config.py read a DIFFERENT variable (WININ_MAX_DEPOSIT_AMOUNT=5000) that this
# gate never consulted — so the configured number was decorative and the enforced
# one was invisible. One name now, and it is unset unless a tenant sets it.
#
# What this gate no longer catches: a mis-parsed email amount reaching the one
# irreversible click. $5.00 read as $500.00 is a single OCR/parse slip away, and
# the walkthrough deposits were $5-$130. The remaining defences are the live
# duplicate scan, the pre-click amount verify, ground_on_live_state, and the
# post-commit strict_zero_check — all of which check that the amount we INTENDED
# was posted, none of which question whether the intent itself was sane.
# Set WININ_MAX_DEPOSIT (or WININ_MAX_DEPOSIT_AMOUNT) to a positive number to
# restore the circuit-breaker.
def _deposit_cap() -> float:
    raw = (os.environ.get("WININ_MAX_DEPOSIT")
           or os.environ.get("WININ_MAX_DEPOSIT_AMOUNT") or "").strip()
    if not raw or raw.lower() in ("0", "none", "off", "unlimited"):
        return float("inf")
    try:
        v = float(raw)
    except ValueError:
        return float("inf")
    return v if v > 0 else float("inf")


WININ_MAX_DEPOSIT = _deposit_cap()


# ─── xdotool helpers ────────────────────────────────────────────────────────


def _xdotool(*args: str, sleep_after: float = 0.1) -> None:
    """Run xdotool against the Xvfb display. Raises on non-zero exit so the
    subgraph can route to a clean error node rather than partial state."""
    subprocess.run(
        ["xdotool", *args],
        check=True,
        env={"DISPLAY": ":99", "PATH": "/usr/bin:/bin"},
    )
    if sleep_after > 0:
        time.sleep(sleep_after)


def _mouse_move(x: int, y: int, dwell: float = 0.1) -> None:
    _xdotool("mousemove", str(x), str(y), sleep_after=dwell)


def _click(x: int, y: int, dwell_before: float = 0.1, dwell_after: float = 0.3) -> None:
    """Click at (x,y) — moves the cursor first (so any :hover state can settle),
    then issues the button-1 click. The two-phase pattern is what defeats the
    IWCS hover-dropdown bug: a single `xdotool click` jumps + clicks atomically
    and the dropdown :hover dismisses during the jump."""
    _xdotool("mousemove", str(x), str(y), sleep_after=dwell_before)
    _xdotool("click", "1", sleep_after=dwell_after)


def _type(text: str) -> None:
    _xdotool("type", "--delay", "30", text, sleep_after=0.15)


def _key(key: str) -> None:
    _xdotool("key", key, sleep_after=0.1)


# ─── Vision helpers ─────────────────────────────────────────────────────────


_BALANCE_READ_SCHEMA = {
    "type": "object",
    "properties": {
        "balance": {
            "type": ["number", "null"],
            "description": "Trading balance shown on the IWCS customer banner, in dollars. Read it as a number — no $ sign, no commas. Null if you can't read it.",
        },
        "customer_name": {
            "type": ["string", "null"],
            "description": "Full name shown on the banner. Null if not visible.",
        },
    },
    "required": ["balance", "customer_name"],
    "additionalProperties": False,
}


_FORM_VISIBLE_SCHEMA = {
    "type": "object",
    "properties": {
        "form_visible": {
            "type": "boolean",
            "description": (
                "True ONLY if the Adjust Balance form is visible. Critical "
                "discriminator: the Adjust Balance form has BOTH an 'Amount to "
                "be credited' input AND an 'Adjust account' submit button. The "
                "nearby Transactions search page has the same 'Transaction "
                "class' / 'Transaction type' dropdown labels but its submit "
                "button reads 'Search' and it lacks the Amount field — DO NOT "
                "mark form_visible=true on Transactions search."
            ),
        },
        "page_title": {
            "type": ["string", "null"],
            "description": (
                "The orange heading text in the top-left content area below the "
                "blue sub-nav (e.g. 'Customer search', 'Customer details', "
                "'Transactions search', 'Balance history', 'Adjust Balance'). "
                "Carlos's walkthrough frames confirm this is the most reliable "
                "page discriminator. Return verbatim or null if not visible."
            ),
        },
        "submit_button_label": {
            "type": ["string", "null"],
            "description": (
                "Verbatim text of the primary submit button on this form. "
                "Expected: 'Adjust account' for the Adjust Balance form. Other "
                "wallet pages have 'Search' or different button text — return "
                "what you see verbatim. Null if no submit-like button is visible."
            ),
        },
        "transaction_class_value": {
            "type": ["string", "null"],
            "description": "Current value shown in the Transaction class dropdown. Pre-set on the Adjust Balance form to 'Financial adjustment'.",
        },
        "transaction_type_value": {
            "type": ["string", "null"],
            "description": "Current value shown in the Transaction type dropdown. Pre-set on the Adjust Balance form to 'MFCM Top up of credit account - manual'.",
        },
        "amount_field_empty": {
            "type": "boolean",
            "description": "True if an 'Amount to be credited' input is present AND empty. False if the input is missing OR pre-filled.",
        },
        "amount_value": {
            "type": ["number", "null"],
            "description": "The numeric value currently shown in the 'Amount to be credited' input (read back to verify the typed amount before posting). Null if unreadable.",
        },
        "trading_balance": {
            "type": ["number", "null"],
            "description": "IWCS's live 'Trading balance' from the balance panel on the Adjust-balance form (e.g. 8.28). This is the customer's realtime server-side balance on this very screen — read to ground the pre-click save decision. Null if unreadable.",
        },
    },
    "required": [
        "form_visible",
        "page_title",
        "submit_button_label",
        "transaction_class_value",
        "transaction_type_value",
        "amount_field_empty",
    ],
    "additionalProperties": False,
}


_CONFIRMATION_SCHEMA = {
    "type": "object",
    "properties": {
        "balance_after": {
            "type": ["number", "null"],
            "description": "New trading balance the IWCS canvas displays after the Adjust account submit. Read as a number; null if not visible.",
        },
        "confirmation_text": {
            "type": ["string", "null"],
            "description": "Verbatim success banner text if visible (e.g. 'Deposit posted successfully'). Null if no banner shows.",
        },
        "ledger_ref": {
            "type": ["string", "null"],
            "description": (
                "IWCS journal / transaction reference shown on the post-submit "
                "confirmation. Carlos's canonical format is 'JO-NNNNN' (e.g. "
                "JO-86021, JO-85957) as observed on the Wallet → Transactions "
                "search results page. Other observed formats include numeric "
                "Transaction IDs (e.g. 1094693). Return whichever ref is "
                "shown verbatim. Null if no reference is visible."
            ),
        },
        "error_text": {
            "type": ["string", "null"],
            "description": "Verbatim text of any error/red-banner the canvas shows. Null if none.",
        },
    },
    "required": ["balance_after", "confirmation_text", "ledger_ref", "error_text"],
    "additionalProperties": False,
}


def _read_with_vision(page: XvfbPage, goal: str, schema: dict, max_steps: int) -> dict:
    """Run a tightly-scoped vision agent for a single read-only screen
    inspection. Different model/effort tuning than the legacy freewheel:
    haiku-class is enough for "look at the screen and extract these fields",
    and effort=low keeps the bill predictable."""
    import os
    # Lazy import keeps this module free of the anthropic/playwright chain at
    # import time; only the opt-in *+vision backends ever reach here.
    from .vision_agent import VisionAgent, VisionAgentError
    agent = VisionAgent(
        model=os.environ.get("WININ_SUBGRAPH_READ_MODEL", "claude-opus-4-7"),
        effort="medium",
        max_steps=max_steps,
    )
    try:
        result = agent.run(
            page=page,
            goal=goal,
            result_schema=schema,
            read_only=True,
            initial_screenshot=True,
        )
    except DepositReadError as err:
        raise DepositReadError(str(err)) from err
    return result.result


# ─── Read backend dispatch ───────────────────────────────────────────────────
#
# WININ_READ_BACKEND selects how the three read-boundaries below obtain screen
# values. Production is DETERMINISTIC RPA — no pixel reading at runtime:
#   • "rpa_clipboard" — PRODUCTION. Deterministic select-text + Ctrl+C, read via
#                       Citrix clipboard redirection (rpa_read.py). Fails CLOSED
#                       (clean error node) when a required region isn't
#                       calibrated or the copy didn't land — never fabricates.
#   • "rpa+vision"    — RPA first; fall back to the vision agent only when the
#                       deterministic read can't produce a value. Opt-in only.
#   • "ocr"           — TEST/verification ONLY. Local OCR pixel read. Never the
#                       prod path (it reads pixels); used by the calibration
#                       harness to check a coordinate/region set. Fails closed.
#   • "ocr+vision"    — TEST: OCR first, vision fallback.
#   • "vision"        — legacy: always the Claude vision agent.
# Everything stays behind the same schema, so the nodes are backend-agnostic.

import os as _os

# OCR-ONLY (2026-07-23): the IWCS Citrix session BLOCKS server→client clipboard
# (proven directionally — copy-out never crosses; see winin_clipboard_server_blocked),
# so clipboard READS are permanently non-viable here. OCR (pixels the server can't
# strip) is the only working reader. Default flipped rpa_clipboard → ocr.
_READ_BACKEND = _os.environ.get("WININ_READ_BACKEND", "ocr").strip().lower()


def _rpa_try(page: XvfbPage, kind: str) -> tuple[Optional[dict], str]:
    """Attempt a deterministic clipboard read (PRODUCTION path). Returns
    (fields, "") on a trusted read, or (None, reason) when regions aren't
    calibrated / the copy didn't land. Never raises for a read miss — the caller
    decides fallback vs fail-closed. This is NOT a pixel read: it copies IWCS's
    own rendered text via Citrix clipboard redirection."""
    try:
        from .rpa_read import get_reader
    except Exception as err:  # module import problem — treat as unavailable
        return None, f"rpa_read import failed: {err}"
    reader = get_reader()
    if not reader.available():
        return None, "rpa_clipboard unavailable (xdotool/xclip missing or regions uncalibrated)"
    if kind == "balance":
        r = reader.read_balance(page)
    elif kind == "form":
        r = reader.read_form_state(page)
    elif kind == "confirmation":
        r = reader.read_confirmation(page)
    else:  # pragma: no cover - programming error
        return None, f"unknown read kind {kind!r}"
    log.info("rpa[%s] ok=%s reason=%s fields=%s", kind, r.ok, r.reason, r.fields)
    return (r.fields, "") if r.ok else (None, r.reason or "read not trusted")


def _ocr_try(page: XvfbPage, kind: str) -> tuple[Optional[dict], str]:
    """Attempt a local-OCR read — TEST/verification ONLY (pixel read). Returns
    (fields, "") on a confident read, or (None, reason). Never on the prod path;
    kept so the calibration harness can cross-check the deterministic reader."""
    try:
        from .ocr_read import get_reader
    except Exception as err:  # module import problem — treat as unavailable
        return None, f"ocr_read import failed: {err}"
    reader = get_reader()
    if not reader.available():
        return None, f"no OCR engine available (pref={reader.engine_pref})"
    if kind == "balance":
        r = reader.read_balance(page)
    elif kind == "form":
        r = reader.read_form_state(page)
    elif kind == "confirmation":
        r = reader.read_confirmation(page)
    else:  # pragma: no cover - programming error
        return None, f"unknown read kind {kind!r}"
    log.info("ocr[%s] engine=%s ok=%s reason=%s fields=%s",
             kind, r.engine, r.ok, r.reason, r.fields)
    return (r.fields, "") if r.ok else (None, r.reason or "low confidence")


# ── OCR consensus (cross-check) — OCR_Work_Tasks OCR-01/02/03/04/05 ──────────
#
# Clipboard DECIDES the value; OCR AGREES. For money reads we run BOTH readers on
# the same screen and require they match before trusting the value. The two fail
# in different ways — clipboard fails silently (stale copy / nothing selected /
# HDX didn't sync); OCR fails on blur — so agreement is a strong, CPU-only trust
# signal and disagreement catches the clipboard's own blind spots. OCR never
# decides alone: unreadable = "no confirmation", never a value.

def _money_eq(x, y, eps: float = 0.005) -> bool:
    """Money equality to the cent. Both None → True; exactly one None → False."""
    if x is None or y is None:
        return x is None and y is None
    try:
        return abs(float(x) - float(y)) <= eps
    except (TypeError, ValueError):
        return False


def _norm_ref(s) -> str:
    """Alphanumeric-only, upper — for comparing journal/ledger refs across readers."""
    return "".join(ch for ch in str(s or "") if ch.isalnum()).upper()


def _reads_agree(kind: str, a: dict, b: dict) -> tuple[bool, str]:
    """Do the clipboard read (a) and the OCR read (b) agree on the trust-critical
    fields for this kind? Returns (agree, reason-if-not). Both dicts are present
    (each reader already returned ok); individual values may still be None."""
    if kind == "balance":
        if _money_eq(a.get("balance"), b.get("balance")):
            return True, ""
        return False, f"balance mismatch rpa={a.get('balance')} ocr={b.get('balance')}"
    if kind == "confirmation":
        ae, be = bool(a.get("error_text")), bool(b.get("error_text"))
        if ae != be:
            return False, f"error-banner mismatch rpa_err={ae} ocr_err={be}"
        if ae and be:
            return True, ""   # both saw an error banner → no money moved, agree
        if not _money_eq(a.get("balance_after"), b.get("balance_after")):
            # The reliable cross-check: a stale clipboard balance won't match the
            # fresh OCR pixels. balance_after is the money signal — it must agree.
            return False, (f"balance_after mismatch rpa={a.get('balance_after')} "
                           f"ocr={b.get('balance_after')}")
        # ledger_ref is NOT a veto: OCR misreads journal ids (O/0) too often to
        # block a money-correct post on it. Clipboard's ref is authoritative; a
        # divergence is logged for the reconcile cron, not failed here.
        ra, rb = _norm_ref(a.get("ledger_ref")), _norm_ref(b.get("ledger_ref"))
        if ra and rb and ra != rb:
            log.info("consensus[confirmation]: ledger_ref differs (rpa=%s ocr=%s) — "
                     "balance agrees; not vetoing", a.get("ledger_ref"), b.get("ledger_ref"))
        return True, ""
    if kind == "form":
        if a.get("page_title") == b.get("page_title") and \
           bool(a.get("form_visible")) == bool(b.get("form_visible")):
            return True, ""
        return False, (f"form mismatch rpa=({a.get('page_title')},{a.get('form_visible')}) "
                       f"ocr=({b.get('page_title')},{b.get('form_visible')})")
    return (a == b), ("" if a == b else "field mismatch")


def _consensus_kinds() -> set[str]:
    """Read kinds that MUST have clipboard/OCR agreement (money reads by default)."""
    raw = _os.environ.get("WININ_READ_CONSENSUS_KINDS", "balance,confirmation")
    return {k.strip() for k in raw.split(",") if k.strip()}


def _ocr_unavailable_fail_closed() -> bool:
    """When OCR can't read a consensus kind: fail closed (default) or trust clipboard."""
    return _os.environ.get("WININ_READ_OCR_UNAVAILABLE", "fail_closed").strip().lower() \
        != "trust_clipboard"


def _read_consensus(page: XvfbPage, kind: str) -> dict:
    """rpa+ocr consensus read. OCR runs FIRST (non-invasive screenshot) then the
    clipboard select+copy, so the selection highlight can't corrupt the OCR pixels.
    Clipboard is the source of truth; OCR only confirms."""
    ocr_fields, ocr_reason = _ocr_try(page, kind)     # 1) OCR — screenshot, no side effects
    rpa_fields, rpa_reason = _rpa_try(page, kind)      # 2) clipboard — select+copy

    if rpa_fields is None:
        # Clipboard is authoritative; if it can't read, OCR must not decide alone.
        raise DepositReadError(
            f"consensus {kind!r}: clipboard read failed ({rpa_reason}) — failing closed.")

    required = kind in _consensus_kinds()

    if ocr_fields is None:
        if required and _ocr_unavailable_fail_closed():
            raise DepositReadError(
                f"consensus {kind!r}: clipboard read ok but OCR could not confirm "
                f"({ocr_reason}); WININ_READ_OCR_UNAVAILABLE=fail_closed — failing closed.")
        log.warning("consensus[%s]: OCR unavailable (%s) — trusting clipboard UNCONFIRMED",
                    kind, ocr_reason)
        return rpa_fields

    agree, why = _reads_agree(kind, rpa_fields, ocr_fields)
    if agree:
        log.info("consensus[%s]: clipboard+OCR agree", kind)
        return rpa_fields
    if required:
        raise DepositReadError(
            f"consensus {kind!r}: clipboard and OCR DISAGREE ({why}) — failing closed. "
            f"rpa={rpa_fields} ocr={ocr_fields}")
    log.warning("consensus[%s]: disagreement on non-money kind (%s) — trusting clipboard", kind, why)
    return rpa_fields


def _read(page: XvfbPage, kind: str, *, goal: str, schema: dict, max_steps: int) -> dict:
    """Backend-agnostic screen read. Honors WININ_READ_BACKEND.

    Production default ``rpa_clipboard`` is deterministic and fails closed: if
    the deterministic read can't produce a trusted value it raises rather than
    silently reaching for an external API or guessing a number.

    ``rpa+ocr`` adds an OCR cross-check: both readers run and must agree on money
    reads (OCR_Work_Tasks Phase B)."""
    # CONSENSUS: clipboard decides, OCR confirms (money reads require agreement).
    if _READ_BACKEND == "rpa+ocr":
        return _read_consensus(page, kind)
    # PRODUCTION: deterministic RPA clipboard read.
    if _READ_BACKEND in ("rpa_clipboard", "rpa", "rpa+vision"):
        fields, reason = _rpa_try(page, kind)
        if fields is not None:
            return fields
        if _READ_BACKEND != "rpa+vision":
            # Strict prod: refuse rather than pixel-read or call an external API.
            raise DepositReadError(
                f"deterministic RPA read {kind!r} failed ({reason}); "
                f"WININ_READ_BACKEND={_READ_BACKEND} forbids fallback — failing closed."
            )
        log.info("rpa[%s] falling back to vision agent: %s", kind, reason)
        return _read_with_vision(page, goal=goal, schema=schema, max_steps=max_steps)

    # TEST-ONLY backends: OCR pixel read (never production).
    if _READ_BACKEND in ("ocr", "ocr+vision"):
        fields, reason = _ocr_try(page, kind)
        if fields is not None:
            return fields
        if _READ_BACKEND == "ocr":
            # Strict OCR test: refuse rather than call an external API or guess.
            raise DepositReadError(
                f"OCR read {kind!r} failed ({reason}); WININ_READ_BACKEND=ocr "
                f"forbids vision fallback — failing closed."
            )
        log.info("ocr[%s] falling back to vision agent: %s", kind, reason)

    return _read_with_vision(page, goal=goal, schema=schema, max_steps=max_steps)


# ─── Nodes ──────────────────────────────────────────────────────────────────


def verify_parse_layer(state: DepositState) -> DepositState:
    """ENTRY MONEY GATE — a living graph node (hard rule: gates ARE nodes).

    Before the graph touches the console, prove the deterministic parse layer
    still correctly reads a GOLDEN CORPUS of real IWCS strings (walkthrough-video
    OCR — incl. the garbled-banner→None case). A parser regression would silently
    mis-read money screens, so on ANY mismatch we fail closed (set state['error'];
    every downstream node short-circuits) rather than run a deposit on an unsound
    reader. Pure string parsing — negligible cost per run. Never uses ``assert``
    (which ``python -O`` strips): explicit check + explicit refusal."""
    state.setdefault("submitted", False)
    state.setdefault("screenshots", [])
    from .golden_corpus import check_parse_layer   # lazy: import-light
    fails = check_parse_layer()
    if fails:
        state["error"] = (
            "verify_parse_layer (money gate): deterministic parse-layer "
            "regression — refusing to run a deposit on an unsound reader:\n  "
            + "\n  ".join(fails)
        )
        log.error("DEPOSIT ABORTED at entry gate: %s", state["error"])
    return state


def _open_dup_store(state: DepositState):
    """The duplicate-check store: the test-injected one, else the live lakehouse
    (CAO) ledger mirror. Raises if unavailable so EVERY caller fails CLOSED —
    we never clear a deposit as non-duplicate against a store we can't reach."""
    store = state.get("_dup_store")   # test injection
    if store is not None:
        return store
    from .iwcs_ledger_store import get_store
    return get_store()


def _duplicate_hit(state: DepositState, store) -> Optional[tuple]:
    """Detect whether THIS deposit already exists in the ledger mirror. Returns
    ``(reason, needs_review)`` on a dup / uncertain-credit hit, else ``None``.

    Pure detection over the store + env kill-switches — NO state mutation. Shared
    by check_no_duplicate (graph entry) and assert_ready_to_post (pre-click
    re-assert) so both gates reason over IDENTICAL logic and can never drift."""
    import re as _re
    phone = "".join(ch for ch in str(state.get("phone", "")) if ch.isdigit())
    amount_cents = int(round(float(state.get("amount") or 0) * 100))
    ext = (state.get("external_ref") or state.get("idempotency_key") or "").strip()

    # This deposit's date from the idempotency key (WININ-YYYYMMDD-...); a credit
    # dated before it cannot be its duplicate (see find_matching_deposit).
    not_before = None
    _m = _re.search(r"(\d{4})(\d{2})(\d{2})", state.get("idempotency_key") or "")
    if _m:
        not_before = f"{_m.group(2)}/{_m.group(3)}/{_m.group(1)}"   # MM/DD/YYYY

    # (1) OUR own re-post: we write the idempotency key as the IWCS external ref.
    if ext and store.find_by_ext_reference(ext):
        return (f"a ledger row already carries our reference {ext!r} — this "
                f"deposit was already posted", False)

    # ATH payment time from the bot's own note; only when exactly one unambiguous
    # time (never risk excluding a real duplicate on a shaky parse). WININ-001.
    ath_clock = None
    if os.environ.get("WININ_DUP_TIME_MATCH", "on").strip().lower() != "off":
        from .iwcs_ledger_store import parse_clock_positions
        _clocks = parse_clock_positions(state.get("note") or "")
        ath_clock = next(iter(_clocks)) if len(_clocks) == 1 else None

    window = int(os.environ.get("WININ_DUP_WINDOW_DAYS", "3"))

    # (2) a manual / out-of-band same-amount credit in the recent window.
    matches = store.find_matching_deposit(phone=phone, amount_cents=amount_cents,
                                          since_days=window, not_before=not_before,
                                          ath_clock=ath_clock)
    if matches:
        tids = ", ".join(str(m.get("transaction_id")) for m in matches[:3])
        return (f"{len(matches)} matching ${amount_cents/100:.2f} credit(s) to "
                f"{phone} in the recent ledger (txn {tids}) — possible "
                f"double-post", False)

    # (3) G2: a same-amount credit that FAILED arithmetic verification — not a
    # proven duplicate, but cannot be cleared as non-duplicate either.
    if os.environ.get("WININ_DUP_UNCERTAIN_HOLD", "on").strip().lower() != "off":
        uncertain = store.find_uncertain_deposit(phone=phone, amount_cents=amount_cents,
                                                 since_days=window, not_before=not_before,
                                                 ath_clock=ath_clock)
        if uncertain:
            tids = ", ".join(str(m.get("transaction_id")) for m in uncertain[:3])
            return (f"{len(uncertain)} same-${amount_cents/100:.2f} credit(s) to "
                    f"{phone} that FAILED arithmetic verification (txn {tids}) — "
                    f"cannot clear as non-duplicate", True)
    return None


def _live_ground_enabled() -> bool:
    """Kill-switch for the pre-click live-balance grounding (default ON). Set
    WININ_LIVE_GROUND=off only to fall back to mirror-only gating during a
    live-window rollback."""
    return os.environ.get("WININ_LIVE_GROUND", "on").strip().lower() != "off"


def ground_on_live_state(state: DepositState) -> DepositState:
    """THINK-ACT-OBSERVE, grounded in IWCS's OWN realtime state, IMMEDIATELY
    before the irreversible Adjust-account click.

    The mirror is not a sound basis for the save decision — it lags live IWCS by
    up to the cron cadence. But IWCS renders the customer's Trading balance on the
    Adjust-balance form itself, so we read the AUTHORITATIVE live balance on the
    very screen we are about to commit on — no navigating away (which would
    destroy the half-filled form).

      THINK   : I read Trading balance B0 at entry and plan to credit `amount`.
                If nothing touched this account since, the live on-form balance
                must STILL equal B0, and my post will make it B0 + amount.
      ACT/OBS : re-read the live Trading balance from the on-form panel now.
      DECIDE  : quiescent (live == B0)     -> clear to click Save.
                credited  (live  > B0)     -> a deposit already landed (if
                                              live == B0+amount, it is THIS one)
                                              -> refuse, needs human review.
                decreased (live  < B0)     -> bets/withdrawals, not a duplicate;
                                              re-baseline balance_before to the
                                              live value so strict_zero_check
                                              verifies our +amount cleanly, then
                                              proceed.

    Fail CLOSED if the live balance can't be read — an ungrounded save is not a
    save. Skipped on observe_only dry runs (which never click) and when the
    WININ_LIVE_GROUND kill-switch is off (mirror-only fallback)."""
    if state.get("error"):
        return state
    if state.get("observe_only"):
        return state                      # dry run never clicks — no grounding needed
    if not _live_ground_enabled():
        return state                      # kill-switch: mirror-only fallback

    b0 = state.get("balance_before")
    amt = state.get("amount")
    if b0 is None or amt is None:
        state["error"] = ("ground_on_live_state: no entry balance/amount to ground "
                          "the save against — refusing (fail closed)")
        return state

    try:
        out = _read(
            state["page"], "form",
            goal=("On the IWCS Adjust-balance form, read the customer's live "
                  "'Trading balance' from the balance panel to the right of the "
                  "fields. Return it as a number. Call done() once read."),
            schema=_FORM_VISIBLE_SCHEMA, max_steps=10,
        )
    except DepositReadError as err:
        state["error"] = (f"ground_on_live_state: could not read IWCS live trading "
                          f"balance ({err}) — refusing to click Save ungrounded")
        return state

    live = out.get("trading_balance")
    if live is None:
        state["error"] = ("ground_on_live_state: IWCS live trading balance unreadable "
                          "— refusing to click Save ungrounded (fail closed)")
        return state

    tol = float(os.environ.get("WININ_LIVE_GROUND_TOL", "0.005"))
    live = float(live); b0 = float(b0); amt = float(amt)
    delta = live - b0

    if delta > tol:
        # The account was CREDITED since entry — the duplicate-risk direction.
        if abs(live - (b0 + amt)) <= tol:
            reason = (f"live Trading balance {live:.2f} == entry balance {b0:.2f} + "
                      f"amount {amt:.2f}: a credit of ${amt:.2f} ALREADY posted "
                      f"(duplicate)")
        else:
            reason = (f"live Trading balance moved {b0:.2f} -> {live:.2f} (a credit "
                      f"landed) since entry")
        state["error"] = (f"ground_on_live_state (money gate): {reason} — IWCS "
                          f"realtime state contradicts the plan, refusing to click "
                          f"Save. Needs human review.")
        state["needs_review"] = True
        log.error("DEPOSIT ABORTED pre-click on live state: %s", state["error"])
        return state

    if b0 - live > tol:
        # Decreased (bets/withdrawals) — not a duplicate. Re-baseline so the
        # post-commit strict-zero check verifies OUR +amount against the true
        # pre-click balance rather than a stale entry read.
        log.info("ground_on_live_state: account decreased %.2f -> %.2f since entry "
                 "(bets/withdrawals); re-baselining balance_before for strict-zero",
                 b0, live)
        state["balance_before"] = live

    state["_live_balance"] = live
    state["_live_ground_ok"] = True
    log.info("ground_on_live_state: IWCS live Trading balance %.2f grounds the save "
             "(entry %.2f, amount %.2f) — clear to proceed to the pre-commit gate.",
             live, b0, amt)
    return state


def assert_ready_to_post(state: DepositState) -> DepositState:
    """PRE-COMMIT MONEY GATE — a living graph node, sits IMMEDIATELY before the
    one irreversible click. The single consolidated checkpoint that re-asserts
    every invariant which makes the post safe; on ANY failure it sets
    state['error'] so click_adjust_account skips — fail closed, NO retry, never
    ``assert``.

    Division of labour: ground_on_live_state OBSERVES IWCS realtime state (the
    live on-form Trading balance) just before this gate; this gate BOUNDS THE
    INTENT (right button calibrated, class+type verified this run, amount positive
    & under the hard cap, keyed, balance captured, live-grounded, AND still not a
    duplicate — re-checked here against the mirror, co-located with the click);
    strict_zero_check VERIFIES THE EFFECT afterwards (delta == amount). Together
    they bracket the click."""
    if state.get("error"):
        return state

    coords = state.get("coords") or {}
    amt = state.get("amount")
    fail: Optional[str] = None

    # PAGE IDENTITY, co-located with the click. verify_form_visible ran many
    # nodes ago and is a schema-driven OCR read of specific FIELDS; this is an
    # independent, cheap assertion from the page's own heading anchor, taken at
    # the last possible moment. If anything navigated between the form fill and
    # here, the coordinates below point at whatever is on screen now -- and
    # `adjust_balance` was not even a recognised page shape until 2026-07-27, so
    # the money form could read as `unknown` and nothing would notice.
    #
    # Best-effort by design: a page_state failure must not block a post whose
    # other gates all pass, because this is an ADDITIONAL check, not a
    # replacement for verify_form_visible. A confident WRONG page does block.
    page_now = None
    if not state.get("observe_only") and state.get("page") is not None:
        try:
            from .page_state import observe_page
            page_now = observe_page(state["page"]).screen
        except Exception as err:
            log.warning("assert_ready_to_post: page identity unreadable (%s)", err)

    if page_now is not None and page_now != "adjust_balance":
        fail = (f"page identity is {page_now!r}, expected 'adjust_balance' — "
                f"refusing to click money coords on the wrong page")
    elif coords.get("amount_input") in (None, (0, 0)) or \
       coords.get("adjust_account_button") in (None, (0, 0)):
        fail = "amount_input / adjust_account_button coord not calibrated (would click 0,0)"
    elif isinstance(amt, bool) or not isinstance(amt, (int, float)) or amt <= 0:
        fail = f"amount {amt!r} is not a positive number"
    elif float(amt) > WININ_MAX_DEPOSIT:
        fail = f"amount {float(amt):.2f} exceeds the WININ_MAX_DEPOSIT cap {WININ_MAX_DEPOSIT:.2f}"
    elif not (state.get("idempotency_key") or "").strip():
        fail = "missing idempotency_key — refusing an un-deduplicable post"
    elif state.get("_tx_class_verified") != TRANSACTION_CLASS:   # type: ignore[typeddict-item]
        fail = (f"transaction class not verified == {TRANSACTION_CLASS!r} "
                f"(got {state.get('_tx_class_verified')!r})")     # type: ignore[typeddict-item]
    elif state.get("_tx_type_verified") != TRANSACTION_TYPE:      # type: ignore[typeddict-item]
        fail = (f"transaction type not verified == {TRANSACTION_TYPE!r} "
                f"(got {state.get('_tx_type_verified')!r})")       # type: ignore[typeddict-item]
    elif state.get("_amount_readback") is not None and \
            abs(float(state.get("_amount_readback")) - float(amt)) >= 0.005:   # type: ignore[typeddict-item]
        fail = (f"typed amount not verified == {float(amt):.2f} "
                f"(read back {float(state.get('_amount_readback')):.2f})")     # type: ignore[typeddict-item]
    elif not state.get("observe_only") and _live_ground_enabled() and \
            state.get("_live_ground_ok") is not True:                          # type: ignore[typeddict-item]
        fail = ("save decision not grounded in IWCS live balance "
                "(_live_ground_ok != True) — the click must be driven by realtime "
                "state, not the mirror")
    elif state.get("balance_before") is None:
        fail = "balance_before not read — strict-zero could not verify the effect post-commit"

    # Final, most expensive invariant — re-assert non-duplicate against the ledger
    # mirror HERE, co-located with the click, not only at the graph-entry dup gate.
    # A credit that appeared in the mirror during the ~13-node navigation/fill
    # window between check_no_duplicate and this point would otherwise slip
    # through unseen. Read-only query; run last (after the cheap checks pass) and
    # skipped on dry runs, which never post and carry no store. Fail CLOSED if the
    # mirror can't be reached — an unconfirmable non-duplicate is not a green light.
    if not fail and not state.get("observe_only"):
        try:
            hit = _duplicate_hit(state, _open_dup_store(state))
        except Exception as err:
            fail = (f"ledger mirror re-check unavailable ({err}) — cannot "
                    f"re-confirm non-duplicate at click time")
        else:
            if hit:
                reason, needs_review = hit
                if needs_review:
                    state["needs_review"] = True
                fail = f"pre-click duplicate re-check: {reason}"

    if fail:
        state["error"] = f"assert_ready_to_post (money gate): {fail}"
        log.error("DEPOSIT ABORTED pre-commit: %s", state["error"])
    else:
        log.info(
            "assert_ready_to_post PASSED: amount=%.2f<=%.2f class=%r type=%r "
            "balance_before=%s keyed=%s — clearing the single Adjust-account click.",
            float(amt), WININ_MAX_DEPOSIT, TRANSACTION_CLASS, TRANSACTION_TYPE,
            state.get("balance_before"), bool(state.get("idempotency_key")),
        )
    return state


def _prepost_sync_enabled() -> bool:
    """Is the P3.1 live pre-post sync active? DEFAULT ON since 2026-07-27.

    It was staged OFF while the balance-history scrape was unreliable, on the
    reasoning that a flaky live read would fail closed and block good posts. That
    trade is now inverted, for two measured reasons:

    1. OFF is not neutral, it is the 2026-07-22 double-deposit. With the sync off,
       check_no_duplicate reasons over a mirror up to 5 minutes stale, which is
       exactly how an employee's manual credit stayed invisible and the bot
       credited on top (Hector / Manuel / Luis, gap G5 / WININ-001).
    2. The scrape it depends on was repaired the same day: pagination now confirms
       each advance instead of assuming a pitch (30 rows -> 70 on the validation
       customer) and focus is re-asserted before every pager click.

    So the default is the safe direction: prove non-duplicate against CURRENT
    state, and fail closed if that cannot be proven. `WININ_PREPOST_SYNC=off`
    (or 0/false/no) remains an explicit escape hatch for a rollback.
    """
    raw = os.environ.get("WININ_PREPOST_SYNC", "").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return False
    return True


def _live_customer_ledger_sync(phone: str, page: Any,
                               expected_name: Optional[str] = None) -> None:
    """Refresh THIS customer's mirror rows from LIVE IWCS, in-process on the warm
    deposit page. Drives the same read-only search + ledger-scrape subgraphs as
    POST /ledger/sync (http_server.ledger_sync). Money never moves here. Raises
    on any failure so the caller can fail closed.

    Sequenced BEFORE the Adjust-Balance navigation (pre_post_sync sits right after
    the entry parse gate) so the scrape's balance-history navigation doesn't
    disrupt the deposit form flow."""
    from .search_subgraph import build_search_graph
    from .ledger_scrape_subgraph import build_ledger_scrape_graph
    # PASS THE NAME. This was hardcoded None, so the pre-post sync navigated to a
    # customer with the identity gate disabled -- and since pre_post_sync became
    # default-ON earlier today, that path now runs before EVERY armed post.
    #
    # The consequence is not a bad post directly: it is a bad MIRROR. This helper
    # scrapes whatever customer it lands on and verify_and_store files those rows
    # under the REQUESTED phone. check_no_duplicate then reasons over another
    # customer's history to decide whether this deposit is already paid.
    # require_expectation=False: this leg READS (it refreshes the mirror), it does
    # not post. The strict rule -- nothing to compare against, so refuse -- belongs
    # to the leg that moves money.
    #
    # Without this, /deposit could not post AT ALL. DepositRequest carries no
    # customer name, so expected_name is None on every call; 64d448e then made the
    # no-expectation case fail closed, and pre_post_sync became default-ON, so from
    # 2026-07-27 20:29 every armed post died here:
    #
    #   pre_post_sync (money gate): live per-customer ledger sync failed
    #   (search: customer on screen is 'Carlos Zayas' but the email expected None
    #    -- refusing to operate on a mismatched customer)
    #
    # Proven by attempting a real $5.00 post on 2026-07-28 03:47 PR: the gate
    # refused and no money moved. Failing closed is the right direction, but a gate
    # that can NEVER pass is not a safety property, it is an outage that only shows
    # up when someone finally arms the system.
    #
    # A name that IS supplied still gets compared, and a mismatch still refuses --
    # that protection is unchanged, and DepositRequest now accepts expected_name so
    # callers can hand it over.
    s = build_search_graph().invoke(
        {"phone": phone, "expected_name": expected_name,
         "require_expectation": False, "page": page})
    if not s.get("found"):
        raise RuntimeError(
            f"customer {phone} not found for pre-post sync ({s.get('error')})")
    out = build_ledger_scrape_graph().invoke({
        "phone": phone, "account": phone, "page": page,
        "date_from": os.environ.get("WININ_LEDGER_FROM", ""),
        "max_pages": int(os.environ.get("WININ_LEDGER_MAX_PAGES", "80")),
    })
    if out.get("error"):
        raise RuntimeError(f"ledger scrape failed: {out['error']}")


def pre_post_sync(state: DepositState) -> DepositState:
    """P3.1 LIVE PRE-POST SYNC (money gate, living node) — refresh the per-customer
    ledger mirror from LIVE IWCS immediately before check_no_duplicate, so the
    double-post gate reasons over CURRENT state, not a <=5-min-stale cron mirror.

    This is the durable fix for the 2026-07-22 double-deposits Carlos found live
    (Hector/Manuel/Luis): an employee's manual credit posted minutes earlier was
    invisible to check_no_duplicate because the cron mirror had not re-scraped the
    customer yet, so the bot posted a second credit on top (gap G5 / WININ-001).

    Staged-activation: OFF unless WININ_PREPOST_SYNC is truthy. The live
    per-customer balance-history scrape navigates the Citrix console and must be
    validated in the 8PM-6AM PR test window before it guards real posts. When OFF
    this is a pass-through: check_no_duplicate still runs against the cron mirror,
    exactly as today. When ON and the sync fails, FAIL CLOSED — we cannot prove
    non-duplicate against stale data before moving money.

    Injectable for tests via state['_sync_fn'](phone, page); a raise signals sync
    failure. observe_only dry-runs and pre-existing errors pass straight through
    (no live navigation)."""
    if state.get("error"):
        return state
    if state.get("observe_only"):
        return state   # dry run never posts — no live navigation
    if not _prepost_sync_enabled():
        return state   # staged-activation: OFF by default → pass through

    phone = "".join(ch for ch in str(state.get("phone", "")) if ch.isdigit())
    if not phone:
        state["error"] = "pre_post_sync (money gate): no phone to sync — refusing (fail closed)"
        return state

    sync_fn = state.get("_sync_fn")   # test injection
    try:
        if sync_fn is not None:
            sync_fn(phone, state.get("page"),
                    expected_name=state.get("expected_name"))
        else:
            _live_customer_ledger_sync(phone, state.get("page"),
                                   state.get("expected_name"))
        log.info("pre_post_sync: refreshed live mirror for %s before dup gate", phone)
    except Exception as err:
        state["error"] = (
            f"pre_post_sync (money gate): live per-customer ledger sync failed "
            f"({err}) — refusing to post against a stale duplicate-check mirror "
            f"(fail closed)")
        log.error("DEPOSIT ABORTED at pre-post sync: %s", state["error"])
    return state


def check_no_duplicate(state: DepositState) -> DepositState:
    """MONEY GATE — refuse if this deposit already exists in the IWCS ledger.

    Queries the local mirror (lakehouse CAO), which the 5-min cron keeps fresh,
    NOT the live IWCS filter (whose fields don't match displayed values — proven
    2026-07-22). Two authoritative (clean-rows-only) checks:
      • find_by_ext_reference(idempotency_key/external_ref) — catches OUR own
        re-post (we write the idempotency key as the IWCS external reference).
      • find_matching_deposit(phone, amount) — catches a manual/out-of-band
        deposit of the same amount in the recent window.
    Either hit → fail closed (refuse). This is defence beyond the executor
    idempotency ledger, which only knows OUR posts; the mirror also sees manual
    ones. A miss is NOT proof of safety on its own, but combined with the
    post-condition balance verify it closes the double-credit gap."""
    if state.get("error"):
        return state
    if state.get("observe_only"):
        return state   # dry run never posts; skip the guard's store dependency
    try:
        store = _open_dup_store(state)
    except Exception as err:
        # Mirror unavailable → cannot clear the deposit as non-duplicate. Fail
        # closed: better to refuse and let a human check than risk a double-post.
        state["error"] = f"duplicate-check: ledger mirror unavailable ({err}) — refusing"
        return state

    try:
        hit = _duplicate_hit(state, store)
    except Exception as err:
        state["error"] = f"duplicate-check: mirror query failed ({err}) — refusing"
        return state

    if hit:
        reason, needs_review = hit
        state["error"] = (f"duplicate-check: {reason}. "
                          f"{'Needs human review.' if needs_review else 'Refusing.'}")
        if needs_review:
            state["needs_review"] = True
    return state


def normalize_layout(state: DepositState) -> DepositState:
    """Enforce the census resolution (maximized 1920x1080 + no Chrome banner)
    before any coordinate is used. Every coord/region here was calibrated on the
    census layout; a live window at another size reflows the page and every
    click/read misses (proven 2026-07-22). Idempotent; skipped when there is no
    real display (unit tests inject a fake page)."""
    if state.get("error"):
        return state
    page = state.get("page")
    if page is None or type(page).__name__ in ("FakePage", "Mock", "MagicMock"):
        return state
    try:
        from .normalize_window import normalize
        nr = normalize(os.environ.get("WININ_DISPLAY", ":99"))
        state["window_normalized"] = nr.ok
        if not nr.ok:
            # FAIL CLOSED. Every coord/region is calibrated on the census layout;
            # an un-normalizable window means every click/read below is aimed at
            # the wrong pixels. Refuse rather than post against a mis-calibrated
            # screen — this exact geometry miss auto-rejected 19 real deposits on
            # 2026-07-21. A determined-wrong resolution is a hard stop, not a warning.
            state["error"] = (
                f"deposit.normalize_layout: window not at census resolution "
                f"({nr.reason}) — refusing (coords would miss)")
            log.error(state["error"])
    except Exception as err:  # pragma: no cover
        # Could not even DETERMINE the resolution → cannot trust any coordinate.
        state["window_normalized"] = False
        state["error"] = f"deposit.normalize_layout: resolution check failed ({err}) — refusing"
        log.error(state["error"])
    return state


def init_coords(state: DepositState) -> DepositState:
    """Load calibrated coords into state. Future enhancement: detect IWCS layout
    drift here and trigger a discover_coords fallback before failing."""
    state.setdefault("coords", _CALIBRATED_COORDS)
    state.setdefault("submitted", False)
    state.setdefault("screenshots", [])
    # Fail fast if calibration hasn't happened — clicking (0,0) is worse than
    # refusing cleanly.
    if state["coords"].get("wallet_tab") == (0, 0):
        state["error"] = (
            "IWCS coords not calibrated. Run "
            "`python -m winin_worker.iwcs_calibrate` on the sidecar after "
            "/iwcs-full-login, then redeploy."
        )
    return state


def read_balance_before(state: DepositState) -> DepositState:
    """Read the customer's current trading balance from the banner.

    We DON'T trust the TS graph's earlier verify_customer result because:
      (a) time may have passed (operator manually adjusted in between),
      (b) the deposit subgraph is a hermetic unit — it reads what it sees.
    """
    if state.get("error"):
        # e.g. the entry gate (verify_parse_layer) already failed closed — don't
        # fire a read or clobber the root-cause error.
        return state
    try:
        out = _read(
            state["page"],
            "balance",
            goal=(
                f"On the IWCS Customer details page for phone {state['phone']}, "
                f"find the trading balance shown on the customer banner near "
                f"the top of the page. Return the dollar amount as a number "
                f"(e.g. 0, 5.00, 123.45). Also return the customer's full name "
                f"from the banner. Call done() once you've read both."
            ),
            schema=_BALANCE_READ_SCHEMA,
            max_steps=20,
        )
        state["balance_before"] = out.get("balance")
        if state["balance_before"] is None:
            state["error"] = "could not read balance_before from banner"
    except DepositReadError as err:
        state["error"] = f"read_balance_before: {err}"
    return state


# How many times to re-open the Wallet dropdown and re-click 'Adjust balance'
# before giving up. The navigation is a PURE READ — it opens a form, types
# nothing and saves nothing — so retrying it cannot move money, while NOT
# retrying it throws away a fully-gated deposit on a coin flip.
#
# Measured 2026-08-04 on the live session: an armed run refused with "Adjust
# Balance form did not render ... page_title='Balance history'", yet the
# configured coord is exact (OCR of the open menu: 'Adjust balance' centre_y=204
# vs configured [215, 204]; 'Balance history' sits one 26px row above at 177),
# and replaying the identical sequence landed correctly on
# /iwcs/jsps/cs/wallet/adjustaccount.faces. So the miss is an intermittent
# :hover race, not geometry — exactly the recoverable-condition-with-no-recovery
# shape already fixed once for the Home-phone leg (test_home_phone_retry_recovery).
_NAV_MAX_ATTEMPTS = int(os.environ.get("WININ_NAV_MAX_ATTEMPTS", "3"))


def open_wallet_dropdown(state: DepositState) -> DepositState:
    """Move cursor to the Wallet sub-nav tab and dwell so the :hover dropdown
    renders. Deterministic — no LLM call.

    Re-entrant: this is the retry target for a hover-race miss, so it first
    parks the cursor OFF the sub-nav and lets the menu collapse. Without that a
    second pass starts with the dropdown already open in an unknown state and
    the move-to-tab is a no-op that re-arms nothing."""
    if state.get("error"):
        return state
    attempt = int(state.get("_nav_attempts") or 0)
    if attempt:                                  # a retry, not the first pass
        _mouse_move(900, 600, dwell=0.6)         # off-menu: let :hover collapse
    x, y = state["coords"]["wallet_tab"]
    _mouse_move(x, y, dwell=0.5)
    return state


def click_adjust_balance(state: DepositState) -> DepositState:
    """Slide the cursor from the Wallet tab INTO the dropdown's Adjust
    Balance item without crossing dead space, then click.

    The two-phase mousemove → click is what defeats the IWCS hover-dropdown
    bug. A single `xdotool click x y` jumps the cursor atomically and the
    :hover predicate dismisses the menu mid-jump.
    """
    if state.get("error"):
        return state
    x, y = state["coords"]["adjust_balance_item"]
    _mouse_move(x, y, dwell=0.25)   # cursor still inside :hover region
    _xdotool("click", "1", sleep_after=0.8)
    return state


def _nav_missed(state: DepositState, why: str) -> DepositState:
    """We are not on the Adjust Balance form. Retry the navigation, or fail closed.

    Retrying is safe by construction: the only thing between here and the retry
    is re-opening a :hover menu and clicking a menu item — no field is typed and
    no Save is clicked, so a repeat cannot move money. `_nav_attempts` bounds it
    so a genuinely wrong page (or a dead session) still terminates.

    On the LAST attempt this sets `error`, which every downstream node
    short-circuits on, so the fail-closed behaviour is unchanged — only the
    number of chances is."""
    attempts = int(state.get("_nav_attempts") or 0) + 1
    state["_nav_attempts"] = attempts                # type: ignore[typeddict-unknown-key]
    if attempts < _NAV_MAX_ATTEMPTS:
        log.warning("verify_form_visible: navigation missed (attempt %d/%d) — "
                    "re-opening the Wallet dropdown. %s",
                    attempts, _NAV_MAX_ATTEMPTS, why)
        return state                                  # no error set -> router retries
    state["error"] = (
        f"{why} Retried the wallet → Adjust Balance navigation "
        f"{attempts}x and never reached the form. NOTE: before re-calibrating "
        f"adjust_balance_item, verify it against the OPEN menu — on 2026-08-04 "
        f"the configured coord was measured EXACT (Adjust balance centre_y=204) "
        f"and the same click succeeded on replay, i.e. this is an intermittent "
        f":hover race, not geometry."
    )
    return state


def verify_form_visible(state: DepositState) -> DepositState:
    """Confirm the Adjust Balance form rendered AND we're not on a similar-
    looking sibling page (Transactions search / Balance history both share
    the 'Transaction class' + 'Transaction type' dropdown labels).

    Discriminators in order of reliability:
      1. ``page_title`` — IWCS shows the page name in orange below the
         sub-nav (verified across frames 581, 589, 592 in the
         2026-05-19-winin-deposit-flow Hivemind walkthrough).
      2. ``submit_button_label`` — 'Adjust account' for the Adjust Balance
         form; 'Search' for Transactions search / Balance history filter
         forms.
      3. ``amount_field_empty`` — only Adjust Balance has an 'Amount to be
         credited' input.

    The agent's `form_visible=true` is gated on all three matching."""
    if state.get("error"):
        return state
    try:
        out = _read(
            state["page"],
            "form",
            goal=(
                "Look at the IWCS canvas. We just clicked Wallet > Adjust "
                "balance and expect the Adjust Balance form to be rendered.\n\n"
                "CRITICAL — distinguish the Adjust Balance form from these "
                "look-alike pages that share 'Transaction class' / 'Transaction "
                "type' dropdown labels:\n"
                "  • Transactions search — has 'Search' button, no Amount field, "
                "page title 'Transactions search'.\n"
                "  • Balance history — has 'Search' button (filter form), no "
                "Amount field, page title 'Balance history'.\n\n"
                "The Adjust Balance form (the target) has:\n"
                "  • page title 'Adjust Balance' in the orange heading area\n"
                "  • an 'Amount to be credited' input field\n"
                "  • a primary submit button labelled 'Adjust account'\n\n"
                "Report: form_visible (true ONLY if all three Adjust-Balance "
                "markers are present), page_title (verbatim), "
                "submit_button_label (verbatim), and the current dropdown "
                "values + whether the amount field is empty."
            ),
            schema=_FORM_VISIBLE_SCHEMA,
            max_steps=15,
        )
        page_title  = (out.get("page_title") or "").strip()
        submit_btn  = (out.get("submit_button_label") or "").strip()
        amt_empty   = bool(out.get("amount_field_empty"))

        if not out.get("form_visible"):
            return _nav_missed(
                state,
                f"Adjust Balance form did not render after wallet → adjust "
                f"balance navigation. Observed page_title={page_title!r} "
                f"submit_button={submit_btn!r}. The hover-dropdown click "
                f"likely landed on a sibling page (Transactions search / "
                f"Balance history) because IWCS :hover dismissed before the "
                f"click registered, OR the click missed entirely."
            )

        # Belt-and-suspenders: even if vision said form_visible=true, refuse
        # if the discriminators don't match — guards against the agent being
        # too generous (e.g. seeing 'Transaction class' dropdowns and assuming
        # form is visible).
        if "Adjust" not in page_title:
            return _nav_missed(
                state,
                f"verify_form_visible discriminator: page_title={page_title!r} "
                f"does not contain 'Adjust'. Graph landed on a wrong wallet "
                f"sub-page."
            )
        if submit_btn and submit_btn.lower() == "search":
            return _nav_missed(
                state,
                f"verify_form_visible discriminator: submit_button={submit_btn!r} "
                f"means we're on a filter/search form (Transactions search or "
                f"Balance history), NOT the Adjust Balance form."
            )

        # Every discriminator passed: we ARE on the Adjust Balance form. This is
        # the only place it gets set, so the retry router cannot mistake a missed
        # navigation for a confirmed one.
        state["_form_confirmed"] = True                                 # type: ignore[typeddict-unknown-key]

        # Stash so ensure_dropdowns can skip work when already correct.
        state["_tx_class_value"] = out.get("transaction_class_value")   # type: ignore[typeddict-unknown-key]
        state["_tx_type_value"]  = out.get("transaction_type_value")    # type: ignore[typeddict-unknown-key]
    except DepositReadError as err:
        state["error"] = f"verify_form_visible: {err}"
    return state


def _activate_iwcs_window() -> None:
    """Focus the IWCS window so keystrokes land in the page's controls. The
    Chrome save-password bubble / prior focus loss otherwise sends the type-ahead
    to nowhere, leaving a <select> on its default (proven 2026-07-22: the class
    stayed 'Payment' and the deposit fail-closed)."""
    import subprocess as _sp
    disp = _os.environ.get("WININ_DISPLAY", ":99")
    try:
        out = _sp.run(["xdotool", "search", "--name", "Integrated Wallet ::"],
                      capture_output=True, text=True,
                      env={**_os.environ, "DISPLAY": disp}, timeout=10).stdout.strip().splitlines()
        if out:
            _sp.run(["xdotool", "windowactivate", "--sync", out[0]],
                    capture_output=True, env={**_os.environ, "DISPLAY": disp}, timeout=10)
    except Exception as err:  # pragma: no cover - defensive
        log.warning("_activate_iwcs_window: %s", err)


def _select_and_verify(
    state: DepositState, *, coord_key: str, literal: str, label: str,
) -> Optional[str]:
    """Set a native <select> to an EXACT literal and confirm it took.

    Mechanic (proven by voucher_subgraph.set_voucher_type): click the select to
    focus it, type the literal (native type-ahead jumps to the matching option),
    commit with Return — which fires the JSF onchange → AJAX. Wait for that
    round-trip, then RE-READ the value deterministically and require it equals
    the literal EXACTLY. Returns None on success or an error string on any
    mismatch / unreadable value — the caller fails closed. We NEVER accept a
    similar option: a mis-set class/type silently mis-books the deposit."""
    x, y = state["coords"][coord_key]
    key = "transaction_class_value" if "class" in label.lower() else "transaction_type_value"
    # Native <select> type-ahead is timing-flaky: the Transaction TYPE options
    # reload via JSF AJAX right after the class change, and a long literal typed
    # at delay=30 can straddle the reload / type-ahead reset window and land on
    # nothing (proven 2026-07-22: Juan/Ivan took first try, Hector read None).
    # Retry the whole select-and-verify until the read-back confirms the EXACT
    # literal (still never accepts a look-alike). No money can move here — the
    # single Adjust-account click is far downstream, gated by assert_ready_to_post.
    attempts = int(_os.environ.get("WININ_SELECT_ATTEMPTS", "4"))
    last = f"select {label}: not attempted"
    for i in range(attempts):
        _activate_iwcs_window()          # keystrokes must land in the page
        _click(x, y, dwell_after=0.4)
        _type(literal)                   # native <select> type-ahead
        _key("Return")                   # commit → JSF onchange → AJAX reload
        time.sleep(_AJAX_SETTLE)
        try:
            out = _read(
                state["page"], "form",
                goal=(f"Read the current value shown in the {label} dropdown on the "
                      f"IWCS Adjust Balance form. Expected exactly: {literal!r}."),
                schema=_FORM_VISIBLE_SCHEMA, max_steps=10,
            )
        except DepositReadError as err:
            last = f"select {label}: could not re-read the dropdown ({err})"
            time.sleep(0.6)
            continue
        got = out.get(key)
        if got == literal:
            if i:
                log.info("select %s: confirmed on attempt %d/%d", label, i + 1, attempts)
            return None
        last = f"select {label}: {label} reads {got!r}, expected {literal!r}"
        log.warning("select %s attempt %d/%d: %s — retrying", label, i + 1, attempts, last)
        time.sleep(0.6)
    return (
        f"{last} after {attempts} attempts — refusing (never pick a similar "
        f"option; a mis-set {label.lower()} mis-books the deposit)."
    )


def select_transaction_class(state: DepositState) -> DepositState:
    """Select Transaction class = 'Financial adjustment'. The form DEFAULTS to
    'Payment'; selecting this fires the AJAX that reloads the Transaction *type*
    options (Payment→Financial adjustment also drops the Bank-account row, so the
    amount/reason/submit coords are the shifted Financial-adjustment layout).
    Fail closed on any mismatch — before we ever type an amount."""
    if state.get("error"):
        return state
    err = _select_and_verify(
        state, coord_key="transaction_class_dropdown",
        literal=TRANSACTION_CLASS, label="Transaction class",
    )
    if err:
        state["error"] = err
    else:
        # Record the VERIFIED value so the pre-commit gate can re-assert the
        # class was selected+confirmed this run (not merely defaulted).
        state["_tx_class_verified"] = TRANSACTION_CLASS   # type: ignore[typeddict-unknown-key]
    return state


def select_transaction_type(state: DepositState) -> DepositState:
    """Select Transaction type = 'MFCM: Top up of credit account - manual' — the
    DEPOSIT type. Only reachable once class='Financial adjustment' has reloaded
    the type options. Selecting it re-renders the form (amount label becomes
    'Amount to be credited'). Fail closed on any mismatch."""
    if state.get("error"):
        return state
    err = _select_and_verify(
        state, coord_key="transaction_type_dropdown",
        literal=TRANSACTION_TYPE, label="Transaction type",
    )
    if err:
        state["error"] = err
    else:
        state["_tx_type_verified"] = TRANSACTION_TYPE   # type: ignore[typeddict-unknown-key]
    return state


def type_amount(state: DepositState) -> DepositState:
    """Type the deposit amount into the field, then OBSERVE it read-back and
    self-CORRECT before the irreversible click — a think-act-observe loop mirroring
    _select_and_verify. The amount is the single most money-critical field: a
    mistype (stuck key / AJAX reflow) would move the WRONG money, and strict_zero
    _check only catches that AFTER the post. So we close the loop here:

      act (select-all + type) -> observe (OCR the input value) -> decide (matches
      intent to the cent? done. else clear + retype). Up to WININ_AMOUNT_ATTEMPTS.

    Fail CLOSED if it can't be confirmed — set state['error'] so assert_ready_to
    _post/click_adjust_account skip. Never posts an unverified amount."""
    if state.get("error"):
        return state
    intended = state.get("amount")
    if isinstance(intended, bool) or not isinstance(intended, (int, float)) or intended <= 0:
        state["error"] = f"type_amount: intended amount {intended!r} is not a positive number"
        return state
    x, y = state["coords"]["amount_input"]
    attempts = int(_os.environ.get("WININ_AMOUNT_ATTEMPTS", "3"))
    last = "amount: not attempted"
    for i in range(attempts):
        _activate_iwcs_window()              # keystrokes must land in the page
        _click(x, y)
        # ctrl+a SELECTS; it does not clear. Typing over a selection replaces it
        # only while the selection survives — and in this Citrix/JSF field it does
        # not reliably, so the new text APPENDS to whatever was there.
        #
        # Measured live 2026-08-06: a leftover "1" (from an earlier $1.00 deposit)
        # turned 21.67 into 121.67 and 22.84 into 122.84 — a consistent leading
        # digit, three attempts each, both deposits refused. The read-back gate
        # did its job and stopped a 100x over-credit, but the deposits were dead.
        #
        # search_subgraph._fill has done select-all + DELETE since the 2026-07-23
        # stale-value bug, with the note that "the Clear button can miss". That
        # hardening was never applied here. Same one-sided fix as the Home-phone
        # leg, the StoreFront parent timeout, and the wallet-nav retry.
        _xdotool("key", "ctrl+a", sleep_after=0.1)
        _xdotool("key", "Delete", sleep_after=0.1)   # ACTUALLY empty the field
        _type(f"{float(intended):.2f}")
        time.sleep(_AJAX_SETTLE)             # let the input settle / reformat
        # REGION FIRST. The amount lives as small text INSIDE the input box, and
        # full-page OCR drops exactly that (the same reason the compliance banner
        # and the dropdowns needed crop+upscale). read_form_state_from_tokens
        # therefore returned amount_value=None on a form that was correctly
        # filled, and this gate refused a live armed post three times over on
        # 2026-07-28 03:54 PR:
        #
        #   pre-click amount check: amount reads None, expected 5.00 after 3
        #   attempts — refusing to post
        #
        # Right refusal on a wrong reading: the form DID say 5.00. Measured on the
        # real 1920x1080 frame (amount 0.37), the calibrated rect reads it at 0.95
        # while the page scan sees nothing. Note the rect is deliberately tight —
        # padding it out to the box border makes read_region_cropped's ink
        # threshold call the crop blank, which is how "wide" and "padded"
        # candidates both returned ''.
        got = None
        _frame = None            # the EXACT bytes the region read saw — see below
        try:
            from .field_locator import read_region_cropped
            from .ocr_read import parse_money
            from .rpa_read import load_regions
            rect = (load_regions() or {}).get("amount_input_region")
            if rect and len(rect) == 4:
                shot = state["page"].screenshot()
                _frame = shot
                import tempfile as _tf
                with _tf.NamedTemporaryFile(suffix=".png", delete=False) as _fh:
                    _fh.write(shot); _rp = _fh.name
                try:
                    _txt, _c, _w = read_region_cropped(tuple(rect), _rp, min_conf=0.0)
                    got = parse_money(_txt) if _txt else None
                finally:
                    try:
                        _os.unlink(_rp)
                    except OSError:
                        pass
        except Exception as err:                     # region unusable → page scan
            log.warning("amount: region read unavailable (%s) — falling back", err)

        if got is None:
            try:
                out = _read(
                    state["page"], "form",
                    goal=(f"Read the numeric value currently shown in the 'Amount to be "
                          f"credited' input on the IWCS Adjust Balance form. Expected "
                          f"exactly {float(intended):.2f}."),
                    schema=_FORM_VISIBLE_SCHEMA, max_steps=10,
                )
            except DepositReadError as err:
                last = f"amount: could not re-read the input ({err})"
                time.sleep(0.5)
                continue
            got = out.get("amount_value")
        if got is not None and abs(float(got) - float(intended)) < 0.005:
            if i:
                log.info("amount: confirmed %.2f on attempt %d/%d", float(intended), i + 1, attempts)
            state["_amount_readback"] = float(got)   # type: ignore[typeddict-unknown-key]
            return state
        last = f"amount reads {got!r}, expected {float(intended):.2f}"
        # KEEP THE FRAME. This refusal is unfixable from the log line alone: it
        # cannot distinguish "the field really holds 121.67" from "the field holds
        # 21.67 and the region read a stray glyph". Measured on the atlas frame,
        # amount_input_region's left edge sits over the bank-account dropdown,
        # whose text begins "1/USD (IGT's bank)" and which parse_money reads as
        # 1.0 — the exact constant prefix seen live (21.67->121.67, 22.84->122.84,
        # 10.10->110.1). But that frame is the PAYMENT layout; the live form is
        # Financial adjustment, which drops the bank row and shifts ~25px, so the
        # artefact's true position is inferred rather than measured. Adjusting the
        # rect on an inference risks clipping the leading digit instead, turning a
        # loud refusal into a plausible wrong number — strictly worse.
        #
        # The screenshot is ALREADY taken above for the region read; this only
        # writes it somewhere durable. No extra capture, no behaviour change.
        # Save the frame the REGION READ ACTUALLY SAW, not a fresh capture. The
        # first version of this called page.screenshot() again here and wrote
        # THREE ZERO-BYTE FILES (939-243-8366-5.00-a1..a3.png, 2026-08-06 16:19):
        # by the time the mismatch branch runs the second capture comes back
        # empty. A re-capture would also be the wrong evidence even when it
        # works — the form can have moved on, so it would not show the pixels
        # that produced this reading.
        try:
            if _frame:
                _dbg = _os.environ.get("WININ_AMOUNT_DEBUG_DIR",
                                       "/var/lib/winin-worker/amount-mismatch")
                _os.makedirs(_dbg, exist_ok=True)
                _ph = "".join(c for c in str(state.get("phone", "x")) if c.isdigit())
                _dst = _os.path.join(
                    _dbg, f"{_ph}-{float(intended):.2f}-a{i+1}.png")
                with open(_dst, "wb") as _out:
                    _out.write(_frame)
                log.warning("amount: mismatch frame saved -> %s (%d bytes)",
                            _dst, len(_frame))
            else:
                log.warning("amount: no frame to save (region read did not run)")
        except Exception as _err:            # diagnostics must never break the gate
            log.warning("amount: could not save the mismatch frame (%s)", _err)
        log.warning("amount attempt %d/%d: %s — clearing + retyping", i + 1, attempts, last)
        time.sleep(0.5)
    state["error"] = (
        f"pre-click amount check: {last} after {attempts} attempts — refusing to "
        f"post (an unverified amount would move the wrong money).")
    return state


def type_reason(state: DepositState) -> DepositState:
    """Type the Reason text — the only free-text audit signal IWCS records
    (Carlos's walkthrough D-005). Built by the TS side and threaded in
    via state['note']."""
    if state.get("error"):
        return state
    note = state.get("note")
    if not note or not note.strip():
        # No note provided — leave the Reason blank. The TS side should
        # always set one for production deposits; this branch is for tests.
        return state
    x, y = state["coords"]["reason_input"]
    _click(x, y)
    # ctrl+a SELECTS, it does not clear — see type_amount. Without the Delete
    # a surviving prior value is APPENDED to, not replaced. Harmless-looking
    # here, but Reason is the only free-text audit signal IWCS records, so a
    # concatenated one corrupts the audit trail for both deposits involved.
    _xdotool("key", "ctrl+a", sleep_after=0.1)
    _xdotool("key", "Delete", sleep_after=0.1)
    _type(note.strip())
    return state


def type_external_ref(state: DepositState) -> DepositState:
    """Type the External reference (Gmail messageId / payment ref) for
    cross-system audit traceability. Optional — skip if no ref provided
    or if the field isn't on this IWCS variant."""
    if state.get("error"):
        return state
    ref = state.get("external_ref")
    if not ref or not str(ref).strip():
        return state
    x, y = state["coords"]["external_ref_input"]
    _click(x, y)
    # ctrl+a SELECTS, it does not clear — see type_amount. This field matters
    # MORE than it looks: external_ref is the IWCS-side dedup key, so a value
    # appended to a leftover would key this deposit under a reference that
    # matches nothing, silently defeating duplicate detection on the one
    # surface an operator can actually see.
    _xdotool("key", "ctrl+a", sleep_after=0.1)
    _xdotool("key", "Delete", sleep_after=0.1)
    _type(str(ref).strip())
    return state


def _mark_observed(state: DepositState) -> DepositState:
    """Terminal node for an observe-mode run: the form was filled and the
    pre-commit gate passed, but no Save was clicked. Records that outcome so the
    caller can distinguish 'dry-run OK' from a real post."""
    state["observed"] = True
    log.info("deposit.observe: form filled + gate passed, Save NOT clicked "
             "(observe_only) — no money moved")
    return state


def click_adjust_account(state: DepositState) -> DepositState:
    """The single irreversible click. After this, money has either moved
    or the form rejected. Either way IWCS state will reflect it.

    No retry. Pattern B (post-condition verify) on the TS side reads back
    the balance regardless of how this call returns.

    CRASH-SAFE (B4): ``submit_dispatched`` is set BEFORE the click, so if ``_click``
    raises (xdotool/display error, timeout) the outcome is UNKNOWN — money MAY have
    moved. We must NOT report that as "nothing happened": we record the dispatch, fail
    closed with an unknown-outcome marker, and let reconcile determine the truth. (A hard
    process death here is covered separately by the orchestrator's durable pending-intent
    record, which the NEXT run recovers.)"""
    if state.get("error"):
        return state
    if state.get("observe_only"):
        # Defence in depth: the graph edge already routes observe-mode runs away
        # from this node. If one ever reaches here, refuse rather than post.
        state["error"] = "observe_only run reached the Save click — refusing (no money moved)"
        return state
    x, y = state["coords"]["adjust_account_button"]
    state["submit_dispatched"] = True    # evidence BEFORE the irreversible action
    try:
        _click(x, y, dwell_after=1.5)   # extra dwell — IWCS submit takes ~1s to settle
    except Exception as err:
        # The click may have partially dispatched. Do NOT claim nothing moved.
        state["error"] = (
            f"submit dispatch error (money may have moved, outcome unknown): {err}"
        )
        return state
    state["submitted"] = True
    return state


def read_confirmation(state: DepositState) -> DepositState:
    """Read the post-submit state: new balance, any confirmation banner,
    any error banner, any transaction reference / journal number."""
    if state.get("error") and not state.get("submitted"):
        # Submit didn't happen — no confirmation to read. Skip.
        return state
    try:
        out = _read(
            state["page"],
            "confirmation",
            goal=(
                "After clicking the 'Adjust account' button on the IWCS "
                "Adjust Balance form, the canvas should now show either:\n"
                "  (a) a success state with the updated trading balance "
                "and possibly a confirmation banner with a transaction ID "
                "or journal number; or\n"
                "  (b) an error banner explaining why the submit was "
                "rejected.\n\n"
                "Return: balance_after (the new trading balance as a "
                "number), confirmation_text (verbatim success banner text "
                "if visible), ledger_ref (verbatim transaction/journal id "
                "if shown), error_text (verbatim error banner if visible)."
            ),
            schema=_CONFIRMATION_SCHEMA,
            max_steps=25,
        )
        state["balance_after"]     = out.get("balance_after")
        state["confirmation_text"] = out.get("confirmation_text")
        state["ledger_ref"]        = out.get("ledger_ref")
        if out.get("error_text"):
            state["error"] = out["error_text"]
    except DepositReadError as err:
        # The submit happened — but we couldn't read the result. This is
        # the "IWCS state unknown" case: the TS side's Pattern B verify
        # will re-read the balance and either reconcile or flag drift.
        state["error"] = f"read_confirmation: {err} (submit may have landed; verify externally)"
    return state


def strict_zero_check(state: DepositState) -> DepositState:
    """POST-COMMIT EFFECT GATE (living node). Prove the money actually moved by
    the exact amount — balance_after - balance_before == amount to the half-cent —
    or fail closed. Pure Python, no LLM; mirrors the TS graph's verifyExecution.

    Fail-CLOSED contract: if the Adjust-account click LANDED (``submitted``) but the
    effect cannot be confirmed (balance_after unreadable), that is NOT a success —
    it is a landed-but-unverified post that requires reconcile. Reporting it as
    green would be the worst outcome (money may have moved with no record), so the
    gate raises an explicit error. A clean rejection (error banner) or an abort
    before the click leaves ``effect_verified`` unset and passes the error through.
    """
    if state.get("error"):
        return state                      # rejection banner / upstream abort already flagged
    # NOTE: a captured "Journal posted. ID=<n>" ref proves the post LANDED, not
    # that the AMOUNT is right — so it does NOT short-circuit this gate. The ref
    # is carried through to the TS layer regardless (fd.ledgerRef), where a
    # readable balance-delta mismatch is routed to human reconciliation rather
    # than auto-accepted. Auto-verifying on the journal alone masked a genuine
    # wrong-amount post (proven by the $4-stated/$5-moved case); the reconcile
    # queue is the correct home for a landed-but-unverifiable deposit. The real
    # fix for false-positives here is a reliable post-submit balance read, not a
    # weaker gate.
    bb = state.get("balance_before")
    ba = state.get("balance_after")
    amt = state.get("amount")
    if bb is None or ba is None or amt is None:
        if state.get("submitted"):
            # committed but unverifiable → fail closed, hand reconcile what we have
            state["error"] = (
                "effect UNVERIFIED: Adjust-account landed but the effect could not be "
                f"confirmed (balance_before={bb}, balance_after={ba}, amount={amt}, "
                f"ledger_ref={state.get('ledger_ref')}) — reconcile required, NOT a "
                "confirmed success"
            )
        # not submitted → nothing moved; cause (if any) already captured upstream
        return state
    delta = float(ba) - float(bb)
    # A refusal and a WRONG-AMOUNT post both fail this gate, but they demand
    # opposite responses from whoever reads the alert, so they must not share a
    # label. Both used to report "balance drift", which reads as "money moved,
    # incorrectly" — the alarming case — even when nothing had moved at all.
    #
    # This is decided from arithmetic, deliberately NOT from a rejection banner.
    # Searched all three corpora on 2026-07-28 for what IWCS actually says when it
    # refuses an adjustment: 306 call frames, 173 walkthrough states, 377
    # transcript segments. There is no example. The only 'failed' text anywhere is
    # the benign 'Failed clawbacks (RS/PM): 0/0' banner field (already stripped
    # before error scanning) and Citrix client errors like 'Cannot connect to
    # server'; Carlos's "these were just rejected" is about OUR deposit records,
    # not an IWCS form. So the keyword list in read_confirmation_from_tokens is
    # ungrounded for this case and cannot be relied on. An unchanged balance is
    # observable regardless of what the banner says.
    if abs(delta) <= 0.005 and abs(float(amt)) > 0.005:
        state["no_effect"] = True
        state["error"] = (
            f"NO EFFECT: balance unchanged ({bb} → {ba}) after the Adjust-account "
            f"click for {amt:.2f}. The post did NOT take — no money moved. This is "
            f"the SAFE failure: find why it was refused, then re-post deliberately. "
            f"ledger_ref={state.get('ledger_ref')}"
        )
        return state
    if abs(delta - float(amt)) > 0.005:
        state["error"] = (
            f"WRONG AMOUNT MOVED — DO NOT RETRY: balance_before={bb} "
            f"balance_after={ba} delta={delta:.2f} expected={amt:.2f}. Money moved "
            f"by an amount we did not ask for; a retry would compound it. Needs a "
            f"human against the IWCS ledger. ledger_ref={state.get('ledger_ref')}"
        )
        return state
    state["effect_verified"] = True       # positive assertion: money moved by the exact amount
    return state


def _validate_verdict(mine_count: int, journal_ref) -> dict:
    """VALIDATE phase — pure verdict from how many ledger rows carry OUR marker.

    This is the authoritative post-check: it reads back the marker WE wrote rather
    than inferring from the unreliable balance OCR.
      1  → posted exactly once → confirmed.
      >=2 → WE double-posted → double_detected, extras must be reversed.
      0  → our marker not seen. IWCS's own 'Journal posted ID=<n>' (journal_ref)
           is authoritative that it LANDED, so a confirmed post is not fail-blocked
           on a flaky read-back (the live IWCS ext-ref filter is unreliable — see
           check_deposit_posted); it defers to the count reconciliation. Only when
           there is ALSO no journal id do we treat 0 as 'never landed'.
    """
    if mine_count == 1:
        return {"effect_verified": True,
                "note": "validate: exactly 1 credit carries our marker — confirmed posted once"}
    if mine_count >= 2:
        return {"double_detected": True,
                "error": f"validate: {mine_count} credits carry our marker — DOUBLE POST; extras must be reversed"}
    # mine_count == 0
    if journal_ref:
        return {"effect_verified": True,
                "note": f"validate: journal {journal_ref} confirmed the post; our marker not read back "
                        f"(flaky read / IWCS filter) — deferred to count reconciliation"}
    return {"error": "validate: 0 credits carry our marker and no journal id — the post did not land; reconcile"}


def _read_back_our_rows(state: DepositState) -> tuple:
    """Best-effort read-back of ledger rows carrying OUR marker. Returns
    (count, ok): ok=False when the read couldn't run (so the verdict falls back
    to the journal id). Uses the deterministic filtered read; counts rows whose
    ext_reference OR description carries our external ref / idempotency key."""
    ext = (state.get("external_ref") or "").strip()
    idem = (state.get("idempotency_key") or "").strip()
    marker = ext or idem
    if not marker:
        return 0, False
    try:
        from .ledger_scrape_subgraph import check_deposit_posted
        res = check_deposit_posted(state["page"], ext_reference=marker)
        if not res.get("ok"):
            return 0, False
        return len(res.get("rows") or []), True
    except Exception as err:
        log.warning("validate_posted_once: read-back failed (%s)", err)
        return 0, False


def validate_posted_once(state: DepositState) -> DepositState:
    """VALIDATE node — read OUR marker back from IWCS and confirm it appears
    exactly once. Runs after read_confirmation, before strict_zero_check, and is
    the deterministic double-post gate (reads our own key, not the balance OCR).
    Skipped on observe/dry runs and when nothing was submitted."""
    if state.get("error") or state.get("observe_only") or not state.get("submitted"):
        return state
    count, ok = _read_back_our_rows(state)
    if not ok:
        # Couldn't read back. Defer to the journal id + reconcile; do NOT fail a
        # journal-confirmed post on a flaky read.
        if state.get("ledger_ref"):
            state["validate_note"] = "validate: read-back inconclusive; journal id present — deferred to reconcile"
        else:
            state["error"] = "validate: read-back inconclusive and no journal id — reconcile required"
        return state
    verdict = _validate_verdict(count, state.get("ledger_ref"))
    if verdict.get("error"):
        state["error"] = verdict["error"]
    if verdict.get("double_detected"):
        state["double_detected"] = True
    if verdict.get("effect_verified"):
        state["effect_verified"] = True
    if verdict.get("note"):
        state["validate_note"] = verdict["note"]
    return state


def _net_confirm_enabled() -> bool:
    return os.environ.get("WININ_NET_CONFIRM", "on").strip().lower() != "off"


def confirm_net_reconciled(state: DepositState) -> DepositState:
    """CONFIRM — post-commit money gate, the actor-agnostic double-catch (WININ-001
    durable backstop / plan Phase 1).

    validate_posted_once and strict_zero_check prove OUR post is individually
    correct (our marker appears exactly once; our balance delta == our amount).
    Neither can see that an EMPLOYEE also credited this same deposit under a
    DIFFERENT journal ref — leaving the customer over-credited. This gate closes
    that gap by reconciling the customer's NET IWCS deposits (all actors) for the
    deposit's day against what their ATH emails requested (reconcile.py):

        net IWCS top-up credits (− reversals)  ==  expected same-day email total

    net > expected ⇒ a duplicate credit landed. Because this runs POST-commit
    (money already moved), it HOLDS — sets over_credited + needs_review + error so
    the run is never reported as a clean success and an operator reverses the
    extra. It does NOT auto-reverse: driving an IWCS reversal is a new irreversible
    action that earns its own validated rollout.

    Staged/injectable: runs only when TS supplies expected_net_cents AND
    WININ_NET_CONFIRM!=off. Ledger-read failure defers to the cron reconcile
    rather than crashing a good post. Skips on observe/dry runs and prior errors."""
    if state.get("error") or state.get("observe_only") or not state.get("submitted"):
        return state
    expected = state.get("expected_net_cents")
    if expected is None or not _net_confirm_enabled():
        return state

    phone = "".join(ch for ch in str(state.get("phone", "")) if ch.isdigit())

    # Window the customer's ledger to THIS deposit's day so a same-day expected
    # total compares like-for-like (reconcile.py windowing rationale). Derive the
    # day from the idempotency key (WININ-YYYYMMDD-…); skip if undeterminable
    # rather than compare mismatched periods and false-flag.
    import re as _re
    from datetime import date as _date
    m = _re.search(r"(\d{4})(\d{2})(\d{2})", state.get("idempotency_key") or "")
    if not m:
        state["confirm_note"] = "net-confirm: no deposit date on the key — deferred to cron reconcile"
        return state
    try:
        day = _date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        state["confirm_note"] = "net-confirm: bad key date — deferred to cron reconcile"
        return state

    try:
        store = state.get("_net_store")
        if store is None:
            from .iwcs_ledger_store import get_store
            store = get_store()
        rows = store.ledger_for(phone=phone)
    except Exception as err:
        state["confirm_note"] = f"net-confirm: ledger unreadable ({err}) — deferred to cron reconcile"
        return state

    from .reconcile import reconcile_customer, dedupe_ledger_rows, rows_in_window
    windowed = rows_in_window(dedupe_ledger_rows(rows), day, day)
    verdict = reconcile_customer(email_requests_cents=[int(expected)],
                                 iwcs_rows=windowed, customer=phone)
    disc = verdict["discrepancy_cents"]
    tol = int(os.environ.get("WININ_NET_CONFIRM_TOL_CENTS", "0"))

    if disc > tol:
        state["over_credited"] = disc
        state["needs_review"] = True
        state["error"] = (
            f"confirm_net_reconciled (money gate): customer {phone} is OVER-CREDITED "
            f"by ${disc/100:.2f} on {day.isoformat()} (IWCS net "
            f"${verdict['iwcs_net_deposit_cents']/100:.2f} vs emails "
            f"${verdict['email_total_cents']/100:.2f}) — a duplicate credit (likely a "
            f"manual employee post) landed. Our post succeeded; HOLD for operator reversal.")
        log.error("POST-COMMIT OVER-CREDIT: %s", state["error"])
    elif disc < 0:
        state["confirm_note"] = (
            f"net-confirm: under-credited by ${-disc/100:.2f} on {day.isoformat()} "
            f"(a prior post may be missing) — cron reconcile will follow")
    else:
        state["net_confirmed"] = True
    return state


# ─── Graph builder ──────────────────────────────────────────────────────────


def build_deposit_graph():
    """Compile the deposit subgraph. Pure function — call once at module
    load, reuse across requests."""
    builder = StateGraph(DepositState)
    # Process ledger: when WININ_PROCESS_LEDGER is on, every node below auto-logs
    # its inputs/outputs/status/timing + a screenshot to CAO.winin_process_ledger.
    from .process_ledger import instrument_builder
    instrument_builder(builder, "deposit_subgraph")

    builder.add_node("verify_parse_layer",    verify_parse_layer)     # entry money gate
    builder.add_node("pre_post_sync",         pre_post_sync)          # P3.1 live mirror refresh (staged)
    builder.add_node("check_no_duplicate",    check_no_duplicate)     # double-post gate
    builder.add_node("normalize_layout",      normalize_layout)       # census-match window
    builder.add_node("init_coords",           init_coords)
    builder.add_node("read_balance_before",   read_balance_before)
    builder.add_node("open_wallet_dropdown",  open_wallet_dropdown)
    builder.add_node("click_adjust_balance",  click_adjust_balance)
    builder.add_node("verify_form_visible",       verify_form_visible)
    builder.add_node("select_transaction_class",  select_transaction_class)
    builder.add_node("select_transaction_type",   select_transaction_type)
    builder.add_node("type_amount",               type_amount)
    builder.add_node("type_reason",           type_reason)
    builder.add_node("type_external_ref",     type_external_ref)
    builder.add_node("ground_on_live_state",  ground_on_live_state)   # live-state think-act-observe
    builder.add_node("assert_ready_to_post",  assert_ready_to_post)   # pre-commit money gate
    builder.add_node("click_adjust_account",  click_adjust_account)
    builder.add_node("read_confirmation",     read_confirmation)
    builder.add_node("validate_posted_once", validate_posted_once)  # VALIDATE: read our marker back
    builder.add_node("strict_zero_check",     strict_zero_check)
    builder.add_node("confirm_net_reconciled", confirm_net_reconciled)  # CONFIRM: net vs email (actor-agnostic)

    builder.set_entry_point("verify_parse_layer")
    # P3.1: refresh the live per-customer mirror BEFORE the double-post gate reads
    # it, so an employee's just-posted manual credit is visible (staged; the node
    # is a pass-through until WININ_PREPOST_SYNC is enabled).
    builder.add_edge("verify_parse_layer",    "pre_post_sync")
    builder.add_edge("pre_post_sync",         "check_no_duplicate")
    builder.add_edge("check_no_duplicate",    "normalize_layout")
    builder.add_edge("normalize_layout",      "init_coords")
    builder.add_edge("init_coords",           "read_balance_before")
    builder.add_edge("read_balance_before",   "open_wallet_dropdown")
    builder.add_edge("open_wallet_dropdown",  "click_adjust_balance")
    builder.add_edge("click_adjust_balance",      "verify_form_visible")

    # Hover-race recovery. verify_form_visible reports a missed navigation by
    # bumping `_nav_attempts` WITHOUT setting `error` while retries remain; this
    # router is what turns that into another pass. Only the menu re-opens — no
    # field is typed and no Save is clicked on this path — so a retry cannot move
    # money. On the final attempt `_nav_missed` sets `error` and we fall through
    # to the normal chain, where every downstream node short-circuits: the
    # fail-closed shape is unchanged, only the number of chances.
    def _after_verify_form(state: DepositState) -> str:
        if state.get("error"):
            return "select_transaction_class"     # fail closed downstream, as before
        if state.get("_form_confirmed"):
            return "select_transaction_class"
        return "open_wallet_dropdown"             # missed, retries remain

    builder.add_conditional_edges(
        "verify_form_visible", _after_verify_form,
        {"select_transaction_class": "select_transaction_class",
         "open_wallet_dropdown": "open_wallet_dropdown"},
    )
    builder.add_edge("select_transaction_class",  "select_transaction_type")
    builder.add_edge("select_transaction_type",   "type_amount")
    builder.add_edge("type_amount",           "type_reason")
    builder.add_edge("type_reason",           "type_external_ref")
    builder.add_edge("type_external_ref",     "ground_on_live_state")
    builder.add_edge("ground_on_live_state",  "assert_ready_to_post")

    # OBSERVE MODE gate: after the pre-commit money gate passes, an observe-only
    # run routes to END, so the irreversible Save click (click_adjust_account)
    # is NEVER on the executed path. A live post routes to it as normal. This is
    # the structural guarantee that a dry-run cannot move money — not a flag the
    # click node politely checks, but an edge it can't be reached through.
    def _after_gate(state: DepositState) -> str:
        if state.get("error"):
            return END          # gate failed closed — never post
        if state.get("observe_only"):
            return "mark_observed"
        return "click_adjust_account"

    builder.add_node("mark_observed", _mark_observed)
    builder.add_conditional_edges(
        "assert_ready_to_post", _after_gate,
        {"mark_observed": "mark_observed", "click_adjust_account": "click_adjust_account", END: END},
    )
    builder.add_edge("mark_observed",         END)
    builder.add_edge("click_adjust_account",  "read_confirmation")
    builder.add_edge("read_confirmation",     "validate_posted_once")
    builder.add_edge("validate_posted_once",  "strict_zero_check")
    builder.add_edge("strict_zero_check",     "confirm_net_reconciled")
    builder.add_edge("confirm_net_reconciled", END)

    return builder.compile()


# Module-level compiled graph. Importers do
#   from .deposit_subgraph import DEPOSIT_GRAPH
#   final_state = DEPOSIT_GRAPH.invoke(initial_state)
DEPOSIT_GRAPH = build_deposit_graph()
