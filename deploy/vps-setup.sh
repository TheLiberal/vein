#!/usr/bin/env sh
# Production VPS setup for Vein (Ubuntu/Debian Linux x86_64 or arm64).
# Installs a compatible local build or SHA-256 verified release, Caddy (auto-HTTPS), systemd service,
# and generates random VEIN_SIGNING_KEY, VEIN_EVENT_KEY, and VEIN_ADMIN_TOKEN.
#
# Usage:
#   sudo sh deploy/vps-setup.sh vein.yourdomain.com ./bin/vein
set -eu

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ]; then
  echo "Usage: sudo sh vps-setup.sh <domain> [trusted-engine-path]" >&2
  echo "Example: sudo sh vps-setup.sh vein.acquisity.ai" >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "error: run as root (via sudo)" >&2
  exit 1
fi

echo "==> Installing Vein native binary..."
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
if [ -n "${2:-}" ]; then
  install -m 755 "$2" "$stage/vein"
else
  repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
  VEIN_INSTALL_DIR="$stage" sh "$repo/install.sh"
fi
# Older public binaries also lack production worker authentication.
if ! "$stage/vein" --help 2>&1 | grep -q -- '--litestream'; then
  echo "error: incompatible engine. Build this checkout and pass ./bin/vein as the second argument." >&2
  exit 1
fi
install -m 755 "$stage/vein" /usr/local/bin/vein

echo "==> Creating vein system user and /var/lib/vein..."
id -u vein >/dev/null 2>&1 || useradd --system --home-dir /var/lib/vein --create-home --shell /usr/sbin/nologin vein
mkdir -p /var/lib/vein
chown -R vein:vein /var/lib/vein

if [ ! -f /etc/vein.env ]; then
  echo "==> Generating cryptographic secrets in /etc/vein.env..."
  SIGNING_KEY="signkey-prod-$(openssl rand -hex 32)"
  EVENT_KEY="evkey-prod-$(openssl rand -hex 24)"
  ADMIN_TOKEN="vein-adm-$(openssl rand -hex 24)"
  umask 077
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
  umask 022
else
  echo "==> Keeping existing /etc/vein.env"
fi
chown root:root /etc/vein.env
chmod 600 /etc/vein.env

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
ExecStartPre=/bin/sh -ec 'test -n "$$VEIN_SIGNING_KEY" && test -n "$$VEIN_EVENT_KEY" && test -n "$$VEIN_ADMIN_TOKEN"'
ExecStart=/usr/local/bin/vein --prod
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
systemctl enable vein
systemctl restart vein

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
echo "Read VEIN_SIGNING_KEY and VEIN_EVENT_KEY from /etc/vein.env as root."
echo "Set them as INNGEST_SIGNING_KEY and INNGEST_EVENT_KEY in your app's secret store."
echo "Keep VEIN_ADMIN_TOKEN in the operator secret store for administrative commands."
echo ""
echo "Health check : curl https://${DOMAIN}/healthz"
echo "Logs         : journalctl -u vein -f"
echo "================================================================"
