#!/usr/bin/env bash
set -euo pipefail

tag=v0.7.0-beta.3
archive="cadence-$tag-x86_64-linux.tar.gz"
sha256=ccf50b2e171a3ad64dcc46500ffa1431165a163e3166caedbaf0e493f0a4ef58
dir=$(mktemp -d "$RUNNER_TEMP/cadence-validator.XXXXXX")

curl --fail --location --retry 3 \
  "https://github.com/favcrm/cadence/releases/download/$tag/$archive" \
  --output "$dir/$archive"
printf '%s  %s\n' "$sha256" "$dir/$archive" | sha256sum --check --strict
tar -xzf "$dir/$archive" -C "$dir" cadence
chmod +x "$dir/cadence"
printf '%s\n' "$dir" >> "$GITHUB_PATH"
