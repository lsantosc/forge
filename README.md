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

### Codex App Server no runner (LSAC-30)

Use Bun 1.4.0 e o pacote **completo** do Codex CLI 0.173.0 no PATH.
O binário isolado pode abrir conversas e falhar ao executar ferramentas.
A prova real cobre Linux arm64. Somente nessa plataforma o registry anuncia
`approval`, `interrupt` e `resume`. A entrada padrão do runner continua sem
iniciar sessões nem consumir cota.

Crie um perfil individual de teste, fora do Git e separado do workspace.
Use uma conta autorizada, sem MCP, hooks ou configuração compartilhada.
O login acontece fora do runner. Proteja o arquivo de credenciais e o
histórico nativo com permissões de proprietário.

```sh
mkdir -m 700 "$HOME/.codex-forge-spike"
CODEX_HOME="$HOME/.codex-forge-spike" codex -c 'cli_auth_credentials_store="file"' login
```

Em código do runner, use um registry por contexto de execução confiável.
O chamador seleciona o workspace e o perfil da identidade, verifica o vínculo
vigente da organização e só encaminha decisões de admin ou operator.

```ts
registerCodex(registry, { cwd, home });
const adapter = registry.resolve("codex", ["approval", "interrupt"]);
const session = await adapter.open();
try {
  for await (const event of session.prompt(prompt)) {
    if (event.type === "approval_requested") {
      const decision = await requestAuthorizedDecision(event);
      await session.respond!(event.requestId, decision);
    }
    // Encaminhe eventos ao consumidor autorizado sem registrar o conteúdo.
  }
} finally {
  await session.dispose();
}
```

Cada sessão usa um grupo de processos e uma thread, em leitura com aprovação
sob demanda. Cada `accept` ou `decline` vale para um único pedido.
`tool_started` e `tool_completed` identificam a ferramenta e o item.
O término informa `completed`, `failed` ou `declined`. O fluxo do turno
termina com `completed`, `cancelled` ou `failed` com código estável.
Respostas RPC têm prazo de 120 s. A decisão humana pode demorar mais.
Após 3 s sem confirmação de interrupção, o runner encerra o grupo com
SIGTERM e, após outros 3 s, SIGKILL. Investigue `cleanup_failed` antes de
reutilizar o workspace. No Linux, o runner consulta /proc antes de encerrar a árvore para alcançar
também filhos que mudaram de grupo. Use isolamento externo por etapa para
conter processos que já perderam o vínculo com o pai antes da inspeção.

Para continuar após dispose, resolva o mesmo adapter exigindo `resume` e
chame `resume(sessionId)` na mesma instância. O histórico persiste no perfil,
o vínculo de IDs fica em memória. Em `unsupported_capability` ou
`session_not_found`, informe a indisponibilidade e espere uma escolha explícita
de `open()` com novo contexto. Trate `auth_required` e `timeout` como
provas inconclusivas. Não tente login durante uma etapa.

#### Reproduzir a validação

Na raiz, com dependências instaladas, rode sem credenciais:

```sh
bun run build
bun run lint
bun test ./apps/runner/codex.test.ts
```

O teste local usa um servidor simulado, incluindo patches, solicitações
simultâneas e filho resistente a SIGTERM. A prova seguinte **consome cota**
e requer Docker Linux, uma conta de teste e o perfil acima. O container
recebe auth.json pela entrada padrão e mantém a cópia e a fixture em tmpfs.
A prova recusa a criação de negado.txt e aceita apenas o comando literal
`printf forge-30 > permitido.txt` ou seu invólucro de shell previsto.

```sh
docker build -t forge-lsac30-check - < apps/runner/testing/Dockerfile
FORGE_TEST_CODEX_HOME="$HOME/.codex-forge-spike" bun apps/runner/testing/linux.ts
```

Saída 0 exige open, prompt, decline, accept, interrupt e resume com
`ok`. Saída 2 indica variável de perfil ausente. Falhas de cenário saem com
1 e o código sanitizado. O Docker remove o container ao sair. Para encerrar
o acesso do perfil local, rode
`CODEX_HOME="$HOME/.codex-forge-spike" codex -c 'cli_auth_credentials_store="file"' logout`.
