"""One dropped character must not lose a compliance field.

2026-07-29, live. A `/verify` call for 9393089517 returned

    "can_log_on": null,
    "compliance_block": "compliance: can_log_on not read — refusing"

on a page that plainly reads "Can log on: yes". The stored frame from that exact
node shows why — OCR rendered the line as:

    'an log on: yes

The leading C came out as a stray quote. The reader anchored each of the five
banner fields on ONE exact token ("Can", "Account", "Excluded", "Suspension",
"Failed"), so a single mangled character meant no anchor, the field came back
None, and `can_log_on is None` is a hard refuse. The same crop has been observed
splitting "Account" into "Accou nt", which loses that field the same way.

The anchor only decides WHICH row to read — the value is still everything after
that row's last colon — so anchoring on any of several words in the row costs
nothing. Token fixtures below are transcribed from the real frames (the banner
column sits at x≈1420-1540, rows ~12px apart, and its x-position drifts ~100px
between sessions, which is why this reader is label-anchored at all).
"""
from __future__ import annotations

from winin_worker.search_subgraph import row_value


def _tok(text, x, cy):
    return {"text": text, "x": x, "cy": cy}


def _banner(can_log_on_label="Can"):
    """The real top-right banner column, one token per OCR word."""
    return [
        _tok("Account", 1424, 174), _tok("status:", 1467, 174), _tok("Open", 1506, 174),
        _tok(can_log_on_label, 1444, 186), _tok("log", 1467, 186),
        _tok("on:", 1486, 186), _tok("yes", 1506, 186),
        _tok("Excluded", 1423, 198), _tok("areas:", 1470, 198),
        _tok("Suspension:", 1441, 210),
        _tok("Last", 1450, 222), _tok("login:", 1474, 222),
        _tok("07/28/2026", 1507, 222), _tok("16:23:14", 1582, 222),
        _tok("Failed", 1370, 234), _tok("clawbacks", 1402, 234),
        _tok("(RS/PM):", 1457, 234), _tok("0/0", 1507, 234),
    ]


def test_reads_every_field_on_a_clean_frame():
    t = _banner()
    assert row_value(t, "Account", "status") == "Open"
    assert row_value(t, "Can", "log") == "yes"
    assert row_value(t, "Excluded", "areas") == ""
    assert row_value(t, "Suspension") == ""
    assert row_value(t, "Failed", "clawbacks") == "0/0"


def test_the_live_failure_a_dropped_leading_character():
    # THE 2026-07-29 FRAME: "Can" came through as "'an".
    t = _banner(can_log_on_label="'an")
    assert row_value(t, "Can", "log") == "yes"


def test_a_second_anchor_saves_the_row_when_the_first_is_mangled():
    t = [x for x in _banner() if x["text"] != "Account"]
    t.append(_tok("Accou", 1424, 174))       # the observed "Accou nt" split
    assert row_value(t, "Account", "status") == "Open"


def test_log_does_not_match_login():
    """'Last login:' must never answer for 'Can log on:' — tokens compare whole."""
    t = [x for x in _banner() if x["cy"] != 186]     # remove the can-log-on row
    assert row_value(t, "Can", "log") is None


def test_a_row_that_is_not_there_is_still_None():
    # Fail-closed is the whole point: no anchor -> None -> the gate refuses.
    assert row_value(_banner(), "Nonexistent") is None
    assert row_value([], "Can", "log") is None


def test_a_blank_value_is_empty_string_not_None():
    # "" means "no exclusion / no suspension" (compliant). None means unread.
    # Conflating them would either refuse a clean account or clear a blocked one.
    assert row_value(_banner(), "Excluded", "areas") == ""
    assert row_value(_banner(), "Suspension") == ""


def test_a_blocked_account_still_surfaces_its_reason():
    t = [x for x in _banner() if x["cy"] != 210]
    t += [_tok("Suspension:", 1441, 210), _tok("Blocked", 1510, 210), _tok("fully", 1552, 210)]
    assert row_value(t, "Suspension") == "Blocked fully"
