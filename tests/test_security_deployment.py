"""Local crash/recovery checks; these do not execute or reconfigure Docker."""

import importlib.util
import os
from pathlib import Path
import stat

import pytest


pytest.importorskip("fcntl", reason="Existing-Caddy installer requires a Unix Docker host")
SCRIPT = Path(__file__).resolve().parents[1] / "installers/server/deploy_existing_caddy.py"
spec = importlib.util.spec_from_file_location("deploy_existing_caddy_security", SCRIPT)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


@pytest.fixture
def caddy_files(tmp_path):
    original = b"existing.example {\n    respond \"existing\"\n}\n"
    addition = b"\nbridge.example {\n    reverse_proxy minicodebridge:8000\n}\n"
    source = tmp_path / "Caddyfile"
    source.write_bytes(original)
    source.chmod(0o640)
    metadata = source.stat()
    identity = (metadata.st_dev, metadata.st_ino)
    journal = tmp_path / "caddy-update.json"
    return source, original, addition, identity, journal


def test_append_and_restore_preserve_existing_bytes_mode_and_bound_inode(caddy_files):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    deploy.update_caddy(source, original, addition, identity)
    assert source.read_bytes() == original + addition
    assert (source.stat().st_dev, source.stat().st_ino) == identity
    assert stat.S_IMODE(source.stat().st_mode) == 0o640
    assert stat.S_IMODE(journal.stat().st_mode) == 0o600
    deploy.recover_caddy(journal)
    assert source.read_bytes() == original
    assert source.stat().st_ino == identity[1]
    assert not journal.exists()


@pytest.mark.parametrize("boundary", [0, 1, 25, None])
def test_recovery_handles_interruption_at_any_append_boundary(caddy_files, boundary):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    # Simulate SIGKILL/power loss after a persisted prefix; no Docker is running.
    source.write_bytes(original + addition[:boundary])
    deploy.recover_caddy(journal)
    assert source.read_bytes() == original
    assert not journal.exists()


def test_recovery_can_be_repeated_after_file_restoration_before_journal_cleanup(caddy_files):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    deploy.update_caddy(source, original, addition, identity)
    deploy.update_caddy(source, original, addition, identity, restore=True)
    deploy.recover_caddy(journal)
    assert source.read_bytes() == original
    assert not journal.exists()


@pytest.mark.parametrize("edit", [b"another.example {}\n", b"\nbridge.example {\n    malicious.example\n}"])
def test_recovery_refuses_unrelated_operator_edits(caddy_files, edit):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    changed = original + edit
    source.write_bytes(changed)
    with pytest.raises(RuntimeError, match="unrelated changes"):
        deploy.recover_caddy(journal)
    assert source.read_bytes() == changed
    assert journal.exists()


def test_append_refuses_concurrent_edits(caddy_files):
    source, original, addition, identity, _journal = caddy_files
    changed = original + b"# operator change\n"
    source.write_bytes(changed)
    with pytest.raises(RuntimeError, match="changed concurrently"):
        deploy.update_caddy(source, original, addition, identity)
    assert source.read_bytes() == changed


def test_recovery_refuses_a_replaced_or_symlinked_caddyfile(caddy_files):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    bound = source.with_suffix(".bound")
    source.rename(bound)
    source.write_bytes(original + addition)
    with pytest.raises(RuntimeError, match="replaced concurrently"):
        deploy.recover_caddy(journal)
    assert source.read_bytes() == original + addition
    source.unlink()
    source.symlink_to(bound)
    with pytest.raises(OSError):
        deploy.recover_caddy(journal)
    assert bound.read_bytes() == original
    assert journal.exists()


def test_recovery_refuses_public_or_symlinked_journals(caddy_files):
    source, original, addition, identity, journal = caddy_files
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    source.write_bytes(original + addition)
    journal.chmod(0o644)
    with pytest.raises(RuntimeError, match="owner-only"):
        deploy.recover_caddy(journal)
    journal.chmod(0o600)
    alias = journal.with_name("alias.json")
    alias.symlink_to(journal)
    with pytest.raises(OSError):
        deploy.recover_caddy(alias)
    assert source.read_bytes() == original + addition
    assert journal.exists()


def test_private_recovery_creation_durably_syncs_file_and_directory(caddy_files, monkeypatch):
    source, original, addition, identity, journal = caddy_files
    kinds = []
    real_sync = os.fsync

    def sync(fd):
        kinds.append("directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file")
        real_sync(fd)

    monkeypatch.setattr(deploy.os, "fsync", sync)
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    assert kinds == ["file", "directory"]
    with pytest.raises(FileExistsError):
        deploy.save_caddy_recovery(journal, source, original, addition, identity)


def test_candidate_is_validated_through_stdin_without_changing_files(monkeypatch, caddy_files):
    source, original, addition, _identity, _journal = caddy_files
    calls = []

    def run(args, **kwargs):
        calls.append((args, kwargs))
        if "validate" in args:
            raise RuntimeError("Invalid candidate")
        return b'{"apps":{}}'

    monkeypatch.setattr(deploy, "run", run)
    with pytest.raises(RuntimeError, match="Invalid candidate"):
        deploy.validate_candidate("proxy", original + addition, original=original, adapted={"apps": {}})
    assert source.read_bytes() == original
    assert calls[0][0][:6] == ["docker", "exec", "-i", "--workdir", "/etc/caddy", "proxy"]
    assert calls[0][1] == {"data": original, "raw": True}
    assert calls[1][0][-4:] == ["--config", "-", "--adapter", "caddyfile"]
    assert calls[1][1] == {"data": original + addition, "raw": True}
    assert calls[2][0] == ["docker", "exec", "-i", "proxy", "caddy", "validate", "--config", "-"]
    assert calls[2][1] == {"data": b'{"apps":{}}', "raw": True}


def test_different_caddy_adaptation_context_is_rejected_before_change(monkeypatch, caddy_files):
    source, original, addition, _identity, _journal = caddy_files
    calls = []

    def run(args, **kwargs):
        calls.append(args)
        return b'{"apps":{"different":true}}'

    monkeypatch.setattr(deploy, "run", run)
    with pytest.raises(RuntimeError, match="working directory"):
        deploy.validate_candidate("proxy", original + addition, original=original, adapted={"apps": {}})
    assert len(calls) == 1
    assert source.read_bytes() == original


def test_success_summary_never_prints_initial_admin_password(tmp_path, capsys):
    credentials = tmp_path / "deployment-admin.json"
    password = "initial-admin-secret-must-not-reach-logs"
    deploy.private_file(credentials, ('{"password":"' + password + '"}').encode())
    deploy.print_deployment_location("bridge.example", "admin", credentials, tmp_path / "backup")
    output = capsys.readouterr()
    assert password not in output.out + output.err
    assert "Password:" not in output.out
    assert str(credentials) in output.out
    assert "https://bridge.example" in output.out


def test_recovery_cli_does_not_require_docker_or_fresh_install_arguments(caddy_files, monkeypatch):
    source, original, addition, identity, journal = caddy_files
    instance = source.parent / "instance"
    instance.mkdir()
    journal = instance / journal.name
    deploy.save_caddy_recovery(journal, source, original, addition, identity)
    source.write_bytes(original + addition[:7])
    monkeypatch.setattr(deploy, "ROOT", source.parent)
    monkeypatch.setattr(deploy.sys, "argv", [str(SCRIPT), "--recover-caddy"])
    monkeypatch.setattr(deploy, "run", lambda *a, **k: pytest.fail("Recovery must not require Docker"))
    deploy.main()
    assert source.read_bytes() == original
    assert not journal.exists()


def test_proxy_trust_is_limited_to_the_selected_containers_exact_addresses():
    assert deploy.trusted_proxy_networks({"IPAddress": "172.24.0.8", "GlobalIPv6Address": "fd00::7"}) == (
        "127.0.0.1/32,::1/128,172.24.0.8/32,fd00::7/128"
    )
    assert deploy.trusted_proxy_networks({"IPAddress": "172.24.0.8"}) == "127.0.0.1/32,::1/128,172.24.0.8/32"


@pytest.mark.parametrize("attachment", [{}, {"IPAddress": ""}, {"IPAddress": "0.0.0.0"}, {"IPAddress": "224.0.0.1"}])
def test_missing_or_unusable_proxy_addresses_fail_closed(attachment):
    with pytest.raises(RuntimeError):
        deploy.trusted_proxy_networks(attachment)
