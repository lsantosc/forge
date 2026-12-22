# Forge

Monorepo TypeScript com Bun 1.4.0 e Turborepo. Instale essa versão do Bun
(com mise, execute `mise install` na raiz). Confira com `bun --version`.

## Verificação local

Na raiz de um clone limpo, execute na ordem abaixo.

```sh
bun install --frozen-lockfile
bun run build
bun run lint
bun run test
```

Cada comando retorna 0 em caso de sucesso. Em caso de falha, consulte o
arquivo e a tarefa no log. Se o manifesto mudou intencionalmente, rode
`bun install` e revise o diff de `bun.lock` antes de versioná-lo. O postinstall compara as dependências de cada
workspace com o lockfile, inclusive quando outro pacote já usa a mesma versão.

O build compila primeiro os contratos Zod de `packages/contracts` e usa
a configuração strict de `packages/tsconfig`. O lint usa Biome nos fontes.
Use `bun run test` para compilar e testar os workspaces, incluindo as
entradas compiladas. O comando direto `bun test` faz outra descoberta
de arquivos e pode incluir experimentos.

Cada app em `apps/` imprime seu identificador e encerra. Após o build,
`bun apps/api/dist/index.js` imprime `api`. As outras entradas são
`web`, `cli`, `workflow-worker` e `runner`. Nenhuma precisa de Docker,
credenciais ou serviços ativos. O [experimento da LSAC-17](experiments/codex-app-server/README.md)
tem instalação e testes independentes.

## Pull requests

O job `CI / workspace` executa a sequência acima em Ubuntu 24.04 ao abrir,
reabrir ou atualizar um PR. A primeira falha interrompe o job. No PR, liste
os commits por finalidade e registre os comandos e resultados sem credenciais.
