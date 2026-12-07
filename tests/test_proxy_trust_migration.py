"""Legacy trust migration checks with temporary files and read-only Docker fixtures."""

import copy
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
from types import SimpleNamespace

import pytest


pytest.importorskip("fcntl", reason="The existing-Caddy migration requires a Unix Docker host")
SCRIPT = Path(__file__).resolve().parents[1] / "installers/server/migrate_proxy_trust.py"
spec = importlib.util.spec_from_file_location("proxy_trust_migration", SCRIPT)
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)
ORIGINAL = b"# Existing deployment\nMCB_SECRET_KEY=existing-signing-secret\nMCB_PROXY_NETWORK=sites_default\n"
PROXIES = "127.0.0.1/32,::1/128,172.18.0.2/32,fd00:1::2/128"


def bridge_route(host="bridge.example.org", upstream="minicodebridge:8000"):
    # Shape produced by `caddy adapt` for the original installer's site block.
    return {"match": [{"host": [host]}], "handle": [{"handler": "subroute", "routes": [
        {"handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": upstream}], "flush_interval": -1}]}
    ]}], "terminal": True}


def caddy(identifier="aaaaaaaaaaaa", name="caddy"):
    return {"Id": identifier, "Name": "/" + name, "Path": "/usr/bin/caddy",
            "Args": ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"],
            "State": {"Running": True}, "NetworkSettings": {"Networks": {"sites_default": {
                "IPAddress": "172.18.0.2", "GlobalIPv6Address": "fd00:1::2"}}}}


@pytest.fixture
def deployment(tmp_path, monkeypatch):
    instance = tmp_path / "instance"
    instance.mkdir(mode=0o700)
    credentials = instance / "deployment-admin.json"
    credentials.write_text(json.dumps({"url": "https://bridge.example.org", "username": "admin",
                                       "password": "private-administrator-password"}))
    credentials.chmod(0o600)
    env = tmp_path / ".env"
    env.write_bytes(ORIGINAL)
    env.chmod(0o600)
    data = SimpleNamespace(root=tmp_path, env=env, instance=instance, credentials=credentials,
                           containers={"aaaaaaaaaaaa": caddy()},
                           routes={"aaaaaaaaaaaa": [bridge_route()]}, commands=[],
                           endpoint="unix:///var/run/docker.sock", error=None, before_inspect=None)

    def docker(args, **kwargs):
        args = tuple(args)
        data.commands.append(args)
        assert kwargs["cwd"] == tmp_path
        assert kwargs["capture_output"] is True and kwargs["text"] is True and kwargs["timeout"] == 30
        assert not any(key.startswith("MCB_") for key in kwargs["env"])
        if data.error:
            return subprocess.CompletedProcess(args, 1, "private-administrator-password", "existing-signing-secret")
        if args == ("docker", "context", "show"):
            result = "default"
        elif args[:3] == ("docker", "context", "inspect") and len(args) == 4:
            result = json.dumps([{"Endpoints": {"docker": {"Host": data.endpoint}}}])
        elif args == ("docker", "ps", "-q", "--filter", "network=sites_default"):
            result = "\n".join(data.containers)
        elif args[:4] == ("docker", "inspect", "--type", "container") and len(args) == 5:
            if data.before_inspect:
                data.before_inspect(args[4])
            item = data.containers.get(args[4]) or next(
                item for item in data.containers.values() if item["Name"].lstrip("/") == args[4])
            result = json.dumps([item])
        elif (args[:2] == ("docker", "exec") and args[3:] == (
                "caddy", "adapt", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile")):
            identifier = args[2] if args[2] in data.routes else next(
                key for key, item in data.containers.items() if item["Name"].lstrip("/") == args[2])
            result = json.dumps({"apps": {"http": {"servers": {"srv0": {"routes": data.routes[identifier]}}}}})
        else:
            pytest.fail("Unexpected command; the migration must only inspect Docker/Caddy: " + repr(args))
        return subprocess.CompletedProcess(args, 0, stdout=result, stderr="")

    monkeypatch.setattr(migration.subprocess, "run", docker)
    return data


def invoke(deployment, *args, environment=None):
    return migration.main(list(args), root=deployment.root, environment={} if environment is None else environment)


def backups(deployment):
    return list(deployment.instance.glob("env-before-trust-*.bak"))


def assert_unchanged_failure(deployment, *args):
    before = deployment.env.read_bytes()
    assert invoke(deployment, "--apply", *args) == 1
    assert deployment.env.read_bytes() == before
    assert backups(deployment) == []
    assert list(deployment.root.glob(".env-update-*")) == []


def test_default_preview_has_no_filesystem_changes_or_secret_output(deployment, capsys):
    inode = deployment.env.stat().st_ino
    assert invoke(deployment) == 0
    assert deployment.env.read_bytes() == ORIGINAL
    assert deployment.env.stat().st_ino == inode and backups(deployment) == []
    output = capsys.readouterr()
    assert "Preview only" in output.out and PROXIES in output.out and not output.err
    assert "existing-signing-secret" not in output.out
    assert "private-administrator-password" not in output.out


def test_apply_preserves_secret_owner_and_private_backup_with_exact_addresses(deployment, capsys):
    original_info = deployment.env.stat()
    assert invoke(deployment, "--apply", environment={"MCB_TRUSTED_PROXIES": "0.0.0.0/0"}) == 0
    expected = ORIGINAL + ("MCB_TRUSTED_PROXIES=" + PROXIES
                           + "\nMCB_TRUSTED_HOSTS=bridge.example.org,127.0.0.1\n").encode()
    assert deployment.env.read_bytes() == expected
    backup, = backups(deployment)
    assert backup.read_bytes() == ORIGINAL
    assert stat.S_IMODE(backup.stat().st_mode) == 0o600
    final_info = deployment.env.stat()
    assert stat.S_IMODE(final_info.st_mode) == 0o600
    assert (final_info.st_uid, final_info.st_gid) == (original_info.st_uid, original_info.st_gid)
    assert list(deployment.root.glob(".env-update-*")) == []
    output = capsys.readouterr()
    assert "existing-signing-secret" not in output.out + output.err
    assert "private-administrator-password" not in output.out + output.err


def test_empty_keys_are_replaced_without_duplicate_assignments(deployment):
    deployment.env.write_bytes(ORIGINAL + b'MCB_TRUSTED_PROXIES=""\nexport MCB_TRUSTED_HOSTS= \'\' # empty\n')
    assert invoke(deployment, "--apply") == 0
    text = deployment.env.read_text()
    assert text.count("MCB_TRUSTED_PROXIES=") == 1
    assert text.count("MCB_TRUSTED_HOSTS=") == 1
    assert "MCB_TRUSTED_PROXIES=" + PROXIES + "\n" in text


def test_rerun_is_idempotent_without_replacement_or_additional_backup(deployment):
    assert invoke(deployment, "--apply") == 0
    before, info, previous = deployment.env.read_bytes(), deployment.env.stat(), backups(deployment)
    assert invoke(deployment, "--apply") == 0
    assert deployment.env.read_bytes() == before
    assert deployment.env.stat().st_ino == info.st_ino
    assert backups(deployment) == previous


@pytest.mark.parametrize("value", ["sites_default", "'sites_default'", '"sites_default" # chosen network'])
def test_simple_literal_network_values_are_supported(deployment, value):
    deployment.env.write_text("MCB_SECRET_KEY=existing-signing-secret\nexport MCB_PROXY_NETWORK = " + value + "\n")
    before = deployment.env.read_bytes()
    assert invoke(deployment, "--apply") == 0
    assert deployment.env.read_bytes().startswith(before)


@pytest.mark.parametrize("value", ["${OTHER_NETWORK}", "$(touch /tmp/should-not-exist)", "`id`", "'bad/network'"])
def test_network_interpolation_or_shell_input_is_rejected(deployment, value):
    deployment.env.write_text("MCB_PROXY_NETWORK=" + value + "\n")
    assert_unchanged_failure(deployment)
    assert deployment.commands == []


@pytest.mark.parametrize("secret", [
    "'fixture-prefix\nMCB_TRUSTED_HOSTS=\nfixture-suffix'",
    '"fixture-prefix\nMCB_TRUSTED_PROXIES=\nfixture-suffix"',
    '"fixture-prefix\\\"still-open\nMCB_TRUSTED_HOSTS=\nfixture-suffix"',
    "'fixture-prefix\\'still-open\nMCB_PROXY_NETWORK=fake_network\nfixture-suffix'",
])
def test_multiline_secret_cannot_be_reinterpreted_as_environment_keys(deployment, secret):
    text = "MCB_SECRET_KEY=" + secret + "\nMCB_PROXY_NETWORK=sites_default\n"
    deployment.env.write_text(text)
    assert_unchanged_failure(deployment)
    assert not deployment.commands
    with pytest.raises(migration.MigrationError, match="single-line"):
        migration.proposed_environment(text, {"MCB_TRUSTED_HOSTS": "bridge.example.org,127.0.0.1"})


@pytest.mark.parametrize("secret", [r"'fixture-prefix\'suffix'", r'"fixture-prefix\"suffix"'])
def test_single_line_escaped_quote_in_secret_is_preserved(deployment, secret):
    text = "MCB_SECRET_KEY=" + secret + "\nMCB_PROXY_NETWORK=sites_default\n"
    deployment.env.write_text(text)
    assert invoke(deployment, "--apply") == 0
    assert deployment.env.read_bytes().startswith(text.encode())


def test_windows_newlines_and_unrelated_comment_bytes_are_preserved(deployment):
    original = ORIGINAL.replace(b"\n", b"\r\n") + b"MCB_TRUSTED_PROXIES=\r\n# Keep this exact comment.\r\n"
    deployment.env.write_bytes(original)
    assert invoke(deployment, "--apply") == 0
    updated = deployment.env.read_bytes()
    assert updated.startswith(ORIGINAL.replace(b"\n", b"\r\n"))
    assert b"# Keep this exact comment.\r\n" in updated
    assert b"\n" not in updated.replace(b"\r\n", b"")


def test_ambiguous_proxy_requires_explicit_selection(deployment):
    deployment.containers["bbbbbbbbbbbb"] = caddy("bbbbbbbbbbbb", "other-caddy")
    deployment.routes["bbbbbbbbbbbb"] = [bridge_route()]
    assert_unchanged_failure(deployment)
    assert invoke(deployment, "--apply", "--proxy-container", "caddy") == 0


def test_host_and_backend_cannot_cross_match_different_routes(deployment):
    deployment.routes["aaaaaaaaaaaa"] = [bridge_route(upstream="other:8000"), bridge_route(host="other.example.org")]
    assert_unchanged_failure(deployment)


def test_host_condition_in_nested_subroute_is_not_ignored(deployment):
    route = bridge_route()
    route["handle"][0]["routes"][0]["match"] = [{"host": ["other.example.org"]}]
    deployment.routes["aaaaaaaaaaaa"] = [route]
    assert_unchanged_failure(deployment)


@pytest.mark.parametrize("extra", [b"MCB_TRUSTED_PROXIES=10.12.0.5/32\n",
                                  b"MCB_TRUSTED_PROXIES=\nMCB_TRUSTED_HOSTS=custom.example.org\n",
                                  b"MCB_TRUSTED_PROXIES=\nMCB_TRUSTED_PROXIES=\n"])
def test_custom_or_duplicate_settings_are_never_overwritten(deployment, extra):
    deployment.env.write_bytes(ORIGINAL + extra)
    assert_unchanged_failure(deployment)


def test_matching_quoted_settings_and_comments_remain_byte_identical(deployment):
    complete = ORIGINAL + ("export MCB_TRUSTED_PROXIES='" + PROXIES
                           + "' # exact addresses\nMCB_TRUSTED_HOSTS=\"bridge.example.org,127.0.0.1\"\n").encode()
    deployment.env.write_bytes(complete)
    info = deployment.env.stat()
    assert invoke(deployment, "--apply") == 0
    assert deployment.env.read_bytes() == complete and deployment.env.stat().st_ino == info.st_ino
    assert not backups(deployment)


def test_ipv4_only_proxy_and_non_caddy_peers(deployment):
    deployment.containers["aaaaaaaaaaaa"]["NetworkSettings"]["Networks"]["sites_default"]["GlobalIPv6Address"] = ""
    app = caddy("bbbbbbbbbbbb", "bridge-server")
    app["Path"], app["Args"] = "/usr/local/bin/gunicorn", ["--bind", "0.0.0.0:8000"]
    deployment.containers["bbbbbbbbbbbb"] = app
    assert invoke(deployment, "--apply") == 0
    assert "MCB_TRUSTED_PROXIES=127.0.0.1/32,::1/128,172.18.0.2/32\n" in deployment.env.read_text()
    assert not any(args[:3] == ("docker", "exec", "bbbbbbbbbbbb") for args in deployment.commands)


def test_explicit_domain_allows_missing_saved_metadata_but_still_checks_route(deployment):
    deployment.credentials.unlink()
    assert_unchanged_failure(deployment, "--domain", "other.example.org")
    assert invoke(deployment, "--apply", "--domain", "bridge.example.org") == 0


def test_explicit_proxy_must_belong_to_saved_network(deployment):
    deployment.containers["aaaaaaaaaaaa"]["NetworkSettings"]["Networks"] = {"another_network": {"IPAddress": "172.19.0.2"}}
    assert_unchanged_failure(deployment, "--proxy-container", "caddy")


@pytest.mark.parametrize("override", ["--config=/etc/other.json", "--adapter=json", "--resume"])
def test_alternate_or_overriding_caddy_config_is_never_inspected_as_original(deployment, override):
    deployment.containers["aaaaaaaaaaaa"]["Args"].append(override)
    assert_unchanged_failure(deployment)
    assert not any(args[:2] == ("docker", "exec") for args in deployment.commands)


@pytest.mark.parametrize("environment", [{"DOCKER_HOST": "tcp://remote.example.org:2376"},
                                       {"DOCKER_CONTEXT": "remote", "DOCKER_HOST": "unix:///var/run/docker.sock"}])
def test_remote_docker_is_rejected_including_context_precedence(deployment, environment):
    deployment.endpoint = "ssh://remote.example.org"
    assert invoke(deployment, "--apply", environment=environment) == 1
    assert deployment.env.read_bytes() == ORIGINAL and not backups(deployment)
    assert not any(args[1] in ("ps", "inspect", "exec") for args in deployment.commands)


def test_docker_failure_output_cannot_expose_secrets(deployment, capsys):
    deployment.error = True
    assert_unchanged_failure(deployment)
    output = capsys.readouterr()
    assert "existing-signing-secret" not in output.out + output.err
    assert "private-administrator-password" not in output.out + output.err


@pytest.mark.parametrize("kind", ["symlink", "hardlink"])
def test_linked_environment_file_is_rejected(deployment, kind):
    destination = deployment.root / "original.env"
    deployment.env.rename(destination)
    if kind == "symlink":
        deployment.env.symlink_to(destination)
    else:
        os.link(destination, deployment.env)
    assert_unchanged_failure(deployment)
    assert destination.read_bytes() == ORIGINAL
    assert not deployment.commands


def test_symlinked_backup_directory_is_rejected(deployment):
    original = deployment.root / "original-instance"
    deployment.instance.rename(original)
    deployment.instance.symlink_to(original, target_is_directory=True)
    assert_unchanged_failure(deployment)
    assert list(original.glob("*.bak")) == []


def test_concurrent_environment_edit_is_preserved(deployment, monkeypatch):
    apply = migration.apply_environment

    def changed(root, original, info, updated):
        deployment.env.write_bytes(ORIGINAL + b"# Concurrent operator edit\n")
        return apply(root, original, info, updated)

    monkeypatch.setattr(migration, "apply_environment", changed)
    assert invoke(deployment, "--apply") == 1
    assert deployment.env.read_bytes() == ORIGINAL + b"# Concurrent operator edit\n"
    assert not backups(deployment)


def test_changed_proxy_attachment_aborts_before_writing(deployment):
    inspections = 0

    def change(identifier):
        nonlocal inspections
        inspections += 1
        if inspections == 2:
            deployment.containers[identifier]["NetworkSettings"]["Networks"]["sites_default"]["IPAddress"] = "172.18.0.3"

    deployment.before_inspect = change
    assert_unchanged_failure(deployment)
