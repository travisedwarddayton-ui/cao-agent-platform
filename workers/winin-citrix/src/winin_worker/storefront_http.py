"""Pure-HTTP StoreFront login RPA — the Receiver-for-Web Store Service protocol.

This is the browser-free alternative to storefront_rpa.py's Playwright flow. It
speaks the documented Citrix StoreFront **Web API** (Receiver for Web) directly
over HTTP — the same JSON/XML endpoints the browser's JavaScript calls under the
hood — to authenticate, enumerate resources, and capture the IWCS ``.ica`` launch
file. No Chromium, no DOM, no pixels.

Grounded in Citrix's official StoreFront Web API docs (developer-docs.citrix.com/
en-us/storefront/storefront-web-api). Flow, relative to the store web root
(Winin: ``/Citrix/PR-STWeb``):

  1. POST /Home/Configuration            → sets ASP.NET_SessionId + CsrfToken cookies
  2. POST /Resources/List (unauth)       → {"unauthorized":true} + CitrixWebReceiver-
                                           Authenticate: location="Authentication/GetAuthMethods"
  3. POST /Authentication/GetAuthMethods → XML authMethods; find name="ExplicitForms" url=…
  4. POST <ExplicitForms url> (…/Login)  → form requirements XML
  5. POST /ExplicitAuth/LoginAttempt     → username/password/loginBtn/StateContext
                                           success ⇒ <Result>success</Result> + CtxsAuthId cookie
  6. POST /Resources/List (auth)         → JSON resources; find the IWCS tile
  7. GET  /Resources/GetLaunchStatus/<id> → {"status":"success"}
  8. GET  /Resources/LaunchIca/<id>.ica  → application/x-ica launch file

CSRF: the ``CsrfToken`` cookie value is echoed back as the ``Csrf-Token`` header on
every POST. ``X-Citrix-IsUsingHTTPS`` reflects the scheme (No for the Winin
http://…:80 StoreFront).

Lockout safety
==============
Step 5 (LoginAttempt) is the only credentialed call — it hits the shared AD
account. It runs EXACTLY ONCE; on rejection we return auth_failure and STOP (no
retry), so a protocol bug can never hammer the account into a lockout.

Testability
===========
The client talks to an injectable ``session`` (default: ``requests.Session``).
Steps 1-8 are unit-tested against a scripted fake session — no live StoreFront,
no network. See tests/test_storefront_http.py.
"""

from __future__ import annotations

import logging
import re
import uuid
import xml.etree.ElementTree as ET
from typing import Any, Optional
from urllib.parse import urljoin

from .storefront_rpa import StoreFrontConfig, StoreFrontLoginResult, looks_like_ica

log = logging.getLogger(__name__)

_UA = "WininWorker-StoreFrontHttp/1.0"


def _localname(tag: str) -> str:
    """XML tag without namespace (``{ns}Method`` → ``Method``)."""
    return tag.rsplit("}", 1)[-1]


def _find_all(root: ET.Element, name: str) -> list[ET.Element]:
    """All descendants whose local tag name == ``name`` (namespace-agnostic)."""
    return [el for el in root.iter() if _localname(el.tag).lower() == name.lower()]


class StoreFrontHttpError(RuntimeError):
    pass


class StoreFrontHttpClient:
    """Receiver-for-Web HTTP client. One instance per login."""

    def __init__(self, cfg: StoreFrontConfig, session: Optional[Any] = None) -> None:
        self.cfg = cfg
        self.base = cfg.storefront_url.rstrip("/")
        self.web_root = self.base + cfg.store_path            # …/Citrix/PR-STWeb
        self.using_https = "Yes" if self.base.lower().startswith("https") else "No"
        if session is not None:
            self.session = session
        else:
            import requests
            self.session = requests.Session()
            self.session.verify = not cfg.insecure

    # ── helpers ──────────────────────────────────────────────────────────────

    def _url(self, rel: str) -> str:
        """Resolve a store-relative path/URL against the store web root. Handles
        absolute URLs, root-relative paths, and bare relative refs from the API."""
        if rel.lower().startswith(("http://", "https://")):
            return rel
        if rel.startswith("/"):
            return self.base + rel
        return self.web_root + "/" + rel.lstrip("/")

    def _cookie(self, name: str) -> Optional[str]:
        try:
            return self.session.cookies.get(name)
        except Exception:
            return None

    def _headers(self, *, post: bool) -> dict:
        h = {
            "User-Agent": _UA,
            "X-Citrix-IsUsingHTTPS": self.using_https,
            "X-Requested-With": "XMLHttpRequest",
        }
        if post:
            csrf = self._cookie("CsrfToken")
            if csrf:
                h["Csrf-Token"] = csrf
        return h

    def _post(self, rel: str, *, data=None, headers=None):
        hdr = self._headers(post=True)
        if headers:
            hdr.update(headers)
        return self.session.post(self._url(rel), data=data, headers=hdr, timeout=20)

    def _get(self, rel: str):
        return self.session.get(self._url(rel), headers=self._headers(post=False), timeout=20)

    # ── protocol steps ───────────────────────────────────────────────────────

    def configure(self) -> None:
        """Step 1: prime session cookies (ASP.NET_SessionId + CsrfToken) and the
        device id the Web Proxy expects."""
        # Seed a device id + client-detection cookie like the Web Receiver does,
        # so the store doesn't bounce us to client-detection.
        for name, val in (("CtxsDeviceId", uuid.uuid4().hex),
                          ("CtxsClientDetectionDone", "true")):
            try:
                self.session.cookies.set(name, val)
            except Exception:
                pass
        self._post("Home/Configuration")

    def get_auth_methods(self) -> dict[str, str]:
        """Step 3: {method-name: login-url}. Empty dict if none parsed."""
        r = self._post("Authentication/GetAuthMethods")
        methods: dict[str, str] = {}
        try:
            root = ET.fromstring(r.text)
        except ET.ParseError:
            return methods
        for m in _find_all(root, "method"):
            name = m.get("name") or m.get("Name")
            url = m.get("url") or m.get("Url")
            if name and url:
                methods[name] = url
        return methods

    def resources_unauthenticated_challenge(self) -> bool:
        """Step 2: POST Resources/List before auth. True if the server issues the
        expected unauthenticated challenge (proves the protocol handshake works
        WITHOUT sending any credentials)."""
        r = self._post("Resources/List", data={"format": "json", "resourceDetails": "Default"})
        chal = r.headers.get("CitrixWebReceiver-Authenticate", "")
        if "TokenRequired" in chal or "location=" in chal:
            return True
        try:
            return bool(r.json().get("unauthorized"))
        except Exception:
            return False

    def login(self, explicit_url: str) -> StoreFrontLoginResult:
        """Steps 4-5: fetch the form, then submit credentials ONCE. On rejection,
        returns auth_failure and does NOT retry."""
        # Step 4: initiate the forms conversation (best-effort; some deployments
        # accept the LoginAttempt directly).
        try:
            self._post(explicit_url, data={"StateContext": ""})
        except Exception as err:  # pragma: no cover - network best-effort
            log.info("storefront_http: form-init non-fatal error: %s", err)

        # Step 5: the ONE credentialed attempt.
        payload = {
            "username": self.cfg.username,
            "password": self.cfg.password,
            "loginBtn": "Log On",
            "StateContext": "",
        }
        r = self._post("ExplicitAuth/LoginAttempt", data=payload)
        body = r.text or ""
        ok = ("<result>success</result>" in body.lower()
              or bool(self._cookie("CtxsAuthId")))
        if ok:
            return StoreFrontLoginResult(
                ok=True, logged_in=True, login_form_shown=True, tile_found=False,
            )
        # Failure — extract the server's error label if present. NO RETRY.
        err_txt = None
        m = re.search(r"<Text>([^<]*)</Text>", body, re.IGNORECASE)
        if m:
            err_txt = m.group(1).strip()
        return StoreFrontLoginResult(
            ok=False, logged_in=False, login_form_shown=True, tile_found=False,
            auth_failure=True,
            error=(f"StoreFront explicit-forms login rejected"
                   + (f": {err_txt!r}" if err_txt else "")
                   + f" (user={self.cfg.username!r}). No retry (lockout-safe)."),
        )

    def find_resource(self) -> Optional[dict]:
        """Step 6: POST Resources/List (authenticated) and locate the IWCS tile
        by name. Returns the resource dict or None."""
        r = self._post("Resources/List", data={"format": "json", "resourceDetails": "Default"})
        try:
            data = r.json()
        except Exception:
            return None
        resources = data.get("resources") or data.get("Resources") or []
        want = self.cfg.tile_name.lower()
        for res in resources:
            name = str(res.get("name") or res.get("Name") or "").lower()
            if want in name or name in want:
                return res
        return None

    def capture_ica(self, resource: dict, out_path: str,
                    *, poll: int = 4) -> tuple[int, Optional[str]]:
        """Steps 7-8: resolve the launch URL, (optionally) poll GetLaunchStatus,
        then GET the .ica and save it. Returns (bytes_written, error)."""
        # Prefer an explicit launch URL from the resource; else build from id.
        launch_url = None
        for k, v in resource.items():
            if isinstance(v, str) and v.lower().endswith(".ica"):
                launch_url = v
                break
            if "launchica" in k.lower() and isinstance(v, str):
                launch_url = v
        res_id = resource.get("id") or resource.get("Id") or resource.get("name")
        if not launch_url and res_id:
            launch_url = f"Resources/LaunchIca/{res_id}.ica"
        if not launch_url:
            return 0, "no launch URL / id on IWCS resource"

        # GetLaunchStatus (best-effort; bounded poll — no infinite loop).
        status_url = None
        for k, v in resource.items():
            if "launchstatus" in k.lower() and isinstance(v, str):
                status_url = v
        if not status_url and res_id:
            status_url = f"Resources/GetLaunchStatus/{res_id}"
        for _ in range(max(1, poll)):
            if not status_url:
                break
            try:
                s = self._get(status_url)
                st = (s.json() or {}).get("status", "").lower()
            except Exception:
                break
            if st in ("", "success", "ok"):
                break
            # "retry" → try again a bounded number of times (no sleep loop abuse)

        r = self._get(launch_url)
        content = r.content or b""
        if not content:
            return 0, "LaunchIca returned empty body"
        try:
            with open(out_path, "wb") as fh:
                fh.write(content)
        except OSError as err:
            return 0, f"could not write .ica: {err}"
        return len(content), None

    def logoff(self) -> None:
        try:
            self._post("Authentication/Logoff")
        except Exception:
            pass


def run_http_login(
    cfg: StoreFrontConfig,
    out_path: str,
    session: Optional[Any] = None,
) -> StoreFrontLoginResult:
    """Full pure-HTTP StoreFront login + .ica capture. Single credentialed
    attempt; fail-closed at every step. Mirrors storefront_rpa.run_login's result
    type so callers/tests treat the two backends identically."""
    err = cfg.validate()
    if err:
        return StoreFrontLoginResult(False, False, False, False, error=err)

    c = StoreFrontHttpClient(cfg, session=session)

    # 1-2: handshake + prove the unauthenticated challenge (no creds sent yet).
    c.configure()
    challenged = c.resources_unauthenticated_challenge()

    # 3: discover ExplicitForms.
    methods = c.get_auth_methods()
    explicit_url = None
    for name, url in methods.items():
        if "explicit" in name.lower():
            explicit_url = url
            break
    if explicit_url is None:
        explicit_url = "ExplicitAuth/Login"   # documented default
        if methods and not challenged:
            return StoreFrontLoginResult(
                False, False, False, False,
                error=(f"StoreFront offered no ExplicitForms auth method "
                       f"(methods={list(methods)}); refusing to guess."),
            )

    # 4-5: the ONE credentialed attempt.
    res = c.login(explicit_url)
    if not res.ok:
        return res

    # 6: locate IWCS tile.
    resource = c.find_resource()
    if resource is None:
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=True, tile_found=False,
            error=f"authenticated, but tile {cfg.tile_name!r} not in Resources/List.",
        )

    # 7-8: capture + validate the .ica.
    size, cap_err = c.capture_ica(resource, out_path)
    if size <= 0:
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=True, tile_found=True,
            error=cap_err or ".ica capture failed",
        )
    try:
        with open(out_path, "rb") as fh:
            head = fh.read(4096)
    except OSError as e:
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=True, tile_found=True,
            ica_path=out_path, ica_size=size, error=f".ica unreadable: {e}",
        )
    if not looks_like_ica(head):
        return StoreFrontLoginResult(
            ok=False, logged_in=True, login_form_shown=True, tile_found=True,
            ica_path=out_path, ica_size=size,
            error=f".ica content invalid ({size} bytes) — not a Citrix launch file.",
        )

    log.info("storefront_http: login ok, captured %d-byte .ica at %s", size, out_path)
    return StoreFrontLoginResult(
        ok=True, logged_in=True, login_form_shown=True, tile_found=True,
        ica_path=out_path, ica_size=size,
    )
