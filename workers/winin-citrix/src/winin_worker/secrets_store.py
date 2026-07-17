"""Encrypted-at-rest credential store for the winin-worker.

Secrets (StoreFront / IWCS / VPN / sidecar token) are kept in a Fernet-encrypted
blob on disk and decrypted **into the process environment at startup**, so the
rest of the app keeps reading them through ``os.environ`` unchanged.

Threat model (be honest about it)
=================================
The worker runs unattended as ``deathstar``, so the master key must be reachable
by the app. This therefore protects against:
  * accidental ``git`` commit of plaintext creds,
  * casual disk / backup scanning, over-the-shoulder ``cat .env``,
  * plaintext secrets sitting in the repo working tree.
It does NOT protect against a root/``deathstar``-level attacker or live memory
inspection — for that the key must never land on the box (GCP Secret Manager /
Vault / an HSM). ``_load_key`` is the single seam to swap in such a KMS later:
have it fetch the key from the KMS instead of a local file.

Layout (defaults, override via env)
===================================
  master key : env ``WININ_MASTER_KEY`` (urlsafe-b64 Fernet key) wins, else the
               file ``WININ_MASTER_KEY_FILE`` (default /etc/winin-worker/master.key)
  blob       : ``WININ_SECRETS_FILE`` (default /etc/winin-worker/creds.enc)

CLI
===
  python -m winin_worker.secrets_store init      # generate + write master.key (0600)
  python -m winin_worker.secrets_store encrypt --from .env   # .env -> creds.enc
  python -m winin_worker.secrets_store verify    # decrypt + list keys (values masked)
"""
from __future__ import annotations

import json
import logging
import os
import stat
import sys
from pathlib import Path
from typing import Dict, List, Optional

from cryptography.fernet import Fernet, InvalidToken

log = logging.getLogger(__name__)

DEFAULT_KEY_FILE = "/etc/winin-worker/master.key"
DEFAULT_BLOB_FILE = "/etc/winin-worker/creds.enc"

# The secrets that belong in the encrypted store. Everything else in .env is
# non-sensitive config (timeouts, URLs, flags) and stays in plaintext.
SECRET_KEYS = (
    "STOREFRONT_USERNAME", "STOREFRONT_PASSWORD",
    "IWCS_USERNAME", "IWCS_PASSWORD",
    "WININ_IWCS_USERNAME", "WININ_IWCS_PASSWORD",
    "WININ_VPN_USERNAME", "WININ_VPN_PASSWORD",
    "WININ_SIDECAR_TOKEN",
)


def _key_file() -> str:
    return os.environ.get("WININ_MASTER_KEY_FILE", DEFAULT_KEY_FILE)


def _blob_file() -> str:
    return os.environ.get("WININ_SECRETS_FILE", DEFAULT_BLOB_FILE)


def generate_key() -> str:
    """A fresh urlsafe-base64 Fernet key (str)."""
    return Fernet.generate_key().decode("ascii")


def _load_key() -> Optional[bytes]:
    """Resolve the master key: env var wins, else the key file. Returns None if
    neither is available (caller decides whether that's fatal).

    THIS is the seam for a real KMS: replace the body with a fetch from GCP
    Secret Manager / Vault and the rest of the module is unchanged.
    """
    env_key = os.environ.get("WININ_MASTER_KEY")
    if env_key:
        return env_key.strip().encode("ascii")
    path = _key_file()
    try:
        data = Path(path).read_bytes().strip()
        return data or None
    except FileNotFoundError:
        return None
    except OSError as err:  # unreadable (perms) — surface, don't silently pass
        log.warning("secrets_store: master key file %s unreadable: %s", path, err)
        return None


def _write_0600(path: str, data: bytes) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    # Create with restrictive perms from the start (no plaintext-perms window).
    fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    os.chmod(str(p), stat.S_IRUSR | stat.S_IWUSR)  # 0600


def encrypt_dict(data: Dict[str, str], key: bytes) -> bytes:
    return Fernet(key).encrypt(json.dumps(data, sort_keys=True).encode("utf-8"))


def decrypt_blob(blob: bytes, key: bytes) -> Dict[str, str]:
    return json.loads(Fernet(key).decrypt(blob).decode("utf-8"))


def load_secrets() -> Dict[str, str]:
    """Decrypt the on-disk blob into a dict. Raises on missing key/blob or a bad
    token so callers that *require* secrets fail loudly."""
    key = _load_key()
    if key is None:
        raise RuntimeError(
            "no master key (set WININ_MASTER_KEY or create %s)" % _key_file()
        )
    blob = Path(_blob_file()).read_bytes()
    try:
        return decrypt_blob(blob, key)
    except InvalidToken as err:
        raise RuntimeError("creds.enc did not decrypt — wrong master key?") from err


def inject_into_env(override: bool = False) -> List[str]:
    """Decrypt the blob and populate ``os.environ``. FAIL-SOFT: if the key or
    blob is absent, log and return [] so a plaintext-.env fallback still works.

    By default env-provided values WIN (override=False), so a value already set
    (e.g. sourced from .env) is left untouched — safe during the transition.
    Returns the list of keys actually injected.
    """
    key = _load_key()
    if key is None:
        log.info("secrets_store: no master key present — skipping (plaintext fallback)")
        return []
    try:
        blob = Path(_blob_file()).read_bytes()
    except FileNotFoundError:
        log.info("secrets_store: no %s — skipping (plaintext fallback)", _blob_file())
        return []
    try:
        data = decrypt_blob(blob, key)
    except InvalidToken:
        log.error("secrets_store: creds.enc did not decrypt (wrong key?) — skipping")
        return []
    injected: List[str] = []
    for k, v in data.items():
        if override or not os.environ.get(k):
            os.environ[k] = v
            injected.append(k)
    if injected:
        log.info("secrets_store: injected %d secret(s) from encrypted store: %s",
                 len(injected), ", ".join(sorted(injected)))
    return injected


# ─── .env parsing (for the `encrypt` CLI) ────────────────────────────────────

def _parse_env_file(path: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for raw in Path(path).read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        out[k.strip()] = v.strip()
    return out


def _mask(v: str) -> str:
    if not v:
        return "(empty)"
    return (v[0] + "*" * max(1, len(v) - 2) + v[-1]) if len(v) > 2 else "**"


# ─── CLI ─────────────────────────────────────────────────────────────────────

def _cmd_init(_args: List[str]) -> int:
    path = _key_file()
    if Path(path).exists():
        print(f"master key already exists at {path} (not overwriting)", file=sys.stderr)
        return 1
    key = generate_key()
    _write_0600(path, key.encode("ascii"))
    print(f"wrote master key -> {path} (0600)")
    print("Back this key up somewhere safe; without it creds.enc is unrecoverable.")
    return 0


def _cmd_encrypt(args: List[str]) -> int:
    src = None
    if "--from" in args:
        src = args[args.index("--from") + 1]
    key = _load_key()
    if key is None:
        print("no master key — run `init` first (or set WININ_MASTER_KEY)", file=sys.stderr)
        return 2
    source = _parse_env_file(src) if src else dict(os.environ)
    payload = {k: source[k] for k in SECRET_KEYS if k in source and source[k] != ""}
    if not payload:
        print("no known secret keys found in source", file=sys.stderr)
        return 3
    blob = encrypt_dict(payload, key)
    _write_0600(_blob_file(), blob)
    print(f"encrypted {len(payload)} secret(s) -> {_blob_file()} (0600):")
    for k in sorted(payload):
        print(f"  {k} = {_mask(payload[k])}")
    return 0


def _cmd_verify(_args: List[str]) -> int:
    try:
        data = load_secrets()
    except Exception as err:  # noqa: BLE001 - CLI surface
        print(f"verify FAILED: {err}", file=sys.stderr)
        return 1
    print(f"decrypted {len(data)} secret(s) from {_blob_file()}:")
    for k in sorted(data):
        print(f"  {k} = {_mask(data[k])}")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        print(__doc__)
        return 0
    cmd, rest = argv[0], argv[1:]
    table = {"init": _cmd_init, "encrypt": _cmd_encrypt, "verify": _cmd_verify}
    fn = table.get(cmd)
    if fn is None:
        print(f"unknown command {cmd!r}; use: init | encrypt | verify", file=sys.stderr)
        return 2
    return fn(rest)


if __name__ == "__main__":
    raise SystemExit(main())
