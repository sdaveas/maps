#!/usr/bin/env bash
# Server-side smoke test for a running maps stack. Safe to run repeatedly:
# only reads the first 7 bytes of the PMTiles archive (Range GET).
#
#   BASE_URL=http://127.0.0.1:8080 scripts/maps-smoke.sh
# Optional for a custom hostname/TLS deployment:
#   RESOLVE=maps.example.com:443:100.64.0.1 BASE_URL=https://maps.example.com scripts/maps-smoke.sh
set -euo pipefail

BASE=${BASE_URL:-http://127.0.0.1:8080}
BASE=${BASE%/}
RESOLVE=${RESOLVE:-}
PASS=0
FAIL=0
TMPDIR=""

command -v curl >/dev/null || { echo "maps-smoke.sh: missing curl" >&2; exit 1; }
command -v jq >/dev/null || { echo "maps-smoke.sh: missing jq" >&2; exit 1; }

cleanup() { [ -n "$TMPDIR" ] && rm -rf -- "$TMPDIR"; }
trap cleanup EXIT
TMPDIR=$(mktemp -d)

curl_maps() {
  if [ -n "$RESOLVE" ]; then
    curl -sS --max-time 30 --resolve "$RESOLVE" "$@"
  else
    curl -sS --max-time 30 "$@"
  fi
}

ok() { printf 'ok   %s\n' "$1"; PASS=$((PASS + 1)); }
bad() { printf 'FAIL %s\n' "$1" >&2; FAIL=$((FAIL + 1)); }

# 1. Valhalla status
if body=$(curl_maps -f "$BASE/valhalla/status") \
  && jq -e '(.version | type == "string" and length > 0)' <<<"$body" >/dev/null \
  && jq -e '(.tileset_last_modified | type == "number" and . > 0)' <<<"$body" >/dev/null; then
  ok "Valhalla /status (version + tileset_last_modified)"
else
  bad "Valhalla /status (version + tileset_last_modified)"
fi

# 2. Valhalla routing for all three modes
for mode in auto bicycle pedestrian; do
  payload=$(jq -n --arg mode "$mode" '{
    locations: [{lat: 37.9838, lon: 23.7275}, {lat: 37.9420, lon: 23.6460}],
    costing: $mode,
    directions_options: {units: "kilometers", language: "en-US"}
  }')
  if body=$(curl_maps -f -X POST -H 'Content-Type: application/json' \
      -d "$payload" "$BASE/valhalla/route") \
    && jq -e '(.trip.legs | type == "array" and length > 0)' <<<"$body" >/dev/null \
    && jq -e '(.trip.legs[0].shape | type == "string" and length > 0)' <<<"$body" >/dev/null \
    && jq -e '(.trip.summary.length > 0 and .trip.summary.time > 0)' <<<"$body" >/dev/null; then
    ok "Valhalla route ($mode)"
  else
    bad "Valhalla route ($mode)"
  fi
done

# 3. Nominatim search + reverse
if body=$(curl_maps -f "$BASE/nominatim/search?format=jsonv2&limit=3&q=Athens") \
  && jq -e 'type == "array" and length > 0 and (.[0].lat | tostring | length > 0) and (.[0].lon | tostring | length > 0)' <<<"$body" >/dev/null; then
  ok "Nominatim search (Athens)"
else
  bad "Nominatim search (Athens)"
fi

if body=$(curl_maps -f "$BASE/nominatim/reverse?format=jsonv2&lat=37.9838&lon=23.7275") \
  && jq -e '(.display_name | type == "string" and length > 0)' <<<"$body" >/dev/null; then
  ok "Nominatim reverse (Athens)"
else
  bad "Nominatim reverse (Athens)"
fi

# 3b. Opt-in place lookup proxy reaches maps-lookup (no outbound search without a name)
lookup_body="$TMPDIR/lookup.body"
lookup_code=$(curl_maps -o "$lookup_body" -w '%{http_code}' "$BASE/lookup/" || true)
if [ "$lookup_code" = "400" ] && jq -e '.error == "name required"' "$lookup_body" >/dev/null 2>&1; then
  ok "lookup proxy reaches maps-lookup (400 on missing name)"
else
  bad "lookup proxy reaches maps-lookup (400 on missing name; got ${lookup_code:-none})"
fi

# 4. Tiles: current.json metadata + Range GET on the versioned PMTiles
cur_headers="$TMPDIR/current.headers"
cur_body="$TMPDIR/current.body"
cur_code=$(curl_maps -D "$cur_headers" -o "$cur_body" -w '%{http_code}' \
  "$BASE/tiles/current.json" || true)
cur_headers=$(tr -d '\r' <"$cur_headers" 2>/dev/null || true)
if [ "$cur_code" = "200" ] \
  && grep -iq '^content-type: application/json' <<<"$cur_headers" \
  && grep -iq '^cache-control: no-store' <<<"$cur_headers"; then
  ok "tiles current.json (200, JSON, no-store)"
else
  bad "tiles current.json (200, JSON, no-store)"
fi

tile_file=$(jq -r '.file // empty' "$cur_body" 2>/dev/null || true)
if [[ "$tile_file" =~ ^greece-[0-9]{8}\.pmtiles$ ]]; then
  ok "tiles current.json file name ($tile_file)"
else
  bad "tiles current.json file name (got: ${tile_file:-empty})"
fi

tile_headers="$TMPDIR/tile.headers"
tile_body="$TMPDIR/tile.body"
tile_code=$(curl_maps -r 0-6 -D "$tile_headers" -o "$tile_body" -w '%{http_code}' \
  "$BASE/tiles/$tile_file" || true)
tile_headers=$(tr -d '\r' <"$tile_headers" 2>/dev/null || true)
if [ "$tile_code" = "206" ] \
  && [ "$(cat "$tile_body" 2>/dev/null || true)" = "PMTiles" ] \
  && grep -iq '^accept-ranges: bytes' <<<"$tile_headers" \
  && grep -iq '^content-type: application/octet-stream' <<<"$tile_headers"; then
  ok "tiles Range GET (206, PMTiles magic, Accept-Ranges, octet-stream)"
else
  bad "tiles Range GET (206, PMTiles magic, Accept-Ranges, octet-stream)"
fi

# 5. App shell + manifest
root_headers="$TMPDIR/root.headers"
root_body="$TMPDIR/root.body"
root_code=$(curl_maps -D "$root_headers" -o "$root_body" -w '%{http_code}' "$BASE/" || true)
if [ "$root_code" = "200" ] && grep -qi '<!doctype html\|<html' "$root_body"; then
  ok "app shell / (200 HTML)"
else
  bad "app shell / (200 HTML)"
fi

man_headers="$TMPDIR/manifest.headers"
man_body="$TMPDIR/manifest.body"
man_code=$(curl_maps -D "$man_headers" -o "$man_body" -w '%{http_code}' \
  "$BASE/manifest.webmanifest" || true)
man_headers=$(tr -d '\r' <"$man_headers" 2>/dev/null || true)
if [ "$man_code" = "200" ] \
  && grep -iq '^content-type: application/manifest+json' <<<"$man_headers" \
  && jq -e '.display == "standalone" and .start_url == "/" and .scope == "/"' "$man_body" >/dev/null; then
  ok "manifest.webmanifest (200, manifest+json, standalone)"
else
  bad "manifest.webmanifest (200, manifest+json, standalone)"
fi

missing_code=$(curl_maps -o /dev/null -w '%{http_code}' "$BASE/does-not-exist.js" || true)
if [ "$missing_code" = "404" ]; then
  ok "missing asset returns 404 (no SPA fallback)"
else
  bad "missing asset returns 404 (got ${missing_code:-none})"
fi

# 5b. Malformed/out-of-range traffic paths are rejected locally, never proxied.
for bad_traffic in /traffic/flow/light/0/0/0.txt /traffic/flow/light/23/0/0.png; do
  traffic_body="$TMPDIR/traffic_bad.body"
  traffic_code=$(curl_maps -o "$traffic_body" -w '%{http_code}' "$BASE$bad_traffic" || true)
  if [ "$traffic_code" = "404" ] && grep -Fxq 'traffic tile not found' "$traffic_body"; then
    ok "traffic rejects $bad_traffic locally (404)"
  else
    bad "traffic rejects $bad_traffic locally (404, local body; got ${traffic_code:-none})"
  fi
done

# 6. No external runtime URLs in the served shell/style/app/worker (place-card link hrefs are click-only, not fetched)
if urls=$(
  for path in / /style.css /app.js /sw.js /style.json /style-dark.json; do
    safe=$(printf '%s' "$path" | tr -c 'A-Za-z0-9' '_')
    if curl_maps -f "$BASE$path" -o "$TMPDIR/shell_$safe"; then
      grep -Eho 'https?://[A-Za-z0-9._~:/?#@!$&*+,;=%-]+' "$TMPDIR/shell_$safe" || true
    fi
  done | sort -u |
    grep -Ev '^(https://www\.openstreetmap\.org/copyright|https://osm\.org/copyright|https://protomaps\.com/?|https://github\.com/protomaps/basemaps|http://www\.w3\.org/2000/svg|http://www\.w3\.org/1999/xlink|https://www\.google\.com/search\?q=\$?)$' || true
); then
  if [ -z "$urls" ]; then
    ok "app shell/style has no external runtime URLs"
  else
    bad "app shell/style has external URLs: $(tr '\n' ' ' <<<"$urls")"
  fi
else
  bad "app shell/style external URL scan"
fi

printf '\nmaps-smoke: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
