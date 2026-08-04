"""Operator-confirmed alternate names for ONE customer account.

Why this exists
===============
The identity gate compares the ATH-Móvil sender name against the name IWCS
renders. Sometimes both are correct and they still differ, because the two
systems hold different parts of the same person's name.

The case that forced this (7876886948, 2026-08-04):

    ATH sender name    yan torres
    ATH sender email   yandeltorres50@icloud.com
    IWCS full name     Jose Yandel          <- no surname recorded at all
    IWCS username      yantorres
    IWCS email         yandeltorres50@icloud.com   <- identical
    IWCS mobile        7876886948                  <- identical

`yan` is a short form of *Yandel*, his middle name; IWCS shows his first. The
names are not nicknames of one another — they are DIFFERENT GIVEN NAMES OF THE
SAME PERSON, and no first-name comparison can bridge that.

Why not the nickname table
==========================
Measured against the full 104-customer book before writing this:

  * `jose <-> yan` in NICKNAME_GROUPS: 0 new false matches, but it encodes a
    relationship that does not exist and is a GLOBAL rule — a future customer
    called Yan would match every José in the book.
  * `yandel <-> yan` (the TRUE relationship): useless unless the matcher also
    compares across token positions, and doing that measured **118 new false
    matches and stopped refusing Omar Landor** — a genuinely different person
    (ATH `Omar Landor` paying into `Yadiel Landor Torres`). Surnames start
    matching once position stops mattering.

A nickname maps one given name to its short form, both in the same position.
This is not that. It is a per-account fact, so it belongs in per-account storage.

Safety properties
=================
* **Scoped by construction.** An alias is keyed by PHONE. It cannot widen the
  matcher for anybody else, so accuracy over the rest of the book is unchanged
  by arithmetic, not by luck.
* **Operator-written only.** Nothing in the automated path may add an alias. If
  the system recorded whatever IWCS happened to show, the gate would approve its
  own mismatch on the second attempt and stop being a gate at all. `record()`
  therefore REQUIRES an approver and a reason, and refuses without them.
* **Additive.** Nothing is ever deleted (lakehouse NO-DROP); `revoke()` writes
  `revoked_at` and revoked rows stop matching.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Any, Optional

log = logging.getLogger(__name__)

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
ALIASES_TABLE = "winin_customer_aliases"


def _san(v: Any) -> str:
    return str(v or "").replace("'", "''")


def _digits(phone: Any) -> str:
    return "".join(ch for ch in str(phone or "") if ch.isdigit())


class CustomerAliasStore:
    """Per-account alternate names. Never raises into the money path."""

    def __init__(self, uri: str = LAKEHOUSE_CAO):
        self._uri = uri
        self._lock = threading.Lock()
        self._db = None

    def _conn(self):
        if self._db is None:
            import lancedb
            self._db = lancedb.connect(self._uri)
        return self._db

    def _table(self):
        # Ask by OPENING, never via table_names(): it is manifest-driven here and
        # has been observed omitting tables that exist. A store that silently
        # reports "no table" would make every alias invisible while tests pass.
        try:
            return self._conn().open_table(ALIASES_TABLE)
        except Exception:
            return None

    def record(self, *, phone: str, alias: str, approved_by: str, reason: str,
               source: str = "operator") -> int:
        """Record an operator-confirmed alias for ONE account.

        `approved_by` and `reason` are mandatory: an alias relaxes the identity
        gate for this account, so it must be attributable to a person and carry
        the evidence they acted on. Refuses (returns 0) without either.
        """
        ph, al = _digits(phone), (alias or "").strip()
        who, why = (approved_by or "").strip(), (reason or "").strip()
        if not ph or not al:
            log.warning("alias_store.record: phone and alias are required")
            return 0
        if not who or not why:
            log.warning("alias_store.record: REFUSED for %s — approved_by and "
                        "reason are mandatory (an alias relaxes the identity gate)", ph)
            return 0
        rec = [{
            "alias_key": f"{ph}:{al.lower()}",
            "phone": ph,
            "alias": al,
            "source": source,
            "approved_by": who,
            "reason": why[:500],
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "revoked_at": "",
        }]
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    self._conn().create_table(ALIASES_TABLE, data=rec)
                else:
                    (tbl.merge_insert("alias_key")
                        .when_matched_update_all()
                        .when_not_matched_insert_all()
                        .execute(rec))
            log.warning("alias_store: RECORDED alias %r for %s by %s — %s",
                        al, ph, who, why)
            return 1
        except Exception as err:
            log.warning("alias_store.record failed for %s: %s", ph, err)
            return 0

    def revoke(self, *, phone: str, alias: str) -> int:
        """Stop honouring an alias. Never deletes (lakehouse NO-DROP)."""
        ph, al = _digits(phone), (alias or "").strip()
        if not ph or not al:
            return 0
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    return 0
                tbl.update(where=f"alias_key = '{_san(f'{ph}:{al.lower()}')}'",
                           values={"revoked_at": time.strftime(
                               "%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            return 1
        except Exception as err:
            log.warning("alias_store.revoke failed for %s: %s", ph, err)
            return 0

    def aliases_for(self, phone: str) -> list[dict]:
        """Live (non-revoked) aliases for ONE account. [] on any failure.

        Fails CLOSED: an unreadable store yields no aliases, so the gate refuses
        exactly as it does today rather than opening.
        """
        ph = _digits(phone)
        if not ph:
            return []
        try:
            tbl = self._table()
            if tbl is None:
                return []
            return (tbl.search()
                    .where(f"phone = '{_san(ph)}' AND revoked_at = ''")
                    .limit(200).to_list())
        except Exception as err:
            log.warning("alias_store.aliases_for failed for %s: %s", ph, err)
            return []


_STORE: Optional[CustomerAliasStore] = None


def get_alias_store() -> CustomerAliasStore:
    global _STORE
    if _STORE is None:
        _STORE = CustomerAliasStore()
    return _STORE


def _alias_equal(read_name: str, alias: str) -> bool:
    """Does ``read_name`` name the SAME STRING an operator recorded?

    Deliberately STRICTER than ``names_match``. The canonical matcher is tolerant
    on FIRST NAME so that 'Edwin Ramirez' matches 'Edwin Ramir' — right for
    comparing an ATH name to a screen, wrong here. An alias is a verbatim string a
    human wrote down, and first-name tolerance would make it vouch for anyone who
    merely shares that first name.

    Caught by test_it_does_not_open_the_account_to_ANY_other_name: with
    ``names_match``, the alias 'Jose Yandel' also vouched for 'Jose Burgos' — a
    REAL customer in the book. That matters precisely when the search has landed
    on the wrong customer (observed 2026-07-27, a scrape read a third customer's
    details page), which is the failure the identity gate exists to catch. An
    alias must never be the thing that lets it through.

    So: fold accents/case/punctuation, then require full equality, or that the
    read is a leading PREFIX of the alias — the one tolerance still needed,
    because the OCR can clip a long name at the region edge.
    """
    from .name_match import fold_name

    a, b = fold_name(read_name), fold_name(alias)
    if not a or not b:
        return False
    if a == b:
        return True
    # OCR truncation only: the read must be a prefix of the recorded alias, and
    # long enough that it cannot be a coincidental shared first name.
    return len(a) >= 8 and b.startswith(a)


def alias_matches(phone: str, read_name: Optional[str],
                  store: Optional[CustomerAliasStore] = None) -> Optional[dict]:
    """The alias row that vouches for ``read_name`` on this account, or None."""
    if not read_name or not str(read_name).strip():
        return None
    for row in (store or get_alias_store()).aliases_for(phone):
        if _alias_equal(str(read_name), str(row.get("alias") or "")):
            return row
    return None
