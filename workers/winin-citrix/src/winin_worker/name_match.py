"""Canonical winin name matcher (Python mirror of src/winin/name-match.ts).

Identity is phone-exact + single-match; the NAME is a secondary confirmation,
matched on FIRST NAME with tolerance for accents, Spanish nicknames, IWCS
display truncation, and minor spelling variation. A genuinely different first
name still fails (shared-phone / wrong-person guard preserved).

Keep NICKNAME_GROUPS in sync with the TypeScript module.
"""
from __future__ import annotations

import unicodedata
from typing import List, Optional


def fold_name(s: Optional[str]) -> str:
    """Fold accents, lowercase, drop non-letters, collapse whitespace."""
    if not s:
        return ""
    decomposed = unicodedata.normalize("NFD", s)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    out = []
    for ch in stripped.lower():
        out.append(ch if ("a" <= ch <= "z") else " ")
    return " ".join("".join(out).split())


# Mirror of NICKNAME_GROUPS in src/winin/name-match.ts — keep in sync.
NICKNAME_GROUPS: List[List[str]] = [
    ["jose", "pepe", "che"],
    ["francisco", "paco", "pancho", "curro", "quico", "fran", "cisco", "frank"],
    ["ignacio", "nacho"],
    ["guadalupe", "lupe", "lupita"],
    ["jesus", "chuy", "chucho"],
    ["roberto", "beto", "rober"],
    ["alberto", "beto", "tito", "albert"],
    ["humberto", "beto"],
    # 'Hery' is the everyday short form of 'Heriberto' in PR. Not derivable by
    # prefix (heriberto[3]='i', hery[3]='y') nor by edit distance (6), so
    # without this entry the gate reads the deposit's own account holder as a
    # different person. Deliberately WITHOUT 'beto': that token already links
    # roberto/alberto/humberto, and a fourth member would widen those matches.
    ["heriberto", "hery", "heri"],
    ["antonio", "tono", "tony", "anton"],
    ["manuel", "manolo", "manu", "lolo", "manny", "mane"],
    ["eduardo", "lalo", "edu", "eddy", "eddie"],
    ["enrique", "quique", "kike", "henry"],
    ["guillermo", "memo", "guille", "william", "willy"],
    ["rafael", "rafa", "rafi"],
    ["gabriel", "gabo", "gaby"],
    ["gabriela", "gaby", "gabi"],
    ["concepcion", "concha", "conchita", "conce"],
    ["dolores", "lola", "loli", "lolita"],
    ["rosario", "charo", "chayo"],
    ["mercedes", "meche", "merche", "mecha"],
    ["maria", "mari"],
    ["isabel", "chabela", "isa"],
    ["fernando", "fer", "nando", "ferni"],
    ["fernanda", "fer", "nanda"],
    ["alejandro", "alex", "ale", "jandro", "alejo", "sandro"],
    ["alejandra", "ale", "sandra", "jandra"],
    ["carlos", "carlitos", "charlie", "carlo"],
    ["ricardo", "ricky", "richard", "richi"],
    ["santiago", "santi", "chago", "yago"],
    ["cristobal", "cristo", "cris"],
    ["juan", "juanito", "juancho"],
    ["juana", "juanita"],
    ["pedro", "perico", "pedrito"],
    ["miguel", "migue", "mike", "michael"],
    ["victor", "vitin"],
    ["salvador", "salva", "chava", "chavo"],
    ["sebastian", "sebas", "seba"],
    ["nicolas", "nico"],
    ["patricia", "pati", "patty", "tricia"],
    ["veronica", "vero", "veri"],
    ["beatriz", "bea", "betty"],
    ["leticia", "leti"],
    ["catalina", "cata", "cathy"],
    ["ramon", "moncho", "monchi"],
    ["teresa", "tere", "teresita"],
    ["josefina", "fina", "chepina"],
    ["gerardo", "gera", "jerry"],
    ["gonzalo", "chalo", "gonza"],
    ["agustin", "agus"],
    ["domingo", "mingo"],
    ["felipe", "pipo", "feli"],
    ["gregorio", "goyo"],
    ["leonardo", "leo"],
    ["lorenzo", "lencho"],
    ["mauricio", "mau"],
    ["maximiliano", "maxi", "max"],
    ["sergio", "checo", "sergi"],
    ["vicente", "chente"],
    ["ernesto", "neto"],
    ["federico", "fede", "kiko"],
    ["arturo", "art"],
    ["rosa", "rosita", "rosi"],
    ["carmen", "carmela", "carmelita", "mamen"],
    ["ana", "anita", "ani"],
    ["elena", "nena"],
    ["cristina", "cris", "cristi", "tina"],
    ["claudia", "clau"],
    ["daniela", "dani"],
    ["daniel", "dani", "danny"],
    ["david", "davo"],
    ["emilio", "milo"],
    ["emiliano", "emi"],
    ["javier", "javi"],
    ["joaquin", "quino"],
    ["jorge", "coque", "george"],
    ["julian", "juli"],
    ["julio", "julito"],
    ["lucia", "lucy", "luci"],
    ["luis", "lucho", "luisito", "wicho"],
    ["margarita", "marga", "rita"],
    ["martin", "tincho"],
    ["natalia", "nati", "nata"],
    ["pablo", "pablito"],
    ["raul", "rauli"],
    ["susana", "susi"],
    ["valentina", "vale", "tina"],
    ["angel", "angelito"],
    ["angela", "angie", "angelita"],
    ["adriana", "adri"],
    ["andrea", "andre"],
    ["esteban", "teban"],
    ["tomas", "tomasito"],
]


def _nickname_equivalent(a: str, b: str) -> bool:
    return any(a in g and b in g for g in NICKNAME_GROUPS)


def _levenshtein(a: str, b: str) -> int:
    m, n = len(a), len(b)
    if not m:
        return n
    if not n:
        return m
    prev = list(range(n + 1))
    for i in range(1, m + 1):
        curr = [i] + [0] * n
        for j in range(1, n + 1):
            curr[j] = min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + (0 if a[i - 1] == b[j - 1] else 1),
            )
        prev = curr
    return prev[n]


def first_names_match(a: Optional[str], b: Optional[str]) -> bool:
    """First names plausibly the same person: accent/nickname/truncation/typo."""
    fa = (fold_name(a).split(" ") or [""])[0]
    fb = (fold_name(b).split(" ") or [""])[0]
    if not fa or not fb:
        return False
    if fa == fb:
        return True
    if _nickname_equivalent(fa, fb):
        return True
    if len(fa) >= 3 and len(fb) >= 3 and (fa.startswith(fb) or fb.startswith(fa)):
        return True
    if max(len(fa), len(fb)) >= 4 and _levenshtein(fa, fb) <= 1:
        return True
    return False


def names_match(a: Optional[str], b: Optional[str]) -> bool:
    """Legacy order-insensitive token-set match OR tolerant first-name match.
    Purely additive: never rejects a name that used to pass."""
    na, nb = fold_name(a), fold_name(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    sa, sb = set(na.split(" ")), set(nb.split(" "))
    smaller, larger = (sa, sb) if len(sa) <= len(sb) else (sb, sa)
    if smaller <= larger:  # subset (extra middle name / suffix)
        return True
    return first_names_match(a, b)


# ─── Surname contradiction (2026-08-04) ──────────────────────────────────────
#
# names_match decides on the FIRST NAME and never consults the surname. Measured
# over the full 104-customer book (10,712 ordered pairs), that let 134 wrong
# customers through — 84 with an identical first name, 38 within one edit, 12 on
# prefix/nickname. 98.749% refused, short of the >99% this gate is meant to give.
#
# Examples it accepted: 'Anthony Rivera' for a deposit expecting 'Anthony Pagan';
# 'Bryan Arce' for 'Brian Ortiz'. Same first name, plainly different people, and
# the surname sitting right there unread.
#
# Refusing when the surnames CONTRADICT takes it to 99.795% with ZERO
# same-customer regressions.
#
# WHY THE TRUNCATION ESCAPE HATCH EXISTS
# ======================================
# A surname can only be judged from a surname you can actually see. Before the
# name-region crop was widened (862623f), reads arrived clipped — and clipped
# with the final glyph MANGLED, not merely dropped: 'Richard Mendez' read as
# 'Richard Menc', where the 'c' is the left half of a sliced 'd' (the same
# artefact as the ':' in 'Heriberto Sa:'). So 'mendez'.startswith('menc') is
# False and a naive prefix test refuses a correct customer.
#
# Applied blind to the 90 historical truncated reads, this rule refused 18 of
# them. Allowing one mangled trailing glyph cut that to 13; skipping the rule
# entirely when the read LOOKS clipped cut it to 6, at a cost of 0.205% accuracy
# (22 pairs). That trade is deliberate: falsely refusing a real deposit costs a
# customer their money and a human's afternoon, while the pairs it gives up are
# ones where one name already looks like a truncation of the other.
#
# The residual 6 are reads whose surname was lost entirely, leaving a MIDDLE name
# in its place ('Jose Alfredo' for 'José Bauzá'). Nothing can recover a surname
# that is not on screen — which is why the crop fix, not this rule, is the load
# bearing part. Verified against tonight's live full-width reads: Julio Rodriguez
# and Heriberto Santiago pass, Omar Landor / Yadiel Landor Torres still refuses.


def _looks_truncated(read: Optional[str], expected: Optional[str]) -> bool:
    """Does ``read`` look like a CLIPPED rendering of ``expected``?

    If it does, its surname cannot be trusted and the contradiction rule must not
    fire. Signature: a whole token missing, or a token that is a short prefix of
    an expected token (allowing one mangled trailing glyph from the crop edge).
    """
    rt, et = fold_name(read).split(" "), fold_name(expected).split(" ")
    if not rt or not et or not rt[0]:
        return False
    if len(rt) < len(et):
        return True
    for x in rt:
        for y in et:
            if x == y:
                continue
            if len(x) >= 2 and y.startswith(x):
                return True
            if len(x) >= 3 and y.startswith(x[:-1]):
                return True
    return False


def _surnames_compatible(x: str, y: str) -> bool:
    """Could these be the same surname, allowing for OCR clipping and one typo?"""
    for a, b in ((x, y), (y, x)):
        if len(a) >= 3 and b.startswith(a):
            return True
        if len(a) >= 4 and b.startswith(a[:-1]):   # mangled crop-edge glyph
            return True
    return max(len(x), len(y)) >= 4 and _levenshtein(x, y) <= 1


def surname_conflict(read_name: Optional[str], expected: Optional[str]) -> bool:
    """True when both names carry a surname and those surnames DISAGREE.

    Conservative by construction — every uncertainty returns False (no conflict,
    defer to names_match), so this can only ever ADD refusals for names it can
    positively tell apart. It never turns a refusal into an acceptance.
    """
    if not read_name or not expected:
        return False
    if _looks_truncated(read_name, expected) or _looks_truncated(expected, read_name):
        return False
    ta, tb = fold_name(read_name).split(" "), fold_name(expected).split(" ")
    if len(ta) < 2 or len(tb) < 2:      # no surname on one side -> nothing to compare
        return False
    # SAME TOKENS, different order or with an extra middle name, is the same
    # person — names_match accepts it by set-subset and this rule must not undo
    # that. Extracting a "surname" positionally as tokens[1:] otherwise reads
    # 'Customer Sample' vs 'Sample Customer' as surname 'sample' contradicting
    # surname 'customer'. Caught by the pre-existing test_name_matches_gate,
    # which has asserted order-insensitivity since long before this rule.
    all_a, all_b = set(ta), set(tb)
    if all_a <= all_b or all_b <= all_a:
        return False
    sa, sb = set(ta[1:]), set(tb[1:])
    if sa & sb:                          # share a surname token -> same family name
        return False
    return not any(_surnames_compatible(x, y) for x in sa for y in sb)


def identity_confirmed(read_name: Optional[str], expected: Optional[str]) -> bool:
    """The gate's verdict: the tolerant first-name match AND no surname contradiction."""
    return names_match(read_name, expected) and not surname_conflict(read_name, expected)
