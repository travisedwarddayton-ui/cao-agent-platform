#!/usr/bin/env python3
"""Capture the StoreFront Resources/List 500 body (and disambiguate cause).

Replays the exact Receiver-for-Web login the pure-HTTP client uses (configure →
challenge → GetAuthMethods → ONE credentialed LoginAttempt), then dumps the RAW
authenticated Resources/List response — status, headers, embedded error text —
plus GET / param / alternate-store probes. Distinguishes "their broker down"
(fails everywhere) from "our request wrong / wrong store" (some variant works).

Verdict 2026-07-04: the store is HEALTHY (Configuration→200 XML); the pure-HTTP
POST Resources/List returns a bare IIS 500 — our replay is shaped wrong. The
browser (Playwright) path enumerates fine, so that is the launch path.

Single credentialed attempt (lockout-safe). Creds read from .env. No writes.
Config: WININ_ENV (.env path), WININ_WORK (output dir).
"""
from __future__ import annotations
import os, sys, re, json, pathlib

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
ENV = os.environ.get("WININ_ENV", str(WORKER / ".env"))
SRC = str(WORKER / "src")
WORK = os.environ.get("WININ_WORK", "/tmp/winin-ops")
REPORT = os.path.join(WORK, "diag_500_report.txt")


def load_env(path):
    d = {}
    for line in pathlib.Path(path).read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


def main():
    os.makedirs(WORK, exist_ok=True)
    sys.path.insert(0, SRC)
    from winin_worker.storefront_http import StoreFrontHttpClient
    from winin_worker.storefront_rpa import StoreFrontConfig

    env = load_env(ENV)
    env["STOREFRONT_URL"] = "http://10.101.116.41"      # 443 is down; 80 verified
    cfg = StoreFrontConfig.from_env(env)

    out = []
    def w(*a):
        line = " ".join(str(x) for x in a); out.append(line); print(line)

    w("=== StoreFront Resources/List 500-body diagnostic ===")
    w("base:", cfg.storefront_url, "store:", cfg.store_path, "user:", cfg.username, "tile:", cfg.tile_name)

    c = StoreFrontHttpClient(cfg)
    c.configure()
    w("\n[1] configure → cookies:", {k: ("set" if v else "") for k, v in c.session.cookies.get_dict().items()})
    w("[2] unauth Resources/List challenge:", c.resources_unauthenticated_challenge())
    methods = c.get_auth_methods()
    w("[3] auth methods:", methods)

    explicit = next((u for n, u in methods.items() if "explicit" in n.lower()), "ExplicitAuth/Login")
    res = c.login(explicit)
    w("[4-5] login ok:", res.ok, "CtxsAuthId:", bool(c._cookie("CtxsAuthId")), "" if res.ok else f"err={res.error}")
    if not res.ok:
        w("!! auth failed — stopping (no retry)."); return dump(out)

    def raw(label, method, rel, data=None):
        try:
            r = c._post(rel, data=data) if method == "POST" else c._get(rel)
        except Exception as e:
            w(f"\n[{label}] EXCEPTION {type(e).__name__}: {e}"); return
        body = (r.text or "")[:4000]
        w(f"\n[{label}] {method} {rel} → {r.status_code}  ct={r.headers.get('content-type','')}")
        for tag in ("title", "h1", "h2", "span", "faultstring", "message"):
            for m in re.findall(rf"<{tag}[^>]*>(.*?)</{tag}>", body, re.I | re.S)[:2]:
                t = re.sub(r"\s+", " ", m).strip()
                if t and len(t) > 2:
                    w(f"   <{tag}>:", t[:280])

    raw("R-POST-json", "POST", "Resources/List", {"format": "json", "resourceDetails": "Default"})
    raw("R-POST-empty", "POST", "Resources/List", {})
    raw("R-GET", "GET", "Resources/List")

    w("\n=== alternate store-path Configuration probes ===")
    import requests
    base = cfg.storefront_url.rstrip("/")
    for sp in ("/Citrix/PR-STWeb", "/Citrix/PR-ST", "/Citrix/StoreWeb", "/Citrix/Store"):
        try:
            rr = requests.post(f"{base}{sp}/Home/Configuration",
                               headers={"X-Citrix-IsUsingHTTPS": "No", "X-Requested-With": "XMLHttpRequest"},
                               data={}, timeout=10)
            w(f"   {sp} → {rr.status_code} ct={rr.headers.get('content-type','')[:40]}")
        except Exception as e:
            w(f"   {sp} → EXC {type(e).__name__}")

    c.logoff()
    w("\n[done] logged off.")
    return dump(out)


def dump(out):
    pathlib.Path(REPORT).write_text("\n".join(out))
    print("\n>>> report written:", REPORT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
