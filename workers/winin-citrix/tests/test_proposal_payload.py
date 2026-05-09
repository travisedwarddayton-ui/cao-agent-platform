"""Tests for orchestrator._proposal_payload (D-005).

The proposal payload that the worker POSTs to CAO must carry a
``defaultReason`` field on the extracted block — this is what the
ledger UI prefills the editable Note input from. Without it the UI
falls back to the legacy "<customerName> M/D/YYYY h:MM AM" format that
predates the canonical-workflow doc.

These tests mirror the contract the TS server expects, NOT the human-
in-the-loop semantics. Whatever Carlos types as the final approvedNote
is what reaches IWCS — defaultReason is the prefill, not the post.
"""
from __future__ import annotations

from winin_worker.email_parser    import ExtractedDeposit
from winin_worker.citrix_client   import WalletRecord
from winin_worker.orchestrator    import _proposal_payload


def _extracted(**overrides) -> ExtractedDeposit:
    base = dict(
        email_id         = "em-0042",
        customer_name    = "Yamil Moreira",
        phone            = "7873476976",
        amount           = 130.00,
        promo_code       = None,
        is_first_deposit = False,
        raw_message      = "",
        source           = "ATH Movil",
    )
    base.update(overrides)
    return ExtractedDeposit(**base)


def _wallet(**overrides) -> WalletRecord:
    base = dict(phone="7873476976", customer="Yamil Moreira", balance=0.0)
    base.update(overrides)
    return WalletRecord(**base)


def _email(**overrides) -> dict:
    base = {
        "id":         "em-0042",
        "from":       "deposits@athmovil",
        "subject":    "Recibiste un pago",
        # 8:21am PR == 12:21 UTC. The canonical example anchor.
        "receivedAt": "2026-04-22T12:21:00+00:00",
    }
    base.update(overrides)
    return base


# ─── defaultReason wiring ───────────────────────────────────────────────────

def test_default_reason_matches_canonical_format() -> None:
    """The exact golden string from `project_winin_workflow_canonical.md`.
    The orchestrator must produce it from extracted.source + receivedAt +
    cfg.operator_nickname — no other inputs."""
    payload = _proposal_payload(
        email             = _email(),
        extracted         = _extracted(),
        wallet            = _wallet(),
        screenshots       = [],
        operator_nickname = "Dev",
    )
    assert payload["extracted"]["defaultReason"] == "ATH Movil 4/22/2026 821am Dev"


def test_nickname_propagates_into_default_reason() -> None:
    """When Carlos eventually assigns a real nickname, it flows through
    via cfg.operator_nickname → _proposal_payload kwarg → canonical Reason."""
    payload = _proposal_payload(
        email             = _email(),
        extracted         = _extracted(),
        wallet            = _wallet(),
        screenshots       = [],
        operator_nickname = "A.Movil",
    )
    assert payload["extracted"]["defaultReason"].endswith(" A.Movil")


def test_source_propagates_into_default_reason() -> None:
    """A future Cash App parser branch sets extracted.source='Cash App';
    the canonical Reason picks that up unchanged."""
    payload = _proposal_payload(
        email             = _email(),
        extracted         = _extracted(source="Cash App"),
        wallet            = _wallet(),
        screenshots       = [],
        operator_nickname = "Dev",
    )
    assert payload["extracted"]["defaultReason"].startswith("Cash App ")


def test_received_at_z_suffix_is_accepted() -> None:
    """Gmail commonly returns timestamps with a trailing 'Z' instead of
    '+00:00'. Both must produce the same canonical Reason."""
    payload = _proposal_payload(
        email             = _email(receivedAt="2026-04-22T12:21:00Z"),
        extracted         = _extracted(),
        wallet            = _wallet(),
        screenshots       = [],
        operator_nickname = "Dev",
    )
    assert payload["extracted"]["defaultReason"] == "ATH Movil 4/22/2026 821am Dev"


def test_existing_extracted_fields_unchanged() -> None:
    """Adding defaultReason must not disturb the fields the server already
    consumes. Regression guard: customerName, phone, amount, promoCode,
    isFirstDeposit, rawMessage, source all flow through verbatim."""
    payload = _proposal_payload(
        email             = _email(),
        extracted         = _extracted(promo_code="FTDM2026", is_first_deposit=True),
        wallet            = _wallet(),
        screenshots       = [],
        operator_nickname = "Dev",
    )
    ex = payload["extracted"]
    assert ex["customerName"]    == "Yamil Moreira"
    assert ex["phone"]           == "7873476976"
    assert ex["amount"]          == 130.00
    assert ex["promoCode"]       == "FTDM2026"
    assert ex["isFirstDeposit"]  is True
    assert ex["source"]          == "ATH Movil"
    assert "defaultReason" in ex
