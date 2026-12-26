#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_REF" == refs/heads/main ]] || exit 1
case "$VEIN_NPM_TAG" in latest|next|canary) ;; *) echo "Invalid npm tag" >&2; exit 1 ;; esac

# SemVer without build metadata (+ is invalid in Docker tags).
num='(0|[1-9][0-9]*)'
id="($num|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
if [[ ! "$VEIN_VERSION" =~ ^$num\.$num\.$num(-$id(\.$id)*)?$ || ${#VEIN_VERSION} -gt 128 ]]; then
  echo "Invalid release version" >&2
  exit 1
fi
if [[ "$VEIN_NPM_TAG" == latest && "$VEIN_VERSION" == *-* ]]; then
  echo "Use next or canary for prereleases" >&2
  exit 1
fi
if [[ "$VEIN_NPM_TAG" != latest && "$VEIN_VERSION" != *-* ]]; then
  echo "Use latest for stable versions" >&2
  exit 1
fi
for manifest in sdk/package.json cli/package.json; do
  jq -e --arg version "$VEIN_VERSION" '.version == $version' "$manifest" >/dev/null || {
    echo "$manifest does not match the release version" >&2
    exit 1
  }
done

# The CLI downloads a versioned binary. Reject stale download and wire versions.
check_version() {
  grep -Fq -- "$2" "$1" || { echo "Stale version in $1 (expected $VEIN_VERSION)" >&2; exit 1; }
}
check_version sdk/src/version.ts "SDK_VERSION = \"$VEIN_VERSION\""
check_version cli/src/cli.ts "CLI_VERSION = \"$VEIN_VERSION\""
check_version cli/src/mcp.ts "version: \"$VEIN_VERSION\""
check_version engine/main.blood "\"blood-$VEIN_VERSION\""
check_version engine/main.blood "\"vein $VEIN_VERSION (blood"
check_version engine/executor.blood "\"vein:v$VEIN_VERSION\""

tag="refs/tags/v$VEIN_VERSION"
if [[ "$VEIN_DRY_RUN" != true ]] && git show-ref --verify --quiet "$tag"; then
  [[ "$(git rev-parse "$tag^{commit}")" == "$GITHUB_SHA" ]] || {
    echo "Release tag already points to another commit" >&2
    exit 1
  }
fi
