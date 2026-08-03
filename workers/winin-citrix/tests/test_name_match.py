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
