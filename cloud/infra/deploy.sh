#!/bin/bash
# New, isolated state only. Stop at a reviewed plan by default.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
tofu init -lockfile=readonly
plan=$(mktemp -d)
trap 'rm -rf "$plan"' EXIT
tofu plan -input=false -out="$plan/new.plan"
tofu show -json "$plan/new.plan" | jq -e 'all(.resource_changes[]; .change.actions==["create"] or .change.actions==["no-op"] or .change.actions==["read"])' >/dev/null
if [[ ${1:-} == --apply-new ]]; then
 read -r -p "Confirm fresh Vein accounts, absent subdomains, workers and apps. Type CREATE: " reply
 [[ $reply == CREATE ]]
 tofu apply "$plan/new.plan"
fi
