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

## Single-threaded, on purpose

Every query runs under a lock, so threading bought no concurrency. What it did
buy was creating a DuckDB connection and its registered Lance datasets on one
thread and tearing them down on another, which **segfaulted the process after
each query** (`status=11/SEGV`). systemd restarted it five seconds later, so the
symptom was that the first query succeeded and the next hit a dead socket.

A serial `HTTPServer` matches what the lock already enforced and removes the
whole class of cross-thread native teardown. Do not reintroduce
`ThreadingHTTPServer` without also removing the lock and proving the teardown is
safe.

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
sudo cp lakehouse-query.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/lakehouse-query.service.d
printf '[Service]\nEnvironment=LAKEHOUSE_QUERY_TOKEN=%s\n' "$(cat .token)" \
  | sudo tee /etc/systemd/system/lakehouse-query.service.d/token.conf >/dev/null
sudo chmod 600 /etc/systemd/system/lakehouse-query.service.d/token.conf
sudo systemctl daemon-reload && sudo systemctl enable --now lakehouse-query
```

`start.sh` still works for a foreground run, but the unit is what keeps it up.

A systemd unit rather than the `@reboot` crontab used by
`workers/sportsbook-analytics`, and that is a deliberate reversal. The crontab
convention exists because `systemctl daemon-reload` revokes `--gpus` from
running containers on this box. But a backgrounded shell process **swallows a
native crash silently** — this service segfaulted after every query for an
evening and looked like an unrelated environment problem, because nothing was
watching it. systemd logged `status=11/SEGV` on the first restart and the cause
was obvious within minutes. Supervision that reports failure was worth more here
than the reload risk, which only matters when a container is using the GPU.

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
