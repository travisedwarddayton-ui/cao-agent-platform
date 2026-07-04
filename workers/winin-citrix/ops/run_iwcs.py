#!/usr/bin/env python3
"""Run the LangGraph IWCS access chain (VPN → console login) — end to end.

This is the langgraph-driven replacement for the imperative reach_and_login.sh
orchestration. The ACCESS state machine (winin_worker.access_subgraph) drives
the same proven effectors — openfortivpn, Playwright StoreFront login, wfica
render, conditional Citrix EULA, OCR-located single-attempt IWCS login — but as
graph nodes with fail-closed gates. Teardown is guaranteed by the try/finally
here (belt to the graph's own sink when composed via iwcs_graph).

ONE VPN attempt, SINGLE login submission, no retry, always tears down clean.
NO credential is hardcoded — user/pass/config are read from the gitignored .env.

Config via env (same contract as reach_and_login.sh):
  WININ_ENV            .env path                    [<worker>/.env]
  WININ_WORK           artifact dir                 [/tmp/winin-ops]
  WININ_VPN_CONF       openfortivpn config          [/etc/winin-worker/vpn.conf]
  WININ_STOREFRONT_IP  StoreFront host              [10.101.116.41]
  WININ_DISPLAY        Xvfb display                 [:99]

Exit 0 iff the graph reached an authenticated IWCS console (session_ready).
"""
from __future__ import annotations

import json
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
SRC = str(WORKER / "src")


def load_env(path: str) -> dict:
    d: dict[str, str] = {}
    p = pathlib.Path(path)
    if not p.exists():
        return d
    for line in p.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


def main() -> int:
    sys.path.insert(0, SRC)
    from winin_worker.access_subgraph import build_access_graph, build_subprocess_ops

    env_path = os.environ.get("WININ_ENV", str(WORKER / ".env"))
    work = os.environ.get("WININ_WORK", "/tmp/winin-ops")
    vpn_conf = os.environ.get("WININ_VPN_CONF", "/etc/winin-worker/vpn.conf")
    storefront_ip = os.environ.get("WININ_STOREFRONT_IP", "10.101.116.41")
    display = os.environ.get("WININ_DISPLAY", ":99")
    os.makedirs(work, exist_ok=True)
    os.environ.setdefault("WININ_ENV", env_path)

    env = load_env(env_path)
    user = env.get("WININ_IWCS_USERNAME", "")
    pw = env.get("WININ_IWCS_PASSWORD", "")
    if not user or not pw:
        print(">>> no IWCS credentials in .env — refusing to run (fail-closed)", file=sys.stderr)
        return 2

    ops = build_subprocess_ops(
        str(WORKER), display=display, vpn_conf=vpn_conf,
        storefront_ip=storefront_ip, work_dir=work,
    )
    graph = build_access_graph()

    state = {
        "ops": ops,
        "iwcs_username": user,
        "iwcs_password": pw,
        "ica_path": os.path.join(work, "winin_launch.ica"),
        "work_dir": work,
    }

    result: dict = {}
    try:
        result = dict(graph.invoke(state))
    finally:
        # Belt-and-suspenders: the access subgraph has no teardown node (so the
        # session can survive into the app legs when composed); the standalone
        # runner owns teardown and it must run on every path, including a crash.
        try:
            ops.teardown()
        except Exception as err:  # pragma: no cover
            print(f">>> teardown error: {err}", file=sys.stderr)

    summary = {
        "session_ready": bool(result.get("session_ready")),
        "tunnel_up": bool(result.get("tunnel_up")),
        "ica_valid": bool(result.get("ica_valid")),
        "rendered": bool(result.get("rendered")),
        "eula_present": bool(result.get("eula_present")),
        "login_submitted": bool(result.get("login_submitted")),
        "logged_in": bool(result.get("logged_in")),
        "error": result.get("error"),
        "screenshots": result.get("screenshots", []),
    }
    print("IWCS_ACCESS_RESULT " + json.dumps(summary))
    if summary["session_ready"]:
        print(f">>> authenticated IWCS console up — artifacts in {work}")
    else:
        print(f">>> did NOT reach console: {summary['error']} — artifacts in {work}")
    return 0 if summary["session_ready"] else 1


if __name__ == "__main__":
    sys.exit(main())
