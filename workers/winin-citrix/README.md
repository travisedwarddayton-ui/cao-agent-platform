# Winin Citrix sidecar

HTTP sidecar that runs on the always-on VPN VM and exposes the Citrix
automation behind a 4-endpoint API. The TS LangGraph at
`src/winin/deposit-graph.ts` is the orchestrator; this worker only owns
the warm Citrix session and the vision-driven IWCS actions.

## How it fits into the stack

```
Cloud Run (TS)                               winin-vpn-gateway VM (Python)
┌──────────────────────────────────┐         ┌─────────────────────────────────┐
│ deposit-graph.ts                 │         │ winin-worker serve               │
│                                  │  HTTPS  │   POST /verify    → WalletRecord │
│   ┌──────────────────────────┐   ├────────►│   POST /deposit   → DepositOutc. │
│   │ CitrixSidecarDriver      │   │ Bearer  │   POST /voucher   → VoucherOutc. │
│   │  (iwcs-driver-citrix.ts) │   │ token   │   POST /role-check               │
│   └──────────────────────────┘   │         │   GET  /healthz                  │
│                                  │         │                                  │
│  graph: gate → audit-pending →   │         │   ┌──────────────────────────┐   │
│   acquire-lock → citrix-connect  │         │   │ singleton CitrixClient   │   │
│   → verify-customer → execute    │         │   │  (Playwright + vision)   │   │
│   -deposit → drift-check →       │         │   └──────────────────────────┘   │
│   write-audit → verify-audit →   │         │           │                      │
│   complete-audit                 │         │           ▼                      │
└──────────────────────────────────┘         │   Citrix StoreFront/HTML5         │
                                             │       (inside VPN tunnel)         │
                                             └─────────────────────────────────┘
```

The orchestration (Mongo audit row, per-customer lock, coherence verify)
lives in the TS graph. The Python sidecar is a thin layer over
`CitrixClient.{verify_customer, deposit, issue_voucher,
verify_operator_role}` plus an auth check.

## Install on the VPN VM

The VM already runs the openfortivpn service that gives Cloud Run private
access to Winin's network (`project_winin_vpn_gateway`). Add this sidecar
alongside that.

```bash
# 1. System deps for headless Chromium
sudo apt-get update
sudo apt-get install -y python3.11 python3.11-venv \
  libnss3 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libxcomposite1 \
  libxdamage1 libxrandr2 libgbm1 libxss1 libasound2

# 2. Worker user + dirs
sudo useradd --system --create-home --shell /bin/false winin
sudo mkdir -p /opt/winin-worker /etc/winin-worker /var/log/winin-worker \
              /var/lib/winin-worker/screenshots \
              /var/lib/winin-worker/playwright-browsers
sudo chown -R winin:winin /opt/winin-worker /var/log/winin-worker /var/lib/winin-worker

# 3. Install the worker into a venv (run as the winin user)
sudo -u winin python3.11 -m venv /opt/winin-worker/.venv
sudo -u winin /opt/winin-worker/.venv/bin/pip install --upgrade pip
sudo -u winin /opt/winin-worker/.venv/bin/pip install -e /path/to/this/dir

# 4. Install Chromium INTO /var/lib/winin-worker (NOT /home/winin/.cache,
#    which is invisible to the service because of ProtectHome=true in the
#    systemd unit). The service runs with PLAYWRIGHT_BROWSERS_PATH pinned
#    to this directory.
sudo -u winin PLAYWRIGHT_BROWSERS_PATH=/var/lib/winin-worker/playwright-browsers \
  /opt/winin-worker/.venv/bin/python -m playwright install chromium
```

## Configure

```bash
# 4. Pull the sidecar token from Secret Manager and lay down the env file
gcloud secrets versions access latest --secret=winin-sidecar-token > /tmp/tok
gcloud secrets versions access latest --secret=winin-citrix-username > /tmp/cu
gcloud secrets versions access latest --secret=winin-citrix-password > /tmp/cp

sudo tee /etc/winin-worker/env > /dev/null <<EOF
WININ_SIDECAR_TOKEN=$(cat /tmp/tok)
STOREFRONT_URL=https://10.101.116.41
STOREFRONT_USERNAME=$(cat /tmp/cu)
STOREFRONT_PASSWORD=$(cat /tmp/cp)
STOREFRONT_INSECURE=true
STOREFRONT_STORE_PATH=/Citrix/PR-STWeb
CITRIX_HEADLESS=true
WININ_EXECUTE_ENABLED=false
WININ_MAX_DEPOSIT_AMOUNT=5000
WININ_OPERATOR_NICKNAME=Devo
WININ_SCREENSHOTS_DIR=/var/lib/winin-worker/screenshots
ANTHROPIC_API_KEY=$(gcloud secrets versions access latest --secret=anthropic-api-key)
EOF
sudo chown winin:winin /etc/winin-worker/env
sudo chmod 0600 /etc/winin-worker/env
rm -f /tmp/tok /tmp/cu /tmp/cp
```

## Start

```bash
# 5. Install + start the systemd unit
sudo cp docker/winin-worker.service /etc/systemd/system/winin-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now winin-worker
sudo systemctl status winin-worker
sudo journalctl -u winin-worker -f
```

## Healthcheck

```bash
# Local — proves the sidecar process is up and config is valid
curl -s http://127.0.0.1:8080/healthz | jq

# From Cloud Run TS service — proves VPC connectivity + bearer auth
curl -s -H "Authorization: Bearer $WININ_SIDECAR_TOKEN" \
     http://10.x.x.x:8080/healthz | jq
```

A healthy response:
```json
{
  "ok": true,
  "session_state": "cold",
  "uptime_seconds": 0,
  "execute_enabled": false,
  "store_path": "/Citrix/PR-STWeb",
  "operator_nickname": "Devo"
}
```

`session_state: cold` is expected on first boot — the Citrix session opens
lazily on the first `/verify` or `/deposit`. After that, `warm`.

## Activation gates (D9 posture)

The kill switch is `WININ_EXECUTE_ENABLED`. Until you flip it to `true`
and restart the service, `/deposit` and `/voucher` return an `error`
field of `"execute disabled"` without touching IWCS. `/verify` and
`/role-check` work either way — both are read-only.

To activate live deposits, ALL must be true:

1. **VM**: `WININ_EXECUTE_ENABLED=true` in `/etc/winin-worker/env`, service restarted
2. **VM**: Citrix + IWCS credentials valid (test with `/role-check`)
3. **Cloud Run (TS)**: `WININ_LIVE=true`, `WININ_SIDECAR_URL`, `WININ_SIDECAR_TOKEN`
4. **Cloud Run (TS)**: `WININ_OPERATOR_MEMO` set to whatever Carlos assigns
5. **Sanity probe**: TS `/api/winin/health` reports `driverMode: live`

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | none | Liveness + structural state. Safe for monitors. |
| `POST /verify` | bearer | Phone-only lookup + compliance reads. No writes. |
| `POST /deposit` | bearer | The one irreversible write. HTTP 200 + `error` field signals ambiguity. |
| `POST /voucher` | bearer | Post-deposit voucher (Manage Vouchers → Add new). |
| `POST /role-check` | bearer | G-4 startup probe: bot operator visibility. |

All write endpoints honor `WININ_EXECUTE_ENABLED` and refuse cleanly when
the kill switch is off.

## Tests

```bash
cd workers/winin-citrix
python3 -m pytest -v
```

Covers:
- HTTP server auth + endpoint shapes (`test_http_server.py`)
- Wallet compliance gate (`test_compliance_check.py`, `test_deposit_compliance_integration.py`)
- Config (`test_config_credentials.py`, `test_config_operator_nickname.py`)
- Deposit + voucher goal builders (`test_deposit_goal.py`, `test_voucher_goal.py`)
- Operator-role guard (`test_operator_role_guard.py`)

No real Citrix is touched in unit tests — the integration tests use the
bundled mock StoreFront under `tests/mock/`.

## Operational gotchas (learned during 2026-05-14 first deploy)

**Playwright thread affinity.** Playwright sync API is bound to the thread
that called `sync_playwright().start()`. FastAPI sync route handlers run
in a multi-thread pool, so a second request from a different thread
trips "Playwright Sync API inside the asyncio loop." The sidecar
mitigates this with a SINGLE dedicated worker thread (`_pw_thread`)
that owns all Playwright operations; handlers push closures via a
queue. See `_pw_call` in `http_server.py`.

**ProtectHome=true blocks /home/winin/.cache.** The systemd unit
hardening prevents the service from reading `/home/winin/`, even
though it runs as that user. Playwright's default browser cache lives
at `~/.cache/ms-playwright/`, which is invisible to the service. The
unit sets `PLAYWRIGHT_BROWSERS_PATH=/var/lib/winin-worker/playwright-browsers`
which IS listed under `ReadWritePaths`. Always install Chromium with
this env var set, OR remove `ProtectHome=true` from the unit.

**Probe end-to-end with the readiness script.** From your laptop, run:

```bash
WININ_WORKER_TOKEN=$(gcloud secrets versions access latest --secret=winin-worker-token) \
  tsx scripts/winin-readiness-probe.ts
```

8 layers checked; exits 0 when fully wired (with expected D9 blockers
still flagged) or 1 with operator-actionable next steps when broken.
