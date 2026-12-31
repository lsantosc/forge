# PostgreSQL, Redis e Temporal na VPS Forge

Use uma VPS dedicada preparada pela LSAC-23. O arquivo deploy.yml destina-se apenas a
`kamal accessory` (2.12.0). O bloco servers identifica o control-plane para o Kamal.
Não execute setup, deploy ou boot all com este arquivo. Na integração da LSAC-25
preserve o serviço forge-control-plane, a rede kamal, os aliases e os binds.
Nenhum serviço usa proxy ou publicação de portas. Não anexe sandboxes à rede.
O administrador Docker equivale a root e consegue ler o ambiente dos processos.

## Preparação

1. Em staging isolado, reserve uma janela exclusiva. Confira a chave SSH previamente
   verificada, firewall, tailnet, Docker e acesso sudo do administrador. Instale um
   checkout limpo, confiável e da mesma revisão em /opt/forge, protegido contra
   escrita de outros usuários. Execute os passos do host como root nesse checkout,
   com Python 3.10+, OpenSSL e sem tracing. No controlador entre em infra/services,
   exporte FORGE_HOST (IP Tailscale) e FORGE_ADMIN. Confira `kamal version` e
   `bash test.sh`. Verifique que a rede bridge kamal só contém clientes confiáveis.
   Na instalação nova crie-a com `docker network create kamal` se ausente.
2. Preserve os diretórios /srv/forge/postgresql e /srv/forge/redis. Comece com
   ambos vazios. Se houver dados sem marcador de instalação ou de outro major,
   pare e identifique sua origem. Nunca apague os volumes para resolver um erro.
3. Fora do Git, provisione /srv/forge/secrets (root, 0700). Cada arquivo abaixo
   contém uma senha independente de 32 bytes aleatórios em 64 dígitos hex
   minúsculos, proprietário root e modo 0600.

       postgres                  redis
       forge_migrator            forge_app
       temporal_migrator         temporal_app
       temporal_visibility_migrator  temporal_visibility_app

4. Solicite à PKI externa uma CA dedicada a este cluster. Instale server/ca.pem
   (somente certificado público), server/cert.pem (SAN DNS temporal, serverAuth
   e clientAuth para internode), client/cert.pem (clientAuth do operador) e
   key.pem correspondente em cada pasta. Chaves sem passphrase, 0400, UID 1000
   dos contêineres Temporal. Pastas server e client acessíveis ao UID 1000,
   certificados públicos legíveis. Mantenha a chave da CA fora da VPS. Emita
   credenciais próprias para os clientes futuros. Renove antes do vencimento,
   valide com prepare e recrie o serviço em janela autorizada.
5. Registre apenas resultados sanitizados. Não use comandos com segredos em argv,
   dumps de ambiente, docker inspect sem filtro ou logs brutos no PR.

## Boot em ordem

- Controlador, `bash boot.sh data`. O preflight valida a instalação e prepara
  postgres.env, temporal.env e users.acl privados. O Redis lê o hash da senha
  de forge e persiste AOF everysec. Uma queda abrupta pode perder escritas recentes.
  Se a instalação parar no meio, confira o estado e faça boot somente do accessory
  ausente com `kamal accessory boot redis -c deploy.yml`, por exemplo.
- Host, na raiz do checkout, aguarde os controles positivos abaixo. Em seguida
  execute `python3 infra/services/services.py bootstrap` uma vez por vez. O
  cluster é exclusivo do Forge. O procedimento restringe CONNECT também em
  postgres e template1. O socket interno do contêiner é administrativo.

      export PGPASSWORD="$(cat /srv/forge/secrets/postgres)"
      docker exec -e PGPASSWORD forge-control-plane-postgres psql -h postgres -U postgres -c 'select 1'
      unset PGPASSWORD
      export REDISCLI_AUTH="$(cat /srv/forge/secrets/redis)"
      docker exec -e REDISCLI_AUTH forge-control-plane-redis redis-cli --user forge -e PING
      unset REDISCLI_AUTH

- Host, defina CONTROL_IMAGE com o digest validado da imagem control-plane da
  LSAC-24. Execute a migração e confira migration ok. Injete no runtime apenas
  a URL equivalente de forge_app. Nunca repasse o migrador à API.

      export DATABASE_URL="postgres://forge_migrator:$(cat /srv/forge/secrets/forge_migrator)@postgres:5432/forge"
      docker run --rm --network kamal -e DATABASE_URL "$CONTROL_IMAGE" bun packages/db/migrate.ts
      unset DATABASE_URL
      python3 infra/services/services.py schemas

- A fase schemas usa temporal-sql-tool 1.29.1, plugin postgres12, dados
  temporal v1.18 e visibility v1.9. Cada operação administrativa recebe lock
  exclusivo local. Em erro confira o banco, permissões, versão e último manifesto
  aplicado. Corrija a causa e reaplique schemas para completar pendências. Não
  zere a versão nem altere os marcadores à mão.
- Controlador, `bash boot.sh temporal` bloqueia o boot se verify falhar. Host,
  após SERVING, execute `python3 infra/services/staging.py namespace` duas vezes.
  Compare os UUIDs. A primeira criação usa retenção de histórico de 72 horas.
  Os clientes usam temporal:7233 com mTLS, namespace forge, postgres:5432 e
  redis:6379 com ACL forge. Nenhuma senha é rotacionada automaticamente.
- No reboot, o Docker reinicia os serviços. Revalide as consultas e o namespace.
  Antes de upgrade exija backup restaurável dos três bancos e avalie o AOF
  (LSAC-28). Fixe imagens, ferramentas, versões e digests juntos. Se o schema
  não permitir rollback da imagem, suspenda os clientes e restaure em ambiente
  separado antes de trocar o destino. Nunca aplique downgrade SQL automático.

## Provas

Localmente na raiz, com Bun 1.4.0, Docker, Ruby, Kamal, Python e OpenSSL,
execute `bun install --frozen-lockfile`, `bash infra/services/test.sh` e
`bash infra/services/integration.sh`. O teste cria rede interna, volumes
descartáveis, PKI e senhas efêmeras. Remove os próprios recursos ao terminar.
Em 30/12/2026 o ensaio Docker local confirmou migrações, permissões, mTLS,
recriação dos contêineres e preservação de UUID, chave, histórico e índice.
O ensaio em VPS e o PR continuam pendentes.

Somente em staging descartável autorizado, reserve uma pasta privada fora do
checkout para as provas. Registre as saídas sanitizadas dos passos, incluindo
o erro de autenticação com senha inválida e versões, em operation.log.
Na raiz do checkout do host defina E para essa pasta e siga a ordem.

    probe=$(cat /proc/sys/kernel/random/uuid)
    python3 infra/services/staging.py before "$probe" > "$E/before.json"

Guarde o UUID. Confirme a ausência de rotas para os três serviços no proxy.
Em janela autorizada recrie cada accessory com `kamal accessory reboot NOME -c deploy.yml`
em ordem postgres, redis, temporal. Confira os binds e saúde após cada troca.
Aguarde SERVING e execute no host

    python3 infra/services/staging.py recreated "$probe" > "$E/recreated.json"

Após reboot autorizado da VPS, reconecte, recupere E e probe e aguarde os serviços.
Não repita a gravação inicial.

    python3 infra/services/staging.py reboot "$probe" > "$E/reboot.json"
    python3 infra/services/staging.py audit "$E" > "$E/audit.txt"

O audit confere a árvore rastreada e os arquivos do ensaio. Revise antes de
exportar. Fora da VPS e da tailnet, com HTTPS ativo como controle positivo,
defina FORGE_PUBLIC_IPS com todos os IPv4 e IPv6 públicos autorizados separados
por vírgula e FORGE_STAGING_EVIDENCE com a pasta de cópias sanitizadas. Na raiz
execute `bash infra/services/evidence.sh`. A etapa final consulta o PR associado
ao HEAD com gh e exige os três JSONs no corpo. Anexe os três resultados,
versões, comandos e resultados da inspeção. Encerre o workflow de teste pelo
UUID com temporal workflow terminate usando o cliente mTLS e descarte o ambiente
de teste conforme a política da equipe.

A conferência do catálogo SQL usa o conjunto de tabelas, colunas, tipos e
nulabilidade de public em cada banco Temporal. Ao mudar a release, derive os
dois valores de referência de uma instalação vazia com o SQL de verify.
Compare a diferença com os manifestos da nova release antes de atualizar o
teste. Objetos adicionais em public também impedem o boot. A conferência não
substitui o teste de restauração nem verifica o conteúdo de cada registro.
