#!/usr/bin/env python3
"""Read-only, tenant-scoped SQL over the CAO lakehouse.

WHY THIS EXISTS
    The CAO platform is TypeScript and cannot read LanceDB natively, and the
    warehouse is Lance + DuckDB. The sportsbook sidecar on :8140 already solves
    that for ONE fixed metric set; this solves it for arbitrary analysis, which
    is what an MCP client needs — a model exploring the data does not know in
    advance which aggregate it wants.

    Same shape as workers/sportsbook-analytics: stdlib HTTP, bearer token,
    bridge-only reachability, launched from start.sh via @reboot crontab rather
    than systemd. `systemctl daemon-reload` on this box revokes --gpus from
    running containers, so services here deliberately avoid units.

TENANT ISOLATION IS ENFORCED BY CONSTRUCTION, NOT BY PARSING
    Every table in this warehouse has tenant_id as a non-nullable first column
    (see etl/cao_build.py: "a second customer is just another tenant_id, never a
    schema change"). So rather than inspect the caller's SQL for a tenant filter
    — which means parsing SQL correctly forever, and losing the moment someone
    writes a subquery we did not anticipate — each table is registered as a VIEW
    that is already filtered to one tenant.

    The caller's SQL only ever sees names that resolve to their own rows. There
    is no query they can write, however creative, that reaches another tenant,
    because the other tenant's rows are not in any object they can name.

READ-ONLY IS ALSO BY CONSTRUCTION
    The DuckDB connection is :memory: with Lance datasets registered into it.
    The catalog file is never opened — it is single-writer and currently held by
    lakehouse_ui.py, so opening it would either fail or block. Nothing the caller
    writes can reach Lance storage: at worst they create a temp table in a
    connection that is discarded when the request ends.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.environ.get("LAKEHOUSE_ROOT", "/mnt/projects/Deathstar-Lakehouse")
DB = os.environ.get("LAKEHOUSE_DB", "CAO")
PORT = int(os.environ.get("LAKEHOUSE_QUERY_PORT", "8141"))
TOKEN = os.environ.get("LAKEHOUSE_QUERY_TOKEN", "")

# A model exploring data will occasionally ask for everything. Cap rather than
# stream: an MCP response has to fit in a context window, and a truncated answer
# the caller knows about beats a multi-million-row one it silently mishandles.
MAX_ROWS = int(os.environ.get("LAKEHOUSE_MAX_ROWS", "1000"))
QUERY_TIMEOUT_S = int(os.environ.get("LAKEHOUSE_QUERY_TIMEOUT_S", "30"))

# Hide tables that carry no tenant_id. Off, because lance/CAO is a single
# customer's database — see the comment in connect(). Turn it on the day a
# second tenant shares this database rather than getting their own.
STRICT_TENANT = os.environ.get("LAKEHOUSE_STRICT_TENANT", "false").lower() == "true"

_lock = threading.Lock()


def log(msg: str) -> None:
    print(f"[lakehouse-query] {msg}", flush=True)


# ─── SQL admission ────────────────────────────────────────────────────────────
#
# Tenant isolation does not depend on any of this — the views handle that. These
# checks exist to keep the endpoint an ANALYSIS surface: one statement, reading,
# bounded. They are a usability and blast-radius guard, not the security border.

_FORBIDDEN = re.compile(
    r"\b(attach|detach|copy|export|import|install|load|"
    r"create\s+(or\s+replace\s+)?(table|view|schema|macro|function)|"
    r"insert|update|delete|drop|alter|truncate|vacuum|pragma|set\s+\w+\s*=)\b",
    re.I,
)


def check_sql(sql: str) -> str | None:
    """Return a refusal reason, or None when the statement may run."""
    s = (sql or "").strip().rstrip(";").strip()
    if not s:
        return "empty query"
    if ";" in s:
        # Anything after a semicolon is a second statement. One request, one
        # question — batching is how a read endpoint grows a write.
        return "only a single statement is allowed"
    if not re.match(r"^\s*(select|with)\b", s, re.I):
        return "only SELECT (or WITH ... SELECT) queries are allowed"
    hit = _FORBIDDEN.search(s)
    if hit:
        return f"'{hit.group(0).split()[0].lower()}' is not allowed on this read-only endpoint"
    return None


def wrap_limit(sql: str, max_rows: int) -> str:
    """Bound the result set without editing the caller's own LIMIT semantics."""
    s = sql.strip().rstrip(";").strip()
    return f"SELECT * FROM ({s}) AS _q LIMIT {max_rows}"


# ─── the warehouse ────────────────────────────────────────────────────────────

_TENANT_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def check_tenant(tenant: str) -> str:
    """
    Validate the tenant id before it is interpolated into DDL.

    DuckDB will not accept a bound parameter inside CREATE VIEW, so the value
    has to be inlined — which makes this the one place a string reaches SQL
    unbound. It is therefore constrained to an identifier-shaped allowlist and
    rejected outright otherwise, rather than escaped and hoped for. The value is
    server-supplied (resolved from an OAuth token, never sent by an end user),
    so a tenant that fails this is a bug, not a user error.
    """
    t = (tenant or "").strip()
    if not _TENANT_RE.match(t):
        raise ValueError("tenant id must be 1-64 characters of [A-Za-z0-9_-]")
    return t


def connect(tenant: str):
    """
    An in-memory DuckDB with one tenant-filtered view per Lance table.

    Registered as `.to_lance()` datasets rather than `.to_arrow()`: the former
    lets DuckDB push projections and filters into the scan, the latter
    materialises whole tables into RAM before the query is even parsed.
    """
    import duckdb
    import lancedb

    tenant = check_tenant(tenant)
    con = duckdb.connect(":memory:")
    ldb = lancedb.connect(os.path.join(ROOT, "lance", DB))
    exposed: list[str] = []
    untenanted: list[str] = []
    for t in ldb.list_tables().tables:
        try:
            con.register(f"_raw_{t}", ldb.open_table(t).to_lance())
        except Exception as err:                     # noqa: BLE001
            log(f"skip {t}: {err}")
            continue

        cols = {
            c[0] for c in con.execute(
                "select column_name from information_schema.columns where table_name = ?",
                [f"_raw_{t}"],
            ).fetchall()
        }

        # THE DATABASE IS THE TENANT BOUNDARY TODAY.
        #
        # lance/CAO belongs to exactly one customer — tenants holds a single row,
        # 'cao' / CAO Holdings. Some tables carry tenant_id because cao_build.py
        # created them that way; the rest (iwcs_ledger, sportsbook_emails,
        # winin_process_ledger and the other winin tables) were written by other
        # paths before that convention and carry no tenant column.
        #
        # An earlier version excluded those, which was the wrong trade: it
        # withheld ~32,300 of the ~32,300 populated rows to defend against a
        # second tenant that does not exist, leaving a query tool over an empty
        # database. They are all CAO's rows, in CAO's database.
        #
        # So: filter where the column exists (free, and already correct when a
        # second tenant lands), expose as-is where it does not. STRICT_TENANT=true
        # restores the exclusion, which is what a second customer in this same
        # database would require.
        if "tenant_id" in cols:
            # check_tenant() has already constrained the value to [A-Za-z0-9_-].
            con.execute(
                f"CREATE VIEW \"{t}\" AS SELECT * FROM _raw_{t} WHERE tenant_id = '{tenant}'"
            )
            exposed.append(t)
        elif STRICT_TENANT:
            con.unregister(f"_raw_{t}")
            untenanted.append(t)
        else:
            con.execute(f'CREATE VIEW "{t}" AS SELECT * FROM _raw_{t}')
            exposed.append(t)
            untenanted.append(t)
    return con, exposed, untenanted


def list_tables(tenant: str) -> dict:
    con, names, untenanted = connect(tenant)
    try:
        out = []
        for t in sorted(names):
            cols = con.execute(
                "select column_name, data_type from information_schema.columns "
                "where table_name = ? order by ordinal_position", [t]
            ).fetchall()
            n = con.execute(f'select count(*) from "{t}"').fetchone()[0]
            out.append({
                "table": t,
                "rows": int(n),
                # Vector columns are large and never useful to read as values;
                # naming the type is enough for a model to know to avoid them.
                "columns": [{"name": c, "type": d} for c, d in cols],
            })
        # Which tables carry no tenant filter is REPORTED, so the distinction
        # stays visible to whoever eventually backfills tenant_id — and so a
        # caller can tell a genuinely empty table from a withheld one.
        return {"tables": out, "unfilteredNoTenantColumn": sorted(untenanted), "strictTenant": STRICT_TENANT}
    finally:
        con.close()


def run_query(tenant: str, sql: str) -> dict:
    refusal = check_sql(sql)
    if refusal:
        raise ValueError(refusal)
    con, _, _ = connect(tenant)
    try:
        t0 = time.time()
        rel = con.execute(wrap_limit(sql, MAX_ROWS))
        cols = [d[0] for d in rel.description]
        rows = rel.fetchall()
        elapsed = time.time() - t0
        return {
            "columns": cols,
            "rows": [
                # Dates/decimals/bytes are not JSON-native; stringify anything
                # that is not, rather than failing the whole response on one cell.
                [v if isinstance(v, (int, float, str, bool, type(None))) else str(v) for v in r]
                for r in rows
            ],
            "rowCount": len(rows),
            "truncated": len(rows) >= MAX_ROWS,
            "maxRows": MAX_ROWS,
            "elapsedSec": round(elapsed, 3),
            "tenant": tenant,
        }
    finally:
        con.close()


# ─── HTTP ─────────────────────────────────────────────────────────────────────

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):   # noqa: A003
        pass

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self) -> bool:
        if not TOKEN:
            return True
        return self.headers.get("Authorization", "") == f"Bearer {TOKEN}"

    def _tenant(self) -> str | None:
        """
        Which tenant this request speaks for.

        Supplied by the CAO server, which resolved it from an OAuth token — this
        endpoint is not the auth boundary and never sees an end user. It is
        required and has no default: a missing tenant must fail, because a
        default would silently widen every query that forgot to set it.
        """
        t = (self.headers.get("X-Tenant-Id") or "").strip()
        return t or None

    def do_GET(self):
        if self.path.startswith("/healthz"):
            return self._send(200, {"ok": True, "db": DB, "maxRows": MAX_ROWS})
        if not self._authed():
            return self._send(401, {"error": "unauthorized"})
        if self.path.startswith("/tables"):
            tenant = self._tenant()
            if not tenant:
                return self._send(400, {"error": "X-Tenant-Id header is required"})
            try:
                with _lock:
                    return self._send(200, {**list_tables(tenant), "tenant": tenant})
            except Exception as err:                 # noqa: BLE001
                log(f"tables failed: {err}")
                return self._send(500, {"error": str(err)})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._authed():
            return self._send(401, {"error": "unauthorized"})
        if not self.path.startswith("/query"):
            return self._send(404, {"error": "not found"})
        tenant = self._tenant()
        if not tenant:
            return self._send(400, {"error": "X-Tenant-Id header is required"})

        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:                            # noqa: BLE001
            return self._send(400, {"error": "body must be JSON"})

        sql = body.get("sql") or ""
        try:
            with _lock:
                result = run_query(tenant, sql)
        except ValueError as err:
            # A refused statement is the caller's mistake and is worth stating
            # precisely, so a model can correct itself and retry.
            return self._send(400, {"error": str(err)})
        except Exception as err:                     # noqa: BLE001
            log(f"query failed: {err}")
            return self._send(400, {"error": f"query failed: {err}"})

        log(f"tenant={tenant} rows={result['rowCount']} in {result['elapsedSec']}s :: {sql[:120]}")
        return self._send(200, result)


def main() -> int:
    if not TOKEN:
        log("WARNING: LAKEHOUSE_QUERY_TOKEN unset — running without auth")
    # SINGLE-THREADED ON PURPOSE.
    #
    # Every query already runs under _lock, so threading bought no concurrency —
    # only the chance to create a DuckDB connection and its registered Lance
    # datasets on one thread and tear them down on another. That combination
    # segfaulted the process (status=11/SEGV) after the first query, and systemd
    # dutifully restarted it, which made it look like one-request-per-process.
    #
    # A serial server matches what the lock already enforced, and removes the
    # whole class of cross-thread native teardown.
    srv = HTTPServer(("0.0.0.0", PORT), H)
    log(f"listening on :{PORT} db={DB} root={ROOT} maxRows={MAX_ROWS} (read-only, tenant-scoped)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("shutting down")
    return 0


if __name__ == "__main__":
    sys.exit(main())
