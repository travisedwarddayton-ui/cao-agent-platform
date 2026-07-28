"""The account identity is read from the page TWICE, because the banner lies.

2026-07-28, live. The WRONG-CUSTOMER money gate refused a correctly-loaded
customer twelve times in an hour:

    ledger: page_state: WRONG CUSTOMER on 'details' —
            expected account 437915918, screen shows 437915913.

The screen showed 437915918. The process-ledger capture proves it, and OCR run
back over that same frame reproduces the misread exactly: the compressed banner
line renders the account small enough that tesseract turns the final 8 into a 3.
The Account data block prints the same number in larger type, under its own
label, and reads correctly.

Measured over 80 frames from that window: where both bands read, 10 agreed and
3 disagreed — every disagreement the same 8→3, the labelled field right every
time. 37 frames had only the banner, 19 only the labelled field, so neither
region is sufficient alone.

Token fixtures below are transcribed from those frames.
"""
from __future__ import annotations

from dataclasses import dataclass

from winin_worker.page_state import observe_page


@dataclass
class Tok:
    text: str
    cx: int
    cy: int


def _details(banner_account: str, data_account: str | None) -> list:
    """A real details frame: banner at y~180, action row at y~270, Account data
    block at y~321. `data_account=None` models the labelled field not OCRing."""
    toks = [
        Tok("Customer", 60, 144), Tok("details", 130, 144),
        # banner — the compressed summary line
        Tok("Account", 30, 180), Tok("number:", 90, 180), Tok(banner_account, 160, 180),
        Tok("Username:", 60, 192), Tok("hector", 150, 192), Tok("chevere", 200, 192),
        Tok("Trading", 30, 216), Tok("balance:", 80, 216), Tok("5.70", 150, 216),
        # action row — what identifies the screen as 'details'
        Tok("Back", 240, 270), Tok("to", 268, 270), Tok("search", 292, 270),
        Tok("page", 330, 270), Tok("Balance", 690, 270), Tok("history", 740, 270),
        Tok("Bet", 800, 270), Tok("history", 830, 270),
    ]
    if data_account is not None:
        # Account data block — the labelled field, larger type
        toks += [
            Tok("Account", 150, 321), Tok("number:", 200, 321), Tok(data_account, 250, 321),
            Tok("Account", 150, 336), Tok("type:", 200, 336), Tok("Credit", 250, 336),
        ]
    return toks


def _observe(tokens):
    return observe_page(object(), tokens_fn=lambda _p: tokens)


def test_the_labelled_field_wins_when_the_banner_misreads_a_digit():
    # THE LIVE FAILURE: banner 437915913, screen truly 437915918.
    obs = _observe(_details("437915913", "437915918"))
    assert obs.screen == "details"
    assert obs.account == "437915918"      # not the banner's dropped digit


def test_agreement_is_unchanged():
    obs = _observe(_details("437915918", "437915918"))
    assert obs.account == "437915918"


def test_banner_alone_still_reads_when_the_labelled_field_does_not():
    # 37 of 80 frames. Removing the banner read would lose them entirely.
    obs = _observe(_details("437915918", None))
    assert obs.account == "437915918"


def test_no_account_anywhere_is_not_an_error():
    toks = [Tok("Customer", 60, 144), Tok("search", 130, 144)]
    obs = _observe(toks)
    assert obs.account is None            # a valid observation, caller decides
