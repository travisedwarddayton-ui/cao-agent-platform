"""LangGraph subgraph for the first-time-deposit VOUCHER MATCH (D-007).

DRAFT — written offline (VPN blocked) from the grounded flow spec at
docs/sportsbook/iwcs-deposit-flow-spec.md. Coordinates are (0,0) placeholders
until a live calibration session fills them; see §4 of the spec.

Why this exists
===============
`deposit_subgraph.py` replaced the freewheeling vision loop for the Adjust
Balance leg with a deterministic xdotool state machine. The voucher leg was
still the old vision-goal path (`citrix_client.issue_voucher` /
`_build_voucher_goal`). This module is its deterministic counterpart: same
node style, same fail-closed discipline, same `WININ_READ_BACKEND=rpa_clipboard`
read boundary — no pixel/vision read at runtime.

Grounded scope (proven from transcript — do NOT widen without evidence)
=======================================================================
FIRST DEPOSIT ONLY:
  [t=649] "it could be their first deposit and we match them up to $250."
  [t=671] "Because the first time bonus anyways."
  [t=673] "I mean, it's only the first time."     ← decisive
  [t=696] "first time deposit match"  ·  [t=713] "you just put first deposit match"
The leg is GATED on a first-deposit check (customer has no prior deposit in our
ledger). If not first-deposit, the subgraph SKIPS cleanly — it does not click.

MATCH + CAP:
  voucher amount = min(deposit_amount, 250)   ([t=649] cap; [t=697] $130→$130).

FIELD LABELS (verbatim; nav corrected from the live atlas, frame 024):
  Profile → 'Manage vouchers' action button (Customer-details row y≈269).
  (The old citrix_client._build_voucher_goal path "Wallet → Manage Promotions →
  Manage Vouchers" was WRONG — there is no such Wallet submenu; the entry is the
  Customer-details action-button row. Header must read 'Manage vouchers'.)
  'Add new' (ONCE) → 'Voucher type' = "First Time Deposit Match 2026 (FTDM 2026)"
  'Original amount' = min(deposit,250) → 'Description' = "First Time Deposit Match"
  (only if blank) → 'Reason' textarea = audit note → 'Expiry date' BLANK (auto) →
  'Save' (ONCE).

Decoupling (D-007 invariant)
============================
Runs AFTER the deposit posts. A voucher failure must NOT roll back a posted
deposit — the orchestrator records VoucherOutcome separately. This subgraph
therefore has no strict_zero_check and never touches the deposit.
"""

from __future__ import annotations

import logging
import os
import subprocess
import time
from typing import Any, Optional, TypedDict

from .ocr_read import VOUCHER_TYPE, classify_name_read   # single source (shared with the read layer)

log = logging.getLogger(__name__)


# ─── Grounded constants (do NOT change without re-confirming IWCS labels) ─────

# VOUCHER_TYPE is imported from ocr_read (single source shared with rpa_read's
# voucher reader, so the on-screen exact-match can't drift between the two).
VOUCHER_DESCRIPTION = "First Time Deposit Match"
VOUCHER_MATCH_CAP   = 250.0          # [t=649] "match them up to $250"
SUBMIT_LABEL        = "Save"         # NOT "Adjust account" (that's the deposit leg)


class VoucherError(RuntimeError):
    """Local read/verify failure. Defined here (not imported from vision_agent)
    so this module stays import-light and testable without the anthropic chain."""


# ─── State ────────────────────────────────────────────────────────────────────


class VoucherState(TypedDict, total=False):
    _run_id:          Optional[str]   # process-ledger run correlation (traced wrapper)
    _seq:             Optional[int]
    # ── Inputs (set by the orchestrator, AFTER a posted deposit) ──
    phone:            str
    customer_name:    str
    deposit_amount:   float          # the deposit we are matching
    is_first_deposit: bool           # ledger-derived gate; False → skip cleanly
    note:             Optional[str]  # audit string for the Reason textarea
    idempotency_key:  Optional[str]

    # ── Derived ──
    voucher_amount:   float          # min(deposit_amount, VOUCHER_MATCH_CAP)

    # ── Coordinates (from calibration; (0,0) placeholders until then) ──
    coords:           dict[str, tuple[int, int]]

    # ── Reads (rpa_clipboard) ──
    confirmation_text: Optional[str]
    voucher_ref:       Optional[str]
    _voucher_type_value: Optional[str]   # read back from the form
    _description_value:  Optional[str]
    # Verified-this-run flags (set by the gate nodes; DECLARED so langgraph
    # persists them across node boundaries — undeclared keys are dropped).
    _form_verified:        bool
    _voucher_type_verified: Optional[str]

    # ── Terminal markers ──
    submitted:        bool
    skipped:          bool            # True when not a first deposit (no-op success)
    error:            Optional[str]
    voucher_effect_verified: Optional[bool]  # True when a ref/confirmation confirms creation
    voucher_warning:  Optional[str]   # non-fatal: Save landed but effect unconfirmed (reconcile)

    # ── Housekeeping ──
    screenshots:      list[str]
    page:             Any             # XvfbPage — passed through, not serialized


# ─── Calibration placeholders (filled by iwcs_calibrate on a live session) ────

VOUCHER_DEFAULT_COORDS: dict[str, tuple[int, int]] = {
    "profile_nav":             (0, 0),   # global nav 'Profile' — RETURN to Customer
                                         # details after the deposit (we land on the
                                         # Wallet 'Adjust balance' screen), so the
                                         # action-button row (with Manage vouchers) shows.
    "manage_vouchers_item":    (0, 0),   # Customer-details action-button row 'Manage vouchers'
    "add_new_button":          (0, 0),
    "voucher_type_dropdown":   (0, 0),
    "original_amount_input":   (0, 0),
    "description_input":        (0, 0),
    "voucher_reason_input":    (0, 0),   # the Reason textarea (frame 024). NAMESPACED:
                                         # deposit_subgraph also loads this shared coords
                                         # file and uses 'reason_input' at a DIFFERENT
                                         # position (463,448) — they must not collide.
    "save_button":             (0, 0),
}


def _load_calibrated_coords() -> dict[str, tuple[int, int]]:
    """Merge calibrated coords over the placeholders. Import-light: pulls
    iwcs_calibrate lazily and degrades to placeholders if it can't load, so a
    test import never requires a calibration file or the display."""
    merged = dict(VOUCHER_DEFAULT_COORDS)
    try:
        from .iwcs_calibrate import load_coords
        loaded = load_coords()
        if loaded:
            merged.update({k: v for k, v in loaded.items() if k in VOUCHER_DEFAULT_COORDS})
    except Exception as err:  # pragma: no cover - defensive
        log.warning("voucher_subgraph: couldn't load calibration (%s); using placeholders", err)
    return merged


_CALIBRATED_COORDS = _load_calibrated_coords()


# ─── xdotool effector (mirrors deposit_subgraph; kept local to stay import-light) ──
# TODO(refactor): extract these + deposit_subgraph's copies into a shared
# _effector.py once both subgraphs are stable. Duplicated deliberately for now
# so this draft imports without dragging in vision_agent → anthropic.


def _xdotool(*args: str, sleep_after: float = 0.1) -> None:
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
    _xdotool("mousemove", str(x), str(y), sleep_after=dwell_before)
    _xdotool("click", "1", sleep_after=dwell_after)


def _type(text: str) -> None:
    _xdotool("type", "--delay", "30", text, sleep_after=0.15)


# ─── Read boundary (WININ_READ_BACKEND — deterministic in prod, fail-closed) ──

# OCR-ONLY default (IWCS blocks server→client clipboard; OCR is the only reader
# that works — see winin_clipboard_server_blocked).
_READ_BACKEND = os.environ.get("WININ_READ_BACKEND", "ocr").strip().lower()


def _read_with_vision(page: Any, goal: str, schema: dict, max_steps: int) -> dict:
    """Vision fallback — imported lazily so the module stays anthropic-free at
    import time. Only reachable on the opt-in 'rpa+vision' backend."""
    from .vision_agent import VisionAgent
    agent = VisionAgent(
        model=os.environ.get("WININ_SUBGRAPH_READ_MODEL", "claude-opus-4-7"),
        effort="medium",
        max_steps=max_steps,
    )
    return agent.run(
        page=page, goal=goal, result_schema=schema,
        read_only=True, initial_screenshot=True,
    ).result


def _rpa_try(page: Any, kind: str) -> tuple[Optional[dict], str]:
    """Deterministic clipboard read (PRODUCTION). kind ∈ {'voucher_form',
    'voucher_confirmation'}. Returns (fields, "") on a trusted read or
    (None, reason) otherwise. Never raises for a miss."""
    try:
        from .rpa_read import get_reader
    except Exception as err:
        return None, f"rpa_read import failed: {err}"
    reader = get_reader()
    if not reader.available():
        return None, "rpa_clipboard unavailable (xdotool/xclip missing or regions uncalibrated)"
    if kind == "voucher_form":
        r = reader.read_voucher_form(page)
    elif kind == "voucher_confirmation":
        r = reader.read_voucher_confirmation(page)
    else:  # pragma: no cover - programming error
        return None, f"unknown read kind {kind!r}"
    log.info("rpa[%s] ok=%s reason=%s fields=%s", kind, r.ok, r.reason, r.fields)
    return (r.fields, "") if r.ok else (None, r.reason or "read not trusted")


def _read(page: Any, kind: str, *, goal: str, schema: dict, max_steps: int) -> dict:
    """Backend-agnostic screen read. PRODUCTION default 'rpa_clipboard' is
    deterministic and FAILS CLOSED — raises VoucherError rather than guessing
    or reaching for an external API."""
    if _READ_BACKEND in ("rpa_clipboard", "rpa", "rpa+vision"):
        fields, reason = _rpa_try(page, kind)
        if fields is not None:
            return fields
        if _READ_BACKEND != "rpa+vision":
            raise VoucherError(
                f"deterministic RPA read {kind!r} failed ({reason}); "
                f"WININ_READ_BACKEND={_READ_BACKEND} forbids fallback — failing closed."
            )
        log.info("rpa[%s] falling back to vision agent: %s", kind, reason)
        return _read_with_vision(page, goal=goal, schema=schema, max_steps=max_steps)
    # TEST/legacy backends
    return _read_with_vision(page, goal=goal, schema=schema, max_steps=max_steps)


_FORM_SCHEMA = {
    "type": "object",
    "properties": {
        "header":            {"type": ["string", "null"]},
        "customer_name":     {"type": ["string", "null"]},
        "voucher_type_value": {"type": ["string", "null"]},
        "description_value": {"type": ["string", "null"]},
        "save_button_present": {"type": "boolean"},
    },
    "required": ["header", "save_button_present"],
    "additionalProperties": False,
}
_CONFIRMATION_SCHEMA = {
    "type": "object",
    "properties": {
        "confirmation_text": {"type": ["string", "null"]},
        "voucher_ref":       {"type": ["string", "null"]},
        "error_text":        {"type": ["string", "null"]},
    },
    "required": ["confirmation_text", "voucher_ref", "error_text"],
    "additionalProperties": False,
}


# ─── Pure helpers ──────────────────────────────────────────────────────────────


def compute_voucher_amount(deposit_amount: float) -> float:
    """Match the deposit, capped at $250. Pure — grounded [t=649]/[t=697]."""
    return round(min(float(deposit_amount), VOUCHER_MATCH_CAP), 2)


# ─── Nodes ─────────────────────────────────────────────────────────────────────


def gate_first_deposit(state: VoucherState) -> VoucherState:
    """FIRST GATE. The voucher is first-deposit-only ([t=673] "it's only the
    first time"). If the ledger says this isn't the customer's first deposit,
    skip the whole leg cleanly — a no-op success, NOT an error."""
    state.setdefault("submitted", False)
    state.setdefault("skipped", False)
    state.setdefault("screenshots", [])
    if not state.get("is_first_deposit"):
        state["skipped"] = True
        log.info("voucher: not a first deposit — skipping (no clicks). phone=%s", state.get("phone"))
    return state


def compute_amount(state: VoucherState) -> VoucherState:
    if state.get("skipped") or state.get("error"):
        return state
    dep = state.get("deposit_amount")
    if not isinstance(dep, (int, float)) or dep <= 0:
        state["error"] = f"voucher: invalid deposit_amount {dep!r}"
        return state
    state["voucher_amount"] = compute_voucher_amount(dep)
    return state


def init_coords(state: VoucherState) -> VoucherState:
    if state.get("skipped") or state.get("error"):
        return state
    state.setdefault("coords", _CALIBRATED_COORDS)
    if state["coords"].get("save_button") == (0, 0):
        state["error"] = (
            "Voucher coords not calibrated. Run "
            "`python -m winin_worker.iwcs_calibrate` on the sidecar (voucher leg) "
            "then redeploy — clicking (0,0) is worse than refusing."
        )
    return state


def open_manage_vouchers(state: VoucherState) -> VoucherState:
    """Return to Customer details, then open the Manage vouchers form.

    Post-deposit the console is on the Wallet 'Adjust balance' screen, where the
    Customer-details action-button row (with 'Manage vouchers') is NOT visible.
    So we (1) click the global 'Profile' nav to return to Customer details for the
    still-selected customer, then (2) click the 'Manage vouchers' action button on
    that row. Both are non-mutating navigation; a wrong landing is caught
    fail-closed downstream at verify_voucher_form before any Save."""
    if state.get("skipped") or state.get("error"):
        return state
    # 1) back to Customer details (Profile nav) for the selected customer
    px, py = state["coords"]["profile_nav"]
    _click(px, py, dwell_after=0.8)
    # 2) open Manage vouchers from the Customer-details action-button row
    mx, my = state["coords"]["manage_vouchers_item"]
    _click(mx, my, dwell_after=0.8)
    return state


def click_add_new(state: VoucherState) -> VoucherState:
    """Click 'Add new' — AT MOST ONCE (D-007 kill-switch)."""
    if state.get("skipped") or state.get("error"):
        return state
    x, y = state["coords"]["add_new_button"]
    _click(x, y, dwell_after=0.8)
    return state


def verify_voucher_form(state: VoucherState) -> VoucherState:
    """Confirm we're on the Manage Vouchers add-new form (header + customer
    unchanged + Save present) BEFORE typing anything. Fails closed."""
    if state.get("skipped") or state.get("error"):
        return state
    try:
        out = _read(
            state["page"], "voucher_form",
            goal="Confirm the Manage Vouchers 'Add new' form is visible: header "
                 "reads 'Manage vouchers', the Voucher type dropdown and Original "
                 "amount field are present, and the submit button reads 'Save'.",
            schema=_FORM_SCHEMA, max_steps=15,
        )
    except VoucherError as err:
        state["error"] = f"verify_voucher_form: {err}"
        return state

    header = (out.get("header") or "").strip()
    if "voucher" not in header.lower():
        state["error"] = (
            f"verify_voucher_form: header={header!r} does not look like the "
            f"Manage Vouchers form — refusing (may have landed on wrong page)."
        )
        return state
    # Customer must remain in context (D-007 invariant). Defense-in-depth — identity
    # was already proven at the search name-match gate (G1). Robustness: only an
    # 'ok'-shaped read that mismatches is a wrong-customer abort; a garbled/empty
    # read here is a non-fatal warning (a provisional-region miss), not a hard fail.
    want = (state.get("customer_name") or "").strip()
    got  = (out.get("customer_name") or "").strip()
    gq = classify_name_read(got)
    if want and gq == "ok" and want.lower() not in got.lower():
        state["error"] = (
            f"verify_voucher_form: customer in context is {got!r}, expected "
            f"{want!r} — refusing to issue a voucher against the wrong customer."
        )
        return state
    if want and gq != "ok":
        state["voucher_warning"] = (
            f"verify_voucher_form: customer-name read {gq} ({got!r}); relying on the "
            "upstream search name-match gate (defense-in-depth)."
        )
    if not out.get("save_button_present", False):
        state["error"] = "verify_voucher_form: no 'Save' button present — not the add-new form."
        return state
    state["_voucher_type_value"] = out.get("voucher_type_value")
    state["_description_value"]  = out.get("description_value")
    state["_form_verified"] = True   # header + customer + Save-present all passed
    return state


def set_voucher_type(state: VoucherState) -> VoucherState:
    """Select the exact voucher-type literal. Conservative: after selecting we
    re-read and refuse if it isn't exactly VOUCHER_TYPE — never pick a similar
    option (D-007). NOTE(live): the selection mechanic (keyboard type-ahead vs.
    clicking an option coord) must be confirmed on a live form during calibration."""
    if state.get("skipped") or state.get("error"):
        return state
    if state.get("_voucher_type_value") == VOUCHER_TYPE:
        state["_voucher_type_verified"] = VOUCHER_TYPE
        return state  # already correct (rare on a fresh add-new form)
    x, y = state["coords"]["voucher_type_dropdown"]
    _click(x, y, dwell_after=0.4)
    _type(VOUCHER_TYPE)          # native <select> type-ahead; verified below
    _xdotool("key", "Return", sleep_after=0.3)
    # Re-read to confirm the exact literal took. Fail closed on mismatch.
    try:
        out = _read(
            state["page"], "voucher_form",
            goal=f"Read the current value of the 'Voucher type' dropdown. Expected "
                 f"exactly: {VOUCHER_TYPE!r}.",
            schema=_FORM_SCHEMA, max_steps=10,
        )
    except VoucherError as err:
        state["error"] = f"set_voucher_type: {err}"
        return state
    got = (out.get("voucher_type_value") or "").strip()
    if got != VOUCHER_TYPE:
        state["error"] = (
            f"set_voucher_type: dropdown shows {got!r}, expected exactly "
            f"{VOUCHER_TYPE!r}. Refusing — do NOT pick a similar option "
            f"(operator must verify IWCS voucher-type labels)."
        )
    else:
        state["_voucher_type_verified"] = VOUCHER_TYPE
    return state


def type_original_amount(state: VoucherState) -> VoucherState:
    if state.get("skipped") or state.get("error"):
        return state
    x, y = state["coords"]["original_amount_input"]
    _click(x, y)
    _xdotool("key", "ctrl+a", sleep_after=0.1)
    _type(f"{state['voucher_amount']:.2f}")
    return state


def ensure_description(state: VoucherState) -> VoucherState:
    """Type the Description only if IWCS left it blank (D-007 G-9)."""
    if state.get("skipped") or state.get("error"):
        return state
    desc = (state.get("_description_value") or "").strip()
    if desc:
        return state  # auto-populated — leave it
    x, y = state["coords"]["description_input"]
    _click(x, y)
    _type(VOUCHER_DESCRIPTION)
    return state


def type_reason(state: VoucherState) -> VoucherState:
    """Type the audit note into the Reason textarea (D-007 G-2). Optional."""
    if state.get("skipped") or state.get("error"):
        return state
    note = state.get("note")
    if not note or not note.strip():
        return state
    x, y = state["coords"]["voucher_reason_input"]
    _click(x, y)
    _xdotool("key", "ctrl+a", sleep_after=0.1)
    _type(note.strip())
    return state
    # Expiry date is intentionally left BLANK — IWCS auto-expires per type.


def click_save(state: VoucherState) -> VoucherState:
    """The single Save click — AT MOST ONCE (D-007). No retry."""
    if state.get("skipped") or state.get("error"):
        return state
    x, y = state["coords"]["save_button"]
    _click(x, y, dwell_after=1.5)
    state["submitted"] = True
    return state


def read_confirmation(state: VoucherState) -> VoucherState:
    if state.get("skipped"):
        return state
    if state.get("error") and not state.get("submitted"):
        return state  # never submitted — nothing to read
    try:
        out = _read(
            state["page"], "voucher_confirmation",
            goal="After clicking Save on the voucher form, read any confirmation "
                 "banner, voucher reference, or error text the canvas shows.",
            schema=_CONFIRMATION_SCHEMA, max_steps=20,
        )
        state["confirmation_text"] = out.get("confirmation_text")
        state["voucher_ref"]       = out.get("voucher_ref")
        if out.get("error_text"):
            state["error"] = out["error_text"]
    except VoucherError as err:
        state["error"] = f"read_confirmation: {err} (Save may have landed; verify externally)"
    return state


def verify_voucher_effect(state: VoucherState) -> VoucherState:
    """POST-COMMIT EFFECT GATE (living node). After Save, positively confirm the
    voucher was created — a ``voucher_ref`` (V-NNNNN) or a confirmation banner — and
    set ``voucher_effect_verified``. Unlike the deposit gate this is NON-FATAL
    (D-007): a voucher that Saved but whose confirmation could not be read is
    recorded as an unverified WARNING for reconcile, not a hard error, so it never
    silently reports success and never aborts the (already-completed) run."""
    if state.get("skipped") or not state.get("submitted"):
        return state
    if state.get("error"):
        return state                      # rejection banner / read failure already flagged
    if state.get("voucher_ref") or state.get("confirmation_text"):
        state["voucher_effect_verified"] = True
    else:
        state["voucher_effect_verified"] = False
        state["voucher_warning"] = (
            "voucher effect UNVERIFIED: Save landed but no confirmation/ref was read "
            "— reconcile the voucher externally (non-fatal, D-007)"
        )
    return state


# ─── Quality gates (living nodes) ────────────────────────────────────────────


def verify_voucher_reads(state: VoucherState) -> VoucherState:
    """ENTRY MONEY GATE (living node). Before touching the console, prove the
    deterministic parse layer still reads a golden corpus of real IWCS voucher
    strings (type literal, header, V-ref) correctly. A parser regression would
    silently mis-read the voucher form → fail closed instead of issuing on an
    unsound reader. Pure strings; never uses ``assert`` (-O strips it)."""
    state.setdefault("submitted", False)
    state.setdefault("skipped", False)
    state.setdefault("screenshots", [])
    from .golden_corpus import check_parse_layer   # lazy: import-light
    fails = check_parse_layer()
    if fails:
        state["error"] = (
            "verify_voucher_reads (money gate): parse-layer regression — refusing "
            "to issue a voucher on an unsound reader:\n  " + "\n  ".join(fails)
        )
        log.error("VOUCHER ABORTED at entry gate: %s", state["error"])
    return state


def assert_voucher_ready(state: VoucherState) -> VoucherState:
    """PRE-COMMIT MONEY GATE (living node), IMMEDIATELY before the one Save click.
    Re-asserts every invariant that makes issuing the voucher safe; on ANY failure
    it sets state['error'] so click_save skips — fail closed, NO retry, never
    ``assert``. (verify_voucher_form BOUNDS the form; this BOUNDS the commit;
    read_confirmation VERIFIES the effect.)"""
    if state.get("skipped") or state.get("error"):
        return state
    coords = state.get("coords") or {}
    amt = state.get("voucher_amount")
    fail: Optional[str] = None

    if coords.get("save_button") in (None, (0, 0)):
        fail = "save_button coord not calibrated (would click 0,0)"
    elif isinstance(amt, bool) or not isinstance(amt, (int, float)) or amt <= 0:
        fail = f"voucher_amount {amt!r} is not a positive number"
    elif float(amt) > VOUCHER_MATCH_CAP:
        fail = f"voucher_amount {float(amt):.2f} exceeds the ${VOUCHER_MATCH_CAP:.2f} match cap"
    elif not state.get("_form_verified"):
        fail = "voucher form not verified this run (header / customer / Save-present)"
    elif state.get("_voucher_type_verified") != VOUCHER_TYPE:
        fail = (f"voucher type not verified == {VOUCHER_TYPE!r} "
                f"(got {state.get('_voucher_type_verified')!r})")
    elif not (state.get("idempotency_key") or "").strip():
        fail = "missing idempotency_key — refusing an un-deduplicable voucher"

    if fail:
        state["error"] = f"assert_voucher_ready (money gate): {fail}"
        log.error("VOUCHER ABORTED pre-commit: %s", state["error"])
    else:
        log.info("assert_voucher_ready PASSED: amount=%.2f<=%.2f type=%r keyed=%s "
                 "— clearing the single Save click.",
                 float(amt), VOUCHER_MATCH_CAP, VOUCHER_TYPE,
                 bool(state.get("idempotency_key")))
    return state


# ─── Graph builder ─────────────────────────────────────────────────────────────


def build_voucher_graph():
    """Compile the voucher subgraph. langgraph is imported lazily so importing
    this module (for node-level unit tests) never requires langgraph."""
    from langgraph.graph import END, StateGraph

    b = StateGraph(VoucherState)
    from .process_ledger import instrument_builder
    instrument_builder(b, "voucher_subgraph")   # per-node process ledger (WININ_PROCESS_LEDGER)
    for name, fn in [
        ("verify_voucher_reads", verify_voucher_reads),   # entry money gate
        ("gate_first_deposit",  gate_first_deposit),
        ("compute_amount",      compute_amount),
        ("init_coords",         init_coords),
        ("open_manage_vouchers", open_manage_vouchers),
        ("click_add_new",       click_add_new),
        ("verify_voucher_form", verify_voucher_form),
        ("set_voucher_type",    set_voucher_type),
        ("type_original_amount", type_original_amount),
        ("ensure_description",  ensure_description),
        ("type_reason",         type_reason),
        ("assert_voucher_ready", assert_voucher_ready),   # pre-commit money gate
        ("click_save",          click_save),
        ("read_confirmation",   read_confirmation),
        ("verify_voucher_effect", verify_voucher_effect),   # post-commit effect gate
    ]:
        b.add_node(name, fn)

    b.set_entry_point("verify_voucher_reads")
    # Linear spine; every node is a no-op when state['skipped'] or state['error']
    # is set, so the gate/skip short-circuits without conditional edges.
    order = [
        "verify_voucher_reads", "gate_first_deposit", "compute_amount", "init_coords",
        "open_manage_vouchers", "click_add_new", "verify_voucher_form",
        "set_voucher_type", "type_original_amount", "ensure_description",
        "type_reason", "assert_voucher_ready", "click_save", "read_confirmation",
        "verify_voucher_effect",
    ]
    for a, c in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge("verify_voucher_effect", END)
    return b.compile()


# Compiled lazily by the importer:
#   from .voucher_subgraph import build_voucher_graph
#   VOUCHER_GRAPH = build_voucher_graph()
