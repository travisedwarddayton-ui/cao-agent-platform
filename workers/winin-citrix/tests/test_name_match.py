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
