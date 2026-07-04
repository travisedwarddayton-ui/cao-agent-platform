#!/bin/bash
# THIN WRAPPER — the IWCS access chain is now LangGraph-driven.
#
# All the orchestration (VPN → StoreFront → wfica → EULA → OCR-located login,
# with its fail-closed gates, single-attempt discipline and teardown) lives in
# the deterministic StateGraph at winin_worker.access_subgraph, run by
# ops/run_iwcs.py. This script only sets the repo-relative env and invokes it,
# so `bash ops/reach_and_login.sh` still works as the operator entrypoint.
#
# Config via env (all optional; sensible repo-relative defaults):
#   WININ_ENV / WININ_WORK / WININ_VPN_CONF / WININ_STOREFRONT_IP / WININ_DISPLAY
# See ops/run_iwcs.py and ops/README.md.
set -u
OPS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W="$(cd "$OPS/.." && pwd)"
export WININ_ENV="${WININ_ENV:-$W/.env}"
export WININ_WORK="${WININ_WORK:-/tmp/winin-ops}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$W/.pw-browsers}"
mkdir -p "$WININ_WORK"

# ONE attempt; run_iwcs.py owns the single VPN attempt + guaranteed teardown.
exec python3 "$OPS/run_iwcs.py"
