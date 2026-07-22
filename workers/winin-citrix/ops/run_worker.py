#!/usr/bin/env python3
"""Launch the winin RPA worker (HTTP server) with its engineered environment.

Runs INSIDE the winin-vpn container's network namespace (the same netns the
`winin-worker` compose service is designed to share, `network_mode:
service:winin-vpn`) so worker traffic exits through the FortiGate tunnel and can
reach IWCS/StoreFront.

Loads ONLY the worker env_file. Deliberately does NOT provide any Anthropic /
vision credentials — winin/IWCS is deterministic RPA (atlas coords + OCR), never
vision. Without these vars the vision path cannot run even if invoked.
"""
import os
from pathlib import Path

BASE = "/mnt/projects/dev/cao-agent-platform/workers/winin-citrix"


def load(path):
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ[k] = v


load(f"{BASE}/.env")
# Belt-and-suspenders: strip any vision creds that leaked in from the ambient env.
for _k in ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"):
    os.environ.pop(_k, None)

# Fixed display/home — the RPA reads the Citrix window on the 1920x1080 Xvfb :99.
os.environ["DISPLAY"] = ":99"
os.environ["HOME"] = "/var/lib/winin-worker"
os.environ["ICAROOT"] = "/opt/Citrix/ICAClient"

os.chdir(BASE)
os.execv(
    ".venv/bin/uvicorn",
    ["uvicorn", "winin_worker.http_server:app",
     "--host", "0.0.0.0", "--port", "8130", "--app-dir", "src"],
)
