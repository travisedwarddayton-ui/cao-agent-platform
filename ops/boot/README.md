# Boot / reboot resilience (deathstar host)

Config that makes CAO come up cleanly and stay reachable on `cao.realtimedata.ai`
after every host reboot. Two independent things must survive a reboot:

## 1. The app + its datastores

`cao-agent-platform-{agents,mongodb,neo4j}` all carry `restart: unless-stopped`
(see `../../docker-compose.yml`). Docker honors restart policies on boot
**independently of compose `depends_on`**, so the three containers start
concurrently. `agents` tolerates the DB-startup race: `getDb()` (src/db/mongo.ts)
only caches the connection after a *successful* connect and re-attempts on every
call, so once Mongo/Neo4j are up the app reconnects with no manual restart. The
old 25h outage was the DBs being `restart: "no"` and never coming back — fixed by
the restart policies above.

> If a container's restart policy ever drifts, restore it:
> `docker update --restart=unless-stopped cao-agent-platform-{agents,mongodb,neo4j}-1`

## 2. The Cloudflare tunnel (public reachability)

`cao.realtimedata.ai` is served by the shared `cloudflared-apostles` named tunnel
(also serves apostles/nyu/invivo). After a reboot — especially with Proton VPN in
the egress path — cloudflared can register "zombie" edge connections that the CF
control plane never marks healthy, so the edge returns **error 1033 / HTTP 530**
while the local daemon believes it is connected. cloudflared does not self-heal
this. Two pieces fix it:

- **`cf-tunnel-watchdog.{service,timer}` + `cf-tunnel-watchdog.sh`** — every 2 min
  (first at boot+90s) the script asks the Cloudflare API whether each managed
  tunnel is healthy and restarts the matching `cloudflared-*` service if not. It
  keys off CF tunnel status (not the origin app), so a crashed app never triggers
  a needless tunnel restart, and it ignores API hiccups.
- **`cloudflared-boot-delay.conf`** — a drop-in (installed for both
  `cloudflared-apostles.service.d/` and `cloudflared-nyu.service.d/`) that orders
  cloudflared after the Proton VPN service and adds a 20s `ExecStartPre` sleep so
  the first dial lands on a settled network path.

The watchdog reads the CF API token from `~/.config/cloudflare/apostles.env`
(chmod 600, NOT in git). No secrets are stored in these files.

## Install (idempotent)

```sh
sudo install -m 0755 cf-tunnel-watchdog.sh       /usr/local/bin/cf-tunnel-watchdog.sh
sudo install -m 0644 cf-tunnel-watchdog.service  /etc/systemd/system/cf-tunnel-watchdog.service
sudo install -m 0644 cf-tunnel-watchdog.timer    /etc/systemd/system/cf-tunnel-watchdog.timer
sudo mkdir -p /etc/systemd/system/cloudflared-apostles.service.d \
              /etc/systemd/system/cloudflared-nyu.service.d
sudo install -m 0644 cloudflared-boot-delay.conf /etc/systemd/system/cloudflared-apostles.service.d/boot-delay.conf
sudo install -m 0644 cloudflared-boot-delay.conf /etc/systemd/system/cloudflared-nyu.service.d/boot-delay.conf
sudo systemctl daemon-reload
sudo systemctl enable --now cf-tunnel-watchdog.timer
# NOTE: daemon-reload revokes --gpus from running containers on this box;
# `docker restart hhem-gate` afterward to restore its CUDA.
```

> The `cloudflared-apostles.service` / `cloudflared-nyu.service` units themselves
> are NOT vendored here — they embed tunnel run tokens (secrets).
