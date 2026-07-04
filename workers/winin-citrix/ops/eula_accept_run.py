#!/usr/bin/env python3
"""Conditional Citrix EULA-accept runner for the launch chain (uses eula.py).

Prints a JSON result; exits 0 whether or not the dialog was present (absent is
a valid outcome — the EULA is first-run only). Config: WININ_ENV (to derive the
worker src path); or set WININ_SRC directly.

Usage: eula_accept_run.py [DISPLAY] [TIMEOUT_SECONDS]
"""
import os, sys, json, pathlib

HERE = pathlib.Path(__file__).resolve().parent
SRC = os.environ.get("WININ_SRC", str(HERE.parent / "src"))
sys.path.insert(0, SRC)

from winin_worker.eula import dismiss_eula_if_present, XdotoolWindowOps

display = sys.argv[1] if len(sys.argv) > 1 else ":99"
timeout = float(sys.argv[2]) if len(sys.argv) > 2 else 25.0
r = dismiss_eula_if_present(XdotoolWindowOps(display), timeout=timeout, poll=1.0)
print("EULA_RESULT " + json.dumps(r.as_dict()))
sys.exit(0)
