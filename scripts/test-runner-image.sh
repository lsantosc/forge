#!/usr/bin/env bash
set -euo pipefail
image="forge-runner:tlc-check-$$"
trap 'docker image rm "$image" >/dev/null 2>&1 || true' EXIT
docker build -f apps/runner/Dockerfile -t "$image" .
# The Bun base image provides a node symlink to Bun.
docker run --rm --network none "$image" sh -ec '
  test "$(id -un)" = bun
  if command -v node >/dev/null; then
    test "$(readlink -f "$(command -v node)")" = "$(readlink -f "$(command -v bun)")"
  fi
'
test "$(docker run --rm --network none "$image")" = runner
file=/app/apps/runner/dist/tlc/tlc-plan/SKILL.md
docker run --rm --network none "$image" sh -c 'test ! -w "$1"' sh "$file"
if output=$(docker run --rm --network none -v "/dev/null:$file:ro" "$image" 2>&1); then
  exit 1
fi
grep -q INVALID_CONTEXT <<< "$output"
