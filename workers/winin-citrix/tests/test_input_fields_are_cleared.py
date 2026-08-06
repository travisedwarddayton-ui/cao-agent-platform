"""Every typed field must be EMPTIED first, not merely selected.

WHAT IT COST (2026-08-06)
────────────────────────
Two deposits died on the same line of the log, three attempts each:

    amount attempt 1/3: amount reads 121.67, expected 21.67 — clearing + retyping
    amount attempt 1/3: amount reads 122.84, expected 22.84 — clearing + retyping

A consistent leading `1` — a leftover from an earlier $1.00 deposit that the
field never dropped. `type_amount` did:

    _xdotool("key", "ctrl+a")     # SELECTS. Does not clear.
    _type(amount)                 # replaces the selection ONLY while it survives

In this Citrix/JSF input the selection does not reliably survive, so the new text
APPENDS. 21.67 became 121.67 — a 100x over-credit that the read-back gate caught
and refused. The gate did its job; the deposits still died.

`search_subgraph._fill` has done select-all + DELETE since the 2026-07-23
stale-value bug, with the note that "the Clear button can miss". That hardening
was never carried across to the deposit form. The same one-sided fix as the
Home-phone retry leg, the StoreFront parent timeout, and the wallet-nav retry:
a lesson learned on one input and not applied to its siblings.

THE OTHER TWO FIELDS had it as well and are fixed here too:
  * Reason      — the only free-text audit signal IWCS records; a concatenated
                  value corrupts the trail for BOTH deposits involved.
  * External ref — the IWCS-side dedup key. Appended to a leftover, the deposit
                  is keyed under a reference matching nothing, silently defeating
                  duplicate detection on the one surface an operator can see.

This test asserts the property for EVERY typed field, so the next one added
cannot quietly ship without a clear.
"""
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

SRC = (pathlib.Path(__file__).resolve().parent.parent
       / "src" / "winin_worker" / "deposit_subgraph.py").read_text()


def _select_all_sites():
    """(line_no, following 3 code lines) for every ctrl+a KEYSTROKE.

    Comments are excluded deliberately: the fix documents itself with "ctrl+a
    SELECTS; it does not clear", and a raw scan flags that prose as though it
    were the bug. The first version of this test did exactly that — the same
    mistake made twice already today, on the timeout literal and the relogin
    docstring.
    """
    lines = SRC.splitlines()
    code = [(i, l) for i, l in enumerate(lines) if not l.strip().startswith("#")]
    out = []
    for i, l in code:
        if '_xdotool("key", "ctrl+a"' not in l:
            continue
        following = [c for j, c in code if i < j <= i + 4]
        out.append((i, "\n".join(following)))
    return out


def test_every_select_all_is_followed_by_an_actual_clear():
    """THE property. ctrl+a selects; only Delete empties."""
    sites = _select_all_sites()
    assert sites, "no ctrl+a found — did the form stop typing?"
    missing = [i + 1 for i, block in sites if "Delete" not in block]
    assert missing == [], (
        f"ctrl+a with no Delete at line(s) {missing} — a surviving prior value "
        "will be APPENDED to, not replaced. This is the 21.67 -> 121.67 bug.")


def test_all_three_known_fields_are_covered():
    """amount, reason and external_ref — the three the form types into."""
    assert len(_select_all_sites()) >= 3


def test_the_amount_field_specifically_clears_before_typing():
    """The money one. Order matters: select, delete, THEN type."""
    m = re.search(r"ctrl\+a[\s\S]{0,400}?_type\(f\"\{float\(intended\)", SRC)
    assert m, "could not find the amount type sequence"
    block = m.group(0)
    assert "Delete" in block, "the amount field is typed without being cleared"
    assert block.index("Delete") < block.index("_type("), (
        "Delete runs AFTER the typing — it would erase what we just entered")


def test_the_readback_gate_is_still_there():
    """The fix must not become a reason to drop the verification that caught it.

    Clearing makes the append unlikely; only the read-back makes a wrong amount
    impossible to post. Both, always.
    """
    assert "pre-click amount check" in SRC
    assert "refusing to" in SRC
    assert "_amount_readback" in SRC


def test_search_form_and_deposit_form_now_agree():
    """The sibling that already had it. If these ever diverge again, the same
    class of bug is back in whichever one lost the clear."""
    search = (pathlib.Path(__file__).resolve().parent.parent
              / "src" / "winin_worker" / "search_subgraph.py").read_text()
    assert 'press("ctrl+a")' in search and 'press("Delete")' in search, (
        "search_subgraph lost its select-all+Delete")
