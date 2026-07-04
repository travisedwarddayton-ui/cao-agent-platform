# winin-citrix ops — IWCS reach + login chain

Operational scripts that drive the **only** path to the IWCS operator console:
the app host (`10.101.114.34:8080/iwcs/`) is reachable **only** through the
Citrix HDX session, never routed directly over the VPN. Everything here operates
IWCS *through the rendered UI* (authorized RPA) — no host code-exec, no API bypass.

## LangGraph-driven (hard requirement)

All RPA is LangGraph-driven, and reaching the console is itself RPA. The access
chain is a deterministic `StateGraph` — `winin_worker.access_subgraph` — with
fail-closed gates at every step; `ops/run_iwcs.py` builds the production
effectors (`SubprocessAccessOps`) and runs it, guaranteeing teardown via
try/finally. `reach_and_login.sh` is now a thin wrapper around `run_iwcs.py`.
The end-to-end graph `winin_worker.iwcs_graph` composes
**access → deposit → (conditional) voucher** with teardown as the common sink.
The Python scripts below (`diag_*.py`, `eula_accept_run.py`, `locate_fields.sh`)
remain as the graph's *effectors*; the graph replaced the bash *orchestration*.

**Live-proven 2026-07-04** (`ops/run_iwcs.py`, single VPN attempt, ~72s, exit 0):
`session_ready=true, tunnel_up=true, ica_valid=true, rendered=true,
eula_present=false, login_submitted=true, logged_in=true, error=null` — landed
authenticated on `Integrated Wallet :: Customer search`
(`/iwcs/jsps/cs/search/search.faces`) and torn down clean (openfortivpn/Xvfb/
wfica/ppp0 all gone).

## The chain (nodes of `access_subgraph`)

Proven end-to-end 2026-07-04 (lands authenticated on the IWCS Customer Search console):

```
openfortivpn ── VPN into the Winin VPC
   │
Playwright ──── StoreFront browser login over HTTP:80  (diag_playwright_login.py)
   │            (pure-HTTP Resources/List returns a server-side IIS 500; the
   │             browser executes the client JS and enumerates fine → .ica)
wfica ───────── render the published Chrome/IWCS into Xvfb :99
   │            (Xvfb as root + `-extension MIT-SHM`: cross-user shared memory
   │             otherwise crashes wfica with BadAccess(MIT-SHM) at HDX render)
eula.py ─────── conditional one-time Citrix EULA accept        (eula_accept_run.py)
   │            (probes for the dialog; clicks Accept only if present)
xdotool ─────── OCR-located one-time IWCS login                (locate_fields.sh)
                (OCR the Username/Password labels + connected-components the
                 input boxes, cross-checked; fail-closed; submit via Enter)
```

Single VPN attempt, single login submission, **no retry**, always tears down clean.

## Safety invariants

- **No credential is hardcoded.** `WININ_IWCS_USERNAME` / `WININ_IWCS_PASSWORD`
  (and StoreFront/VPN creds) are read from the gitignored `.env` at runtime.
- **Single attempt / lockout-safe** on all logins (shared regulated account).
- **Fail-closed**: if the login fields can't be confidently located, it types
  nothing and reports — never blind-clicks.
- `sudo` is used only for `openfortivpn`, `Xvfb :99`, and `wfica`.

## Config (env; repo-relative defaults)

| var | default | meaning |
|-----|---------|---------|
| `WININ_ENV` | `<worker>/.env` | gitignored creds/config |
| `WININ_WORK` | `/tmp/winin-ops` | artifacts (logs, screenshots, .ica) |
| `WININ_VENV` | `<worker>/.venv-diag/bin/python` | python w/ playwright+requests |
| `WININ_VPN_CONF` | `/etc/winin-worker/vpn.conf` | openfortivpn config (0600 root) |
| `WININ_STOREFRONT_IP` | `10.101.116.41` | StoreFront host |

Requires (host-provisioned, not in-repo): Citrix ICAClient (`wfica`),
`.venv-diag` with Playwright + Chromium, `xdotool`/`xclip`/ImageMagick,
`tesseract`, `Xvfb`.

## Run

```bash
bash ops/reach_and_login.sh      # ONE attempt; inspect $WININ_WORK/iwcs_afterlogin.png
```

Next: in-console coordinate calibration (search-by-phone → customer → Wallet →
Adjust balance) so `deposit_subgraph` / `voucher_subgraph` drive the console.
