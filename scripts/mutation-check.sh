#!/usr/bin/env bash
# Test committed HEAD. Each mutation must fail its own assertion after a green control.
set -euo pipefail
export NO_COLOR=1
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/vein-mutations.XXXXXXXX")
tree=$tmp/tree
cleanup() {
  local status=$? failed=0
  trap - EXIT
  trap '' HUP INT TERM
  cd "$root" || failed=1
  if [[ -e "$tree/.git" ]]; then
    git -C "$root" worktree remove --force "$tree" || failed=1
  fi
  rm -rf "$tmp" || failed=1
  if (( failed )); then
    echo "Cleanup failed for $tree" >&2
    if (( status == 0 )); then status=1; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
git worktree add --detach "$tree" HEAD
cd "$tree"
mkdir -p bin
(cd sdk && bun install --frozen-lockfile)
(cd cli && bun install --frozen-lockfile)
control() {
  local name=$1 count=$2
  shift 2
  echo "Control: $name"
  "$@" >"$tmp/control" 2>&1 || { cat "$tmp/control"; exit 1; }
  grep -Eq "^ $count pass$|executed=$count passed=$count " "$tmp/control" || {
    cat "$tmp/control"; echo "Expected $count passing test(s) for $name" >&2; exit 1;
  }
}

(cd engine && blood pkg update && blood check &&
  control models 2 blood test -k "mutation witnesses" &&
  blood build vein.main -o ../bin/vein --release)

survivors=()
mutate() {
  local name=$1 file=$2 original=$3 replacement=$4 assertion=$5
  shift 5
  control "$name" 1 "$@"
  python3 - "$file" "$original" "$replacement" <<'PY'
from pathlib import Path
import sys
path, original, replacement = sys.argv[1:]
source = Path(path).read_text()
if source.count(original) != 1 or original == replacement:
    sys.exit(f"Expected one unique mutation site in {path}")
Path(path).write_text(source.replace(original, replacement))
PY
  # The native SSRF mutant runs last, so no later test uses its binary.
  if [[ $file == engine/security.blood ]]; then
    (cd engine && blood build vein.main -o ../bin/vein --release)
  fi
  local code=0
  "$@" >"$tmp/result" 2>&1 || code=$?
  git restore -- "$file"
  if [[ $code == 0 ]]; then
    echo "SURVIVED: $name" >&2
    survivors+=("$name")
  elif [[ $code == 1 ]] && grep -Fq "$assertion" "$tmp/result" &&
       grep -Eq '^ 1 fail$|executed=1 passed=0 failed=1 ' "$tmp/result"; then
    echo "Caught: $name"
  else
    cat "$tmp/result" >&2
    echo "Unexpected failure for $name (exit $code)" >&2
    exit 1
  fi
}

rollback_test() {
  (cd engine && BLOOD_NO_VERDICT_CACHE=1 blood test -k 'store batch ingestion rolls back atomically')
}
# Exercise real cell promotion and fencing alongside the bounded epoch model.
control fencing 1 bun test --timeout 25000 bench/fencing.test.ts -t 'fenced epoch 1 cell'
security=sdk/src/security-auth-ssrf.test.ts
mutate hmac sdk/src/serve.ts \
  'return constTimeEqual(expected, sig.toLowerCase());' 'return true;' \
  'expect(forged.status).toBe(401)' bun test "$security" -t 'SDK serve'
mutate duplicate-step sdk/src/step.ts \
  'const id = nextId(rawId);

      if (hasMemoized(id)) {
        return replayData(id);' \
  'const id = nextId(rawId);

      if (hasMemoized(id)) {
        if (id === "step-one") await fn(...input);
        return replayData(id);' \
  'expect(step1Executions).toEqual' bun test sdk/src/e2e.test.ts -t 'multi-step memoization'
mutate replay-confirmation cli/src/mcp.ts \
  'if ((args.dryRun === true) === (args.confirm === true))' \
  'if (name !== "vein_replay_failed" && (args.dryRun === true) === (args.confirm === true))' \
  'toBe(-32602)' bun test cli/src/cli.test.ts -t 'schema and confirmation failures'
mutate step-envelope sdk/src/step.ts \
  'return isRecord(entry) && Object.keys(entry).length === 1 &&' \
  'return typeof entry === "string" || isRecord(entry) && Object.keys(entry).length === 1 &&' \
  'expect(res.status).toBe(400)' bun test sdk/src/parity.test.ts -t 'malformed plaintext replay'
# Blood reports the failed assertion's location, not the expression.
rollback_line=$(awk '
  /test "store batch ingestion rolls back atomically/ { batch = 1 }
  batch && /assert !store.db.is_in_transaction/ { print NR; exit }
' engine/store.blood)
[[ -n $rollback_line ]] || { echo "Missing rollback assertion" >&2; exit 1; }
mutate rollback engine/store.blood \
  'let _ = try s.db.exec("ROLLBACK")' 'let _ = try s.db.exec("SELECT 1")' \
  "(store.blood:$rollback_line)" rollback_test
mutate ssrf engine/security.blood \
  'match check_outbound_url(url, prod_mode) {' \
  'if url.starts_with("http://127.0.0.1:") { return .None }
    match check_outbound_url(url, prod_mode) {' \
  'expect([res.status, canaryHits]).toEqual([403, 0])' bun test "$security" -t 'prod blocks SSRF'

if (( ${#survivors[@]} )); then
  printf 'Surviving mutant: %s\n' "${survivors[@]}" >&2
  exit 1
fi
echo 'All six mutants caught'
