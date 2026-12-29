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
