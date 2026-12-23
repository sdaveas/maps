#!/usr/bin/env bash
# Build/publish the regional Protomaps PMTiles extract.
#
# Run with `pmtiles`, `curl`, `jq` and `flock` on PATH. Safe to re-run: the
# script takes a lock, keeps the newly published version plus the immediately
# previous one, and publishes current.json atomically so open PWAs can finish
# their tile requests. Override TILES_DIR/BBOX/MAX_ZOOM via the environment.
set -euo pipefail

TILES_DIR=${TILES_DIR:-/var/lib/maps/tiles}
LOCK_FILE=${MAPS_LOCK_FILE:-$TILES_DIR/.maps-data.lock}
BASE_URL=${BASE_URL:-https://build.protomaps.com}
BBOX=${BBOX:-19.0,34.5,30.0,42.0}
MAX_ZOOM=${MAX_ZOOM:-15}
FETCH_THREADS=${FETCH_THREADS:-4}
# Keep at least 20 GiB free on the tiles filesystem.
MIN_FREE_KIB=$((20 * 1024 * 1024))

for cmd in pmtiles curl flock df awk; do
  command -v "$cmd" >/dev/null || { echo "maps-data.sh: missing $cmd" >&2; exit 1; }
done

install -d -m 0755 "$TILES_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "maps-data.sh: another run holds $LOCK_FILE" >&2
  exit 1
fi

free_kib() {
  df -Pk "$TILES_DIR" | awk 'NR==2 {print $4}'
}

check_space() {
  local avail
  avail=$(free_kib)
  if [ "${avail:-0}" -lt "$MIN_FREE_KIB" ]; then
    echo "maps-data.sh: disk guard: only $((avail / 1024 / 1024)) GiB free on /, need 20 GiB" >&2
    return 1
  fi
}

trap 'rc=$?; set +e; rm -f -- "$tmpout" "$tmpcurrent"; rm -rf -- "$tmpdir"; exit "$rc"' EXIT

cd "$TILES_DIR"
# Stale temp files from an interrupted run. The lock is ours, so nobody else
# can be writing these now.
find "$TILES_DIR" -maxdepth 1 -type f \
  \( -name '.greece-extract-*.pmtiles.tmp' -o -name '.current.json.tmp.*' \) \
  -delete 2>/dev/null || true

tmpdir=$(mktemp -d "./.maps-data.XXXXXX")
tmpout="./.greece-extract-${$}.pmtiles.tmp"
tmpcurrent="./.current.json.tmp.$$"

check_space || exit 1

chosen_date=""
chosen_url=""
for offset in 0 1 2 3 4 5 6; do
  date_str=$(date -u -d "-$offset days" +%Y%m%d)
  url="$BASE_URL/$date_str.pmtiles"
  probe="$tmpdir/probe-$date_str"
  code=$(curl -sS --max-time 30 -r 0-6 -o "$probe" -w '%{http_code}' "$url" 2>/dev/null || true)
  code=${code:-000}
  if [ "$code" = "206" ] && [ "$(head -c 7 "$probe" 2>/dev/null || true)" = "PMTiles" ]; then
    chosen_date=$date_str
    chosen_url=$url
    break
  fi
  echo "maps-data.sh: skipping $url (HTTP $code, no PMTiles header)" >&2
done

if [ -z "$chosen_date" ]; then
  echo "maps-data.sh: no valid Protomaps archive found in the last 7 days" >&2
  exit 1
fi
echo "maps-data.sh: downloading $chosen_url"

extract_once() {
  local extra=${1:-}
  local pid rc=0
  rm -f -- "$tmpout"
  # shellcheck disable=SC2086 # $extra is intentionally empty or --overfetch=0
  pmtiles extract "$chosen_url" "$tmpout" \
    --bbox="$BBOX" --maxzoom="$MAX_ZOOM" --download-threads="$FETCH_THREADS" $extra &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if ! check_space; then
      echo "maps-data.sh: stopping extract after disk guard tripped" >&2
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 90
    fi
    sleep 10
  done
  wait "$pid" || rc=$?
  return "$rc"
}

rc=0
extract_once "" || rc=$?
if [ "$rc" -ne 0 ]; then
  echo "maps-data.sh: extract failed (rc=$rc), retrying once with --overfetch=0" >&2
  check_space || exit 1
  rc=0
  extract_once "--overfetch=0" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "maps-data.sh: retry failed (rc=$rc)" >&2
    exit 1
  fi
fi

if [ ! -s "$tmpout" ] || [ "$(head -c 7 "$tmpout")" != "PMTiles" ]; then
  echo "maps-data.sh: extracted output is missing or not a PMTiles archive" >&2
  exit 1
fi
check_space || exit 1

final="greece-${chosen_date}.pmtiles"
previous=""
if [ -f current.json ]; then
  previous=$(sed -n 's/.*"file"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' current.json | head -1)
  case "$previous" in
    greece-*.pmtiles) ;;
    *) previous="" ;;
  esac
fi

chmod 0644 "$tmpout"
mv -f -- "$tmpout" "$final"
printf '{"file":"%s"}\n' "$final" > "$tmpcurrent"
chmod 0644 "$tmpcurrent"
mv -f -- "$tmpcurrent" current.json

for file in greece-*.pmtiles; do
  [ -e "$file" ] || continue
  [ "$file" = "$final" ] && continue
  [ -n "$previous" ] && [ "$file" = "$previous" ] && continue
  rm -f -- "$file"
done

echo "maps-data.sh: published $final (kept previous: ${previous:-none})"
ls -lh "$TILES_DIR"/greece-*.pmtiles "$TILES_DIR"/current.json
