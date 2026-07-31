#!/usr/bin/env python3
"""Winin access-chain state monitor — a read-only LangGraph observer.

WHAT THIS IS
    A fail-closed StateGraph that samples every layer of the winin access chain
    (app container -> VPN sidecar -> ppp0 tunnel -> StoreFront reachability) and
    appends the verdict to a JSONL ledger. Designed to be driven by cron.

WHAT THIS IS NOT
    It NEVER connects, reconnects, restarts, or logs in to anything. There is no
    remediation node and no code path from a DOWN verdict to a connect attempt.
    That is a hard requirement, not an oversight:

      - Rapid-connect churn on 2026-07-04 poisoned the shared `cdevarona`
        FortiGate account into an authenticate-but-won't-finalize state that did
        not self-heal for hours. A cron loop is exactly the mechanism that would
        reproduce that at scale, unattended, overnight.
      - A successful auth that fails to establish a tunnel within login-timeout
        counts as a FAILED login against login-attempt-limit, so even "harmless"
        probing attempts feed a lockout of an account Carlos also uses.

    When this monitor sees the tunnel down it records NEEDS_GO_AHEAD and stops.
    A human decides whether to reconnect. One go-ahead = one attempt.

THE 8-HOUR CEILING
    FortiGate's auth-timeout (28800s) is a hard cap on session age. The tunnel
    WILL be torn down at 8 hours regardless of traffic, keepalives, app liveness
    or login state -- confirmed live: the 2026-07-14 sidecar died at exactly
    "Connect time 480.0 minutes". So monitoring cannot keep a session alive; it
    can only tell you how much of the 8h budget is left, which this graph
    reports as `tunnel_budget_remaining_s` while the tunnel is up.

All OS effects sit behind the injectable MonitorOps protocol so the graph is
testable offline with no docker, no network and no VPN.
"""

from __future__ import annotations

import json
import logging
import os
import pathlib
import subprocess
import time
from typing import Any, Dict, Optional, Protocol

try:
    from typing import TypedDict
except ImportError:  # pragma: no cover
    from typing_extensions import TypedDict

from langgraph.graph import END, StateGraph

log = logging.getLogger(__name__)


class MonitorState(TypedDict, total=False):
    """Per-key state channels. A plain `dict` schema would make every node's
    return REPLACE the whole state, dropping the injected `ops` handle after the
    first node; naming the keys gives last-value-per-key merge instead."""
    ops: Any
    app: Dict[str, Any]
    app_running: bool
    vpn_container: Dict[str, Any]
    vpn_container_running: bool
    vpn_exit_code: Optional[int]
    vpn_finished_at: Optional[str]
    tunnel_up: bool
    tunnel_unknown: bool
    tunnel_age_s: Optional[int]
    tunnel_budget_remaining_s: Optional[int]
    expiry_imminent: bool
    storefront_reachable: Optional[bool]
    iwcs_window_present: Optional[bool]   # None = not probed / probe broken
    iwcs_logged_in: Optional[bool]        # window present AND not the login page
    overall: str
    action: str
    row: Dict[str, Any]

# FortiGate auth-timeout: hard session ceiling, not an idle timer.
AUTH_TIMEOUT_S = int(os.environ.get("WININ_AUTH_TIMEOUT_S", "28800"))
# Warn once the session is this close to the ceiling, so a human can schedule a
# deliberate re-connect instead of being surprised by a mid-flow drop.
EXPIRY_WARN_S = int(os.environ.get("WININ_EXPIRY_WARN_S", "3600"))

APP_CONTAINER = os.environ.get("WININ_APP_CONTAINER", "cao-agent-platform-agents-1")
VPN_CONTAINER = os.environ.get("WININ_VPN_CONTAINER", "cao-agent-platform-winin-vpn-1")
STOREFRONT_IP = os.environ.get("WININ_STOREFRONT_IP", "10.101.116.41")
# Same URL the sidecar's own healthcheck uses, so the monitor and the container
# agree on what "StoreFront is answering" means.
STOREFRONT_URL = os.environ.get(
    "WININ_STOREFRONT_URL", f"http://{STOREFRONT_IP}/Citrix/PR-STWeb/")

# The Xvfb display the published Citrix/Chrome IWCS window is rendered on. Same
# default as the RPA (WININ_DISPLAY), so monitor and driver look at one screen.
IWCS_DISPLAY = os.environ.get("WININ_DISPLAY", ":99")

STATE_DIR = pathlib.Path(os.environ.get("WININ_MONITOR_DIR", "/var/lib/winin-worker/monitor"))
LEDGER = STATE_DIR / "state.jsonl"
LATEST = STATE_DIR / "latest.json"
# Written by ops/recover_session.sh when IWCS answers a login with "Your account
# is blocked". A terminal state on purpose: no amount of retrying clears it, and
# retrying is what produced it. Cleared by a human once the account is unblocked.
ACCOUNT_BLOCKED_FLAG = STATE_DIR / "iwcs_account_blocked.flag"


# ── effects boundary ─────────────────────────────────────────────────────────

class MonitorOps(Protocol):
    def container(self, name: str) -> Dict[str, Any]:
        """{running: bool, status: str, exit_code: int|None, started_at: str|None,
        finished_at: str|None}. Absent container -> running False, status 'absent'."""

    def tunnel_up_in(self, container: str) -> Optional[bool]:
        """ppp0 present in the container's routing table. None = cannot tell
        (container not running), which is NOT the same as False."""

    def storefront_ok_in(self, container: str, url: str, timeout: float) -> Optional[bool]:
        """HTTP 200 from StoreFront, probed FROM INSIDE the tunnel's network
        namespace. None = could not run the probe at all."""

    def now(self) -> float:
        ...


class SubprocessMonitorOps:
    """Production impl. Read-only docker/inspect/exec + one TCP connect."""

    def __init__(self, docker: Optional[list] = None):
        # sudo because the monitor runs as deathstar, who is not in the docker
        # group on this box (verified: docker.sock permission denied).
        self._docker = docker or ["sudo", "-n", "docker"]

    def _run(self, args: list, timeout: int = 20) -> subprocess.CompletedProcess:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout)

    def container(self, name: str) -> Dict[str, Any]:
        fmt = "{{.State.Running}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.StartedAt}}|{{.State.FinishedAt}}"
        r = self._run(self._docker + ["inspect", "-f", fmt, name])
        if r.returncode != 0:
            return {"running": False, "status": "absent", "exit_code": None,
                    "started_at": None, "finished_at": None}
        running, status, exit_code, started, finished = (r.stdout.strip().split("|") + [""] * 5)[:5]
        return {
            "running": running == "true",
            "status": status or "unknown",
            "exit_code": int(exit_code) if exit_code.lstrip("-").isdigit() else None,
            "started_at": started or None,
            "finished_at": finished or None,
        }

    def tunnel_up_in(self, container: str) -> Optional[bool]:
        r = self._run(self._docker + ["exec", container, "ip", "route"])
        if r.returncode != 0:
            return None
        return "ppp0" in (r.stdout or "")

    def storefront_ok_in(self, container: str, url: str, timeout: float) -> Optional[bool]:
        # Must run inside the container: the ppp0 routes to 10.101.116.0/25 live
        # in that netns only. Probing from the host always fails and would
        # report a false DEGRADED against a perfectly healthy tunnel.
        r = self._run(
            self._docker + ["exec", container, "curl", "-s", "-o", "/dev/null",
                            "-w", "%{http_code}", "--max-time", str(int(timeout)), url],
            timeout=int(timeout) + 10,
        )
        if r.returncode != 0:
            return None
        return (r.stdout or "").strip() == "200"

    def now(self) -> float:
        return time.time()


# ── helpers ──────────────────────────────────────────────────────────────────

def _parse_docker_ts(ts: Optional[str]) -> Optional[float]:
    """Docker RFC3339 with nanoseconds -> epoch seconds. None on the zero value."""
    if not ts or ts.startswith("0001-01-01"):
        return None
    cleaned = ts.replace("Z", "+00:00")
    if "." in cleaned:
        head, rest = cleaned.split(".", 1)
        frac = "".join(c for c in rest if c.isdigit())[:6]
        tail = rest[len(frac):] if not rest[len(frac):].isdigit() else ""
        offset = ""
        for marker in ("+", "-"):
            if marker in rest:
                offset = rest[rest.index(marker):]
                break
        cleaned = f"{head}.{frac}{offset or tail}"
    try:
        from datetime import datetime
        return datetime.fromisoformat(cleaned).timestamp()
    except ValueError:
        return None


# ── nodes ────────────────────────────────────────────────────────────────────

def probe_app(state: Dict[str, Any]) -> Dict[str, Any]:
    """Is the CAO agents container serving? This is the layer that holds the
    Gmail OAuth grant, and it is INDEPENDENT of the VPN -- it reaches Google
    over the public internet, so it stays healthy while the tunnel is dead."""
    ops: MonitorOps = state["ops"]
    c = ops.container(APP_CONTAINER)
    return {"app": c, "app_running": bool(c["running"])}


def probe_vpn_container(state: Dict[str, Any]) -> Dict[str, Any]:
    ops: MonitorOps = state["ops"]
    c = ops.container(VPN_CONTAINER)
    out: Dict[str, Any] = {"vpn_container": c, "vpn_container_running": bool(c["running"])}
    if not c["running"]:
        # Exit code 1 after a long uptime is the signature of the gateway's own
        # 8h auth-timeout hangup, not a crash. Record it, never act on it.
        out["vpn_exit_code"] = c["exit_code"]
        out["vpn_finished_at"] = c["finished_at"]
    return out


def probe_tunnel(state: Dict[str, Any]) -> Dict[str, Any]:
    """Tunnel liveness keys ONLY on the ppp0 interface, never on an app-layer
    probe. Conflating a busy StoreFront with a dead tunnel tore down a healthy
    6-minute session on 2026-07-05."""
    ops: MonitorOps = state["ops"]
    if not state.get("vpn_container_running"):
        return {"tunnel_up": False, "tunnel_unknown": False}
    up = ops.tunnel_up_in(VPN_CONTAINER)
    if up is None:
        # Cannot determine -> fail closed to "unknown", not to "up".
        return {"tunnel_up": False, "tunnel_unknown": True}
    return {"tunnel_up": bool(up), "tunnel_unknown": False}


def probe_session_budget(state: Dict[str, Any]) -> Dict[str, Any]:
    """How much of the FortiGate 8h session ceiling is left. Only meaningful
    while the tunnel is actually up."""
    ops: MonitorOps = state["ops"]
    if not state.get("tunnel_up"):
        return {"tunnel_age_s": None, "tunnel_budget_remaining_s": None, "expiry_imminent": False}
    started = _parse_docker_ts((state.get("vpn_container") or {}).get("started_at"))
    if started is None:
        return {"tunnel_age_s": None, "tunnel_budget_remaining_s": None, "expiry_imminent": False}
    age = max(0.0, ops.now() - started)
    remaining = max(0.0, AUTH_TIMEOUT_S - age)
    return {
        "tunnel_age_s": round(age),
        "tunnel_budget_remaining_s": round(remaining),
        "expiry_imminent": remaining <= EXPIRY_WARN_S,
    }


def probe_storefront(state: Dict[str, Any]) -> Dict[str, Any]:
    """Reachability THROUGH the tunnel. Reported as its own layer and never
    folded into the tunnel verdict. Skipped entirely when the tunnel is down --
    probing a dead tunnel tells us nothing and costs 8s per cron tick."""
    ops: MonitorOps = state["ops"]
    if not state.get("tunnel_up"):
        return {"storefront_reachable": None}
    return {"storefront_reachable": ops.storefront_ok_in(VPN_CONTAINER, STOREFRONT_URL, 8.0)}


def probe_iwcs_window(state: Dict[str, Any]) -> Dict[str, Any]:
    """Is the IWCS window actually THERE on :99 — the thing the RPA drives.

    Every other probe here checks the plumbing TO IWCS (container, tunnel,
    StoreFront). None of them checks IWCS itself, so `overall: GREEN` meant "the
    network path is healthy", while `run_reconcile.sh` reads it as "the RPA can
    work". Measured over winin_process_ledger, those are not the same thing: 43
    search runs died with "IWCS window not found" in 5 bursts, and the monitor
    read GREEN through them. The 2026-07-27 17:57 burst followed a tunnel flap
    (17:50 DEGRADED -> 17:55 GREEN, tunnel_age_s=78) that the published Chrome
    session did not survive; the 10:17 burst had a healthy tunnel the whole way.
    Different causes, same consequence: the driver kept launching runs into a
    session that could not serve them, ~12 in a row, each holding the shared
    Citrix lock.

    Uses the PRODUCTION locator (`normalize_window._window_id`, the same call
    `normalize_layout` makes) rather than its own xdotool invocation — a probe
    that looks for the window differently than the RPA does can disagree with it,
    which is the whole failure this is meant to prevent.

    Fail-OPEN on probe error (None, not False): the RPA already fails closed on a
    missing window, so a broken probe must not be able to halt reconciliation on
    its own. Only an affirmative absence degrades.
    """
    if not state.get("tunnel_up"):
        return {"iwcs_window_present": None}
    try:
        from winin_worker.normalize_window import _window_id, _xdo
        wid = _window_id(IWCS_DISPLAY)
        present = bool(wid)
        # An IWCS window is not the same as a LOGGED-IN one: the window signatures
        # match "Integrated Wallet :: Login" too. Distinguish, because the dashboard
        # means "logged in" when it says connected.
        logged_in = False
        if present:
            try:
                title = _xdo(IWCS_DISPLAY, ["getwindowname", wid]) or ""
            except Exception:
                title = ""
            t = title.strip().lower()
            logged_in = bool(t) and ("wallet" in t or "iwcs" in t) and "login" not in t
        if logged_in:
            _refresh_session_warm_marker()
        return {"iwcs_window_present": present, "iwcs_logged_in": logged_in}
    except Exception as err:                      # probe broken != session down
        log.warning("monitor: IWCS window probe failed (%s) — not degrading", err)
        return {"iwcs_window_present": None}


def _refresh_session_warm_marker() -> None:
    """Keep `session_warm.json` current while an authenticated console is up.

    The dashboard computes "Connected to IWCS" as tunnel_up AND this marker being
    younger than the ~8h FortiGate ceiling. But ops/warm_session.py only writes it
    on a successful LOGIN, so the marker is a login-EVENT timestamp being read as a
    LIVENESS signal. Those diverge exactly when things are going well: a session
    that stays healthy never needs a re-login, so nothing refreshes the marker, and
    at 8h the dashboard declares a perfectly good console "cold".

    That happened on 2026-07-28 — marker written 09:42 on a real login, session
    warm and working all day (two deposits reconciled through it), dashboard
    reporting "VPN tunnel is up, but there is no logged-in IWCS session" from ~17:42
    while the console sat on Customer search.

    The monitor already looks at the screen every 5 minutes, so it is the right
    place to keep the marker honest. Refreshed ONLY when a genuinely authenticated
    console is observed — never on a login page, never on a bare window — so a dead
    session still ages out and reads cold, which is the behaviour that matters.
    """
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        (STATE_DIR / "session_warm.json").write_text(
            json.dumps({"session_ready": True, "ts": int(time.time()),
                        "source": "monitor.probe_iwcs_window"}))
    except OSError as err:
        log.warning("monitor: could not refresh session_warm marker (%s)", err)


def classify(state: Dict[str, Any]) -> Dict[str, Any]:
    """Collapse the layers into one verdict plus the action a HUMAN should take.
    `action` is advisory text written to the ledger; nothing consumes it to
    trigger an effect."""
    app = state.get("app_running")
    tunnel = state.get("tunnel_up")
    unknown = state.get("tunnel_unknown")
    sf = state.get("storefront_reachable")
    window = state.get("iwcs_window_present")

    if not app:
        overall, action = "DOWN", "APP_DOWN: CAO agents container is not running. Inbox polling is stopped."
    elif unknown:
        overall, action = "UNKNOWN", "PROBE_FAILED: could not read the tunnel state. Investigate before assuming either way."
    elif not tunnel:
        overall, action = "DEGRADED", (
            "NEEDS_GO_AHEAD: app and inbox are healthy, VPN tunnel is down. "
            "Email ingest and the ledger keep working; only IWCS execute is blocked. "
            "Reconnect is a HUMAN decision -- one attempt, on explicit go-ahead."
        )
    elif sf is False:
        overall, action = "DEGRADED", "TUNNEL_UP_STOREFRONT_UNREACHABLE: tunnel healthy, StoreFront not answering. Do NOT cycle the tunnel."
    elif window is False:
        overall, action = "DEGRADED", (
            "SESSION_UP_IWCS_WINDOW_GONE: the network path is healthy but the IWCS "
            "window is not on :99, so the RPA cannot drive anything. Re-warm the "
            "session (ops/warm_session.py); do NOT cycle the tunnel, it is fine."
        )
    # ── Not authenticated is not OK, and used to read GREEN ──────────────────
    #
    # Everything above this line asks whether the plumbing to IWCS is healthy.
    # `iwcs_logged_in` is the only probe that asks whether anyone is actually
    # INSIDE IWCS, and until 2026-07-31 the rollup did not consult it at all.
    #
    # Measured that day: the session stopped being authenticated at 08:45Z and
    # this function returned GREEN/OK for nine and a half hours straight, while
    # a window sat on the login page and the warmkeeper burned a re-warm every
    # ten minutes against it. Nothing escalated, because nothing was allowed to.
    # A rollup that can say OK while nobody is logged in is not reporting on the
    # money path, it is reporting on the network.
    elif ACCOUNT_BLOCKED_FLAG.exists():
        overall, action = "DOWN", (
            "IWCS_ACCOUNT_BLOCKED: IWCS rejected the login with 'Your account is blocked'. "
            "This is NOT recoverable from this box and retrying makes it worse -- re-warm is "
            "halted until the flag is cleared. Winin/IGT must unblock the IWCS operator "
            f"account. Evidence and timestamp: {ACCOUNT_BLOCKED_FLAG}"
        )
    elif state.get("iwcs_logged_in") is False:
        overall, action = "DEGRADED", (
            "IWCS_WINDOW_PRESENT_NOT_AUTHENTICATED: a window is on :99 but it is the login "
            "page, so the RPA cannot drive anything. Check recover.log for the last "
            "WARM_SESSION_RESULT before re-warming again; a repeated failure here is a "
            "credential or account-state problem, not a session problem."
        )
    elif state.get("expiry_imminent"):
        mins = round((state.get("tunnel_budget_remaining_s") or 0) / 60)
        overall, action = "GREEN", f"EXPIRY_WARNING: FortiGate will force-drop this session in ~{mins} min (8h auth-timeout). Schedule a deliberate reconnect."
    else:
        overall, action = "GREEN", "OK"

    return {"overall": overall, "action": action}


def record(state: Dict[str, Any]) -> Dict[str, Any]:
    """Append-only ledger + a latest.json for the dashboard to read."""
    ops: MonitorOps = state["ops"]
    row = {
        "ts": ops.now(),
        "overall": state.get("overall"),
        "action": state.get("action"),
        "app_running": state.get("app_running"),
        "app_status": (state.get("app") or {}).get("status"),
        "vpn_container_running": state.get("vpn_container_running"),
        "vpn_container_status": (state.get("vpn_container") or {}).get("status"),
        "vpn_exit_code": state.get("vpn_exit_code"),
        "vpn_finished_at": state.get("vpn_finished_at"),
        "tunnel_up": state.get("tunnel_up"),
        "tunnel_unknown": state.get("tunnel_unknown"),
        "tunnel_age_s": state.get("tunnel_age_s"),
        "tunnel_budget_remaining_s": state.get("tunnel_budget_remaining_s"),
        "expiry_imminent": state.get("expiry_imminent"),
        "storefront_reachable": state.get("storefront_reachable"),
        # The layer the RPA actually drives. Recorded as its own column, not
        # folded into `overall`, so a later "why did the driver stop" question is
        # answerable from the ledger instead of from correlation guesswork.
        "iwcs_window_present": state.get("iwcs_window_present"),
        "iwcs_logged_in": state.get("iwcs_logged_in"),
    }
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        with LEDGER.open("a") as fh:
            fh.write(json.dumps(row) + "\n")
        LATEST.write_text(json.dumps(row, indent=2))
        row["_persisted"] = True
    except OSError as e:
        # Never let a full/unwritable disk turn the monitor into a failure that
        # someone might "fix" by restarting the access chain.
        row["_persisted"] = False
        row["_persist_error"] = str(e)
    return {"row": row}


def build_graph():
    g = StateGraph(MonitorState)
    g.add_node("probe_app", probe_app)
    g.add_node("probe_vpn_container", probe_vpn_container)
    g.add_node("probe_tunnel", probe_tunnel)
    g.add_node("probe_session_budget", probe_session_budget)
    g.add_node("probe_storefront", probe_storefront)
    g.add_node("probe_iwcs_window", probe_iwcs_window)
    g.add_node("classify", classify)
    g.add_node("record", record)

    g.set_entry_point("probe_app")
    g.add_edge("probe_app", "probe_vpn_container")
    g.add_edge("probe_vpn_container", "probe_tunnel")
    g.add_edge("probe_tunnel", "probe_session_budget")
    g.add_edge("probe_session_budget", "probe_storefront")
    g.add_edge("probe_storefront", "probe_iwcs_window")
    g.add_edge("probe_iwcs_window", "classify")
    g.add_edge("classify", "record")
    g.add_edge("record", END)
    # No remediation node, and no edge out of classify that reaches an effect.
    return g.compile()


def run_once(ops: Optional[MonitorOps] = None) -> Dict[str, Any]:
    graph = build_graph()
    final = graph.invoke({"ops": ops or SubprocessMonitorOps()})
    return final.get("row", {})


if __name__ == "__main__":
    r = run_once()
    print(json.dumps(r))
