#!/usr/bin/env bash
# GOLDEN PROCESS preflight for the sportsbook reconcile.
#
# Every drift that has bitten this project shared one property: it left no
# evidence. Production behaviour changed with no commit, a scrape truncated while
# reporting success, a second writer claimed credits nobody could see. This script
# turns each of those into a loud, checkable fact BEFORE a run, so drift is caught
# by a machine instead of by Travis noticing the UI looks wrong.
#
#   ops/golden_check.sh          # report, exit 1 on any FAIL
#   ops/golden_check.sh --warn   # report, always exit 0 (for cron logging)
#
# Add a check here whenever a new class of drift is found. Never delete one to
# make the output green.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"                 # workers/winin-citrix
REPO="$(cd "$ROOT/../.." && pwd)"
WARN_ONLY=0; [ "${1:-}" = "--warn" ] && WARN_ONLY=1
FAILED=0

pass() { printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; FAILED=1; }
info() { printf '  ....  %s\n' "$1"; }

echo "GOLDEN PROCESS CHECK  $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo "repo: $REPO"
echo

# ── 1. Production code must be committed ────────────────────────────────────
# The mirror-only regression (2026-07-26 23:04) changed what the cron did, from
# an uncommitted working-tree edit. No commit, no diff, no review, no way to see
# it. Reconciliation returned 0 for 11 hours.
echo "[1] production code is committed"
DIRTY="$(cd "$REPO" && git status --porcelain -- \
    workers/winin-citrix/src workers/winin-citrix/ops \
    workers/sportsbook-analytics 2>/dev/null | grep -v '^??' || true)"
if [ -z "$DIRTY" ]; then
    pass "no uncommitted changes in code the cron executes"
else
    fail "UNCOMMITTED production code — this is exactly how the last regression hid:"
    echo "$DIRTY" | sed 's/^/          /'
fi

# ── 2. Work is landed on main ───────────────────────────────────────────────
# main sat 119 commits / 2 months behind while all real work lived on a feature
# branch, so there was no shared baseline to diff a regression against.
echo "[2] work is landed on origin/main"
(cd "$REPO" && git fetch --quiet origin 2>/dev/null || true)
AHEAD="$(cd "$REPO" && git rev-list --count origin/main..HEAD 2>/dev/null || echo '?')"
BEHIND="$(cd "$REPO" && git rev-list --count HEAD..origin/main 2>/dev/null || echo '?')"
if [ "$AHEAD" = "0" ]; then
    pass "HEAD is on origin/main (nothing unlanded)"
else
    fail "$AHEAD commit(s) not on origin/main — land them"
fi
[ "$BEHIND" != "0" ] && fail "HEAD is $BEHIND behind origin/main — you are building on a stale base"

# ── 3. Exactly ONE reconciler ───────────────────────────────────────────────
# Two writers wrote the deposit<->credit relationship in two key formats
# (phone:txn vs bare txn). 332 credits ended up claimed on the email side but
# unclaimed in the ledger, so the matcher still offers them and a second deposit
# can take a credit that is already spoken for.
echo "[3] exactly one reconcile process is scheduled"
N_RECON="$(crontab -l 2>/dev/null | grep -c 'run_reconcile.sh' || true)"
N_ROGUE="$(crontab -l 2>/dev/null | grep -c 'sportsbook-analytics/reconcile' || true)"
[ "$N_RECON" = "1" ] && pass "run_reconcile.sh scheduled exactly once" \
                     || fail "expected 1 run_reconcile.sh cron entry, found $N_RECON"
[ "$N_ROGUE" = "0" ] && pass "no second reconciler scheduled" \
                     || fail "a second reconciler is scheduled — one owner only"

# ── 4. The money kill-switch is where you think it is ───────────────────────
# Memory claimed ARMED while .env said false, and claimed disarmed while .env
# said true. Read the file, never the memory.
echo "[4] money kill-switch state (read from disk, never assumed)"
EXEC_FLAG="$(grep -E '^WININ_EXECUTE_ENABLED=' "$ROOT/.env" 2>/dev/null | cut -d= -f2 | tr -d '[:space:]')"
case "$EXEC_FLAG" in
    false) pass "WININ_EXECUTE_ENABLED=false — read-only, nothing posts" ;;
    true)  info "WININ_EXECUTE_ENABLED=true — ARMED. Deliberate? Money can move." ;;
    *)     fail "WININ_EXECUTE_ENABLED unreadable ('$EXEC_FLAG')" ;;
esac

# ── 5. Scrapes must record failures ─────────────────────────────────────────
# iwcs_ledger_scrapes.ok was 1 on all 582 rows because record_scrape was only
# reached on success: a customer that never synced was indistinguishable from one
# that synced perfectly, and there was no denominator for a success rate.
echo "[5] scrape failures are recorded (a success rate has a denominator)"
grep -q 'ok=False' "$ROOT/src/winin_worker/ledger_scrape_subgraph.py" \
    && pass "verify_and_store records failed scrapes with ok=0" \
    || fail "failed scrapes are not recorded — silent failure has returned"

# ── 6. Page advance is verified, never assumed ──────────────────────────────
# A fixed base+pitch pager click drifted off target from page 4 and capped every
# scrape at ~30 rows while reporting success. 318 of 582 scrapes were identical.
echo "[6] pagination confirms advance instead of assuming geometry"
grep -q '_click_page_link' "$ROOT/src/winin_worker/ledger_scrape_subgraph.py" \
    && pass "page advance is confirmed by transaction ids changing" \
    || fail "advance-verification is gone — silent truncation risk"


# ── 7. The live pre-post duplicate sync is active ───────────────────────────
# With it off, check_no_duplicate reasons over a mirror up to 5 minutes stale.
# That is the exact mechanism of the 2026-07-22 double-deposits.
echo "[7] live pre-post duplicate sync is active"
PP="$(grep -E '^WININ_PREPOST_SYNC=' "$ROOT/.env" 2>/dev/null | cut -d= -f2 | tr -d '[:space:]' | tr 'A-Z' 'a-z')"
case "$PP" in
    off|0|false|no) fail "WININ_PREPOST_SYNC=$PP — the duplicate gate is reading a STALE mirror" ;;
    *)              pass "pre-post sync active (default ON; .env does not disable it)" ;;
esac

# ── 8. Deposit cap is coherent (ONE name) ───────────────────────────────────
# config.py read WININ_MAX_DEPOSIT_AMOUNT while the click gate read
# WININ_MAX_DEPOSIT, so the configured number was decorative and the enforced one
# invisible. One resolver now. NO CAP is a valid owner choice (2026-07-27); this
# check exists so the state is never a surprise.
echo "[8] deposit cap is coherent and stated"
CAP="$("$ROOT/.venv/bin/python" -c "
import sys; sys.path.insert(0,'$ROOT/src')
from winin_worker.deposit_subgraph import _deposit_cap
c=_deposit_cap(); print('none' if c==float('inf') else f'{c:.2f}')" 2>/dev/null)"
case "$CAP" in
    none) pass "no per-deposit cap (owner decision) — a mis-parsed amount is NOT circuit-broken" ;;
    "")   fail "could not resolve the deposit cap" ;;
    *)    pass "per-deposit cap enforced: \$$CAP" ;;
esac

# ── 9. The write window is enforced ─────────────────────────────────────────
# This is a CUSTOMER COMMITMENT, not an internal convention. On the 2026-07-22
# call Carlos asked for it directly: "just have the bot stop at six" and "can we
# set it on a time frame versus running 24 hours". It was silently removed on
# 2026-07-26 by adding window tokens to the cron line, then restored. Removing it
# again breaks a promise, so it is checked, not remembered.
echo "[9] the 8PM-6AM PR write window is enforced (Carlos asked for this)"
WIN_OVERRIDE="$(crontab -l 2>/dev/null | grep run_reconcile.sh | grep -c 'WININ_WRITE_WINDOW' || true)"
[ "$WIN_OVERRIDE" = "0" ] \
    && pass "no window override on the reconcile cron" \
    || fail "the reconcile cron overrides WININ_WRITE_WINDOW — the bot can post outside 8PM-6AM PR"

# ── 10. Deployed artifacts match the repo ───────────────────────────────────
# Found 2026-07-27: run_gmail_ledger_sync.sh copied the fetcher into the agents
# container ONLY IF MISSING, so editing the repo never deployed. The container ran
# a stale version indefinitely with no signal, and a drop-accounting change ran
# with zero effect until someone checked. Check [1] catches uncommitted code on
# disk; it cannot see code that is committed but never shipped. This closes that.
echo "[10] the container is running the repo's fetcher, not a stale copy"
MJS="$REPO/workers/sportsbook-analytics/gmail_ledger_sync.mjs"
if [ ! -f "$MJS" ]; then
    fail "fetcher missing from the repo: $MJS"
elif ! sudo -n docker inspect -f '{{.State.Running}}' cao-agent-platform-agents-1 2>/dev/null | grep -q true; then
    info "agents container not running — cannot compare (sync would be skipping anyway)"
else
    SRC="$(md5sum < "$MJS" | cut -d' ' -f1)"
    DST="$(sudo -n docker exec cao-agent-platform-agents-1 md5sum /app/tokens/gmail_ledger_sync.mjs 2>/dev/null | cut -d' ' -f1)"
    if [ -z "$DST" ]; then
        info "fetcher not yet in the container — next sync tick deploys it"
    elif [ "$SRC" = "$DST" ]; then
        pass "container fetcher matches the repo ($SRC)"
    else
        fail "container fetcher is STALE ($DST != $SRC) — repo edits are not deployed"
    fi
fi

# ── 11. Host egress path (why the winin tunnel dies) ────────────────────────
# Diagnosed 2026-07-27. The FortiGate tunnel died twice with "No response to 4
# echo-requests" after 143 and 325 minutes -- not a session limit. The cause is
# underneath it: Proton VPN is the host's DEFAULT EGRESS, and when it drops the
# route changes beneath an already-established tunnel, which pppd can only report
# as a dead link. Confirmed by proton0 being absent while UFW logs showed traffic
# on it minutes before the drop.
#
# Reported, not enforced: running without Proton may be perfectly fine. The point
# is that a winin tunnel death should have an IMMEDIATELY visible correlate rather
# than costing hours to reconstruct -- and that the single permitted reconnect
# attempt should not be spent while the egress is mid-flap.
echo "[11] host egress path (correlate with winin tunnel drops)"
if ip a show proton0 >/dev/null 2>&1; then
    info "egress via proton0 (Proton VPN up) — a Proton flap will kill the winin tunnel"
else
    info "proton0 ABSENT — egress is $(ip route get 8.8.8.8 2>/dev/null | grep -oP 'dev \K\S+' | head -1). If the winin tunnel just died, this is why."
fi

# ── 12. The two deposit classifiers still agree on the LIVE vocabulary ──────
# G-07. `reconcile_reader._is_deposit` decides which IWCS credits may be claimed
# against a customer's ATH email; `analytics._cat` buckets the same rows on Carlos's
# dashboard. They were written months apart from different examples and had drifted
# to disagree on 'down Account' -- an OCR transposition of a REVERSAL that the money
# path was calling a deposit.
#
# tests/test_shared_deposit_class.py pins the vocabulary observed on 2026-07-27. This
# check does the part a fixture structurally cannot: IWCS keeps inventing tx_type
# spellings, and a NEW one the two classify differently would sail past a green suite.
echo "[12] deposit classifiers agree across every tx_type in the lake"
CLS="$(/mnt/projects/Deathstar-Lakehouse/.venv/bin/python - <<'PYEOF'
import ast, re, sys
sys.path.insert(0, "/mnt/projects/dev/cao-agent-platform/workers/winin-citrix/src")
from winin_worker.reconcile_reader import _is_deposit
A = "/mnt/projects/dev/cao-agent-platform/workers/sportsbook-analytics/analytics.py"
node = next(n for n in ast.parse(open(A).read()).body
            if isinstance(n, ast.FunctionDef) and n.name == "_cat")
ns = {"re": re}; exec(compile(ast.Module(body=[node], type_ignores=[]), A, "exec"), ns)
import lancedb
rows = lancedb.connect("/mnt/projects/Deathstar-Lakehouse/lance/CAO").open_table(
    "iwcs_ledger").search().limit(500000).to_list()
bad = sorted({str(r.get("tx_type")) for r in rows
              if (ns["_cat"](r.get("tx_type")) == "DEPOSIT") != bool(_is_deposit(r.get("tx_type")))})
print(f"{len(rows)}|{'; '.join(bad)}")
PYEOF
)"
if [ -z "$CLS" ]; then
    info "lakehouse not readable from here — agreement unverified (suite still pins the known vocabulary)"
elif [ "${CLS#*|}" = "" ]; then
    pass "both classifiers agree on all ${CLS%%|*} ledger rows"
else
    fail "classifiers DISAGREE on: ${CLS#*|} — the dashboard and the money path mean different things by 'deposit'"
fi

echo
if [ "$FAILED" = "0" ]; then
    echo "GOLDEN: all checks pass."
else
    echo "DRIFT DETECTED — fix before running, or you are repeating a known failure."
fi
[ "$WARN_ONLY" = "1" ] && exit 0
exit "$FAILED"
