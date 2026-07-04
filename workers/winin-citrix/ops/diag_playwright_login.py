#!/usr/bin/env python3
"""Drive the REAL StoreFront browser (Playwright) to fetch the IWCS .ica.

The pure-HTTP client 500s at Resources/List; a real browser executes all the
client JS and enumerates correctly. This is the working launch path: log in,
find the IWCS tile, download a valid .ica. Single credentialed attempt
(storefront_rpa.run_login is single-attempt, lockout-safe).

Creds read from .env, forced to HTTP:80. Prints a JSON result line; exits 0
only when a valid .ica was captured.
Config: WININ_ENV (.env path). Requires WININ_VENV python (playwright installed)
and PLAYWRIGHT_BROWSERS_PATH.
"""
from __future__ import annotations
import os, sys, json, pathlib

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
ENV = os.environ.get("WININ_ENV", str(WORKER / ".env"))
SRC = str(WORKER / "src")


def load_env(path):
    d = {}
    for line in pathlib.Path(path).read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


def main():
    sys.path.insert(0, SRC)
    from winin_worker.storefront_rpa import StoreFrontConfig, run_login, looks_like_ica

    out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/winin_launch.ica"
    env = load_env(ENV)
    env["STOREFRONT_URL"] = "http://10.101.116.41"      # 443 down; 80 verified
    cfg = StoreFrontConfig.from_env(env)

    res = run_login(cfg, out_path)          # opens+closes its own Chromium; single attempt
    size, valid = 0, False
    if os.path.exists(out_path):
        data = pathlib.Path(out_path).read_bytes()
        size, valid = len(data), looks_like_ica(data)
    print("PLAYWRIGHT_RESULT " + json.dumps({
        "ok": bool(getattr(res, "ok", False)),
        "logged_in": bool(getattr(res, "logged_in", False)),
        "tile_found": bool(getattr(res, "tile_found", False)),
        "auth_failure": bool(getattr(res, "auth_failure", False)),
        "ica_path": out_path, "ica_size": size, "ica_valid": valid,
        "error": getattr(res, "error", None),
    }))
    return 0 if valid else 1


if __name__ == "__main__":
    sys.exit(main())
