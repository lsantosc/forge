#!/usr/bin/env bash
set -euo pipefail
revision=${1:?Informe o SHA completo do checkout}
shift
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$revision" ]] || { echo 'SHA de imagem inválido para a operação.' >&2; exit 1; }
if [[ $# -eq 0 ]]; then set -- control-plane web runner; fi
for image in "$@"; do
  case "$image" in
    control-plane) directory=apps/api ;;
    web|runner) directory=apps/"$image" ;;
    *) echo "Imagem desconhecida: $image" >&2; exit 1 ;;
  esac
  docker build --platform linux/amd64 --provenance=false \
    --label org.opencontainers.image.source=https://github.com/lsantosc/forge \
    --label "org.opencontainers.image.revision=$revision" \
    -f "$directory/Dockerfile" -t "forge-$image:$revision" .
done
