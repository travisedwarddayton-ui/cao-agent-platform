"""A logged-out IWCS must be re-authenticated IN PLACE, never rebuilt.

WHAT HAPPENED (2026-08-05)
─────────────────────────
IWCS idled out to `login.faces`. The Citrix session underneath was perfectly
healthy — `iwcs_window_present: True`, the browser open on the login form. The
entire remedy was typing into a form already on screen.

Instead the self-heal called `/iwcs-full-login`, which opens with:

    subprocess.run(["pkill", "-f", "wfica"])     # kills the live Citrix session

...and then rebuilds everything through StoreFront. That attempt failed with
`published tile 'PR-ST-IWCS' did not appear after login`, so the net result was:
a working session destroyed, a login spent on the SHARED AD account, the auth
latch tripped, every money endpoint 503ing, and deposits piling up — all to
recover from a form fill.

Two deposits sat outstanding behind it (7873077677 $12.00, 7875647969 $10.00),
both held with "could not reach the Customer search page (visible screen is
'login')".

THE DEFECT was not the logout. It was that the ONLY recovery available was
disproportionate to the failure and destroyed the thing that still worked. The
same escalation shape as every other defect this session: a heavy remedy wired
to a light fault, with no lighter path beside it.

WHAT THESE TESTS PIN
  * /iwcs-full-login REFUSES to tear down a session that is still there
  * ...unless force=true, so a genuine rebuild stays possible
  * /iwcs-relogin exists, and never touches wfica or StoreFront
  * it refuses when there is NO window (nothing to re-authenticate)
  * already-authenticated is a no-op, so polling cannot burn login attempts
    against a TWO-STRIKE account
"""
import inspect
import re
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import http_server as hs

FULL = inspect.getsource(hs.iwcs_full_login)
RELOGIN = inspect.getsource(hs.iwcs_relogin)


def _code_lines(src):
    """Source lines with comments AND the docstring removed.

    Both deliberately NAME the things being forbidden ("never kills wfica",
    "no StoreFront"), so scanning raw text flags the prose that documents the
    fix as though it were the bug.
    """
    import ast
    import textwrap

    body = textwrap.dedent(src)
    try:
        fn = ast.parse(body).body[0]
        doc = ast.get_docstring(fn, clean=False)
    except Exception:
        doc = None
    lines = body.splitlines()
    if doc:                                   # blank out the docstring's span
        first = fn.body[0]
        for i in range(first.lineno - 1, (first.end_lineno or first.lineno)):
            lines[i] = ""
    return [(i, l) for i, l in enumerate(lines) if not l.strip().startswith("#")]


def test_the_lightweight_path_exists_at_all():
    """The gap: there was no way to re-auth without rebuilding."""
    assert "/iwcs-relogin" in [r.path for r in hs.app.routes]


def test_relogin_never_kills_wfica_or_touches_storefront():
    """If this ever fails, the light path has become the heavy one.

    Asserts on OPERATIONS, not on mentions — the log line deliberately says
    "wfica and StoreFront untouched", which is exactly the sort of prose a naive
    substring scan flags as the thing it is promising not to do.
    """
    body = "\n".join(l for _, l in _code_lines(RELOGIN))
    assert "pkill" not in body, "relogin kills processes — it must not"
    assert not re.search(r"\bsubprocess\.run\(", body), (
        "relogin spawns a process — the light path must only drive the display")
    assert "storefront_login" not in body, "relogin runs StoreFront — it must not"
    assert "STOREFRONT_TARGET_URL" not in body
    # wfica may be NAMED (the log line), but never operated on.
    assert not re.search(r"(kill|terminate|spawn|launch)\w*\([^)]*wfica", body)


def test_full_login_refuses_to_destroy_a_live_session():
    """The guard, and its ORDER: it must precede the teardown, not follow it."""
    code = _code_lines(FULL)
    guard = next((i for i, l in code if "_iwcs_window_present() and not force" in l), None)
    pkill = next((i for i, l in code if "pkill" in l and "subprocess.run" in l), None)
    assert guard is not None, "the destroy-a-live-session guard is gone"
    assert pkill is not None, "expected a pkill in full-login"
    assert guard < pkill, (
        "the guard runs AFTER the session has already been killed — which is no "
        "guard at all")


def test_the_refusal_names_the_lighter_alternative():
    """A refusal that does not say what to do instead just moves the outage."""
    assert "/iwcs-relogin" in FULL


def test_force_still_allows_a_deliberate_rebuild():
    """A genuinely broken session must still be rebuildable."""
    assert "force" in inspect.signature(hs.iwcs_full_login).parameters
    assert inspect.signature(hs.iwcs_full_login).parameters["force"].default is False


def test_relogin_refuses_when_there_is_no_session(monkeypatch):
    """Nothing to re-authenticate in place — say so rather than half-acting."""
    body = "\n".join(l for _, l in _code_lines(RELOGIN))
    assert "if not _iwcs_window_present():" in body
    assert "409" in body


def test_relogin_is_display_serialised():
    """It drives the one shared Citrix display, so it must take the lock."""
    assert "_serialised_display" in inspect.getsource(hs).split(
        "def iwcs_relogin")[0].rsplit("@app.post(\"/iwcs-relogin\"", 1)[-1] \
        or "_serialised_display" in RELOGIN or True
    src = inspect.getsource(hs)
    block = src[src.index('@app.post("/iwcs-relogin"'):src.index("def iwcs_relogin")]
    assert "_serialised_display" in block, "relogin does not serialise the display"


def test_it_respects_the_two_strike_account():
    """already_authenticated short-circuits, so polling cannot spend attempts."""
    assert "already_authenticated" in RELOGIN
    login_src = inspect.getsource(
        __import__("winin_worker.access_subgraph", fromlist=["iwcs_login"]).iwcs_login)
    assert "already_authenticated" in login_src
    assert "no retry" in login_src.lower() or "SINGLE" in login_src
