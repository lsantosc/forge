#!/usr/bin/env bash
# Local unit tests are safe. Every remote test requires explicit disposable target consent.
set -euo pipefail
cd "$(dirname "$0")/.."
check=${1:?provide a named verification check}
if [[ "$check" == unit ]]; then
  exec python3 -m unittest discover -s tests -p 'test_*.py' -v
fi
if [[ "$check" == syntax ]]; then
  ansible-playbook -i inventory/bootstrap.example.yml bootstrap.yml --syntax-check
  ansible-playbook -i inventory/host.example.yml provision.yml --syntax-check
  exit
fi
if [[ "$check" == docs ]]; then
  test -s README.md
  test -s inventory/bootstrap.example.yml
  test -s inventory/host.example.yml
  for section in 'Pré-requisitos' 'Bootstrap' 'Reaplicação' 'Evidências' 'Recuperação' 'Limpeza'; do
    grep -Fq "$section" README.md
  done
  exit
fi
[[ ${FORGE_DISPOSABLE_TEST:-} == yes ]] || { echo 'Refusing remote test: FORGE_DISPOSABLE_TEST=yes required' >&2; exit 2; }
: "${FORGE_TEST_HOST:?authorized tailnet IP}" "${FORGE_TEST_USER:?dedicated administrator}" "${FORGE_TEST_KEY:?private key path}" "${FORGE_TEST_INVENTORY:?private Ansible inventory}"
python3 -c 'import ipaddress,sys; assert ipaddress.ip_address(sys.argv[1]) in ipaddress.ip_network("100.64.0.0/10")' "$FORGE_TEST_HOST"
[[ $FORGE_TEST_USER =~ ^[a-z_][a-z0-9_-]*$ && $FORGE_TEST_USER != root ]]
ssh_opts=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=8 -o IdentitiesOnly=yes -i "$FORGE_TEST_KEY")
remote() { ssh "${ssh_opts[@]}" "$FORGE_TEST_USER@$FORGE_TEST_HOST" "$@"; }
reject() {
  local rc=0
  "$@" >/dev/null 2>&1 || rc=$?
  [[ $rc == 255 ]]
}
manual() { printf 'PENDING: %s. Execute the manual evidence procedure in README.md; this script does not certify it.\n' "$1" >&2; exit 2; }
probe() {
  : "${FORGE_TEST_PUBLIC_PROBE:?independent SSH probe alias without Tailscale}" "${FORGE_TEST_PUBLIC_V4:?public IPv4}"
  python3 -c 'import ipaddress,sys; assert ipaddress.ip_address(sys.argv[1]).version == 4' "$FORGE_TEST_PUBLIC_V4"
  ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$FORGE_TEST_PUBLIC_PROBE" python3 - "$FORGE_TEST_PUBLIC_V4" "$@" < tests/probe.py
  if [[ -n ${FORGE_TEST_PUBLIC_V6:-} ]]; then
    python3 -c 'import ipaddress,sys; assert ipaddress.ip_address(sys.argv[1]).version == 6' "$FORGE_TEST_PUBLIC_V6"
    ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$FORGE_TEST_PUBLIC_PROBE" python3 - "$FORGE_TEST_PUBLIC_V6" "$@" < tests/probe.py
  else
    echo 'PENDING: prove IPv6 separately (or no routable address + dual-stack lab)' >&2
    return 2
  fi
}
case "$check" in
  preflight) manual 'clean Ubuntu 22.04 / unmanaged Docker rejection and managed reapply';;
  ssh-allow) [[ $(remote sudo -n id -u) == 0 ]];;
  ssh-deny)
    : "${FORGE_TEST_BAD_KEY:?unrelated private key}" "${FORGE_TEST_DENIED_PROBE:?SSH alias of tailnet node denied by ACL}"
    [[ $(remote sudo -n id -u) == 0 ]]
    reject ssh "${ssh_opts[@]}" "root@$FORGE_TEST_HOST" true
    reject ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlMaster=no -o ConnectTimeout=8 -o PubkeyAuthentication=no -o PreferredAuthentications=password "$FORGE_TEST_USER@$FORGE_TEST_HOST" true
    reject ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlMaster=no -o ConnectTimeout=8 -o IdentitiesOnly=yes -i "$FORGE_TEST_BAD_KEY" "$FORGE_TEST_USER@$FORGE_TEST_HOST" true
    ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$FORGE_TEST_DENIED_PROBE" python3 - "$FORGE_TEST_HOST" --closed 22 < tests/probe.py
    ;;
  ssh-failure) manual 'bootstrap with wrong key, no SSH restriction applied, console available';;
  ssh-public)
    probe --closed 22
    manual 'repeat the external probe during bootstrap, after reboot and with tailscaled stopped from provider console'
    ;;
  public-ports)
    probe --open 80 443 --closed 22 23 53 3000 5432 6379 7233 8233 2375 2376 8080
    manual 'UDP and default deny verified against active listeners and independent host firewall'
    ;;
  docker-local)
    remote 'sudo -n docker info --format "{{.ServerVersion}}" >/dev/null && sudo -n stat -c "%U %a" /run/docker.sock | grep -Ex "root (660|600)" && ! sudo -n ss -lntp | grep -E "dockerd|:237[56][[:space:]]"'
    manual 'repeat after reboot; verify unprivileged user cannot write socket'
    ;;
  docker-forward)
    # Requires temporary mapped listeners created as documented; test actual host-level guard separately.
    remote 'for port in 5432 6379 7233 8233 2375 2376; do timeout 3 bash -c "</dev/tcp/127.0.0.1/$port" || exit 1; done'
    probe --closed 5432 6379 7233 8233 2375 2376
    manual 'repeat for 5432 mapped to internal 80 after Docker and host reboot, independent of provider edge filter'
    ;;
  persistence) manual 'initial modes, sentinels and service ownership before/after reapplication';;
  capacity)
    python3 -m unittest discover -s tests -p 'test_host_report.py' -v
    remote sudo -n /usr/local/sbin/forge-host-report capacity | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["expected"]=={"vcpu":8,"ram_bytes":32000000000,"disk_bytes":400000000000}; assert all(v>0 for v in x["observed"].values()); assert isinstance(x["filesystem_free_bytes"],int); assert x["warnings"]=={k:x["expected"][k]-v for k,v in x["observed"].items() if v<x["expected"][k]}'
    ;;
  updates)
    remote 'apt-config dump | grep -F "Unattended-Upgrade::Automatic-Reboot \"false\";" && systemctl is-enabled apt-daily-upgrade.timer && systemctl is-active apt-daily-upgrade.timer'
    manual 'unattended-upgrade --dry-run and reboot-required observation'
    ;;
  logs) manual 'generate >40 MiB in a disposable container and count active+rotated files';;
  health)
    python3 -m unittest discover -s tests -p 'test_host_report.py' -v
    remote 'systemctl is-enabled forge-host-health.timer && systemctl is-active forge-host-health.timer && sudo -n systemctl start forge-host-health.service && sudo -n journalctl -u forge-host-health.service -n 10 --no-pager -o cat | grep -F "memory_available_percent"'
    ;;
  convergence)
    for attempt in 1 2; do
      result=$(ANSIBLE_NOCOLOR=1 ansible-playbook -i "$FORGE_TEST_INVENTORY" provision.yml)
      printf '%s\n' "$result"
      printf '%s\n' "$result" | grep -E 'changed=0 +unreachable=0 +failed=0'
    done
    manual 'repeat the two invocations after reboot';;
  secrets) manual 'sentinel failure and absence in output, journal and Git';;
  *) echo "Unknown check: $check" >&2; exit 2;;
esac
