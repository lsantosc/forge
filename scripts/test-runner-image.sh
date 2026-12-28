#!/usr/bin/env bash
set -euo pipefail
image="forge-runner:tlc-check-$$"
trap 'docker image rm "$image" >/dev/null 2>&1 || true' EXIT
docker build -f apps/runner/Dockerfile -t "$image" .
docker run --rm --network none "$image" sh -c 'test "$(id -un)" = bun && ! command -v node'
test "$(docker run --rm --network none "$image")" = runner
file=/app/apps/runner/dist/tlc/tlc-plan/SKILL.md
docker run --rm --network none "$image" sh -c 'test ! -w "$1"' sh "$file"
if output=$(docker run --rm --network none -v "/dev/null:$file:ro" "$image" 2>&1); then
  exit 1
fi
grep -q INVALID_CONTEXT <<< "$output"
