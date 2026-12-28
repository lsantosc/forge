# ADR 001 — Distribuição de skills na imagem do runner

**Data** 28 de dezembro de 2026
**Estado** Aceita · LSAC-40 · substitui a distribuição definida em AD-019

## Contexto

Uma tentativa precisa executar a mesma skill que o compilador identificou no
snapshot. A primeira versão do PR mantinha cópias dos três pacotes no Git do
Forge. Isso permitia iniciar sem rede, mas misturava scripts e documentação
de terceiros às mudanças do produto.

O comando de instalação de `@tech-leads-club/agent-skills@1.6.3` aceita seleção
por nome e agente. Ele não oferece seleção por commit. Na inspeção do catálogo,
tlc-plan 1.1.1 e tlc-implement 1.2.0 mantiveram a versão após mudanças em seus
arquivos. Fixar apenas a versão da CLI deixaria o conteúdo variar entre builds.

## Decisão

O Forge versiona a seleção em [manifest.json](../../skills/manifest.json)
e a revisão Git e o SHA-256 de cada pacote em [skills.lock](../../skills/skills.lock).
O build da imagem busca os commits no repositório oficial, inclui a atribuição
CC-BY-4.0 e valida o conteúdo antes de disponibilizá-lo ao runner.

A inicialização e cada tentativa verificam o catálogo local. Divergências
interrompem a operação. O projeto e o perfil do operador não podem substituir
pacotes. Permanece válida a leitura opcional do AGENTS.md da raiz na revisão
base, sujeita às permissões do Forge.

## Alternativas consideradas

- Manter os pacotes no Git simplifica o build offline, mas amplia cada revisão
  com conteúdo externo.
- Instalar via npx no cold start permite seleção dinâmica, mas acrescenta rede,
  latência e uma fonte de indisponibilidade a cada inicialização.

## Consequências

O primeiro build precisa acessar o GitHub. Mudanças no catálogo exigem revisão
do lock e nova imagem. O rollback restaura a imagem anterior com seus pacotes.
Tentativas antigas continuam exigindo os hashes originais.

[Fluxo de infraestrutura e operação](../infraestrutura-runner.md)
