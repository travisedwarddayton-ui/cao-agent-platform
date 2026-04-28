# Winin VPN Gateway (Cloud Run egress path)

A small always-on GCE VM that runs `openfortivpn` against Winin's FortiGate so
that **Cloud Run `cao-agents` can reach Winin's `10.101.0.0/16` network** through
its Direct VPC egress. Standalone from the on-prem Contabo worker — different
purpose (probes / direct HTTP), not a replacement for the Citrix-streamed worker.

## Topology

```
Cloud Run cao-agents
  │  --vpc-egress=private-ranges-only
  ▼
VPC default (us-central1)
  │  static route 10.101.0.0/16 → instance winin-vpn-gw
  ▼
GCE winin-vpn-gw  (us-central1-a, e2-micro)
  │  IP forward + iptables MASQUERADE on ppp0
  ▼
ppp0  ←—openfortivpn—→  64.89.0.57:10443  (Winin FortiGate)
  │
  ▼  (only the /25 is pushed by FortiGate; IWCS subnet is NOT routed)
10.101.116.0/25  StoreFront 10.101.116.41
```

## GCP resources (project `spring-iris-316216`)

| Resource | Name | Notes |
|---|---|---|
| Static external IP | `winin-vpn-gw-ip` | `34.55.192.167` (us-central1) — Winin sees this as source |
| Service account | `winin-vpn-gw@spring-iris-316216.iam.gserviceaccount.com` | only role: `roles/secretmanager.secretAccessor` on the secret below |
| Secret Manager secret | `winin-vpn-password` | FortiGate SSL-VPN password for `cdevarona`. Read at boot via startup script. |
| GCE instance | `winin-vpn-gw` | us-central1-a, e2-micro, Debian 12 generic kernel (`linux-image-amd64`, NOT cloud kernel — see "kernel" below) |
| VPC route | `winin-net-via-vpn-gw` | `10.101.0.0/16` next-hop = instance `winin-vpn-gw` (priority 100) |
| Cloud Run egress | `cao-agents` | `--network=default --subnet=default --vpc-egress=private-ranges-only` |

## Where the credentials live

- **Password**: GCP Secret Manager → secret `winin-vpn-password` in project `spring-iris-316216`. Fetch with:
  ```
  gcloud secrets versions access latest --secret=winin-vpn-password --project=spring-iris-316216
  ```
  Only `winin-vpn-gw@` (the VM SA) and project owners have access.
- **Username**: `cdevarona` (hard-coded in `startup.sh`; same value the FortiClient screenshots show).
- **Trusted cert fingerprint**: `24addc8123b37668b21a367eea9538f77d4284f9f62b543a580d0a3700c3a5a3` — pinned in both `startup.sh` and `docker-compose.yml:93`. Captured 2026-04-28 from the Winin FortiGate `FGT40FTK22099JEW`. **Re-pin if Winin rotates the cert.**

## Kernel note

Debian 12 GCE images default to `linux-image-cloud-amd64`, which omits the `ppp` kernel modules required by openfortivpn. The VM was switched to `linux-image-amd64` (generic) and the cloud kernel was purged so GRUB doesn't fall back. If you re-create the VM, the startup script does NOT yet handle the kernel swap — do it manually or extend the script.

## Operating

```bash
# Verify tunnel
gcloud compute ssh winin-vpn-gw --zone us-central1-a --project spring-iris-316216 \
  --command='sudo systemctl is-active winin-vpn.service; ip -4 addr show ppp0 | grep inet'

# Probe StoreFront from the VM
gcloud compute ssh winin-vpn-gw --zone us-central1-a --project spring-iris-316216 \
  --command='curl -s -o /dev/null -w "%{http_code}\n" http://10.101.116.41/'

# Restart tunnel (after rotating password etc.)
gcloud compute ssh winin-vpn-gw --zone us-central1-a --project spring-iris-316216 \
  --command='sudo systemctl restart winin-vpn.service'
```

## Hazards (lived through during initial setup)

1. **FortiGate session-table conflict**. Killing openfortivpn without a clean SIGTERM leaves a dangling session for `cdevarona`; the next reconnect can fail for ~5 min until the gateway times it out. Mirrors the warning in `docker-compose.yml:96`. The systemd unit's `Restart=always` will then cycle through a few auth failures before the gateway clears the session.
2. **Posture-check route reduction (D1)**. FortiGate pushes only `10.101.116.0/25` to non-FortiClient connections. IWCS at `10.101.114.34` is NOT routed through this tunnel — only StoreFront is reachable.
3. **Repeated auth failures**. Burned ~6 attempts during initial bring-up before the kernel issue was diagnosed. Account-level lockout policy is unknown — keep `Restart=always` paired with a sane max-retries if you fork this.

## Cost

~$7.50/month: e2-micro VM (~$6) + static IP attached (~$1.50). Egress is sub-dollar at expected traffic.
