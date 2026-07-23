"""ATH-time-proximity duplicate discrimination (WININ-001).

The bot writes the ATH payment time into its IWCS note; an employee posting the
same deposit notes the same time from the same ATH-Movil notification. Matching
on that time (folded to a 12-hour clock, since AM/PM is the least reliable OCR
bit) turns the loose phone+amount+window gate into a per-deposit discriminator.

Formats below are REAL rows scraped from IWCS (lance/CAO.iwcs_ledger):
  bot:      "ATH Movil 7/22/2026 9:25 AM Devo [WININ-20260722-6be0d60209ba]"
  employee: "Jul/09/2026, 11:49:59 AM" / "ath movil 7/11/26 11:19am"
            "movil 7326 5:53pm suso" / "Jul/16/2026, 02:38:13 PM mora"
            "ath movil 7€3€26 5:26pm" / "7/20/26 4:38"
"""
import pytest

from winin_worker.iwcs_ledger_store import (
    parse_clock_positions,
    clock_distance,
    filter_by_time_proximity,
)

HHMM = lambda h, m: (h % 12) * 60 + m


class TestParseClockPositions:
    @pytest.mark.parametrize("text,expected", [
        ("ATH Movil 7/22/2026 9:25 AM Devo [WININ-20260722-6be0d60209ba]", {HHMM(9, 25)}),
        ("ATH Movil 7/22/2026 12:11 PM Devo [WININ-20260722-dba1ac4825e7]", {HHMM(12, 11)}),  # 12→0
        ("Jul/09/2026, 11:49:59 AM", {HHMM(11, 49)}),          # seconds dropped
        ("ath movil 7/11/26 11:19am", {HHMM(11, 19)}),
        ("movil 7326 5:53pm suso", {HHMM(5, 53)}),             # 7326 is not a time
        ("Jul/16/2026, 02:38:13 PM mora", {HHMM(2, 38)}),
        ("ath movil 7€3€26 5:26pm", {HHMM(5, 26)}),            # garbled separators
        ("7/20/26 4:38", {HHMM(4, 38)}),                       # no AM/PM → still parses
        ("reconciled live 2026-07-22", set()),                 # no time
        ("Jul/18/2026, MOVIL DEPOSIT", set()),                 # no time
        ("", set()),
    ])
    def test_real_formats(self, text, expected):
        assert parse_clock_positions(text) == expected

    def test_am_pm_fold_to_same_12h_position(self):
        # AM/PM ignored on purpose — both map to the same clock position.
        assert parse_clock_positions("9:25 AM") == parse_clock_positions("9:25 PM")

    def test_junk_tokens_ignored(self):
        assert parse_clock_positions("ref 99:99 and 25:00") == set()  # hour>23 / min>59


class TestClockDistance:
    def test_same(self):
        assert clock_distance(565, 565) == 0

    def test_wraps_midnight_boundary(self):
        assert clock_distance(HHMM(12, 0), HHMM(11, 58)) == 2   # 0 vs 718 → 2, not 718

    def test_far_apart(self):
        assert clock_distance(HHMM(9, 25), HHMM(2, 38)) == 313  # shorter arc; far > tol


class TestFilterByTimeProximity:
    def _row(self, desc, cents=2000):
        return {"description": desc, "credit_cents": cents, "transaction_id": 1}

    def test_none_ath_clock_is_noop(self):
        rows = [self._row("anything")]
        assert filter_by_time_proximity(rows, None, 15) == rows

    def test_keeps_matching_time(self):
        # Employee's $20 credit for the SAME 9:25 deposit → kept → bot will refuse.
        rows = [self._row("ATH movil, 9:27 AM suso")]        # 2 min off, within tol
        out = filter_by_time_proximity(rows, HHMM(9, 25), 15)
        assert len(out) == 1

    def test_drops_confidently_different_time(self):
        # A separate $20 the customer deposited earlier at 2:38pm — NOT our 9:25.
        rows = [self._row("Jul/20/2026, 02:38:13 PM mora")]
        out = filter_by_time_proximity(rows, HHMM(9, 25), 15)
        assert out == []

    def test_keeps_row_with_unreadable_time(self):
        # No parseable time → cannot rule it out → conservative KEEP (still blocks).
        rows = [self._row("Jul/18/2026, MOVIL DEPOSIT")]
        out = filter_by_time_proximity(rows, HHMM(9, 25), 15)
        assert len(out) == 1

    def test_manuel_case_end_to_end(self):
        # The real duplicate + a coincidental same-amount decoy in one candidate set.
        rows = [
            self._row("ATH movil 7/22/26 9:25am suso"),        # the real duplicate
            self._row("movil Jul/20/2026, 04:38 amercado"),    # coincidental $20, different day/time
        ]
        out = filter_by_time_proximity(rows, HHMM(9, 25), 15)
        descs = [r["description"] for r in out]
        assert any("9:25" in d for d in descs)
        assert all("04:38" not in d for d in descs)
