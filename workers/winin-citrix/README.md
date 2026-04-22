# Winin deposit reconciliation worker

Python worker that runs on a dedicated VM inside Winin's network. Reads customer
deposit emails, verifies each against IWCS via a Citrix HTML5 session, posts
proposals to the CAO Sportsbook Finance ledger, and — after Carlos approves the
proposal from the CAO dashboard — executes the deposit in IWCS and records the
outcome.

## How it fits into the stack

```
Winin VM                              CAO server (this repo)
┌───────────────────────────────┐     ┌──────────────────────────────────┐
│ winin-worker (this package)   │     │ /api/winin/deposits              │
│                               │     │   POST  (worker token)           │
│ emails → parse → Citrix       ├────►│   GET   (worker token or session)│
│         → POST /deposits      │     │                                  │
│                               │     │ /api/winin/deposits/:id/approve  │
│                               │     │   POST  (session only — Carlos)  │
│                               │     │                                  │
│ polls approved → Citrix       │     │ /api/winin/deposits/:id/executed │
│         → POST /executed      ├────►│   POST  (worker token)           │
└───────────────────────────────┘     └──────────────────────────────────┘
```

The worker never approves anything on its own — approval is a human-only
operation at the CAO dashboard. Every deposit that moves money was approved by
a signed-in user.

## Install

```bash
cd workers/winin-citrix
python3 -m pip install -e '.[dev]'
python3 -m playwright install chromium
```

## Configure

Copy `.env.example` to `.env` and fill in:

- `CAO_BASE_URL` — base URL of the CAO server (no trailing slash)
- `WININ_WORKER_TOKEN` — must match the CAO server's `WININ_WORKER_TOKEN`
- `STOREFRONT_URL` / `STOREFRONT_USERNAME` / `STOREFRONT_PASSWORD` — Citrix
- `WININ_EMAIL_SOURCE_PATH` — directory of email JSON files (filesystem source)

## Run

```bash
# one ingest pass (reads emails → posts proposals → exits)
winin-worker ingest

# one execute pass (picks up approved → runs IWCS → exits)
winin-worker execute

# supervisor — alternates ingest and execute forever, this is what systemd runs
winin-worker run
```

## Email sources

The worker decouples email transport from processing via the
`winin_worker.email_sources.EmailSource` interface. Shipped today:

- `FilesystemEmailSource` — reads `*.json` from a directory. After successful
  processing, the file is moved into `.processed/` so it isn't read again.
  This is what the tests use and what dev runs against.

When Winin provisions Gmail/IMAP credentials, add a `GmailEmailSource` that
implements the same interface. The orchestrator won't change.

## What goes where in the workflow

| Step | Component | Notes |
|------|-----------|-------|
| Fetch unprocessed email | `EmailSource.fetch_unprocessed()` | Filesystem today, Gmail/IMAP later |
| Extract fields | `email_parser.parse()` | Regex-based; falls back to LLM in a later pass |
| Open Citrix session | `CitrixClient.login() + launch_iwcs()` | One session per ingest/execute pass, reused across rows |
| Verify customer | `CitrixClient.verify_customer(phone)` | Types phone into canvas, reads back name+balance |
| Post proposal | `CAOClient.submit_proposal()` | Idempotent on emailId while status=pending |
| Mark email processed | `EmailSource.mark_processed()` | Only after successful submit OR 409 already-terminal |
| Poll approved | `CAOClient.list_approved()` | Worker token (GET accepts both token and session) |
| Execute deposit | `CitrixClient.deposit(phone, amount)` | Canvas clicks; real IWCS form fields come next |
| Record execution | `CAOClient.record_execution()` | Worker token; transitions approved → executed/failed |

## Wallet state reading

The `CitrixClient` has a pluggable `WalletStateReader`. In tests it uses
`MockSessionEventsReader`, which hits the bundled mock's `/session/events`
endpoint. Real Citrix doesn't have this endpoint — when we flip to real
StoreFront, provide a reader that either (a) uses a vision model on the canvas
screenshot or (b) makes direct HTTP calls to IWCS's JSF endpoints from inside
the Citrix-hosted browser. The orchestrator is agnostic.

## Tests

The test suite spawns the mock Citrix StoreFront AND the real CAO Express
server as subprocesses, so it exercises the full stack.

**Prerequisites:**
- MongoDB reachable at `MONGO_URI` (or the default — `docker compose up mongodb`)
- CAO repo's Node deps installed (`npm install` at the repo root)

**Run:**

```bash
cd workers/winin-citrix
python3 -m pytest -v
```

The primary test covers:
1. 3 seed emails → ingest → 3 proposals posted, match/mismatch verdicts correct
2. Worker-token GET of the ledger returns the 3 pending rows
3. Emails marked processed (moved to `.processed/`)
4. Simulated approval via direct Mongo update (mirrors the UI button)
5. execute pass → 2 deposits executed in IWCS mock with correct balance deltas
6. Re-running ingest is a no-op (emails already processed)
7. Re-running execute is a no-op (no more approved rows)

Plus:
- Unparseable emails don't get marked processed and don't post bogus proposals
- Bad worker token → 401 from the CAO server; bad payload → 400 with error detail

## Deploying to the Winin VM

1. Install FortiClient VPN and autoconnect at boot (see `docker/systemd/winin-vpn.service`)
2. Install Python 3.11+, Chromium, Playwright
3. `pip install -e .` from this directory
4. Copy `.env` with production values
5. Install the systemd unit: `sudo cp docker/systemd/winin-worker.service /etc/systemd/system/ && sudo systemctl enable --now winin-worker`

The worker runs under its own user, logs to journald, and restarts on failure.
