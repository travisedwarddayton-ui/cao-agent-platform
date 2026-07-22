#!/usr/bin/env python3
"""Warm an authenticated IWCS console using an ALREADY-ESTABLISHED tunnel.

`run_iwcs.py` owns the whole chain including `connect_vpn` + teardown, which is
right for a standalone run. It is WRONG when the tunnel is already up as the
dockerized `winin-vpn` sidecar: re-running `connect_vpn` would launch a second
openfortivpn against a gateway that already has our session, which is precisely
the connect-churn that poisons the shared account.

So this runner drives the SAME access_subgraph nodes from `storefront_login`
onward, seeds `tunnel_up=True` from the sidecar, and deliberately performs NO
teardown -- the session must survive for the app legs (/verify, /deposit).

Run it inside the sidecar's network namespace so StoreFront is routable:

    VPNPID=$(docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1)
    sudo nsenter --net=/proc/$VPNPID/ns/net -- sudo -u deathstar \\
        env HOME=/var/lib/winin-worker DISPLAY=:99 .venv/bin/python ops/warm_session.py

ONE login submission, no retry. Exit 0 iff the console is authenticated.
"""
from __future__ import annotations

import json
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
sys.path.insert(0, str(WORKER / "src"))

START_NODE = os.environ.get("WININ_WARM_START", "storefront_login")


def load_env(path: str) -> dict:
    d: dict = {}
    p = pathlib.Path(path)
    if not p.exists():
        return d
    for line in p.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


def build_warm_graph(start: str):
    """access_subgraph's chain, entered at `start` instead of `preflight`."""
    from langgraph.graph import END, StateGraph
    from winin_worker.access_subgraph import ACCESS_ORDER, AccessState, _ACCESS_NODES

    if start not in ACCESS_ORDER:
        raise SystemExit(f"unknown start node {start!r}; expected one of {ACCESS_ORDER}")
    order = ACCESS_ORDER[ACCESS_ORDER.index(start):]

    # Same schema as build_access_graph: a plain `dict` schema would not give
    # per-key merge and the injected `ops` handle would not survive the chain.
    b = StateGraph(AccessState)
    for name in order:
        b.add_node(name, _ACCESS_NODES[name])
    b.set_entry_point(order[0])
    for a, c in zip(order, order[1:]):
        b.add_edge(a, c)
    b.add_edge(order[-1], END)
    return b.compile()


def main() -> int:
    from winin_worker.access_subgraph import build_subprocess_ops

    env_path = os.environ.get("WININ_ENV", str(WORKER / ".env"))
    work = os.environ.get("WININ_WORK", "/tmp/winin-ops")
    display = os.environ.get("WININ_DISPLAY", ":99")
    storefront_ip = os.environ.get("WININ_STOREFRONT_IP", "10.101.116.41")
    os.makedirs(work, exist_ok=True)
    os.environ.setdefault("WININ_ENV", env_path)

    env = load_env(env_path)
    user = env.get("WININ_IWCS_USERNAME", "")
    pw = env.get("WININ_IWCS_PASSWORD", "")
    if not user or not pw:
        print(">>> no IWCS credentials in .env — refusing to run (fail-closed)", file=sys.stderr)
        return 2

    ops = build_subprocess_ops(
        str(WORKER), display=display,
        vpn_conf=os.environ.get("WININ_VPN_CONF", "/etc/winin-worker/vpn.conf"),
        storefront_ip=storefront_ip, work_dir=work,
    )

    state = {
        "ops": ops,
        "iwcs_username": user,
        "iwcs_password": pw,
        "ica_path": os.path.join(work, "winin_launch.ica"),
        "work_dir": work,
        # Seeded, not probed: the sidecar owns the tunnel and its healthcheck
        # already proves StoreFront answers through it.
        "tunnel_up": True,
        "preflight_ok": True,
    }

    # NO try/finally teardown on purpose -- see module docstring.
    result = dict(build_warm_graph(START_NODE).invoke(state))

    # Normalize the window to the census layout (maximize 1920x1080 + dismiss
    # the Chrome nag banner) so every atlas coordinate lands where it was
    # calibrated. Proven 2026-07-22: without this the live window is 931-wide
    # and the whole page reflows, breaking every coordinate. Idempotent.
    if result.get("session_ready"):
        try:
            from winin_worker.normalize_window import normalize
            nr = normalize(display)
            result["window_normalized"] = nr.ok
            print(f"WARM_SESSION_NORMALIZE {nr.__dict__}")
        except Exception as err:  # pragma: no cover
            print(f"WARM_SESSION_NORMALIZE_ERROR {err}", file=sys.stderr)

    # Publish a warm-session marker the dashboard reads to show "Connected to
    # IWCS". Lives in the monitor dir (already mounted read-only into the agents
    # container). Staleness (past the ~8h ceiling) or a dropped tunnel reads as
    # disconnected on the dashboard side.
    if result.get("session_ready"):
        try:
            import time
            marker_dir = "/var/lib/winin-worker/monitor"
            os.makedirs(marker_dir, exist_ok=True)
            with open(os.path.join(marker_dir, "session_warm.json"), "w") as f:
                json.dump({"session_ready": True, "ts": int(time.time())}, f)
        except Exception as err:  # pragma: no cover
            print(f"WARM_SESSION_MARKER_ERROR {err}", file=sys.stderr)

    summary = {
        "session_ready": bool(result.get("session_ready")),
        "ica_valid": bool(result.get("ica_valid")),
        "rendered": bool(result.get("rendered")),
        "eula_present": bool(result.get("eula_present")),
        "login_submitted": bool(result.get("login_submitted")),
        "logged_in": bool(result.get("logged_in")),
        "error": result.get("error"),
        "screenshots": result.get("screenshots", []),
    }
    print("WARM_SESSION_RESULT " + json.dumps(summary))
    return 0 if summary["session_ready"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
