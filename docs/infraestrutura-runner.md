# Imagem do runner e distribuição de skills

O [ADR 001](adr/001-distribuicao-de-skills.md) define a origem do catálogo.
O build e a execução têm permissões diferentes.

```mermaid
flowchart LR
  subgraph Build
    A[Manifesto e lock] --> B[Instalador Bun]
    G[GitHub por commit] --> B
    B --> C[Conferir arquivos, versão e SHA-256]
    C --> D[Imagem imutável]
  end
  subgraph Execução
    D --> E[Validar catálogo local]
    E --> F[Conferir hash da etapa]
    F --> H[Context Engine]
  end
```

## Construção

Execute `docker build --platform linux/amd64 -f apps/runner/Dockerfile -t forge-runner .` na raiz.
O build usa o GitHub público, o registro de dependências e o repositório do
sistema operacional. O instalador lê apenas blobs regulares do catálogo fixado.
O hash cobre o inventário ordenado, inclusive LICENSE. O Git temporário não
integra a imagem final. A camada de skills é preparada antes do código da aplicação.

## Operação

Os arquivos ficam em `/app/apps/runner/dist/tlc`, pertencem ao root e são lidos
pelo usuário bun. Não monte o workspace do agente sobre esse caminho.
A inicialização não instala pacotes e não exige acesso ao catálogo remoto.
O comando atual valida o catálogo e identifica o runner. A ligação do ciclo
de execução ao worker continua no escopo da LSAC-38.

Execute `bash scripts/test-runner-image.sh` para testar a imagem sem rede e
confirmar que um arquivo adulterado impede o início. Se a verificação falhar,
não atualize o hash automaticamente. Compare as revisões, reconstrua a imagem
e mantenha a última imagem íntegra disponível para rollback.

## Atualização

1. Revise a versão, os scripts e a licença em
   [agent-skills](https://github.com/tech-leads-club/agent-skills).
2. Atualize a versão no manifesto e o commit completo no lock. Calcule o
   SHA-256 pelos arquivos revisados conforme o [README](../README.md).
3. Revise o diff dos dois arquivos, execute o build e o teste da imagem.
   Distribua a nova imagem pelo digest. Preserve o digest anterior para
   tentativas com snapshot antigo.

O [runbook de publicação](publicacao-imagens.md) cobre a validação conjunta
das imagens e o consumo da versão privada do runner por digest.

## Serviço remoto e identidade

Aplique `bun run db:migrate` com a conexão administrativa antes de atualizar a
API. Exponha a API apenas atrás do proxy HTTPS. Não registre cabeçalhos nem
corpos no proxy. O serviço não abre porta. Configure no contêiner de controle
com valores próprios, por exemplo

```sh
FORGE_API_URL=https://api.example.org
FORGE_RUNNER_ID=<uuid-retornado-pelo-banco>
FORGE_RUNNER_TOKEN_FILE=/run/secrets/forge-runner
FORGE_SANDBOX_IMAGE=ghcr.io/lsantosc/forge-runner@sha256:<64-hex>
```

O operador da plataforma gera um segredo aleatório por runner em máquina
confiável. Com tracing desativado e diretório privado novo, execute

```sh
umask 077
bun -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' > runner.key
digest=$(openssl dgst -sha256 -r runner.key | cut -d' ' -f1)
psql -X -v ON_ERROR_STOP=1 -v org="$ORGANIZATION_ID" -v digest="$digest" <<'SQL'
INSERT INTO forge.runners(organization_id,token_sha256)
VALUES (:'org',decode(:'digest','hex')) RETURNING id;
SQL
```

Use conexão privada do psql. Instale o arquivo via gerenciador de segredos,
somente leitura, modo 0400, pertencente ao UID do bun. Remova a cópia de
preparo após confirmar a instalação. Nunca passe o token na linha de comando.
Para rotacionar, gere outro arquivo e execute com parâmetros psql `id` e
`digest` novos para a credencial do mesmo runner

```sql
UPDATE forge.runners SET token_sha256=decode(:'digest','hex'),revoked_at=NULL
WHERE id=:'id' RETURNING id;
```

A troca invalida a sessão anterior. Reinicie o serviço com a nova chave.
Para revogar use `UPDATE forge.runners SET revoked_at=now() WHERE id=:'id';`.
A organização é imutável. Consulte `SELECT * FROM forge.runner_presence;`
para verificar presença. O heartbeat a cada 15 s atualiza a sessão registrada.
Após 45 s sem confirmação, suspenda novas tentativas. As ativas conservam o
prazo original. A sessão substituída recebe 409 e encerra, credencial inválida
recebe 401. Falha transitória não renova presença.

## Contenção

Use host Linux dedicado com Docker Engine local, cgroup v2, seccomp e swap
controlável. Pré-carregue a imagem por digest. Somente o controle confiável
recebe o socket Unix em /var/run/docker.sock e grupo suplementar correspondente.
Esse acesso equivale a root no host. Não habilite daemon TCP. Execute
`bun apps/runner/dist/index.js serve` como bun. Falha de configuração ou
contenção encerra com 1. SIGTERM sem trabalho encerra com 0.

O chamador do DockerSandboxProvider verifica os vínculos da tarefa, entrega
a presença vigente, a imagem aprovada, a lista de URLs HTTPS exatas e uma
raiz privada. O clone é preparado pelo controle e transferido sem mounts.
O agente roda como 10001:10001 sem rede, com 2 CPUs, 8 GiB de RAM sem swap,
512 PIDs, tmpfs de 4 GiB dentro da RAM e prazo total de 30 minutos. Não há
instalação online nem acesso ao provedor no agente. A raiz do controle
precisa de espaço para o clone temporário e os manifestos de auditoria.

Execute `bash scripts/test-remote-runner.sh` para validar a imagem, migração,
rotas, sandbox e prazos em ambiente descartável. Registre revisão, digest
local da imagem e resultados sem credenciais. Para rollback suspenda admissão,
aguarde o término das tentativas, revogue o token, pare o serviço e restaure
os digests anteriores do runner e da API. Preserve a migração aditiva e os
manifestos. Não apague identidades.

A prova requer OpenSSL com `-addext` e espaço para um tmpfs de 4 GiB.
Ela verifica os limites de produção no cgroup, esgota o tmpfs e reduz
apenas a sandbox de teste para 0,25 CPU, 32 PIDs e 192 MiB antes de
provocar throttling, recusa de processos e OOM. A execução de controle
deve continuar respondendo. O teste de prazo usa 25 s incluindo o clone.
