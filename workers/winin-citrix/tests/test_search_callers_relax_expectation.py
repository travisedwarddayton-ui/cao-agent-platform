"""Every caller of the search graph must SAY which leg it is.

`verify_match` decides identity with:

    require_expectation = bool(state.get("require_expectation", True))

so a caller that omits the key silently gets the STRICT money-path rule: no
expected name -> refuse. Two of the three call sites pass `False` explicitly and
document why; `/verify` did not, and it is a read-only lookup that posts nothing.

What that cost, measured over 2026-07-28 in `winin_process_ledger` (row counts
across all `verify_match` rows since 12:00 UTC):

    require_expectation=False present : 234 error + 113 ok
    require_expectation ABSENT        :  82 error +   0 ok

Zero successes, ever. A caller that omits the flag and supplies no name cannot
pass the gate — it can only refuse. 78 distinct runs held that way in one day.

This is a SOURCE-LEVEL contract test on purpose. The defect is not in any single
function's behaviour — `verify_match` is correct, and so is the strict default.
The defect is a call site forgetting to declare itself, which no behavioural test
of the graph can catch, and which will happen again the next time someone adds a
caller. So: every `.invoke({...})` whose payload names `expected_name` (the
search graph is the only graph that takes it) must also name
`require_expectation`.

Relaxing it does NOT weaken the money gate. A name that IS present and DIFFERENT
still refuses in BOTH modes — that is the check that caught another driver's
screen bleeding into a scrape on 2026-07-27, and it is untouched.
"""
from __future__ import annotations

import ast
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parent.parent / "src" / "winin_worker"


def _search_graph_invocations(path: Path):
    """(lineno, keys) for every `.invoke({...})` whose dict names expected_name."""
    tree = ast.parse(path.read_text())
    out = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn = node.func
        if not (isinstance(fn, ast.Attribute) and fn.attr == "invoke"):
            continue
        if not node.args or not isinstance(node.args[0], ast.Dict):
            continue
        keys = {k.value for k in node.args[0].keys
                if isinstance(k, ast.Constant) and isinstance(k.value, str)}
        if "expected_name" in keys:
            out.append((node.lineno, keys))
    return out


CALLERS = ["http_server.py", "reconcile_reader.py", "deposit_subgraph.py"]


@pytest.mark.parametrize("filename", CALLERS)
def test_every_search_caller_declares_its_leg(filename):
    path = SRC / filename
    calls = _search_graph_invocations(path)
    assert calls, f"no search-graph invocation found in {filename} — did it move?"
    missing = [ln for ln, keys in calls if "require_expectation" not in keys]
    assert not missing, (
        f"{filename}:{missing} invokes the search graph without "
        f"'require_expectation'. Omitting it silently selects the STRICT "
        f"money-path rule, so a lookup with no expected name can only ever "
        f"refuse (82 such rows on 2026-07-28, zero of them successful). "
        f"Read-only legs must pass require_expectation=False; a leg that really "
        f"does require a name should pass True and say so."
    )


def test_the_contract_covers_every_caller_there_is():
    """If a NEW module starts invoking the search graph, this list must grow —
    otherwise the check above silently stops covering it."""
    found = {p.name for p in SRC.glob("*.py") if _search_graph_invocations(p)}
    assert found == set(CALLERS), (
        f"search-graph callers changed: {sorted(found)} != {sorted(CALLERS)}. "
        f"Add the new caller to CALLERS (and make sure it declares its leg)."
    )
