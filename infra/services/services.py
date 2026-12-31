"""Host-side steps. Run as root from a trusted checkout."""

import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

IMAGES = json.loads(Path(__file__).with_name("images.json").read_text())
DATABASES = ("forge", "temporal", "temporal_visibility")
VERSIONS = {"temporal": "1.18", "temporal_visibility": "1.9"}
ROOT = Path("/srv/forge")


def validate(images):
    for key, tag in dict(
        postgres="postgres:17",
        redis="redis:7-alpine",
        temporal="temporalio/server:1.29.1",
        tools="temporalio/admin-tools:1.29.1-tctl-1.18.4-cli-1.5.0",
    ).items():
        if not re.fullmatch(re.escape(tag) + "@sha256:[a-f0-9]{64}", images[key]):
            raise ValueError(key)


def run(*args, stdin=None, env=None, combined=False, timeout=None):
    result = subprocess.run(
        args,
        input=stdin,
        timeout=timeout,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT if combined else subprocess.PIPE,
        env=env,
    )
    if result.returncode:
        raise RuntimeError(f"{args[0]} failed ({result.returncode})")
    return result.stdout.removesuffix("\n")


def temporal_cli(net, private, *args, auth=True, timeout=30):
    flags = ["--tls-cert-path", "/client/cert.pem", "--tls-key-path", "/client/key.pem"] if auth else []
    return run(
        "docker",
        "run",
        "--rm",
        "--network",
        net,
        "-v",
        f"{private}/client:/client:ro",
        "-v",
        f"{private}/server/ca.pem:/ca.pem:ro",
        "--entrypoint",
        "temporal",
        IMAGES["tools"],
        "--address",
        "temporal:7233",
        "--tls-ca-path",
        "/ca.pem",
        *flags,
        "--namespace",
        "forge",
        "--output",
        "json",
        *args,
        timeout=timeout,
    )


def await_namespace(cli):
    def ids():
        return [
            entry["namespaceInfo"]["id"]
            for entry in cli("operator", "namespace", "list")
            if entry["namespaceInfo"]["name"] == "forge"
        ]

    existing = ids()
    if not existing:
        cli("operator", "namespace", "create", "--retention", "72h")
        until = time.monotonic() + 120
        while not existing:
            if time.monotonic() >= until:
                raise TimeoutError("namespace")
            time.sleep(1)
            existing = ids()
    (identity,) = existing
    return identity


def indexed_run(net, private, workflow_id):
    until = time.monotonic() + 120
    while time.monotonic() < until:
        rows = json.loads(
            temporal_cli(
                net,
                private,
                "workflow",
                "list",
                "--query",
                f"WorkflowId='{workflow_id}'",
                timeout=until - time.monotonic(),
            )
        )
        if len(rows) == 1 and time.monotonic() < until:
            return rows[0]["execution"]["runId"]
        time.sleep(1)
    raise TimeoutError("visibility")


def healthy(output):
    return json.loads(output).get("status") == "SERVING"


def preflight(root):
    validate(IMAGES)
    for name, marker in (("postgresql", "PG_VERSION"), ("redis", "appendonlydir")):
        directory = root / name
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError(name)
        if any(directory.iterdir()):
            if (directory / marker).is_symlink():
                raise ValueError(marker)
            if name == "postgresql":
                if (directory / marker).read_text().strip() != "17" or not (
                    directory / "global/pg_control"
                ).is_file():
                    raise ValueError("unknown cluster")
            elif not (directory / marker / "appendonly.aof.manifest").is_file():
                raise ValueError("unknown Redis data")
            if not (root / f".forge-{name}").is_file():
                raise ValueError("unmanaged data")
    secrets = root / "secrets"
    if secrets.is_symlink() or secrets.stat().st_mode & 0o077:
        raise ValueError("private secrets directory required")
    passwords = {}
    for key in ["postgres", "redis"] + [f"{db}_{role}" for db in DATABASES for role in ("app", "migrator")]:
        file = secrets / key
        value = file.read_text().strip()
        if (
            file.is_symlink()
            or file.stat().st_mode & 0o077
            or not re.fullmatch("[0-9a-f]{64}", value)
            or value in passwords.values()
        ):
            raise ValueError(key)
        passwords[key] = value
    for kind in ("server", "client"):
        folder = secrets / kind
        cert, key = folder / "cert.pem", folder / "key.pem"
        if key.stat().st_mode & 0o077:
            raise ValueError("private key permissions")
        for purpose in ["sslserver", "sslclient"] if kind == "server" else ["sslclient"]:
            flags = ["-verify_hostname", "temporal"] if purpose == "sslserver" else []
            run(
                "openssl",
                "verify",
                "-CAfile",
                secrets / "server/ca.pem",
                "-purpose",
                purpose,
                *flags,
                cert,
            )
        if run("openssl", "x509", "-in", cert, "-pubkey", "-noout") != run(
            "openssl", "pkey", "-in", key, "-passin", "pass:", "-pubout"
        ):
            raise ValueError("certificate mismatch")
    return passwords


def prepare(root, passwords):
    secrets = root / "secrets"
    for name in ("postgresql", "redis"):
        (root / f".forge-{name}").touch()
    digest = hashlib.sha256(passwords["redis"].encode()).hexdigest()
    files = {
        "users.acl": f"user default off\nuser forge on #{digest} ~* &* +@all -@admin -@dangerous\n",
        "postgres.env": f"POSTGRES_PASSWORD={passwords['postgres']}\n",
        "temporal.env": f"""DB=postgres12
POSTGRES_SEEDS=postgres
POSTGRES_USER=temporal_app
POSTGRES_PWD={passwords["temporal_app"]}
VISIBILITY_POSTGRES_USER=temporal_visibility_app
VISIBILITY_POSTGRES_PWD={passwords["temporal_visibility_app"]}
TEMPORAL_TLS_REQUIRE_CLIENT_AUTH=true
TEMPORAL_TLS_SERVER_CERT=/tls/cert.pem
TEMPORAL_TLS_SERVER_KEY=/tls/key.pem
TEMPORAL_TLS_SERVER_CA_CERT=/tls/ca.pem
TEMPORAL_TLS_INTERNODE_SERVER_NAME=temporal
TEMPORAL_TLS_FRONTEND_CERT=/tls/cert.pem
TEMPORAL_TLS_FRONTEND_KEY=/tls/key.pem
TEMPORAL_TLS_CLIENT1_CA_CERT=/tls/ca.pem
TEMPORAL_TLS_FRONTEND_SERVER_NAME=temporal
""",
    }
    for name, content in files.items():
        file = secrets / name
        if file.exists():
            if (
                file.is_symlink()
                or file.read_text() != content
                or (name != "users.acl" and file.stat().st_mode & 0o077)
            ):
                raise ValueError("reconcile existing " + name)
            continue
        with file.open("x") as out:
            out.write(content)
        file.chmod(0o444 if name == "users.acl" else 0o600)


def sql(pg, query, db="postgres"):
    return run(
        "docker",
        "exec",
        "-i",
        pg,
        "psql",
        "-XqAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        db,
        stdin=query,
    )


def bootstrap(pg, passwords):
    for db in DATABASES:
        for role in (db + "_migrator", db + "_app"):
            if not sql(pg, f"SELECT 1 FROM pg_roles WHERE rolname='{role}'"):
                sql(
                    pg,
                    f"""SET log_statement='none';
SET log_min_error_statement='panic';
SET log_min_duration_statement=-1;
CREATE ROLE {role} LOGIN PASSWORD '{passwords[role]}';""",
                )
        if not sql(pg, f"SELECT 1 FROM pg_database WHERE datname='{db}'"):
            sql(pg, f"CREATE DATABASE {db} OWNER {db}_migrator")
        if (
            sql(
                pg,
                f"SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='{db}'",
            )
            != db + "_migrator"
        ):
            raise ValueError("unexpected owner")
        sql(
            pg,
            f"""REVOKE ALL ON DATABASE {db} FROM PUBLIC;
GRANT CONNECT ON DATABASE {db} TO {db}_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;""",
            db,
        )
    for db in ("postgres", "template1"):
        sql(pg, f"REVOKE CONNECT ON DATABASE {db} FROM PUBLIC")


def grants(pg, db):
    for schema in ["forge", "auth"] if db == "forge" else ["public"]:
        sql(
            pg,
            f"""GRANT USAGE ON SCHEMA {schema} TO {db}_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {schema} TO {db}_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {schema} TO {db}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE {db}_migrator IN SCHEMA {schema}
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {db}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE {db}_migrator IN SCHEMA {schema}
GRANT USAGE, SELECT ON SEQUENCES TO {db}_app;""",
            db,
        )

    if db != "forge":
        sql(pg, f"REVOKE INSERT, UPDATE, DELETE ON schema_version, schema_update_history FROM {db}_app", db)


def migrate(pg, network, db, passwords):
    dataset = "visibility" if db == "temporal_visibility" else "temporal"
    folder = "/etc/temporal/schema/postgresql/v12/" + dataset + "/versioned"
    role = db + "_migrator"
    command = [
        "docker",
        "run",
        "--rm",
        "--network",
        network,
        "--entrypoint",
        "temporal-sql-tool",
        "-e",
        "SQL_PASSWORD",
        IMAGES["tools"],
        "--plugin",
        "postgres12",
        "--ep",
        "postgres",
        "-p",
        "5432",
        "-u",
        role,
        "--db",
        db,
    ]
    env = dict(os.environ, SQL_PASSWORD=passwords[role])
    if not sql(pg, "SELECT to_regclass('public.schema_version')", db):
        if sql(pg, "SELECT 1 FROM pg_tables WHERE schemaname='public'", db):
            raise ValueError("partial schema")
        run(*command, "setup-schema", "-v", "0.0", env=env)
    run(*command, "update-schema", "-d", folder, env=env)
    grants(pg, db)


def verify(pg):
    for db, version in VERSIONS.items():
        if sql(pg, "SELECT curr_version FROM schema_version", db) != version:
            raise ValueError(db)
        # PostgreSQL 17 catalog after applying both pinned 1.29.1 migration sets.
        columns = sql(
            pg,
            """SELECT md5(string_agg(
            concat_ws(':',table_name,column_name,data_type,is_nullable),
            ',' ORDER BY table_name COLLATE "C",column_name COLLATE "C"))
            FROM information_schema.columns WHERE table_schema='public'""",
            db,
        )
        expected = {
            "temporal": "19b7c9839d16749d2808d4b69dbb3e78",
            "temporal_visibility": "559fbbacdbdbf18e4187fd7bca2c0215",
        }
        if columns != expected[db]:
            raise ValueError("unexpected columns in " + db)


if __name__ == "__main__":
    os.umask(0o077)
    pg = "forge-control-plane-postgres"
    with (ROOT / ".services.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        passwords = preflight(ROOT)
        (phase,) = sys.argv[1:]
        if phase == "prepare":
            prepare(ROOT, passwords)
        elif phase == "bootstrap":
            bootstrap(pg, passwords)
        elif phase == "schemas":
            grants(pg, "forge")
            for db in VERSIONS:
                migrate(pg, "kamal", db, passwords)
            verify(pg)
        elif phase == "verify":
            verify(pg)
        else:
            raise SystemExit("prepare | bootstrap | schemas | verify")
        print(phase, "ok")
