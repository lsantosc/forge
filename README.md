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
