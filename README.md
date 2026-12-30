# Forge

Monorepo TypeScript com Bun 1.4.0 e Nx. Execute `mise install` na raiz para instalar
Bun e Node 24.24.0 LTS. Confira com `bun --version` e `node --version`.
Node executa apenas o CLI local do Nx. Os pacotes continuam usando Bun.

## Verificação local

Na raiz de um clone limpo, execute na ordem abaixo.

```sh
bun install --frozen-lockfile
bun run build
bun run lint
(cd apps/web && bun run playwright install chromium)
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

A API requer configuração e banco conforme descrito abaixo. As entradas
`web`, `workflow-worker` e `runner` imprimem seu identificador e encerram. A
entrada `forge` configura uma sessão local e chama a API; seus comandos exigem
um endpoint alcançável e autenticação. A CLI não requer serviços locais. O
[experimento da LSAC-17](experiments/codex-app-server/README.md)
tem instalação e testes independentes.

## Pull requests

Em Ubuntu 24.04, `CI / workspace` executa lint e o teste do lock em todo PR.
O Nx compara a base do PR com o merge em HEAD e executa build e testes dos
projetos afetados na mesma máquina, incluindo consumidores. Sem histórico
suficiente, executa todos. Os jobs de PostgreSQL e imagem continuam separados.

Para validar as regras de seleção e cache do grafo após mudanças na configuração,
execute `bun test ./tests/nx.test.ts` na raiz.

Para investigar localmente, use `bun run nx show projects`,
`bun run nx show project @forge/api --json` ou `bun run nx run @forge/api:build`.
Para reproduzir a seleção, use `bun run nx affected -t build test --base=origin/main --head=HEAD`.
Builds com saída em dist usam cache local em .nx. O build Next e os testes
sempre executam quando selecionados. Use `--skipNxCache` para recompilar.
No PR, liste os commits por finalidade e registre os comandos e resultados sem credenciais.

Consulte o [runbook de imagens](docs/publicacao-imagens.md) para construir,
testar e baixar as três imagens privadas por digest. A publicação roda no
[workflow CI](.github/workflows/ci.yml) em pushes de `main`.

## CLI Forge (LSAC-22)

Compile com `bun run build` e use `bun apps/cli/dist/forge.js` ou o binário
`forge` do workspace. Envie as credenciais de `init` pelo stdin para que a senha
não apareça nos argumentos do processo:

```sh
printf '%s' '{"email":"user@example.org","password":"..."}' \
  | bun apps/cli/dist/forge.js init --endpoint https://forge.example.org --org acme
```

`init` aceita HTTPS ou HTTP em loopback para desenvolvimento local. A sessão
fica em `~/.config/forge/session.json`, com permissões privadas. Os comandos
seguintes são `run PROJECT_ID TASK_ID`, `status RUN_ID`, `logs RUN_ID`,
`approve RUN_ID APPROVAL_ID` e `cancel RUN_ID`; `--json` seleciona uma resposta
JSON. As rotas de run do contrato LSAC-22 ainda não existem na API; essas
operações retornam `unavailable` até a entrega das rotas pela API.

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

O pacote `@forge/db` define os esquemas `forge` e `auth` no PostgreSQL 17. O Drizzle
registra migrações em `forge_migrations.__drizzle_migrations`. Reserve
os três esquemas para o Forge. Use um banco próprio, separado do Temporal.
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

## Autenticação e autorização

Use PostgreSQL 17. Após o build e as migrações, injete `DATABASE_URL`,
`BETTER_AUTH_URL` (origem pública HTTPS sem barra final) e `BETTER_AUTH_SECRET`
(segredo aleatório de pelo menos 32 caracteres, estável entre reinícios).
HTTP é aceito apenas para desenvolvimento em loopback. Execute
`bun run --cwd apps/api start`. O processo escuta em 127.0.0.1, porta
`PORT` ou 3000. Publique na mesma origem via proxy TLS local. Preserve
o cabeçalho Origin e não registre corpos, cookies ou credenciais no proxy.
Cada processo limita por endereço do par TCP e rota, com 10 tentativas
de login e 100 chamadas de cada outra rota em 60 segundos. Clientes atrás
do mesmo proxy compartilham essa cota. O excesso retorna 429.

### Provisionamento no host

Crie a organização previamente. Entregue um objeto JSON por stdin a
`bun run --silent --cwd apps/api provision`, sem flags, a partir de um
gerenciador de segredos. Para uma conta nova inclua `name`, `email`,
`password` (8 a 128 caracteres), `organizationSlug` e `role`.
Para vincular uma conta existente, envie apenas os três campos abaixo.

```json
{"email":"membro@example.org","organizationSlug":"equipe","role":"reader"}
```

## Artefatos privados (LSAC-36)

Configure `ARTIFACTS_BUCKET`, `AWS_REGION` e credenciais AWS pelo provider
padrão do SDK. `S3_ENDPOINT` permite apontar para um serviço compatível com
S3 em desenvolvimento e testes. O bucket deve negar acesso público; a API
emite somente URLs GET assinadas com validade máxima de 5 minutos e limitada
ao prazo de retenção de 30 dias. A tabela `forge.artifacts` preserva a
identidade e o SHA-256 dos bytes sanitizados. Rollback de migração não remove
objetos.

Execute `bun run artifacts:cleanup` periodicamente no host configurado. A
saída JSON informa `removed` e `failed`; falha parcial retorna código 1 e
mantém as linhas expiradas para nova tentativa.

A saída JSON traz `status` igual a `created` ou `unchanged` (saída 0).
Erros trazem `code` em stderr. Entrada inválida, organização ausente e
conflito de papel retornam 2 (`invalid_input`, `organization_not_found`,
`role_conflict`). Falha transacional retorna 1 (`provision_failed`).
O comando não altera papéis ou senhas de contas existentes. O cadastro
público está fechado.

### Sessão HTTP

Exemplo no cliente da mesma origem, com credenciais recebidas em memória.
Não imprima as respostas de autenticação.

```js
async function verificarSessao(email, password) {
  const post = (rota, dados) => fetch("/api/auth/" + rota, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(dados),
  })
  const login = await post("sign-in/email", { email, password })
  if (!login.ok) throw Error(String(login.status))
  try {
    const resposta = await fetch("/api/auth/get-session")
    if (!resposta.ok) throw Error(String(resposta.status))
    return (await resposta.json())?.user.id
  } finally {
    const saida = await post("sign-out", {})
    if (!saida.ok) throw Error(String(saida.status))
  }
}
```

POST exige Origin igual a BETTER_AUTH_URL (403 se divergente). Login
inválido retorna 401. O cookie HttpOnly usa SameSite=Lax e Secure em HTTPS.
Sem sessão válida, get-session responde 200 com `null`.

Para operações de tenant em `/api/organizations/:slug/…`, passe a ação fixa
da rota a `authorize` e use o contexto entregue ao handler. A API verifica o
vínculo em cada transação. Reader pode ler, operator também executa e aprova,
admin também administra. A API retorna 401 sem sessão, 404 para vínculo
ou recurso ausente no tenant e 403 para ação negada. Somente a suíte
`bun run test:db` monta as rotas de prova.

### Reconciliação de vínculos e reversão

Suspenda escritas e ensaie em cópia restaurada. A migração 0001 cria
as tabelas de login antes da FK de 0002. Se `bun run db:migrate` retornar
1 com `migration failed orphan_memberships`, mantenha a API desligada.
Em sessão administrativa protegida, localize os vínculos pendentes.

```sql
SELECT m.organization_id, m.user_id, m.role
FROM forge.memberships m
LEFT JOIN auth."user" u ON u.id = m.user_id
WHERE u.id IS NULL;
```

Confirme cada correspondência com o responsável pela organização. Para
conta nova, provisione o mesmo papel na organização e confira o novo ID.
Em transação, bloqueie os vínculos envolvidos e transfira a referência
legada para o ID verificado. Se o par já existe, confirme o papel e arquive
o mapeamento antes de consolidar a duplicata. Em caso de conflito, interrompa
e peça a decisão do responsável. Nunca associe por semelhança de nome.
Confira a consulta vazia, repita a migração e valide os papéis antes de liberar.

Para reverter a API, preserve contas e vínculos. Se o escritor anterior
exigir IDs externos, suspenda escritas e aplique uma migração compensatória
versionada com `ALTER TABLE forge.memberships DROP CONSTRAINT memberships_user_id_user_id_fk`.
Revalide os IDs e reaplique a FK em nova migração ao avançar. Não edite
o histórico de migrações. Para retorno integral, use o procedimento de
restauração acima.

### Projetos, repositórios e tarefas

Com PostgreSQL 17, execute `bun install --frozen-lockfile`, `bun run build` e
`bun run db:migrate` antes de iniciar a API. A migration `0003_catalog`
preserva IDs e deixa título e descrição das tarefas existentes em null.
A configuração de sessão e banco continua a mesma. Para reverter a aplicação,
preserve as colunas e tabelas novas até exportar os dados e completar 24 horas
desde o último POST com chave.

Consulte o [OpenAPI 3.1](apps/api/openapi.json) para formatos, papéis e erros.
Após alterar os contratos Zod, rode `bun run build && bun apps/api/dist/openapi.js`
na raiz e versione o JSON. `bun run test:db` confere o documento contra o
gerador e exercita a API com PostgreSQL temporário.

Um admin pode executar este exemplo em uma página autenticada da mesma origem.
Troque `acme` pela organização desejada. Em clientes HTTP externos, envie o
cookie da sessão e o cabeçalho `Origin` igual a `BETTER_AUTH_URL` nas escritas.

```js
const base = "/api/organizations/acme"
async function enviar(method, path, data, key) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(key && { "Idempotency-Key": key }),
    },
    body: JSON.stringify(data),
  })
  if (res.status === 204) return
  const body = await res.json()
  if (!res.ok) throw new Error(body.code)
  return body
}
const chave = crypto.randomUUID()
const projeto = await enviar("POST", "/projects", { slug: "loja" }, chave)
const repo = await enviar("POST", "/repositories", {
  canonicalUrl: "https://git.example.org/acme/loja",
})
const path = "/projects/" + projeto.id
await enviar("PUT", path + "/repositories/" + repo.id)
await enviar("PUT", path + "/configuration", { defaultRepositoryId: repo.id })
await enviar("POST", path + "/tasks", { key: "L-1", title: "Revisar checkout" })
```

- Todos os membros leem. Admin mantém projetos, repos e configuração.
  Operator também cria e edita tarefas. Só admin exclui. PATCH preserva
  campos omitidos. Use null para limpar título ou descrição.
- GET nas coleções devolve `{items,nextCursor}` por UUID crescente.
  Use `?limit=20` (1 a 100) e passe o cursor como `after` até receber null.
  A lista reflete o banco em cada requisição.
- POST aceita `Idempotency-Key` opcional de 1 a 128 caracteres ASCII
  visíveis sem espaços. Reutilize a chave e o corpo no mesmo caminho
  com o mesmo usuário para recuperar o 201 original por 24 horas, mesmo
  após edição. Outro corpo retorna 409 `idempotency_conflict`.
  Uma chave de negócio repetida em criação independente retorna 409
  `duplicate`. Registros vencidos são removidos na próxima escrita com
  chave bem-sucedida. Antes de excluir uma organização, aguarde o vencimento
  e remova seus registros expirados.
- Se houver vínculos, trocar a URL retorna 409 `in_use`. Cadastre outro
  repo e vincule-o. Para desvincular o padrão, primeiro troque a seleção
  ou envie `{ "defaultRepositoryId": null }`. Runs bloqueiam a exclusão
  da tarefa e do vínculo. Um projeto novo começa sem padrão.
- Envie o corpo em JSON. Use HTTPS canônico sem credenciais, query,
  fragmento, barra final ou sufixo .git, com host minúsculo. Dados inválidos
  retornam 400 `invalid_input`. Não envie segredos nos cadastros.

## Workflows v1

Depois da instalação, valide [examples/workflows/feature.yaml](examples/workflows/feature.yaml)
e compare o snapshot completo com a referência do teste.

```sh
bun test ./packages/contracts/workflow.test.ts
```

Importe `compileWorkflow` de `@forge/contracts` após o build. Passe o texto YAML e
um contexto confiável separado. Por exemplo, para uma etapa de comando:

```ts
const result = compileWorkflow(
  "version: 1\nid: checks\nsteps: [{id: verify, type: command, commandId: lint}]",
  {
    baseSha: "b".repeat(40),
    policy: { adapters: [], commands: ["lint"], integrations: [] },
    skills: {},
  },
);
```

Use um documento YAML 1.2 com version numérica 1, id e steps não vazio.
Não use chaves duplicadas, tags explícitas, âncoras, aliases ou merge.
IDs seguem `^[a-z][a-z0-9_-]*$`. Cada etapa tem id único, type e uma
lista needs de predecessores obrigatórios distintos (padrão vazio).
A ordem no arquivo é livre. Etapas disponíveis podem executar juntas.

| type | Campos e regras |
| --- | --- |
| agent | adapter e skill. Apenas tlc-implement exige e aceita plan, ID do artefato aprovado por um approval ancestral obrigatório. |
| artifact | source aponta para agent ou command ancestral. |
| approval | plan aponta para artifact ancestral produzido por tlc-plan. |
| command | commandId do catálogo, sem texto de shell ou argumentos. |
| integration | integrationId do catálogo, sem credenciais. |
| parallel | Aguarda todos os needs, no mínimo dois. |
| condition | expr estruturada. Declare pelo menos um destino para cada valor booleano. |

Cada destino inclui a condição em needs e usa `when: {condition: passed, equals: true}`
ou false. A restrição vale para descendentes. Ramos exclusivos não podem
convergir em uma dependência obrigatória. Use `eq: [{step: lint, field: status}, completed]`
para comparar o status de um ancestral com completed, failed ou cancelled.
Combine expressões com all ou any (listas não vazias) e not (uma expressão).
O compilador preserva os operandos sem executar código.

Forneça baseSha completo (40 ou 64 dígitos hexadecimais minúsculos), policy
efetiva com listas distintas de IDs públicos permitidos por categoria e skills
com uma entrada por etapa agent, por exemplo
`{draft: {id: "tlc-plan", sha256: "a".repeat(64)}}` (hash hexadecimal minúsculo).
Nunca inclua segredos nos IDs. A compilação em memória não consulta Git,
não persiste o plano e não substitui a validação da aprovação e das permissões em execução.

Em sucesso, `{ok: true, snapshot}` contém o documento e o contexto congelados
recursivamente. Chaves e conjuntos usam ordem ASCII. A ordem topológica de
steps desempata pelo menor ID disponível. Em falha, `{ok: false, error: {code, path}}`
aponta para a entrada por JSON Pointer (string vazia na raiz), sem texto bruto.

| code | Correção |
| --- | --- |
| INVALID_YAML, UNSUPPORTED_VERSION, INVALID_SCHEMA | Confira o perfil YAML, a versão e os campos de cada tipo. |
| INVALID_CONTEXT, NOT_ALLOWED | Confira a revisão, os hashes e o catálogo da política confiável. |
| DUPLICATE_ID, INVALID_REFERENCE, CYCLE | Revise IDs, ancestrais, tipos de destino e ciclos em needs. |
| INVALID_BRANCH, MISSING_APPROVAL | Confira os dois destinos e a aprovação obrigatória do mesmo plano. |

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

## Importar issues do Linear (LSAC-46)

Com PostgreSQL 17, aplique `bun run db:migrate` antes de ativar a nova API.
O operador da plataforma confirma a titularidade do workspace e provisiona
uma API Key de leitura exclusiva da organização, limitada às equipes autorizadas.
Todos os membros do projeto poderão ler os textos importados, mesmo sem conta
no Linear. Verifique essa permissão antes de mapear um projeto.

Injete o valor somente no servidor da API como `FORGE_LINEAR_ACME` a partir do
gerenciador de segredos. O banco guarda apenas o sufixo de `FORGE_LINEAR_`
(letras maiúsculas, dígitos e sublinhado). Não envie a chave em requests do
Forge, linhas de comando, logs, artefatos ou configurações do runner. Autorize
saída HTTPS para `api.linear.app/graphql`. Exemplo de provisionamento com
UUIDs fictícios, substituídos pelos IDs da organização Forge e do workspace Linear.

```sql
INSERT INTO forge.linear_connections (organization_id, workspace_id, secret_ref)
VALUES ('11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', 'ACME');
```

Rotação — injete a chave nova em `FORGE_LINEAR_ACME_V2`, reinicie as instâncias
da API, atualize apenas o `secret_ref` dessa organização para `ACME_V2`, valide
o vínculo por PUT e revogue a chave anterior. Não reutilize uma conexão para
um workspace diferente.

As rotas abaixo são relativas a `/api/organizations/:slug/projects/:projectId`.
Use a sessão do Forge e o Origin configurado nas mutações. Envie corpos
JSON com Content-Type application/json. Consulte também [OpenAPI](apps/api/openapi.json).

| Operação | Papel | Resultado |
| --- | --- | --- |
| PUT /linear com `{"linearProjectId":"33333333-3333-4333-8333-333333333333"}` | admin | 204 vincula ou substitui o projeto após conferir o workspace |
| POST /linear/imports com `{"issueId":"LSAC-46"}` ou UUID | admin ou operator | 201 cria Task, 200 devolve a existente sem atualizar os campos locais nem os comentários |
| GET /tasks/:taskId/linear/comments?limit=20 | qualquer membro | 200 devolve items por data UTC e UUID. Passe nextCursor em after até obter null. Limite de 1 a 100 |
| DELETE /linear | admin | 204 impede novas importações e preserva o histórico |

O POST usa o UUID da issue por projeto Forge, sem Idempotency-Key. Um erro
não grava parte da importação. Trate os textos como conteúdo não confiável.
Em 409, confira a conexão e o vínculo (`linear_not_configured`), revalide o
projeto antes de repetir (`mapping_changed`) ou resolva a colisão de chave
local (`duplicate`). Em 404, confira acesso, organização e projeto exato.
Em 502 (`linear_error`), confira a chave e a resposta do provedor sem registrar
o payload. Em 503 (`linear_unavailable`), confira a referência e aguarde antes
de repetir em caso de limite, indisponibilidade ou timeout de 15 segundos.

Reversão — volte à versão anterior da aplicação mantendo a migração aditiva.
Só remova tabelas e colunas vazias ou após exportação e reconciliação.
Para reproduzir os testes, configure TEST_DATABASE_URL conforme a seção
de PostgreSQL e execute `bun run test:db`. O Linear é simulado.
### Executar o exemplo TLC (LSAC-40)

Na raiz, use Bun 1.4.0, Git e Python 3.10+.

```sh
bun install --frozen-lockfile
bun run build
bun test ./apps/runner/tlc.test.ts
```

A suíte compila `examples/workflows/feature.yaml`, usa sessões controladas e
repos Git temporários nas três fases, inclusive uma cópia adulterada do catálogo.
Para provar retenção e acesso, execute `bun run test:db` com TEST_DATABASE_URL
apontando ao PostgreSQL 17 de testes com permissão de criar bancos.

O [ADR 001](docs/adr/001-distribuicao-de-skills.md) descreve a distribuição
e o [guia da imagem](docs/infraestrutura-runner.md) cobre build e rollback.
O build busca revisões do [catálogo Tech Leads Club](https://github.com/tech-leads-club/agent-skills)
(CC-BY-4.0) via Git, com acesso à rede no primeiro uso. O catálogo gerado
em `apps/runner/dist/tlc` é verificado offline em cada inicialização.
O [manifesto](skills/manifest.json) seleciona tlc-discover 0.8.0, tlc-plan
1.1.1 e tlc-implement 1.2.0. O [lock](skills/skills.lock) fixa o commit e
o SHA-256 de JSON compacto UTF-8 dos pares
[caminho POSIX relativo, SHA-256 hex minúsculo dos bytes], ordenados por
caminho em bytes UTF-8, incluindo a atribuição LICENSE gerada pelo instalador.
Não escreva caches Python nesses diretórios.

Use `compileTlc` para resolver os pacotes. INVALID_CONTEXT rejeita o catálogo
inválido e SKILL_MISMATCH impede usar outro pacote após a compilação.

O ponto de entrada interno `executeTlc` em `apps/runner/publication.ts` recebe
snapshot confiável, tentativa, host e ArtifactService. LSAC-38/39/48 devem
fornecer autorização atual por tentativa, aprovação vinculada ao hash do
plano e à base, e sandbox que aplique as regras e desative descoberta automática.
A política prevalece sobre a skill, AGENTS.md opcional da raiz no baseSha,
tarefa e entradas autorizadas. CONTEXT_DENIED impede acesso fora do escopo.
O host deve montar o pacote verificado somente para leitura, isolar saídas
por tentativa, cessar escritas ao encerrar a sessão e manter o repositório
Git durável fora do alcance do agente. Não habilitar agentes reais sem esses controles.

O agente responde com `{"question":"..."}` para pausar discovery ou plan.
Sem pergunta explícita, um Verdict ainda sem confirmação ou um plano válido
sem Approved também gera pendência. Use o formato de document-format.md
com data ISO para o veredito. Capturas em captures/ são usadas na validação
isolada e ficam fora do commit e dos artefatos de texto.
A orquestração recebe pending, pergunta e manifestId. Para consultar uma
tentativa use o ID pelo acesso privado de artefatos. O report
`tlc/v1/<attemptId>/manifest.json` referencia os documentos e commitSha.
Os links duram até 300 segundos e os objetos 30 dias. Os documentos no Git
seguem as permissões e retenção do repositório. Só autorize publicação na
branch da tarefa se os leitores puderem acessar esses documentos.
INVALID_OUTPUT indica evidência inválida. Em PUBLICATION_FAILED, retome
`publishTlc` com o mesmo resultado e workspace selado. O trailer Forge-Attempt,
o pai e a árvore inteira identificam o replay. Para conteúdo divergente
ou avanço concorrente da branch, reconcilie o HEAD e use nova tentativa.

## GitHub App

Aplique `bun run db:migrate`. Use um único App por banco, com Contents somente leitura e Metadata. Configure o webhook JSON em `POST /api/webhooks/github` para installation e installation_repositories. Na API defina `GITHUB_APP_ID` decimal e `GITHUB_WEBHOOK_SECRET`. Durante a rotação mantenha o segredo antigo em `GITHUB_WEBHOOK_SECRET_PREVIOUS`, atualize o GitHub e depois retire o antigo. Reinicie os processos ao alterar o ambiente. Reenvie entregas após 503 ou após Retry-After em 429 (120 chamadas por rota por minuto por processo).

1. Admin autenticado envia `POST /api/organizations/:slug/github/installations` com Origin da API e JSON `{"installationId":"42","repositoryIds":["<UUID local>"]}`. Selecione de 1 a 100 repositórios com URL exata https://github.com/owner/repo. Guarde o requestId da resposta 202.
2. No host confiável, confirme com o proprietário por canal independente a organização, instalação, conta e seleção. Execute `bun run github:confirm` sem flags com JSON em stdin `{"requestId":"<UUID>","organizationId":"<UUID>","accountId":"7","repositoryIds":["<UUID local>"]}`. Configure DATABASE_URL, GITHUB_APP_ID e GITHUB_APP_PRIVATE_KEY (PEM RSA) no host. Para repos privados forneça também GITHUB_METADATA_TOKEN com apenas leitura de metadados nos repos selecionados, pois a verificação do ID precede a emissão do token de instalação. Saída 0 ativa e substitui a seleção, 2 indica divergência e 1 indisponibilidade.
3. O serviço interno `readGithubMetadata` em apps/api/github.ts usa a mesma configuração do host e retorna apenas ID, URL e visibilidade. Não repasse o ambiente do host a agentes. Para rotacionar o PEM, instale a nova chave, reinicie o serviço e só então retire a antiga no GitHub. Suspensão exige nova solicitação e confirmação após reativação. Exclusão é definitiva.

Execute `bun run test:db` com TEST_DATABASE_URL apontando para PostgreSQL 17 com permissão de criar bancos. A suíte simula o GitHub, gera chaves efêmeras e não exige credenciais reais.

## Provisionamento do host (LSAC-23)

O bootstrap via console, acesso administrativo pela tailnet e provisionamento Ansible estão em [infra/ansible/README.md](infra/ansible/README.md). Use uma VPS descartável para as provas de isolamento e convergência antes de aplicar em produção.

### Runner remoto (LSAC-34)

A entrada sem argumentos continua como sonda offline. O comando
`bun apps/runner/dist/index.js serve` verifica a contenção, registra a identidade
por HTTPS e envia heartbeats. O provider Docker implementa o contrato de sandbox
para o chamador confiável. O despacho de jobs ainda depende da orquestração.

Consulte [operação e credenciais](docs/infraestrutura-runner.md). Para reproduzir
as provas com Docker Linux, cgroup v2, imagens amd64 e dependências instaladas,
execute `bash scripts/test-remote-runner.sh` na raiz depois de `bun run build`.
