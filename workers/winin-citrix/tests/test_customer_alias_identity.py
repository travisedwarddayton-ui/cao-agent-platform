"""An operator-confirmed alias resolves ONE account, and cannot leak to another.

THE CASE (7876886948, 2026-08-04)
────────────────────────────────
    ATH sender name    yan torres
    ATH sender email   yandeltorres50@icloud.com
    IWCS full name     Jose Yandel          <- no surname recorded at all
    IWCS username      yantorres
    IWCS email         yandeltorres50@icloud.com   <- identical
    IWCS mobile        7876886948                  <- identical

`yan` is short for *Yandel*, his middle name; IWCS shows his first. Both systems
are correct and they still disagree.

WHY NOT THE NICKNAME TABLE — measured, not argued, over the full 104-customer book:

    jose <-> yan            0 new false matches, but encodes a relationship that
                            does not exist, and is GLOBAL: a future customer
                            called Yan would match every José in the book.
    yandel <-> yan          the TRUE relationship, but useless unless the matcher
                            compares across token positions — and doing that
                            measured 118 NEW false matches and STOPPED REFUSING
                            Omar Landor, a genuinely different person. Once
                            position stops mattering, surnames start matching.

A nickname maps one given name to its short form, both in the same position.
This is two different given names of one person. Different problem, different
container: a per-account fact belongs in per-account storage.

WHAT THESE TESTS PIN
  * the alias resolves the case it was recorded for
  * it CANNOT affect any other account (the accuracy guarantee, by construction)
  * an unattributed alias is refused at write time
  * the automated path can never write one
  * the store failing yields a REFUSAL, never an opening
"""
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import customer_alias_store as cas
from winin_worker.name_match import names_match


class _FakeStore:
    """In-memory stand-in with the real store's contract."""

    def __init__(self, rows=None):
        self.rows = list(rows or [])
        self.raises = False

    def aliases_for(self, phone):
        if self.raises:
            raise RuntimeError("lakehouse unreachable")
        ph = "".join(c for c in str(phone) if c.isdigit())
        return [r for r in self.rows if r["phone"] == ph and not r.get("revoked_at")]


YAN = {"phone": "7876886948", "alias": "Jose Yandel", "approved_by": "travis",
       "reason": "same email + username yantorres; yan = Yandel", "revoked_at": ""}


# ── the case it was built for ────────────────────────────────────────────────

def test_the_alias_resolves_the_account_it_was_recorded_for():
    store = _FakeStore([YAN])
    hit = cas.alias_matches("7876886948", "Jose Yandel", store=store)
    assert hit is not None
    assert hit["approved_by"] == "travis"


def test_the_matcher_alone_still_refuses_it():
    """The alias is doing the work — not a quietly loosened matcher."""
    assert names_match("yan torres", "Jose Yandel") is False


# ── the accuracy guarantee: scoped by construction ───────────────────────────

def test_an_alias_cannot_resolve_a_DIFFERENT_account():
    """The whole safety argument. Aliases key on phone, so no other customer's
    identity check is affected — accuracy elsewhere is unchanged by arithmetic,
    not by luck."""
    store = _FakeStore([YAN])
    for other in ("7874503261", "7873682380", "9392331819"):
        assert cas.alias_matches(other, "Jose Yandel", store=store) is None


def test_it_does_not_open_the_account_to_ANY_other_name():
    """An alias vouches for ONE name, not for the account generally."""
    store = _FakeStore([YAN])
    for wrong in ("Omar Landor", "Julio Rodriguez", "Maria Garcia", "Jose Burgos"):
        assert cas.alias_matches("7876886948", wrong, store=store) is None


def test_omar_landor_is_untouched():
    """The live mismatch that MUST keep refusing: ATH 'Omar Landor' paying into
    IWCS account holder 'Yadiel Landor Torres'. Shared surname, different person.
    Widening the matcher broke exactly this; the alias route cannot."""
    store = _FakeStore([YAN])
    assert cas.alias_matches("7873682380", "Yadiel Landor Torres", store=store) is None
    assert names_match("Omar Landor", "Yadiel Landor Torres") is False


# ── write-side controls ──────────────────────────────────────────────────────

def test_an_unattributed_alias_is_refused(monkeypatch):
    """approved_by and reason are mandatory — an alias must trace to a person."""
    store = cas.CustomerAliasStore(uri="unused")
    monkeypatch.setattr(store, "_table", lambda: (_ for _ in ()).throw(
        AssertionError("must refuse BEFORE touching the table")))
    assert store.record(phone="7876886948", alias="Jose Yandel",
                        approved_by="", reason="because") == 0
    assert store.record(phone="7876886948", alias="Jose Yandel",
                        approved_by="travis", reason="") == 0


def test_nothing_in_the_automated_path_writes_an_alias():
    """If the pipeline could record what IWCS showed, the gate would approve its
    own mismatch on the next attempt and stop being a gate. Only ops/ may write."""
    root = pathlib.Path(__file__).resolve().parent.parent
    writers = []
    for f in list((root / "src" / "winin_worker").glob("*.py")) + \
             list((root / "ops").glob("*.py")):
        if f.name in ("customer_alias_store.py", "approve_alias.py"):
            continue
        if "alias_store" in f.read_text() and ".record(" in f.read_text():
            writers.append(f.name)
    assert writers == [], f"these write aliases outside the operator tool: {writers}"


# ── failure posture ──────────────────────────────────────────────────────────

def test_an_unreadable_store_refuses_rather_than_opens():
    store = _FakeStore([YAN])
    store.raises = True
    with pytest.raises(RuntimeError):
        store.aliases_for("7876886948")
    # alias_matches is called inside verify_match's try/except, which logs and
    # refuses. Here we assert the real store swallows and returns [] -> no match.
    real = cas.CustomerAliasStore(uri="/nonexistent/lakehouse")
    assert real.aliases_for("7876886948") == []


def test_a_revoked_alias_stops_matching():
    revoked = dict(YAN, revoked_at="2026-08-05T00:00:00Z")
    assert cas.alias_matches("7876886948", "Jose Yandel",
                             store=_FakeStore([revoked])) is None


def test_blank_inputs_never_match():
    store = _FakeStore([YAN])
    for bad in (None, "", "   "):
        assert cas.alias_matches("7876886948", bad, store=store) is None
    assert cas.alias_matches("", "Jose Yandel", store=store) is None


# ── alias comparison is STRICTER than the canonical matcher ──────────────────
# Added after the first run of this file failed: with names_match, the alias
# 'Jose Yandel' also vouched for 'Jose Burgos' — a real customer in the book —
# because names_match is tolerant on FIRST NAME. That tolerance is right for
# comparing an ATH name to a screen and wrong for a verbatim recorded string.

def test_a_shared_first_name_does_not_satisfy_an_alias():
    store = _FakeStore([YAN])
    # 'Jose Burgos' and 'JOSE FREYRE' are real customers sharing the first name.
    for impostor in ("Jose Burgos", "JOSE FREYRE", "jose hernandez", "Jose"):
        assert cas.alias_matches("7876886948", impostor, store=store) is None, impostor
    # ...while names_match WOULD have accepted them, which is the point.
    assert names_match("Jose Burgos", "Jose Yandel") is True


def test_an_ocr_truncated_read_of_the_alias_still_matches():
    """The one tolerance kept: the name region can clip a long name."""
    store = _FakeStore([YAN])
    assert cas.alias_matches("7876886948", "Jose Yande", store=store) is not None
    assert cas.alias_matches("7876886948", "Jose Yandel", store=store) is not None


def test_a_truncation_too_short_to_be_distinctive_is_refused():
    store = _FakeStore([YAN])
    for stub in ("Jose", "Jose Y", "Jos"):
        assert cas.alias_matches("7876886948", stub, store=store) is None, stub


def test_accents_and_case_fold_but_identity_does_not():
    store = _FakeStore([dict(YAN, alias="José Yandél")])
    assert cas.alias_matches("7876886948", "jose yandel", store=store) is not None
    assert cas.alias_matches("7876886948", "Jose Yandex", store=store) is None
