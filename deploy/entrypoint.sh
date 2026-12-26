#!/usr/bin/env sh
# Vein container entrypoint:
# - If VEIN_BACKUP_S3_URL is set (e.g. s3://my-bucket/vein.db), automatically restores
#   from the newest valid replica on cold boot and continuously replicates SQLite WAL via
#   Litestream (v0.3.13 pinned in deploy/Dockerfile; note Litestream v0.5+ dropped multi-replica).
# - If VEIN_BACKUP_S3_URL_2 is also set, replicates simultaneously to a second independent
#   cloud (e.g. Cloudflare R2 + AWS S3) and deterministically picks the newest valid replica
#   (comparing WAL coordinates + SQLite file change counter on ambiguity), aborting on corrupt
#   newest replicas instead of silently rolling back to stale data.
# - If VEIN_CELL_EPOCH (> 0) or --cell-epoch <N> is set, scopes replication prefixes by
#   /epoch-<N> so a stale zombie primary can never overwrite the new primary's backup prefix.
# - If VEIN_EXPECT_EXISTING_DB=1, fails closed (exits non-zero) if restore yields no
#   non-empty database (or if no backup URL is set and DB_PATH is missing/empty).
# - If VEIN_START_FENCED=1 with VEIN_LEASE_URL, runs `vein --wait-lease` (keeping /healthz
#   200 for k8s/Docker liveness with zero DB/worker activity) until the lease is granted, then
#   restores the latest backup and re-verifies the lease before starting Litestream replication.
# - Note on S3 Object Lock (WORM): Litestream retention issues DeleteObject calls which fail on
#   WORM-locked buckets; set VEIN_BACKUP_RETENTION=0s (or none/off, which emits `retention: 0s`)
#   and use bucket lifecycle rules instead.
# - Otherwise runs /usr/local/bin/vein directly with zero sidecar overhead.
set -eu

DB_PATH="${VEIN_DB:-/data/vein.db}"
VEIN_BIN="${VEIN_BIN:-/usr/local/bin/vein}"
LITESTREAM_BIN="${LITESTREAM_BIN:-litestream}"
SYNC_INTERVAL="${VEIN_BACKUP_SYNC_INTERVAL:-10s}"
RETENTION="${VEIN_BACKUP_RETENTION:-720h}"
RETENTION_CHECK_INTERVAL="${VEIN_BACKUP_RETENTION_CHECK_INTERVAL:-}"
SNAPSHOT_INTERVAL="${VEIN_BACKUP_SNAPSHOT_INTERVAL:-6h}"
EPOCH_LOOKBACK="${VEIN_BACKUP_EPOCH_LOOKBACK:-16}"
MAX_EPOCH="9223372036854775807"

# Strict boolean parser: returns 0 for true, 1 for false, exits 2 on invalid values.
parse_bool_strict() {
  _name="$1"
  _is_set="$2"
  _val="$3"
  if [ "$_is_set" != "1" ]; then
    return 1
  fi
  case "$_val" in
    1|true|TRUE|True|yes|YES|Yes) return 0 ;;
    0|false|FALSE|False|no|NO|No) return 1 ;;
    *)
      echo "vein: invalid ${_name}='${_val}' (expected 1/true/yes or 0/false/no)" >&2
      exit 2
      ;;
  esac
}

EXPECT_EXISTING_DB=0
if parse_bool_strict "VEIN_EXPECT_EXISTING_DB" "${VEIN_EXPECT_EXISTING_DB+1}" "${VEIN_EXPECT_EXISTING_DB:-}"; then
  EXPECT_EXISTING_DB=1
fi

START_FENCED=0
if parse_bool_strict "VEIN_START_FENCED" "${VEIN_START_FENCED+1}" "${VEIN_START_FENCED:-}"; then
  START_FENCED=1
fi

# Strictly validate a canonical non-negative base-10 integer <= MAX_EPOCH (signed 64-bit max).
validate_epoch() {
  _src="$1"
  _raw="$2"
  if [ -z "$_raw" ]; then
    echo "vein: invalid ${_src}='' (expected canonical non-negative integer)" >&2
    exit 2
  fi
  case "$_raw" in
    *[!0-9]*)
      echo "vein: invalid ${_src}='${_raw}' (expected canonical non-negative integer)" >&2
      exit 2
      ;;
    0[0-9]*)
      echo "vein: invalid ${_src}='${_raw}' (leading zeros not allowed)" >&2
      exit 2
      ;;
  esac
  _len=${#_raw}
  if [ "$_len" -gt 19 ]; then
    echo "vein: invalid ${_src}='${_raw}' (exceeds max epoch ${MAX_EPOCH})" >&2
    exit 2
  fi
  if [ "$_len" -eq 19 ] && [ "$(printf '%s\n%s\n' "$_raw" "$MAX_EPOCH" | LC_ALL=C sort | tail -n 1)" != "$MAX_EPOCH" ]; then
    echo "vein: invalid ${_src}='${_raw}' (exceeds max epoch ${MAX_EPOCH})" >&2
    exit 2
  fi
}

ENV_EPOCH="0"
if [ "${VEIN_CELL_EPOCH+set}" = "set" ]; then
  validate_epoch "VEIN_CELL_EPOCH" "$VEIN_CELL_EPOCH"
  ENV_EPOCH="$VEIN_CELL_EPOCH"
fi

CLI_EPOCH="0"
CLI_START_FENCED=0
CLI_LEASE_URL=""
CLI_PORT=""
_prev_flag=""
for _arg in "$@"; do
  if [ "$_prev_flag" = "epoch" ]; then
    validate_epoch "--cell-epoch" "$_arg"
    CLI_EPOCH="$_arg"
    _prev_flag=""
    continue
  elif [ "$_prev_flag" = "lease" ]; then
    CLI_LEASE_URL="$_arg"
    _prev_flag=""
    continue
  elif [ "$_prev_flag" = "db" ]; then
    DB_PATH="$_arg"
    _prev_flag=""
    continue
  elif [ "$_prev_flag" = "port" ]; then
    CLI_PORT="$_arg"
    _prev_flag=""
    continue
  fi
  case "$_arg" in
    --cell-epoch) _prev_flag="epoch" ;;
    --cell-epoch=*)
      _v="${_arg#--cell-epoch=}"
      validate_epoch "--cell-epoch" "$_v"
      CLI_EPOCH="$_v"
      ;;
    --start-fenced) CLI_START_FENCED=1 ;;
    --lease-url) _prev_flag="lease" ;;
    --lease-url=*) CLI_LEASE_URL="${_arg#--lease-url=}" ;;
    --db) _prev_flag="db" ;;
    --db=*) DB_PATH="${_arg#--db=}" ;;
    --port) _prev_flag="port" ;;
    --port=*) CLI_PORT="${_arg#--port=}" ;;
  esac
done

if [ "$CLI_START_FENCED" = "1" ]; then
  START_FENCED=1
fi
LEASE_URL="${CLI_LEASE_URL:-${VEIN_LEASE_URL:-}}"
LISTEN_PORT="${CLI_PORT:-${VEIN_PORT:-8288}}"

EPOCH_VAL=""
if [ "$CLI_EPOCH" != "0" ]; then
  EPOCH_VAL="$CLI_EPOCH"
elif [ "$ENV_EPOCH" != "0" ]; then
  EPOCH_VAL="$ENV_EPOCH"
fi

# Append /<suffix> to a URL path while preserving any ?query string
scope_url() {
  _base="$1"
  _suffix="$2"
  case "$_base" in
    *\?*)
      _path="${_base%%\?*}"
      _query="${_base#*\?}"
      printf '%s/%s?%s' "${_path%/}" "$_suffix" "$_query"
      ;;
    *)
      printf '%s/%s' "${_base%/}" "$_suffix"
      ;;
  esac
}

# Shell-quote a single argument using POSIX single-quote escaping
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Build a shell-safe command string for `litestream replicate -exec`
# If $1 == "strip-start-fenced", omit --start-fenced from the forwarded args.
build_exec_cmd() {
  _strip="$1"
  shift
  _cmd="$(shell_quote "$VEIN_BIN")"
  for _a in "$@"; do
    if [ "$_strip" = "1" ] && [ "$_a" = "--start-fenced" ]; then
      continue
    fi
    _cmd="${_cmd} $(shell_quote "$_a")"
  done
  printf '%s' "$_cmd"
}

# Litestream uses path-style requests when an endpoint is explicit.
write_s3_opts() {
  case "$2" in s3://*) ;; *) return 0 ;; esac
  _endpoint="$3"
  _region="$4"
  if [ -n "$_endpoint" ]; then
    case "$_endpoint" in
      http://?*|https://?*) ;;
      *) echo "vein: expected an HTTP(S) backup endpoint" >&2; exit 2 ;;
    esac
    case "$_endpoint" in
      *[!a-zA-Z0-9.:/_-]*) echo "vein: invalid backup endpoint" >&2; exit 2 ;;
      https://*.r2.cloudflarestorage.com|https://*.r2.cloudflarestorage.com/) _region="${_region:-auto}" ;;
    esac
    printf '        endpoint: "%s"\n' "$_endpoint" >> "$1"
  fi
  case "$_region" in
    "") ;;
    *[!a-zA-Z0-9_-]*) echo "vein: invalid backup region" >&2; exit 2 ;;
    *) printf '        region: "%s"\n' "$_region" >> "$1" ;;
  esac
}

write_replica_opts() {
  _cfg="$1"
  printf '        sync-interval: %s\n' "$SYNC_INTERVAL" >> "$_cfg"
  case "$RETENTION" in
    ""|none|NONE|off|OFF|0|0s)
      # Litestream v0.3.13 defaults to 24h when `retention` is omitted; `0s` disables retention/DeleteObject.
      printf '        retention: 0s\n' >> "$_cfg"
      ;;
    *)
      printf '        retention: %s\n' "$RETENTION" >> "$_cfg"
      ;;
  esac
  if [ -n "$RETENTION_CHECK_INTERVAL" ]; then
    printf '        retention-check-interval: %s\n' "$RETENTION_CHECK_INTERVAL" >> "$_cfg"
  fi
  if [ -n "$SNAPSHOT_INTERVAL" ]; then
    printf '        snapshot-interval: %s\n' "$SNAPSHOT_INTERVAL" >> "$_cfg"
  fi
}

write_litestream_cfg() {
  _cfg="$1"
  _primary_url="$2"
  _secondary_url="${3:-}"
  cat > "$_cfg" <<EOF
dbs:
  - path: ${DB_PATH}
    max-checkpoint-page-count: 0
    replicas:
      - name: primary
        url: ${_primary_url}
EOF
  write_replica_opts "$_cfg"
  write_s3_opts "$_cfg" "$_primary_url" "${VEIN_BACKUP_S3_ENDPOINT:-}" "${VEIN_BACKUP_S3_REGION:-}"

  if [ -n "$_secondary_url" ]; then
    cat >> "$_cfg" <<EOF
      - name: secondary
        url: ${_secondary_url}
EOF
    write_replica_opts "$_cfg"
    if [ -n "${VEIN_BACKUP_S3_2_ACCESS_KEY_ID:-}" ]; then
      printf '        access-key-id: "%s"\n' "$VEIN_BACKUP_S3_2_ACCESS_KEY_ID" >> "$_cfg"
    fi
    if [ -n "${VEIN_BACKUP_S3_2_SECRET_ACCESS_KEY:-}" ]; then
      printf '        secret-access-key: "%s"\n' "$VEIN_BACKUP_S3_2_SECRET_ACCESS_KEY" >> "$_cfg"
    fi
    write_s3_opts "$_cfg" "$_secondary_url" "${VEIN_BACKUP_S3_SECONDARY_ENDPOINT:-}" "${VEIN_BACKUP_S3_2_REGION:-}"
  fi
}

# Inspect a replica's latest WAL / snapshot position using `litestream wal` and `litestream snapshots`.
# Outputs: "<status> <generation> <max_index> <max_offset> <latest_created>"
# Also writes the latest generation's "(index:offset:size)" segment set to <_seg_file> if provided.
inspect_replica() {
  _cfg="$1"
  _name="$2"
  _seg_file="${3:-}"
  [ -n "$_seg_file" ] && rm -f "$_seg_file"

  if ! _wal_out="$("$LITESTREAM_BIN" wal -config "$_cfg" -replica "$_name" "$DB_PATH" 2>&1)"; then
    printf 'ERROR - 0 0 -\n'
    return 0
  fi
  case "$_wal_out" in
    *level=ERROR*)
      printf 'ERROR - 0 0 -\n'
      return 0
      ;;
  esac

  if ! _snap_out="$("$LITESTREAM_BIN" snapshots -config "$_cfg" -replica "$_name" "$DB_PATH" 2>&1)"; then
    printf 'ERROR - 0 0 -\n'
    return 0
  fi
  case "$_snap_out" in
    *level=ERROR*)
      printf 'ERROR - 0 0 -\n'
      return 0
      ;;
  esac

  if ! printf '%s\n' "$_wal_out" | grep -q '^replica[[:space:]]'; then
    printf 'UNSUPPORTED - 0 0 -\n'
    return 0
  fi

  _best="$(printf '%s\n' "$_wal_out" | awk '
    /^replica[[:space:]]/ || /^time=/ { next }
    NF >= 6 {
      gen = $2; idx = $3 + 0; off = $4 + 0; created = $6;
      if (!(gen in g_seen) || idx > g_idx[gen] || (idx == g_idx[gen] && off > g_off[gen])) {
        g_seen[gen] = 1; g_idx[gen] = idx; g_off[gen] = off;
      }
      if (!(gen in g_ts) || created > g_ts[gen]) {
        g_ts[gen] = created;
      }
      seen = 1;
    }
    END {
      if (!seen) exit 1;
      for (g in g_seen) {
        if (!best || g_ts[g] > best_ts || (g_ts[g] == best_ts && (g_idx[g] > best_i || (g_idx[g] == best_i && g_off[g] > best_o)))) {
          best = g; best_ts = g_ts[g]; best_i = g_idx[g]; best_o = g_off[g];
        }
      }
      printf "DATA %s %d %d %s\n", best, best_i, best_o, best_ts;
    }
  ' || true)"

  if [ -n "$_best" ]; then
    if [ -n "$_seg_file" ]; then
      _best_gen="$(printf '%s\n' "$_best" | awk '{print $2}')"
      printf '%s\n' "$_wal_out" | awk -v g="$_best_gen" '
        /^replica[[:space:]]/ || /^time=/ { next }
        NF >= 6 && $2 == g { printf "%d:%d:%d\n", $3 + 0, $4 + 0, $5 + 0 }
      ' | LC_ALL=C sort -u > "$_seg_file"
    fi
    printf '%s\n' "$_best"
    return 0
  fi

  _snap_best="$(printf '%s\n' "$_snap_out" | awk '
    /^replica[[:space:]]/ || /^time=/ { next }
    NF >= 5 {
      gen = $2; idx = $3 + 0; created = $5;
      if (!seen || created > best_ts || (created == best_ts && idx > best_i)) {
        seen = 1; best = gen; best_ts = created; best_i = idx;
      }
    }
    END {
      if (!seen) exit 1;
      printf "DATA %s %d 0 %s\n", best, best_i, best_ts;
    }
  ' || true)"

  if [ -n "$_snap_best" ]; then
    printf '%s\n' "$_snap_best"
  else
    printf 'EMPTY - 0 0 -\n'
  fi
}

# Returns 0 iff every line in file $1 is present in file $2 and $2 has strictly more lines.
is_strict_subset() {
  _a="$1"
  _b="$2"
  [ -s "$_a" ] && [ -s "$_b" ] || return 1
  awk '
    NR == FNR { in_b[$0] = 1; nb++; next }
    { na++; if (!($0 in in_b)) { bad = 1; exit 1 } }
    END { if (bad) exit 1; if (nb > na) exit 0; else exit 1 }
  ' "$_b" "$_a"
}

# Pick winning replica ("primary" or "secondary") when both have DATA.
# 1. On the same generation:
#    a. Higher WAL `index` monotonically wins (index increments on every WAL checkpoint).
#    b. If one replica's (index, offset, size) segment set is a strict subset of the other's,
#       the superset is guaranteed to have strictly more WAL frames (defeating touched mtimes).
#    c. Otherwise (divergent segment batching boundaries in the same index), newer upload timestamp
#       wins, tie-breaking by max_offset, then primary.
# 2. Across different generations: newer upload timestamp wins (never compare index/offset across generations).
pick_winning_replica() {
  _p_gen="$1"; _p_idx="$2"; _p_off="$3"; _p_ts="$4"; _p_seg="$5"
  _s_gen="$6"; _s_idx="$7"; _s_off="$8"; _s_ts="$9"; _s_seg="${10}"

  if [ "$_p_gen" = "$_s_gen" ]; then
    if [ "$_s_idx" -gt "$_p_idx" ]; then
      printf 'secondary'
      return 0
    elif [ "$_s_idx" -lt "$_p_idx" ]; then
      printf 'primary'
      return 0
    fi
    if is_strict_subset "$_p_seg" "$_s_seg"; then
      printf 'secondary'
      return 0
    fi
    if is_strict_subset "$_s_seg" "$_p_seg"; then
      printf 'primary'
      return 0
    fi
    if [ "$_s_ts" != "$_p_ts" ]; then
      if [ "$(printf '%s\n%s\n' "$_p_ts" "$_s_ts" | LC_ALL=C sort | tail -n 1)" = "$_s_ts" ]; then
        printf 'secondary'
      else
        printf 'primary'
      fi
      return 0
    fi
    if [ "$_s_off" -gt "$_p_off" ]; then
      printf 'secondary'
    else
      printf 'primary'
    fi
    return 0
  fi

  if [ "$_s_ts" != "$_p_ts" ]; then
    if [ "$(printf '%s\n%s\n' "$_p_ts" "$_s_ts" | LC_ALL=C sort | tail -n 1)" = "$_s_ts" ]; then
      printf 'secondary'
    else
      printf 'primary'
    fi
  else
    printf 'primary'
  fi
}

# Restore from <_cfg> into <_target_path>.
# Return codes:
#   0  -> restored a non-empty database to <_target_path>
#   10 -> all configured replicas were reachable and genuinely EMPTY (no backup exists)
#   1  -> restore ERROR (e.g. replica unreachable or corrupt newest replica); caller MUST abort!
restore_from_cfg() {
  _cfg="$1"
  _has_secondary="${2:-0}"
  _target="${3:-$DB_PATH}"

  rm -f "$_target" "${_target}.pseg" "${_target}.sseg"

  if [ "$_has_secondary" = "1" ]; then
    set -- $(inspect_replica "$_cfg" primary "${_target}.pseg")
    _p_st="$1"; _p_gen="$2"; _p_idx="$3"; _p_off="$4"; _p_ts="$5"
    set -- $(inspect_replica "$_cfg" secondary "${_target}.sseg")
    _s_st="$1"; _s_gen="$2"; _s_idx="$3"; _s_off="$4"; _s_ts="$5"

    if [ "$_p_st" = "UNSUPPORTED" ] || [ "$_s_st" = "UNSUPPORTED" ]; then
      rm -f "${_target}.pseg" "${_target}.sseg"
      if ! "$LITESTREAM_BIN" restore -if-replica-exists -config "$_cfg" -o "$_target" "$DB_PATH"; then
        return 1
      fi
      [ -s "$_target" ] && return 0 || return 10
    fi

    if [ "$_p_st" = "DATA" ] && [ "$_s_st" = "DATA" ]; then
      _choice="$(pick_winning_replica "$_p_gen" "$_p_idx" "$_p_off" "$_p_ts" "${_target}.pseg" "$_s_gen" "$_s_idx" "$_s_off" "$_s_ts" "${_target}.sseg")"
      rm -f "${_target}.pseg" "${_target}.sseg"
      echo "vein: restoring from newest replica=${_choice} (primary=${_p_gen}:${_p_idx}:${_p_off}, secondary=${_s_gen}:${_s_idx}:${_s_off})" >&2
      if "$LITESTREAM_BIN" restore -replica "$_choice" -config "$_cfg" -o "$_target" "$DB_PATH" && [ -s "$_target" ]; then
        return 0
      fi
      # Do NOT silently roll back to a known-stale replica if the newest replica is corrupt!
      rm -f "$_target"
      echo "vein: ERROR: newest replica=${_choice} failed to restore (corrupt or unavailable); refusing to silently roll back to stale replica." >&2
      return 1
    elif [ "$_p_st" = "DATA" ]; then
      rm -f "${_target}.pseg" "${_target}.sseg"
      "$LITESTREAM_BIN" restore -replica primary -config "$_cfg" -o "$_target" "$DB_PATH" && [ -s "$_target" ] && return 0
      rm -f "$_target"
      return 1
    elif [ "$_s_st" = "DATA" ]; then
      rm -f "${_target}.pseg" "${_target}.sseg"
      "$LITESTREAM_BIN" restore -replica secondary -config "$_cfg" -o "$_target" "$DB_PATH" && [ -s "$_target" ] && return 0
      rm -f "$_target"
      return 1
    elif [ "$_p_st" = "ERROR" ] || [ "$_s_st" = "ERROR" ]; then
      rm -f "${_target}.pseg" "${_target}.sseg"
      echo "vein: ERROR: replica unreachable during restore check (primary=${_p_st}, secondary=${_s_st}); refusing to fall back or boot blank." >&2
      return 1
    else
      rm -f "${_target}.pseg" "${_target}.sseg"
      return 10
    fi
  else
    set -- $(inspect_replica "$_cfg" primary)
    _p_st="$1"
    if [ "$_p_st" = "UNSUPPORTED" ]; then
      if ! "$LITESTREAM_BIN" restore -if-replica-exists -config "$_cfg" -o "$_target" "$DB_PATH"; then
        return 1
      fi
      [ -s "$_target" ] && return 0 || return 10
    elif [ "$_p_st" = "DATA" ]; then
      "$LITESTREAM_BIN" restore -replica primary -config "$_cfg" -o "$_target" "$DB_PATH" && [ -s "$_target" ] && return 0
      rm -f "$_target"
      return 1
    elif [ "$_p_st" = "ERROR" ]; then
      echo "vein: ERROR: primary replica unreachable during restore check; refusing to fall back or boot blank." >&2
      return 1
    else
      return 10
    fi
  fi
}

# For file:// URLs, list all existing epoch-* directory numbers in [_min_ep, _max_ep) sorted descending.
list_file_epochs_desc() {
  _base_url="$1"
  _max_ep="$2"
  _min_ep="$3"
  case "$_base_url" in
    file://*)
      _dir="${_base_url#file://}"
      _dir="${_dir%%\?*}"
      if [ -d "$_dir" ]; then
        for _entry in "$_dir"/epoch-*; do
          [ -d "$_entry" ] || continue
          _num="${_entry##*/epoch-}"
          case "$_num" in
            ""|*[!0-9]*|0[0-9]*) continue ;;
          esac
          if [ "$_num" -lt "$_max_ep" ] && [ "$_num" -ge "$_min_ep" ]; then
            printf '%s\n' "$_num"
          fi
        done
      fi
      ;;
  esac
}

is_file_url() {
  case "${1:-}" in
    file://*) return 0 ;;
    *) return 1 ;;
  esac
}

# Perform epoch-aware restore into <_target_path>, checking epochs strictly > <_floor_epoch>.
# <_has_local_db> = 1 when a non-empty local DB already exists (prevents VEIN_BACKUP_RESTORE_URL
# and unscoped pre-epoch fallbacks from overwriting an existing local DB).
# Return codes: 0 (restored), 10 (genuinely empty), 1 (error -> caller must abort).
restore_for_epoch() {
  _target="$1"
  _floor_epoch="${2:-0}"
  _has_local_db="${3:-0}"

  if [ -z "$EPOCH_VAL" ]; then
    _rc=0
    restore_from_cfg "$CFG" "$HAS_SECONDARY" "$_target" || _rc=$?
    if [ "$_rc" -eq 10 ] && [ "$_has_local_db" -eq 0 ] && [ -n "${VEIN_BACKUP_RESTORE_URL:-}" ]; then
      _rcfg="${CFG}.restore"
      write_litestream_cfg "$_rcfg" "$VEIN_BACKUP_RESTORE_URL" ""
      _rc=0
      restore_from_cfg "$_rcfg" 0 "$_target" || _rc=$?
      rm -f "$_rcfg"
      if [ "$_rc" -eq 10 ]; then
        echo "vein: ERROR: explicit VEIN_BACKUP_RESTORE_URL='${VEIN_BACKUP_RESTORE_URL}' yielded no backup; refusing to boot blank." >&2
        return 1
      fi
    fi
    return "$_rc"
  fi

  # 1. Try current epoch's own prefix first. Abort on any error (never roll back on outage!).
  _rc=0
  restore_from_cfg "$CFG" "$HAS_SECONDARY" "$_target" || _rc=$?
  if [ "$_rc" -ne 10 ]; then
    return "$_rc"
  fi

  # 2. If current epoch is empty and VEIN_BACKUP_RESTORE_URL is set (ONLY when no local DB exists), use it.
  #    If an explicit VEIN_BACKUP_RESTORE_URL yields empty, fail closed instead of silently booting blank!
  if [ "$_has_local_db" -eq 0 ] && [ -n "${VEIN_BACKUP_RESTORE_URL:-}" ]; then
    _rcfg="${CFG}.restore"
    write_litestream_cfg "$_rcfg" "$VEIN_BACKUP_RESTORE_URL" ""
    _rc=0
    restore_from_cfg "$_rcfg" 0 "$_target" || _rc=$?
    rm -f "$_rcfg"
    if [ "$_rc" -eq 10 ]; then
      echo "vein: ERROR: explicit VEIN_BACKUP_RESTORE_URL='${VEIN_BACKUP_RESTORE_URL}' yielded no backup; refusing to boot blank." >&2
      return 1
    fi
    return "$_rc"
  fi

  # 3. Scan backwards through prior epochs strictly above _floor_epoch (handles skipped epochs!).
  _min_allowed=$((_floor_epoch + 1))
  if [ "$EPOCH_VAL" -gt "$_min_allowed" ]; then
    _scan_min=$((EPOCH_VAL - EPOCH_LOOKBACK))
    [ "$_scan_min" -lt "$_min_allowed" ] && _scan_min="$_min_allowed"
    _cand=$((EPOCH_VAL - 1))
    while [ "$_cand" -ge "$_scan_min" ]; do
      _rcfg="${CFG}.epoch-${_cand}"
      _cp="$(scope_url "$PRIMARY_BASE" "epoch-${_cand}")"
      _cs=""
      [ "$HAS_SECONDARY" = "1" ] && _cs="$(scope_url "$SECONDARY_BASE" "epoch-${_cand}")"
      write_litestream_cfg "$_rcfg" "$_cp" "$_cs"
      _rc=0
      restore_from_cfg "$_rcfg" "$HAS_SECONDARY" "$_target" || _rc=$?
      rm -f "$_rcfg"
      if [ "$_rc" -eq 0 ]; then
        echo "vein: restored from prior epoch-${_cand} into epoch-${EPOCH_VAL}" >&2
        return 0
      elif [ "$_rc" -ne 10 ]; then
        return "$_rc"
      fi
      _cand=$((_cand - 1))
    done

    # If the backwards scan was truncated (_scan_min > _min_allowed):
    # - Check _all_file FIRST! If ANY replica is remote (e.g. s3://), fail closed immediately
    #   rather than trusting a partial file:// listing over unscanned remote epochs.
    # - Only if ALL replicas are file://, iterate all existing epoch-* dirs in [_min_allowed, _scan_min) descending.
    if [ "$_scan_min" -gt "$_min_allowed" ]; then
      _all_file=1
      is_file_url "$PRIMARY_BASE" || _all_file=0
      if [ "$HAS_SECONDARY" = "1" ]; then
        is_file_url "$SECONDARY_BASE" || _all_file=0
      fi
      if [ "$_all_file" != "1" ]; then
        echo "vein: ERROR: epoch jump (${EPOCH_VAL}) exceeded VEIN_BACKUP_EPOCH_LOOKBACK (${EPOCH_LOOKBACK}) with unscanned remote epochs; set VEIN_BACKUP_RESTORE_URL or increase VEIN_BACKUP_EPOCH_LOOKBACK." >&2
        return 1
      fi
      _extra_epochs="$( { list_file_epochs_desc "$PRIMARY_BASE" "$_scan_min" "$_min_allowed"; [ "$HAS_SECONDARY" = "1" ] && list_file_epochs_desc "$SECONDARY_BASE" "$_scan_min" "$_min_allowed"; } | sort -rn -u || true )"
      for _fe in $_extra_epochs; do
        _rcfg="${CFG}.epoch-${_fe}"
        _cp="$(scope_url "$PRIMARY_BASE" "epoch-${_fe}")"
        _cs=""
        [ "$HAS_SECONDARY" = "1" ] && _cs="$(scope_url "$SECONDARY_BASE" "epoch-${_fe}")"
        write_litestream_cfg "$_rcfg" "$_cp" "$_cs"
        _rc=0
        restore_from_cfg "$_rcfg" "$HAS_SECONDARY" "$_target" || _rc=$?
        rm -f "$_rcfg"
        if [ "$_rc" -eq 0 ]; then
          echo "vein: restored from prior epoch-${_fe} into epoch-${EPOCH_VAL}" >&2
          return 0
        elif [ "$_rc" -ne 10 ]; then
          return "$_rc"
        fi
      done
    fi
  fi

  # 4. Seamless migration fallback from unscoped pre-epoch backups ONLY when no local DB exists.
  if [ "$_has_local_db" -eq 0 ]; then
    _rcfg="${CFG}.base"
    write_litestream_cfg "$_rcfg" "$PRIMARY_BASE" "$SECONDARY_BASE"
    _rc=0
    restore_from_cfg "$_rcfg" "$HAS_SECONDARY" "$_target" || _rc=$?
    rm -f "$_rcfg"
    return "$_rc"
  fi

  return 10
}

# Verify lease is still held right now (returns 0=ok, 1=lost, 4=higher epoch).
verify_lease_now() {
  _hdr_file="${CFG}.lease-hdr"
  rm -f "$_hdr_file"
  if [ -n "$EPOCH_VAL" ]; then
    _code="$(curl -sS -D "$_hdr_file" -o /dev/null -w '%{http_code}' -H "X-Vein-Cell-Epoch: ${EPOCH_VAL}" --max-time 2 "$LEASE_URL" 2>/dev/null || echo "000")"
  else
    _code="$(curl -sS -D "$_hdr_file" -o /dev/null -w '%{http_code}' --max-time 2 "$LEASE_URL" 2>/dev/null || echo "000")"
  fi
  if [ -n "$EPOCH_VAL" ] && [ -f "$_hdr_file" ]; then
    _srv_ep="$(awk -F: 'tolower($1)=="x-vein-cell-epoch" { gsub(/[^0-9]/, "", $2); print $2; exit }' "$_hdr_file" 2>/dev/null || true)"
    if [ -n "$_srv_ep" ] && [ "$_srv_ep" -gt "$EPOCH_VAL" ] 2>/dev/null; then
      rm -f "$_hdr_file"
      return 4
    fi
  fi
  rm -f "$_hdr_file"
  case "$_code" in
    2[0-9][0-9]) return 0 ;;
    *) return 1 ;;
  esac
}

# Treat a 0-byte local DB file as absent so it never bypasses restore or VEIN_EXPECT_EXISTING_DB
if [ -f "$DB_PATH" ] && [ ! -s "$DB_PATH" ]; then
  echo "vein: WARNING: removing 0-byte empty database file at ${DB_PATH}" >&2
  rm -f "$DB_PATH" "${DB_PATH}-wal" "${DB_PATH}-shm"
fi

if [ -n "${VEIN_BACKUP_S3_URL:-}" ]; then
  # Require VEIN_CELL_EPOCH > 0 whenever both VEIN_LEASE_URL and VEIN_BACKUP_S3_URL are configured
  # (prevents split-brain backup prefix collision and stale-volume data loss across lease failovers).
  if [ -n "$LEASE_URL" ] && [ -z "$EPOCH_VAL" ]; then
    echo "vein: ERROR: VEIN_CELL_EPOCH (> 0) is required when both VEIN_LEASE_URL and VEIN_BACKUP_S3_URL are configured." >&2
    exit 2
  fi

  umask 077
  CFG="${VEIN_LITESTREAM_CFG:-$(mktemp)}"
  HAS_SECONDARY=0
  PRIMARY_BASE="$VEIN_BACKUP_S3_URL"
  SECONDARY_BASE="${VEIN_BACKUP_S3_URL_2:-}"
  if [ -n "$SECONDARY_BASE" ]; then
    HAS_SECONDARY=1
  fi

  if [ -n "$EPOCH_VAL" ]; then
    PRIMARY_REPL_URL="$(scope_url "$PRIMARY_BASE" "epoch-${EPOCH_VAL}")"
    if [ "$HAS_SECONDARY" = "1" ]; then
      SECONDARY_REPL_URL="$(scope_url "$SECONDARY_BASE" "epoch-${EPOCH_VAL}")"
    else
      SECONDARY_REPL_URL=""
    fi
  else
    PRIMARY_REPL_URL="$PRIMARY_BASE"
    SECONDARY_REPL_URL="$SECONDARY_BASE"
  fi

  write_litestream_cfg "$CFG" "$PRIMARY_REPL_URL" "$SECONDARY_REPL_URL"

  if [ "$HAS_SECONDARY" = "1" ]; then
    echo "vein: Litestream dual-replica enabled (sync=${SYNC_INTERVAL}, retention=${RETENTION}) -> primary=${PRIMARY_REPL_URL}, secondary=${SECONDARY_REPL_URL}" >&2
  else
    echo "vein: Litestream enabled (sync=${SYNC_INTERVAL}, retention=${RETENTION}) -> ${PRIMARY_REPL_URL}" >&2
  fi

  LOCAL_EPOCH_FILE="${DB_PATH}.epoch"
  PASSIVE_MARKER_FILE="${DB_PATH}.passive"
  RESTORE_TMP="${DB_PATH}.restore.tmp"
  LOCAL_DB_EXISTED_BEFORE=0
  [ -s "$DB_PATH" ] && LOCAL_DB_EXISTED_BEFORE=1

  # Atomically install restored DB only if mv succeeds; never delete local WAL before mv succeeds!
  install_restored_db() {
    if ! mv -f "$RESTORE_TMP" "$DB_PATH"; then
      rm -f "$RESTORE_TMP"
      echo "vein: ERROR: failed to move restored database into ${DB_PATH}" >&2
      return 1
    fi
    rm -f "${DB_PATH}-wal" "${DB_PATH}-shm" "$PASSIVE_MARKER_FILE"
    return 0
  }

  # Inspect persisted (fenced_epoch, observed_epoch) directly from SQLite via `vein --inspect-fence`.
  # Retries briefly on SQLITE_BUSY; returns 1 (fail-closed) if a real DB cannot be inspected!
  # For stub/mock VEIN_BIN scripts in unit tests (which don't implement --inspect-fence), outputs "0 0".
  inspect_local_db_fence() {
    _i=0
    while [ "$_i" -lt 5 ]; do
      _irc=0
      _out="$("$VEIN_BIN" --inspect-fence --db "$DB_PATH" 2>&1)" || _irc=$?
      if [ "$_irc" -eq 0 ]; then
        case "$_out" in
          [0-9]*\ [0-9]*)
            printf '%s\n' "$_out"
            return 0
            ;;
          STUB_VEIN_STARTED*)
            printf '0 0\n'
            return 0
            ;;
        esac
      fi
      _i=$((_i + 1))
      [ "$_i" -lt 5 ] && sleep 0.1
    done
    echo "vein: ERROR: failed to inspect persisted fence state in ${DB_PATH}; refusing to proceed." >&2
    return 1
  }

  # Helper: restore into $RESTORE_TMP if local DB is absent, passive, unmarked (missing .epoch), or from an older epoch.
  # ALWAYS checks .epoch and SQLite cell_fence FIRST so neither .passive nor a stale .epoch sidecar can bypass a persisted fence!
  refresh_local_db_if_needed() {
    # 1. Fail-closed epoch & persisted-fence checks FIRST (before .passive or any restore!)
    if [ -f "$LOCAL_EPOCH_FILE" ]; then
      _loc_ep="$(cat "$LOCAL_EPOCH_FILE" 2>/dev/null || echo "")"
      case "$_loc_ep" in
        ""|*[!0-9]*|0[0-9]*) _loc_ep="" ;;
      esac
      if [ -n "$_loc_ep" ] && [ "$_loc_ep" -gt 0 ] 2>/dev/null; then
        if [ -z "$EPOCH_VAL" ] || [ "$_loc_ep" -gt "$EPOCH_VAL" ] 2>/dev/null; then
          echo "vein: ERROR: local database at ${DB_PATH} is at higher epoch ${_loc_ep} than configured epoch '${EPOCH_VAL:-0}'; refusing to roll back or bypass persisted fence." >&2
          return 1
        fi
      fi
    fi

    _db_fenced=0
    _db_obs=0
    if [ -s "$DB_PATH" ] && [ ! -f "$PASSIVE_MARKER_FILE" ]; then
      _ins_line="$(inspect_local_db_fence)" || return 1
      set -- $_ins_line
      _db_fenced="${1:-0}"
      _db_obs="${2:-0}"
      if [ -n "$EPOCH_VAL" ]; then
        if [ "$_db_fenced" -ge "$EPOCH_VAL" ] 2>/dev/null || [ "$_db_obs" -gt "$EPOCH_VAL" ] 2>/dev/null; then
          echo "vein: ERROR: local database at ${DB_PATH} has persisted fence (fenced=${_db_fenced}, observed=${_db_obs}) blocking epoch ${EPOCH_VAL}; refusing to overwrite." >&2
          return 1
        fi
      elif [ "$_db_fenced" -gt 0 ] 2>/dev/null || [ "$_db_obs" -gt 0 ] 2>/dev/null; then
        echo "vein: ERROR: local database at ${DB_PATH} is epoch-fenced (fenced=${_db_fenced}, observed=${_db_obs}) but VEIN_CELL_EPOCH is unset; refusing to overwrite." >&2
        return 1
      fi
    fi

    # 2. If this DB was created by a passive VEIN_START_FENCED=1 (no-lease) boot (or an aborted standby restore)
    #    and we are now booting ACTIVE, treat it as absent so we refresh from object storage!
    if [ -f "$PASSIVE_MARKER_FILE" ] && { [ "$START_FENCED" = "0" ] || [ -n "$LEASE_URL" ]; }; then
      echo "vein: local DB at ${DB_PATH} was created in passive/aborted standby mode; refreshing from backups..." >&2
      rm -f "$RESTORE_TMP"
      _rrc=0
      restore_for_epoch "$RESTORE_TMP" 0 0 || _rrc=$?
      if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
        install_restored_db || return 1
        return 0
      elif [ "$_rrc" -ne 10 ]; then
        rm -f "$RESTORE_TMP"
        return 1
      fi
      rm -f "$PASSIVE_MARKER_FILE"
      return 0
    fi

    if [ -s "$DB_PATH" ] && [ -n "$EPOCH_VAL" ]; then
      if [ -f "$LOCAL_EPOCH_FILE" ]; then
        _loc_ep="$(cat "$LOCAL_EPOCH_FILE" 2>/dev/null || echo "")"
        if [ "$_loc_ep" = "$EPOCH_VAL" ]; then
          return 0
        fi
        if [ -n "$_loc_ep" ] && [ "$_loc_ep" -lt "$EPOCH_VAL" ] 2>/dev/null; then
          _eff_floor="$_loc_ep"
          [ "$_db_obs" -gt "$_eff_floor" ] 2>/dev/null && [ "$_db_obs" -lt "$EPOCH_VAL" ] 2>/dev/null && _eff_floor="$_db_obs"
          echo "vein: local DB at ${DB_PATH} is from older epoch ${_eff_floor} < ${EPOCH_VAL}; checking for newer backups..." >&2
          rm -f "$RESTORE_TMP"
          _rrc=0
          restore_for_epoch "$RESTORE_TMP" "$_eff_floor" 1 || _rrc=$?
          if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
            install_restored_db || return 1
          elif [ "$_rrc" -ne 10 ]; then
            rm -f "$RESTORE_TMP"
            return 1
          else
            echo "vein: no newer epoch backup (> ${_eff_floor}) found; keeping existing local DB at ${DB_PATH}." >&2
          fi
          return 0
        fi
      fi
      # Local DB exists without a matching .epoch sidecar:
      # Only treat _db_obs == EPOCH_VAL as already current if _db_fenced == 0 (an active epoch-N DB, not a fenced lower-epoch DB that merely observed N!).
      if [ "$_db_obs" -eq "$EPOCH_VAL" ] 2>/dev/null && [ "$_db_fenced" -eq 0 ] 2>/dev/null; then
        return 0
      fi
      if [ "$_db_fenced" -gt 0 ] 2>/dev/null; then
        echo "vein: local DB at ${DB_PATH} was fenced at epoch ${_db_fenced} < ${EPOCH_VAL}; checking for newer backups..." >&2
        rm -f "$RESTORE_TMP"
        _rrc=0
        restore_for_epoch "$RESTORE_TMP" "$_db_fenced" 1 || _rrc=$?
        if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
          install_restored_db || return 1
        elif [ "$_rrc" -ne 10 ]; then
          rm -f "$RESTORE_TMP"
          return 1
        fi
      elif [ "$_db_obs" -gt 0 ] 2>/dev/null; then
        echo "vein: local DB at ${DB_PATH} has observed_epoch=${_db_obs} < ${EPOCH_VAL}; checking for newer backups..." >&2
        rm -f "$RESTORE_TMP"
        _rrc=0
        restore_for_epoch "$RESTORE_TMP" "$_db_obs" 1 || _rrc=$?
        if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
          install_restored_db || return 1
        elif [ "$_rrc" -ne 10 ]; then
          rm -f "$RESTORE_TMP"
          return 1
        fi
      elif [ "$EPOCH_VAL" -gt 1 ]; then
        echo "vein: local DB at ${DB_PATH} has no epoch marker; checking epoch backups for epoch ${EPOCH_VAL}..." >&2
        rm -f "$RESTORE_TMP"
        _rrc=0
        restore_for_epoch "$RESTORE_TMP" 0 1 || _rrc=$?
        if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
          install_restored_db || return 1
        elif [ "$_rrc" -ne 10 ]; then
          rm -f "$RESTORE_TMP"
          return 1
        fi
      fi
      return 0
    elif [ ! -s "$DB_PATH" ]; then
      rm -f "$RESTORE_TMP"
      _rrc=0
      restore_for_epoch "$RESTORE_TMP" 0 0 || _rrc=$?
      if [ "$_rrc" -eq 0 ] && [ -s "$RESTORE_TMP" ]; then
        install_restored_db || return 1
      elif [ "$_rrc" -ne 10 ]; then
        rm -f "$RESTORE_TMP"
        return 1
      fi
      return 0
    fi
    return 0
  }

  # STANDBY with VEIN_LEASE_URL: serve /healthz via `vein --wait-lease` until lease is granted,
  # then refresh local DB if needed, re-verify lease, and launch active replication.
  if [ "$START_FENCED" = "1" ] && [ -n "$LEASE_URL" ]; then
    while :; do
      echo "vein: STANDBY mode; serving /healthz on port ${LISTEN_PORT} while awaiting lease at ${LEASE_URL}..." >&2
      _wrc=0
      if [ -n "$EPOCH_VAL" ]; then
        "$VEIN_BIN" --wait-lease --port "$LISTEN_PORT" --cell-epoch "$EPOCH_VAL" --lease-url "$LEASE_URL" || _wrc=$?
      else
        "$VEIN_BIN" --wait-lease --port "$LISTEN_PORT" --lease-url "$LEASE_URL" || _wrc=$?
      fi
      if [ "$_wrc" -eq 4 ]; then
        echo "vein: ERROR: lease server reported higher epoch than ${EPOCH_VAL}; refusing to start." >&2
        exit 1
      elif [ "$_wrc" -ne 0 ]; then
        exit "$_wrc"
      fi

      refresh_local_db_if_needed || exit 1

      # Re-verify lease AFTER restore before launching Litestream replication!
      _vrc=0
      verify_lease_now || _vrc=$?
      if [ "$_vrc" -eq 0 ]; then
        break
      elif [ "$_vrc" -eq 4 ]; then
        echo "vein: ERROR: superseded by higher epoch during standby restore; refusing to replicate." >&2
        exit 1
      fi
      # Lease was lost during restore: if we just restored a fresh copy (didn't have a pre-existing local DB),
      # mark it .passive so the next standby promotion refreshes from object storage instead of keeping stale data!
      if [ "$LOCAL_DB_EXISTED_BEFORE" = "0" ]; then
        touch "$PASSIVE_MARKER_FILE"
      fi
      echo "vein: lease lost during standby restore; returning to STANDBY wait..." >&2
    done

    if [ ! -s "$DB_PATH" ]; then
      if [ "$EXPECT_EXISTING_DB" = "1" ]; then
        echo "vein: ERROR: VEIN_EXPECT_EXISTING_DB is set, but Litestream restore yielded no database at ${DB_PATH}; refusing to boot blank DB." >&2
        exit 1
      fi
      echo "vein: no existing backup found; initializing fresh database at ${DB_PATH}" >&2
    fi

    if [ -n "$EPOCH_VAL" ]; then
      printf '%s\n' "$EPOCH_VAL" > "$LOCAL_EPOCH_FILE"
    fi

    # Launch Vein in ACTIVE mode with VEIN_EXIT_ON_FENCE=1 so Litestream terminates immediately on lease loss/fencing.
    VEIN_START_FENCED=0
    VEIN_EXIT_ON_FENCE=1
    VEIN_LITESTREAM=1
    export VEIN_START_FENCED VEIN_EXIT_ON_FENCE VEIN_LITESTREAM
    EXEC_CMD="$(build_exec_cmd 1 "$@")"
    exec "$LITESTREAM_BIN" replicate -config "$CFG" -exec "$EXEC_CMD"
  fi

  # Non-standby with VEIN_LEASE_URL: verify lease BEFORE restoring, writing .epoch, or starting Litestream!
  if [ "$START_FENCED" = "0" ] && [ -n "$LEASE_URL" ]; then
    _vrc=0
    verify_lease_now || _vrc=$?
    if [ "$_vrc" -ne 0 ]; then
      echo "vein: ERROR: failed to verify initial lease at ${LEASE_URL} before restore/replication; refusing to start." >&2
      exit 1
    fi
  fi

  refresh_local_db_if_needed || exit 1

  if [ ! -s "$DB_PATH" ]; then
    if [ "$EXPECT_EXISTING_DB" = "1" ]; then
      echo "vein: ERROR: VEIN_EXPECT_EXISTING_DB is set, but Litestream restore yielded no database at ${DB_PATH}; refusing to boot blank DB." >&2
      exit 1
    fi
    echo "vein: no existing backup found; initializing fresh database at ${DB_PATH}" >&2
  fi

  # If permanently fenced (VEIN_START_FENCED=1 without VEIN_LEASE_URL), skip Litestream replication.
  # Only mark .passive when this boot created/restored the DB (never mark an existing active primary DB .passive!).
  if [ "$START_FENCED" = "1" ] && [ -z "$LEASE_URL" ]; then
    if [ "$LOCAL_DB_EXISTED_BEFORE" = "0" ]; then
      touch "$PASSIVE_MARKER_FILE"
    fi
    echo "vein: VEIN_START_FENCED=1 without VEIN_LEASE_URL; skipping Litestream replication and launching fenced." >&2
    exec "$VEIN_BIN" "$@"
  fi

  # Re-verify lease if configured before claiming .epoch and starting Litestream replication
  if [ -n "$LEASE_URL" ]; then
    _vrc=0
    verify_lease_now || _vrc=$?
    if [ "$_vrc" -ne 0 ]; then
      if [ "$LOCAL_DB_EXISTED_BEFORE" = "0" ]; then
        touch "$PASSIVE_MARKER_FILE"
      fi
      echo "vein: ERROR: lease lost during restore at ${LEASE_URL}; refusing to start replication." >&2
      exit 1
    fi
  fi

  if [ -n "$EPOCH_VAL" ]; then
    printf '%s\n' "$EPOCH_VAL" > "$LOCAL_EPOCH_FILE"
  fi

  VEIN_EXIT_ON_FENCE=1
  VEIN_LITESTREAM=1
  export VEIN_EXIT_ON_FENCE VEIN_LITESTREAM
  EXEC_CMD="$(build_exec_cmd 0 "$@")"
  exec "$LITESTREAM_BIN" replicate -config "$CFG" -exec "$EXEC_CMD"
fi

if [ "$EXPECT_EXISTING_DB" = "1" ] && [ ! -s "$DB_PATH" ]; then
  echo "vein: ERROR: VEIN_EXPECT_EXISTING_DB is set, but no non-empty database exists at ${DB_PATH} and VEIN_BACKUP_S3_URL is unset." >&2
  exit 1
fi

exec "$VEIN_BIN" "$@"
