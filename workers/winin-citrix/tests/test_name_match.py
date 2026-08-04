"""Canonical tolerant name matcher (mirror of tests/winin-name-match.test.ts)."""
from winin_worker.name_match import fold_name, first_names_match, names_match


def test_exact():
    assert names_match("Antonio Rigual", "Antonio Rigual")


def test_iwcs_display_truncation():
    assert names_match("Antonio Rigual", "Antonio Rigu")
    assert names_match("Edwin Ramirez", "Edwin Ramir")


def test_accents_fold():
    assert names_match("José Rodríguez", "Jose Rodriguez")
    assert names_match("Núñez", "Nunez")
    assert names_match("Yesenía Torres", "Yesenia Torres")


def test_spanish_nicknames():
    assert names_match("Jose Perez", "Pepe Perez")
    assert names_match("Francisco Diaz", "Paco Diaz")
    assert names_match("Guadalupe Colon", "Lupe Colon")
    assert names_match("Ignacio Rivera", "Nacho Rivera")


def test_single_typo():
    assert names_match("Cristian Lopez", "Christian Lopez")


def test_legacy_middle_name():
    assert names_match("Maria Isabel Colon", "Maria Colon")


def test_refuses_different_first_name():
    assert not names_match("Franklin Corniel Mejia", "Maria Garcia")
    assert not names_match("Pedro Ithier", "Juan Ithier")


def test_first_names_match_prefix_and_nickname():
    assert first_names_match("Alejandro", "Alej")
    assert first_names_match("Roberto", "Beto")
    assert not first_names_match("Pedro", "Juan")


def test_fold_name():
    assert fold_name("José Ángel Núñez-Díaz") == "jose angel nunez diaz"


# ─── 'Hery' / 'Heriberto' (2026-08-03) ───────────────────────────────────────
#
# Deposit 7879724417, $25.00, held since 11:20 AM. IWCS holds the account as
# 'Heriberto Santiago'; the ATH-Móvil sender name is 'Hery Santiago'. Surname
# and phone agree exactly, but the gate refused the account's OWN holder:
# 'hery' is not a prefix of 'heriberto' (4th char 'y' vs 'i') and the edit
# distance is 6, so neither tolerance branch fires. The sender's email
# (hsf7171@outlook.com) cannot corroborate either — its local part folds to
# 'hsf', 3 letters, under emailLocalMatchesName's 4-letter floor.
#
# Not an OCR fault: the read is a clean, full-width 'Heriberto Santiago' at
# conf 0.91 (verified live after the name-region widening).

def test_hery_is_heriberto():
    assert first_names_match("Heriberto", "Hery")
    assert names_match("Heriberto Santiago", "Hery Santiago")
    assert names_match("Hery Santiago", "Heriberto Santiago")   # order-insensitive


def test_hery_group_does_not_widen_the_beto_family():
    # 'beto' is deliberately NOT in the heriberto group: it already links
    # roberto/alberto/humberto, and a fourth member would let those match here.
    assert not first_names_match("Heriberto", "Roberto")
    assert not first_names_match("Heriberto", "Humberto")
    assert not names_match("Heriberto Santiago", "Roberto Santiago")


def test_hery_does_not_relax_a_genuinely_different_first_name():
    # The other held deposit (7873682380) must STILL refuse: IWCS holds
    # 'Yadiel Landor Torres', the ATH sender is 'Omar Landor'.
    assert not names_match("Yadiel Landor Torres", "Omar Landor")


def test_nickname_groups_mirror_the_typescript_module():
    """The two NICKNAME_GROUPS are declared mirrors and drift silently."""
    import ast, pathlib, re
    from winin_worker.name_match import NICKNAME_GROUPS

    ts = (pathlib.Path(__file__).resolve().parents[3]
          / "src" / "winin" / "name-match.ts").read_text()
    body = re.search(r"const NICKNAME_GROUPS:\s*string\[\]\[\]\s*=\s*(\[.*?\n\];)",
                     ts, re.S).group(1).rstrip(";")
    body = re.sub(r"//[^\n]*", "", body)                 # strip comments
    ts_groups = ast.literal_eval(body.replace("'", '"'))
    assert [sorted(g) for g in ts_groups] == [sorted(g) for g in NICKNAME_GROUPS], (
        "NICKNAME_GROUPS drifted between name_match.py and name-match.ts")


# ─── Surname contradiction (2026-08-04) ──────────────────────────────────────
#
# names_match decides on the FIRST NAME only. Measured over the full
# 104-customer book (10,712 ordered pairs) that let 134 wrong customers through
# — 98.749% refused, short of the >99% this gate is supposed to guarantee.
# Reading the surname too reaches 99.795% with ZERO same-customer regressions.

from winin_worker.name_match import (identity_confirmed, surname_conflict,
                                     _looks_truncated)


def test_same_first_name_different_surname_is_now_refused():
    """The 134-pair leak class. Both are real customers in the book."""
    assert names_match("Anthony Rivera", "Anthony Pagan") is True      # old verdict
    assert identity_confirmed("Anthony Rivera", "Anthony Pagan") is False
    assert identity_confirmed("Bryan Arce", "Brian Ortiz") is False
    assert identity_confirmed("Jose Burgos", "Jose Yandel") is False


def test_the_real_customers_verified_live_still_pass():
    """Full-width reads taken off the live session on 2026-08-04."""
    assert identity_confirmed("Julio Rodriguez", "Julio Rodríguez") is True
    assert identity_confirmed("Heriberto Santiago", "Hery Santiago") is True


def test_omar_landor_still_refuses():
    assert identity_confirmed("Yadiel Landor Torres", "Omar Landor") is False


def test_a_shared_surname_is_never_a_conflict():
    """Different first name + SAME surname must stay a first-name decision, so
    this rule cannot start refusing family members it has no business judging."""
    assert surname_conflict("Maria Santiago", "Hery Santiago") is False
    assert surname_conflict("Julio Rodriguez", "Ana Rodriguez") is False


def test_a_truncated_read_disables_the_rule():
    """A surname can only be judged from a surname you can SEE.

    Pre-crop-fix reads arrived clipped with the last glyph MANGLED, not dropped:
    'Richard Mendez' read as 'Richard Menc' ('c' = the left half of a sliced 'd',
    same artefact as the ':' in 'Heriberto Sa:'). Applied blind, this rule refused
    18 of the 90 historical reads; skipping on a clipped read cuts that to 6.
    """
    assert _looks_truncated("Richard Menc", "Richard Mendez") is True
    assert surname_conflict("Richard Menc", "Richard Mendez") is False
    assert identity_confirmed("Richard Menc", "Richard Mendez") is True
    for read, exp in (("Jonathan Roc", "Jonathan Rodriguez"),
                      ("Alexander Ne", "Alexander Negron"),
                      ("Rhanyers Ens", "Rhanyers Encarnacion"),
                      ("Fernando Ro", "Fernando Rodríguez Rivera")):
        assert identity_confirmed(read, exp) is True, (read, exp)


def test_a_missing_surname_on_either_side_is_not_a_conflict():
    assert surname_conflict("Yadiel", "Omar Landor") is False
    assert surname_conflict("Omar Landor", "Yadiel") is False
    assert surname_conflict("", "Omar Landor") is False


def test_it_can_only_ADD_refusals_never_create_an_approval():
    """The safety property: identity_confirmed is names_match AND NOT conflict,
    so anything it accepts, names_match already accepted."""
    cases = [("Anthony Rivera", "Anthony Pagan"), ("Julio Rodriguez", "Julio Rodríguez"),
             ("Heriberto Santiago", "Hery Santiago"), ("Richard Menc", "Richard Mendez"),
             ("Yadiel Landor Torres", "Omar Landor"), ("Maria Garcia", "Pedro Alamo"),
             ("Jose Burgos", "Jose Yandel"), ("", "Omar Landor")]
    for a, b in cases:
        if identity_confirmed(a, b):
            assert names_match(a, b), f"invented an approval for {a!r} vs {b!r}"


def test_the_same_tokens_reordered_are_never_a_conflict():
    """Regression: positional surname extraction (tokens[1:]) read
    'Customer Sample' vs 'Sample Customer' as surname 'sample' contradicting
    'customer'. Same person, reordered. Caught by test_name_matches_gate, which
    has asserted order-insensitivity since long before this rule existed."""
    assert surname_conflict("Customer Sample", "Sample Customer") is False
    assert identity_confirmed("Customer Sample", "Sample Customer") is True
    assert identity_confirmed("Sample Luis Customer", "Sample Customer") is True
    # ...and the genuine conflicts are untouched by that exemption.
    assert identity_confirmed("Anthony Rivera", "Anthony Pagan") is False
    assert identity_confirmed("Yadiel Landor Torres", "Omar Landor") is False
