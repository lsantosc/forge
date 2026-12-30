#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export FORCE_COLOR=0
exec 2>&1
export POSTGRES_PASSWORD=$(openssl rand -hex 32)
pg=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:17-alpine)
trap 'docker rm -f "$pg" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
export TEST_DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$(docker port "$pg" 5432/tcp)/postgres"
export FORGE_TEST_DB="forge_test_$(openssl rand -hex 16)"
docker exec "$pg" createdb -U postgres "$FORGE_TEST_DB"
export TEST_DATABASE_URL="${TEST_DATABASE_URL%/*}/$FORGE_TEST_DB"
DATABASE_URL="$TEST_DATABASE_URL" bun run db:migrate
bun test apps/api/runners.integration.test.ts --timeout 30000
image="forge-runner:lsac34-$$"
output=$(mktemp)
trap 'docker rm -f "$pg" >/dev/null; docker image rm "$image" >/dev/null; rm -f "$output"' EXIT
docker build --platform linux/amd64 -f apps/runner/Dockerfile -t "$image" .
bash scripts/test-runner-image.sh "$image"
echo '(pass) C1 - offline image and tampered catalog'
export FORGE_TEST_IMAGE=$(docker image inspect --format '{{.Id}}' "$image")
echo "$FORGE_TEST_IMAGE"
for arg in serve unknown; do
  status=0
  docker run --platform linux/amd64 --rm --network none "$image" bun apps/runner/dist/index.js "$arg" >"$output" 2>&1 || status=$?
  test "$status" = 1
  test "$(cat "$output")" = RUNNER_CONFIG_INVALID || { echo "unexpected output for $arg"; cat "$output"; exit 1; }
done
status=0
docker run --platform linux/amd64 --rm --network none -v /dev/null:/app/apps/runner/dist/tlc/tlc-plan/SKILL.md:ro "$image" bun apps/runner/dist/index.js serve >"$output" 2>&1 || status=$?
test "$status" = 1
grep -q INVALID_CONTEXT "$output"
if ! bun test apps/runner/remote.test.ts apps/runner/testing/docker.integration.test.ts --timeout 60000 >"$output" 2>&1; then
  grep -v FORGE_SENTINEL_34 "$output"
  exit 1
fi
if grep -q FORGE_SENTINEL_34 "$output"; then exit 1; fi
cat "$output"
grep -q FORGE_RUNNER_TOKEN_FILE docs/infraestrutura-runner.md
grep -q test-remote-runner README.md
echo '(pass) C26 - operational documentation and reproducible evidence'
