"""Classify orphaned executor claims for reconciliation — read-only, money-safe.

A PENDING row in the posting ledger means ``deposit_idempotency.claim()`` ran but
``settle()`` never did: the sidecar (or its host) crashed between claiming the key and
driving/verifying IWCS, or a submitted-but-unverified deposit was deliberately KEPT pending.
Such a claim fail-closes re-execution of its key (a later /deposit sees IN_FLIGHT and
refuses), which is safe — but if nobody re-approves that deposit, the claim sits forever and
these accrete silently.

This module ENUMERATES + AGE-CLASSIFIES those claims so a reconcile pass (or an operator)
can see them. It deliberately does NOT promote or release anything: resolving an orphan
requires reading IWCS-side truth (did the money actually move?), which only the
supervised / VPN path can do. Auto-resolving on age alone would be a money bug either way —
releasing a claim whose IWCS write DID land frees the key for a second credit; promoting one
whose write never landed fabricates a credit that isn't there. So the contract is strict:
classify and surface; never mutate.

Pure functions over ``LedgerEntry`` values — no I/O, no clock (``now`` is injected), so this
is unit-tested directly.
"""
from __future__ import annotations

from typing import Any, Iterable

# Severity buckets — an age heuristic ONLY, never a resolution decision.
FRESH = "fresh"   # younger than the in-flight ceiling → a deposit may still be legitimately running
STALE = "stale"   # older than the ceiling → almost certainly orphaned; needs an IWCS reconcile

# A deposit's whole /deposit round-trip (verify → adjust-balance → form → submit →
# balance re-read) can legitimately take several minutes on a warm session. Default the
# in-flight ceiling well past that so we never flag a still-running deposit as orphaned.
DEFAULT_STALE_AFTER_S = 900.0   # 15 minutes


def classify(entries: Iterable[Any], now: float,
             stale_after_s: float = DEFAULT_STALE_AFTER_S) -> list[dict]:
    """Age-classify pending claims, stalest first.

    ``entries`` are PENDING ``LedgerEntry`` values (e.g. from
    ``PostingLedger.list_pending()``); ``now`` is epoch seconds (injected, not read here so
    tests are deterministic). Returns one plain dict per claim — never a mutation — with the
    identity, amount, age, and a FRESH/STALE severity. STALE claims are the ones a reconcile
    pass should verify against IWCS Balance history and then promote/release; FRESH ones are
    left alone (a deposit may still be in flight).
    """
    out: list[dict] = []
    for e in entries:
        age = now - float(e.ts)
        out.append({
            "idempotency_key": e.idempotency_key,
            "customer_id":     e.customer_id,
            "amount_cents":    e.amount_cents,
            "ts":              float(e.ts),
            "age_s":           age,
            "severity":        STALE if age >= stale_after_s else FRESH,
        })
    out.sort(key=lambda r: r["age_s"], reverse=True)
    return out


def stale_only(entries: Iterable[Any], now: float,
               stale_after_s: float = DEFAULT_STALE_AFTER_S) -> list[dict]:
    """Just the STALE claims — the reconcile pass's work-list of probable orphans."""
    return [r for r in classify(entries, now, stale_after_s) if r["severity"] == STALE]
