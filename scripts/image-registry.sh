#!/usr/bin/env bash
set -euo pipefail
mode=${1:?Informe prepare ou publish}
revision=${2:?Informe o SHA completo}
[[ "$mode" == prepare || "$mode" == publish ]] || exit 1
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$revision" ]] || { echo 'SHA de imagem inválido para a operação.' >&2; exit 1; }
: "${GH_TOKEN:?GITHUB_TOKEN obrigatório}"
source=https://github.com/lsantosc/forge
registry=ghcr.io/lsantosc
images=(control-plane web runner)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export DOCKER_CONFIG="$work/docker"
anonymous="$work/anonymous"
mkdir -p "$DOCKER_CONFIG" "$anonymous"
printf '%s\n' '{"auths":{"ghcr.io":{}}}' >"$DOCKER_CONFIG/config.json"
cp "$DOCKER_CONFIG/config.json" "$anonymous/config.json"
actor=${GITHUB_ACTOR:-lsantosc}
printf 'machine ghcr.io login %s password %s\n' "$actor" "$GH_TOKEN" >"$work/netrc"
manifest="forge-images-$revision.json"
if [[ "$mode" == publish ]]; then rm -f "$manifest"; fi

fail() {
  echo "$*" >&2
  exit 1
}

# Read status separately. An unavailable or unauthorized registry is never a missing tag.
package_private() {
  local name=$1 status
  gh api --include "/users/lsantosc/packages/container/forge-$name" >"$work/package" 2>/dev/null || true
  read -r _ status _ <"$work/package" || fail "Sem resposta de metadados para forge-$name."
  case "$status" in
    200)
      awk '{ sub(/\r$/, "") } body { print } /^$/ { body = 1 }' "$work/package" |
        jq -e --arg name "forge-$name" '.name == $name and .visibility == "private"' >/dev/null ||
        fail "Pacote forge-$name não está privado. Corrija visibilidade e acesso antes de publicar."
      ;;
    404)
      awk '{ sub(/\r$/, "") } body { print } /^$/ { body = 1 }' "$work/package" |
        jq -e '.message == "Package not found."' >/dev/null ||
        fail "A ausência do pacote forge-$name não foi confirmada."
      return 1
      ;;
    *) fail "Metadados indisponíveis para forge-$name (HTTP $status). Confira o acesso da Actions." ;;
  esac
}

versions_digest() {
  local name=$1
  # A successful authorized list with no matching tag is the absence signal for an existing package.
  gh api --paginate --slurp "/users/lsantosc/packages/container/forge-$name/versions?per_page=100" 2>/dev/null |
    jq -er --arg revision "$revision" '
      if type != "array" or length == 0 or any(.[]; type != "array") or
        any(.[][]; (.metadata.container.tags | type) != "array") then error("invalid package versions") else
        [.[][] | select(.metadata.container.tags | index($revision)) | .name] |
        if length == 0 then "" elif length == 1 and (.[0] | test("^sha256:[a-f0-9]{64}$"))
        then .[0] else error("invalid or repeated tag digest") end
      end'
}

confirm_missing_package() {
  local name=$1 code scope
  scope="repository:lsantosc/forge-$name"
  # GitHub can hide inaccessible packages behind a 404. Require a registry-level absence signal.
  code=$(curl -sS --max-time 30 --output /dev/null --write-out '%{http_code}' \
    "https://ghcr.io/token?service=ghcr.io&scope=$scope:pull") ||
    fail "Não foi possível verificar o acesso anônimo a forge-$name."
  [[ "$code" == 403 ]] || fail "Acesso/visibilidade incertos para forge-$name (HTTP $code)."

  curl -fsS --max-time 30 --netrc-file "$work/netrc" \
    "https://ghcr.io/token?service=ghcr.io&scope=$scope:pull,push" >"$work/token" ||
    fail "GHCR recusou o acesso autorizado a forge-$name."
  jq -er '.token | select(type == "string" and test("^[A-Za-z0-9._~+=/-]+$")) |
    "Authorization: Bearer " + .' "$work/token" >"$work/authorization" ||
    fail "GHCR não retornou credencial válida para forge-$name."
  code=$(curl -sS --max-time 30 --header "@$work/authorization" --output "$work/registry" \
    --write-out '%{http_code}' "https://ghcr.io/v2/lsantosc/forge-$name/tags/list?n=1") ||
    fail "GHCR não confirmou a ausência de forge-$name."
  [[ "$code" == 404 ]] && jq -e '.errors | type == "array" and length > 0 and all(.code == "NAME_UNKNOWN")' \
    "$work/registry" >/dev/null ||
    fail "GHCR não confirmou a ausência de forge-$name (HTTP $code). Confira o acesso da Actions."
}

tag_digest() {
  local name=$1
  if package_private "$name"; then
    versions_digest "$name"
  else
    confirm_missing_package "$name"
    printf '\n'
  fi
}

image_id() {
  local ref=$1
  docker image inspect "$ref" | jq -er --arg revision "$revision" --arg source "$source" '
    .[0] | select(.Os == "linux" and .Architecture == "amd64" and
      .Config.Labels["org.opencontainers.image.source"] == $source and
      .Config.Labels["org.opencontainers.image.revision"] == $revision) |
    .Id | select(test("^sha256:[a-f0-9]{64}$"))' ||
    fail "ID, plataforma ou metadados OCI inválidos para $ref."
}

pull_verified() {
  local name=$1 digest=$2 repository tag pinned pulled tag_id pinned_id
  repository="$registry/forge-$name"
  tag="$repository:$revision"
  pinned="$repository@$digest"
  pulled=$(docker pull --platform linux/amd64 "$tag") || fail "Pull da tag falhou para $tag."
  [[ "$(sed -n 's/^Digest: //p' <<<"$pulled")" == "$digest" ]] ||
    fail "A tag $tag não resolveu para $digest."
  docker pull --platform linux/amd64 "$pinned" >&2 || fail "Pull por digest falhou para $pinned."
  tag_id=$(image_id "$tag")
  pinned_id=$(image_id "$pinned")
  [[ "$tag_id" == "$pinned_id" ]] || fail "Identidade divergente entre $tag e $pinned."
}

printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$actor" --password-stdin >/dev/null
# Preflight the full set before building or pushing any missing image.
digests=()
for name in "${images[@]}"; do
  digest=$(tag_digest "$name") || fail "Não foi possível verificar a tag forge-$name:$revision."
  digests+=("$digest")
  if [[ -n "$digest" ]]; then
    pull_verified "$name" "$digest"
    if [[ "$mode" == publish ]]; then
      tested_id=$(image_id "forge-$name:$revision")
      [[ "$tested_id" == "$(image_id "$registry/forge-$name@$digest")" ]] ||
        fail "A tag existente de forge-$name diverge da imagem testada."
    fi
  fi
done

if [[ "$mode" == prepare ]]; then
  for i in "${!images[@]}"; do
    name=${images[i]}
    digest=${digests[i]}
    if [[ -n "$digest" ]]; then
      docker tag "$registry/forge-$name@$digest" "forge-$name:$revision"
    else
      bash scripts/build-images.sh "$revision" "$name"
    fi
  done
  exit
fi

# Validate all three loaded images before the first push.
for name in "${images[@]}"; do image_id "forge-$name:$revision" >/dev/null; done
entries="$work/entries"
for i in "${!images[@]}"; do
  name=${images[i]}
  digest=${digests[i]}
  repository="$registry/forge-$name"
  tag="$repository:$revision"
  tested_id=$(image_id "forge-$name:$revision")
  if [[ -z "$digest" ]]; then
    # Check again immediately before the only write to this tag.
    observed=$(tag_digest "$name") || fail "Não foi possível reverificar $tag antes do push."
    [[ -z "$observed" ]] || fail "A tag $tag apareceu durante a promoção. Reexecute a CI."
    docker tag "$tested_id" "$tag"
    docker push --platform linux/amd64 "$tag" | tee "$work/push"
    digest=$(sed -nE 's/^.* digest: (sha256:[a-f0-9]{64}) size: [0-9]+$/\1/p' "$work/push")
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "GHCR não informou digest válido para $tag."
    # Package metadata is served separately from the registry and can lag a successful push.
    for attempt in {1..10}; do
      remote=
      if package_private "$name"; then
        remote=$(versions_digest "$name") || fail "Falha ao verificar $tag após o push."
      fi
      [[ "$remote" == "$digest" ]] && break
      [[ -z "$remote" ]] || fail "O digest registrado de $tag diverge do push."
      sleep 3
    done
    [[ "$remote" == "$digest" ]] || fail "GHCR ainda não registrou $tag."
    pull_verified "$name" "$digest"
  fi
  pinned="$repository@$digest"
  [[ "$tested_id" == "$(image_id "$pinned")" ]] || fail "Identidade publicada diverge para $tag."
  if docker --config "$anonymous" pull --platform linux/amd64 "$pinned" >"$work/anonymous-log" 2>&1; then
    fail "Pull anônimo permitido para $pinned."
  fi
  grep -Eiq 'denied|unauthorized|403|401' "$work/anonymous-log" ||
    fail "O teste de pull anônimo foi inconclusivo para $pinned."
  jq -nc --arg name "$name" --arg tag "$tag" --arg digest "$pinned" \
    '{key:$name,value:{tag:$tag,digest:$digest}}' >>"$entries"
done

jq -s --arg revision "$revision" '{revision:$revision,platform:"linux/amd64",images:from_entries}' \
  "$entries" >"$work/manifest"
mv "$work/manifest" "$manifest"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo '### Imagens privadas verificadas no GHCR'
    jq -r '.images[] | "- `\(.tag)` → `\(.digest)`"' "$manifest"
  } >>"$GITHUB_STEP_SUMMARY"
fi
