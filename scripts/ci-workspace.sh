#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${BASE_SHA:-}" ]] && git merge-base --is-ancestor "$BASE_SHA" HEAD; then
  selection=(--base="$BASE_SHA" --head=HEAD)
  projects=$(bun run nx show projects --affected "${selection[@]}" --json)
  command=(affected "${selection[@]}")
else
  echo "Missing PR base or incomplete Git history. Running all projects."
  projects=all
  command=(run-many)
fi

if [[ "$projects" == all || "$projects" == *'"@forge/web"'* ]]; then
  (cd apps/web && bun run playwright install --with-deps chromium)
fi

bun run nx "${command[@]}" -t build test --output-style=static
