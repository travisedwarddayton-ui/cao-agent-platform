"""Persistent posting ledger — the RPA's own durable record of money it has moved.

This is the substrate two money-safety gates stand on:

  * **AML / velocity** (compliance_subgraph) — sum a customer's recent committed
    deposits to enforce per-transaction / daily-total / daily-count / structuring
    caps *before* the next post.
  * **Idempotency / dedup** (deposit leg) — refuse to re-post an ``idempotency_key``
    that already committed, returning the prior ``ledger_ref`` instead of a 2nd move.

It is NOT the IWCS wallet (that persistent truth lives in Balance history and is what
``reconcile_subgraph`` reads). This is a *local* side-record of what THIS automation
committed, so a preflight limit/dedup check does not require a live console read.

Design contract
===============
* **Durable + atomic + idempotent.** The default store is SQLite with the
  ``idempotency_key`` as PRIMARY KEY, so ``record`` is INSERT-OR-IGNORE — writing the
  same key twice is a no-op, never a double count. WAL mode → safe concurrent readers.
* **Money as integer cents.** Never float-sum currency; amounts are stored and summed
  as ``amount_cents`` INTEGER to kill drift.
* **Pluggable + injectable.** ``PostingLedger`` is the protocol; ``SqlitePostingLedger``
  is prod, ``InMemoryPostingLedger`` is the test fake. Subgraphs take an injected
  ``ledger`` (mirrors the injected ``reader`` pattern) so they unit-test with no disk.
* **Local-only.** The DB file is on-box operational state (idempotency keys, amounts,
  customer identity) — same private-store convention as ``winin_ui_atlas``; never synced.
* **Scales to 10k+.** Indexed on ``(customer_id, ts)``; window sums are index range scans.
"""
from __future__ import annotations

import logging
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from typing import Optional, Protocol, runtime_checkable

log = logging.getLogger(__name__)

_DEFAULT_PATH = os.environ.get(
    "WININ_LEDGER_PATH",
    os.path.expanduser("~/.local/state/winin-citrix/posting_ledger.sqlite3"),
)

STATUS_COMMITTED = "committed"   # money verified moved (effect_verified / reconciled)
STATUS_PENDING = "pending"       # submitted, effect not yet confirmed (rare; reconcile owns)


def _to_cents(amount) -> int:
    """Currency → integer cents with correct half-up rounding (never float-sum money)."""
    if amount is None:
        raise ValueError("amount is required")
    # round(x*100) alone mis-rounds e.g. 2.675; add a tiny epsilon in the value's sign.
    a = float(amount)
    return int(a * 100 + (0.5 if a >= 0 else -0.5))


@dataclass(frozen=True)
class LedgerEntry:
    """One committed (or pending) money-move this automation performed."""
    idempotency_key: str
    customer_id:     str            # stable per-customer key (phone, else name)
    amount_cents:    int
    ts:              float          # epoch seconds when recorded
    customer_name:   Optional[str] = None
    currency:        str = "USD"
    value_date:      Optional[str] = None
    ledger_ref:      Optional[str] = None
    status:          str = STATUS_COMMITTED

    @classmethod
    def make(cls, *, idempotency_key, customer_id, amount, ts,
             customer_name=None, currency="USD", value_date=None,
             ledger_ref=None, status=STATUS_COMMITTED) -> "LedgerEntry":
        if not (idempotency_key or "").strip():
            raise ValueError("idempotency_key is required")
        if not (customer_id or "").strip():
            raise ValueError("customer_id is required")
        return cls(
            idempotency_key=str(idempotency_key), customer_id=str(customer_id),
            amount_cents=_to_cents(amount), ts=float(ts),
            customer_name=customer_name, currency=currency, value_date=value_date,
            ledger_ref=ledger_ref, status=status,
        )


@runtime_checkable
class PostingLedger(Protocol):
    """Store contract. Both gates depend only on this — never a concrete class."""

    def record(self, entry: LedgerEntry) -> bool:
        """Persist ``entry`` idempotently. Returns True if this key was newly written,
        False if it already existed (a duplicate — the caller MUST treat as done)."""
        ...

    def find_by_key(self, idempotency_key: str) -> Optional[LedgerEntry]:
        """The prior committed/pending entry for this key, or None if never posted."""
        ...

    def sum_and_count(self, customer_id: str, since_ts: float,
                      status: str = STATUS_COMMITTED) -> tuple[int, int]:
        """(total_cents, count) of a customer's entries with ts >= since_ts."""
        ...

    def promote(self, idempotency_key: str, ledger_ref: Optional[str] = None) -> bool:
        """Promote a PENDING intent row to COMMITTED (crash-safe B4). Returns True if a
        pending row was found and promoted, False otherwise (no pending row / already
        committed). Sets ledger_ref when given."""
        ...

    def release_pending(self, idempotency_key: str) -> bool:
        """Delete a PENDING claim (and ONLY a pending one — never a committed row) so a
        clean no-op attempt frees its key for a corrected retry. Returns True if a pending
        row was removed. A committed row is untouched (returns False)."""
        ...

    def list_pending(self, older_than: Optional[float] = None) -> list["LedgerEntry"]:
        """Every PENDING claim (claimed but never settled — the sidecar crashed between
        claim() and settle()), oldest first. When ``older_than`` (epoch seconds) is given,
        only claims with ts <= older_than. Read-only enumeration for orphan reconciliation;
        never mutates."""
        ...


class InMemoryPostingLedger:
    """Test fake — same semantics as SQLite, no disk. Thread-safe enough for tests."""

    def __init__(self, entries: Optional[list[LedgerEntry]] = None):
        self._by_key: dict[str, LedgerEntry] = {}
        for e in entries or []:
            self._by_key.setdefault(e.idempotency_key, e)

    def record(self, entry: LedgerEntry) -> bool:
        if entry.idempotency_key in self._by_key:
            return False
        self._by_key[entry.idempotency_key] = entry
        return True

    def find_by_key(self, idempotency_key: str) -> Optional[LedgerEntry]:
        return self._by_key.get(idempotency_key)

    def sum_and_count(self, customer_id, since_ts, status=STATUS_COMMITTED):
        rows = [e for e in self._by_key.values()
                if e.customer_id == customer_id and e.ts >= since_ts and e.status == status]
        return sum(e.amount_cents for e in rows), len(rows)

    def promote(self, idempotency_key, ledger_ref=None):
        e = self._by_key.get(idempotency_key)
        if e is None or e.status != STATUS_PENDING:
            return False
        self._by_key[idempotency_key] = LedgerEntry(**{
            **e.__dict__, "status": STATUS_COMMITTED,
            "ledger_ref": ledger_ref if ledger_ref is not None else e.ledger_ref,
        })
        return True

    def release_pending(self, idempotency_key):
        e = self._by_key.get(idempotency_key)
        if e is None or e.status != STATUS_PENDING:
            return False
        del self._by_key[idempotency_key]
        return True

    def list_pending(self, older_than=None):
        rows = [e for e in self._by_key.values() if e.status == STATUS_PENDING]
        if older_than is not None:
            rows = [e for e in rows if e.ts <= older_than]
        return sorted(rows, key=lambda e: e.ts)


class SqlitePostingLedger:
    """Durable default. One file, WAL, ``idempotency_key`` PRIMARY KEY (atomic dedup)."""

    _DDL = """
        CREATE TABLE IF NOT EXISTS postings (
            idempotency_key TEXT PRIMARY KEY,
            customer_id     TEXT NOT NULL,
            customer_name   TEXT,
            amount_cents    INTEGER NOT NULL,
            currency        TEXT NOT NULL DEFAULT 'USD',
            value_date      TEXT,
            ledger_ref      TEXT,
            status          TEXT NOT NULL DEFAULT 'committed',
            ts              REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ix_postings_customer_ts
            ON postings (customer_id, ts);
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
            pass  # :memory: / some FSes reject WAL — durability unaffected for our use
        self._conn.execute("PRAGMA synchronous=FULL;")
        self._conn.executescript(self._DDL)
        self._conn.commit()

    def record(self, entry: LedgerEntry) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "INSERT OR IGNORE INTO postings "
                "(idempotency_key, customer_id, customer_name, amount_cents, currency, "
                " value_date, ledger_ref, status, ts) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (entry.idempotency_key, entry.customer_id, entry.customer_name,
                 entry.amount_cents, entry.currency, entry.value_date,
                 entry.ledger_ref, entry.status, entry.ts),
            )
            self._conn.commit()
            inserted = cur.rowcount > 0
        if not inserted:
            log.warning("posting_ledger: duplicate idempotency_key=%s ignored",
                        entry.idempotency_key)
        return inserted

    def find_by_key(self, idempotency_key: str) -> Optional[LedgerEntry]:
        row = self._conn.execute(
            "SELECT * FROM postings WHERE idempotency_key=?", (idempotency_key,)
        ).fetchone()
        return self._row_to_entry(row) if row else None

    def find_by_ledger_ref(self, ledger_ref: str) -> Optional[LedgerEntry]:
        """Match an IWCS Balance-history row back to OUR post: our posting ledger
        records the journal ref IWCS assigned on the Save. A ledger row whose
        Reference equals that ref is a deposit WE made. Used to flag is_ours in
        the mirror — never a self-lookup against the mirror itself."""
        if not (ledger_ref or "").strip():
            return None
        row = self._conn.execute(
            "SELECT * FROM postings WHERE ledger_ref=? AND status=?",
            (ledger_ref, STATUS_COMMITTED),
        ).fetchone()
        return self._row_to_entry(row) if row else None

    def sum_and_count(self, customer_id, since_ts, status=STATUS_COMMITTED):
        row = self._conn.execute(
            "SELECT COALESCE(SUM(amount_cents),0) AS s, COUNT(*) AS c "
            "FROM postings WHERE customer_id=? AND ts>=? AND status=?",
            (customer_id, since_ts, status),
        ).fetchone()
        return int(row["s"]), int(row["c"])

    def promote(self, idempotency_key, ledger_ref=None):
        with self._lock:
            cur = self._conn.execute(
                "UPDATE postings SET status=?, ledger_ref=COALESCE(?, ledger_ref) "
                "WHERE idempotency_key=? AND status=?",
                (STATUS_COMMITTED, ledger_ref, idempotency_key, STATUS_PENDING),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def release_pending(self, idempotency_key):
        with self._lock:
            cur = self._conn.execute(
                "DELETE FROM postings WHERE idempotency_key=? AND status=?",
                (idempotency_key, STATUS_PENDING),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def list_pending(self, older_than=None):
        if older_than is None:
            cur = self._conn.execute(
                "SELECT * FROM postings WHERE status=? ORDER BY ts ASC", (STATUS_PENDING,))
        else:
            cur = self._conn.execute(
                "SELECT * FROM postings WHERE status=? AND ts<=? ORDER BY ts ASC",
                (STATUS_PENDING, older_than))
        return [self._row_to_entry(r) for r in cur.fetchall()]

    @staticmethod
    def _row_to_entry(row) -> LedgerEntry:
        return LedgerEntry(
            idempotency_key=row["idempotency_key"], customer_id=row["customer_id"],
            customer_name=row["customer_name"], amount_cents=int(row["amount_cents"]),
            currency=row["currency"], value_date=row["value_date"],
            ledger_ref=row["ledger_ref"], status=row["status"], ts=float(row["ts"]),
        )

    def close(self):
        with self._lock:
            self._conn.close()


_SINGLETON: Optional[SqlitePostingLedger] = None
_SINGLETON_LOCK = threading.Lock()


def get_ledger() -> PostingLedger:
    """Process-wide durable ledger (prod). Subgraphs prefer an injected ``ledger`` and
    fall back to this only when none was supplied."""
    global _SINGLETON
    if _SINGLETON is None:
        with _SINGLETON_LOCK:
            if _SINGLETON is None:
                _SINGLETON = SqlitePostingLedger()
                log.info("posting_ledger: opened durable store at %s", _SINGLETON.path)
    return _SINGLETON


def now_epoch() -> float:
    """Wall clock — isolated here so tests inject a fixed ``now`` instead of patching."""
    return time.time()
