#!/usr/bin/env sh
# Vein installer — downloads a prebuilt native binary from GitHub Releases and verifies SHA-256.
# Usage: curl -fsSL https://raw.githubusercontent.com/TheLiberal/vein/main/install.sh | sh
set -eu

REPO="TheLiberal/vein"
INSTALL_DIR="${VEIN_INSTALL_DIR:-$HOME/.local/bin}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$OS" in
  linux) OS="linux" ;;
  darwin) OS="darwin" ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

case "$ARCH" in
  x86_64|amd64) ARCH="x86_64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

if [ "$OS-$ARCH" = "darwin-x86_64" ]; then
  echo "No prebuilt Vein binary for Intel macOS (darwin-x64). Build from source." >&2
  exit 1
fi

if [ -n "${VEIN_VERSION:-}" ]; then
  TAG="v${VEIN_VERSION#v}"
else
  TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -z "$TAG" ]; then
    echo "error: could not determine latest Vein release tag (set VEIN_VERSION=0.4.1)" >&2
    exit 1
  fi
fi

ASSET="vein-${OS}-${ARCH}.tar.gz"
BASE_URL="https://github.com/$REPO/releases/download/$TAG"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading Vein $TAG ($OS/$ARCH)..."
curl -fsSL "$BASE_URL/$ASSET" -o "$TMP_DIR/$ASSET"
curl -fsSL "$BASE_URL/checksums.txt" -o "$TMP_DIR/checksums.txt"

EXPECTED="$(grep "  $ASSET\$" "$TMP_DIR/checksums.txt" | awk '{print $1}')"
[ -n "$EXPECTED" ] || { echo "error: checksum entry missing for $ASSET" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP_DIR/$ASSET" | awk '{print $1}')"
else
  ACTUAL="$(shasum -a 256 "$TMP_DIR/$ASSET" | awk '{print $1}')"
fi

[ "$ACTUAL" = "$EXPECTED" ] || { echo "error: SHA-256 mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)" >&2; exit 1; }

mkdir -p "$INSTALL_DIR"
tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR"
install -m 755 "$TMP_DIR/vein" "$INSTALL_DIR/vein"

echo "Installed Vein $TAG to $INSTALL_DIR/vein"
case ":${PATH}:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Add to PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
