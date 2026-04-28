# Tiny Alpine image with openfortivpn — runs as the network namespace
# that winin-worker's container piggybacks on (compose network_mode:
# "service:winin-vpn"). Worker traffic exits exclusively through the
# FortiGate SSL-VPN tunnel; the worker itself never sees the host's
# network or the internet.
FROM debian:stable-slim

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      openfortivpn \
      iproute2 \
      iptables \
      curl \
      ca-certificates \
      tini \
 && rm -rf /var/lib/apt/lists/*

# Config gets mounted at /etc/winin-vpn/vpn.conf at runtime; password
# comes from the file mounted at /run/secrets/winin_vpn_password (Docker
# secrets pattern, also works as a plain bind-mount in dev).
COPY entrypoint.sh /entrypoint.sh
COPY probe.sh /probe.sh
RUN chmod +x /entrypoint.sh /probe.sh

# Health: the tunnel device must exist AND we must be able to reach
# StoreFront through it. Both conditions are checked on every interval.
# StoreFront URL is HTTP (TLS terminated upstream by the Winin LB) and the
# store path is /Citrix/PR-STWeb (verified live 2026-04-28). Override via
# WININ_HEALTHCHECK_URL if the store gets renamed.
ENV WININ_HEALTHCHECK_URL="http://10.101.116.41/Citrix/PR-STWeb/"
HEALTHCHECK --interval=30s --timeout=8s --start-period=20s --retries=3 \
  CMD ip link show ppp0 >/dev/null 2>&1 \
   && curl --max-time 5 -s -o /dev/null -w '%{http_code}' \
        "$WININ_HEALTHCHECK_URL" | grep -qE '^(200|302|401)$'

ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
