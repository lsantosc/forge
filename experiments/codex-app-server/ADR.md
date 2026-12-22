# LSAC-17 · Decisões de 2026-12-21

## ADR-01 · Stack para LSAC-18

Adotar Bun 1.4.0 como referência para o próximo teste no monorepo. [C2–C5 e C17](evidence.jsonl) registram as versões e a execução em macOS arm64. NestJS recuperou o ID cadastrado pelo Better Auth e devolveu sessão nula sem cookie. A persistência em memória atende apenas à fixture. O worker Bun devolveu forge-17 com Temporal Server 1.33.0. Repetir em Linux antes de decidir sobre deploy. A LSAC-18 ainda menciona pnpm e precisa refletir essa escolha.

| Capacidade | Resultado e evidência | Impacto | Alternativa |
| --- | --- | --- | --- |
| Worker SDK 1.28.0 com Bun 1.3.9 | sem_suporte · Worker.create rejeitou Bun abaixo de 1.4.0 em assertSupportedBunVersion | impede iniciar worker | atualizar para Bun 1.4.0 e repetir C4 |
| Worker em Node.js | fora do escopo aprovado | diverge do runtime escolhido | manter Bun fixado |

## ADR-02 · Integração para LSAC-29

Usar stdio para o experimento. [C6](evidence.jsonl) registrou os eventos de um turno autenticado. Na mesma execução, C9–C11 verificaram a espera, a recusa e a aprovação. C12 confirmou a interrupção e C13 confirmou um novo turno na mesma conversa após reiniciar o processo. A [prova sem perfil](unauthenticated.jsonl) confirmou auth_required. A simulação testa o cliente, sem comprovar suporte do provedor. Adiar a publicação dessas capacidades no contrato até validar o ambiente Linux do runner. Inspecione os tipos da versão instalada com `codex app-server generate-ts --out /tmp/forge-types` e consulte [o protocolo oficial](https://developers.openai.com/codex/app-server/).

| Capacidade | Prova | Impacto se sem_suporte | Alternativa |
| --- | --- | --- | --- |
| Eventos | C6 | sem acompanhamento | consultar resultado final |
| Aprovação | C9 C10 C11 | sem controle de escrita | manter somente leitura e revisão manual |
| Interrupção | C12 | sem cancelamento confirmado | encerrar processo e marcar inconclusiva |
| Retomada | C13 | perde continuidade | nova conversa com contexto explícito |

Uma resposta de método ausente (-32601) registra sem_suporte. Timeout e falta de credencial são inconclusivos.

### Matriz de acesso · 2026-12-21

Fontes oficiais para cada linha: [autenticação](https://developers.openai.com/codex/auth/) e tipos Account e LoginAccountParams gerados pelo Codex 0.173.0. A presença no protocolo não concede direito de compartilhamento. Licenciamento multiusuário pendente de validação em todos os modos. Nenhum está recomendado para uso compartilhado. Conferir termos do plano e do provedor com o responsável pela conta antes da adoção.

| Modo | Credencial | Restrição adotada para múltiplos usuários | Resultado técnico |
| --- | --- | --- | --- |
| chatgpt | login interativo | perfil individual | C6 e C9–C13 passaram com perfil de teste |
| chatgptDeviceCode | código vinculado ao login | perfil individual | não exercitado |
| chatgptAuthTokens | tokens gerenciados pelo cliente | isolar por identidade | não exercitado |
| apiKey | chave de API | segregar projeto e orçamento | não exercitado |
| amazonBedrock | chave AWS e região | isolar conta e permissões | não exercitado |
| amazonBedrockAccessKeys | credenciais AWS e região | isolar sessão AWS | não exercitado |
| gcp | credenciais do provedor externo | isolar projeto e identidade | Account reconhece o tipo, login não exercitado |
