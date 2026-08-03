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
