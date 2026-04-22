"""Pluggable email sources.

``filesystem`` — reads *.json files, used by tests and dev.
``http``       — CAO relay (/api/winin/emails/*). Production source.
"""
from .base       import EmailSource, EmailSourceError
from .filesystem import FilesystemEmailSource
from .http       import HttpEmailSource

__all__ = [
    "EmailSource", "EmailSourceError",
    "FilesystemEmailSource", "HttpEmailSource",
]
