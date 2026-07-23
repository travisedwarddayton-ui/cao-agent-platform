"""CHECK -> UPDATE -> VALIDATE -> CONFIRM double-post guard.

This is the *logic* of the flow, expressed as pure orchestration over two injected
stores (a durable claim store and the IWCS ledger). It is deliberately decoupled
from the flaky Citrix RPA so the anti-double-post LOGIC can be proven
deterministically. The live RPA nodes (recordAuditPending claim,
type_external_ref, click_adjust_account, read_confirmation, validate_posted_once,
completeAudit) call into exactly these steps.

Why a peek is not enough, and why this is:
  - CHECK is an ATOMIC CLAIM (check-and-set on a unique key), NOT a read. A
    replay or a second concurrent run cannot claim the same key, so it never
    reaches the post. Our own double becomes impossible by construction.
  - UPDATE writes our own unique marker (ext_reference) INTO IWCS.
  - VALIDATE reads that EXACT marker back and counts it — 1 is correct, >=2 is a
    double we auto-reverse, 0 means the post never landed. Deterministic; it does
    not infer from "is there a $X somewhere".
  - CONFIRM reconciles net IWCS deposits against the email requests.
"""
from __future__ import annotations

from typing import Callable, Iterable, Protocol


class ClaimStore(Protocol):
    def claim(self, key: str) -> bool: ...          # atomic insert-if-absent; True iff WE won it
    def record_executed(self, key: str, journal_ref: str) -> None: ...
    def settle(self, key: str, journal_ref: str) -> None: ...
    def release(self, key: str) -> None: ...        # nothing posted -> free the claim for a corrected retry


class IwcsLedger(Protocol):
    def post(self, *, customer: str, amount_cents: int, ext_reference: str) -> str: ...   # returns journal ref
    def count_by_ext_reference(self, customer: str, ext_reference: str) -> int: ...
    def reverse_extras(self, customer: str, ext_reference: str, keep: int = 1) -> int: ...
    def net_deposits_cents(self, customer: str) -> int: ...


def run_deposit_flow(*, payment_key: str, ext_reference: str, amount_cents: int,
                     customer: str, claim_store: ClaimStore, iwcs: IwcsLedger,
                     email_total_cents: int,
                     employee_post_present: Callable[[], bool] = lambda: False) -> dict:
    """Run one deposit through CHECK->UPDATE->VALIDATE->CONFIRM. Returns a verdict
    dict with `outcome` and `phase`. Posts to IWCS AT MOST once, and only after
    winning the atomic claim."""

    # ── CHECK — atomic claim (NOT a peek). Loser never posts. ──
    if not claim_store.claim(payment_key):
        return {"outcome": "blocked", "phase": "check",
                "reason": f"payment key {payment_key} already claimed (replay/concurrent) — refusing to post"}

    # Secondary check: an EMPLOYEE may have posted the same deposit manually. The
    # RPA can't prevent that race, so conservative-hold for human review.
    if employee_post_present():
        claim_store.release(payment_key)
        return {"outcome": "needs_review", "phase": "check",
                "reason": "a manual/employee credit for this deposit already exists — holding"}

    try:
        # ── UPDATE — post carrying OUR marker; record executed durably ──
        journal_ref = iwcs.post(customer=customer, amount_cents=amount_cents,
                                ext_reference=ext_reference)
        claim_store.record_executed(payment_key, journal_ref)

        # ── VALIDATE — read back OUR exact marker; count must be 1 ──
        n = iwcs.count_by_ext_reference(customer, ext_reference)
        if n == 0:
            return {"outcome": "failed", "phase": "validate",
                    "reason": "post did not land (0 rows for our ext_reference)",
                    "journal_ref": journal_ref}
        if n >= 2:
            reversed_ = iwcs.reverse_extras(customer, ext_reference, keep=1)
            return {"outcome": "reversed_double", "phase": "validate",
                    "reason": f"{n} rows for our ext_reference — auto-reversed {reversed_} extra",
                    "journal_ref": journal_ref}

        # ── CONFIRM — net reconciliation against the email requests ──
        net = iwcs.net_deposits_cents(customer)
        if net != email_total_cents:
            return {"outcome": "needs_review", "phase": "confirm",
                    "reason": f"net IWCS ${net/100:.2f} != emails ${email_total_cents/100:.2f}",
                    "journal_ref": journal_ref}
        claim_store.settle(payment_key, journal_ref)
        return {"outcome": "confirmed", "phase": "confirm", "journal_ref": journal_ref}
    except Exception:
        # Nothing durably settled -> free the claim so a corrected retry can run.
        claim_store.release(payment_key)
        raise
