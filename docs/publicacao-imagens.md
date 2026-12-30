# Imagens Docker e publicação no GHCR

O [workflow CI](../.github/workflows/ci.yml) constrói e valida as imagens
`linux/amd64` em PRs e em pushes de `main`. Após a aprovação de todos os
jobs, a publicação em `main` promove as imagens que passaram por smoke e
Trivy no mesmo runner da [pipeline de imagens](../.github/workflows/images.yml).
A CI disponibiliza os relatórios e o manifesto. Os três pacotes são privados e recebem a tag SHA completa do commit.

| Pacote GHCR | Processo padrão | Comandos alternativos |
| --- | --- | --- |
| `ghcr.io/lsantosc/forge-control-plane` | `bun apps/api/dist/index.js` | `bun apps/workflow-worker/dist/index.js` e `bun packages/db/migrate.ts` |
| `ghcr.io/lsantosc/forge-web` | `bun apps/web/server.js` | |
| `ghcr.io/lsantosc/forge-runner` | `bun apps/runner/dist/index.js` | |

## Verificação local

Em um checkout limpo, com Docker e Trivy 0.70.0 disponíveis, execute:

```sh
sha=$(git rev-parse HEAD)
bash scripts/build-images.sh "$sha"
bash scripts/test-images.sh "$sha"
bash scripts/scan-images.sh "$sha" /tmp/forge-image-scan
```

O smoke inicia PostgreSQL 17 e os contêineres em uma rede descartável e
verifica startup, migrações, autenticação, troca de upstream e runner sem rede.
Rode `bash scripts/test-images.sh` sem argumentos para construir com
credenciais sintéticas e verificar o log, o histórico, os metadados e as
camadas finais. A CI também roda as suítes do workspace e de banco.
Os relatórios Trivy listam todos os achados. HIGH e CRITICAL corrigíveis,
além de erro do scanner, bloqueiam a publicação.

## Consumo e rollback

Baixe `forge-images-<sha>.json` nos artefatos da execução em `main`. O campo
`revision` identifica o commit e `images` lista as três referências
`tag` e `digest`. O resumo do job de publicação mostra as mesmas referências.
Em um host amd64, ajuste `sha` para o SHA do manifesto baixado e use credencial com acesso de leitura aos pacotes.
Carregue `GHCR_READ_TOKEN` a partir de um gerenciador de segredos.

```sh
printf '%s' "$GHCR_READ_TOKEN" | docker login ghcr.io --username "$GHCR_USER" --password-stdin
unset GHCR_READ_TOKEN
manifest="forge-images-${sha}.json"
docker pull "$(jq -er '.images["control-plane"].digest' "$manifest")"
docker pull "$(jq -er '.images.web.digest' "$manifest")"
docker pull "$(jq -er '.images.runner.digest' "$manifest")"
```

As referências têm formato `ghcr.io/lsantosc/forge-web@sha256:<digest>`.
Para rollback, use o manifesto anterior já validado e repita os pulls
pelos respectivos digests.

Execute as migrações explicitamente com DATABASE_URL e o comando alternativo
do control-plane. A API usa HOST=0.0.0.0 e PORT=3000 na imagem. Injete
DATABASE_URL, BETTER_AUTH_SECRET e BETTER_AUTH_URL em runtime. BETTER_AUTH_URL
é a origem pública da web. Inicie a web com FORGE_API_URL apontando para a
API na rede privada, por exemplo `http://api:3000`. A web escuta na porta 3100.
O worker hoje imprime `workflow-worker` e encerra. O runner verifica o
catálogo local, imprime `runner` e encerra.

## Reexecução e go-live

O workflow de `main` usa o GITHUB_TOKEN do repositório. Antes de publicar,
os três pacotes devem existir com visibilidade **Private** e permitir
leitura e escrita pelo repositório Forge em **Manage Actions access**.
Para provisionar um pacote ausente, publique apenas uma imagem vazia
`FROM scratch` com a tag `bootstrap`, usando uma credencial administrativa
temporária. Na configuração do pacote, confirme **Private**, adicione
`lsantosc/forge` com acesso de escrita e confirme que o acesso anônimo está
bloqueado. A CI verifica a visibilidade dos três pacotes antes do primeiro
push de uma imagem da aplicação.

Deixe o workflow como único gravador das tags SHA. Reexecute apenas revisões
que ainda pertençam ao histórico da `main` remota.

Uma falha no meio da publicação deixa os digests já confirmados no GHCR.
Reexecute a CI inteira para o mesmo commit. O job de imagens baixa, testa
e escaneia novamente as imagens das tags existentes, e constrói as faltantes.
O job de publicação verifica identidades e envia apenas as faltantes.
O manifesto completo é emitido depois da confirmação dos três digests.

### Go-live

Após o primeiro merge, registre a URL da execução de `main` em uma linha
`Run: https://github.com/lsantosc/forge/actions/runs/<id>`. Registre o manifesto,
a visibilidade de cada pacote e a evidência de pull autenticado por digest
e de recusa do pull anônimo com configuração Docker isolada. Libere o
consumo para LSAC-25 quando essas evidências estiverem disponíveis.
