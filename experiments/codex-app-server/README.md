# LSAC-17 · Experimento local do Forge

Reproduza a partir desta pasta, com Git e macOS arm64. A execução de referência usou Bun 1.4.0 (mise), Docker Engine 29.8.2, Compose 5.5.0 e Codex CLI 0.173.0. O manifesto e o lockfile fixam as bibliotecas. O Compose fixa a imagem por digest e publica o Temporal em porta aleatória no loopback.

```sh
mise install bun@1.4.0
bun --version
bun install --frozen-lockfile
bun --bun tsc
bun test
bun --bun run spike
```

Os testes unitários incluem um servidor stdio simulado. O comando spike sempre abre o App Server real. Sem perfil, usa um diretório vazio temporário. A [execução autenticada](evidence.jsonl) passou nas 11 provas. A [execução sem perfil](unauthenticated.jsonl) terminou, com saída 2, motivo auth_required e seis provas pendentes. Em stdout sai uma linha JSON por prova e um resumo com total e pendentes. Saída 0 exige todas as provas reais, 1 indica prova pendente e 2 indica pré-requisito ausente. Cada requisição de teste tem prazo de 120 segundos.

## Perfil isolado e decisões

Só use uma conta de teste autorizada. O login cria um arquivo de credenciais local. Mantenha a pasta privada, fora do Git e sem configuração MCP ou scripts de inicialização. Com o perfil autenticado, o comando consome cota e responde automaticamente aos dois pedidos descritos abaixo.

```sh
mkdir -m 700 "$HOME/.codex-forge-spike"
CODEX_HOME="$HOME/.codex-forge-spike" codex -c 'cli_auth_credentials_store="file"' login
bun --bun run spike
```

O cliente usa uma fixture Git temporária em modo de leitura. Recusa a criação de negado.txt e aprova somente o comando literal `printf forge-17 > permitido.txt` no diretório da fixture. O App Server 0.173.0 no macOS também pode apresentar esse mesmo comando na forma literal `/bin/zsh -lc 'printf forge-17 > permitido.txt'`. Pedidos inesperados encerram a prova. O cliente interrompe outro turno e reabre a conversa após reiniciar o processo. Consulte [as decisões e limites](ADR.md) antes de integrar.

## Limpeza manual

SIGINT e SIGTERM disparam limpeza. Após encerramento abrupto, identifique o projeto exclusivo desta execução com `docker compose ls -a` e confirme seu identificador forge17-UUID antes de executar `docker compose -p <projeto> down -v --remove-orphans`. Remova apenas a fixture correspondente em TMPDIR. O perfil de teste persiste. Para desconectar, use `CODEX_HOME="$HOME/.codex-forge-spike" codex -c 'cli_auth_credentials_store="file"' logout`.

Para reproduzir C17, rode `sh check-interrupt.sh`. O teste usa Docker real, bloqueia chamadas ao modelo, envia SIGINT quando o Compose fica pronto e consulta os containers e volumes pelo identificador exclusivo do projeto.
