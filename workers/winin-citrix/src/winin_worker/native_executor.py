"""Native (deterministic LangGraph) execution behind the worker HTTP contract.

Phase decision (2026-07-04): the email→deposit execute path drives the
deterministic native RPA — `access_subgraph` (warm session on :99) +
`deposit_subgraph` + `voucher_subgraph` over wfica/xdotool — NOT the vision +
Playwright-HTML5 path. `/deposit` already invokes `deposit_subgraph` inline;
this module is the same wiring for the remaining execute leg, `/voucher`, so
both writes go through the proven native subgraphs.

Why a separate module (not inline in http_server): http_server imports the
vision stack (`vision_agent` → anthropic), so anything that imports it can't be
unit-tested without those heavy deps. This module is IMPORT-LIGHT — it pulls
only `voucher_subgraph` (stdlib + lazy langgraph) — so the mapping logic
(request → VoucherState → response) is exercised offline with a fake compiled
graph and a fake page. No VPN, no display, no anthropic.

Contract-preserving: the returned dict has exactly the `VoucherResponse` fields,
so `http_server` builds the response model unchanged and the TS
`iwcs-driver-citrix.ts` sees the same wire shape.
"""

from __future__ import annotations

import logging
from typing import Any, Optional

# Import-light: voucher_subgraph's module top is stdlib-only (langgraph is
# imported lazily inside build_voucher_graph), so this import pulls no heavy deps.
from .voucher_subgraph import VOUCHER_TYPE, build_voucher_graph

log = logging.getLogger(__name__)

# Fields the caller (http_server VoucherResponse) expects back. Kept explicit so
# a drift test can assert the mapping stays 1:1 with the HTTP contract without
# importing http_server (and its anthropic dependency).
VOUCHER_RESPONSE_FIELDS = (
    "phone", "voucher_type", "amount", "submitted",
    "confirmation_text", "evidence_path", "error",
)

# Compiled voucher graph, built lazily on first real use (production path).
# Tests inject `graph=` and never trigger the build, so langgraph isn't needed
# to run them.
_VOUCHER_GRAPH: Any = None


def _voucher_graph() -> Any:
    global _VOUCHER_GRAPH
    if _VOUCHER_GRAPH is None:
        _VOUCHER_GRAPH = build_voucher_graph()
    return _VOUCHER_GRAPH


def _fail(phone: str, voucher_type: str, amount: float, error: str) -> dict:
    return {
        "phone": phone,
        "voucher_type": voucher_type,
        "amount": float(amount),
        "submitted": False,
        "confirmation_text": None,
        "evidence_path": None,
        "error": error,
    }


def run_voucher_native(
    *,
    phone: str,
    voucher_type: str,
    amount: float,
    page: Any,
    description: str = "",
    note: Optional[str] = None,
    customer_name: Optional[str] = None,
    is_first_deposit: bool = True,
    idempotency_key: Optional[str] = None,
    graph: Any = None,
) -> dict:
    """Issue the first-time-deposit voucher via `voucher_subgraph` on the warm
    :99 session. Returns a dict with exactly the VoucherResponse fields.

    Fail-closed:
      * a `voucher_type` that isn't the exact grounded FTDM literal is refused
        without touching IWCS (never issue a voucher of the wrong type);
      * a subgraph error / crash surfaces in `error` with `submitted=False`;
      * `is_first_deposit=False` makes the subgraph skip cleanly (no clicks) —
        a no-op success, `submitted=False`, `error=None`.

    `is_first_deposit` defaults True because the endpoint is only called after a
    posted first deposit (the TS deposit-graph gates it); passing it keeps the
    subgraph's own first-deposit gate meaningful as defense in depth.

    The customer must already be in IWCS context from the prior /deposit on this
    warm session (voucher_subgraph does not search by phone)."""
    vt = (voucher_type or "").strip()
    if vt and vt != VOUCHER_TYPE:
        return _fail(
            phone, voucher_type, amount,
            f"voucher_type {voucher_type!r} != expected {VOUCHER_TYPE!r} — "
            f"refusing (fail-closed; will not issue a wrong-type voucher)",
        )

    g = graph if graph is not None else _voucher_graph()
    state = {
        "phone":            phone,
        "customer_name":    customer_name,
        # TS already caps to min(deposit,250); voucher_subgraph re-applies
        # min(., 250) which is idempotent on an already-capped value.
        "deposit_amount":   float(amount),
        "is_first_deposit": bool(is_first_deposit),
        "note":             note,
        "idempotency_key":  idempotency_key,
        "page":             page,
        "submitted":        False,
        "skipped":          False,
        "error":            None,
    }

    try:
        final = dict(g.invoke(state))
    except Exception as err:  # subgraph crashed mid-flight — IWCS state unknown
        log.exception("voucher: subgraph crashed for phone=%s", phone)
        return _fail(
            phone, voucher_type, amount,
            f"voucher subgraph crashed mid-flight: {err} — verify IWCS state before retry",
        )

    shots = final.get("screenshots") or []
    return {
        "phone":             phone,
        "voucher_type":      voucher_type or VOUCHER_TYPE,
        # The amount actually issued (post-cap), not merely the requested one.
        "amount":            float(final.get("voucher_amount", amount)),
        "submitted":         bool(final.get("submitted")),
        "confirmation_text": final.get("confirmation_text"),
        "evidence_path":     shots[-1] if shots else None,
        "error":             final.get("error"),
    }
