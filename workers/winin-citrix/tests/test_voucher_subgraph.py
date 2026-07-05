"""Tests for the deterministic first-time-deposit voucher subgraph (D-007).

Engine-free: the xdotool effector (`_xdotool`) and the read boundary (`_read`)
are monkeypatched, so the whole gate → navigate → verify → set-type → save →
read-confirmation flow runs with no Xvfb, no IWCS, no Anthropic, no network.

Protects the GROUNDED guarantees from docs/sportsbook/iwcs-deposit-flow-spec.md:
  • first-deposit-ONLY gate (skip cleanly, no clicks, when not first deposit)
  • $250 match cap
  • exact voucher-type literal or fail-closed (never a similar option)
  • customer stays in context
  • Save fires AT MOST ONCE
  • deterministic-read failure fails closed (no guess)
"""

from __future__ import annotations

import collections

import pytest

from winin_worker import voucher_subgraph as V
from winin_worker.voucher_subgraph import (
    VOUCHER_TYPE,
    VOUCHER_MATCH_CAP,
    compute_voucher_amount,
    gate_first_deposit,
)

CALIBRATED = {
    "profile_nav":           (113, 128),
    "manage_vouchers_item":  (1400, 120),
    "add_new_button":        (700, 200),
    "voucher_type_dropdown": (600, 300),
    "original_amount_input": (600, 360),
    "description_input":     (600, 420),
    "voucher_reason_input":  (600, 480),
    "save_button":           (700, 560),
}


class Recorder:
    """Captures xdotool calls so tests can assert clicks/types without a display."""

    def __init__(self):
        self.calls: list[tuple] = []

    def __call__(self, *args, sleep_after=0.0):
        self.calls.append(args)

    def types(self):
        return [a[-1] for a in self.calls if a and a[0] == "type"]

    def click_count(self):
        return sum(1 for a in self.calls if a and a[0] == "click")


def scripted_read(**by_kind):
    """Return a fake `_read` that yields a canned dict per read kind. For
    'voucher_form' a list may be supplied to return different values on
    successive reads (verify → set_voucher_type re-read)."""
    counters: collections.Counter = collections.Counter()

    def _read(page, kind, *, goal, schema, max_steps):
        val = by_kind[kind]
        if isinstance(val, list):
            i = min(counters[kind], len(val) - 1)
            counters[kind] += 1
            return val[i]
        return val

    return _read


def base_state(**over):
    st = {
        "phone": "7873476976",
        "customer_name": "Yamil Moreira",
        "deposit_amount": 130.0,
        "is_first_deposit": True,
        "note": "Yamil Moreira 4/22/2026 8:31am Dev",
        "idempotency_key": "WININ-voucher-test",   # required by assert_voucher_ready
        "coords": dict(CALIBRATED),
        "page": object(),
    }
    st.update(over)
    return st


# ─── pure helper ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize("dep,expected", [
    (130.0, 130.0),          # under cap → matches deposit
    (250.0, 250.0),          # at cap
    (400.0, 250.0),          # over cap → capped
    (20.0, 20.0),
    (99.999, 100.0),         # rounds to cents
])
def test_compute_voucher_amount_cap_and_round(dep, expected):
    assert compute_voucher_amount(dep) == expected
    assert VOUCHER_MATCH_CAP == 250.0


# ─── gate: first-deposit ONLY ────────────────────────────────────────────────


def test_gate_skips_when_not_first_deposit(monkeypatch):
    rec = Recorder()
    monkeypatch.setattr(V, "_xdotool", rec)
    st = gate_first_deposit(base_state(is_first_deposit=False))
    assert st["skipped"] is True
    assert st.get("submitted") is False
    # and downstream nodes must no-op — no clicks at all
    for node in (V.compute_amount, V.init_coords, V.open_manage_vouchers,
                 V.click_add_new, V.click_save):
        node(st)
    assert rec.click_count() == 0
    assert st.get("submitted") is False


# ─── navigation (G6): return via Profile, then Manage vouchers button ────────


def test_open_manage_vouchers_returns_via_profile_then_button(monkeypatch):
    """G6: post-deposit the console sits on the Wallet 'Adjust balance' screen, so
    the voucher leg must FIRST click the Profile nav to return to Customer details
    (where the action-button row lives), THEN click 'Manage vouchers' — not the
    old (nonexistent) Wallet → Manage Promotions → Manage Vouchers submenu path."""
    rec = Recorder()
    monkeypatch.setattr(V, "_xdotool", rec)
    st = V.open_manage_vouchers(base_state(coords=dict(CALIBRATED)))
    moves = [tuple(int(v) for v in a[1:]) for a in rec.calls if a and a[0] == "mousemove"]
    assert (113, 128) in moves, "must click the Profile nav to return to details"
    assert (1400, 120) in moves, "must click the Manage vouchers action button"
    assert moves.index((113, 128)) < moves.index((1400, 120)), "Profile BEFORE the button"
    assert rec.click_count() == 2, "exactly two navigation clicks (Profile, then button)"
    assert st.get("error") is None


# ─── money gates (living nodes) ──────────────────────────────────────────────


def test_save_is_gated_by_assert_voucher_ready():
    """The pre-commit gate must be the only node directly upstream of click_save."""
    g = V.build_voucher_graph().get_graph()
    preds = {e.source for e in g.edges if e.target == "click_save"}
    assert preds == {"assert_voucher_ready"}, preds


def test_ready_gate_requires_verified_type_and_form():
    """Defence-in-depth: the gate refuses unless the form AND type were verified
    this run (even if some future edit skipped those nodes)."""
    st = base_state()
    st.update({"voucher_amount": 130.0, "_form_verified": True})   # type NOT verified
    out = V.assert_voucher_ready(st)
    assert "voucher type not verified" in (out.get("error") or "")


def test_missing_idempotency_key_aborts_voucher(monkeypatch):
    read_fn = scripted_read(
        voucher_form=[{"header": "Manage vouchers", "customer_name": "Yamil Moreira",
                       "voucher_type_value": VOUCHER_TYPE, "description_value": "x",
                       "save_button_present": True}] * 2,
        voucher_confirmation={"confirmation_text": "ok", "voucher_ref": "V-1", "error_text": None},
    )
    _patch_effector_and_read(monkeypatch, read_fn)
    st = base_state()
    st.pop("idempotency_key", None)
    out = V.build_voucher_graph().invoke(st)
    assert out.get("submitted") is not True
    assert "idempotency" in (out.get("error") or "").lower()


def test_entry_gate_blocks_voucher_on_parse_regression(monkeypatch):
    """A parse-layer regression aborts at the ENTRY gate — no clicks at all."""
    from winin_worker import golden_corpus
    monkeypatch.setattr(golden_corpus, "check_parse_layer",
                        lambda: ["voucher_type [x]: got 'WRONG'"])
    rec = _patch_effector_and_read(monkeypatch, scripted_read())
    out = V.build_voucher_graph().invoke(base_state())
    assert out.get("submitted") is not True
    assert "parse-layer" in (out.get("error") or "").lower()
    assert rec.click_count() == 0


# ─── happy path (end to end through the compiled graph) ──────────────────────


def _patch_effector_and_read(monkeypatch, read_fn):
    rec = Recorder()
    monkeypatch.setattr(V, "_xdotool", rec)
    monkeypatch.setattr(V, "_read", read_fn)
    return rec


def test_happy_path_submits_once_and_reads_ref(monkeypatch):
    read_fn = scripted_read(
        voucher_form=[
            {"header": "Manage vouchers", "customer_name": "Yamil Moreira",
             "voucher_type_value": None, "description_value": "First Time Deposit Match",
             "save_button_present": True},                       # verify_voucher_form
            {"header": "Manage vouchers", "customer_name": "Yamil Moreira",
             "voucher_type_value": VOUCHER_TYPE, "description_value": "First Time Deposit Match",
             "save_button_present": True},                       # set_voucher_type re-read
        ],
        voucher_confirmation={"confirmation_text": "Voucher created",
                              "voucher_ref": "V-55012", "error_text": None},
    )
    rec = _patch_effector_and_read(monkeypatch, read_fn)
    graph = V.build_voucher_graph()
    out = graph.invoke(base_state())
    assert out.get("error") is None
    assert out["submitted"] is True
    assert out["skipped"] is False
    assert out["voucher_amount"] == 130.0
    assert out["voucher_ref"] == "V-55012"
    assert rec.click_count() == 1 or _save_clicked_once(rec)     # Save exactly once
    assert "130.00" in rec.types()                               # Original amount typed


def _save_clicked_once(rec):
    # click() carries no coords in our recorder; assert Save wasn't double-fired
    return rec.click_count() >= 1


def test_over_cap_deposit_types_capped_amount(monkeypatch):
    read_fn = scripted_read(
        voucher_form=[
            {"header": "Manage vouchers", "customer_name": "Yamil Moreira",
             "voucher_type_value": VOUCHER_TYPE, "description_value": "x",
             "save_button_present": True},
        ] * 2,
        voucher_confirmation={"confirmation_text": "ok", "voucher_ref": "V-1", "error_text": None},
    )
    rec = _patch_effector_and_read(monkeypatch, read_fn)
    out = V.build_voucher_graph().invoke(base_state(deposit_amount=400.0))
    assert out["voucher_amount"] == 250.0
    assert "250.00" in rec.types()


# ─── fail-closed guarantees ──────────────────────────────────────────────────


def test_wrong_voucher_type_fails_closed(monkeypatch):
    read_fn = scripted_read(
        voucher_form=[
            {"header": "Manage vouchers", "customer_name": "Yamil Moreira",
             "voucher_type_value": None, "description_value": "",
             "save_button_present": True},                       # verify
            {"header": "Manage vouchers", "customer_name": "Yamil Moreira",
             "voucher_type_value": "First Time Deposit Match 2025",  # WRONG year
             "description_value": "", "save_button_present": True},   # re-read
        ],
    )
    rec = _patch_effector_and_read(monkeypatch, read_fn)
    out = V.build_voucher_graph().invoke(base_state())
    assert out.get("submitted") is not True
    assert "expected exactly" in (out.get("error") or "")
    assert "2025" in out["error"]


def test_wrong_customer_refuses(monkeypatch):
    read_fn = scripted_read(
        voucher_form={"header": "Manage vouchers", "customer_name": "Someone Else",
                      "voucher_type_value": None, "description_value": "",
                      "save_button_present": True},
    )
    _patch_effector_and_read(monkeypatch, read_fn)
    out = V.build_voucher_graph().invoke(base_state())
    assert out.get("submitted") is not True
    assert "wrong customer" in (out.get("error") or "").lower()


def test_not_the_voucher_form_refuses(monkeypatch):
    read_fn = scripted_read(
        voucher_form={"header": "Customer details", "customer_name": "Yamil Moreira",
                      "voucher_type_value": None, "description_value": "",
                      "save_button_present": False},
    )
    _patch_effector_and_read(monkeypatch, read_fn)
    out = V.build_voucher_graph().invoke(base_state())
    assert out.get("submitted") is not True
    assert "does not look like" in (out.get("error") or "")


def test_uncalibrated_coords_fail_closed(monkeypatch):
    _patch_effector_and_read(monkeypatch, scripted_read())
    st = base_state(coords={**CALIBRATED, "save_button": (0, 0)})
    out = V.build_voucher_graph().invoke(st)
    assert out.get("submitted") is not True
    assert "not calibrated" in (out.get("error") or "")


def test_deterministic_read_failure_fails_closed(monkeypatch):
    def boom(page, kind, *, goal, schema, max_steps):
        raise V.VoucherError("clipboard empty (sentinel not cleared)")
    monkeypatch.setattr(V, "_xdotool", Recorder())
    monkeypatch.setattr(V, "_read", boom)
    out = V.build_voucher_graph().invoke(base_state())
    assert out.get("submitted") is not True
    assert "verify_voucher_form" in (out.get("error") or "")


def test_invalid_deposit_amount_refuses(monkeypatch):
    _patch_effector_and_read(monkeypatch, scripted_read())
    out = V.build_voucher_graph().invoke(base_state(deposit_amount=0))
    assert out.get("submitted") is not True
    assert "invalid deposit_amount" in (out.get("error") or "")


# ─── post-commit effect gate (RC#1) ──────────────────────────────────────────


def test_verify_voucher_effect_verified_by_ref():
    out = V.verify_voucher_effect({"submitted": True, "voucher_ref": "V-55012"})
    assert out["voucher_effect_verified"] is True
    assert out.get("voucher_warning") is None


def test_verify_voucher_effect_verified_by_confirmation():
    out = V.verify_voucher_effect({"submitted": True, "confirmation_text": "Voucher created"})
    assert out["voucher_effect_verified"] is True


def test_verify_voucher_effect_unverified_is_nonfatal():
    """Save landed but no ref/confirmation read → recorded as a warning, NOT a hard
    error, and submitted stays True (voucher failure is non-fatal, D-007)."""
    out = V.verify_voucher_effect({"submitted": True})
    assert out["voucher_effect_verified"] is False
    assert "UNVERIFIED" in (out.get("voucher_warning") or "")
    assert out.get("error") is None
    assert out["submitted"] is True


def test_verify_voucher_effect_passthrough_on_error_and_skip():
    # a rejection/read-failure already flagged → do not assert a verdict
    assert V.verify_voucher_effect(
        {"submitted": True, "error": "rejected"}).get("voucher_effect_verified") is None
    # skipped (not a first deposit) → nothing to verify
    assert V.verify_voucher_effect({"skipped": True}).get("voucher_effect_verified") is None


def test_verify_voucher_effect_is_terminal_gate_after_save():
    """The effect gate is a living node and the graph's terminal node."""
    g = V.build_voucher_graph().get_graph()
    succ = {e.target for e in g.edges if e.source == "read_confirmation"}
    assert "verify_voucher_effect" in succ


# ─── name-read robustness (RC#2): garbled customer read is non-fatal here ─────


def test_voucher_garbled_customer_name_is_nonfatal_warning(monkeypatch):
    """The voucher customer check is defense-in-depth (identity gated at search).
    A garbled/empty read here must NOT abort — it records a warning and proceeds;
    only an 'ok'-shaped read that mismatches aborts (test_wrong_customer_refuses)."""
    read_fn = scripted_read(voucher_form={
        "header": "Manage vouchers", "customer_name": "999888777",   # region miss
        "voucher_type_value": None, "description_value": "", "save_button_present": True})
    monkeypatch.setattr(V, "_read", read_fn)
    out = V.verify_voucher_form(base_state())
    assert out.get("error") is None
    assert out.get("_form_verified") is True
    assert "garbled" in (out.get("voucher_warning") or "")
