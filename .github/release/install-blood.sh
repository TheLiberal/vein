#!/usr/bin/env bash
set -euo pipefail

# v0.0.21 installer verifies the compiler archive against its release checksums.
commit=37743b769c9addf5c6ed0357caede6d6e8979992
digest=56f2d69efbca86a911f67daf073b426152a68a7cae29757f5aa83f20b8008a10
installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
curl --retry 5 --retry-delay 2 --retry-all-errors -fsSL "https://raw.githubusercontent.com/anomalyco/blood/$commit/tools/install/install.sh" -o "$installer"
printf '%s  %s\n' "$digest" "$installer" | shasum -a 256 -c -
sh "$installer" --version 0.0.21
echo "$HOME/.blood/bin" >> "$GITHUB_PATH"
