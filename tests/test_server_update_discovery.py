"""Updater discovery/Git orchestration fixtures; no Docker or network is used."""

import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
from types import SimpleNamespace

import pytest


pytest.importorskip("pwd", reason="The updater targets a Linux Docker host")
SCRIPT = Path(__file__).resolve().parents[1] / "installers/server/update_server.py"
spec = importlib.util.spec_from_file_location("server_update_bootstrap", SCRIPT)
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)
OLD, PINNED, TIP = "a" * 40, "b" * 40, "c" * 40


@pytest.fixture
def deployment(tmp_path, monkeypatch):
    root = tmp_path / "existing checkout with spaces"
    root.mkdir()
    (root / ".git").mkdir()
    (root / ".env").write_text("MCB_SECRET_KEY=private-existing-signing-secret\n")
    (root / ".env").chmod(0o600)
    for name in (*update.COMPOSE_FILES, "server/minicodebridge/__init__.py", update.LIFECYCLE):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/bash\nexit 0\n" if name == update.LIFECYCLE else "fixture\n")
    labels = {
        update.PREFIX + "project": "minicodebridge",
        update.PREFIX + "service": "server",
        update.PREFIX + "oneoff": "False",
        update.PREFIX + "project.config_files": ",".join(str(root / name) for name in update.COMPOSE_FILES),
        update.PREFIX + "project.working_dir": str(root / "installers/server"),
        update.PREFIX + "project.environment_file": str(root / ".env"),
    }
    item = {"Id": "d" * 64, "Config": {"Labels": labels}, "State": {"Running": False},
            "Mounts": [{"Type": "volume", "Name": "minicodebridge_bridge-data", "Destination": "/data"}]}
    data = SimpleNamespace(root=root, container=item, calls=[], ids="d" * 64, endpoint="unix:///var/run/docker.sock",
                           head=OLD, tip=TIP, branch="", main_exists=True, dirty="", fetched=False,
                           dirty_after_fetch="", origin="https://github.com/MiniLangProject/MiniCodeBridge.git",
                           non_ancestors=set(), lifecycle=None, lifecycle_status=0, wrong_head=False)

    def run(arguments, **kwargs):
        args = list(arguments)
        data.calls.append((args, kwargs))
        status, result = 0, ""
        if args == ["docker", "context", "show"]:
            result = "default"
        elif args[:3] == ["docker", "context", "inspect"]:
            result = json.dumps([{"Endpoints": {"docker": {"Host": data.endpoint}}}])
        elif args[:3] == ["docker", "ps", "-aq"]:
            result = data.ids
        elif args[:4] == ["docker", "inspect", "--type", "container"]:
            result = json.dumps([data.container])
        elif "git" in args:
            position = args.index("git")
            assert args[position + 1:position + 3] == ["-C", str(root)]
            assert kwargs["cwd"] == root
            command = args[position + 3:]
            if command == ["rev-parse", "--show-toplevel"]:
                result = str(root)
            elif command[:2] == ["status", "--porcelain"]:
                result = data.dirty_after_fetch if data.fetched and data.dirty_after_fetch else data.dirty
            elif command == ["remote", "get-url", "origin"]:
                result = data.origin
            elif command == ["rev-parse", "HEAD"]:
                result = data.head
            elif command == ["fetch", "--no-tags", "origin", "main"]:
                data.fetched = True
            elif command == ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]:
                result = data.tip
            elif command[:2] == ["rev-parse", "--verify"]:
                result = command[2].removesuffix("^{commit}")
            elif command[:2] == ["merge-base", "--is-ancestor"]:
                status = int(tuple(command[2:]) in data.non_ancestors)
            elif command == ["show-ref", "--verify", "--quiet", "refs/heads/main"]:
                status = 0 if data.main_exists else 1
            elif command == ["switch", "main"]:
                data.branch = "main"
            elif command[:3] == ["switch", "--create", "main"]:
                data.branch, data.head = "main", command[3]
            elif command[:2] == ["merge", "--ff-only"]:
                if not data.wrong_head:
                    data.head = command[2]
            elif command == ["branch", "--show-current"]:
                result = data.branch
            else:
                pytest.fail("Unexpected Git operation: " + repr(command))
        elif args[0] == "bash":
            temporary = Path(args[1])
            assert temporary.read_bytes() == (root / update.LIFECYCLE).read_bytes()
            assert stat.S_IMODE(temporary.stat().st_mode) == 0o700
            assert stat.S_IMODE(temporary.parent.stat().st_mode) == 0o700
            assert kwargs["cwd"] == root and kwargs["capture"] is False and kwargs["timeout"] is None
            assert not any(key.startswith("MCB_") for key in kwargs["environment"])
            data.lifecycle = temporary
            status = data.lifecycle_status
        else:
            pytest.fail("Unexpected process: " + repr(args))
        return subprocess.CompletedProcess(args, status, result, "private-diagnostic-must-not-be-printed")

    monkeypatch.setattr(update, "run", run)
    monkeypatch.setattr(update.os, "geteuid", lambda: 0)
    monkeypatch.setattr(update.sys, "platform", "linux")
    return data


def mutations(deployment):
    return [args for args, _ in deployment.calls if "switch" in args or "merge" in args or args[0] == "bash"]


def test_root_cwd_stopped_container_and_spaces_use_label_checkout(deployment, monkeypatch):
    monkeypatch.setattr(update.os, "getcwd", lambda: "/root")
    monkeypatch.setenv("MCB_DATABASE_BACKEND", "incorrect-shell-override")
    monkeypatch.setenv("MCB_MYSQL_PASSWORD", "private-shell-password")
    assert update.main(["--revision", PINNED]) == 0
    assert deployment.head == PINNED and deployment.branch == "main"
    assert deployment.lifecycle is not None and not deployment.lifecycle.exists()
    assert deployment.container["State"]["Running"] is False
    assert (deployment.root / ".env").read_text() == "MCB_SECRET_KEY=private-existing-signing-secret\n"
    assert any(args[:3] == ["docker", "ps", "-aq"] for args, _ in deployment.calls)


def test_old_checkout_needs_no_new_helpers_or_environment_label(deployment):
    deployment.container["Config"]["Labels"].pop(update.PREFIX + "project.environment_file")
    assert not (deployment.root / "installers/server/setup_mysql.py").exists()
    assert update.discover_checkout(deployment.container) == deployment.root


def test_repository_root_working_directory_is_also_supported(deployment):
    deployment.container["Config"]["Labels"][update.PREFIX + "project.working_dir"] = str(deployment.root)
    assert update.discover_checkout(deployment.container) == deployment.root


@pytest.mark.parametrize("change", ["extra-config", "env-path", "working-dir", "missing-repo", "symlink-env"])
def test_ambiguous_or_nonstandard_paths_stop_without_git_or_container_changes(deployment, tmp_path, change):
    labels = deployment.container["Config"]["Labels"]
    if change == "extra-config":
        labels[update.PREFIX + "project.config_files"] += "," + str(tmp_path / "custom.yaml")
    elif change == "env-path":
        labels[update.PREFIX + "project.environment_file"] = str(deployment.root / "other.env")
    elif change == "working-dir":
        labels[update.PREFIX + "project.working_dir"] = str(tmp_path)
    elif change == "missing-repo":
        (deployment.root / ".git").rmdir()
    else:
        env = deployment.root / ".env"
        saved = deployment.root / "saved-env"
        env.rename(saved)
        env.symlink_to(saved)
    assert update.main([]) == 1
    assert not any("git" in args for args, _ in deployment.calls)
    assert not mutations(deployment)


@pytest.mark.parametrize("change", ["wrong-volume", "bind-mount", "nested-mount", "oneoff", "two-containers", "no-container"])
def test_existing_container_and_data_volume_must_be_unambiguous(deployment, change):
    if change == "wrong-volume":
        deployment.container["Mounts"][0]["Name"] = "other-project-data"
    elif change == "bind-mount":
        deployment.container["Mounts"][0]["Type"] = "bind"
    elif change == "nested-mount":
        deployment.container["Mounts"].append({"Type": "bind", "Destination": "/data/minicodebridge.sqlite3"})
    elif change == "oneoff":
        deployment.container["Config"]["Labels"][update.PREFIX + "oneoff"] = "True"
    elif change == "two-containers":
        deployment.ids += "\n" + "e" * 64
    else:
        deployment.ids = ""
    assert update.main([]) == 1
    assert not mutations(deployment)


def test_nonlocal_docker_is_rejected_before_path_discovery(deployment, monkeypatch):
    deployment.endpoint = "tcp://remote.example:2376"
    monkeypatch.setattr(update, "discover_checkout", lambda *a: pytest.fail("Remote Docker must not inspect local paths"))
    assert update.main([]) == 1
    assert not any(args[:2] == ["docker", "ps"] for args, _ in deployment.calls)


def test_explicit_docker_context_takes_precedence_over_host(deployment):
    update.require_local_docker({"DOCKER_CONTEXT": "selected", "DOCKER_HOST": "tcp://other-host:2376"})
    assert deployment.calls[0][0] == ["docker", "context", "inspect", "selected"]


def test_git_runs_as_repository_owner_and_environment_overrides_are_removed(deployment, monkeypatch):
    monkeypatch.setattr(update.pwd, "getpwuid", lambda uid: SimpleNamespace(pw_name="checkout-owner"))
    monkeypatch.setenv("GIT_DIR", "/another/repository")
    assert update.main([]) == 0
    calls = [(args, kwargs) for args, kwargs in deployment.calls if "git" in args]
    prefix = ["git"] if (deployment.root / ".git").lstat().st_uid == 0 else ["runuser", "-u", "checkout-owner", "--"]
    assert calls and all(args[:len(prefix)] == prefix for args, _ in calls)
    assert all("GIT_DIR" not in kwargs["environment"] for _, kwargs in calls)
    assert not any("safe.directory" in part or part == "chown" for args, _ in calls for part in args)


def test_nonroot_git_owner_uses_runuser_without_changing_ownership(monkeypatch):
    class Root:
        def __truediv__(self, _name):
            return SimpleNamespace(lstat=lambda: SimpleNamespace(st_uid=1234))

        def __str__(self):
            return "/srv/existing checkout"

    monkeypatch.setattr(update.pwd, "getpwuid", lambda uid: SimpleNamespace(pw_name="checkout-owner"))
    assert update.git_prefix(Root()) == ["runuser", "-u", "checkout-owner", "--", "git", "-C", "/srv/existing checkout"]


@pytest.mark.parametrize("dirty", [" M server/minicodebridge/__init__.py", "?? local-adjustment.py", "M  README.md"])
def test_local_source_changes_are_preserved_before_fetch(deployment, dirty):
    deployment.dirty = dirty
    assert update.main([]) == 1
    assert not deployment.fetched and not mutations(deployment)


def test_changes_during_fetch_stop_before_checkout(deployment):
    deployment.dirty_after_fetch = " M README.md"
    assert update.main([]) == 1
    assert deployment.fetched and not mutations(deployment)


@pytest.mark.parametrize("divergence", [(OLD, TIP), ("refs/heads/main", TIP), (PINNED, TIP)])
def test_local_commits_and_unrelated_pins_cannot_be_overwritten(deployment, divergence):
    deployment.non_ancestors.add(divergence)
    arguments = ["--revision", PINNED] if divergence[0] == PINNED else []
    assert update.main(arguments) == 1
    assert not mutations(deployment) and deployment.head == OLD


def test_unexpected_remote_is_rejected_without_printing_credentials(deployment, capsys):
    deployment.origin = "https://private-token@other.example/MiniLangProject/MiniCodeBridge.git"
    assert update.main([]) == 1
    output = capsys.readouterr()
    assert "private-token" not in output.out + output.err
    assert "other.example" not in output.out + output.err
    assert not deployment.fetched and not mutations(deployment)


@pytest.mark.parametrize("origin", [
    "https://github.com/MiniLangProject/MiniCodeBridge.git",
    "git@github.com:MiniLangProject/MiniCodeBridge.git",
    "ssh://git@github.com/MiniLangProject/MiniCodeBridge.git",
])
def test_expected_github_origins_are_supported(origin):
    assert update.expected_origin(origin)


def test_missing_main_can_be_created_without_deleting_current_branch(deployment):
    deployment.main_exists = False
    assert update.main([]) == 0
    assert deployment.head == TIP and deployment.branch == "main"
    assert not any("reset" in args or "clean" in args or "-D" in args for args, _ in deployment.calls)


def test_final_head_mismatch_never_runs_lifecycle(deployment):
    deployment.wrong_head = True
    assert update.main([]) == 1
    assert deployment.lifecycle is None


def test_explicit_repository_is_validated_not_used_as_blind_override(deployment, tmp_path):
    assert update.discover_checkout(deployment.container, deployment.root) == deployment.root
    with pytest.raises(update.UpdateError):
        update.discover_checkout(deployment.container, tmp_path / "missing")


def test_lifecycle_failure_is_returned_without_retry(deployment):
    deployment.lifecycle_status = 7
    assert update.main([]) == 7
    assert sum(args[0] == "bash" for args, _ in deployment.calls) == 1


def test_root_is_required_before_any_command(deployment, monkeypatch, capsys):
    monkeypatch.setattr(update.os, "geteuid", lambda: 1000)
    assert update.main([]) == 1
    assert deployment.calls == [] and "as root" in capsys.readouterr().err


def test_run_boundary_uses_closed_stdin_and_redacts_failures(monkeypatch):
    captured = {}

    def process(args, **kwargs):
        captured.update(kwargs)
        return subprocess.CompletedProcess(args, 1, "private-output", "secret-remote-url")

    monkeypatch.setattr(update.subprocess, "run", process)
    with pytest.raises(update.UpdateError) as failure:
        update.run(["git", "fetch", "origin", "main"])
    assert captured["stdin"] is subprocess.DEVNULL
    assert "secret-remote-url" not in str(failure.value) and "private-output" not in str(failure.value)
