#!/bin/sh
# Shared by CI and the runtime image. Verify the archive before extraction.
set -eu
case "$1" in
  amd64) sha=eb75a3de5cab03875cdae9f5f539e6aedadd66607003d9b1e7a9077948818ba0 ;;
  arm64) sha=9585f5a508516bd66af2b2376bab4de256a5ef8e2b73ec760559e679628f2d59 ;;
  *) echo "Unsupported Litestream architecture: $1" >&2; exit 1 ;;
esac
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-$1.tar.gz" -o "$archive"
printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
tar -xzf "$archive" -C /usr/local/bin litestream
chmod 755 /usr/local/bin/litestream
