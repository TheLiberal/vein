#!/bin/bash
# New, isolated state only. Stop at a reviewed plan by default.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
[[ ${VEIN_STATE_BUCKET:?} =~ ^vein-cloud-state-[0-9]{12}$ ]]
account=${VEIN_STATE_BUCKET##*-}
[[ $account != 553906650682 ]]
tofu init -lockfile=readonly -backend-config="bucket=$VEIN_STATE_BUCKET" -backend-config="allowed_account_ids=[\"$account\"]"
plan=$(mktemp -d)
trap 'rm -rf "$plan"' EXIT
tofu plan -input=false -out="$plan/new.plan"
tofu show -json "$plan/new.plan" | jq -e 'all(.resource_changes[]; .change.actions==["create"] or .change.actions==["no-op"] or .change.actions==["read"])' >/dev/null
if [[ ${1:-} == --apply-new ]]; then
 read -r -p "Confirm fresh Vein accounts, absent subdomains, workers and apps. Type CREATE: " reply
 [[ $reply == CREATE ]]
 tofu apply "$plan/new.plan"
fi
