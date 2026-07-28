"""LangGraph subgraph for the IWCS ACCESS chain (VPN → console login).

Why this exists
===============
Getting to the IWCS operator console is itself RPA — a multi-step, gated,
fail-closed sequence — and the platform rule is that **all** RPA is
LangGraph-driven. This module replaces the imperative `ops/reach_and_login.sh`
orchestration with a deterministic `StateGraph`, in the same node style as
`deposit_subgraph.py` / `voucher_subgraph.py`:

  preflight → connect_vpn → wait_tunnel → storefront_login → launch_wfica
    → wait_render → accept_eula (conditional) → locate_fields → iwcs_login
    → verify_logged_in

Proven end-to-end 2026-07-04 (the bash chain landed authenticated on the IWCS
Customer Search console). This graph drives the *same* effectors, but as nodes.

Injectable seam
===============
Every OS side-effect (openfortivpn, wfica, Xvfb, Playwright, tesseract, xdotool)
is behind the `AccessOps` protocol. Production uses `SubprocessAccessOps`
(shells out with the exact proven commands); tests inject a fake and exercise
the whole state machine offline — no VPN, no display, no lockout risk.

Safety invariants (unchanged from the bash chain)
=================================================
* ONE VPN attempt. `preflight` refuses if the box is not clean; a tunnel that
  doesn't finalize is a hard stop, no retry.
* SINGLE credentialed login submission. If the login fields can't be
  confidently located, the graph types NOTHING (fail-closed) — the account is
  never touched, so no failed-login / lockout is consumed.
* No credential is hardcoded; user/pass arrive in state, read from `.env` by
  the entrypoint at runtime.
* TEARDOWN is owned by the runner (try/finally around `.invoke`) / the parent
  graph, NOT by this subgraph — because when composed with the deposit/voucher
  legs the live wfica session must stay UP after login. See `iwcs_graph.py`.
"""

from __future__ import annotations

import difflib
import logging
import os
import shlex
import socket
import subprocess
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional, Protocol, Sequence, TypedDict

log = logging.getLogger(__name__)


# ─── Grounded constants ────────────────────────────────────────────────────────

STOREFRONT_PORT     = 80          # 443 is down on this StoreFront; 80 verified
TUNNEL_TIMEOUT      = 150.0       # s to wait for route+TCP after connect (no retry)
RENDER_TIMEOUT      = 40.0        # s to wait for wfica to paint the session
EULA_TIMEOUT        = 25.0        # s to probe for the one-time Citrix EULA dialog
# s to wait for the IWCS login window AFTER the session paints. The render gate
# counts windows, which the "Connecting <ip>..." splash already satisfies, so the
# published app may still be negotiating. Waiting is free; a false "absent" costs
# a whole launch. Override with WININ_LOGIN_PAGE_TIMEOUT.
LOGIN_PAGE_TIMEOUT  = float(os.environ.get("WININ_LOGIN_PAGE_TIMEOUT", "90"))
LOGIN_TITLE_SUBSTR  = "integrated wallet :: login"   # the IWCS login page
WALLET_TITLE_SUBSTR = "wallet"    # any IWCS window carries this
_LOGIN_WORD         = "login"     # a wallet title WITHOUT this == past the login page


# ─── Injectable value types ────────────────────────────────────────────────────


@dataclass(frozen=True)
class StoreFrontOutcome:
    ok: bool
    ica_valid: bool
    ica_size: int
    error: Optional[str] = None


@dataclass(frozen=True)
class LoginFields:
    """Located login inputs (on the Xvfb display, screen pixels)."""
    ux: int
    uy: int
    px: int
    py: int
    method: str


@dataclass(frozen=True)
class EulaOutcome:
    present: bool
    accepted: bool
    detail: str = ""


# ─── Injectable seam ───────────────────────────────────────────────────────────


class AccessOps(Protocol):
    """Every OS effect in the access chain. Production shells out; tests fake."""

    def preflight_clean(self) -> bool: ...
    def connect_vpn(self) -> None: ...
    def tunnel_up(self) -> bool: ...
    def storefront_login(self, ica_path: str) -> StoreFrontOutcome: ...
    def launch_wfica(self, ica_path: str) -> None: ...
    def render_window_count(self) -> int: ...
    def dismiss_eula(self, timeout: float) -> EulaOutcome: ...
    def on_login_page(self) -> bool: ...
    def screenshot(self, path: str) -> None: ...
    def locate_login_fields(self, shot_path: str) -> Optional[LoginFields]: ...
    def submit_login(self, username: str, password: str, fields: LoginFields) -> bool: ...
    def window_titles(self) -> Sequence[str]: ...
    def teardown(self) -> None: ...


# ─── State ─────────────────────────────────────────────────────────────────────


class AccessState(TypedDict, total=False):
    # ── Inputs ──
    ops:              AccessOps        # the injected effector (required)
    iwcs_username:    str
    iwcs_password:    str
    ica_path:         str              # where the browser leg drops the .ica
    work_dir:         str              # artifact dir for screenshots
    tunnel_timeout:   float
    render_timeout:   float
    eula_timeout:     float
    idempotency_key:  Optional[str]
    sleep:            Callable[[float], None]   # injectable; not serialized

    # ── Progress markers ──
    tunnel_up:        bool
    ica_valid:        bool
    ica_size:         int
    rendered:         bool
    eula_present:     bool
    eula_accepted:    bool
    fields:           Optional[LoginFields]
    login_submitted:  bool
    logged_in:        bool

    # ── Terminal markers ──
    session_ready:    bool             # True == authenticated IWCS console is up
    already_authenticated: bool        # console was warm on arrival; no login submitted
    error:            Optional[str]

    # ── Housekeeping ──
    screenshots:      list[str]


# ─── helpers ────────────────────────────────────────────────────────────────────


def _sleep_of(state: AccessState) -> Callable[[float], None]:
    return state.get("sleep") or time.sleep


def _wait_for(predicate: Callable[[], bool], timeout: float, poll: float,
              sleep: Callable[[float], None]) -> bool:
    """Poll ``predicate`` until true or ``timeout`` elapses. Bounded, no retry."""
    waited = 0.0
    while True:
        try:
            if predicate():
                return True
        except Exception:  # a probe blip is not success; keep waiting within budget
            pass
        if waited >= timeout:
            return False
        sleep(poll)
        waited += poll


def _shot(state: AccessState, name: str) -> None:
    """Best-effort screenshot into work_dir; records the path. Never raises."""
    ops = state.get("ops")
    work = state.get("work_dir")
    if ops is None or not work:
        return
    path = os.path.join(work, name)
    try:
        ops.screenshot(path)
        state.setdefault("screenshots", []).append(path)
    except Exception as err:  # screenshots are diagnostic only
        log.debug("access: screenshot %s failed: %s", name, err)


# ─── Nodes ─────────────────────────────────────────────────────────────────────
# Linear spine; every node is a no-op once state['error'] is set, so a failed
# gate short-circuits the rest without conditional edges (same idiom as the
# deposit/voucher subgraphs). session_ready stays False unless verify passes.


def preflight(state: AccessState) -> AccessState:
    """Refuse to connect unless the box is clean (no openfortivpn / ppp0).
    ONE attempt discipline starts here."""
    state.setdefault("session_ready", False)
    state.setdefault("screenshots", [])
    ops = state.get("ops")
    if ops is None:
        state["error"] = "access: no AccessOps injected"
        return state
    if not ops.preflight_clean():
        state["error"] = "access: NOT CLEAN (openfortivpn/ppp0 present) — refusing to connect"
    return state


def connect_vpn(state: AccessState) -> AccessState:
    if state.get("error"):
        return state
    state["ops"].connect_vpn()
    log.info("access: launched ONE openfortivpn attempt")
    return state


def wait_tunnel(state: AccessState) -> AccessState:
    """GATE. Wait for route+TCP:80 to the StoreFront. Not up in budget → hard
    stop (no retry)."""
    if state.get("error"):
        return state
    ops = state["ops"]
    timeout = float(state.get("tunnel_timeout", TUNNEL_TIMEOUT))
    up = _wait_for(ops.tunnel_up, timeout, 1.0, _sleep_of(state))
    state["tunnel_up"] = up
    if not up:
        state["error"] = f"access: tunnel did not finalize in {timeout:.0f}s — no retry"
    return state


def storefront_login(state: AccessState) -> AccessState:
    """GATE. Drive the StoreFront browser (Playwright, HTTP:80) to a valid .ica.
    Single credentialed attempt (lockout-safe inside run_login)."""
    if state.get("error"):
        return state
    ica = state.get("ica_path")
    if not ica:
        state["error"] = "access: no ica_path configured"
        return state
    out = state["ops"].storefront_login(ica)
    state["ica_valid"] = out.ica_valid
    state["ica_size"] = out.ica_size
    if not out.ica_valid:
        state["error"] = (
            f"access: StoreFront did not yield a valid .ica "
            f"(ok={out.ok} size={out.ica_size} err={out.error})"
        )
    return state


def launch_wfica(state: AccessState) -> AccessState:
    if state.get("error"):
        return state
    state["ops"].launch_wfica(state["ica_path"])
    log.info("access: wfica launched (root Xvfb :99, MIT-SHM disabled)")
    return state


def wait_render(state: AccessState) -> AccessState:
    """GATE. Wait for wfica to paint the published session (>=2 windows)."""
    if state.get("error"):
        return state
    ops = state["ops"]
    timeout = float(state.get("render_timeout", RENDER_TIMEOUT))
    rendered = _wait_for(lambda: ops.render_window_count() >= 2, timeout, 1.0, _sleep_of(state))
    state["rendered"] = rendered
    _shot(state, "iwcs_render_pre_eula.png")
    if not rendered:
        state["error"] = f"access: wfica did not paint the session in {timeout:.0f}s"
    return state


def accept_eula(state: AccessState) -> AccessState:
    """CONDITIONAL — click Accept only if the one-time Citrix EULA is present.
    Absent is a normal outcome (already accepted), NOT an error."""
    if state.get("error"):
        return state
    timeout = float(state.get("eula_timeout", EULA_TIMEOUT))
    res = state["ops"].dismiss_eula(timeout)
    state["eula_present"] = res.present
    state["eula_accepted"] = res.accepted
    log.info("access: EULA present=%s accepted=%s (%s)", res.present, res.accepted, res.detail)
    _shot(state, "iwcs_render.png")
    return state


def locate_fields(state: AccessState) -> AccessState:
    """GATE + FAIL-CLOSED. Confirm we're on the IWCS login page, then locate the
    Username/Password inputs (OCR labels + connected-components boxes). If the
    fields can't be confidently located, set an error and type NOTHING — the
    account is never touched."""
    if state.get("error"):
        return state
    ops = state["ops"]
    # The >=2-window render gate is satisfied by the Citrix CONNECTING splash, so
    # reaching here does NOT mean the published app has finished connecting.
    # Proven live 2026-07-27: warm_session failed "login window absent" while the
    # captured frame read "Connecting 10.101.116.43..." — the probe raced the HDX
    # connect and the run was thrown away with the tunnel healthy. So wait for the
    # login window itself, bounded. This only ever WAITS: it types nothing and
    # consumes no login attempt, so the single-submission rule is untouched.
    # ALREADY AUTHENTICATED is success, not failure. This node waits for the LOGIN
    # page; when the console is already logged in that page never appears, so the
    # run died after 90s with "login window absent" on a perfectly good session.
    #
    # That cost a real outage on 2026-07-28. ops/warm_session.py only writes
    # /var/lib/winin-worker/monitor/session_warm.json when session_ready is true,
    # and the app computes "Connected to IWCS" as tunnel_up AND marker age < 8h.
    # The session stayed warm all day and therefore never needed a re-login, so
    # nothing refreshed the marker; the warmkeeper's re-warm at 17:31 hit this very
    # branch and failed. At 8h the marker went stale and the dashboard reported
    # "VPN tunnel is up, but there is no logged-in IWCS session" while the console
    # was sitting on Customer search. The marker was a LOGIN-EVENT timestamp being
    # read as a liveness signal.
    #
    # Same test verify_logged_in uses, so there is one definition of "authenticated".
    # Types NOTHING and consumes no login attempt, so the single-submission rule and
    # the 2-strike lockout guard are untouched.
    titles = [t.strip() for t in (ops.window_titles() or []) if t and t.strip()]
    if any(WALLET_TITLE_SUBSTR in t.lower() and _LOGIN_WORD not in t.lower()
           for t in titles):
        state["already_authenticated"] = True
        log.info("access: console ALREADY authenticated (titles=%r) — skipping login",
                 titles)
        return state

    timeout = float(state.get("login_page_timeout", LOGIN_PAGE_TIMEOUT))
    if not _wait_for(ops.on_login_page, timeout, 2.0, _sleep_of(state)):
        state["error"] = (
            f"access: IWCS login window absent after {timeout:.0f}s — not on the "
            f"login page (windows: {list(ops.window_titles())[:6]})")
        return state
    shot = os.path.join(state.get("work_dir", "/tmp"), "iwcs_loginpage.png")
    try:
        ops.screenshot(shot)
        state.setdefault("screenshots", []).append(shot)
    except Exception as err:
        state["error"] = f"access: could not screenshot login page: {err}"
        return state
    fields = ops.locate_login_fields(shot)
    state["fields"] = fields
    if fields is None:
        state["error"] = (
            "access: login field location FAILED — typing nothing (fail-closed). "
            "Account untouched; no failed-login consumed."
        )
    else:
        log.info("access: located fields via [%s] username=(%d,%d) password=(%d,%d)",
                 fields.method, fields.ux, fields.uy, fields.px, fields.py)
    return state


def iwcs_login(state: AccessState) -> AccessState:
    """SINGLE credentialed submission — no retry regardless of outcome."""
    if state.get("error"):
        return state
    if state.get("already_authenticated"):
        # locate_fields found an authenticated console. Submitting here would spend
        # a login attempt against a 2-strike account for no reason.
        return state
    user = (state.get("iwcs_username") or "").strip()
    pw = state.get("iwcs_password") or ""
    fields = state.get("fields")
    if not user or not pw:
        state["error"] = "access: no IWCS credentials in state — refusing to submit"
        return state
    if fields is None:  # defensive; locate_fields already gates this
        state["error"] = "access: no located fields — refusing to submit"
        return state
    _shot(state, "iwcs_prelogin.png")
    # submit_login fills the form, VERIFIES the username box, and submits only
    # if verification passes. False ⇒ it aborted before submitting (focus lost /
    # field mismatch) — treat as a fail-closed error, NOT a consumed login.
    submitted = state["ops"].submit_login(user, pw, fields)   # types + verify + single Enter
    if not submitted:
        state["error"] = (
            "access: pre-submit field verification FAILED — the username box did not "
            "read back as the expected operator (form shifted or focus lost). Login NOT "
            "attempted; no failed-login consumed."
        )
        return state
    state["login_submitted"] = True
    log.info("access: IWCS login submitted ONCE as %s", user)
    return state


def verify_logged_in(state: AccessState) -> AccessState:
    """GATE. Success == an IWCS window whose title dropped the login marker
    (e.g. 'Integrated Wallet :: Customer search'). session_ready is the contract
    the parent graph gates the deposit/voucher legs on."""
    if state.get("error"):
        return state
    _shot(state, "iwcs_afterlogin.png")
    titles = [t.strip() for t in state["ops"].window_titles() if t and t.strip()]
    logged_in = any(
        WALLET_TITLE_SUBSTR in t.lower() and _LOGIN_WORD not in t.lower()
        for t in titles
    )
    state["logged_in"] = logged_in
    state["session_ready"] = logged_in
    if not logged_in:
        state["error"] = (
            "access: post-login titles do not show an authenticated IWCS console "
            f"(titles={titles!r}) — login may have failed / lockout / error"
        )
    else:
        log.info("access: authenticated IWCS console up (titles=%r)", titles)
    return state


# ─── Graph builder ─────────────────────────────────────────────────────────────


ACCESS_ORDER = [
    "preflight", "connect_vpn", "wait_tunnel", "storefront_login",
    "launch_wfica", "wait_render", "accept_eula", "locate_fields",
    "iwcs_login", "verify_logged_in",
]

_ACCESS_NODES = {
    "preflight": preflight,
    "connect_vpn": connect_vpn,
    "wait_tunnel": wait_tunnel,
    "storefront_login": storefront_login,
    "launch_wfica": launch_wfica,
    "wait_render": wait_render,
    "accept_eula": accept_eula,
    "locate_fields": locate_fields,
    "iwcs_login": iwcs_login,
    "verify_logged_in": verify_logged_in,
}


def build_access_graph():
    """Compile the access subgraph. langgraph is imported lazily so importing
    this module (for node-level unit tests) never requires langgraph.

    NOTE: no teardown node here on purpose — the VPN/wfica session must survive
    past login when composed with the deposit/voucher legs. Teardown is the
    runner's (try/finally) / parent graph's responsibility.
    """
    from langgraph.graph import END, StateGraph

    b = StateGraph(AccessState)
    for name in ACCESS_ORDER:
        b.add_node(name, _ACCESS_NODES[name])
    b.set_entry_point(ACCESS_ORDER[0])
    for a, c in zip(ACCESS_ORDER, ACCESS_ORDER[1:]):
        b.add_edge(a, c)
    b.add_edge(ACCESS_ORDER[-1], END)
    return b.compile()


# ─── Production AccessOps: the proven subprocess effectors ──────────────────────


@dataclass
class SubprocessConfig:
    display: str = ":99"
    vpn_conf: str = "/etc/winin-worker/vpn.conf"
    storefront_ip: str = "10.101.116.41"
    venv_python: str = ""          # python w/ playwright (diag_playwright_login.py)
    ops_dir: str = ""              # workers/winin-citrix/ops
    env_path: str = ""             # .env for diag_playwright_login.py (WININ_ENV)
    work_dir: str = "/tmp/winin-ops"
    vpn_log: str = ""              # defaults to work_dir/vpn.log
    ica_home: str = "/var/lib/winin-worker"
    icaroot: str = "/opt/Citrix/ICAClient"
    screen: str = "1920x1080x24"


class SubprocessAccessOps:
    """Production AccessOps — the exact commands proven by ops/reach_and_login.sh,
    now driven as graph effectors. sudo is used ONLY for openfortivpn / Xvfb /
    wfica. Nothing here is hardcoded credential-wise; creds flow through state."""

    def __init__(self, cfg: SubprocessConfig):
        self.cfg = cfg
        self._vpn_proc: Optional[subprocess.Popen] = None
        self._xvfb_proc: Optional[subprocess.Popen] = None
        self._wfica_proc: Optional[subprocess.Popen] = None
        if not cfg.vpn_log:
            cfg.vpn_log = os.path.join(cfg.work_dir, "vpn.log")
        os.makedirs(cfg.work_dir, exist_ok=True)

    # -- small process helpers --
    def _run(self, args: Sequence[str], **kw) -> subprocess.CompletedProcess:
        return subprocess.run(list(args), capture_output=True, text=True, **kw)

    def _disp_env(self) -> dict:
        return {"DISPLAY": self.cfg.display, "PATH": "/usr/bin:/bin"}

    def _vpn_sig(self) -> str:
        return f"openfortivpn -c {self.cfg.vpn_conf}"

    # -- AccessOps --
    def preflight_clean(self) -> bool:
        if self._run(["pgrep", "-x", "openfortivpn"]).returncode == 0:
            return False
        if self._run(["pgrep", "-f", self._vpn_sig()]).returncode == 0:
            return False
        if self._run(["ip", "link", "show", "ppp0"]).returncode == 0:
            return False
        return True

    def connect_vpn(self) -> None:
        logf = open(self.cfg.vpn_log, "ab")
        # sudo setsid so the tunnel outlives this call; ONE attempt.
        self._vpn_proc = subprocess.Popen(
            ["sudo", "setsid", "openfortivpn", "-c", self.cfg.vpn_conf],
            stdout=logf, stderr=subprocess.STDOUT,
        )

    def tunnel_up(self) -> bool:
        # route present AND a TCP connect to StoreFront:80 succeeds.
        route = self._run(["ip", "route"])
        if "ppp0" not in (route.stdout or ""):
            return False
        try:
            with socket.create_connection((self.cfg.storefront_ip, STOREFRONT_PORT), timeout=3):
                return True
        except OSError:
            return False

    def storefront_login(self, ica_path: str) -> StoreFrontOutcome:
        import json
        script = os.path.join(self.cfg.ops_dir, "diag_playwright_login.py")
        env = dict(os.environ)
        env["WININ_ENV"] = self.cfg.env_path
        env["WININ_WORK"] = self.cfg.work_dir
        env.setdefault("PLAYWRIGHT_BROWSERS_PATH",
                       os.path.join(os.path.dirname(self.cfg.ops_dir), ".pw-browsers"))
        py = self.cfg.venv_python or "python3"
        r = self._run([py, script, ica_path], env=env, timeout=300)
        ok = valid = False
        size = 0
        err = None
        for line in (r.stdout or "").splitlines():
            if line.startswith("PLAYWRIGHT_RESULT "):
                try:
                    d = json.loads(line[len("PLAYWRIGHT_RESULT "):])
                    ok, valid = bool(d.get("ok")), bool(d.get("ica_valid"))
                    size, err = int(d.get("ica_size", 0)), d.get("error")
                except Exception:
                    pass
        if not valid and err is None:
            err = (r.stderr or "").strip()[-300:] or "no PLAYWRIGHT_RESULT line"
        return StoreFrontOutcome(ok=ok, ica_valid=valid, ica_size=size, error=err)

    def launch_wfica(self, ica_path: str) -> None:
        # Fresh Xvfb as ROOT with MIT-SHM disabled (cross-user shm otherwise
        # crashes wfica with BadAccess(MIT-SHM) at HDX render), then wfica.
        self._run(["sudo", "pkill", "-f", f"Xvfb {self.cfg.display}"])
        time.sleep(1)
        self._xvfb_proc = subprocess.Popen(
            ["sudo", "Xvfb", self.cfg.display, "-screen", "0", self.cfg.screen,
             "-ac", "-extension", "MIT-SHM"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        time.sleep(3)
        wlog = open(os.path.join(self.cfg.work_dir, "wfica.log"), "ab")
        self._wfica_proc = subprocess.Popen(
            ["sudo", "env", f"HOME={self.cfg.ica_home}", f"ICAROOT={self.cfg.icaroot}",
             f"DISPLAY={self.cfg.display}", os.path.join(self.cfg.icaroot, "wfica"), ica_path],
            stdout=wlog, stderr=subprocess.STDOUT,
        )

    def render_window_count(self) -> int:
        r = self._run(["xwininfo", "-display", self.cfg.display, "-tree", "-root"])
        # count named top-level windows: lines like  0xNNN "Title": (...)
        return sum(1 for ln in (r.stdout or "").splitlines()
                   if '0x' in ln and '"' in ln and '":' in ln)

    def dismiss_eula(self, timeout: float) -> EulaOutcome:
        from .eula import dismiss_eula_if_present, XdotoolWindowOps
        r = dismiss_eula_if_present(XdotoolWindowOps(self.cfg.display), timeout=timeout, poll=1.0)
        return EulaOutcome(present=r.present, accepted=r.accepted, detail=r.detail)

    def _tree(self) -> str:
        return self._run(["xwininfo", "-display", self.cfg.display, "-tree", "-root"]).stdout or ""

    def on_login_page(self) -> bool:
        return LOGIN_TITLE_SUBSTR in self._tree().lower()

    def screenshot(self, path: str) -> None:
        self._run(["import", "-display", self.cfg.display, "-window", "root", path])

    def locate_login_fields(self, shot_path: str) -> Optional[LoginFields]:
        script = os.path.join(self.cfg.ops_dir, "locate_fields.sh")
        r = self._run(["bash", script, shot_path])
        parts = (r.stdout or "").split()
        if len(parts) < 4 or parts[0] == "FAIL":
            return None
        try:
            ux, uy, px, py = (int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3]))
        except ValueError:
            return None
        method = parts[4] if len(parts) > 4 else "ocr+cc"
        return LoginFields(ux, uy, px, py, method)

    def submit_login(self, username: str, password: str, fields: LoginFields) -> bool:
        """Fill username→(Tab)→password, VERIFY the username box reads back as
        the operator, and only then submit. Returns True iff a login was
        actually submitted; False if the pre-submit guard aborted (no attempt
        consumed against the shared account)."""
        env = self._disp_env()

        def xdo(*args: str, after: float = 0.3):
            self._run(["xdotool", *args], env=env)
            if after:
                time.sleep(after)

        # Username field: focus, clear, type.
        xdo("mousemove", "--sync", str(fields.ux), str(fields.uy), after=0.4)
        xdo("click", "1", after=0.5)
        xdo("key", "--clearmodifiers", "ctrl+a", after=0.1)
        xdo("key", "--clearmodifiers", "Delete", after=0.2)
        xdo("type", "--clearmodifiers", "--delay", "60", username, after=0.3)
        # Move to the password field with Tab, NOT a second click.
        # 2026-07-14: the click-on-(px,py) approach frequently failed to move
        # focus (coords land just outside the input), so the subsequent
        # ctrl+a+type overwrote the USERNAME field with the password and left
        # the real password box empty — every submit went out as
        # username=<password>, password="" → "Invalid username or bad password".
        # Tab honors the form's username→password tab order and is coordinate-
        # independent. (No Escape — it can blur/commit unpredictably.)
        xdo("key", "--clearmodifiers", "Tab", after=0.4)
        xdo("key", "--clearmodifiers", "ctrl+a", after=0.1)
        xdo("key", "--clearmodifiers", "Delete", after=0.2)
        xdo("type", "--clearmodifiers", "--delay", "60", password, after=0.3)

        # ── PRE-SUBMIT GUARD ────────────────────────────────────────────────
        # Read the (plaintext) username field back and confirm it still holds
        # the operator name — NOT the password. If focus was ever lost the box
        # now contains the password; abort WITHOUT submitting so no failed login
        # is burned against the shared account (this is exactly the bug that
        # locked c.devarona on 2026-07-14). Fail-closed: unreadable ⇒ no submit.
        readback = self._read_plaintext_field(fields.ux, fields.uy)
        r_norm = readback.strip().lower()
        u_norm = username.strip().lower()
        to_user = difflib.SequenceMatcher(None, r_norm, u_norm).ratio()
        to_pass = (difflib.SequenceMatcher(None, r_norm, password.strip().lower()).ratio()
                   if password else 0.0)
        if to_user < 0.7 or to_pass > 0.6:
            log.error(
                "access: PRE-SUBMIT GUARD tripped — username field OCR=%r "
                "(match-to-username=%.2f, match-to-password=%.2f). NOT submitting; "
                "no login attempt consumed, operator account protected.",
                readback, to_user, to_pass,
            )
            return False
        log.info("access: pre-submit check OK — username field reads %r", readback)

        # SINGLE submit — no retry.
        xdo("key", "--clearmodifiers", "Return", after=8.0)
        return True

    def _read_plaintext_field(self, cx: int, cy: int, w: int = 220, h: int = 30) -> str:
        """OCR one plaintext input field centered on (cx, cy) — used only to
        verify the (unmasked) username box before submitting. Returns "" on any
        failure (caller treats empty as verification failure = fail-closed)."""
        shot = os.path.join(self.cfg.work_dir, "field_readback.png")
        crop = os.path.join(self.cfg.work_dir, "field_readback_crop.png")
        try:
            self._run(["import", "-display", self.cfg.display, "-window", "root", shot])
            self._run(["convert", shot, "-crop",
                       f"{w}x{h}+{max(0, cx - w // 2)}+{max(0, cy - h // 2)}",
                       "+repage", "-resize", "300%", crop])
            r = self._run(["tesseract", crop, "-", "--psm", "7"])
            return (r.stdout or "").strip()
        except Exception as err:  # noqa: BLE001 — any failure ⇒ fail-closed
            log.warning("access: username readback failed (fail-closed): %s", err)
            return ""

    def window_titles(self) -> list[str]:
        import re
        return re.findall(r'"([^"]*)"', self._tree())

    def teardown(self) -> None:
        cfg = self.cfg
        self._run(["sudo", "pkill", "-INT", "-f", self._vpn_sig()])
        for _ in range(15):
            if self._run(["pgrep", "-f", self._vpn_sig()]).returncode != 0:
                break
            time.sleep(1)
        self._run(["sudo", "pkill", "-TERM", "-f", self._vpn_sig()])
        self._run(["sudo", "pkill", "-9", "-f", "wfica"])
        self._run(["sudo", "pkill", "-9", "-f", f"Xvfb {cfg.display}"])
        time.sleep(1)


def build_subprocess_ops(worker_dir: str, *, display: str = ":99",
                         vpn_conf: str = "/etc/winin-worker/vpn.conf",
                         storefront_ip: str = "10.101.116.41",
                         work_dir: str = "/tmp/winin-ops") -> SubprocessAccessOps:
    """Wire a SubprocessAccessOps from a worker directory using the repo layout."""
    ops_dir = os.path.join(worker_dir, "ops")
    venv = os.path.join(worker_dir, ".venv-diag", "bin", "python")
    env_path = os.environ.get("WININ_ENV", os.path.join(worker_dir, ".env"))
    cfg = SubprocessConfig(
        display=display, vpn_conf=vpn_conf, storefront_ip=storefront_ip,
        venv_python=venv if os.path.exists(venv) else "python3",
        ops_dir=ops_dir, env_path=env_path, work_dir=work_dir,
    )
    return SubprocessAccessOps(cfg)
