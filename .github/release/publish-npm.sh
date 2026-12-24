#!/usr/bin/env bash
# Hardened npm publish script (modeled on anomalyco/opencode's .github/release/publish-npm.sh).
# - Names, version, and allowlist come from this script, never blindly from tarballs.
# - Verifies GitHub Sigstore build provenance attestations before publishing.
# - Rejects unexpected publishConfig or preinstall/install/postinstall scripts.
# - Publishes from a clean temp dir with locked registry, --ignore-scripts, and OIDC --provenance.
set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

dry_run() {
  [ "${VEIN_DRY_RUN:-false}" = "true" ]
}

[ $# -ge 1 ] || die "Usage: publish-npm.sh <tarball-dir>"
npm_dir=$1
expected_version=${VEIN_VERSION:?VEIN_VERSION is required}
npm_tag=${VEIN_NPM_TAG:-latest}
repo=${GITHUB_REPOSITORY:-TheLiberal/vein}
allowed_packages="@vein-dev/sdk @vein-dev/cli"

shopt -s nullglob
files=("$npm_dir"/*.tgz)
[ "${#files[@]}" -gt 0 ] || die "No .tgz files found in $npm_dir"

# 1. Verify Sigstore build provenance attestations on every tarball
if ! dry_run; then
  trusted_root=$(mktemp) || die "Failed to create temp file"
  trap 'rm -f "$trusted_root"' EXIT
  for attempt in 1 2 3; do
    if gh attestation trusted-root > "$trusted_root" && [ -s "$trusted_root" ]; then
      break
    fi
    [ "$attempt" -lt 3 ] || die "Failed to fetch Sigstore trusted root"
    sleep "$attempt"
  done

  for file in "${files[@]}"; do
    for attempt in 1 2 3; do
      if gh attestation verify "$file" \
        --repo "$repo" \
        --signer-workflow "$repo/.github/workflows/release.yml" \
        --custom-trusted-root "$trusted_root" > /dev/null; then
        break
      fi
      [ "$attempt" -lt 3 ] || die "Attestation verification failed for $file"
      sleep "$attempt"
    done
  done
fi

# 2. Inspect each tarball's package.json strictly as inert data
validated=$(mktemp) || die "Failed to create temp file"
for file in "${files[@]}"; do
  IFS=$'\t' read -r name version bad_config has_install < <(
    tar -xzOf "$file" package/package.json | jq -r '[
      .name,
      .version,
      ((.publishConfig // {}) | keys - ["access"] | length > 0),
      ((.scripts // {}) | (has("preinstall") or has("install") or has("postinstall")))
    ] | @tsv'
  )

  # shellcheck disable=SC2086
  printf '%s\n' $allowed_packages | grep -qxF -- "$name" || die "Unexpected package '$name' in $file"
  [ "$version" = "$expected_version" ] || die "$name has version '$version', expected '$expected_version'"
  [ "$bad_config" = "false" ] || die "$name sets publishConfig keys beyond 'access'"
  [ "$has_install" = "false" ] || die "$name defines an install lifecycle script"
  printf '%s\t%s\n' "$name" "$file" >> "$validated"
done

for pkg in $allowed_packages; do
  cut -f1 "$validated" | grep -qxF -- "$pkg" || die "Missing expected package '$pkg'"
done

# 3. Publish from an empty temp directory with locked-down npmrc (no NPM_TOKEN; uses OIDC)
npmrc=$(mktemp) || die "Failed to create npmrc"
printf 'registry=https://registry.npmjs.org/\n' > "$npmrc"
export NPM_CONFIG_USERCONFIG="$npmrc"
unset NODE_AUTH_TOKEN NPM_TOKEN || true

flags=(--tag "$npm_tag" --access public --ignore-scripts)
if dry_run; then
  flags+=(--dry-run)
else
  flags+=(--provenance)
fi

while IFS=$'\t' read -r name file; do
  work=$(mktemp -d)
  local_integrity="sha512-$(openssl dgst -sha512 -binary "$file" | base64 | tr -d '\r\n')"
  (
    trap 'rm -rf "$work"' EXIT
    cd "$work"
    for attempt in 1 2 3; do
      if ! dry_run && npm view --prefer-online "$name@$expected_version" version > /dev/null 2>&1; then
        remote_integrity=$(npm view --prefer-online "$name@$expected_version" dist.integrity 2>/dev/null | tr -d ' \t\r\n')
        [ "$remote_integrity" = "$local_integrity" ] || \
          die "$name@$expected_version already exists with mismatched integrity (remote=${remote_integrity:-missing}, local=$local_integrity)"
        echo "already published $name@$expected_version (sha512 verified)"
        exit 0
      fi
      if npm publish "$file" --cache "$work/cache" "${flags[@]}"; then
        echo "published $name@$expected_version"
        exit 0
      fi
      [ "$attempt" -lt 3 ] || exit 1
      echo "::warning::npm publish attempt $attempt failed for $name@$expected_version; retrying" >&2
      sleep $((attempt * 5))
    done
  ) || die "Failed to publish $name@$expected_version"
done < "$validated"

rm -f "$validated" "$npmrc"
