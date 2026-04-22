"""Shared test fixtures.

Spawns the mock Citrix StoreFront and the real CAO server as subprocesses so
the E2E test doesn't depend on anything being pre-started. Wipes the
winin_deposits collection before/after each test so runs are idempotent.
"""
from __future__ import annotations

import os
import secrets
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Iterator

import pytest
import requests


REPO_ROOT   = Path(__file__).resolve().parents[3]           # cao-agent-platform/
WORKER_ROOT = Path(__file__).resolve().parent.parent        # workers/winin-citrix/
MOCK_SCRIPT = WORKER_ROOT / "tests" / "mock" / "storefront.py"


def _load_repo_env_into_process() -> None:
    """Populate os.environ from the CAO repo's .env so the test process has
    ANTHROPIC_API_KEY / MONGO_URI / SESSION_SECRET. Values already set in the
    calling env win; we only fill in missing keys."""
    env_file = REPO_ROOT / ".env"
    if not env_file.exists():
        return
    for raw in env_file.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        val = val.strip()
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1]
        os.environ.setdefault(key, val)


# Load .env at import time so `@requires_api_key` skipif-decorators (evaluated
# at collection) see the key. Session fixtures would be too late.
_load_repo_env_into_process()


def _free_port() -> int:
    """Grab an ephemeral port. Inherent TOCTOU risk — acceptable for tests."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_for_http(url: str, *, timeout_s: float = 30.0) -> None:
    deadline = time.time() + timeout_s
    last_err: Exception | None = None
    while time.time() < deadline:
        try:
            r = requests.get(url, timeout=2)
            if r.status_code < 500:
                return
        except requests.RequestException as err:
            last_err = err
        time.sleep(0.2)
    raise RuntimeError(f"service at {url} not ready after {timeout_s}s; last error={last_err}")


@pytest.fixture(scope="session")
def mock_storefront() -> Iterator[str]:
    """Start the bundled mock StoreFront, yield its base URL, tear it down."""
    port = _free_port()
    env  = {**os.environ, "FLASK_STOREFRONT_PORT": str(port)}
    # The mock script hardcodes port 5858 — patch it via our own runner that
    # overrides the port in-process. Keep it simple: run the mock with a shim.
    shim = (
        "import importlib.util, sys, os; "
        f"spec = importlib.util.spec_from_file_location('mock_storefront', r'{MOCK_SCRIPT}'); "
        "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); "
        f"mod.app.run(host='127.0.0.1', port={port}, debug=False, use_reloader=False)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", shim],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
    )
    base_url = f"http://127.0.0.1:{port}"
    try:
        _wait_for_http(f"{base_url}/Citrix/StoreWeb/", timeout_s=15)
        yield base_url
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def _load_env_file(path: Path) -> dict[str, str]:
    """Parse KEY=VALUE lines from a .env file. No interpolation."""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        key, _, val = line.partition("=")
        val = val.strip()
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1]
        out[key.strip()] = val
    return out


@pytest.fixture(scope="session")
def cao_server() -> Iterator[tuple[str, str]]:
    """Start the CAO Express server. Yields (base_url, worker_token).

    The repo's src/server.ts loads .env with `override: true`, so any variable
    already defined in .env cannot be overridden by the subprocess environment.
    This fixture therefore reads the .env PORT (rather than allocating one),
    and for WININ_WORKER_TOKEN — which is NOT in .env by default — passes a
    fresh random value via the subprocess env.

    Requires MongoDB to be reachable at MONGO_URI (docker-compose up mongodb).
    """
    env_file = _load_env_file(REPO_ROOT / ".env")
    # Honour .env's PORT (override:true in the server's dotenv call means we
    # can't force a different port from out here). Fall back to 3100 default.
    port_str = env_file.get("PORT", "3100")
    try:
        port = int(port_str)
    except ValueError as err:
        raise RuntimeError(f".env PORT is not numeric: {port_str!r}") from err

    if env_file.get("WININ_WORKER_TOKEN"):
        # If the dev has pinned a token in .env, respect it so the CAO server
        # and this fixture agree. Otherwise we generate a fresh one per session.
        worker_token = env_file["WININ_WORKER_TOKEN"]
    else:
        worker_token = secrets.token_hex(16)

    env = {
        **os.environ,
        "PORT":               str(port),
        "WININ_WORKER_TOKEN": worker_token,
    }
    proc = subprocess.Popen(
        ["node", "--import", "tsx", "src/server.ts"],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=sys.stderr,
        stderr=sys.stderr,
    )
    base_url = f"http://127.0.0.1:{port}"
    try:
        _wait_for_http(f"{base_url}/api/health", timeout_s=45)
        yield base_url, worker_token
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()


@pytest.fixture
def wipe_winin(cao_server: tuple[str, str]) -> Iterator[None]:
    """Remove every winin_deposits row before AND after the test."""
    from pymongo import MongoClient  # imported lazily so conftest doesn't fail if pymongo is absent

    mongo_uri = os.environ.get("MONGO_URI")
    if not mongo_uri:
        # Mirror the server default from src/db/mongo.ts
        mongo_uri = "mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin"
    client = MongoClient(mongo_uri)
    col = client.get_default_database().get_collection("winin_deposits")
    col.delete_many({})
    try:
        yield
    finally:
        col.delete_many({})
        client.close()
