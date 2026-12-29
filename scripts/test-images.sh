#!/usr/bin/env bash
set -euo pipefail
revision=${1:-$(git rev-parse HEAD)}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo 'SHA de imagem inválido para a operação.' >&2; exit 1; }
control="forge-control-plane:$revision"
web="forge-web:$revision"
runner="forge-runner:$revision"
network="forge-image-test-$$"
postgres="$network-db"
api="$network-api"
web_a="$network-web-a"
web_b="$network-web-b"
fixture="$network-fixture"
tmp=$(mktemp -d)
sentinel_file=
cleanup() {
  docker rm -f "$web_b" "$web_a" "$api" "$fixture" "$postgres" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  if [[ -n "$sentinel_file" ]]; then rm -f "$sentinel_file"; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

if [[ $# -eq 0 ]]; then
  sentinel="forge-smoke-$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  sentinel_file=$(mktemp apps/web/.env.lsac24.XXXXXX)
  printf 'BETTER_AUTH_SECRET=%s\n' "$sentinel" >"$sentinel_file"
  status=0
  AWS_SECRET_ACCESS_KEY="$sentinel" BETTER_AUTH_SECRET="$sentinel" \
    bash scripts/build-images.sh "$revision" >"$tmp/build" 2>&1 || status=$?
  if grep -Fq "$sentinel" "$tmp/build"; then
    echo "Sentinela de credencial encontrada no log de build." >&2
    exit 1
  fi
  cat "$tmp/build"
  [[ "$status" == 0 ]]
  for image in "$control" "$web" "$runner"; do
    docker history --no-trunc "$image" >"$tmp/history"
    docker image inspect "$image" >"$tmp/inspect"
    if grep -Fq "$sentinel" "$tmp/history" "$tmp/inspect"; then exit 1; fi
    docker save -o "$tmp/image.tar" "$image"
    python3 - "$tmp/image.tar" "$sentinel" <<'PYTHON'
import gzip
import sys
import tarfile

needle = sys.argv[2].encode()
with tarfile.open(sys.argv[1]) as archive:
    for member in archive:
        if not member.isfile():
            continue
        with archive.extractfile(member) as blob:
            magic = blob.read(4)
            blob.seek(0)
            if magic == b"\x28\xb5\x2f\xfd":
                sys.exit("Camada zstd não inspecionada.")
            content = gzip.GzipFile(fileobj=blob) if magic[:2] == b"\x1f\x8b" else blob
            tail = b""
            while chunk := content.read(1024 * 1024):
                if needle in tail + chunk:
                    sys.exit("Sentinela de credencial encontrada na imagem.")
                tail = chunk[-len(needle):]
PYTHON
  done
  echo "ok secrets"
fi

run() { docker run --platform linux/amd64 --rm "$@"; }
for image in "$control" "$web" "$runner"; do
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" == linux/amd64 ]]
  run --network none "$image" sh -ec '
    test "$(id -u)" -ne 0
    test ! -w /app
    test "$(bun --version)" = 1.4.0
    if command -v node >/dev/null; then
      test "$(readlink -f "$(command -v node)")" = "$(readlink -f "$(command -v bun)")"
    fi
    test ! -d /app/.nx
    test ! -e /app/node_modules/.bin/nx
    test -w /tmp
  '
done
run --network none "$control" sh -ec 'test -r apps/workflow-worker/dist/index.js && test -r packages/db/migrate.ts
  test -z "$(find node_modules -type d \( -name esbuild -o -name drizzle-kit -o -name next \) -print -quit)"'
run --network none "$web" sh -ec 'test -r apps/web/server.js && test -w apps/web/.next/cache'
echo "ok architecture"
echo "ok users"
echo "ok runtimes"

[[ "$(run --network none "$control" bun apps/workflow-worker/dist/index.js)" == workflow-worker ]]
echo "ok worker"
bash scripts/test-runner-image.sh "$runner"
echo "ok runner"

docker network create --internal "$network" >/dev/null
docker run --platform linux/amd64 -d --name "$postgres" --network "$network" --network-alias db \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17 >/dev/null
for attempt in {1..30}; do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null
db_url=postgres://postgres@db:5432/postgres
auth=(-e "DATABASE_URL=$db_url" -e BETTER_AUTH_URL=http://localhost:3100 \
  -e BETTER_AUTH_SECRET=forge-container-smoke-fixture-only)
history() {
  docker exec "$postgres" psql -XAt -U postgres -c "$1"
}
migration_count() { history 'select count(*) from forge_migrations.__drizzle_migrations'; }
probe() {
  run --network "$network" -i "$control" bun run - "$@"
}

docker run --platform linux/amd64 -d --name "$api" --network "$network" --network-alias api \
  "${auth[@]}" "$control" >/dev/null
probe <<'BUN'
import assert from "node:assert/strict";
for (let i = 0; i < 30; i++) {
  const response = await fetch("http://api:3000/api/auth/get-session").catch(() => null);
  if (response) {
    assert.equal(response.status, 200);
    assert.equal(await response.json(), null);
    process.exit(0);
  }
  await Bun.sleep(1000);
}
throw new Error("API não respondeu");
BUN
echo "ok api-network"
[[ "$(history "select to_regclass('forge_migrations.__drizzle_migrations')")" == "" ]]
for attempt in 1 2; do
  [[ "$(run --network "$network" "${auth[@]}" "$control" bun packages/db/migrate.ts)" == "migration ok" ]]
  expected=$(run --network none "$control" bun -e 'console.log(require("./packages/db/migrations/meta/_journal.json").entries.length)')
  [[ "$expected" -gt 0 && "$(migration_count)" == "$expected" ]]
done
echo "ok migration"

probe <<'BUN'
import assert from "node:assert/strict";
const child = Bun.spawn(["bun", "apps/api/dist/index.js"], {
  env: { PATH: process.env.PATH, PORT: "0", DATABASE_URL: "postgres://postgres@db/postgres",
    BETTER_AUTH_URL: "http://localhost:3100", BETTER_AUTH_SECRET: "forge-container-smoke-fixture-only" },
  stdout: "pipe", stderr: "inherit",
});
try {
  const result = await Promise.race([
    child.stdout.getReader().read(), Bun.sleep(15000).then(() => { throw new Error("API não iniciou"); }),
  ]);
  assert.match(new TextDecoder().decode(result.value), /api listening http:\/\/127\.0\.0\.1:\d+/);
} finally {
  child.kill();
  await child.exited;
}
BUN
echo "ok api-local"
for invalid in BETTER_AUTH_SECRET= DATABASE_URL=invalid-sentinel; do
  status=0
  output=$(run --network "$network" "${auth[@]}" -e "$invalid" "$control" 2>&1) || status=$?
  [[ "$status" == 1 && "$output" == 'api startup failed' ]]
done
echo "ok api-config"

history "insert into forge.organizations(slug) values ('smoke')" >/dev/null
printf '%s' '{"email":"smoke@example.test","name":"Smoke","password":"test-only-pass123","organizationSlug":"smoke","role":"reader"}' |
  run -i --network "$network" "${auth[@]}" "$control" bun apps/api/dist/provision.js | grep -qx '{"status":"created"}'
docker run --platform linux/amd64 -d --name "$fixture" --network "$network" --network-alias fixture \
  "$control" bun -e '
    Bun.serve({hostname: "0.0.0.0", port: 3000, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/get-session") return Response.json({ alternate: true });
      if (url.pathname === "/api/organizations/smoke/projects") return new Response(null, { status: 404 });
      return Response.json({ method: request.method, path: url.pathname, query: url.search });
    }});
  ' >/dev/null
docker run --platform linux/amd64 -d --name "$web_a" --network "$network" --network-alias web-a \
  -e FORGE_API_URL=http://api:3000 "$web" >/dev/null
docker run --platform linux/amd64 -d --name "$web_b" --network "$network" --network-alias web-b \
  -e FORGE_API_URL=http://fixture:3000 "$web" >/dev/null
[[ "$(docker inspect --format '{{.Image}}' "$web_a")" == "$(docker inspect --format '{{.Image}}' "$web_b")" ]]

probe <<'BUN'
import assert from "node:assert/strict";
const a = "http://web-a:3100";
const b = "http://web-b:3100";
const get = (base, path, cookie) =>
  fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
for (const base of [a, b]) {
  let response;
  for (let i = 0; i < 30 && !response; i++) {
    response = await get(base, "/").catch(() => null);
    if (!response) await Bun.sleep(1000);
  }
  assert.equal(response?.status, 200);
  assert.match(await response.text(), /<html/);
}
console.log("ok web-page");
const session = "/api/auth/get-session";
assert.equal(await (await get(a, session)).json(), null);
assert.deepEqual(await (await get(b, session)).json(), { alternate: true });
assert.deepEqual(await (await get(b, "/api/test?limit=1&after=a%2Fb")).json(), {
  method: "GET", path: "/api/test", query: "?limit=1&after=a%2Fb",
});
const credentials = JSON.stringify({email:"smoke@example.test",password:"test-only-pass123"});
const post = (path, origin, body, cookie) => fetch(a + path, {
  method: "POST", redirect: "manual",
  headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body,
});
const origin = "http://localhost:3100";
const loginPath = "/api/auth/sign-in/email";
assert.equal((await post(loginPath, "http://invalid.example", credentials)).status, 403);
const login = await post(loginPath, origin, credentials);
assert.equal(login.status, 200);
const [cookie] = login.headers.getSetCookie().map((value) => value.split(";")[0]);
assert.match(cookie, /session_token=/);
assert.equal((await (await get(a, session, cookie)).json()).user.email, "smoke@example.test");
assert.equal((await get(a, "/smoke/projects")).status, 302);
assert.equal((await get(a, "/smoke/projects", cookie)).status, 200);
assert.equal((await get(b, "/smoke/projects", cookie)).status, 404);
console.log("ok web-runtime");
const logout = await post("/api/auth/sign-out", origin, "{}", cookie);
assert.equal(logout.status, 200);
assert(logout.headers.getSetCookie().some((value) => /session_token=;/.test(value)));
assert.equal(await (await get(a, session, cookie)).json(), null);
console.log("ok auth");
BUN

docker rm -f "$fixture" >/dev/null
probe <<'BUN'
import assert from "node:assert/strict";
const response = await fetch("http://web-b:3100/api/auth/get-session");
assert.equal(response.status, 502);
assert.deepEqual(await response.json(), { code: "UPSTREAM_UNAVAILABLE" });
BUN
echo "ok unavailable"
