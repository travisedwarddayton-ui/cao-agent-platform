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
import pathlib
from typing import Any, Optional, TypedDict

from .ocr_read import classify_name_read   # import-light shared data layer

log = logging.getLogger(__name__)


# ─── State ────────────────────────────────────────────────────────────────────


class SearchState(TypedDict, total=False):
    _run_id:          Optional[str]   # process-ledger run correlation (traced wrapper)
    _seq:             Optional[int]
    # ── Inputs ──
    phone:            str
    expected_name:    Optional[str]   # the email's customer name — the match gate
    require_expectation: bool         # True (default, money path): NO expected_name → refuse.
                                      # False: read-only callers (ledger scrape) may proceed on
                                      # phone-exact + single-result when the email carried no
                                      # name at all. A PRESENT-but-different name still refuses
                                      # in BOTH modes — see verify_match.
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
    searched_field:   str             # 'mobile' | 'home' — which phone field was queried
    locate_form_fn:   Any             # test seam: returns the located form dict
    compliance_fields: dict           # account_status/can_log_on/excluded_areas/suspension/failed_clawbacks
    window_normalized: bool

    # ── Terminal markers ──
    found:            bool
    on_customer_details: bool
    error:            Optional[str]
    session_unavailable: bool         # no IWCS window on the display at all: an OUTAGE,
                                      # not a fact about this customer. Callers must route
                                      # it as infrastructure — see session_present().

    # ── Housekeeping ──
    screenshots:      list[str]


# ─── Calibrated coords (from atlas-emitted iwcs-coords.json) ──────────────────

SEARCH_DEFAULT_COORDS: dict[str, tuple[int, int]] = {
    # 'Account number or username' box. NOT usable for a phone lookup — see
    # enter_phone. Kept because the atlas censuses it and other flows may want it.
    "quick_search_box":   (0, 0),
    # The full search form's 'Mobile phone:' input + its 'Search' button. This is
    # the ONLY pair that resolves a phone number to a customer.
    "mobile_phone_field": (0, 0),
    "search_button":      (0, 0),
    "result_row1_open":   (0, 0),   # leading open-icon of the first results row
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
        # Read RECTANGLES (x1,y1,x2,y2) for the OCR region backend. load_coords
        # deliberately returns only 2-element CLICK POINTS, so the rects have to
        # come straight from the file.
        try:
            import json as _json

            from .iwcs_calibrate import COORDS_PATH
            if COORDS_PATH.exists():
                raw = _json.loads(COORDS_PATH.read_text())
                # Any 4-element rect is a read region (name, balance, and the
                # compliance-banner cells). load_coords returns only 2-tuples.
                for rk, v in raw.items():
                    if (rk.endswith("_region")
                            and isinstance(v, (list, tuple)) and len(v) == 4):
                        merged[rk] = tuple(int(n) for n in v)
        except Exception as err:  # pragma: no cover - defensive
            log.warning("search_subgraph: couldn't load read regions (%s)", err)
    except Exception as err:  # pragma: no cover - defensive
        log.warning("search_subgraph: couldn't load calibration (%s); using placeholders", err)
    return merged


_CALIBRATED_COORDS = _load_calibrated_coords()

# How long to wait after submitting the lookup / opening a row for JSF to post
# and repaint. The Winin link is ~180ms RTT; 2.5s covers a JSF nav comfortably.
_SETTLE_MS = int(os.environ.get("WININ_SEARCH_SETTLE_MS", "2500"))

# Pause between finishing the keystrokes and clicking Search. JSF commits an
# input's value on blur/change; submitting in the same instant as the last
# keystroke can post the form with the field still empty, which comes back as
# "No records found" for a customer who is plainly there.
_TYPE_SETTLE_MS = int(os.environ.get("WININ_TYPE_SETTLE_MS", "800"))

# Fixed affordances on the normalized 1920x1080 IWCS layout (proven live
# 2026-07-23). These are stable page furniture, not the drift-prone form fields:
#   _CLOSE_CUSTOMER — the ✕ at the top-right of a loaded-customer banner. Clicking
#     it closes the customer context and drops to a CLEAN, canonical Customer
#     search page (no result-banner shift) from details / balance-history /
#     profile / wallet. This is the reliable "return to default" reset.
#   _SEARCH_NAV — the persistent 'Search' item in the top menu bar (fallback when
#     no customer banner is present, e.g. a bare results page).
_CLOSE_CUSTOMER = (1894, 176)
_SEARCH_NAV = (50, 128)

# OCR-ONLY default: IWCS blocks server→client clipboard, so clipboard reads can't
# work here — OCR is the only viable reader (proven live 2026-07-23). See
# winin_clipboard_server_blocked.
_READ_BACKEND = os.environ.get("WININ_READ_BACKEND", "ocr").strip().lower()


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


def session_present(titles: list[str]) -> bool:
    """Is there an IWCS session on the display AT ALL?

    The distinction classify_screen cannot make. It returns None both for "the
    app is up but on a screen we do not recognise" and for "there is no app",
    and those need opposite responses: the first is a page-state problem the
    graph can navigate out of, the second is an outage nothing on this box can
    fix from inside a deposit.

    Reading them as the same thing is what burned four deposits at 22:36 on
    2026-07-28 — wfica had died at 22:28, the display was empty, and each
    deposit was recorded as 'customer not resolved'. A Citrix client mid-launch
    ('Citrix Workspace', 'Wfica_Splash') is NOT a session: the published app
    window is the only thing that proves one.
    """
    return "Integrated Wallet" in " || ".join(t for t in (titles or []) if t)


def live_session_ready(page: Any) -> tuple[bool, list[str]]:
    """(ready, titles) — the preflight a batch runner does ONCE before it starts
    consuming a queue against the display.

    Every way of having no session collapses to the same answer here, because
    they have the same consequence for a deposit: `page is None` (the display
    itself was unreachable, so XvfbPage refused to construct), a window list we
    cannot read, and a display with no IWCS window on it are all "do not attempt
    this queue". Kept in the package rather than in ops/ so it is testable
    without a display.
    """
    if page is None:
        return False, []
    try:
        titles = list(page.list_windows() or [])
    except Exception:                       # dead display reads as no session
        return False, []
    return session_present(titles), titles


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


# Confidence floor for the banner name read. Deliberately 0.0: measurement over 300
# replayed frames showed OCR confidence does not predict whether the name is right
# (88% correct below 0.60; 21% WRONG at 0.90+). Identity is decided by comparing the
# read to the expected name, not by how crisply it rendered. Override only with
# evidence — ops/frame_replay.py is how that evidence is produced.
_NAME_READ_MIN_CONF = float(os.environ.get("WININ_NAME_READ_MIN_CONF", "0.0"))


def name_matches(read_name: Optional[str], expected: Optional[str],
                 *, require_expectation: bool = True) -> bool:
    """Safety-gate name comparison — canonical tolerant matcher.

    Identity is phone-exact + single-match; the name is a SECONDARY check on the
    FIRST name, tolerant of accents, Spanish nicknames, IWCS display truncation
    and minor spelling variation (winin_worker.name_match, mirrored in the TS
    src/winin/name-match.ts). A genuinely different first name still refuses.

    - No expectation provided → **False on the money path**. See below.
    - Empty read → False.

    The auto-pass that was here
    ===========================
    This used to return True when no expectation was supplied, on the reasoning that
    identity is really established by the exact phone match. Measured 2026-07-27, that
    reasoning cost us: 106 of 968 `verify_match` executions ran with `expected_name`
    unset, and the gate passed every one of them without comparing anything. Among the
    581 that PASSED, 18 had a customer on screen whose name does not correspond to the
    deposit at all — `Angel Ortiz` for a deposit expecting `Enrique Vazquez`,
    `Kelvin Colon` for `Gustavo Herrera`. Identity accuracy was 96.9%, not the >99%
    this gate is supposed to guarantee.

    A gate that cannot compare must not report a pass. With no expectation there is
    nothing to verify, so it now fails closed and the deposit is held for a human.
    Callers that legitimately have no expected name (ledger scrapes, calibration) do
    not route through the money path and must pass ``require_expectation=False``
    explicitly, which makes the exemption visible at the call site instead of implicit
    in the comparator.
    """
    from winin_worker.name_match import identity_confirmed as _canonical

    if not _norm_name(expected):
        return not require_expectation
    if not _norm_name(read_name):
        return False
    # identity_confirmed = the tolerant first-name match AND no surname
    # contradiction. names_match alone consults only the FIRST name, which over
    # the 104-customer book let 134 wrong customers through (98.749% refused):
    # 'Anthony Rivera' passed for a deposit expecting 'Anthony Pagan', 'Bryan
    # Arce' for 'Brian Ortiz'. Reading the surname too takes it to 99.795% with
    # ZERO same-customer regressions. Strictly additive — surname_conflict is
    # conservative on every uncertainty (and skips itself entirely on a read that
    # looks OCR-clipped), so it can only ADD refusals, never create an approval.
    return _canonical(read_name, expected)


def _digits(phone: str) -> str:
    return "".join(ch for ch in (phone or "") if ch.isdigit())


# ─── Read boundary (rpa_clipboard in prod; injected reader in tests) ─────────



def row_value(toks: list, *words: str) -> Optional[str]:
    """Value from the OCR row anchored by ANY of `words`, or None.

    `toks` are dicts with 'text', 'x' and 'cy'. The anchor only chooses WHICH row
    to read; the value is still everything after that row's last colon. So
    accepting more than one word per label costs nothing and removes a single
    point of failure.

    It was a real one. Measured 2026-07-29 on the live frame for 9393089517: OCR
    rendered "Can log on: yes" as "'an log on: yes" -- the leading C lost to a
    stray quote -- so an equality match on "Can" found no anchor, the field came
    back None, and `can_log_on is None` is a hard refuse. A customer whose page
    plainly said yes was blocked by one dropped character. The same crop has been
    seen splitting "Account" into "Accou nt", which loses that field the same way.

    Fallback order: exact token, then the token minus its first character (the
    observed failure mode), then None -- still fail-closed, as before.

    Module-level and pure so the fallback is testable without a display, an OCR
    engine, or a stored frame.
    """
    cand = [w.lower() for w in words]

    def norm(t):
        return str(t["text"]).strip().lower().rstrip(":")

    anchors = [t for t in toks if norm(t) in cand]
    if not anchors:
        tails = [w[1:] for w in cand if len(w) > 3]
        anchors = [t for t in toks if tails and norm(t) in tails]
    if not anchors:
        return None   # label not read -> gate fail-closes
    a = anchors[0]
    row = sorted([t for t in toks if abs(t["cy"] - a["cy"]) <= 6], key=lambda t: t["x"])
    last_colon = -1
    for i, t in enumerate(row):
        if str(t["text"]).rstrip().endswith(":"):
            last_colon = i
    return " ".join(str(t["text"]) for t in row[last_colon + 1:]
                    if str(t["text"]).strip()).strip()


def _read_compliance_labeled(path: str) -> dict:
    """Read the 5 G-6 compliance-banner fields by LABEL ANCHOR — robust to the
    banner's horizontal drift between sessions.

    Fixed pixel regions proved fragile: the top-right customer banner right-aligns
    to the window edge, so its x-position shifts ~100px between logins (measured
    2026-07-22: values at x1447 one session, x1555 the next). A region calibrated
    on one session reads the LABEL tail ('count stat') on the next and fail-closes
    every OPEN account. Here we crop the whole banner column generously, upscale,
    OCR with word boxes, and read the value to the RIGHT of each label wherever it
    rendered. Validated across two live sessions AND a blocked account
    (suspension='Blocked fully' correctly surfaced). Blank cell -> "" (compliant);
    unread label -> None (gate fail-closes)."""
    import subprocess as _sp
    import tempfile as _tf

    CX, CY, CW, CH, S = 1285, 160, 460, 92, 5   # top-right banner column, normalized layout
    with _tf.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        crop = fh.name
    try:
        _sp.run(["convert", path, "-crop", f"{CW}x{CH}+{CX}+{CY}", "+repage",
                 "-colorspace", "Gray", "-resize", f"{S * 100}%", crop],
                capture_output=True, timeout=20)
        tsv = _sp.run(["tesseract", crop, "-", "--psm", "6", "tsv"],
                      capture_output=True, text=True, timeout=20).stdout
    except Exception as err:
        log.warning("search._read_compliance_labeled: OCR failed (%s)", err)
        return {k: None for k in
                ("account_status", "can_log_on", "excluded_areas", "suspension", "failed_clawbacks")}
    finally:
        try:
            os.unlink(crop)
        except OSError:
            pass

    toks = []
    for ln in tsv.splitlines()[1:]:
        f = ln.split("\t")
        if len(f) < 12 or not f[11].strip():
            continue
        try:
            l, t, w, h = int(f[6]), int(f[7]), int(f[8]), int(f[9])
        except ValueError:
            continue
        toks.append({"text": f[11], "x": CX + l / S, "cy": CY + (t + h / 2) / S})

    def _value(*words: str) -> Optional[str]:
        """Anchor the ROW on ANY of `words`, not on one exact token.

        The anchor only selects which row to read; the value is still everything
        after that row's last colon. So accepting more than one word per label
        costs nothing and removes a single point of failure.

        It was a real one. Measured 2026-07-29 on the live frame for 9393089517:
        OCR rendered "Can log on: yes" as "'an log on: yes" — the leading C lost
        to a stray quote — so an equality match on "Can" found no anchor, the
        field came back None, and `can_log_on is None` is a hard refuse. A
        customer whose page plainly said "yes" was blocked by one dropped
        character. The same crop has been seen splitting "Account" into
        "Accou nt", which loses that field the same way.

        Fallback order: exact token, then the token minus its first character
        (the observed failure), then None — still fail-closed, as before.
        """
        return row_value(toks, *words)

    # Two anchors per row wherever the row has two distinctive words. Checked for
    # collisions against every line this crop contains (Account status / Can log
    # on / Excluded areas / Suspension / Last login / Failed clawbacks): "status",
    # "areas" and "clawbacks" each appear once, and "log" does not match "login"
    # because tokens are compared whole.
    return {
        "account_status":   _value("Account", "status"),
        "can_log_on":       _value("Can", "log"),
        "excluded_areas":   _value("Excluded", "areas"),
        "suspension":       _value("Suspension"),
        "failed_clawbacks": _value("Failed", "clawbacks"),
    }


def _read_customer_ocr(state: SearchState) -> tuple[Optional[str], Optional[float], str]:
    """Read name + balance from the pixels, by measured region.

    Used because Citrix does not mirror the HDX clipboard onto the local X
    selection on this deployment, so `rpa_clipboard` returns nothing however
    correctly it selects (proven 2026-07-22). The regions are the SAME ones the
    clipboard backend drag-selects; only the read mechanism differs. Both values
    are confidence-gated and fail closed — this feeds the identity gate.
    """
    import tempfile

    from .field_locator import read_region_cropped
    from .ocr_read import parse_money

    coords = state.get("coords") or {}

    def rect(key):
        return coords.get(key) or _CALIBRATED_COORDS.get(key)

    name_rect = rect("customer_name_region")
    if not name_rect:
        return None, None, "customer_name_region not calibrated"

    page = state.get("page")
    shot = page.screenshot()
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        fh.write(shot)
        path = fh.name
    try:
        # crop+upscale read — validated on the normalized (census-matching)
        # layout; read_region_text's token approach misses the small header font.
        #
        # OCR CONFIDENCE IS NOT A CORRECTNESS SIGNAL HERE. Measured 2026-07-27 by
        # replaying the stored frames of 300 verify_match executions with the gate
        # off (ops/frame_replay.py):
        #
        #     conf < 0.60   22 of 25 reads were CORRECT   (88%)
        #     conf 0.6-0.8  24 of 24 correct
        #     conf >= 0.90  35 of 168 were WRONG          (21% — the WORST band)
        #
        # The default 0.60 gate was therefore discarding a majority-correct
        # population while waving through the band with the highest error rate. It
        # measures glyph crispness, not whether this is the right customer — a
        # cleanly-rendered name belonging to somebody else scores 0.95.
        #
        # So read it RAW and let identity be decided by the name comparison in
        # verify_match, which is the check that actually answers the question. The
        # confidence is still returned and logged so the calibration stays visible.
        name, nconf, nreason = read_region_cropped(
            tuple(name_rect), path, min_conf=_NAME_READ_MIN_CONF)
        state["name_read_conf"] = nconf
        balance = None
        bal_rect = rect("balance_region")
        if bal_rect:
            btxt, _bc, _br = read_region_cropped(tuple(bal_rect), path)
            if btxt:
                balance = parse_money(btxt)
        if not name:
            return None, balance, f"ocr name read failed: {nreason}"

        # Compliance banner fields — read by LABEL ANCHOR (drift-robust), not by
        # fixed regions (the banner x-position shifts ~100px between sessions).
        # Blank cell -> "" (no exclusion/suspension); unreadable -> None -> gate refuses.
        compliance = _read_compliance_labeled(path)
        state["compliance_fields"] = compliance

        log.info("search._read_customer_ocr: name=%r conf=%.2f balance=%r compliance=%r",
                 name, nconf, balance, compliance)
        return name, balance, ""
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def _read_customer(state: SearchState) -> tuple[Optional[str], Optional[float], str]:
    """Read the banner customer name (+ balance) deterministically. Returns
    (name, balance, reason). name/balance are None on a failed read; reason is ""
    on success. Honors WININ_READ_BACKEND: prod 'rpa_clipboard' fails closed (no
    pixel/vision read). A reader injected via state['reader'] (tests / opt-in) is
    used as-is."""
    reader = state.get("reader")
    if reader is None and _READ_BACKEND in ("ocr", "ocr_region"):
        return _read_customer_ocr(state)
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


def normalize_layout(state: SearchState) -> SearchState:
    """Enforce the census resolution BEFORE any coordinate is used.

    Every coordinate/region in iwcs-coords.json was measured on a maximized
    1920x1080 window with no Chrome banner. A live window at any other size
    reflows the page and every coordinate misses (proven 2026-07-22: a 931-wide
    window put the customer name where the region reader found nothing). This
    node makes the window match the census first, so the rest of the graph can
    trust the calibration. Idempotent; a test-injected page has no display so it
    is skipped."""
    if state.get("error"):
        return state
    if state.get("reader") is not None or state.get("locate_form_fn") is not None:
        return state  # unit test path — no real display to normalize
    try:
        from .normalize_window import normalize
        nr = normalize(os.environ.get("WININ_DISPLAY", ":99"))
        state["window_normalized"] = nr.ok
        if not nr.ok:
            # AN OUTAGE IS NOT A MIS-SIZED WINDOW, and this node sees both.
            #
            # normalize() returns ok=False for "window is 931x1053" (a real
            # layout problem the operator can act on) AND for "IWCS window not
            # found" (there is no session at all). This is the ENTRY node of the
            # search graph, two nodes upstream of assert_on_search_page, so
            # during an outage it fails first and the session-absence never
            # reaches the gate that knows how to name it. Measured 2026-07-28
            # over the day's process ledger, by DISTINCT FAILING RUN: 94 runs
            # died here with "IWCS window not found" against 27 that reached
            # assert_on_search_page — so 78% of outage-caused holds were
            # bypassing the classification entirely and still being written
            # against deposits as "CUSTOMER NOT RESOLVED".
            #
            # Same oracle as assert_on_search_page, deliberately: one definition
            # of "is there a session", asked wherever the answer changes what we
            # do. See session_present().
            # Only a POSITIVE read of the window list can justify calling this an
            # outage. If we could not ask (no page injected, display unreadable),
            # we do not know, and "I do not know" must fall through to the
            # existing refusal rather than invent a diagnosis.
            try:
                titles = _windows(state)
            except Exception:
                titles = None
            if titles is not None and not session_present(titles):
                state["session_unavailable"] = True
                state["error"] = (
                    "session: no IWCS window on the display (the Citrix session is gone) "
                    f"— refusing to read. normalize_layout said: {nr.reason}")
                log.error("search.normalize_layout: %s", state["error"])
                return state
            # FAIL CLOSED. The search result gates money (the deposit graph trusts
            # this identity read), so a mis-sized window that reflows the page must
            # refuse, not proceed — a 931-wide window put the customer name where
            # the region reader found nothing (2026-07-22).
            state["error"] = (
                f"search.normalize_layout: window not at census resolution "
                f"({nr.reason}) — refusing (coords/regions would miss)")
            log.error(state["error"])
        else:
            log.info("search.normalize_layout: window %dx%d, banner_dismissed=%s",
                     nr.width, nr.height, nr.banner_dismissed)
    except Exception as err:  # pragma: no cover
        # Could not even DETERMINE the resolution → the identity read is untrustworthy.
        state["window_normalized"] = False
        state["error"] = f"search.normalize_layout: resolution check failed ({err}) — refusing"
        log.error(state["error"])
    return state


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


# ── In-place IWCS re-auth (2026-08-06) ───────────────────────────────────────
# Rate limit for the TWO-STRIKE IWCS operator account. PROCESS-WIDE and
# time-based, because a pipeline run processes many deposits: a per-deposit
# attempt would spend both strikes inside a single 3-minute tick and lock the
# account for everyone. Generous by default — a logged-out console stays broken
# for at most one cooldown, and that is far cheaper than a lockout.
_RELOGIN_COOLDOWN_S = int(os.environ.get("WININ_RELOGIN_COOLDOWN_S", "600"))
_LAST_RELOGIN_AT = 0.0


def _relogin_allowed() -> bool:
    """True at most once per cooldown, process-wide. Records the attempt up-front
    so a crash mid-login cannot let the next caller straight through."""
    global _LAST_RELOGIN_AT
    import time as _t
    now = _t.monotonic()
    if now - _LAST_RELOGIN_AT < _RELOGIN_COOLDOWN_S:
        return False
    _LAST_RELOGIN_AT = now
    return True


def _relogin_in_place() -> bool:
    """Drive access_subgraph's login nodes against the LIVE display.

    Never touches wfica or StoreFront — see http_server.iwcs_relogin for why
    rebuilding is the wrong remedy for a logged-out app. Returns True if a login
    was submitted without error. Any failure returns False and is logged; the
    caller then fails closed exactly as it did before this existed."""
    try:
        from .access_subgraph import (build_subprocess_ops, locate_fields,
                                      iwcs_login, verify_logged_in)
        user = os.environ.get("WININ_IWCS_USERNAME") or os.environ.get("IWCS_USERNAME") or ""
        pw = os.environ.get("WININ_IWCS_PASSWORD") or os.environ.get("IWCS_PASSWORD") or ""
        if not user or not pw:
            log.warning("search: no IWCS credentials in env — cannot re-auth")
            return False
        root = str(pathlib.Path(__file__).resolve().parent.parent.parent)
        ops = build_subprocess_ops(
            root, display=os.environ.get("WININ_DISPLAY", ":99"),
            vpn_conf=os.environ.get("WININ_VPN_CONF", "/etc/winin-worker/vpn.conf"),
            storefront_ip=os.environ.get("WININ_STOREFRONT_IP", "10.101.116.41"),
            work_dir="/var/lib/winin-worker/ica")
        st = {"ops": ops, "iwcs_username": user, "iwcs_password": pw,
              "work_dir": "/var/lib/winin-worker/ica",
              "tunnel_up": True, "preflight_ok": True}
        for node in (locate_fields, iwcs_login, verify_logged_in):
            st = node(st) or st
        if st.get("error"):
            log.warning("search: in-place re-auth failed: %s", st["error"])
            return False
        log.warning("search: in-place re-auth OK (submitted=%s already=%s)",
                    bool(st.get("login_submitted")),
                    bool(st.get("already_authenticated")))
        return True
    except Exception as err:
        log.warning("search: in-place re-auth raised (%s)", err)
        return False


def assert_on_search_page(state: SearchState) -> SearchState:
    """Precondition: we must be on the Customer search page (access_subgraph
    lands here post-login). Fail closed otherwise — we do NOT guess-navigate
    from an arbitrary page (the Search-nav dropdown behaviour is unverified;
    batch re-entry navigation is a documented follow-up)."""
    if state.get("error"):
        return state
    titles = _windows(state)
    screen = classify_screen(titles)
    log.info("search.assert_on_search_page: visible screen=%r (gate requires 'search')", screen)

    # NO SESSION is not a page state. Say so, and stop — clicking at fixed
    # coordinates on an empty display navigates nothing and the caller must be
    # able to tell an outage from a customer that does not exist.
    if not session_present(titles):
        state["session_unavailable"] = True
        state["error"] = (
            "session: no IWCS window on the display (the Citrix session is gone) "
            f"— refusing to read. Windows seen: {titles or '[]'}"
        )
        log.error("search.assert_on_search_page: %s", state["error"])
        return state

    if screen != "search":
        # Self-navigate back to a CLEAN Customer search page, then re-check. This
        # makes the graph re-entrant for the cron/on-login sync and for BATCH runs
        # (a prior verify leaves the session on the customer's details / balance-
        # history page — screen 'details' or an unrecognized page). Proven live
        # 2026-07-23: the ✕ on the loaded-customer banner reliably closes the
        # customer and drops to a canonical search page from Balance history /
        # details; the persistent 'Search' top-nav is the fallback when there is
        # no customer banner to close. Try the ✕ first (it also clears the loaded-
        # customer context and guarantees the unshifted form), then the top-nav.
        page = state.get("page")
        if page is not None and not (state.get("reader") or state.get("locate_form_fn")):
            # THE LABELLED ROUTE FIRST. page_state.ensure_page navigates by an
            # OCR'd affordance ("Back to search page", atlas (272,269)) and then
            # VERIFIES it landed — the one thing the blind coordinate clicks
            # below cannot do.
            #
            # They do not merely fail to verify, they navigate nothing: the
            # capture from run-beb85c9626b6 (2026-07-28 23:06) shows _SEARCH_NAV
            # landing on the 'Search' menu and OPENING ITS DROPDOWN — 'Customer
            # search' and 'New customer' rendered and untouched, because a menu
            # is two clicks and this is one. The page therefore never moves, the
            # gate refuses, and the deposit is held for a reason that is about
            # the console rather than the money. 144 of those in the four hours
            # to 23:00, twice as many as the session outage they were mixed in
            # with.
            try:
                from .page_state import ensure_page
                ensure_page(page, "search")
                screen = classify_screen(_windows(state))
                log.info("search.assert_on_search_page: after ensure_page, screen=%r", screen)
            except Exception as err:
                log.warning("search.assert_on_search_page: ensure_page(search) could not "
                            "land it (%s) — falling back to the click route", err)
        if screen != "search" and page is not None and not (
                state.get("reader") or state.get("locate_form_fn")):
            for label, (cx, cy) in (("close-customer", _CLOSE_CUSTOMER),
                                    ("Search-nav", _SEARCH_NAV)):
                try:
                    page.mouse.click(cx, cy)
                    page.wait_for_timeout(_SETTLE_MS)
                    screen = classify_screen(_windows(state))
                    log.info("search.assert_on_search_page: after %s click, screen=%r",
                             label, screen)
                except Exception as err:
                    log.warning("search.assert_on_search_page: %s click failed (%s)",
                                label, err)
                if screen == "search":
                    break
    # ── IWCS logged itself out: re-authenticate IN PLACE, once ────────────────
    #
    # 'login' is not "the console is somewhere else" — it is IWCS having idled
    # out. Clicking nav can never fix it, so every retry above is wasted and the
    # deposit is held for a reason that is about the console, not the money.
    #
    # Observed 2026-08-05 and again 2026-08-06: overnight traffic keeps the
    # session alive, morning traffic drops, IWCS logs out, and every deposit
    # after that is held with "visible screen is 'login'" until a human notices.
    # 08-06 lost the 07:10 ($21.67) and 07:45 ($22.84) deposits that way.
    #
    # /iwcs-relogin was built for exactly this and NOTHING CALLED IT — the same
    # reader-with-no-writer shape as the operator override. This is the writer.
    #
    # ⚠️ THE IWCS OPERATOR ACCOUNT IS TWO-STRIKE. A pipeline run processes many
    # deposits, so a per-deposit attempt would lock the account within one tick.
    # The cooldown below is PROCESS-WIDE and time-based, so at most one
    # submission can occur per interval no matter how many deposits are in
    # flight. iwcs_login itself submits once and fails closed rather than spend
    # an attempt it cannot verify; this adds the rate limit around it.
    if screen == "login" and page is not None and not (
            state.get("reader") or state.get("locate_form_fn")):
        if _relogin_allowed():
            log.warning("search: IWCS is LOGGED OUT — attempting ONE in-place "
                        "re-authentication (no StoreFront, no session teardown)")
            if _relogin_in_place():
                screen = classify_screen(_windows(state))
                log.warning("search: after in-place re-auth, screen=%r", screen)
        else:
            log.warning("search: IWCS logged out but a re-auth was attempted "
                        "within the last %ds — NOT submitting again (the operator "
                        "account is two-strike)", _RELOGIN_COOLDOWN_S)

    if screen != "search":
        state["error"] = (
            f"search: could not reach the Customer search page (visible screen "
            f"is {screen!r}) even after clicking the Search nav."
            + (" IWCS is logged out; an in-place re-auth was attempted or is in "
               "cooldown — see the warnings above." if screen == "login" else "")
        )
    return state


def _locate_form_now(state: SearchState) -> Optional[dict]:
    """Screenshot the live console and locate the form by label.

    Absolute coords are NOT used: the form shifts ~87px vertically when a result
    banner is present, which silently redirects a click meant for 'Mobile phone'
    into 'Last name'. Tests inject `locate_form_fn` and never touch OCR.
    """
    fn = state.get("locate_form_fn")
    if fn is not None:
        return fn(state)

    import tempfile

    from .field_locator import locate_form

    page = state["page"]
    shot = page.screenshot()
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        fh.write(shot)
        path = fh.name
    try:
        return locate_form(path)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def _locate_form_resilient(state: SearchState) -> Optional[dict]:
    """_locate_form_now plus the one recovery that is known to work on it.

    A stuck Chrome JS alert() ("Please specify at least one search criteria")
    dims the console and hides the form anchor, so the locate returns None even
    though the form is right there. Dismissing it and re-locating recovers in-run
    instead of freezing the queue (proven 2026-07-22).

    BOTH callers need this. enter_phone had it inline and retry_on_home_phone did
    not, which is exactly backwards: the Home-phone retry runs straight after a
    Mobile search that found nothing, so it meets the dimmed-console state MORE
    often, not less. Measured 2026-07-28 — a $40 deposit held on "form not
    locatable for the Home-phone retry" while the identical condition self-healed
    on the mobile leg of the same graph.
    """
    form = _locate_form_now(state)
    if form is not None:
        return form
    # Tests inject a reader/locator and must never touch the live display.
    if state.get("reader") or state.get("locate_form_fn"):
        return None
    try:
        from .normalize_window import dismiss_blocking_alerts
        if dismiss_blocking_alerts(os.environ.get("WININ_DISPLAY", ":99")):
            return _locate_form_now(state)
    except Exception as err:
        log.warning("search: alert-dismiss retry failed (%s)", err)
    return None


def enter_phone(state: SearchState) -> SearchState:
    """Type the phone into the form's 'Mobile phone:' field and click Search.

    NOT the quick 'Account number or username' box. That box matches only on
    account number or username, so a phone number typed there returns "No
    records found" for customers who plainly exist — verified live 2026-07-21
    against Test Customer (5555550100): the quick box found nothing, the Mobile
    phone field landed straight on his Customer details page. Combined with
    computeMatch reading a fail-closed lookup as "not enrolled", that wrong
    field auto-REJECTED 19 real deposits.

    Deterministic — effects go through the injected page so this tests offline.
    """
    if state.get("error"):
        return state
    page = state["page"]

    form = _locate_form_resilient(state)
    if form is None:
        state["error"] = (
            "search: could not locate the search form on screen (OCR anchor "
            "'Mobile phone' not found) — refusing to click a guessed target"
        )
        return state

    fx, fy = form["Mobile phone"]
    bx, by = form["Search"]
    # Clear the whole form first. IWCS ANDs all populated criteria, so a stale
    # value in ANY field (e.g. a Home phone left from a prior lookup) silently
    # returns "No records found" for a customer who exists. Clicking Clear
    # resets every field to empty before we set only our criteria.
    clear = form.get("Clear")
    if clear:
        page.mouse.click(clear[0], clear[1])
        page.wait_for_timeout(_TYPE_SETTLE_MS)

    # SEARCH BY PHONE ONLY. The email's first name is NEVER a search criterion.
    #
    # 1c3563a put it in the query ("phone AND first name ANDs to a UNIQUE
    # customer") to stop the lookup landing on the wrong person. That narrowing
    # is now both redundant and harmful:
    #
    #   redundant — identity is established by phone-exact + SINGLE result
    #     (verify_result_set fails closed on >1) and then PROVEN by comparing the
    #     name IWCS renders against the expectation (verify_match). Since 64d448e
    #     that comparison fails closed with nothing to compare, so the guard no
    #     longer leans on the query being narrow.
    #
    #   harmful — IWCS ANDs every populated criterion, so the query only matches
    #     when the ATH-Móvil sender name equals the REGISTERED name. Measured live
    #     2026-07-27, both stuck deposits were customers who plainly exist:
    #       email 'Roberto García' → registered robert1422 'Robert Garcia'
    #       email 'Omar Landor'    → registered yadiel#12  'Yadiel Landor Torres'
    #     Each returned "No records found" and was held as CUSTOMER NOT RESOLVED.
    #     Both resolve immediately on the phone alone.
    #
    # The two questions the name was being asked to answer are different:
    #   "did the RPA land on the right screen?"  → phone-exact + single result
    #   "is the sender the account holder?"      → verify_match, downstream
    # Only the first one is the search's job. Conflating them let the second
    # question's answer block the first one's work.
    first_name = ""

    def _fill(cx: int, cy: int, value: str) -> None:
        # Robust field entry against the Citrix/Chrome layer: click, dismiss any
        # Chrome AUTOFILL dropdown (it pops over the field and swallows the click/
        # keys — the 2026-07-23 stale-value bug where the form kept a prior
        # customer's name+number), select-all + Delete to guarantee an empty
        # field (the Clear button can miss), type, then Escape again to clear the
        # autofill that reappears while typing.
        page.mouse.click(cx, cy)
        page.keyboard.press("Escape")
        page.keyboard.press("ctrl+a")
        page.keyboard.press("Delete")
        page.keyboard.type(value, delay=30)
        page.keyboard.press("Escape")
        page.wait_for_timeout(_TYPE_SETTLE_MS)

    # ALWAYS blank the First-name field. Two reasons, both still load-bearing now
    # that we never search by name:
    #   (a) our own expectation must not narrow the query (see above);
    #   (b) a STALE value must not narrow it either — 'Antonio' left by a prior
    #       lookup, or a Chrome autofill that re-populated the field after Clear,
    #       ANDs in exactly the same way. That was the 2026-07-23 intermittent
    #       'landed on search' miss under batch runs.
    # _fill select-all+Deletes before typing, so writing "" genuinely empties it.
    if form.get("First name"):
        _fill(form["First name"][0], form["First name"][1], first_name)
    _fill(fx, fy, state["digits"])

    # Readback: OCR the form and confirm the Mobile-phone field actually holds
    # our digits BEFORE submitting — catches the Citrix input-loss that lands us
    # on the wrong customer. If the readback disagrees, fail closed (never search
    # a mangled value that could resolve to someone else).
    try:
        from .field_locator import _tokens_from_screenshot
        import tempfile as _tf, subprocess as _sp
        with _tf.NamedTemporaryFile(suffix=".png", delete=False) as _fh:
            _rbp = _fh.name
        _sp.run(["import", "-window", "root", _rbp], capture_output=True,
                env={**os.environ, "DISPLAY": os.environ.get("WININ_DISPLAY", ":99")}, timeout=20)
        _toks = _tokens_from_screenshot(_rbp)
        os.unlink(_rbp)
        _near = [t.text.strip() for t in _toks
                 if abs(t.cy - fy) <= 12 and t.cx >= fx - 10 and t.text.strip()]
        _typed = "".join(ch for ch in " ".join(_near) if ch.isdigit())

        # ASSERT the OTHER criteria are empty — do not merely trust that Clear
        # worked. IWCS ANDs every populated field, so a survivor does not corrupt
        # the result, it silently EMPTIES it: "No records found" then looks
        # identical to "customer not enrolled". That is exactly how a real,
        # resolvable customer gets recorded as CUSTOMER NOT RESOLVED.
        #
        # Observed live 2026-08-04: the search page held `Home phone: 7876886948`
        # (the PREVIOUS customer) while Mobile was empty, and deposit 7874503261
        # was held as "did not resolve to a customer (landed on 'search')" for a
        # customer who resolves fine on the phone alone. retry_on_home_phone is
        # what leaves it dirty — on a Mobile miss it types the number into Home
        # phone, and that value survives into the NEXT customer's lookup. Note
        # that leg already blanks Mobile for this exact reason ("or the two
        # criteria AND together to nothing"); the hardening was simply never
        # applied in the other direction.
        #
        # Detect-and-REPAIR rather than always blanking: the happy path stays a
        # single click sequence, and a dirty field is recovered instead of
        # refused. Only an UNREPAIRABLE form fails closed.
        def _stale() -> list:
            out = []
            for _label in ("Home phone", "First name"):
                _pt = form.get(_label)
                if not _pt:
                    continue
                _vals = [t.text.strip() for t in _toks
                         if abs(t.cy - _pt[1]) <= 12 and t.cx >= _pt[0] - 10
                         and t.text.strip()]
                _left = "".join(ch for ch in " ".join(_vals) if ch.isalnum())
                if _left:
                    out.append((_label, _pt, _left))
            return out

        # Only trust the REST of this screenshot once it has proven it shows the
        # form we just typed into — i.e. our own digits read back from the Mobile
        # field. Without that anchor the frame may be a stale/unrelated screen
        # (or, under test, whatever the shared :99 display happens to show), and
        # "stale criteria" read off it would be fiction. Cheap, and it keeps this
        # check from ever inventing work.
        _frame_trusted = bool(_typed) and state["digits"] in _typed
        _dirty = _stale() if _frame_trusted else []
        log.info("search.enter_phone: first_name=%r digits=%s readback_near_field=%r "
                 "frame_trusted=%s stale_criteria=%s",
                 first_name, state["digits"], _typed or "(none)", _frame_trusted,
                 [f"{l}={v!r}" for l, _p, v in _dirty] or "none")

        if _typed and state["digits"] not in _typed:
            state["error"] = (
                f"search: Mobile-phone readback {_typed!r} != typed {state['digits']!r} "
                f"(Citrix input lost) — refusing to search a mangled value")
            return state

        if _dirty:
            log.warning("search.enter_phone: stale criteria survived the form reset "
                        "(%s) — blanking and re-checking",
                        ", ".join(f"{l}={v!r}" for l, _p, v in _dirty))
            for _label, _pt, _ in _dirty:
                _fill(_pt[0], _pt[1], "")
            _fill(fx, fy, state["digits"])        # re-assert our own criterion
            state["stale_criteria_repaired"] = [l for l, _p, _v in _dirty]
    except Exception as _e:
        log.warning("search.enter_phone: readback skipped (%s)", _e)

    page.mouse.click(bx, by)
    page.wait_for_timeout(_SETTLE_MS)
    state["searched_field"] = "mobile"
    return state


def retry_on_home_phone(state: SearchState) -> SearchState:
    """A number absent from 'Mobile phone' may still be filed under 'Home phone'.

    IWCS stores the two separately and matches only the field you search, so a
    Mobile-phone miss is NOT proof the customer is absent — verified live on
    2026-07-21: Test Customer resolves on Mobile phone and returns "No records
    found" on Home phone. Concluding "not enrolled" after searching one field
    would repeat the mistake that rejected 19 real deposits, just more subtly.

    Runs only when the mobile search landed nowhere; re-locates the form because
    the result banner shifts it.
    """
    if state.get("error") or state.get("landing") != "search":
        return state
    if state.get("searched_field") == "home":
        return state

    page = state["page"]
    form = _locate_form_resilient(state)
    if form is None:
        state["error"] = "search: form not locatable for the Home-phone retry"
        return state

    hx, hy = form["Home phone"]
    mx, my = form["Mobile phone"]
    bx, by = form["Search"]
    log.info("search.retry_on_home_phone: mobile found nothing; retrying "
             "Home phone=(%d,%d)", hx, hy)
    # Clear the mobile field first, or the two criteria AND together to nothing.
    page.mouse.click(mx, my)
    page.keyboard.press("ctrl+a")
    page.keyboard.press("Delete")
    page.mouse.click(hx, hy)
    page.keyboard.press("ctrl+a")
    page.keyboard.type(state["digits"], delay=30)
    page.wait_for_timeout(_TYPE_SETTLE_MS)
    page.mouse.click(bx, by)
    page.wait_for_timeout(_SETTLE_MS)
    state["searched_field"] = "home"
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
    if reader is None and _READ_BACKEND in ("ocr", "ocr_region"):
        # OCR-only: the OCR reader now has read_result_count (OCR-17). IWCS blocks
        # clipboard reads, so OCR is the only viable backend here.
        from .ocr_read import get_reader as _ocr_get_reader
        reader = _ocr_get_reader()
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
    # require_expectation=False lets a READ-ONLY caller (the ledger-scrape sync)
    # proceed when the deposit email carried NO customer name at all: there identity
    # is phone-exact + single-result, and refusing to READ a ledger buys nothing
    # while permanently starving the mirror the reconciler matches against.
    #
    # It deliberately does NOT relax a name that is present and DIFFERENT, in either
    # mode. A positive mismatch is currently indistinguishable from having landed on
    # someone else's screen — which really happens: the agents container drives this
    # same single Citrix display outside the cron lock, and on 2026-07-27 a scrape
    # for one phone read a third customer's details page mid-run. Refusing on
    # mismatch is what caught it. Relaxing it would let another driver's screen be
    # mirrored under OUR phone key and corrupt the ledger the reconciler trusts.
    # To make mismatches safe to proceed on, prove the screen independently first:
    # read 'Mobile phone' off the details page and compare it to state['digits'].
    require_expectation = bool(state.get("require_expectation", True))
    if not name_matches(name, expected, require_expectation=require_expectation):
        # LAST CHANCE: an operator may have confirmed, for THIS ACCOUNT ONLY,
        # that the name IWCS renders belongs to the same person. Both systems can
        # be right and still disagree — 7876886948 holds `Jose Yandel` in IWCS
        # while ATH sends `yan torres`, because ATH uses his middle name and IWCS
        # his first. That is not a nickname (same name, short form); it is two
        # different given names of one person, which no first-name comparison can
        # bridge. See customer_alias_store for why the nickname table is the wrong
        # container and what widening the matcher instead cost when measured.
        #
        # Scoped by PHONE, so it cannot relax identity for any other customer.
        # Written only by an operator, with attribution and a reason — nothing in
        # the automated path may add one, or the gate would approve its own
        # mismatch on the next attempt. Fails CLOSED: an unreadable store yields
        # no aliases and we refuse exactly as before.
        hit = None
        try:
            from .customer_alias_store import alias_matches
            hit = alias_matches(state.get("digits") or "", name,
                                store=state.get("alias_store"))
        except Exception as err:            # never let a lookup break the gate
            log.warning("verify_match: alias lookup failed (%s) — refusing", err)
        if hit is not None:
            log.warning(
                "verify_match: IDENTITY ACCEPTED ON OPERATOR ALIAS — screen=%r "
                "expected=%r matched alias=%r for phone=%s, approved_by=%r on %s "
                "(reason: %s)",
                name, expected, hit.get("alias"), state.get("digits"),
                hit.get("approved_by"), hit.get("at"), hit.get("reason"))
            state["identity_via_alias"] = {
                "alias": hit.get("alias"), "approved_by": hit.get("approved_by"),
                "at": hit.get("at"), "reason": hit.get("reason"),
            }
            state["customer"] = name
            state["found"] = True
            return state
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
    from .process_ledger import instrument_builder
    instrument_builder(b, "search_subgraph")   # per-node process ledger (WININ_PROCESS_LEDGER)
    order = [
        ("normalize_layout",     normalize_layout),
        ("init_search",          init_search),
        ("assert_on_search_page", assert_on_search_page),
        ("enter_phone",          enter_phone),
        ("classify_landing",     classify_landing),
        # A Mobile-phone miss is not proof of absence — the number may be filed
        # under Home phone. Retry, then re-classify, before anyone concludes
        # "not enrolled".
        ("retry_on_home_phone",  retry_on_home_phone),
        ("classify_after_retry", classify_landing),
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
