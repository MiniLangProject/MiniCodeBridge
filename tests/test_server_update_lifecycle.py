"""Exercise the real update shell and dotenv helpers with a fixture Docker CLI.

These are lifecycle/command-boundary checks, not a claim of Docker or MySQL
execution. Real MySQL import checks live in test_mysql_migration.py.
"""

import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

import pytest


pytest.importorskip("fcntl", reason="The deployment updater requires a Unix Docker host")
pytestmark = pytest.mark.skipif(shutil.which("bash") is None, reason="Bash is required")
ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "installers/server/update_server.sh"
VERSION = "0.1.0.fixture19"
SIGNING_SECRET = "fixture-signing-secret-that-must-remain-private"
APP_PASSWORD = "fixture-existing-database-password"
ROOT_PASSWORD = "fixture-existing-root-password"
CONTAINER_SECRET = "fixture-container-secret-never-print"


DOCKER_FIXTURE = r'''import json
import os
from pathlib import Path
import sys

program, arguments = Path(sys.argv[0]).name, sys.argv[1:]
case = os.environ["UPDATE_FIXTURE_CASE"]
with open(os.environ["UPDATE_FIXTURE_CALLS"], "a") as log:
    log.write(json.dumps([program, arguments]) + "\n")
if program == "sudo":
    os.execvp(arguments[0], arguments)
assert not any(key.startswith("MCB_") for key in os.environ), "Inherited MCB settings reached Docker"
if arguments[:2] == ["context", "show"]:
    print("default")
elif arguments[:2] == ["context", "inspect"]:
    endpoint = "tcp://unrelated-host:2376" if case == "remote_engine" else "unix:///var/run/docker.sock"
    print(json.dumps([{"Endpoints": {"docker": {"Host": endpoint}}}]))
elif arguments[:2] == ["ps", "-aq"]:
    print("existing-server-id")
elif arguments[:2] == ["ps", "-q"]:
    assert arguments[2:] == ["--filter", "volume=minicodebridge_bridge-data"]
    if case == "other_writer":
        print("other-sqlite-writer")
elif arguments and arguments[0] == "inspect":
    assert arguments[-1] == "existing-server-id"
    if "Config.Env" in arguments[2]:
        values = ["PRIVATE_VALUE=fixture-container-secret-never-print"]
        if case in ("mysql", "missing_password"):
            values.append("MCB_DATABASE_BACKEND=mysql")
        # Legacy containers have no backend variable at all.
        print(json.dumps(values))
    else:
        print("another-data-volume" if case == "wrong_volume" else "minicodebridge_bridge-data")
elif arguments and arguments[0] == "compose":
    assert arguments[1:9] == ["--project-name", "minicodebridge", "--env-file", ".env",
                              "-f", "installers/server/compose.app.yaml",
                              "-f", "installers/server/compose.docker-proxy.yaml"]
    operation = arguments[9:]
    assert operation, arguments
    if operation[0] == "run":
        # This process deliberately consumes stdin. The updater must supply
        # /dev/null, even when its own script is delivered through stdin.
        assert sys.stdin.read() == "", "Import consumed the remaining shell script"
        assert operation[:7] == ["run", "--rm", "--no-deps", "-T", "-e", "MCB_DATABASE_BACKEND=mysql", "server"]
        assert operation[7:12] == ["python", "-m", "minicodebridge.migration", "--source", "/data/minicodebridge.sqlite3"]
        assert operation[12] == "--backup" and operation[13].startswith("/data/backups/pre-mysql-")
        assert "MCB_DATABASE_BACKEND=sqlite" in Path(".env").read_text()
        if case == "import_failure":
            sys.exit(12)
        print('{"verified":true}')
    elif operation[0] == "up":
        if operation[-1] == "mysql":
            assert "--no-recreate" in operation and "--wait" in operation
            if case == "mysql_unhealthy":
                sys.exit(13)
        elif operation[-1] == "server":
            assert "--no-deps" in operation and "--wait" in operation
            assert "MCB_DATABASE_BACKEND=mysql" in Path(".env").read_text()
        else:
            raise AssertionError("Unexpected service replacement")
    elif operation[0] == "exec":
        assert operation[:5] == ["exec", "-T", "server", "python", "-c"]
        assert operation[-1] == "0.1.0.fixture19", "Health check is pinned to an obsolete version"
        if case == "health_failure":
            sys.exit(14)
        print("Server 0.1.0.fixture19 ist bereit.")
    elif operation not in (["config", "--quiet"], ["build", "server"], ["stop", "server"], ["ps"]):
        raise AssertionError("Unexpected or destructive Compose operation")
else:
    raise AssertionError("Unexpected fixture command")
'''


def run_update(tmp_path, case):
    root = tmp_path / "existing checkout"
    installers = root / "installers/server"
    installers.mkdir(parents=True)
    for name in ("setup_mysql.py", "migrate_proxy_trust.py", "deploy_existing_caddy.py",
                 "compose.app.yaml", "compose.docker-proxy.yaml"):
        shutil.copyfile(ROOT / "installers/server" / name, installers / name)
    module = root / "server/minicodebridge/__init__.py"
    module.parent.mkdir(parents=True)
    module.write_text(f"__version__ = {VERSION!r}\n")
    original = (
        "# Existing deployment; preserve this comment.\n"
        f"MCB_SECRET_KEY={SIGNING_SECRET}\n"
        "MCB_PROXY_NETWORK=existing-proxy\n"
        "MCB_TRUSTED_PROXIES=127.0.0.1/32\n"
        "MCB_TRUSTED_HOSTS=bridge.example.com,127.0.0.1\n"
        "OPERATOR_NOTE='$(touch must-not-execute)'\n"
    )
    if case in {"mysql", "missing_password", "backend_mismatch"}:
        original += (
            "MCB_DATABASE_BACKEND=mysql\nMCB_MYSQL_HOST=mysql\nMCB_MYSQL_PORT=3306\n"
            "MCB_MYSQL_DATABASE=minicodebridge\nMCB_MYSQL_USER=minicodebridge\n"
        )
        if case != "missing_password":
            original += f"MCB_MYSQL_PASSWORD={APP_PASSWORD}\nMCB_MYSQL_ROOT_PASSWORD={ROOT_PASSWORD}\n"
    environment_file = root / ".env"
    environment_file.write_text(original)
    environment_file.chmod(0o600)
    original_owner = (environment_file.stat().st_uid, environment_file.stat().st_gid)
    binary = root / "fixture-bin"
    binary.mkdir()
    for name in ("docker", "sudo"):
        executable = binary / name
        executable.write_text(f"#!{sys.executable}\n" + DOCKER_FIXTURE)
        executable.chmod(0o700)
    environment = {key: value for key, value in os.environ.items()
                   if not key.startswith(("MCB_", "DOCKER_"))}
    calls = root / "calls.jsonl"
    environment.update(
        PATH=str(binary) + os.pathsep + os.environ["PATH"],
        UPDATE_FIXTURE_CASE=case, UPDATE_FIXTURE_CALLS=str(calls),
        MCB_DATABASE_BACKEND="inherited-must-be-cleared",
        MCB_MYSQL_PASSWORD="inherited-must-not-replace-private-file",
    )
    result = subprocess.run(["bash"], input=SCRIPT.read_text(), cwd=root, env=environment,
                            capture_output=True, text=True, timeout=30)
    commands = [json.loads(line) for line in calls.read_text().splitlines()]
    operations = [arguments[9:] for program, arguments in commands
                  if program == "docker" and arguments and arguments[0] == "compose"]
    current = environment_file.read_text()
    output = result.stdout + result.stderr
    secrets = [SIGNING_SECRET, APP_PASSWORD, ROOT_PASSWORD, CONTAINER_SECRET]
    secrets.extend(re.findall(r"^MCB_MYSQL_(?:ROOT_)?PASSWORD=(.+)$", current, re.MULTILINE))
    assert all(value not in output for value in secrets)
    assert f"MCB_SECRET_KEY={SIGNING_SECRET}\n" in current
    assert "# Existing deployment; preserve this comment.\n" in current
    assert not (root / "must-not-execute").exists()
    assert stat.S_IMODE(environment_file.stat().st_mode) == 0o600
    assert (environment_file.stat().st_uid, environment_file.stat().st_gid) == original_owner
    return root, original, current, operations, result


def test_legacy_update_imports_then_activates_and_keeps_private_backups(tmp_path):
    root, original, current, operations, result = run_update(tmp_path, "sqlite")
    assert result.returncode == 0, result.stderr
    assert "Update abgeschlossen." in result.stdout
    assert f"Server {VERSION} ist bereit." in result.stdout
    assert "MCB_DATABASE_BACKEND=mysql\n" in current
    preparation, = [path for path in (root / "instance").glob("env-before-mysql-*.bak")
                    if not path.name.startswith("env-before-mysql-cutover-")]
    cutover, = (root / "instance").glob("env-before-mysql-cutover-*.bak")
    assert preparation.read_text() == original
    assert cutover.read_text() == current.replace("MCB_DATABASE_BACKEND=mysql", "MCB_DATABASE_BACKEND=sqlite")
    assert all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in (preparation, cutover))
    actions = [operation[0] for operation in operations]
    assert actions.index("build") < actions.index("stop") < actions.index("run") < actions.index("exec")
    assert sum(action == "run" for action in actions) == 1
    assert operations[-1] == ["ps"]


def test_already_mysql_update_keeps_credentials_and_skips_sqlite_import(tmp_path):
    root, original, current, operations, result = run_update(tmp_path, "mysql")
    assert result.returncode == 0, result.stderr
    assert current == original
    assert not list((root / "instance").glob("env-before-*.bak"))
    assert not any(operation[0] in {"run", "stop"} for operation in operations)
    assert any(operation[0] == "up" and operation[-1] == "server" for operation in operations)
    assert "Update abgeschlossen." in result.stdout


@pytest.mark.parametrize("case", ["wrong_volume", "missing_password", "remote_engine", "backend_mismatch"])
def test_invalid_existing_installation_stops_before_changing_configuration_or_services(tmp_path, case):
    root, original, current, operations, result = run_update(tmp_path, case)
    assert result.returncode != 0
    assert current == original and operations == []
    assert not list((root / "instance").glob("env-before-*.bak"))
    assert "Update abgeschlossen." not in result.stdout


@pytest.mark.parametrize("case", ["import_failure", "mysql_unhealthy", "other_writer"])
def test_failed_migration_never_activates_mysql_or_restarts_the_application(tmp_path, case):
    _root, _original, current, operations, result = run_update(tmp_path, case)
    assert result.returncode != 0
    assert "MCB_DATABASE_BACKEND=sqlite\n" in current
    assert not any(operation[0] == "up" and operation[-1] == "server" for operation in operations)
    assert sum(operation[0] == "run" for operation in operations) == int(case == "import_failure")
    assert (any(operation[0] == "stop" for operation in operations)) == (case != "mysql_unhealthy")
    assert "Update abgeschlossen." not in result.stdout


def test_failed_health_after_cutover_does_not_restore_stale_sqlite(tmp_path):
    _root, _original, current, operations, result = run_update(tmp_path, "health_failure")
    assert result.returncode != 0
    assert "MCB_DATABASE_BACKEND=mysql\n" in current
    assert sum(operation[0] == "run" for operation in operations) == 1
    assert sum(operation[0] == "stop" for operation in operations) == 1
    assert operations[-1][0] == "exec"
    assert "Update abgeschlossen." not in result.stdout
