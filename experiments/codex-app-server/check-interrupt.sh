#!/bin/sh
# Use a disposable HOME and signal only this invocation after Compose is healthy.
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
bun=$(command -v bun)
BUN_BIN=$("$bun" -e 'console.log(process.execPath)')
mkdir "$root/bin"
export SPIKE_HOME="$HOME"
export SPIKE_VERSION="$(codex --version)"
cat > "$root/bin/codex" <<'VERSION'
#!/bin/sh
[ "$1" = --version ] || exit 1
echo "$SPIKE_VERSION"
VERSION
chmod +x "$root/bin/codex"
export SPIKE_DOCKER="$(command -v docker)"
export SPIKE_ROOT="$root"
cat > "$root/bin/docker" <<'WRAPPER'
#!/bin/sh
set -eu
HOME="$SPIKE_HOME" "$SPIKE_DOCKER" "$@"
if [ "$1" = compose ] && [ "${4:-}" = up ]; then
  echo "$3" > "$SPIKE_ROOT/project"
  kill -INT "$PPID"
fi
WRAPPER
chmod +x "$root/bin/docker"
HOME="$root" PATH="$root/bin:$PATH" "$BUN_BIN" index.ts > "$root/output" && exit 1
test -f "$root/project" || cat "$root/output"
project=$(cat "$root/project")
grep -q '"motivo":"cancelled"' "$root/output"
grep -q '"prova":"C17","resultado":"ok"' "$root/output"
filter="label=com.docker.compose.project=$project"
containers=$(docker ps -aq --filter "$filter")
volumes=$(docker volume ls -q --filter "$filter")
test -z "$containers$volumes"
echo "C17 SIGINT ok"
