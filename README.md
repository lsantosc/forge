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

## Adapters do runner

Em testes de `apps/runner`, registre o fake local e peça somente os recursos
necessários. O registry compara IDs exatos e rejeita requisitos ausentes com
`unsupported_capability` antes de abrir uma sessão.

```ts
import { AgentRegistry } from "./registry.js";
import { FakeAgentAdapter } from "./testing/fake.js";

const registry = new AgentRegistry();
registry.register(new FakeAgentAdapter());
const adapter = registry.resolve("fake", ["approval"]);
const session = await adapter.open();
try {
  for await (const event of session.prompt("approval")) {
    if (event.type === "approval_requested") {
      await session.respond!(event.requestId, "decline");
    }
    console.log(event.type);
  }
} finally {
  await session.dispose();
}
```

O fake em memória produz dois fragmentos e `completed` por padrão.
`failure` produz um fragmento e `failed`. `approval` aguarda `accept` ou
`decline` antes de continuar. Apenas a aceitação registra a ação simulada.
O turno começa na primeira leitura do stream. Outro turno simultâneo na
mesma sessão falha com `session_busy`. Com `interrupt`, a interrupção
termina o stream com `cancelled`. Com `resume`, use
`adapter.resume!(session.id)` após dispose na mesma instância para recuperar
o histórico concluído. O build verifica os tipos dos testes sem distribuir o
fake. Nenhuma dessas capacidades atesta suporte real do Codex.
