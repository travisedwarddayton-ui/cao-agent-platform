"""Filesystem-backed email source.

Each email is a JSON file in ``root_dir`` with this shape:

    {
      "id":         "em-0001",
      "from":       "deposits@winpr",
      "subject":    "Deposit request",
      "receivedAt": "2026-04-22T08:21:00-04:00",
      "body":       "Nombre: Yamil Moreli\\nTelefono: 787-555-1234\\nMonto: $130"
    }

After successful processing, the worker moves the file to
``<root_dir>/.processed/<email_id>.json`` so it won't be re-read.

This source is the one used in tests and in dev. The Gmail IMAP source will
implement the same interface when Winin provisions credentials.
"""
from __future__ import annotations

import json
import logging
import shutil
from pathlib import Path
from typing import Iterable, List

from .base import EmailSource, EmailSourceError

log = logging.getLogger(__name__)


class FilesystemEmailSource(EmailSource):
    def __init__(self, root_dir: Path) -> None:
        self.root_dir = Path(root_dir).resolve()
        if not self.root_dir.exists():
            raise EmailSourceError(f"email source directory does not exist: {self.root_dir}")
        if not self.root_dir.is_dir():
            raise EmailSourceError(f"email source path is not a directory: {self.root_dir}")
        self.processed_dir = self.root_dir / ".processed"
        self.processed_dir.mkdir(exist_ok=True)

    def _iter_files(self) -> List[Path]:
        # Sorted so tests are deterministic and emails are processed in filename order
        return sorted(p for p in self.root_dir.glob("*.json") if p.is_file())

    def fetch_unprocessed(self) -> Iterable[dict]:
        results: List[dict] = []
        for path in self._iter_files():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as err:
                raise EmailSourceError(f"failed to read {path}: {err}") from err
            if not isinstance(data, dict):
                raise EmailSourceError(f"{path}: JSON root must be an object")
            if "id" not in data or "body" not in data:
                raise EmailSourceError(f"{path}: email dict must have 'id' and 'body' keys")
            results.append(data)
        return results

    def mark_processed(self, email_id: str) -> None:
        # Move the file out of the active dir so it isn't picked up again.
        # Match on the email_id field inside each file (filenames aren't required
        # to match the id, though they usually do).
        for path in self._iter_files():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if data.get("id") == email_id:
                dest = self.processed_dir / path.name
                # If we've processed this id before (manual reset etc.), append a suffix
                if dest.exists():
                    i = 1
                    while (self.processed_dir / f"{path.stem}.{i}{path.suffix}").exists():
                        i += 1
                    dest = self.processed_dir / f"{path.stem}.{i}{path.suffix}"
                shutil.move(str(path), str(dest))
                log.info("marked %s processed (moved to %s)", email_id, dest)
                return
        raise EmailSourceError(
            f"mark_processed: no active email file with id={email_id!r} found under {self.root_dir}"
        )
