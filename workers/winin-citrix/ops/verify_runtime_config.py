#!/usr/bin/env python3
"""Fail when the live box disagrees with ops/winin-runtime.yaml.

WHY THIS EXISTS
    winin-runtime.yaml records configuration that really lives in six places:
    the crontab, .env, /etc/winin-worker/env, code defaults, systemd units, and
    a flag file. A record that nothing checks is just a seventh place to drift.

    The drift is not hypothetical. `5e22c2f` raised the StoreFront child's waits
    to 330s for a marginal tunnel and never touched the parent's hardcoded 90s
    kill, so a cold login could never succeed or report a real error. That single
    contradiction took the deposit path down three times on 2026-08-04, each time
    silently, with the monitor still reading GREEN. A check comparing the two
    numbers would have caught it the day it landed.

WHAT IT DOES NOT DO
    It changes nothing and it is not a health check. A GREEN result means the
    recorded configuration matches the live one — NOT that the system is well.
    A perfectly-recorded broken config passes.

    Checks that read the deployed host (crontab, /etc, flag files) are skipped
    with SKIP, not failed, when run somewhere else — CI can still verify the
    code-derived values.

    exit 0 = no drift (or only skips)   exit 1 = drift found
"""
from __future__ import annotations

import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CONFIG = ROOT / "ops" / "winin-runtime.yaml"

OK, DRIFT, SKIP = "OK", "DRIFT", "SKIP"
results: list[tuple[str, str, str]] = []


def check(name: str, verdict: str, detail: str = "") -> None:
    results.append((verdict, name, detail))


def _read(path: str) -> str:
    try:
        return pathlib.Path(path).read_text()
    except OSError:
        return ""


def _crontab() -> str:
    try:
        p = subprocess.run(["crontab", "-l"], capture_output=True, text=True, timeout=15)
        return p.stdout if p.returncode == 0 else ""
    except Exception:
        return ""


def main() -> int:
    try:
        import yaml
    except ImportError:
        print("PyYAML not installed — cannot verify", file=sys.stderr)
        return 1
    if not CONFIG.exists():
        print(f"missing {CONFIG}", file=sys.stderr)
        return 1
    cfg = yaml.safe_load(CONFIG.read_text())

    # ── cadence: every recorded job must exist in the live crontab ──
    cron = _crontab()
    if not cron:
        check("cadence", SKIP, "no crontab readable (not the deployed host?)")
    else:
        for job in cfg["cadence"]["jobs"]:
            # Match on (schedule, script basename), never on the recorded command
            # string. Two separate lessons, both learned the first time this ran:
            #   * the crontab uses ABSOLUTE paths while the yaml records them
            #     relative, so a substring match on the command always misses;
            #   * sidecar_watchdog.sh appears on TWO lines (*/1 and @reboot), so
            #     matching by script alone silently compares the wrong one.
            # Both produced false DRIFT against a yaml that was correct. A
            # checker that cries wolf gets muted, so precision here is the point.
            want = job["schedule"]
            script = job["command"].split("&&")[-1].strip().split("/")[-1].split()[0]
            candidates = [l for l in cron.splitlines()
                          if script in l and not l.lstrip().startswith("#")]
            if want == "@reboot":
                line = next((l for l in candidates if l.lstrip().startswith("@reboot")), None)
            else:
                line = next((l for l in candidates
                             if " ".join(l.split()[:5]) == want), None)
            if line is None:
                seen = [" ".join(l.split()[:5]) if not l.lstrip().startswith("@reboot")
                        else "@reboot" for l in candidates]
                check(f"cadence.{job['name']}", DRIFT,
                      f"no crontab line runs {script} on {want!r}"
                      + (f"; found it on {seen}" if seen else "; script absent entirely"))
                continue
            # armed jobs must still carry the env prefix we recorded
            for k, v in (job.get("env_prefix") or {}).items():
                if f"{k}={v}" not in line:
                    check(f"cadence.{job['name']}.{k}", DRIFT,
                          f"recorded {k}={v}, not present on the live line")
                    break
            else:
                check(f"cadence.{job['name']}", OK, want)

    # ── kill switches ──
    ks = cfg["kill_switches"]
    env = _read(str(ROOT / ".env"))
    if not env:
        check("kill_switches.execute_enabled(.env)", SKIP, ".env not readable")
    else:
        m = re.search(r"^WININ_EXECUTE_ENABLED=(\S*)", env, re.M)
        live = (m.group(1).strip().lower() if m else "<unset>")
        want = str(ks["execute_enabled"]["dotenv_value"]).lower()
        check("kill_switches.execute_enabled(.env)", OK if live == want else DRIFT,
              f"recorded {want}, live {live}")

    flag = ks["executor_paused"]["flag_file_host"]
    live_present = pathlib.Path(flag).exists()
    want_present = bool(ks["executor_paused"]["present"])
    check("kill_switches.executor_paused", OK if live_present == want_present else DRIFT,
          f"recorded present={want_present}, live present={live_present}")

    # ── timeouts: the contradiction that started all this ──
    t = cfg["timeouts"]
    rpa = _read(str(ROOT / "src" / "winin_worker" / "storefront_rpa.py"))
    for var, recorded in t["storefront_login_child"].items():
        if not isinstance(recorded, int) or var == "worst_case_seconds":
            continue                     # prose keys (notes/corrections) are not values
        m = re.search(rf'{var}",\s*"(\d+)"', rpa)
        live = int(m.group(1)) if m else None
        check(f"timeouts.{var}", OK if live == recorded else DRIFT,
              f"recorded {recorded}, live {live}")

    # Ask the CODE for both budgets rather than re-deriving them here. A checker
    # that reimplements the arithmetic can agree with a stale yaml while
    # disagreeing with production — the failure mode it exists to catch.
    try:
        sys.path.insert(0, str(ROOT / "src"))
        from winin_worker.storefront_rpa import (child_budget_seconds,
                                                 subprocess_timeout_seconds)
        child_s, parent_s = child_budget_seconds(), subprocess_timeout_seconds()
    except Exception as err:
        check("timeouts.budgets", SKIP, f"cannot import storefront_rpa ({err})")
        child_s = parent_s = None

    if child_s is not None:
        check("timeouts.child_worst_case",
              OK if child_s == t["storefront_login_child"]["worst_case_seconds"] else DRIFT,
              f"recorded {t['storefront_login_child']['worst_case_seconds']}s, live {child_s}s")
        check("timeouts.parent",
              OK if parent_s == t["storefront_login_parent"]["seconds"] else DRIFT,
              f"recorded {t['storefront_login_parent']['seconds']}s, live {parent_s}s")
        # THE INVARIANT. Root cause of every auth-latch trip; must never regress.
        check("timeouts.parent_exceeds_child",
              OK if parent_s > child_s else DRIFT,
              f"parent {parent_s}s {'>' if parent_s > child_s else '<='} child {child_s}s"
              + ("" if parent_s > child_s else "  ← the cold-login kill is BACK"))

    # And the literal must not come back in the caller.
    srv = _read(str(ROOT / "src" / "winin_worker" / "http_server.py"))
    call = re.search(r"winin_worker\.storefront_login[\s\S]{0,600}?\)", srv)
    if call:
        body = "\n".join(l.split("#")[0] for l in call.group(0).splitlines())
        check("timeouts.parent_is_derived",
              OK if ("timeout=_sf_timeout" in body and not re.search(r"timeout=\d", body))
              else DRIFT,
              "subprocess timeout is derived" if "timeout=_sf_timeout" in body
              else "a LITERAL timeout is back in the StoreFront subprocess call")

    # ── storage paths ──
    st = cfg["storage"]
    for label, path in (("lakehouse", st["lakehouse"]["path"]),
                        ("posting_ledger.sidecar", st["posting_ledger"]["sidecar"])):
        p = pathlib.Path(os.path.expanduser(path))
        check(f"storage.{label}", OK if p.exists() else DRIFT,
              f"{path} {'exists' if p.exists() else 'MISSING'}")
    m = re.search(r"^WININ_LEDGER_PATH=(\S+)", env, re.M) if env else None
    if m:
        check("storage.posting_ledger.env", OK if m.group(1) == st["posting_ledger"]["sidecar"]
              else DRIFT, f"recorded {st['posting_ledger']['sidecar']}, .env {m.group(1)}")

    # ── report ──
    width = max(len(n) for _, n, _ in results)
    for verdict, name, detail in results:
        print(f"  [{verdict:5}] {name:<{width}}  {detail}")
    drift = [r for r in results if r[0] == DRIFT]
    skipped = [r for r in results if r[0] == SKIP]
    print(f"\n  {len(results) - len(drift) - len(skipped)} ok, {len(drift)} drift, "
          f"{len(skipped)} skipped")
    if drift:
        print("\n  CONFIG IS OUT OF DATE — reconcile ops/winin-runtime.yaml with the live box.")
    return 1 if drift else 0


if __name__ == "__main__":
    sys.exit(main())
