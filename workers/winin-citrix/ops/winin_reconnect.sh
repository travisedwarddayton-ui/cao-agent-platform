#!/bin/bash
# Host-side winin reconnect handler — the ONLY thing that runs the engineered
# connection command. Triggered by a systemd .path unit watching a go-ahead flag
# the dashboard (or app-startup) drops into the shared tokens volume.
#
# WHY a host handler (not the app container): the reconnect is `docker compose
# up` on the host, and the public dashboard container must NOT hold docker.sock.
# The app can only WRITE a request; this handler performs exactly ONE engineered
# attempt and nothing else. restart:"no" on winin-vpn is preserved — nothing here
# loops or auto-retries; one flag = one attempt (the winin single-attempt rule).
set -uo pipefail

REPO="${WININ_REPO:-/mnt/projects/dev/cao-agent-platform}"
VOL="${WININ_IPC_DIR:-/var/lib/docker/volumes/cao-agent-platform_tokens_data/_data/winin}"
LOCK="/var/lib/winin-worker/monitor/.reconnect.lock"
REQ="$VOL/reconnect.request"
RES="$VOL/reconnect.result"
mkdir -p "$VOL"

# Serialize: one reconnect at a time, ever. Non-blocking — a second trigger while
# one is in flight is dropped, never queued (no churn against the FortiGate).
exec 9>"$LOCK"
if ! flock -n 9; then
  exit 0
fi

[ -f "$REQ" ] || exit 0          # nothing to do
now() { date +%s; }
consume() { rm -f "$REQ"; }

printf '{"state":"running","at":%s}\n' "$(now)" > "$RES"
consume

cd "$REPO" || { printf '{"state":"error","at":%s,"log":"repo missing"}\n' "$(now)" > "$RES"; exit 0; }

# The one engineered command: bring the VPN tunnel up, one attempt.
# COMPOSE_BAKE=false: this host has no buildx/bake; the legacy builder is used
# for the (cached) images so a recreate never fails on a missing bake plugin.
#
# ONLY winin-vpn. The winin-worker container is a phantom — it has no Dockerfile
# (never committed; an incomplete Phase-2 stub), so including it here made `up`
# fail on the build and ABORT the whole reconnect, taking winin-vpn down with it.
# First exposed 2026-07-26 — the first flag-triggered reconnect; every prior
# bring-up was manual, so the bug (introduced 50cbde1, 2026-07-22) stayed latent.
# The host :99 reconcile drives IWCS through this tunnel and does not need the
# container. This matches the script's documented intent ("up -d winin-vpn").
OUT="$(sudo env COMPOSE_BAKE=false docker compose --profile winin up -d --force-recreate winin-vpn 2>&1)"
RC=$?

LOGJSON="$(printf '%s' "$OUT" | tail -c 500 | python3 -c 'import sys,json;print(json.dumps(sys.stdin.read()))')"
printf '{"state":"done","rc":%s,"at":%s,"log":%s}\n' "$RC" "$(now)" "$LOGJSON" > "$RES"
