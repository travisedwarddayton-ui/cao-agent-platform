"""Shared test fixtures.

After the 2026-05-14 refactor (TS LangGraph is the orchestrator), only
the mock-StoreFront fixture remains. The legacy ``cao_server`` and
``wipe_winin`` fixtures (which spawned the Node server and cleaned
Mongo) were removed alongside the polling supervisor + cao_client.py.
"""
from __future__ import annotations

import os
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
    ANTHROPIC_API_KEY etc. Values already set in the calling env win; we
    only fill in missing keys."""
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
    # overrides the port in-process.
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
