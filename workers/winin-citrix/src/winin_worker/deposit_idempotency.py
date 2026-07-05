"""Executor-local idempotency for the sidecar's /deposit — the one genuinely-additive
money-safety concern the Python worker owns.

The TS deposit-graph is the orchestrator; it computes a deterministic idempotency_key
(idempotency.ts) and owns the (source, ref) dedup + audit. But the SIDECAR executes the
single irreversible step (drive IWCS Adjust-account), reached over a network/process
boundary — and a money-moving executor must not blindly trust its caller. If the TS
/deposit call is dispatched and the response is lost (container restart, network blip),
TS retries the SAME key; without a local guard the sidecar re-drives IWCS → double credit.
(idempotency.ts calls this exact durability case out; the DepositRequest doc marks it
"Phase B (/find-deposit)".)

This is defense-in-depth AT THE EXECUTOR, not a second orchestrator:

  claim()  — before touching IWCS, atomically CLAIM the key in the durable executor
             ledger. A committed key → echo the prior outcome, do NOT re-drive. A pending
             key → a prior call is in-flight or crashed mid-execute → refuse (verify, do
             not blind-retry). A key already used for a DIFFERENT (customer, amount) →
             collision → refuse. Lost the atomic insert race → refuse.
  settle() — after the deposit subgraph runs, resolve the claim: a verified success is
             PROMOTED to committed (with the ledger_ref); a clean no-op (nothing moved) is
             RELEASED so a corrected retry works; a submitted-but-unverified / drift /
             crash keeps the claim PENDING (money may have moved — never auto-retry).

Pure + store-injected: no FastAPI, no Xvfb — unit-tested directly, dry-run friendly.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Optional

from .posting_ledger import (
    STATUS_COMMITTED,
    STATUS_PENDING,
    LedgerEntry,
    _to_cents,
    now_epoch,
)

# claim() outcomes
PROCEED = "proceed"        # key claimed — caller may execute the deposit
DUPLICATE = "duplicate"    # key already committed — echo prior outcome, do NOT execute
IN_FLIGHT = "in_flight"    # key pending from a prior call — refuse, verify externally
COLLISION = "collision"    # key reused for a different (customer, amount) — refuse
CONCURRENT = "concurrent"  # lost the atomic claim race — refuse
STORE_ERROR = "store_error"  # ledger unreadable/unwritable — refuse (fail closed)

# settle() actions
PROMOTED = "promoted"      # verified success → committed
RELEASED = "released"      # clean no-op → claim freed for retry
KEPT_PENDING = "kept_pending"  # unverified / drift / crash → claim held (verify first)
NO_KEY = "no_key"          # nothing to settle


@dataclass(frozen=True)
class ClaimResult:
    outcome:    str
    ledger_ref: Optional[str] = None
    amount:     Optional[float] = None
    message:    str = ""

    @property
    def may_execute(self) -> bool:
        return self.outcome == PROCEED


def claim(ledger: Any, key: Optional[str], phone: str, amount: float) -> ClaimResult:
    """Atomically claim ``key`` before an irreversible deposit. Fail-closed on any doubt.
    ``key`` empty/None → PROCEED (no key to dedup on; the caller decides policy)."""
    k = (key or "").strip()
    if not k:
        return ClaimResult(PROCEED, message="no idempotency_key — nothing to dedup")
    try:
        cur_cents = _to_cents(amount)
    except (TypeError, ValueError):
        return ClaimResult(STORE_ERROR, message=f"invalid amount {amount!r}")

    try:
        prior = ledger.find_by_key(k)
    except Exception as err:   # store unreadable → cannot prove non-duplicate
        return ClaimResult(STORE_ERROR, message=f"idempotency store unreadable ({err})")

    if prior is not None:
        # Collision: same key, different real-world deposit. Never echo a wrong outcome.
        if prior.customer_id != str(phone) or prior.amount_cents != cur_cents:
            return ClaimResult(
                COLLISION,
                message=(f"key {k} already used for a DIFFERENT deposit "
                         f"(prior {prior.customer_id}/{prior.amount_cents}c vs "
                         f"{phone}/{cur_cents}c)"))
        if prior.status == STATUS_COMMITTED:
            return ClaimResult(DUPLICATE, ledger_ref=prior.ledger_ref,
                               amount=prior.amount_cents / 100.0,
                               message=f"key {k} already executed as {prior.ledger_ref}")
        return ClaimResult(
            IN_FLIGHT, ledger_ref=prior.ledger_ref, amount=prior.amount_cents / 100.0,
            message=f"key {k} has a PENDING prior attempt — verify IWCS state, do not retry blindly")

    # No prior — claim it atomically. A lost race (another call inserted in the window)
    # returns False (INSERT-OR-IGNORE) → we did not win → refuse to double-execute.
    try:
        won = ledger.record(LedgerEntry.make(
            idempotency_key=k, customer_id=str(phone), amount=amount,
            ts=now_epoch(), status=STATUS_PENDING))
    except Exception as err:
        return ClaimResult(STORE_ERROR, message=f"idempotency claim write failed ({err})")
    if not won:
        return ClaimResult(CONCURRENT,
                           message=f"key {k} claimed by a concurrent /deposit — not double-executing")
    return ClaimResult(PROCEED, message=f"claimed key {k}")


def settle(ledger: Any, key: Optional[str], *, submitted: bool, error: Optional[str],
           ledger_ref: Optional[str], crashed: bool = False) -> str:
    """Resolve the claim after the deposit subgraph ran. Only call this for a run that
    actually CLAIMED (i.e. claim() returned PROCEED).

    - crashed (subgraph raised, IWCS state unknown)      → KEEP pending (money may have moved)
    - submitted & no error (verified success)            → PROMOTE to committed
    - submitted & error (unverified / drift)             → KEEP pending (verify; never auto-retry)
    - not submitted (clean no-op, nothing moved)         → RELEASE for a corrected retry
    """
    k = (key or "").strip()
    if not k:
        return NO_KEY
    if crashed:
        return KEPT_PENDING
    if submitted and not error:
        ledger.promote(k, ledger_ref=ledger_ref)
        return PROMOTED
    if submitted and error:
        return KEPT_PENDING
    ledger.release_pending(k)
    return RELEASED
