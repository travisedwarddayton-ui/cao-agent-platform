#!/bin/bash
# CAO Agent Platform — Contabo VPS Bootstrap
# Run as root on a fresh Ubuntu 22.04 server:
#   curl -fsSL https://raw.githubusercontent.com/travisedwarddayton-ui/cao-agent-platform/main/deploy/bootstrap.sh | bash

set -e

DOMAIN="cao.realtimedata.ai"
REPO="https://github.com/travisedwarddayton-ui/cao-agent-platform.git"
APP_DIR="/opt/cao-platform"

echo "==> Installing dependencies..."
apt-get update -qq
apt-get install -y -qq git curl nginx certbot python3-certbot-nginx ufw

echo "==> Installing Docker..."
curl -fsSL https://get.docker.com | sh
systemctl enable docker
systemctl start docker

echo "==> Cloning repo..."
git clone "$REPO" "$APP_DIR"
cd "$APP_DIR"

echo "==> Setting up .env..."
if [ ! -f .env ]; then
    cp .env.example .env
    # Generate a random session secret
    SESSION_SECRET=$(openssl rand -hex 32)
    sed -i "s/SESSION_SECRET=cao-platform-change-me-in-prod/SESSION_SECRET=$SESSION_SECRET/" .env
    sed -i "s|GOOGLE_REDIRECT_URI=http://localhost:3100/auth/google/callback|GOOGLE_REDIRECT_URI=https://$DOMAIN/auth/google/callback|" .env
    sed -i "s|GOOGLE_LOGIN_REDIRECT_URI=http://localhost:3100/auth/login/callback|GOOGLE_LOGIN_REDIRECT_URI=https://$DOMAIN/auth/login/callback|" .env
    echo ""
    echo "⚠️  Edit /opt/cao-platform/.env and fill in:"
    echo "    ANTHROPIC_API_KEY"
    echo "    VOYAGE_API_KEY"
    echo "    GOOGLE_CLIENT_ID"
    echo "    GOOGLE_CLIENT_SECRET"
    echo ""
fi

echo "==> Configuring Nginx..."
cat > /etc/nginx/sites-available/cao-platform << 'NGINX'
server {
    listen 80;
    server_name cao.realtimedata.ai;

    client_max_body_size 50M;

    location / {
        proxy_pass http://localhost:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 300s;
        proxy_connect_timeout 300s;
    }
}
NGINX

ln -sf /etc/nginx/sites-available/cao-platform /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

echo "==> Configuring firewall..."
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable

echo "==> Starting stack..."
cd "$APP_DIR"
docker compose up -d

echo ""
echo "✅ Bootstrap complete!"
echo ""
echo "Next steps:"
echo "  1. Point cao.realtimedata.ai DNS A record → $(curl -s ifconfig.me)"
echo "  2. Fill in /opt/cao-platform/.env with your API keys"
echo "  3. Run: certbot --nginx -d cao.realtimedata.ai"
echo "  4. Add https://cao.realtimedata.ai/auth/google/callback to Google Cloud Console"
echo "  5. Run: docker compose restart"
