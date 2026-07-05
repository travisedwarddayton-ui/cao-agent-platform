"""Deterministic AML / velocity preflight subgraph — B1 money-safety gate.

Runs BETWEEN customer-match and the money-moving deposit leg. It answers one question
with a hard yes/no: *is this deposit within policy?* If not — or if the policy cannot be
evaluated — it fails closed and the deposit never fires. A blocked deposit is a safe
non-event; an un-limited money move is not.

Grounded, not guessed
=====================
The caps are a **general** policy (per-transaction / daily-total / daily-count /
structuring), read from config/env and applied to ANY customer — no per-customer
hardcoded thresholds (NO-OVERFITTING). The customer's recent history comes from the
durable ``posting_ledger`` (what THIS automation has committed), not from a screen read,
so the preflight needs no live console.

Living quality gates (each a node; fail-closed; no LLM)
------------------------------------------------------
  verify_compliance_inputs  entry gate — amount>0, customer identity, idempotency_key
  check_per_transaction_cap single-post ceiling
  load_customer_history     durable window read (fail closed if the store is unreachable)
  check_velocity_limits     rolling daily total + count ceilings (prior + this one)
  check_structuring         many near-cap posts in a short window → smurfing pattern
  approve                   positive assertion: approved=True (nothing else sets it)

The gate NEVER moves money; on any doubt it withholds approval. The orchestrator turns a
withheld approval into a skip-deposit → teardown, and records the reason for audit.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any, Optional, TypedDict

from .posting_ledger import STATUS_COMMITTED, now_epoch

log = logging.getLogger(__name__)

_DAY = 86_400.0


def _env_money(name: str, default: float) -> float:
    raw = os.environ.get(name)
    try:
        return float(raw) if raw not in (None, "") else default
    except ValueError:
        log.warning("compliance: bad %s=%r — using default %s", name, raw, default)
        return default


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    try:
        return int(raw) if raw not in (None, "") else default
    except ValueError:
        log.warning("compliance: bad %s=%r — using default %s", name, raw, default)
        return default


@dataclass(frozen=True)
class VelocityPolicy:
    """General deposit caps. Money fields are DOLLARS here; compared in cents internally.
    Defaults are deliberately conservative and env-overridable — NOT customer-specific."""
    per_txn_max:        float = 2_500.0   # single deposit ceiling
    daily_total_max:    float = 5_000.0   # rolling 24h sum ceiling (incl. this post)
    daily_count_max:    int = 10          # rolling 24h count ceiling (incl. this post)
    window_seconds:     float = _DAY      # the rolling window
    # structuring: N deposits each >= this fraction of per_txn_max within the short window
    structuring_window_seconds: float = 3_600.0
    structuring_near_cap_frac:  float = 0.8
    structuring_min_count:      int = 3

    @classmethod
    def from_env(cls) -> "VelocityPolicy":
        return cls(
            per_txn_max=_env_money("WININ_AML_PER_TXN_MAX", cls.per_txn_max),
            daily_total_max=_env_money("WININ_AML_DAILY_TOTAL_MAX", cls.daily_total_max),
            daily_count_max=_env_int("WININ_AML_DAILY_COUNT_MAX", cls.daily_count_max),
            window_seconds=_env_money("WININ_AML_WINDOW_SECONDS", cls.window_seconds),
            structuring_window_seconds=_env_money(
                "WININ_AML_STRUCT_WINDOW_SECONDS", cls.structuring_window_seconds),
            structuring_near_cap_frac=_env_money(
                "WININ_AML_STRUCT_NEAR_CAP_FRAC", cls.structuring_near_cap_frac),
            structuring_min_count=_env_int(
                "WININ_AML_STRUCT_MIN_COUNT", cls.structuring_min_count),
        )

    def cents(self, dollars: float) -> int:
        return int(float(dollars) * 100 + 0.5)


class ComplianceState(TypedDict, total=False):
    # ── Inputs ──
    customer_id:     Optional[str]     # phone (preferred) — stable per-customer key
    customer_name:   Optional[str]
    phone:           Optional[str]
    amount:          float
    value_date:      Optional[str]
    idempotency_key: Optional[str]
    policy:          Any               # VelocityPolicy; default from env when absent
    ledger:          Any               # injected PostingLedger; prod uses get_ledger()
    now:             Optional[float]   # injected epoch for deterministic tests

    # ── Derived ──
    prior_total_cents: Optional[int]
    prior_count:       Optional[int]
    amount_cents:      Optional[int]

    # ── Terminal markers ──
    approved:        bool
    block_reason:    Optional[str]
    error:           Optional[str]


class ComplianceError(Exception):
    """Local compliance-store failure (import-light; node-testable without a display)."""


def _policy(state: ComplianceState) -> VelocityPolicy:
    p = state.get("policy")
    return p if isinstance(p, VelocityPolicy) else VelocityPolicy.from_env()


def _now(state: ComplianceState) -> float:
    n = state.get("now")
    return float(n) if isinstance(n, (int, float)) else now_epoch()


def _customer_id(state: ComplianceState) -> Optional[str]:
    cid = state.get("customer_id") or state.get("phone") or state.get("customer_name")
    return str(cid).strip() if cid else None


def _ledger(state: ComplianceState):
    lg = state.get("ledger")
    if lg is not None:
        return lg
    from .posting_ledger import get_ledger
    return get_ledger()


def _block(state: ComplianceState, reason: str) -> ComplianceState:
    """Withhold approval with an audit reason. approved stays False."""
    state["approved"] = False
    state["block_reason"] = reason
    state["error"] = f"compliance: {reason}"
    return state


# ─── Nodes (living gates) ─────────────────────────────────────────────────────


def verify_compliance_inputs(state: ComplianceState) -> ComplianceState:
    """ENTRY GATE. Cannot evaluate policy without an amount, a customer identity to
    scope history, and an idempotency_key to make the downstream post de-duplicable."""
    state.setdefault("approved", False)
    amt = state.get("amount")
    if not (isinstance(amt, (int, float)) and not isinstance(amt, bool) and amt > 0):
        return _block(state, f"invalid amount {amt!r} — nothing to authorise")
    if not _customer_id(state):
        return _block(state, "no customer identity to scope velocity history")
    if not (state.get("idempotency_key") or "").strip():
        return _block(state, "missing idempotency_key — refusing an un-deduplicable deposit")
    state["amount_cents"] = _policy(state).cents(amt)
    return state


def check_per_transaction_cap(state: ComplianceState) -> ComplianceState:
    if state.get("error"):
        return state
    p = _policy(state)
    if state["amount_cents"] > p.cents(p.per_txn_max):
        return _block(
            state,
            f"amount {state['amount']} exceeds per-transaction cap {p.per_txn_max}",
        )
    return state


def load_customer_history(state: ComplianceState) -> ComplianceState:
    """Durable window read. FAIL CLOSED if the store cannot be read — an unknowable
    history means we cannot prove the deposit is within limits, so we do not proceed."""
    if state.get("error"):
        return state
    p = _policy(state)
    cid, now = _customer_id(state), _now(state)
    try:
        total_cents, count = _ledger(state).sum_and_count(
            cid, now - p.window_seconds, STATUS_COMMITTED)
    except Exception as err:  # store down / corrupt → cannot authorise
        log.error("compliance: ledger read failed for %s: %s", cid, err)
        return _block(state, f"velocity history unavailable ({err}) — failing closed")
    state["prior_total_cents"] = int(total_cents)
    state["prior_count"] = int(count)
    return state


def check_velocity_limits(state: ComplianceState) -> ComplianceState:
    """Rolling daily total + count ceilings, INCLUDING the deposit under review."""
    if state.get("error"):
        return state
    p = _policy(state)
    projected_total = state["prior_total_cents"] + state["amount_cents"]
    projected_count = state["prior_count"] + 1
    if projected_total > p.cents(p.daily_total_max):
        return _block(
            state,
            f"daily total would reach {projected_total/100:.2f} "
            f"(prior {state['prior_total_cents']/100:.2f} + {state['amount']}) "
            f"over cap {p.daily_total_max}",
        )
    if projected_count > p.daily_count_max:
        return _block(
            state,
            f"daily deposit count would reach {projected_count} over cap {p.daily_count_max}",
        )
    return state


def check_structuring(state: ComplianceState) -> ComplianceState:
    """Smurfing heuristic: several near-cap deposits packed into a short window is a
    classic structuring signature even when each is individually under the caps. We can
    only see it via the recent history the ledger exposes; if the short-window count of
    near-cap posts (prior + this one) crosses the threshold, block for review."""
    if state.get("error"):
        return state
    p = _policy(state)
    near_cap_cents = int(p.cents(p.per_txn_max) * p.structuring_near_cap_frac)
    if state["amount_cents"] < near_cap_cents:
        return state  # this deposit isn't near-cap → not a structuring contributor
    cid, now = _customer_id(state), _now(state)
    try:
        # reuse sum_and_count over the SHORT window for the count of recent posts;
        # a near-cap short-window burst is the signal (count-based, conservative).
        _, recent_count = _ledger(state).sum_and_count(
            cid, now - p.structuring_window_seconds, STATUS_COMMITTED)
    except Exception as err:
        return _block(state, f"structuring check unavailable ({err}) — failing closed")
    if recent_count + 1 >= p.structuring_min_count:
        return _block(
            state,
            f"possible structuring: {recent_count + 1} near-cap deposits within "
            f"{int(p.structuring_window_seconds)}s — routing to manual review",
        )
    return state


def approve(state: ComplianceState) -> ComplianceState:
    """Positive assertion — the ONLY node that sets approved=True, and only if every
    prior gate left the state clean."""
    if state.get("error"):
        return state
    state["approved"] = True
    state["block_reason"] = None
    log.info("compliance: APPROVED amount=%s customer=%s (prior_total=%s, prior_count=%s)",
             state.get("amount"), _customer_id(state),
             state.get("prior_total_cents"), state.get("prior_count"))
    return state


def build_compliance_graph():
    """Compile the AML preflight subgraph. langgraph imported lazily so node-level unit
    tests never require it."""
    from langgraph.graph import END, StateGraph

    b = StateGraph(ComplianceState)
    order = [
        ("verify_compliance_inputs",  verify_compliance_inputs),   # entry gate
        ("check_per_transaction_cap", check_per_transaction_cap),
        ("load_customer_history",     load_customer_history),
        ("check_velocity_limits",     check_velocity_limits),
        ("check_structuring",         check_structuring),
        ("approve",                   approve),                     # positive assertion
    ]
    for name, fn in order:
        b.add_node(name, fn)
    b.set_entry_point(order[0][0])
    for (a, _), (c, _) in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge(order[-1][0], END)
    return b.compile()
