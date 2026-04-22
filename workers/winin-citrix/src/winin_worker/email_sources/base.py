"""Abstract email source — uniform interface over filesystem, IMAP, Gmail API.

The worker only depends on this interface, so swapping out the source when
Winin's Gmail credentials are provisioned is a single config change.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Iterable


class EmailSourceError(RuntimeError):
    """Raised by email sources for anything that prevents fetching new emails."""


class EmailSource(ABC):
    """Interface for fetching unprocessed deposit emails.

    Implementations must be idempotent: calling ``fetch_unprocessed()`` twice
    returns the same emails until ``mark_processed()`` has been called for
    each one. This gives the orchestrator a clean retry semantic.
    """

    @abstractmethod
    def fetch_unprocessed(self) -> Iterable[dict]:
        """Return an iterable of email dicts. Each dict MUST contain:

            id        -- unique, stable email ID (str)
            body      -- the email body (str)

        Optionally:
            from, subject, receivedAt

        The return value should be safe to iterate multiple times.
        """

    @abstractmethod
    def mark_processed(self, email_id: str) -> None:
        """Mark this email as processed so it won't be returned again."""
