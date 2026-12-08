"""Private environment and deployment checks; no Docker daemon is started."""

import importlib.util
import os
from pathlib import Path
import re
import stat
import subprocess

import pytest


pytest.importorskip("fcntl", reason="Deployment environment updates require a Unix Docker host")
ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "installers/server/setup_mysql.py"
spec = importlib.util.spec_from_file_location("mysql_deployment_setup", SCRIPT)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
LEGACY = b"# Existing deployment\nMCB_SECRET_KEY=existing-signing-secret\nMCB_PROXY_NETWORK=sites_default\n"


def write_environment(root, content=LEGACY):
    path = root / ".env"
    path.write_bytes(content)
    path.chmod(0o600)
    return path


def backups(root):
    return list((root / "instance").glob("env-before-mysql-*.bak"))


def test_fresh_setup_creates_separate_private_credentials_without_printing_them(tmp_path, capsys):
    assert setup.main(["--fresh"], root=tmp_path) == 0
    path = tmp_path / ".env"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    content = path.read_text()
    values = [setup.setting(content, key) for key in (
        "MCB_SECRET_KEY", "MCB_MYSQL_PASSWORD", "MCB_MYSQL_ROOT_PASSWORD")]
    assert len(set(values)) == 3
    assert all(re.fullmatch(r"[A-Za-z0-9_-]{64}", value) for value in values)
    assert setup.setting(content, "MCB_DATABASE_BACKEND") == "mysql"
    assert setup.setting(content, "MCB_MYSQL_USER") == "minicodebridge"
    output = capsys.readouterr()
    assert not output.err
    assert all(value not in output.out for value in values)
    assert not backups(tmp_path)


def test_blank_template_supports_fresh_setup_without_losing_domain_or_comments(tmp_path):
    original = b"# Operator comment\nMCB_DOMAIN=bridge.example\nMCB_SECRET_KEY=\n"
    path = write_environment(tmp_path, original)
    result = setup.prepare(root=tmp_path, fresh=True)
    assert result["backend"] == "mysql"
    assert path.read_text().startswith("# Operator comment\nMCB_DOMAIN=bridge.example\nMCB_SECRET_KEY=")
    assert result["backup"].read_bytes() == original


def test_legacy_preparation_keeps_sqlite_secret_unrelated_settings_and_private_backup(tmp_path, capsys):
    original = LEGACY.replace(b"\n", b"\r\n") + b"MCB_BIND_PORT=19080\r\n# Keep this exact comment.\r\n"
    path = write_environment(tmp_path, original)
    owner = path.stat()
    assert setup.main(["--prepare-migration"], root=tmp_path) == 0
    content = path.read_bytes()
    assert content.startswith(original)
    assert b"\n" not in content.replace(b"\r\n", b"")
    assert setup.setting(content.decode(), "MCB_DATABASE_BACKEND") == "sqlite"
    saved, = backups(tmp_path)
    assert saved.read_bytes() == original
    assert stat.S_IMODE(saved.stat().st_mode) == stat.S_IMODE(path.stat().st_mode) == 0o600
    assert (path.stat().st_uid, path.stat().st_gid) == (owner.st_uid, owner.st_gid)
    output = capsys.readouterr()
    assert "SQLite remains selected" in output.out
    for key in ("MCB_SECRET_KEY", "MCB_MYSQL_PASSWORD", "MCB_MYSQL_ROOT_PASSWORD"):
        assert setup.setting(content.decode(), key) not in output.out + output.err


def test_preparation_does_not_replace_existing_credentials_or_make_repeated_backups(tmp_path):
    path = write_environment(tmp_path, LEGACY + (
        "MCB_MYSQL_PASSWORD='already-chosen-database-secret'\n"
        "MCB_MYSQL_ROOT_PASSWORD=already-chosen-root-secret\n"
        "MCB_MYSQL_USER=portal_app\nMCB_MYSQL_DATABASE=portal_data\n"
    ).encode())
    setup.prepare(root=tmp_path)
    first, inode, saved = path.read_bytes(), path.stat().st_ino, backups(tmp_path)
    result = setup.prepare(root=tmp_path)
    assert not result["changed"] and result["backup"] is None
    assert path.read_bytes() == first and path.stat().st_ino == inode and backups(tmp_path) == saved
    assert b"MCB_MYSQL_PASSWORD='already-chosen-database-secret'\n" in first
    assert b"MCB_MYSQL_ROOT_PASSWORD=already-chosen-root-secret\n" in first


@pytest.mark.parametrize("extra", [b"", b"MCB_DATABASE_BACKEND=sqlite\n"])
def test_fresh_setup_never_switches_a_legacy_or_explicit_sqlite_environment(tmp_path, extra, capsys):
    original = LEGACY + extra
    path = write_environment(tmp_path, original)
    assert setup.main(["--fresh"], root=tmp_path) == 1
    assert path.read_bytes() == original and not backups(tmp_path)
    assert "--prepare-migration" in capsys.readouterr().err


def test_fresh_setup_refuses_discovered_sqlite_files(tmp_path):
    instance = tmp_path / "instance"
    instance.mkdir()
    source = instance / "bridge.sqlite3"
    source.write_bytes(b"retained-source")
    with pytest.raises(setup.SetupError, match="existing SQLite"):
        setup.prepare(root=tmp_path, fresh=True)
    assert source.read_bytes() == b"retained-source"
    assert not (tmp_path / ".env").exists()


def test_preparation_preserves_an_already_explicit_mysql_backend(tmp_path):
    path = write_environment(tmp_path, LEGACY + b"MCB_DATABASE_BACKEND=mysql\n")
    result = setup.prepare(root=tmp_path)
    assert result["backend"] == "mysql"
    assert setup.setting(path.read_text(), "MCB_DATABASE_BACKEND") == "mysql"


@pytest.mark.parametrize("extra", [
    b"MCB_DATABASE_BACKEND=unexpected\n",
    b"MCB_MYSQL_USER=root\n",
    b"MCB_MYSQL_USER=ROOT\n",
    b"MCB_MYSQL_DATABASE=mysql\n",
    b"MCB_MYSQL_HOST=${OTHER_HOST}\n",
    b"MCB_MYSQL_HOST=$(touch /tmp/not-executed)\n",
    b"MCB_MYSQL_PORT=0\n",
    b"MCB_MYSQL_PORT=65536\n",
    b"MCB_MYSQL_USER=app\nMCB_MYSQL_USER=other\n",
    b"MCB_MYSQL_PASSWORD=first\nMCB_MYSQL_PASSWORD=second\n",
    b"MCB_MYSQL_PASSWORD='multiline\nMCB_DATABASE_BACKEND=mysql\n'\n",
])
def test_unsafe_database_settings_are_rejected_without_writes(tmp_path, extra):
    original = LEGACY + extra
    path = write_environment(tmp_path, original)
    with pytest.raises(setup.SetupError):
        setup.prepare(root=tmp_path)
    assert path.read_bytes() == original and not backups(tmp_path)


@pytest.mark.parametrize("kind", ["symlink", "hardlink"])
def test_linked_environment_is_rejected_before_backup(tmp_path, kind):
    source = tmp_path / "original"
    source.write_bytes(LEGACY)
    path = tmp_path / ".env"
    if kind == "symlink":
        path.symlink_to(source)
    else:
        os.link(source, path)
    with pytest.raises(setup.SetupError):
        setup.prepare(root=tmp_path)
    assert source.read_bytes() == LEGACY and not backups(tmp_path)


def test_missing_signing_secret_is_never_regenerated_during_migration(tmp_path):
    path = write_environment(tmp_path, b"MCB_SECRET_KEY=\nMCB_PROXY_NETWORK=sites_default\n")
    with pytest.raises(setup.SetupError, match="retain its nonempty"):
        setup.prepare(root=tmp_path)
    assert not backups(tmp_path) and b"MCB_SECRET_KEY=\n" in path.read_bytes()


def test_caddy_fresh_environment_uses_mysql_and_retains_proxy_identity():
    deploy = setup._env._helpers
    text = deploy.fresh_deployment_environment("sites_default", "127.0.0.1/32,172.18.0.4/32", "bridge.example").decode()
    assert setup.setting(text, "MCB_DATABASE_BACKEND") == "mysql"
    assert setup.setting(text, "MCB_PROXY_NETWORK") == "sites_default"
    assert setup.setting(text, "MCB_TRUSTED_PROXIES") == "127.0.0.1/32,172.18.0.4/32"
    assert setup.setting(text, "MCB_TRUSTED_HOSTS") == "bridge.example,127.0.0.1"
    assert setup.setting(text, "MCB_MYSQL_PASSWORD") != setup.setting(text, "MCB_MYSQL_ROOT_PASSWORD")


def test_caddy_command_failure_does_not_log_expanded_mysql_credentials(monkeypatch):
    deploy = setup._env._helpers
    monkeypatch.setattr(deploy.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(
        a[0], 1, "private-mysql-password", "expanded-private-root-password"))
    with pytest.raises(RuntimeError) as failure:
        deploy.run(["docker", "compose", "config", "--quiet"])
    assert "private-mysql-password" not in str(failure.value)
    assert "expanded-private-root-password" not in str(failure.value)


def service_block(text, name):
    """Read a top-level service block for exposure checks, without a YAML dependency."""
    match = re.search(r"^  " + re.escape(name) + r":\n((?:^    .*\n|^\n)+)", text, re.MULTILINE)
    assert match, f"Missing service {name}"
    return match[1]


@pytest.mark.parametrize("filename", ["compose.app.yaml", "compose.yaml"])
def test_compose_keeps_mysql_private_and_root_credentials_out_of_the_application(filename):
    text = (ROOT / "installers/server" / filename).read_text()
    app, mysql = service_block(text, "server"), service_block(text, "mysql")
    assert "MYSQL_ROOT_PASSWORD" not in app
    assert "    ports:" not in mysql and "    network_mode:" not in mysql
    assert "    image: mysql:8.4\n" in mysql
    assert "      MYSQL_ROOT_HOST: localhost\n" in mysql
    assert "      - mysql-data:/var/lib/mysql\n" in mysql
    assert "      - bridge-data:/data\n" in app
    assert "      database:" in mysql or "      - database\n" in mysql
    assert "      proxy:" not in mysql and "      - backend\n" not in mysql
    assert "  database:\n    internal: true\n" in text
    assert "MCB_DATABASE_BACKEND: ${MCB_DATABASE_BACKEND:?" in app
    assert "condition: service_healthy" in app
    assert 'MYSQL_PWD="$${MYSQL_PASSWORD}" mysql' in mysql
    assert '--user="$${MYSQL_USER}"' in mysql
    assert "--password=" not in mysql and "--user=root" not in mysql
    assert "--character-set-server=utf8mb4" in mysql and "--collation-server=utf8mb4_0900_bin" in mysql
    assert "--default-storage-engine=InnoDB" in mysql


def test_existing_proxy_network_alias_and_host_loopback_stay_unchanged():
    docker = (ROOT / "installers/server/compose.docker-proxy.yaml").read_text()
    host = (ROOT / "installers/server/compose.host-proxy.yaml").read_text()
    assert "          - minicodebridge\n" in docker and "    external: true\n" in docker
    assert '"127.0.0.1:${MCB_BIND_PORT:-18080}:8000"' in host
    assert "      default:\n" in host
