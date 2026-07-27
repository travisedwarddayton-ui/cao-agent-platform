#!/usr/bin/env python3
"""Always-on Sportsbook LOB analytics sidecar.

Serves the CAO-lakehouse-derived analyst metrics to the CAO platform's TS server
(which cannot read LanceDB natively). Decoupled from the winin VPN sidecar so the
overview is available whenever the platform is up. Read-only over the lakehouse.

  GET /healthz   -> {"ok": true}
  GET /overview  -> full analyst metric set (see analytics.compute); cached
                    SPORTSBOOK_CACHE_S seconds; snapshots to CAO.sportsbook_lob_metrics
                    at most every SPORTSBOOK_SNAPSHOT_S seconds.

Auth: if SPORTSBOOK_ANALYTICS_TOKEN is set, /overview requires a matching
`Authorization: Bearer <token>` (the TS proxy adds it). Bind is host-local +
docker-bridge only; the TS route is the user-facing auth boundary.
"""
import json, os, sys, time, threading, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analytics

PORT = int(os.environ.get("SPORTSBOOK_ANALYTICS_PORT", "8140"))
TOKEN = os.environ.get("SPORTSBOOK_ANALYTICS_TOKEN", "")
CACHE_S = int(os.environ.get("SPORTSBOOK_CACHE_S", "120"))
SNAPSHOT_S = int(os.environ.get("SPORTSBOOK_SNAPSHOT_S", "1800"))

_lock = threading.Lock()
_cache = {"at": 0.0, "payload": None}
_last_snapshot = {"at": 0.0}
_known = {"at": 0.0, "idx": None}


def _known_index():
    import re
    with _lock:
        now = time.time()
        if _known["idx"] is None or (now - _known["at"]) >= CACHE_S:
            _known["idx"] = analytics.known_index()
            _known["at"] = now
        return _known["idx"]


def _get_metrics() -> dict:
    with _lock:
        now = time.time()
        if _cache["payload"] is not None and (now - _cache["at"]) < CACHE_S:
            return _cache["payload"]
        m = analytics.compute()
        _cache["at"] = now
        _cache["payload"] = m
        if (now - _last_snapshot["at"]) >= SNAPSHOT_S:
            try:
                analytics.materialize(m)
                _last_snapshot["at"] = now
            except Exception as e:
                sys.stderr.write(f"[snapshot] failed: {e}\n")
        return m


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _authed(self) -> bool:
        if not TOKEN:
            return True
        if self.headers.get("Authorization", "") == f"Bearer {TOKEN}":
            return True
        self._json(401, {"error": "unauthorized"})
        return False

    def do_GET(self):
        u = urlparse(self.path)
        path, qs = u.path, parse_qs(u.query)
        if path == "/healthz":
            self._json(200, {"ok": True})
            return
        if path == "/overview":
            if not self._authed():
                return
            try:
                self._json(200, _get_metrics())
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        if path == "/ledger":
            if not self._authed():
                return
            try:
                limit = int((qs.get("limit", ["500"])[0]))
                self._json(200, analytics.ledger_view(min(max(limit, 1), 5000)))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e), "rows": [], "summary": None})
            return
        if path == "/finance-today":
            # Finance ledger view = today's gmail deposit QUEUE LEFT JOIN IWCS state.
            if not self._authed():
                return
            try:
                self._json(200, analytics.finance_today())
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e), "rows": [], "summary": None})
            return
        if path == "/iwcs-today":
            if not self._authed():
                return
            try:
                self._json(200, analytics.iwcs_today())
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e), "rows": [], "summary": None})
            return
        if path == "/known":
            if not self._authed():
                return
            import re as _re
            ph = _re.sub(r"\D", "", (qs.get("phone", [""])[0]))
            try:
                idx = _known_index()
                self._json(200, idx.get(ph, {"phone": ph, "known_in_iwcs": False,
                    "confidence": "unknown", "source": "none", "name": None,
                    "ledger_rows": 0, "reconciled_deposits": 0, "total_deposits": 0}))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        if path == "/player":
            if not self._authed():
                return
            phone = (qs.get("phone", [""])[0]).strip()
            if not phone:
                self._json(400, {"error": "phone required"})
                return
            try:
                self._json(200, analytics.player_detail(phone))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        if u.path == "/ingest-refunds":
            if not self._authed():
                return
            try:
                n = int(self.headers.get("Content-Length", "0") or "0")
                body = self.rfile.read(n) if n > 0 else b"{}"
                payload = json.loads(body.decode() or "{}")
                rows = payload.get("rows", payload if isinstance(payload, list) else [])
                self._json(200, analytics.ingest_refunds(rows))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/ingest-emails":
            if not self._authed():
                return
            try:
                n = int(self.headers.get("Content-Length", "0") or "0")
                body = self.rfile.read(n) if n > 0 else b"{}"
                payload = json.loads(body.decode() or "{}")
                rows = payload.get("rows", payload if isinstance(payload, list) else [])
                self._json(200, analytics.ingest_emails(rows))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        if u.path == "/ingest-refunds":
            if not self._authed():
                return
            try:
                n = int(self.headers.get("Content-Length", "0") or "0")
                body = self.rfile.read(n) if n > 0 else b"{}"
                payload = json.loads(body.decode() or "{}")
                rows = payload.get("rows", payload if isinstance(payload, list) else [])
                self._json(200, analytics.ingest_refunds(rows))
            except Exception as e:
                sys.stderr.write(traceback.format_exc())
                self._json(500, {"error": str(e)})
            return
        self._json(404, {"error": "not found"})


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), H)
    sys.stderr.write(f"[sportsbook-analytics] serving :{PORT} (cache {CACHE_S}s, snapshot {SNAPSHOT_S}s, "
                     f"auth={'on' if TOKEN else 'off'})\n")
    srv.serve_forever()
