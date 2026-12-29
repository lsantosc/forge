# LSAC-23 — Provisionamento do host Forge

Provisionamento de uma VPS dedicada Ubuntu **24.04 LTS**, começando pelo console do provedor e seguindo exclusivamente por OpenSSH na tailnet. Não contrata a VPS, não instala aplicações e não modifica discos/partições. A automação não configura a política da organização Tailscale nem o firewall externo do provedor por API: são pré-requisitos conferidos pelo operador.

## Pré-requisitos

- Hostinger KVM 8 (orçamento de referência: 8 vCPU, 32 GB, 400 GB; confirmar o SKU e os recursos reais). Use VPS **descartável** para as provas; não teste em produção.
- Console de recuperação acessível e firewall do provedor aplicado **antes da primeira conexão pública**: negar TCP 22, negar entradas não solicitadas, permitir somente TCP 80/443 e ICMP necessário, em IPv4 e IPv6. Nunca abra 22 público nem temporariamente.
- Ubuntu Noble dedicado, sem Docker/Podman, sem firewall concorrente ativo (`ufw`, `firewalld`, serviço genérico `nftables`). Confira a configuração de rede no console; interfaces `docker0` e `br-*` são reservadas para redes Docker. A rede do provedor deve permanecer funcional sob a política restritiva (incluindo renovação de endereço quando aplicável); valide o reboot antes de usar o host.
- Controlador Ansible com Python compatível, OpenSSH e `ansible-core` conforme `requirements.txt`. Instale no controlador e, para bootstrap local, no console da VPS (via ambiente virtual ou pacote compatível). Registre `ansible --version`, `tailscale version`, `docker version`, `uname -r`, `nft --version` e as versões de pacotes instaladas na evidência. Não use um ambiente Python compartilhado com outras aplicações.
- Uma chave pública Ed25519 para o administrador dedicado, uma chave privada **somente** no controlador, uma tailnet com ACL/grants que autorizem exclusivamente administradores e automação a chegar em TCP 22 do nó Forge. Remova grants amplos aplicáveis ao nó; Tailscale SSH fica desativado. O usuário `forgeops` é root-equivalente via sudo não interativo; não o compartilhe com aplicações/agentes.
- Um segundo host de sonda **fora da tailnet**, dual-stack para provar IPv4/IPv6, e outro nó da tailnet sem autorização de SSH. Ambos devem ser acessíveis pelo controlador com host keys verificadas.

No controlador, a partir deste diretório:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
bash tests/verify.sh unit
bash tests/verify.sh syntax
```

Mantenha inventários reais fora do repositório (ou `inventory/*.private.yml`, ignorados). Nunca inclua tokens, chaves privadas, URLs de autorização ou credenciais no inventário versionado. Os exemplos usam endereços/identificadores fictícios e flags `false` por segurança. Execute os comandos Ansible a partir deste diretório para carregar `ansible.cfg`.

## Bootstrap pelo console

1. Conferir firewall do provedor, manter o console aberto e copiar somente os arquivos desta pasta e a chave **pública** para a VPS. Se outro firewall estiver ativo, confirmar as regras e desativá-lo pelo console **apenas na VPS dedicada e mantendo a barreira externa**. O playbook recusa firewalls concorrentes.
2. Copiar `inventory/bootstrap.example.yml` para inventário privado; preencher `forge_admin_user`, `forge_admin_public_key` e marcar `forge_provider_firewall_confirmed: true` somente depois de verificar o bloqueio externo.
3. No console, com Ansible disponível, rodar:

   ```sh
   ansible-playbook -i inventory/bootstrap.private.yml bootstrap.yml
   ```

   O playbook instala o firewall persistente antes de iniciar Tailscale, cria o administrador e seu acesso por chave. Não altera política final do OpenSSH ainda. Se qualquer etapa falhar, corrigir pelo console e reaplicar. O marcador `/etc/forge/host-managed-v1` permite recuperar instalações parciais já iniciadas por este processo; não o crie manualmente para contornar o preflight.
4. No console **privado**, executar `sudo tailscale up --ssh=false`. Autorizar interativamente na tailnet; não redirecionar a saída para logs. Se já associado, não reenrolar. Consultar `sudo tailscale ip -4` e, localmente, `sudo tailscale status --json` para registrar apenas `Self.ID` e confirmar o IP. Verificar ACL/grants usando teste permitido e negado.
5. Conferir a chave pública do host no console: `sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. No controlador, obter a chave pública pelo endereço privado (`ssh-keyscan -t ed25519 ENDERECO_PRIVADO`), conferir o fingerprint contra o console **antes** de adicioná-la ao `known_hosts` (não aceitar automaticamente). Testar `ssh -o ControlMaster=no -o ControlPath=none -o StrictHostKeyChecking=yes -o BatchMode=yes -i CAMINHO_CHAVE forgeops@ENDERECO_PRIVADO sudo -n id -u`; deve retornar `0`.

## Reaplicação pela tailnet

Copiar `inventory/host.example.yml` para inventário privado. Informar IPv4 Tailscale, usuário, chave privada via caminho local, node ID confirmado e flags verdadeiras após verificar os pré-requisitos. Não alterar as opções de SSH do inventário, nem desativar host key checking. O mesmo host pode ser reaplicado **somente por um operador de cada vez**, sem deploy simultâneo.

```sh
ansible-playbook -i inventory/host.private.yml provision.yml
```

Uma conexão independente verifica IP, host key (por `known_hosts`), chave e `sudo` antes de restringir SSH. O playbook verifica nó Tailscale e `sshd -t`/`sshd -T`, recarrega apenas quando a configuração muda e verifica novamente do controlador. Depois instala Docker Engine com socket Unix local, firewall persistente separado das tabelas gerenciadas por Docker/Tailscale, atualização automática de segurança sem reboot automático, logs `json-file` com `10m`/`3` e diretórios `/srv/forge/{postgresql,redis}` root:root `0700` somente na criação. Não altera propriedade ou conteúdo dos diretórios existentes.

O filtro `inet forge_guard` usa hook `input` e `forward` anterior às chains de aceitação do Docker e compara a porta original da conexão DNAT. `forge-firewall.service` é exigido pelos serviços de SSH, Tailscale e Docker no boot. `nft` substitui somente a tabela Forge, atomicamente; não execute `nft flush ruleset`. Publicações privadas ficam bloqueadas mesmo se o contêiner publicar a porta inadvertidamente. A configuração do deploy deve continuar sem publicar bancos, Redis, Temporal e socket Docker. Somente serviços confiáveis na VPS; membros do grupo `docker` têm privilégios equivalentes a root.

Saída: código 0 e recap do Ansible em sucesso; falha retorna código não zero e a tarefa que falhou. Não habilitar `-vvv` em procedimentos sensíveis. A capacidade é um relatório JSON (bytes e GB decimais, espaço livre separado, diferença quando abaixo do orçamento); não falha por capacidade inferior. Acompanhe:

```sh
sudo /usr/local/sbin/forge-host-report capacity
sudo systemctl list-timers forge-host-health.timer
sudo journalctl -u forge-host-health.service --no-pager -n 20
```

Alertas são locais: disco >=85%, memória disponível <10%, serviço indisponível, reboot pendente registrado. Correções de segurança são automáticas, reinicialização fica com o operador. Não há monitoramento externo nesta entrega.

## Evidências em VPS descartável (não executadas nesta preparação)

Os testes unitários da capacidade e dos limites podem rodar localmente. `verify.sh <check>` executa verificações automatizáveis contra o inventário descartável, mas deliberadamente retorna código 2 para passos manuais não comprovados. Não trate `PENDING` como PASS. Execute o roteiro complementar e anote os resultados observados de cada teste, com data, versões, topologia e recap (sem IPs/identidades sensíveis). Os testes não devem ser executados em produção. Configure no controlador:

```sh
export FORGE_DISPOSABLE_TEST=yes
export FORGE_TEST_HOST=100.64.0.10
export FORGE_TEST_USER=forgeops
export FORGE_TEST_KEY="$HOME/.ssh/forge_test"
export FORGE_TEST_INVENTORY="$PWD/inventory/host.private.yml"
export FORGE_TEST_BAD_KEY="$HOME/.ssh/forge_unrelated_test"
export FORGE_TEST_PUBLIC_PROBE=probe-publico
export FORGE_TEST_DENIED_PROBE=probe-tailnet-negado
export FORGE_TEST_PUBLIC_V4=192.0.2.10
export FORGE_TEST_PUBLIC_V6=2001:db8::10
```

Substituir os endereços de documentação pelos endereços **da VPS descartável**. Não registrar os inventários reais. Se não houver IPv6 público, comprovar ausência de endereço público (`ip -6 addr show scope global`) e executar as sondas também num laboratório dual-stack descartável. Sondas devem usar o endereço real correto e listeners ativos; um connection refused isolado não prova firewall.

| AC | Comando / experimento | Resultado exigido |
| --- | --- | --- |
| 1 | Em VPS Ubuntu 22.04 e em Noble com Docker não gerenciado, executar `bootstrap.yml` com insumos válidos; comparar arquivos/pacotes antes/depois. Reaplicar em Noble gerenciado. | Dois erros sem alteração; host gerenciado aceito. |
| 2 | `bash tests/verify.sh ssh-allow` | 0; sudo retorna 0. |
| 3 | `bash tests/verify.sh ssh-deny` (sonda tailnet sem grant e chave distinta realmente não autorizada). | Root/chave alheia/senha/ACL: zero sessões. Conferir SSH efetivo com `sudo sshd -T`. |
| 4 | Antes de restringir SSH, usar chave privada distinta no inventário de teste e executar `provision.yml`; pelo console conferir que `/etc/ssh/sshd_config.d/00-forge.conf` não foi criado/alterado e TCP 22 público continua bloqueado. | Falha antes de modificar SSH; recuperação pelo console preservada. |
| 5 | `bash tests/verify.sh ssh-public`; repetir durante bootstrap, após reboot e com `sudo systemctl stop tailscaled` via console. Depois iniciar `tailscaled` pelo console. | TCP 22 bloqueado nos endereços públicos em todas as etapas; IPv6 conforme procedimento. |
| 6 | Com listeners temporários conforme abaixo, `bash tests/verify.sh public-ports`; conferir `sudo nft list table inet forge_guard`, inclusive counter/trace de pacotes (ver nota). | TCP 80/443 acessíveis; demais novas conexões TCP e UDP não solicitado bloqueados. |
| 7 | `bash tests/verify.sh docker-local`; repetir após reboot. Pelo console testar `sudo -u nobody test -w /run/docker.sock` (deve retornar não zero); conferir `sudo ss -lntp` sem dockerd TCP. | Engine responde, socket não gravável por desprivilegiado, sem TCP. |
| 8 | Criar listeners Docker mapeados para 5432, 6379, 7233, 8233, 2375 e 2376 conforme abaixo; `bash tests/verify.sh docker-forward`. Reiniciar Docker, depois a VPS, recriar/trazer listeners e repetir. Testar filtro do host sem esconder bloqueio atrás do firewall externo. | Acesso local a todos e zero sessões externas, inclusive 5432→80. |
| 9 | `sudo stat -c '%U:%G %a' /srv/forge/{postgresql,redis}` inicialmente; criar arquivo sentinela nos dois, registrar hash e alterar ownership de um diretório para UID de teste. Reaplicar e comparar. | Inicial root:root 700; hash e ownership posterior intactos. Remover sentinelas e restaurar ownership no laboratório. |
| 10 | `bash tests/verify.sh capacity`; comparar `nproc`, `/proc/meminfo`, `lsblk -b`, `df -B1 /srv/forge`. | JSON observado/esperado, bytes/GB, diferença por déficit e espaço livre separado; unitários cobrem a fronteira. |
| 11 | `bash tests/verify.sh updates`; `sudo unattended-upgrade --dry-run` e `apt-config dump`; conferir origens elegíveis de segurança. Criar `/var/run/reboot-required` temporário apenas se inexistente, executar `sudo /usr/local/sbin/forge-host-report health` e limpar a sentinela criada. | Segurança automática; reboot automático false; flag registrada no relatório. |
| 12 | Com imagem de teste local, criar contêiner que gere 45 MiB stdout (sem segredos); conferir `docker inspect` de `LogConfig`, `LogPath` e arquivos de rotação via console. | driver json-file, max-size=10m, max-file=3, no máximo três arquivos incluindo ativo. |
| 13 | `bash tests/verify.sh health`; conferir `systemctl cat forge-host-health.timer`, próximos disparos e registros após cinco minutos. | Timer 5 min; journal dos serviços, disco e memória; unitários simulam limiares sem consumir recursos. |
| 14 | Reaplicar duas vezes seguidas em ambiente estável com `bash tests/verify.sh convergence`; reiniciar pelo console, esperar a tailnet estabilizar, repetir. | Recap `changed=0 failed=0 unreachable=0` nas repetições; erros não mascarados. |
| 15 | Em bootstrap descartável, usar sentinela secreta como chave inválida (nunca chave real), redirecionar saída sanitizada para arquivo local, esperar falha; procurar sentinela na saída, status Git, journal e evidências. | Zero ocorrências; dados sensíveis não capturados. Apagar arquivo de teste depois. |
| 16 | `bash tests/verify.sh docs`; registrar resultados reais, versões, roteiro e commits/PR. | Documentação, exemplos e evidências de todos os casos; commits atômicos. |

### Listeners para as provas de firewall e logs

Use somente a VPS descartável. Carregue previamente uma imagem de teste confiável que contenha `httpd`, `sh`, `head` (por exemplo BusyBox de digest fixado pelo operador). Sem usar imagem de aplicação ou credenciais. Defina `TEST_IMAGE` com a referência local confirmada, sem pull automático. Confirme ausência de contêineres/portas em conflito antes de criar.

```sh
# local no console da VPS descartável; cada mapeamento tem listener real no TCP 80 interno
for port in 80 443 5432 6379 7233 8233 2375 2376; do
  sudo docker run --pull=never -d --name "forge-probe-$port" \
    -p "$port:80" "$TEST_IMAGE" httpd -f -p 80
done
# cada porta privada deve responder LOCALMENTE; externamente bloqueada
for port in 5432 6379 7233 8233 2375 2376; do
  curl --connect-timeout 3 -sS -o /dev/null "http://127.0.0.1:$port/" || exit 1
done
# teste de rotação >40 MiB, sem dados reais
sudo docker run --pull=never --name forge-log-probe "$TEST_IMAGE" sh -c 'head -c 47185920 /dev/zero | tr "\000" A; echo' >/dev/null
sudo docker inspect --format '{{json .HostConfig.LogConfig}} {{.LogPath}}' forge-log-probe
logpath=$(sudo docker inspect --format '{{.LogPath}}' forge-log-probe)
sudo find "$(dirname "$logpath")" -maxdepth 1 -name '*-json.log*' -printf '%f %s\n'
```

O listener da porta 443 é HTTP de teste, não prova TLS; a entrega de certificados é LSAC-25. Para UDP, use um listener UDP descartável (por exemplo Python `socket` que responde a uma mensagem sentinela, nas portas 53 e 6379), prove resposta local e ausência de resposta na sonda em ambas as famílias. Para comprovar que o firewall **local** bloqueia independentemente do provedor, monte uma rede privada isolada de laboratório dual-stack com uma interface não confiável (não `tailscale0`/`docker0`/`br-*`) e outra máquina de sonda; a sonda precisa conseguir alcançar os listeners permitidos nessa interface, mas não os privados. Inspecione a avaliação do hook com trace nft temporário nessa rede, sem abrir portas públicas no provedor. Não conte indisponibilidade de listener, DNS ou rota como prova de bloqueio. Não relaxe a barreira externa da VPS real.

### Limpeza

Remova apenas os contêineres criados pela prova: `sudo docker rm -f forge-probe-80 forge-probe-443 forge-probe-5432 forge-probe-6379 forge-probe-7233 forge-probe-8233 forge-probe-2375 forge-probe-2376 forge-log-probe`. Pare listeners UDP, remova regras temporárias de trace, apague sentinelas e arquivos de evidência temporários que contenham informações privadas. Não execute prune, não remova volumes nem desconecte o nó do Tailscale. Reinicialize/reaplique e confira o estado final. Registre a remoção dos containers, o estado dos timers e o recap.

## Recuperação pelo console

Se a tailnet cair, não abrir SSH público: acessar o console, consultar `systemctl status forge-firewall tailscaled ssh`, `sudo nft list table inet forge_guard`, `sudo sshd -t` e logs locais. Corrigir a configuração/rede e iniciar a unidade afetada pelo console. Se o arquivo Forge de SSH estiver inválido, corrigir pelo console ou remover **somente** o drop-in recém instalado, validar `sshd -t` e recarregar `ssh`; mantenha o firewall público bloqueado e a ACL. Depois de recuperar a tailnet, conferir fingerprint e repetir a prova independente antes de reaplicar. Não executar rollback de toda a rede indiscriminadamente.

## Entrega e escopo

A implementação está **pendente de validação Ansible real, dos testes VPS acima e de commits/PR**. O playbook não faz deploy; Kamal, GHCR, TLS, PostgreSQL, Redis, Temporal, runner e backups pertencem aos cards dependentes. Sugestão de commits atômicos: `feat(infra): bootstrap private forge administration`, `feat(infra): configure guarded docker runtime and host maintenance`, `test(infra): add provisioning verification and recovery runbook`. Os resultados acima são expectativas, não resultados de execução.
