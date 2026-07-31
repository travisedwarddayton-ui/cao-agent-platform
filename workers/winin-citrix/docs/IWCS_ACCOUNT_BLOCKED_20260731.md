# The IWCS account is blocked, and we spent nine hours asking it again

**2026-07-31 18:25Z.** Asked to bring IWCS up. It cannot be brought up from this
box. IWCS is refusing the login outright.

## What the page actually says

`/tmp/winin-ops/iwcs_afterlogin.png`, captured by the 20:09 CEST recovery attempt,
shows the IWCS login page at `10.101.114.34:8080/iwcs/login.faces` with a red line
under the card:

```
Your account is blocked...
```

`field_readback_crop.png` from the same attempt shows the username field
containing `jsemiday`, correctly and completely typed. So the credentials are
being entered properly and the account itself is refusing.

## Why nobody knew

`verify_logged_in` (src/winin_worker/access_subgraph.py) takes that exact
screenshot and then only reads WINDOW TITLES. A rejected login and an
unrenderable session both come out as "post-login titles do not show an
authenticated IWCS console". The one place IWCS explains itself was captured to
disk every ten minutes for nine hours and never read.

Meanwhile the monitor rollup consulted `iwcs_window_present` but never
`iwcs_logged_in`, so a window parked on the login page returned `GREEN / OK`
continuously from 08:45:04Z. Nine hours and twenty minutes of GREEN over a locked
account.

## The loop was making it worse

`winin_warmkeeper.sh` re-warms every `REWARM_COOLDOWN_S` (600s) whenever the
session is cold. Cold it was, so it submitted a login roughly every ten minutes,
about 56 attempts, into an account that was already locked. The two-strike
comment in that script exists precisely to prevent this and it only ever guarded
the FortiGate reconnect, never the IWCS app login.

## What changed

1. `ops/recover_session.sh` now OCRs `iwcs_afterlogin.png` with local tesseract
   after a failed login and, on an account-blocked notice, writes
   `/var/lib/winin-worker/monitor/iwcs_account_blocked.flag` and exits 3. It also
   refuses to start while that flag exists. Full-page OCR drops characters on
   that small red text (measured: "Your account s blocked"), so the match is on
   `account` AND `blocked` rather than the sentence.
2. `ops/winin_warmkeeper.sh` halts re-warm entirely while the flag exists. A
   cooldown spaces attempts out; only a halt stops them.
3. `ops/monitor_subgraph.py` gained two rollup branches it never had: the flag
   yields `DOWN / IWCS_ACCOUNT_BLOCKED`, and `iwcs_logged_in is False` yields
   `DEGRADED / IWCS_WINDOW_PRESENT_NOT_AUTHENTICATED`. GREEN can no longer
   coexist with nobody being logged in.

The flag does NOT self-clear. A lock guard that times itself out is just a slower
version of the loop that caused this.

## Verified after the change

```
warmkeeper: re-warm HALTED: IWCS account is BLOCKED (...) — a human must clear ...
overall     DOWN
action      IWCS_ACCOUNT_BLOCKED: ...
iwcs_logged_in  False
```

## What actually unblocks it

**Corrected 2026-07-31 after re-grounding in `winin_credentials`.** Not "Winin or
IGT" in the abstract. The blocked layer is the IWCS APP account `jsemiday`
(layer 3 of four), and this box has hit this exact wall before: `c.devarona` was
blocked the same way on 2026-07-14, with IWCS showing the same generic rejection
it shows for a bad password.

The documented remedy is **Carlos, in Retail Terminals Manager → Operators →
select the operator → Unblock/Unlock**. The same source carries the same warning
this incident earned the hard way: *do NOT attempt again; each try can extend the
lock timer.*

Once he confirms the unblock, delete
`/var/lib/winin-worker/monitor/iwcs_account_blocked.flag` and the warmkeeper
re-warms on its next minute tick.

## The four login layers are INDEPENDENT

Recorded because conflating them is what made an earlier version of this write-up
wrong. Per `winin_credentials`:

| # | Layer | Account | State right now |
|---|---|---|---|
| 1 | FortiClient VPN, via the compose sidecar | `cdevarona` | UP, tunnel healthy |
| 2 | Citrix StoreFront launch | `ATHMOVIL` | WORKING, publishes the tile, session renders |
| 3 | **IWCS app** | **`jsemiday`** | **BLOCKED — this outage** |
| 4 | Accounting deposit inbox, Gmail OAuth | `accounting@wininpr.com` | revoked grant, unrelated |

Layers 1 to 3 are the sidecar path. Layer 4 is the app's Gmail OAuth and touches
none of them. **A blocked IWCS operator does not block email ingest, and a dead
Gmail grant does not block IWCS.** They are two separate outages that happened to
land on the same day.

## Still outstanding

17 orphaned `wfica` clients holding ~3.7 GiB, tracked in
`WFICA_ORPHAN_LEAK_20260731.md`. Not reaped: there is still no as-built reaper,
and that work belongs in the 8PM to 6AM window. It is not what is blocking login.
