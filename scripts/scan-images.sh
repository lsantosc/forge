#!/usr/bin/env bash
set -euo pipefail
revision=${1:?Informe o SHA completo das imagens}
directory=${2:?Informe o diretório de saída}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo 'SHA de imagem inválido para a operação.' >&2; exit 1; }
mkdir -p "$directory"
trivy --version
failed=0
for image in control-plane web runner; do
  ref="forge-$image:$revision"
  report="$directory/$image.json"
  rm -f "$report"
  if ! trivy image --ignorefile /dev/null --image-src docker --scanners vuln --format json --output "$report" "$ref"; then
    echo "Scan falhou: $ref" >&2
    failed=1
    continue
  fi
  if ! jq -es 'length == 1 and (.[0] | .SchemaVersion == 2 and
    (.Results | type == "array" and length > 0 and all(
      (.Target | type == "string" and length > 0) and
      (.Vulnerabilities | . == null or (type == "array" and all(
        (.VulnerabilityID | type == "string" and length > 0) and
        (.Severity | IN("UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL")) and
        (.FixedVersion | . == null or type == "string")
      )))
    )))' "$report" >/dev/null; then
    echo "Relatório Trivy incompleto: $ref" >&2
    failed=1
    continue
  fi
  echo "Relatório: $ref"
  jq -r '.Results[] | .Target as $target | (.Vulnerabilities // [])[] |
    [$target, .VulnerabilityID, .Severity, .PkgName, .InstalledVersion, (.FixedVersion // "")] | @tsv' "$report"
  if ! jq -e '[.Results[].Vulnerabilities[]? |
    select((.Severity == "HIGH" or .Severity == "CRITICAL") and ((.FixedVersion // "") | length > 0))] |
    length == 0' "$report" >/dev/null; then
    echo "Vulnerabilidade corrigível HIGH/CRITICAL: $ref" >&2
    failed=1
  fi
done
trivy --version
exit "$failed"
