#!/bin/bash
# Startup script for the Winin VPN gateway VM.
# Brings up an openfortivpn tunnel to Winin's FortiGate (64.89.0.57:10443),
# configures NAT so traffic from the VPC out to 10.101.0.0/16 egresses
# through the tunnel, and supervises the connection (auto-reconnect on drop).
set -eux

# 1. Install dependencies
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y \
  openfortivpn iptables iptables-persistent google-cloud-sdk

# 2. Enable IP forwarding (kernel + persisted)
sysctl -w net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-forward.conf

# 3. Pull the FortiGate password from Secret Manager
PASSWORD="$(gcloud secrets versions access latest --secret=winin-vpn-password --project=spring-iris-316216)"

# 4. Write openfortivpn config (mode 0600 — never readable by other users)
mkdir -p /etc/openfortivpn
umask 077
cat > /etc/openfortivpn/winin.conf <<EOF
host = 64.89.0.57
port = 10443
username = cdevarona
password = $PASSWORD
trusted-cert = 24addc8123b37668b21a367eea9538f77d4284f9f62b543a580d0a3700c3a5a3
EOF
chmod 600 /etc/openfortivpn/winin.conf

# 5. systemd service that runs openfortivpn under supervision
cat > /etc/systemd/system/winin-vpn.service <<'EOF'
[Unit]
Description=Winin FortiGate SSL-VPN tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/openfortivpn --config=/etc/openfortivpn/winin.conf
ExecStartPost=/bin/sh -c 'for i in $(seq 1 30); do ip link show ppp0 >/dev/null 2>&1 && break; sleep 1; done; iptables -t nat -C POSTROUTING -o ppp0 -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -o ppp0 -j MASQUERADE'
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now winin-vpn.service

# 6. Marker file so we know startup completed
touch /var/log/winin-vpn-startup-done
