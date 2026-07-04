#!/usr/bin/env python3
"""Bring up the IWCS session via access_subgraph and HOLD it OPEN INDEFINITELY
for a supervised read-only atlas pass (and any follow-on live work). Writes
atlas_READY (or atlas_FAIL) marker, then holds the live :99 session
(Xvfb/wfica/VPN stay alive as this process's children) until an explicit
atlas_STOP file appears, then tears down.

Because establishing the tunnel is the fragile/flaky step, once it is UP we keep
it up: a keepalive (TCP touch to StoreFront every <300s) defeats FortiGate's
idle-timeout, and a liveness check reports a server-side DROP rather than ever
auto-reconnecting (auto-reconnect is forbidden — no rapid-connect). A generous
backstop matches the gateway's own auth-timeout ceiling (~8h) so the process
can't linger past what the gateway itself allows.

ONE VPN attempt (access_subgraph is single-attempt + fail-closed). No teardown
node inside the graph — teardown happens here in finally so the session survives
the whole atlas pass.
"""
import json
import os
import pathlib
import socket
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
SRC = str(WORKER / "src")
WORK = os.environ.get("WININ_WORK", "/tmp/winin-ops")
os.makedirs(WORK, exist_ok=True)
READY = os.path.join(WORK, "atlas_READY")
FAIL = os.path.join(WORK, "atlas_FAIL")
PARTIAL = os.path.join(WORK, "atlas_PARTIAL")   # tunnel up, downstream failed — tunnel HELD
STOP = os.path.join(WORK, "atlas_STOP")
DROPPED = os.path.join(WORK, "atlas_DROPPED")
# Hold until STOP; the backstop is the FortiGate auth-timeout (28800s = 8h), the
# longest the gateway keeps a session regardless — not a teardown we choose.
HOLD_MAX_SECONDS = int(os.environ.get("WININ_ATLAS_HOLD_SECONDS", "28800"))
KEEPALIVE_EVERY = int(os.environ.get("WININ_ATLAS_KEEPALIVE", "120"))  # < 300s idle-timeout
STOREFRONT_IP = os.environ.get("WININ_STOREFRONT_IP", "10.101.116.41")
VPN_CONF = os.environ.get("WININ_VPN_CONF", "/etc/winin-worker/vpn.conf")

for m in (READY, FAIL, PARTIAL, STOP, DROPPED):
    try:
        os.remove(m)
    except FileNotFoundError:
        pass


def _ppp_up() -> bool:
    """Authoritative tunnel-interface signal: ppp0 present in the routing table."""
    r = subprocess.run(["ip", "route"], capture_output=True, text=True)
    return "ppp0" in (r.stdout or "")


def _vpn_running() -> bool:
    """openfortivpn still running. It exits on its own on a genuine gateway drop
    (logging the SSL/read error first), so 'process alive' is a real liveness
    signal — unlike an app-layer probe."""
    return subprocess.run(
        ["pgrep", "-f", "openfortivpn -c %s" % VPN_CONF],
        capture_output=True,
    ).returncode == 0


def _tunnel_down() -> bool:
    """The tunnel is DOWN only if the ppp0 interface is gone OR openfortivpn
    exited. App-layer StoreFront reachability is deliberately NOT part of this:
    conflating a slow/busy StoreFront with a dropped VPN tore down a healthy
    6-minute tunnel on 2026-07-05 (a single 4s TCP-touch timeout → SIGINT).
    Never again — the watchdog keys on the tunnel itself, not on a service
    reachable through it."""
    return (not _ppp_up()) or (not _vpn_running())


def _keepalive_touch(storefront_ip: str) -> bool:
    """Best-effort traffic to defeat FortiGate's 300s idle-timeout. Its FAILURE
    is TOLERATED (logged, never a teardown trigger) — it is a keepalive, not a
    liveness test."""
    try:
        with socket.create_connection((storefront_ip, 80), timeout=8):
            return True
    except OSError:
        return False


def load_env(p):
    d = {}
    for line in pathlib.Path(p).read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


def main():
    sys.path.insert(0, SRC)
    from winin_worker.access_subgraph import build_access_graph, build_subprocess_ops

    env_path = os.environ.get("WININ_ENV", str(WORKER / ".env"))
    env = load_env(env_path)
    user = env.get("WININ_IWCS_USERNAME", "")
    pw = env.get("WININ_IWCS_PASSWORD", "")
    if not user or not pw:
        pathlib.Path(FAIL).write_text("no IWCS creds in .env")
        return 2

    ops = build_subprocess_ops(str(WORKER), work_dir=WORK)
    graph = build_access_graph()
    state = {
        "ops": ops,
        "iwcs_username": user,
        "iwcs_password": pw,
        "ica_path": os.path.join(WORK, "winin_launch.ica"),
        "work_dir": WORK,
    }
    result = {}
    try:
        result = dict(graph.invoke(state))
        summary = {k: result.get(k) for k in
                   ("tunnel_up", "ica_valid", "rendered", "eula_present",
                    "login_submitted", "logged_in", "session_ready", "error")}
        ready = bool(result.get("session_ready"))
        tunnel = bool(result.get("tunnel_up"))
        if ready:
            pathlib.Path(READY).write_text(json.dumps(summary))
            print("ATLAS_HOLD READY " + json.dumps(summary))
        elif tunnel:
            # The TUNNEL is up but a DOWNSTREAM step (storefront/wfica/login)
            # failed. The tunnel is the fragile/precious resource — do NOT throw
            # it away over a downstream blip. HOLD it so the storefront→login
            # steps can be retried in place, WITHOUT a VPN reconnect.
            pathlib.Path(PARTIAL).write_text(json.dumps(summary))
            print("ATLAS_HOLD PARTIAL — tunnel UP, downstream failed; HOLDING tunnel "
                  "(retry storefront/login in place, no reconnect): " + str(summary.get("error")))
        else:
            # Tunnel never came up — nothing worth holding; teardown in finally.
            pathlib.Path(FAIL).write_text(json.dumps(summary))
            print("ATLAS_HOLD FAIL " + json.dumps(summary))
            return 1
        # Hold the tunnel OPEN INDEFINITELY (until an explicit STOP file). Two
        # independent concerns, deliberately decoupled:
        #   • keepalive: best-effort traffic every KEEPALIVE_EVERY to defeat the
        #     300s idle-timeout. Its failure is TOLERATED — a busy StoreFront is
        #     not a dead VPN.
        #   • drop detection: keys ONLY on the tunnel itself (ppp0 gone OR
        #     openfortivpn exited), requires consecutive strikes to rule out a
        #     transient route reshuffle, and NEVER auto-reconnects.
        waited = 0
        since_ka = 0
        down_strikes = 0
        DOWN_STRIKES_NEEDED = 3   # ~6s of genuine interface/process absence
        while waited < HOLD_MAX_SECONDS:
            if os.path.exists(STOP):
                print("ATLAS_HOLD STOP requested at %ds" % waited)
                break
            if _tunnel_down():
                down_strikes += 1
                if down_strikes >= DOWN_STRIKES_NEEDED:
                    pathlib.Path(DROPPED).write_text(
                        "tunnel genuinely down ~%ds (ppp0 interface gone or openfortivpn "
                        "exited) — NOT auto-reconnecting" % waited)
                    print("ATLAS_HOLD TUNNEL DOWN at %ds (interface/process gone, %d strikes) "
                          "— teardown, no reconnect" % (waited, down_strikes))
                    break
            else:
                down_strikes = 0
            if since_ka >= KEEPALIVE_EVERY:
                since_ka = 0
                ok = _keepalive_touch(STOREFRONT_IP)
                print("ATLAS_HOLD keepalive %s at %ds (ppp0 %s)" % (
                    "ok" if ok else "touch-failed(tolerated, NOT a drop)",
                    waited, "up" if _ppp_up() else "DOWN"))
            time.sleep(2)
            waited += 2
            since_ka += 2
        else:
            print("ATLAS_HOLD reached %ds backstop (gateway auth-timeout) — releasing" % HOLD_MAX_SECONDS)
    finally:
        try:
            ops.teardown()
            print("ATLAS_HOLD torn down clean")
        except Exception as e:  # pragma: no cover
            print("ATLAS_HOLD teardown error:", e)
        for m in (READY,):
            try:
                os.remove(m)
            except FileNotFoundError:
                pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
