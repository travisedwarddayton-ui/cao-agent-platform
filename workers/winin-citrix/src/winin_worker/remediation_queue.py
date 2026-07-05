"""Durable remediation queue — B3 partial-failure capture.

Money-moving automation cannot always cleanly succeed or cleanly abort. The dangerous
middle ground is a PARTIAL failure the RPA could not resolve itself:

  * a deposit that LANDED but whose effect we could not confirm and reconcile could not
    recover ("effect UNVERIFIED") — a real credit may exist with no confirmed ledger ref;
  * a confirmed deposit whose posting-ledger write failed — a velocity/dedup integrity
    gap (future checks under-count; a re-run might not be de-duplicable);
  * a balance that moved by the WRONG amount ("balance drift");
  * a first-time voucher that failed after the deposit committed — the customer is owed.

Today those surface only in an ephemeral ``error`` string that evaporates at teardown.
This queue makes them DURABLE and OPERATIONAL: a triage node classifies the terminal
state and enqueues an item for human follow-up. A stuck money-state is captured, never
lost. (This is not an automatic rollback — you cannot silently un-move real money; it is
a durable hand-off to a human, which is the correct posture for a regulated wallet.)

Same store discipline as ``posting_ledger``: SQLite default (idempotent enqueue via a
(idempotency_key, kind) primary key → a retry never piles duplicates), in-memory fake,
injectable, local-only operational state, integer cents for money.
"""
from __future__ import annotations

import logging
import os
import sqlite3
import threading
from dataclasses import dataclass
from typing import Optional, Protocol, runtime_checkable

from .posting_ledger import now_epoch

log = logging.getLogger(__name__)

_DEFAULT_PATH = os.environ.get(
    "WININ_REMEDIATION_PATH",
    os.path.expanduser("~/.local/state/winin-citrix/remediation_queue.sqlite3"),
)

# Severity ordering — highest money-risk first.
SEV_HIGH = "high"       # money may have moved wrong / unconfirmed → verify against wallet NOW
SEV_MEDIUM = "medium"   # committed but our records are inconsistent → repair before next run
SEV_LOW = "low"         # customer owed a follow-up action (e.g. voucher) → fulfil

STATUS_OPEN = "open"
STATUS_RESOLVED = "resolved"


@dataclass(frozen=True)
class RemediationItem:
    """One partial-failure needing human follow-up. Keyed by (idempotency_key, kind) so
    the same condition on a retry is the SAME item, not a new one."""
    idempotency_key: str
    kind:            str            # 'deposit_unverified' | 'balance_drift' | ...
    severity:        str
    ts:              float
    customer_id:     Optional[str] = None
    amount_cents:    Optional[int] = None
    ledger_ref:      Optional[str] = None
    detail:          str = ""
    status:          str = STATUS_OPEN

    @classmethod
    def make(cls, *, idempotency_key, kind, severity, ts, customer_id=None,
             amount=None, ledger_ref=None, detail="") -> "RemediationItem":
        if not (idempotency_key or "").strip():
            raise ValueError("idempotency_key is required")
        if not (kind or "").strip():
            raise ValueError("kind is required")
        cents = None if amount is None else int(float(amount) * 100 + (0.5 if float(amount) >= 0 else -0.5))
        return cls(
            idempotency_key=str(idempotency_key), kind=str(kind), severity=severity,
            ts=float(ts), customer_id=customer_id, amount_cents=cents,
            ledger_ref=ledger_ref, detail=detail,
        )


@runtime_checkable
class RemediationQueue(Protocol):
    def enqueue(self, item: RemediationItem) -> bool:
        """Persist ``item`` idempotently. Returns True if newly enqueued, False if this
        (idempotency_key, kind) was already open (a retry — not a new item)."""
        ...

    def open_items(self) -> list[RemediationItem]:
        """All currently-open items, highest severity first."""
        ...

    def resolve(self, idempotency_key: str, kind: str) -> bool:
        """Mark an item resolved. Returns True if an open item was found and closed."""
        ...


class InMemoryRemediationQueue:
    """Test fake — same semantics as SQLite, no disk."""

    def __init__(self, items: Optional[list[RemediationItem]] = None):
        self._items: dict[tuple[str, str], RemediationItem] = {}
        for it in items or []:
            self._items.setdefault((it.idempotency_key, it.kind), it)

    def enqueue(self, item: RemediationItem) -> bool:
        k = (item.idempotency_key, item.kind)
        if k in self._items and self._items[k].status == STATUS_OPEN:
            return False
        self._items[k] = item
        return True

    def open_items(self) -> list[RemediationItem]:
        rank = {SEV_HIGH: 0, SEV_MEDIUM: 1, SEV_LOW: 2}
        return sorted(
            [it for it in self._items.values() if it.status == STATUS_OPEN],
            key=lambda it: (rank.get(it.severity, 9), it.ts),
        )

    def resolve(self, idempotency_key: str, kind: str) -> bool:
        k = (idempotency_key, kind)
        it = self._items.get(k)
        if it is None or it.status != STATUS_OPEN:
            return False
        self._items[k] = RemediationItem(**{**it.__dict__, "status": STATUS_RESOLVED})
        return True


class SqliteRemediationQueue:
    """Durable default. PRIMARY KEY (idempotency_key, kind) → idempotent enqueue."""

    _DDL = """
        CREATE TABLE IF NOT EXISTS remediation (
            idempotency_key TEXT NOT NULL,
            kind            TEXT NOT NULL,
            severity        TEXT NOT NULL,
            customer_id     TEXT,
            amount_cents    INTEGER,
            ledger_ref      TEXT,
            detail          TEXT NOT NULL DEFAULT '',
            status          TEXT NOT NULL DEFAULT 'open',
            ts              REAL NOT NULL,
            PRIMARY KEY (idempotency_key, kind)
        );
        CREATE INDEX IF NOT EXISTS ix_remediation_status ON remediation (status, severity);
    """

    def __init__(self, path: str = _DEFAULT_PATH):
        self.path = path
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        try:
            self._conn.execute("PRAGMA journal_mode=WAL;")
        except sqlite3.Error:
            pass
        self._conn.execute("PRAGMA synchronous=FULL;")
        self._conn.executescript(self._DDL)
        self._conn.commit()

    def enqueue(self, item: RemediationItem) -> bool:
        with self._lock:
            # Re-open semantics: only insert when no OPEN row exists for this key+kind.
            existing = self._conn.execute(
                "SELECT status FROM remediation WHERE idempotency_key=? AND kind=?",
                (item.idempotency_key, item.kind),
            ).fetchone()
            if existing is not None and existing["status"] == STATUS_OPEN:
                return False
            self._conn.execute(
                "INSERT OR REPLACE INTO remediation "
                "(idempotency_key, kind, severity, customer_id, amount_cents, ledger_ref, "
                " detail, status, ts) VALUES (?,?,?,?,?,?,?,?,?)",
                (item.idempotency_key, item.kind, item.severity, item.customer_id,
                 item.amount_cents, item.ledger_ref, item.detail, STATUS_OPEN, item.ts),
            )
            self._conn.commit()
        log.warning("remediation: enqueued [%s] %s key=%s ref=%s — %s",
                    item.severity, item.kind, item.idempotency_key, item.ledger_ref,
                    item.detail)
        return True

    def open_items(self) -> list[RemediationItem]:
        rows = self._conn.execute(
            "SELECT * FROM remediation WHERE status=? "
            "ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, ts",
            (STATUS_OPEN,),
        ).fetchall()
        return [self._row(r) for r in rows]

    def resolve(self, idempotency_key: str, kind: str) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "UPDATE remediation SET status=? WHERE idempotency_key=? AND kind=? AND status=?",
                (STATUS_RESOLVED, idempotency_key, kind, STATUS_OPEN),
            )
            self._conn.commit()
            return cur.rowcount > 0

    @staticmethod
    def _row(r) -> RemediationItem:
        return RemediationItem(
            idempotency_key=r["idempotency_key"], kind=r["kind"], severity=r["severity"],
            customer_id=r["customer_id"],
            amount_cents=None if r["amount_cents"] is None else int(r["amount_cents"]),
            ledger_ref=r["ledger_ref"], detail=r["detail"], status=r["status"],
            ts=float(r["ts"]),
        )

    def close(self):
        with self._lock:
            self._conn.close()


# ─── Pure classification (offline-testable; no I/O) ───────────────────────────


@dataclass
class _Finding:
    kind: str
    severity: str
    detail: str


def classify_remediation(state: dict, ts: float) -> list[RemediationItem]:
    """Inspect a TERMINAL orchestrator state and return the remediation items its
    money-risk conditions warrant. Pure: no store, no clock (ts injected). Benign
    outcomes — clean success, safe idempotent replay, an abort BEFORE any money moved —
    return []. Every branch is a real, distinct partial-failure."""
    key = (state.get("idempotency_key") or "").strip()
    if not key:
        return []   # cannot key an item; a pre-identity abort has no money risk anyway
    if state.get("deposit_duplicate"):
        return []   # safe replay — a prior run owns the money-state and any follow-up

    dep = state.get("deposit_result") or {}
    # "dispatched" is the crash-safe superset of submitted: the money-moving action was
    # begun even if we never saw it complete (a click that raised, a dead prior run).
    submitted = bool(state.get("deposit_submitted") or dep.get("submitted")
                     or dep.get("submit_dispatched"))
    committed = bool(dep.get("effect_verified")) and submitted
    err = str(state.get("error") or dep.get("error") or "")

    findings: list[_Finding] = []

    if submitted and not committed:
        # The Adjust-account click LANDED but we never confirmed the exact effect and
        # reconcile could not recover it. Highest risk: real money may have moved.
        if "balance drift" in err:
            findings.append(_Finding(
                "balance_drift", SEV_HIGH,
                f"deposit moved the balance by the WRONG amount — {err}"))
        else:
            findings.append(_Finding(
                "deposit_unverified", SEV_HIGH,
                f"deposit landed but effect UNVERIFIED and reconcile did not recover it — {err}"))
    elif committed and not state.get("posting_recorded"):
        # Money confirmed moved, but our durable record failed to write → velocity will
        # under-count and a re-run may not be de-duplicable. Repair the ledger.
        findings.append(_Finding(
            "posting_record_failed", SEV_MEDIUM,
            f"deposit committed (ref={dep.get('ledger_ref')}) but the posting-ledger write "
            "failed — velocity/dedup integrity gap"))

    # Voucher owed: only meaningful once the deposit actually committed.
    vr = state.get("voucher_result") or {}
    if committed and vr.get("error") and not vr.get("skipped"):
        findings.append(_Finding(
            "voucher_failed", SEV_LOW,
            f"first-time voucher failed after a committed deposit — customer owed: {vr.get('error')}"))

    cid = state.get("phone") or state.get("customer_name")
    amount = state.get("amount")
    ref = dep.get("ledger_ref")
    return [
        RemediationItem.make(
            idempotency_key=key, kind=f.kind, severity=f.severity, ts=ts,
            customer_id=cid, amount=amount, ledger_ref=ref, detail=f.detail)
        for f in findings
    ]


_SINGLETON: Optional[SqliteRemediationQueue] = None
_SINGLETON_LOCK = threading.Lock()


def get_queue() -> RemediationQueue:
    global _SINGLETON
    if _SINGLETON is None:
        with _SINGLETON_LOCK:
            if _SINGLETON is None:
                _SINGLETON = SqliteRemediationQueue()
                log.info("remediation_queue: opened durable store at %s", _SINGLETON.path)
    return _SINGLETON
