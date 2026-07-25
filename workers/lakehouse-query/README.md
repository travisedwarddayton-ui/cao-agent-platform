# Lakehouse query sidecar

Read-only, tenant-scoped SQL over the CAO lakehouse (`lance/CAO`), for callers
that cannot read LanceDB natively — the TypeScript platform and, through it, MCP.

The sportsbook sidecar on `:8140` does this for one fixed metric set. This does
it for arbitrary analysis, because a model exploring data does not know in
advance which aggregate it wants.

## Tenant isolation is by construction

Each Lance table is registered as `_raw_<t>` and then exposed as a **view**
already filtered to one tenant. The caller's SQL can only name the views, so
there is no query — however creative — that reaches another tenant's rows.

That is deliberately not SQL parsing. Inspecting a caller's query for a tenant
filter means parsing SQL correctly forever, and losing the first time someone
writes a subquery you did not anticipate.

## It fails closed, and that currently excludes most of the data

`etl/cao_build.py` documents `tenant_id` as non-nullable on every table. That
holds only for the tables **it** created — and those are empty. The populated
tables were written by other paths and carry no tenant column at all:

| Exposed (tenant-scoped) | Excluded (no `tenant_id`) |
|---|---|
| 12 tables, **1 row total** | 11 tables, **~32,300 rows** |
| `orders`, `order_items`, `r365_day`, `locations`, `menu_items`, `emails`, `users`, `conversations`, `conversation_turns`, `winin_deposits`, `winin_deposit_events` — all 0 | `sportsbook_emails` 20,575 · `winin_process_ledger` 8,760 · `iwcs_ledger` 2,334 · `iwcs_ledger_scrapes` 504 · `winin_call_transcript` 377 · `winin_call_frames` 306 · plus 5 small |
| `tenants` — 1 | |

A table with no tenant column cannot be proven to belong to the caller, so it is
not exposed. Serving it unfiltered from an endpoint that calls itself
tenant-scoped would make the guarantee a lie, and the lie would stay invisible
until a second tenant existed.

Excluded tables are **reported** in `/tables` as `excludedNoTenantColumn`, so the
gap is visible rather than looking like missing data.

**Two things must land before this is a useful analysis surface:** an ETL that
populates the analytical zone, and a `tenant_id` backfill on the winin tables.

## Read-only by construction

The DuckDB connection is `:memory:` with Lance datasets registered into it. The
catalog file is never opened — it is single-writer and normally held by
`lakehouse_ui.py`. Datasets are registered via `.to_lance()`, not `.to_arrow()`,
so DuckDB pushes projections and filters into the scan instead of materialising
whole tables. All 23 register in ~0.05s.

The SQL admission checks (single statement, `SELECT`/`WITH` only, no DDL/DML) are
a blast-radius guard, not the security border — the views are.

## Run it

```bash
./start.sh                 # reads .token, listens on :8141
crontab -l | grep lakehouse-query   # @reboot entry
```

Not a systemd unit, deliberately: `systemctl daemon-reload` on this box revokes
`--gpus` from running containers. Same reasoning as `workers/sportsbook-analytics`.

## API

```
GET  /healthz                          -> {ok, db, maxRows}
GET  /tables    X-Tenant-Id: <tenant>  -> {tables[], excludedNoTenantColumn[], tenant}
POST /query     X-Tenant-Id: <tenant>  {"sql": "..."}
                                       -> {columns, rows, rowCount, truncated, elapsedSec}
```

`X-Tenant-Id` is required and has no default — a default would silently widen
every query that forgot to set it. It is supplied by the CAO server, which
resolves it from an OAuth token; this endpoint never sees an end user and is not
the auth boundary.
