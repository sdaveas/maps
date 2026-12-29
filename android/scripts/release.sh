#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Play uploads always use the checked-in sequence; never override it here.
unset MAPS_VERSION_CODE MAPS_VERSION_NAME

backup="$(mktemp)"
cp version.properties "$backup"
restore() {
  cp "$backup" version.properties
  rm -f "$backup"
  echo "Release failed; version.properties restored." >&2
}

if ! ./gradlew bumpVersionCode; then
  restore
  exit 1
fi

if ! ./gradlew bundleRelease; then
  restore
  exit 1
fi

rm -f "$backup"
echo "Built signed/unsigned bundle with:"
cat version.properties
echo "AAB: app/build/outputs/bundle/release/app-release.aab"
