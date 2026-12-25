#!/usr/bin/env sh
# One-line production VPS setup for Vein (Ubuntu/Debian Linux x86_64 or arm64).
# Installs prebuilt Vein binary (SHA-256 verified), Caddy (auto-HTTPS), systemd service,
# and generates random VEIN_SIGNING_KEY, VEIN_EVENT_KEY, and VEIN_ADMIN_TOKEN.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/TheLiberal/vein/main/deploy/vps-setup.sh | sudo sh -s -- vein.yourdomain.com
set -eu

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ]; then
  echo "Usage: sudo sh vps-setup.sh <domain>" >&2
  echo "Example: sudo sh vps-setup.sh vein.acquisity.ai" >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "error: run as root (via sudo)" >&2
  exit 1
fi

echo "==> Installing Vein native binary..."
VEIN_INSTALL_DIR=/usr/local/bin curl -fsSL https://raw.githubusercontent.com/TheLiberal/vein/main/install.sh | sh

echo "==> Creating vein system user and /var/lib/vein..."
id -u vein >/dev/null 2>&1 || useradd --system --home-dir /var/lib/vein --create-home --shell /usr/sbin/nologin vein
mkdir -p /var/lib/vein
chown -R vein:vein /var/lib/vein

if [ ! -f /etc/vein.env ]; then
  echo "==> Generating cryptographic secrets in /etc/vein.env..."
  SIGNING_KEY="signkey-prod-$(openssl rand -hex 32)"
  EVENT_KEY="evkey-prod-$(openssl rand -hex 24)"
  ADMIN_TOKEN="vein-adm-$(openssl rand -hex 24)"
  cat > /etc/vein.env <<EOF
VEIN_PORT=8288
VEIN_DB=/var/lib/vein/vein.db
VEIN_SYNC_MODE=full
VEIN_PROD=true
VEIN_MAX_CONCURRENCY=1024
VEIN_SIGNING_KEY=${SIGNING_KEY}
VEIN_EVENT_KEY=${EVENT_KEY}
VEIN_ADMIN_TOKEN=${ADMIN_TOKEN}
EOF
  chmod 600 /etc/vein.env
  chown vein:vein /etc/vein.env
else
  echo "==> Keeping existing /etc/vein.env"
fi

echo "==> Installing systemd unit /etc/systemd/system/vein.service..."
cat > /etc/systemd/system/vein.service <<'EOF'
[Unit]
Description=Vein Durable Execution Engine (Blood)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=vein
Group=vein
EnvironmentFile=/etc/vein.env
ExecStart=/usr/local/bin/vein
Restart=always
RestartSec=2s
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/vein

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now vein

echo "==> Installing Caddy for automatic HTTPS (${DOMAIN})..."
if ! command -v caddy >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy
fi

cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:8288
}
EOF
systemctl enable --now caddy
systemctl reload caddy

echo ""
echo "================================================================"
echo "  VEIN IS LIVE AT https://${DOMAIN}"
echo "================================================================"
echo "Paste these env vars into Vercel / your app:"
echo ""
echo "  INNGEST_BASE_URL=https://${DOMAIN}"
echo "  VEIN_SERVE_HOST=https://your-app.example.com"
grep -E '^VEIN_(SIGNING_KEY|EVENT_KEY|ADMIN_TOKEN)=' /etc/vein.env | sed 's/^VEIN_SIGNING_KEY=/  INNGEST_SIGNING_KEY=/; s/^VEIN_EVENT_KEY=/  INNGEST_EVENT_KEY=/; s/^VEIN_ADMIN_TOKEN=/  VEIN_ADMIN_TOKEN=/'
echo ""
echo "Health check : curl https://${DOMAIN}/healthz"
echo "Logs         : journalctl -u vein -f"
echo "================================================================"
