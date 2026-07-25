"""IwcsDepositReader orchestration — offline (injected fake search/scrape graphs).
The live candidate read from iwcs_ledger is window-gated; here we inject it."""
from winin_worker.reconcile_reader import IwcsDepositReader, _is_deposit


class FakeGraph:
    def __init__(self, ret): self.ret = ret; self.seen = []
    def invoke(self, s): self.seen.append(s); return dict(self.ret)


def test_is_deposit_classifier():
    assert _is_deposit("Account movil") and _is_deposit("MOVIL DEPOSIT") and _is_deposit("top-up")
    assert not _is_deposit("Stake") and not _is_deposit("Return") and not _is_deposit(None)


def test_found_customer_scrapes_then_returns_candidates():
    search = FakeGraph({"found": True})
    scrape = FakeGraph({"stored": 3})
    reader = IwcsDepositReader(page=object(), search_graph=search, scrape_graph=scrape,
                               candidate_source=lambda ph: [{"row_key": ph + ":1", "credit_cents": 2000}])
    out = reader.read_deposits("7871111111", expected_name="X")
    assert out == [{"row_key": "7871111111:1", "credit_cents": 2000}]
    assert len(search.seen) == 1 and search.seen[0]["phone"] == "7871111111"
    assert len(scrape.seen) == 1                       # scraped only after a found customer


def test_not_found_returns_empty_and_skips_scrape():
    search = FakeGraph({"found": False})
    scrape = FakeGraph({})
    reader = IwcsDepositReader(page=object(), search_graph=search, scrape_graph=scrape,
                               candidate_source=lambda ph: [{"x": 1}])
    assert reader.read_deposits("7871111111") == []
    assert len(scrape.seen) == 0                        # never scraped a non-resolvable customer
