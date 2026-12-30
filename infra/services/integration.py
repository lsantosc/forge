import json
import os
import secrets
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

from services import (
    DATABASES,
    await_namespace,
    bootstrap,
    grants,
    healthy,
    indexed_run,
    migrate,
    preflight,
    prepare,
    run,
    sql,
    temporal_cli,
    verify,
)

net = "lsac26-" + uuid.uuid4().hex[:12]
pg, redis, temporal = [net + "-" + name for name in ("postgres", "redis", "temporal")]
repo = Path.cwd().parents[1]


def wait(check, seconds=120):
    until = time.monotonic() + seconds
    while True:
        try:
            if check():
                return
        except RuntimeError:
            pass
        if time.monotonic() >= until:
            raise TimeoutError(check)
        time.sleep(2)


def rejected(check):
    try:
        check()
    except (RuntimeError, ValueError):
        return
    raise AssertionError("accepted invalid input")


def certificates():
    for kind in ("server", "client"):
        folder = private / kind
        folder.mkdir()
        if kind == "server":
            run(
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=test",
                "-keyout",
                private / "ca.key",
                "-out",
                folder / "ca.pem",
            )
        run(
            "openssl",
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=temporal",
            "-keyout",
            folder / "key.pem",
            "-out",
            folder / "request",
        )
        (folder / "extensions").write_text(
            "subjectAltName=DNS:temporal\nextendedKeyUsage=clientAuth"
            + (",serverAuth" if kind == "server" else "")
            + "\n"
        )
        run(
            "openssl",
            "x509",
            "-req",
            "-in",
            folder / "request",
            "-CA",
            private / "server/ca.pem",
            "-CAkey",
            private / "ca.key",
            "-set_serial",
            "2" if kind == "server" else "3",
            "-days",
            "1",
            "-extfile",
            folder / "extensions",
            "-out",
            folder / "cert.pem",
        )


def start(name):
    config = accessories[name]
    options = config["options"]
    args = [
        "docker",
        "run",
        "-d",
        "--network",
        net,
        "--name",
        net + "-" + name,
        "--network-alias",
        options["network-alias"],
    ]
    if "env-file" in options:
        args += ["--env-file", options["env-file"].replace("/srv/forge", str(root))]
    for volume in config["volumes"]:
        source, target = volume.split(":", 1)
        if source.startswith("/srv/forge/secrets"):
            source = source.replace("/srv/forge", str(root))
        else:
            source = net + "-" + name
        args += ["-v", source + ":" + target]
    run(*args, config["image"], *config.get("cmd", "").split())


def client(role, db, query):
    return run(
        "docker",
        "exec",
        "-e",
        "PGPASSWORD",
        pg,
        "psql",
        "-h",
        "postgres",
        "-U",
        role,
        "-d",
        db,
        "-XAt",
        "-v",
        "VERBOSITY=verbose",
        "-c",
        query,
        env=dict(os.environ, PGPASSWORD=passwords[role]),
    )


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


def cli(*args, auth=True):
    return temporal_cli(net, private, *args, auth=auth)


def history():
    return json.loads(cli("workflow", "show", "--workflow-id", net, "--run-id", rid))["events"][0]


def exercise():
    certificates()
    for key in ["postgres", "redis"] + [db + "_" + role for db in DATABASES for role in ("app", "migrator")]:
        (private / key).write_text(secrets.token_hex(32))
    passwords.update(preflight(root))
    for bad in ("redis/unknown", "postgresql/PG_VERSION"):
        path = root / bad
        path.write_text("16")
        previous = path.stat()
        rejected(lambda: preflight(root))
        assert path.read_text() == "16" and path.stat().st_uid == previous.st_uid
        path.unlink()
    prepare(root, passwords)
    for bad in ("postgres", "server/cert.pem", "client/key.pem"):
        path = private / bad
        original = path.read_bytes()
        path.write_bytes(b"invalid")
        rejected(lambda: preflight(root))
        path.write_bytes(original)
    prepare(root, passwords)
    start("postgres")
    start("redis")
    wait(lambda: client("postgres", "postgres", "select 1") == "1")
    wait(lambda: cache("PING") == "PONG")
    bootstrap(pg, passwords)
    for _ in range(2):
        url = "postgres://forge_migrator:" + passwords["forge_migrator"] + "@postgres:5432/forge"
        dep = (repo / "packages/db/node_modules/drizzle-orm").resolve()
        assert dep.is_dir()
        assert (
            run(
                "docker",
                "run",
                "--rm",
                "--network",
                net,
                "-e",
                "DATABASE_URL",
                "-v",
                f"{repo}/packages/db:/db:ro",
                "-v",
                f"{dep}:/node_modules/drizzle-orm:ro",
                "-w",
                "/db",
                "oven/bun:1.4.0",
                "bun",
                "migrate.ts",
                env=dict(os.environ, DATABASE_URL=url),
            )
            == "migration ok"
        )
    print("ok C3 passed")
    grants(pg, "forge")
    migrate(pg, net, "temporal", passwords)
    rejected(lambda: verify(pg))
    print("ok C6 passed")
    migrate(pg, net, "temporal_visibility", passwords)
    verify(pg)
    bootstrap(pg, passwords)
    for db in ("temporal", "temporal_visibility"):
        migrate(pg, net, db, passwords)
    verify(pg)
    for db, table in (("temporal", "shards"), ("temporal_visibility", "executions_visibility")):
        sql(pg, f"ALTER TABLE {table} RENAME TO missing", db)
        rejected(lambda: verify(pg))
        sql(pg, f"ALTER TABLE missing RENAME TO {table}", db)
        sql(
            pg,
            "ALTER TABLE schema_version RENAME COLUMN curr_version TO hidden; ALTER TABLE schema_version ADD COLUMN curr_version text DEFAULT '99.0'",
            db,
        )
        rejected(lambda: verify(pg))
        sql(
            pg,
            "ALTER TABLE schema_version DROP COLUMN curr_version; ALTER TABLE schema_version RENAME COLUMN hidden TO curr_version",
            db,
        )
    verify(pg)
    print("ok C5 passed")
    for db in DATABASES:
        role = db + "_app"
        schema = "forge" if db == "forge" else "public"
        client(db + "_migrator", db, f"CREATE TABLE {schema}.probe(id text)")
        client(role, db, f"INSERT INTO {schema}.probe VALUES ('{net}')")
        assert client(role, db, f"SELECT id FROM {schema}.probe") == net
        rejected(lambda: client(role, db, "CREATE SCHEMA forbidden"))
        for other in set(DATABASES) - {db}:
            rejected(lambda: client(role, other, "SELECT 1"))
    rejected(lambda: client("forge_app", "forge", "SELECT * FROM forge_migrations.__drizzle_migrations"))
    print("ok C4 passed")
    for db in ("temporal", "temporal_visibility"):
        rejected(lambda: client(db + "_app", db, "DELETE FROM schema_version WHERE false"))
    start("temporal")

    def health():
        return healthy(cli("operator", "cluster", "health"))

    wait(health)

    def parsed(*args):
        return json.loads(cli(*args) or "null")

    original = await_namespace(parsed)
    assert original and await_namespace(parsed) == original
    print("ok C7 passed")
    sql(pg, "ALTER SYSTEM SET log_error_verbosity='verbose'; SELECT pg_reload_conf()")
    invalid = secrets.token_hex(32)
    result = subprocess.run(
        [
            "docker",
            "exec",
            "-e",
            "PGPASSWORD",
            pg,
            "psql",
            "-h",
            "postgres",
            "-U",
            "forge_app",
            "-d",
            "forge",
            "-c",
            "SELECT 1",
        ],
        env=dict(os.environ, PGPASSWORD=invalid),
        capture_output=True,
        text=True,
    )
    assert result.returncode and "password authentication failed" in result.stderr
    assert invalid not in result.stderr + result.stdout
    assert "28P01" in run("docker", "logs", pg, combined=True)
    handshake = subprocess.run(
        [
            "docker",
            "exec",
            pg,
            "openssl",
            "s_client",
            "-connect",
            "temporal:7233",
            "-servername",
            "temporal",
            "-alpn",
            "h2",
            "-quiet",
        ],
        capture_output=True,
        timeout=10,
    )
    assert handshake.returncode and b"certificate required" in handshake.stderr, handshake.stderr[-180:]
    assert "NOAUTH" in run("docker", "exec", redis, "redis-cli", "PING")
    rejected(lambda: cli("operator", "cluster", "health", auth=False))
    print("ok C9 passed")
    assert json.loads(cli("operator", "namespace", "describe"))["namespaceInfo"]["id"] == original
    assert cache("SET", net, net + "  ") == "OK"
    wait(lambda: "forge" in cli("operator", "namespace", "describe"))
    global rid
    rid = json.loads(
        cli(
            "workflow",
            "start",
            "--workflow-id",
            net,
            "--task-queue",
            net,
            "--type",
            "Probe",
        )
    )["runId"]
    first = history()
    assert "WORKFLOW_EXECUTION_STARTED" in str(first)

    assert indexed_run(net, private, net) == rid
    output = ""
    for container in (temporal, redis, pg):
        run("docker", "stop", container)
        output += run("docker", "logs", container, combined=True)
        run("docker", "rm", container)
    for name in ("postgres", "redis", "temporal"):
        start(name)
    wait(lambda: client("forge_app", "forge", "SELECT id FROM forge.probe") == net)
    print("ok C10 passed")
    wait(lambda: json.loads(cache("--json", "GET", net)) == net + "  ")
    print("ok C11 passed")
    wait(health)
    assert history() == first
    print("ok C12 passed")
    assert indexed_run(net, private, net) == rid
    print("ok C13 passed")
    cli("workflow", "terminate", "--workflow-id", net)
    for container in (pg, redis, temporal):
        output += run("docker", "logs", container, combined=True)
    assert invalid not in output
    assert not any(value in output for value in passwords.values())
    print("ok C14 passed")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("enable assertions")
    accessories = json.loads(
        run(
            "ruby",
            "-rerb",
            "-ryaml",
            "-rjson",
            "-e",
            'puts JSON.generate(YAML.safe_load(ERB.new(File.read("deploy.yml")).result)["accessories"])',
            env=dict(os.environ, FORGE_HOST="192.0.2.1"),
        )
    )
    passwords = {}
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        private = root / "secrets"
        for folder in (private, root / "postgresql", root / "redis"):
            folder.mkdir()
        run("docker", "network", "create", "--internal", net)
        try:
            exercise()
        finally:
            for command in (
                ["rm", "-f", temporal, pg, redis],
                ["volume", "rm", pg, redis],
                ["network", "rm", net],
            ):
                subprocess.run(["docker", *command], capture_output=True)
