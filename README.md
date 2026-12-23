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

## Banco do Forge

O pacote `@forge/db` define o esquema `forge` no PostgreSQL 17. O Drizzle
registra migrações em `forge_migrations.__drizzle_migrations`. Reserve
os dois esquemas para o Forge. Use um banco próprio, separado do Temporal.
Injete URLs PostgreSQL pelo ambiente local ou pelo gerenciador de segredos.
Não as imprima, passe como argumentos ou inclua em commits e artefatos.

- Para instalar, configure `DATABASE_URL` com permissão de criar esquemas
  e execute `bun run db:migrate` na raiz, uma instância por vez. Retorna
  0 e `migration ok` mesmo se não há SQL pendente. Falhas retornam 1 e
  `migration failed config` (variável ausente) ou `migration failed apply`
  (conexão ou SQL). Verifique destino, permissões e migração antes de repetir.
- Para testar, configure somente `TEST_DATABASE_URL` apontando a um servidor
  local descartável, por TCP, com usuário explícito e privilégio CREATEDB.
  Inclua host e porta, sem parâmetros de conexão. Tenha `pg_dump` e
  `pg_restore` 17 ou posterior no PATH. Execute `bun run test:db`.
  A suíte cria bancos temporários com prefixo forge_test_, verifica a
  instalação, a recuperação e as restrições e remove os bancos que criou.
  Confira o resumo e código 0. Código 1 identifica falha de configuração ou
  caso de teste. No PR o job database executa essa suíte sem cache, separado
  do job workspace. O fluxo local anterior continua sem PostgreSQL.
- Para evoluir o esquema, altere `packages/db/schema.ts`, rode
  `bun run --cwd packages/db generate`, revise SQL e metadados em
  `packages/db/migrations` e versione ambos. Preserve migrações aplicadas.

Cada organização tem slug único. Projetos e URLs canônicas de repositório
são únicos por organização. Use slugs minúsculos e URLs HTTPS sem autenticação,
query, fragmento, barra final ou sufixo .git. Uma tarefa pertence a um projeto.
O run exige um repositório desse projeto. Cada etapa admite várias sessões e
um lease. Eventos têm sequência única por sessão. A referência de credencial
é um UUID opaco. Nunca persista o segredo. FKs bloqueiam exclusão com vínculos.
Cada consulta ainda deve filtrar a organização autorizada. As FKs não
implementam RBAC, renovação de leases ou validação do fencing na publicação.

### Reversão da primeira migração

1. Suspenda escritas. Registre esquemas, contagens, dados sentinela e histórico
   de migrações, inclusive se ausente. Use configuração libpq protegida
   (`PGSERVICE` e arquivo de senha privado). Em diretório seguro fora do Git,
   execute `pg_dump -Fc -f antes.dump`. Proteja o backup como dado sensível.
2. Restaure em banco vazio separado com os mesmos papéis. Selecione o serviço
   de destino, confira `psql -c 'select current_database()'` e execute
   `pg_restore --exit-on-error -d "$PGDATABASE" antes.dump`, com PGDATABASE
   definido para o banco novo. Compare com o inventário, incluindo o histórico.
3. Ensaie a migração em outra cópia restaurada. Uma falha de SQL reverte
   as tabelas da transação, mas o controle vazio pode permanecer. Para voltar
   ao estado exato use a restauração intacta. Nunca faça DROP em banco compartilhado.
4. Se houve escritas posteriores, mantenha o tráfego suspenso até reconciliar
   os dados e validar o destino. Volte à versão anterior da aplicação, troque
   a conexão para a restauração conferida, valide a leitura sentinela e só
   então reabra escritas. Preserve a origem até concluir a conferência.

## Workspace Git local (LSAC-33)

Use `LocalSandboxProvider` em `apps/runner/sandbox.ts` apenas em um host POSIX
com Git moderno e código confiável. O isolamento é de arquivos e metadados
Git. Comandos executam com as permissões do runner e podem acessar o host
e a rede. Não execute comandos de usuários ou agentes sem a contenção da
LSAC-34. A entrada padrão do runner continua sem provisionar recursos.

Configure uma raiz absoluta canônica em um diretório pai privado existente.
O provider cria a raiz com modo 0700 se necessário. O operador define a
lista de URLs HTTPS canônicas exatas sem credenciais e autoriza a execução
local. O chamador deve validar o vínculo entre organização, run, etapa e
repo antes de construir o pedido. Use UUIDs e um novo attemptId por tentativa.
Informe o SHA completo minúsculo de um commit disponível no clone.

Exemplo em um módulo de `apps/runner`, com IDs e base do orquestrador:

```ts
import { LocalSandboxProvider } from "./sandbox.js";

const provider = new LocalSandboxProvider({
  root: "/srv/forge/workspaces",
  trusted: true,
  origins: ["https://git.example/team/repo"],
});
const { handle, branch } = await provider.provision({
  organizationId, runId, stepId, repositoryId, attemptId, baseSha,
  canonicalUrl: "https://git.example/team/repo",
});
try {
  const { exitCode } = await provider.exec(handle, ["git", "diff", "--quiet"]);
  const snapshot = await provider.checkpoint(handle);
  console.log(branch, exitCode, snapshot.dirty);
} finally {
  await provider.destroy(handle);
}
```

Por padrão cada tentativa recebe um clone em `work/<attemptId>/checkout`.
Para um worktree ligado a um clone privado da própria tentativa, combine
`allowWorktree: true` na configuração com `mode: "worktree"` no pedido.
A branch inicial é `forge/<stepId>/<attemptId>`. O manifesto v1 em
`audit/<organizationId>/<attemptId>.json` (0600) conserva IDs, SHA e branch
após destroy. Proteja esse diretório. Ainda não há expiração automática.
Repetir um ID reservado retorna `attempt_exists`.

O handle vale apenas na instância que o emitiu. Aguarde uma operação por
vez (`workspace_busy`). Exec recebe argv diretamente, descarta os dois fluxos
de saída e retorna o código de saída. O checkpoint em memória contém
`baseSha`, `headSha`, `branch` (null em HEAD destacado) e `dirty`. Não salva
arquivos. Em `cleanup_failed`, repita destroy com o handle do erro após
corrigir as permissões. Em `unsafe_path`, inspecione a identidade dos diretórios
antes de repetir. O provider não recupera handles após reinício.

Após o build, rode `bun test ./apps/runner/sandbox.test.ts` como usuário
sem privilégios. Os testes usam Git real com transporte substituído por
uma origem temporária, sem conexão externa.
