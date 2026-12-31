"""Collect sanitized observations on the staging VPS. Never restart a service."""

import hashlib
import json
import os
import re
import sys
import uuid
from pathlib import Path

from services import (
    IMAGES,
    ROOT,
    await_namespace,
    healthy,
    indexed_run,
    preflight,
    run,
    sql,
    temporal_cli,
    verify,
)

pg, redis, temporal = ["forge-control-plane-" + s for s in ("postgres", "redis", "temporal")]
private = ROOT / "secrets"


def cli(*args):
    return json.loads(temporal_cli("kamal", private, *args) or "null")


def namespace_id():
    return cli("operator", "namespace", "describe")["namespaceInfo"]["id"]


def collect(phase, probe):
    passwords = preflight(ROOT)
    verify(pg)
    if not healthy(temporal_cli("kamal", private, "operator", "cluster", "health")):
        raise SystemExit("frontend unavailable")
    if phase == "audit":
        folder = Path(sys.argv[2])
        files = [folder / name for name in ("before.json", "recreated.json", "reboot.json", "operation.log")]
        files.extend(Path(name) for name in run("git", "ls-files").splitlines())
        for file in files:
            content = file.read_bytes()
            if any(value.encode() in content for value in passwords.values()) or any(
                (private / kind / "key.pem").read_bytes().strip() in content for kind in ("client", "server")
            ):
                raise SystemExit("secret detected")
        print("ok C14 passed")
        return
    if phase == "namespace":
        print(await_namespace(cli))
        return
    routes = run("docker", "exec", "kamal-proxy", "kamal-proxy", "list")
    if not routes or re.search(r"postgres|redis|temporal|:(5432|6379|7233)\b", routes, re.I):
        raise SystemExit("check proxy routes")
    containers = []
    for name in (pg, redis, temporal):
        info = json.loads(run("docker", "inspect", name))[0]
        if info["HostConfig"]["PortBindings"] or info["HostConfig"]["NetworkMode"] != "kamal":
            raise SystemExit("unexpected network or port binding")
        if info["Config"]["Image"] != IMAGES[name.removeprefix("forge-control-plane-")]:
            raise SystemExit("unexpected image")
        logs = run("docker", "logs", name, combined=True)
        if any(secret in logs for secret in passwords.values()) or "PRIVATE KEY-----" in logs:
            raise SystemExit("credentials in logs")
        containers.append(info["Id"])

    def cache(*args):
        return run(
            "docker",
            "exec",
            "-e",
            "REDISCLI_AUTH",
            redis,
            "redis-cli",
            "--user",
            "forge",
            "-e",
            *args,
            env=dict(os.environ, REDISCLI_AUTH=passwords["redis"]),
        )

    if phase == "before":
        sql(
            pg,
            f"CREATE TABLE forge.lsac26_probe (id uuid PRIMARY KEY); INSERT INTO forge.lsac26_probe VALUES ('{probe}');",
            "forge",
        )
        if cache("SET", probe, probe, "NX") != "OK":
            raise SystemExit("key exists")
        started = cli(
            "workflow",
            "start",
            "--workflow-id",
            probe,
            "--task-queue",
            probe,
            "--type",
            "Probe",
        )
    rid = indexed_run("kamal", private, probe)
    if phase == "before" and started["runId"] != rid:
        raise SystemExit("unexpected run ID")
    event = cli("workflow", "show", "--workflow-id", probe, "--run-id", rid)["events"][0]
    if "WORKFLOW_EXECUTION_STARTED" not in str(event):
        raise SystemExit("missing initial event")
    print(
        json.dumps(
            dict(
                phase=phase,
                proxy_routes=0,
                boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                containers=containers,
                postgres=sql(pg, "SELECT id FROM forge.lsac26_probe", "forge"),
                redis=json.loads(cache("--json", "GET", probe)),
                namespace=namespace_id(),
                run=rid,
                event=hashlib.sha256(json.dumps(event, sort_keys=True).encode()).hexdigest(),
            )
        )
    )


if __name__ == "__main__":
    phase = sys.argv[1]
    if phase not in ("before", "recreated", "reboot", "namespace", "audit"):
        raise SystemExit("namespace | before | recreated | reboot | audit")
    collect(phase, None if phase in ("namespace", "audit") else str(uuid.UUID(sys.argv[2])))
