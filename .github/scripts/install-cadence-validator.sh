#!/usr/bin/env bash
set -euo pipefail

tag=v0.7.1
archive="cadence-$tag-x86_64-linux.tar.gz"
sha256=82a641094afd8adc00f015a68d7d0b4b70326d4898bee8bd29002e402bb55841
dir=$(mktemp -d "$RUNNER_TEMP/cadence-validator.XXXXXX")

curl --fail --location --retry 3 \
  "https://github.com/favcrm/cadence/releases/download/$tag/$archive" \
  --output "$dir/$archive"
printf '%s  %s\n' "$sha256" "$dir/$archive" | sha256sum --check --strict
tar -xzf "$dir/$archive" -C "$dir" cadence
chmod +x "$dir/cadence"
printf '%s\n' "$dir" >> "$GITHUB_PATH"
