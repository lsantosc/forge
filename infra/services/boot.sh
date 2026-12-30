# Run on the controller after preparing the VPS. Never replace a running accessory.
set -eu
cd "$(dirname "$0")"
: "${FORGE_HOST:?tailnet IP required}" "${FORGE_ADMIN:?SSH admin required}"
kamal config -c deploy.yml --version "$(git rev-parse HEAD)" >/dev/null
host() {
  ssh -o StrictHostKeyChecking=yes -o BatchMode=yes "$FORGE_ADMIN@$FORGE_HOST" \
    "cd /opt/forge/infra/services && test \"\$(git rev-parse HEAD)\" = $(git rev-parse HEAD) && sudo -n python3 services.py $1"
}
boot() {
  kamal accessory boot "$1" -c deploy.yml
}
case "${1:-}" in
  data)
    host prepare
    boot postgres
    boot redis
    ;;
  temporal)
    host verify
    boot temporal
    ;;
  *) echo 'usage: bash boot.sh data|temporal' >&2; exit 2 ;;
esac
