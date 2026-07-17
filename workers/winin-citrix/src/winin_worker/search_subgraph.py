"""LangGraph subgraph: deterministic customer SEARCH + OPEN + name-match.

Why this exists
===============
The end-to-end IWCS graph (iwcs_graph.py) goes access → deposit, but nothing
navigates from the post-login *Customer search* page to the specific customer's
*Customer details* page — deposit_subgraph assumes the customer is already
loaded. Historically that gap was filled by the legacy VISION path
(`citrix_client.verify_customer`, which types the phone, presses Enter, and lets
Claude read the banner). This module is its deterministic, vision-free
counterpart: same fail-closed discipline, same `WININ_READ_BACKEND=rpa_clipboard`
read boundary — no pixel/vision read at runtime.

Grounded flow (from citrix_client.verify_customer + Carlos's canonical walkthrough
step 7 "search by phone; visually verify the customer's name matches the email")
============================================================================
  1. Be on the *Customer search* page (access_subgraph lands here post-login).
  2. Click the quick 'Account number or username' box, type the phone DIGITS,
     press Enter. (verify_customer does exactly "type digits → Enter → read
     banner"; that is the quick-box direct lookup, not the full-form + Search
     button.)
  3. Branch on the page we actually land on — read deterministically from the
     Chrome window title (`page.list_windows()` → "Integrated Wallet :: <screen>",
     no calibration needed):
       • "Customer details"          → landed directly (unique phone).
       • "Customer search results"   → a list; open the first row.
       • "Customer search" (still)   → not found → FAIL CLOSED.
  4. On Customer details, read the banner customer name via rpa_clipboard and
     verify it matches the email's customer_name (the safety gate — never operate
     on the wrong customer). Mismatch or unreadable name → FAIL CLOSED.

Coordinates come from the atlas-emitted iwcs-coords.json (keys `quick_search_box`,
`result_row1_open`). (0,0) placeholders → fail fast rather than click the corner.

Terminal contract (for iwcs_graph to gate on)
=============================================
  found=True, on_customer_details=True, customer=<name>, balance=<float|None>
  on success; otherwise error=<reason>, found=False. Read-only — this subgraph
  never clicks a write button, so a failure is always safe to retry.
"""

from __future__ import annotations

import difflib
import logging
import os
from typing import Any, Optional, TypedDict

from .ocr_read import classify_name_read   # import-light shared data layer

log = logging.getLogger(__name__)


# ─── State ────────────────────────────────────────────────────────────────────


class SearchState(TypedDict, total=False):
    # ── Inputs ──
    phone:            str
    expected_name:    Optional[str]   # the email's customer name — the match gate
    idempotency_key:  Optional[str]
    page:             Any             # XvfbPage (or a fake in tests)
    coords:           dict[str, tuple[int, int]]
    reader:           Any             # optional injected rpa reader (tests); prod uses the singleton

    # ── Derived / reads ──
    digits:           str
    landing:          str             # 'details' | 'results' | 'search' | 'login' | 'unknown'
    customer:         Optional[str]
    balance:          Optional[float]
    name_read_quality: Optional[str]  # 'ok' | 'garbled' | 'empty' — diagnoses region-miss vs mismatch
    result_count:     Optional[int]   # rows in the results list (None → unverifiable → fail closed)

    # ── Terminal markers ──
    found:            bool
    on_customer_details: bool
    error:            Optional[str]

    # ── Housekeeping ──
    screenshots:      list[str]


# ─── Calibrated coords (from atlas-emitted iwcs-coords.json) ──────────────────

SEARCH_DEFAULT_COORDS: dict[str, tuple[int, int]] = {
    "quick_search_box": (0, 0),   # 'Account number or username' box (type phone + Enter)
    "result_row1_open": (0, 0),   # leading open-icon of the first results row
}


def _load_calibrated_coords() -> dict[str, tuple[int, int]]:
    """Merge calibrated coords over placeholders. Import-light: pulls
    iwcs_calibrate lazily and degrades to placeholders when it can't load, so a
    node/unit import never needs a calibration file or the display."""
    merged = dict(SEARCH_DEFAULT_COORDS)
    try:
        from .iwcs_calibrate import load_coords
        loaded = load_coords()
        if loaded:
            merged.update({k: v for k, v in loaded.items() if k in SEARCH_DEFAULT_COORDS})
    except Exception as err:  # pragma: no cover - defensive
        log.warning("search_subgraph: couldn't load calibration (%s); using placeholders", err)
    return merged


_CALIBRATED_COORDS = _load_calibrated_coords()

# How long to wait after submitting the lookup / opening a row for JSF to post
# and repaint. The Winin link is ~180ms RTT; 2.5s covers a JSF nav comfortably.
_SETTLE_MS = int(os.environ.get("WININ_SEARCH_SETTLE_MS", "2500"))

_READ_BACKEND = os.environ.get("WININ_READ_BACKEND", "rpa_clipboard").strip().lower()


class SearchError(RuntimeError):
    """Local read/verify failure. Defined here so the module stays import-light
    (no vision_agent/anthropic at import) and node-testable without a display."""


# ─── Pure helpers ──────────────────────────────────────────────────────────────

# Chrome tab titles IWCS paints, longest/most-specific first so "Customer search
# results" is never shadowed by the "Customer search" prefix.
_SCREEN_TITLES = [
    ("Customer search results", "results"),
    ("Customer details",        "details"),
    ("Customer search",         "search"),
    ("Adjust balance",          "adjust"),
    ("Manage vouchers",         "vouchers"),
    ("Login",                   "login"),
]


def classify_screen(titles: list[str]) -> Optional[str]:
    """Map the live window titles to a screen id. IWCS paints the Chrome tab as
    'Integrated Wallet :: <screen>'; we match the most specific first. Returns
    None when no known IWCS screen is visible (caller fails closed)."""
    joined = " || ".join(t for t in (titles or []) if t)
    if "Integrated Wallet" not in joined:
        return None
    for needle, screen in _SCREEN_TITLES:
        if needle in joined:
            return screen
    return None


def _norm_name(s: Optional[str]) -> str:
    return " ".join((s or "").lower().split())


def name_matches(read_name: Optional[str], expected: Optional[str]) -> bool:
    """Safety-gate name comparison. STRICT by design — this decides whether we
    operate on this customer's money.

    - No expectation provided → True (caller still requires a non-empty name).
    - Normalized-equal → True.
    - Every token of `expected` (needs first+last) present in `read_name` → True
      (order-insensitive; tolerates a middle name / suffix on the banner).
    - Else a high-ratio fuzzy fallback (0.90) for minor typos — otherwise False.
    """
    r, e = _norm_name(read_name), _norm_name(expected)
    if not e:
        return True
    if not r:
        return False
    if r == e:
        return True
    rt, et = set(r.split()), set(e.split())
    if len(et) >= 2 and et <= rt:
        return True
    return difflib.SequenceMatcher(None, e, r).ratio() >= 0.90


def _digits(phone: str) -> str:
    return "".join(ch for ch in (phone or "") if ch.isdigit())


# ─── Read boundary (rpa_clipboard in prod; injected reader in tests) ─────────


def _read_customer(state: SearchState) -> tuple[Optional[str], Optional[float], str]:
    """Read the banner customer name (+ balance) deterministically. Returns
    (name, balance, reason). name/balance are None on a failed read; reason is ""
    on success. Honors WININ_READ_BACKEND: prod 'rpa_clipboard' fails closed (no
    pixel/vision read). A reader injected via state['reader'] (tests / opt-in) is
    used as-is."""
    reader = state.get("reader")
    if reader is None:
        if _READ_BACKEND not in ("rpa_clipboard", "rpa", "rpa+vision"):
            return None, None, f"unsupported WININ_READ_BACKEND={_READ_BACKEND!r} for search read"
        try:
            from .rpa_read import get_reader
        except Exception as err:
            return None, None, f"rpa_read import failed: {err}"
        reader = get_reader()
    if hasattr(reader, "available") and not reader.available():
        return None, None, "rpa_clipboard unavailable (xdotool/xclip missing or regions uncalibrated)"
    r = reader.read_balance(state.get("page"))
    if not getattr(r, "ok", False):
        # balance may legitimately be unreadable, but for the NAME gate we only
        # need the name; treat a present name as usable even if balance missing.
        name = (r.fields or {}).get("customer_name")
        if name:
            return name, (r.fields or {}).get("balance"), ""
        return None, None, getattr(r, "reason", "read not trusted") or "read not trusted"
    return r.fields.get("customer_name"), r.fields.get("balance"), ""


# ─── Nodes ─────────────────────────────────────────────────────────────────────


def init_search(state: SearchState) -> SearchState:
    state.setdefault("coords", _CALIBRATED_COORDS)
    state.setdefault("found", False)
    state.setdefault("on_customer_details", False)
    state.setdefault("screenshots", [])
    state["digits"] = _digits(state.get("phone", ""))
    log.info("search.init: %d-digit phone; expected_name=%r; quick_search_box=%s",
             len(state["digits"]), state.get("expected_name"),
             state["coords"].get("quick_search_box"))
    if not state["digits"]:
        state["error"] = "search: phone has no digits"
        return state
    if state["coords"].get("quick_search_box") == (0, 0):
        state["error"] = (
            "search coords not calibrated (quick_search_box=(0,0)). Emit them "
            "with `python scripts/emit_coords.py` and deploy iwcs-coords.json."
        )
    return state


def assert_on_search_page(state: SearchState) -> SearchState:
    """Precondition: we must be on the Customer search page (access_subgraph
    lands here post-login). Fail closed otherwise — we do NOT guess-navigate
    from an arbitrary page (the Search-nav dropdown behaviour is unverified;
    batch re-entry navigation is a documented follow-up)."""
    if state.get("error"):
        return state
    screen = classify_screen(_windows(state))
    log.info("search.assert_on_search_page: visible screen=%r (gate requires 'search')", screen)
    if screen != "search":
        state["error"] = (
            f"search: expected to start on the Customer search page but the "
            f"visible screen is {screen!r}. Ensure the session is on Customer "
            f"search (post-login) before search_subgraph runs."
        )
    return state


def enter_phone(state: SearchState) -> SearchState:
    """Click the quick 'Account number or username' box, clear it, type the phone
    digits, press Enter. Deterministic — effecting goes through the injected
    page so this tests offline."""
    if state.get("error"):
        return state
    page = state["page"]
    x, y = state["coords"]["quick_search_box"]
    log.info("search.enter_phone: quick_search_box=(%d,%d) typing %d digit(s) + Enter",
             x, y, len(state["digits"]))
    page.mouse.click(x, y)
    page.keyboard.press("ctrl+a")
    page.keyboard.type(state["digits"], delay=30)
    page.keyboard.press("Return")
    page.wait_for_timeout(_SETTLE_MS)
    return state


def classify_landing(state: SearchState) -> SearchState:
    """Read the window title to see where the lookup landed."""
    if state.get("error"):
        return state
    titles = _windows(state)
    state["landing"] = classify_screen(titles) or "unknown"
    log.info("search.classify_landing: landing=%s (titles=%s)", state["landing"], titles)
    return state


def _read_result_count(state: SearchState) -> tuple[Optional[int], str]:
    """How many rows the results LIST holds. Returns (count|None, reason); None
    means it could not be determined (the search_results region is live-gated /
    unreadable) → the gate fails closed. Reader contract: an optional
    ``read_result_count(page) -> Optional[int]``; a reader without it (or an
    unavailable rpa_clipboard) yields None → fail closed."""
    reader = state.get("reader")
    if reader is None:
        if _READ_BACKEND not in ("rpa_clipboard", "rpa", "rpa+vision"):
            return None, f"unsupported WININ_READ_BACKEND={_READ_BACKEND!r}"
        try:
            from .rpa_read import get_reader
            reader = get_reader()
        except Exception as err:
            return None, f"rpa_read import failed: {err}"
    if hasattr(reader, "available") and not reader.available():
        return None, "rpa_clipboard unavailable (regions uncalibrated)"
    fn = getattr(reader, "read_result_count", None)
    if fn is None:
        return None, "result-count read unavailable (search_results region live-gated)"
    try:
        c = fn(state.get("page"))
    except Exception as err:
        return None, f"result-count read error: {err}"
    return (c if isinstance(c, int) else None), ("" if isinstance(c, int) else "result-count unreadable")


def verify_result_set(state: SearchState) -> SearchState:
    """RESULT-SET GATE (living node). When the lookup produced a results LIST,
    require EXACTLY ONE match before any row is opened: 0 → not found; >1 →
    ambiguous, refuse to guess which customer; 1 → safe to open. A direct landing
    on Customer details skips this gate. Because the count read needs the
    live-gated search_results region, this FAILS CLOSED on a results list until
    that region is calibrated — safer than blindly opening row 1 on an
    unverified/ambiguous result set."""
    if state.get("error"):
        return state
    if state.get("landing") != "results":
        return state  # direct details (or a fail-closed landing handled downstream)
    count, reason = _read_result_count(state)
    state["result_count"] = count
    digits = state.get("digits")
    if count is None:
        state["error"] = (
            f"search: could not verify the result set before opening a row ({reason}) "
            "— failing closed."
        )
    elif count == 0:
        state["error"] = (
            f"search: phone {digits} returned 0 results — no such customer. Failing closed."
        )
    elif count > 1:
        state["error"] = (
            f"search: phone {digits} returned {count} results — ambiguous; refusing to "
            "guess which customer. Failing closed."
        )
    return state  # count == 1 → proceed to open row 1


def open_result_if_list(state: SearchState) -> SearchState:
    """If the lookup produced a results LIST, open the first row and re-check we
    reached Customer details. If it landed directly on details, no-op. Anything
    else (still on search / unknown / login) → fail closed: no customer.

    Precondition: ``verify_result_set`` has already confirmed exactly one result
    when landing == 'results' (else state['error'] is set and this no-ops)."""
    if state.get("error"):
        return state
    landing = state.get("landing")
    if landing == "details":
        state["on_customer_details"] = True
        return state
    if landing == "results":
        page = state["page"]
        x, y = state["coords"]["result_row1_open"]
        if (x, y) == (0, 0):
            state["error"] = "search: result_row1_open not calibrated; cannot open the result."
            return state
        page.mouse.click(x, y)
        page.wait_for_timeout(_SETTLE_MS)
        if classify_screen(_windows(state)) == "details":
            state["on_customer_details"] = True
            return state
        state["error"] = (
            "search: opened the first result row but did not reach Customer "
            "details (window title unchanged) — failing closed."
        )
        return state
    # landing in {"search","login","unknown", ...}
    state["error"] = (
        f"search: phone {state['digits']} did not resolve to a customer "
        f"(landed on {landing!r}) — failing closed (no customer)."
    )
    return state


def verify_match(state: SearchState) -> SearchState:
    """Read the banner customer name and match it against the email's expected
    name. This is the money-safety gate — a mismatch or unreadable name aborts.
    Also captures the balance for downstream use."""
    if state.get("error"):
        return state
    if not state.get("on_customer_details"):
        state["error"] = "search: verify_match reached without Customer details loaded."
        return state
    name, balance, reason = _read_customer(state)
    state["balance"] = balance
    log.info("search.verify_match: rpa_clipboard read name=%r balance=%s%s",
             name, balance, (f" (reason={reason})" if reason else ""))
    # Robustness gate: classify the read so a region-miss (garbled/empty) is
    # diagnosed as a possible calibration issue, NOT reported as a wrong-customer
    # mismatch. Either way we fail closed — identity MUST be proven here.
    quality = classify_name_read(name)
    state["name_read_quality"] = quality
    if quality != "ok":
        state["error"] = (
            f"search: customer-name read is {quality} ({name!r}) — cannot verify "
            f"identity; possible name-region calibration miss ({reason})."
        )
        return state
    state["customer"] = name
    expected = state.get("expected_name")
    if not name_matches(name, expected):
        state["error"] = (
            f"search: customer on screen is {name!r} but the email expected "
            f"{expected!r} — refusing to operate on a mismatched customer."
        )
        return state
    state["found"] = True
    log.info("search: phone=%s → customer=%r balance=%s (matched expected=%r)",
             state.get("digits"), name, balance, expected)
    return state


# ─── internals ───────────────────────────────────────────────────────────────


def _windows(state: SearchState) -> list[str]:
    page = state.get("page")
    try:
        return list(page.list_windows())
    except Exception as err:  # a dead display is a real failure, surface it
        raise SearchError(f"could not read window list: {err}") from err


# ─── Graph builder ─────────────────────────────────────────────────────────────


def build_search_graph():
    """Compile the search subgraph. langgraph is imported lazily so importing
    this module for node-level unit tests never requires langgraph."""
    from langgraph.graph import END, StateGraph

    b = StateGraph(SearchState)
    order = [
        ("init_search",          init_search),
        ("assert_on_search_page", assert_on_search_page),
        ("enter_phone",          enter_phone),
        ("classify_landing",     classify_landing),
        ("verify_result_set",    verify_result_set),   # results-list money gate
        ("open_result_if_list",  open_result_if_list),
        ("verify_match",         verify_match),
    ]
    for name, fn in order:
        b.add_node(name, fn)
    b.set_entry_point(order[0][0])
    for (a, _), (c, _) in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge(order[-1][0], END)
    return b.compile()


# Compiled lazily by the importer:
#   from .search_subgraph import build_search_graph
#   SEARCH_GRAPH = build_search_graph()
