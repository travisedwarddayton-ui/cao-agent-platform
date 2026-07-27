"""The reconcile READ leg must not inherit the money path's no-expectation refusal.

Measured 2026-07-27: after the name-vs-lookup fix (6d507d1), every remaining
verify_match failure on the reconcile path was the same mode — "customer on screen
is 'Pedro Alamo' but the email expected None — refusing" — because
reconcile_reader.read_customer invoked the search graph without
require_expectation and inherited the strict default. Many ATH-Móvil emails carry
no customer name, so that refusal blocks the mirror refresh for exactly those
customers, and the 3-minute cron replayed the identical refusal every tick.
"""
from winin_worker.reconcile_reader import IwcsDepositReader


class _Graph:
    def __init__(self):
        self.seen = None

    def invoke(self, state):
        self.seen = dict(state)
        return {"found": True, "customer": "Pedro Alamo", "balance": 0.0}


def _reader_with(search_graph):
    r = IwcsDepositReader.__new__(IwcsDepositReader)
    r._search = search_graph
    r._scrape = _Graph()
    r._page = object()
    r._date_from = ""
    r._max_pages = 1
    r._candidate_source = None
    r._lazy_graphs = lambda: None
    return r


def test_read_leg_opts_out_of_the_no_expectation_refusal():
    g = _Graph()
    _reader_with(g).read_customer("7879670491", None)
    assert g.seen["require_expectation"] is False, (
        "the read leg must pass require_expectation=False; inheriting the money "
        "path's default blocks every deposit whose email carries no name")


def test_expected_name_is_still_forwarded_for_comparison():
    """Opting out of 'no expectation' must not stop comparing a name we DO have —
    a present-but-different name still has to refuse."""
    g = _Graph()
    _reader_with(g).read_customer("7875647969", "Roberto García")
    assert g.seen["expected_name"] == "Roberto García"
    assert g.seen["require_expectation"] is False
