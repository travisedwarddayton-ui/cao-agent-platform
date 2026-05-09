"""Email→deposit coherence check (strict-zero variance gate).

The invariant: ``deposited_amount - email_amount == 0``.

Carlos's manual workflow (memo 20260318 113605:17, 2026-04-22 demo): the
email says $X, the operator types $X into IWCS, the customer's wallet
moves by $X. Three layers of equality. Any non-zero divergence is a
defect — the audit trail's job is to refuse rather than smooth over.

This module is the post-deposit gate. The orchestrator calls it AFTER
the vision agent reports balance_after, and BEFORE recording the row
as 'executed'. A coherence failure flips the row to 'failed' with the
delta and a clear reason. The deposit may have actually posted (the
money moved); recording it as 'failed' tells operations that
reconciliation is required, not that the deposit didn't happen.

Pure function — no I/O, no global state. Tested as such.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional


# IWCS deals in cents. Floats can introduce sub-cent error (0.1 + 0.2
# != 0.3 in IEEE-754); anything tighter than half a cent is float
# noise, not a real divergence.
COHERENCE_TOLERANCE_USD = 0.005


@dataclass(frozen=True)
class CoherenceResult:
    """Outcome of a coherence check.

    ``ok`` is True iff the deposit matches the email within tolerance.
    ``delta`` is ``deposited_amount - email_amount`` (signed; positive
    = over-credit, negative = short). ``reason`` is a self-contained
    operator-readable string when ``ok`` is False, ``None`` on success.
    """
    ok:      bool
    delta:   float
    reason:  Optional[str]


def _validate_amount(name: str, value: object) -> float:
    """Coerce-or-raise. Sub-cent precision is fine; sign / NaN / inf
    are not. Raising rather than returning a CoherenceResult so the
    caller can't accidentally swallow a programming error."""
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        # bool is an int subclass — exclude it so True/False can't slip through
        raise TypeError(f"{name} must be a number, got {type(value).__name__}")
    f = float(value)
    if math.isnan(f) or math.isinf(f):
        raise ValueError(f"{name} must be finite, got {value!r}")
    return f


def check_amount_coherence(
    *,
    email_amount:     float,
    deposited_amount: float,
) -> CoherenceResult:
    """Enforce ``deposited_amount - email_amount == 0``.

    Args:
        email_amount: USD value extracted from the deposit email — the
            customer's stated intent. Must be a finite positive number.
        deposited_amount: USD value the IWCS wallet actually moved by
            (``balance_after - balance_before``). Must be a finite
            positive number.

    Returns:
        ``CoherenceResult(ok=True, delta=0, reason=None)`` on success.
        ``CoherenceResult(ok=False, delta=Δ, reason="...")`` on any
        divergence ≥ $0.01 or on non-positive amounts.

    Raises:
        TypeError / ValueError on non-numeric / NaN / inf inputs. The
        coherence check assumes upstream parsing already happened —
        if a non-number gets here, the caller has a bug worth crashing
        loudly rather than silently failing-closed.
    """
    e = _validate_amount("email_amount",     email_amount)
    d = _validate_amount("deposited_amount", deposited_amount)
    delta = round(d - e, 4)  # round to defeat float drift while keeping cents

    # Strict-zero gate: positive amounts only. The email parser already
    # rejects ≤ 0; this is belt-and-suspenders.
    if e <= 0:
        return CoherenceResult(
            ok=False,
            delta=delta,
            reason=(
                f"coherence: email_amount must be positive, got ${e:.2f} — "
                f"refusing deposit (zero / negative deposits are not valid)"
            ),
        )
    if d <= 0:
        return CoherenceResult(
            ok=False,
            delta=delta,
            reason=(
                f"coherence: deposited_amount must be positive, got ${d:.2f} — "
                f"refusing to record a non-positive deposit"
            ),
        )

    if abs(delta) < COHERENCE_TOLERANCE_USD:
        return CoherenceResult(ok=True, delta=0.0, reason=None)

    # Real divergence. Build a self-contained, operator-readable reason
    # that does not require cross-referencing other fields.
    abs_delta = round(abs(delta), 2)
    direction = "over-credit" if delta > 0 else "short-credit"
    return CoherenceResult(
        ok=False,
        delta=delta,
        reason=(
            f"coherence: email said ${e:.2f}, IWCS moved ${d:.2f} — "
            f"{direction} of ${abs_delta:.2f}. Books do not close — "
            f"manual reconciliation required."
        ),
    )
