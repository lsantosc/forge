set -eu
: "${FORGE_STAGING_EVIDENCE:?staging observations required}"
python3 - <<'PY'
import ipaddress, json, os, socket, uuid
from pathlib import Path
if not __debug__: raise SystemExit("enable assertions")
folder=Path(os.environ["FORGE_STAGING_EVIDENCE"])
rows=[]
for phase in ["before","recreated","reboot"]:
    row=json.loads((folder/(phase+".json")).read_text())
    assert row["phase"]==phase and len(set(row["containers"]))==3
    assert row["proxy_routes"]==0
    rows.append(row)
a,b,c=rows
assert set(a["containers"]).isdisjoint(b["containers"])
assert a["boot"]==b["boot"]!=c["boot"]
for host in os.environ["FORGE_PUBLIC_IPS"].split(","):
    assert ipaddress.ip_address(host).is_global
    with socket.create_connection((host,443),timeout=4): pass
    for port in (5432,6379,7233):
        try: conn=socket.create_connection((host,port),timeout=4)
        except (ConnectionRefusedError,TimeoutError): continue
        conn.close()
        raise SystemExit("public service")
print("ok C8 passed")
probe=str(uuid.UUID(a["postgres"]))
assert all(row["postgres"]==probe for row in rows)
print("ok C10 passed")
assert all(row["redis"]==probe for row in rows)
print("ok C11 passed")
assert all(len(row["event"])==64 and row["event"]==a["event"] and row["namespace"]==a["namespace"] for row in rows)
print("ok C12 passed")
assert all(row["run"]==str(uuid.UUID(a["run"])) for row in rows)
print("ok C13 passed")
PY
grep -Fxq 'ok C14 passed' "$FORGE_STAGING_EVIDENCE/audit.txt"
echo 'ok C14 passed'
test -s infra/services/README.md
test "$(gh pr view --json headRefOid --jq .headRefOid)" = "$(git rev-parse HEAD)"
body=$(gh pr view --json body --jq .body)
for phase in before recreated reboot; do
  printf '%s\n' "$body" | grep -Fq "$(cat "$FORGE_STAGING_EVIDENCE/$phase.json")"
done
base=$(gh pr view --json baseRefOid --jq .baseRefOid)
git diff --name-only "$base"...HEAD | grep -Fxq infra/services/README.md
git log --format=%s "$base"..HEAD | grep -q '^feat(infra):'
echo 'ok C15 passed'
