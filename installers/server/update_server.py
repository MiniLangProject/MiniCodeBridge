#!/usr/bin/env python3
"""Locate and update an existing MiniCodeBridge Docker/Caddy installation.

This standard-library-only bootstrap may be downloaded and run from any working
directory. It discovers the existing checkout before using Git or importing any
repository helpers, then runs the checked-out lifecycle script from a private
temporary copy. Run it as root on the Docker host.
"""

import argparse
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


PROJECT = "minicodebridge"
PREFIX = "com.docker.compose."
COMPOSE_FILES = ("installers/server/compose.app.yaml", "installers/server/compose.docker-proxy.yaml")
LIFECYCLE = "installers/server/update_server.sh"
REVISION = re.compile(r"[0-9a-fA-F]{40}")


class UpdateError(RuntimeError):
    """An actionable failure without command output or secret configuration."""


def run(arguments, *, cwd=None, environment=None, timeout=120, check=True, capture=True):
    """One replaceable process boundary; never echo captured diagnostic output."""
    try:
        result = subprocess.run(arguments, cwd=cwd, env=environment, stdin=subprocess.DEVNULL,
                                capture_output=capture, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        raise UpdateError("A required command could not run or timed out; inspect the local installation.") from None
    if check and result.returncode:
        # Git/Docker output may contain credential-bearing URLs or expanded env.
        raise UpdateError("A required command failed; the update was stopped without automatic rollback.")
    return result


def output(arguments, **kwargs):
    return run(arguments, **kwargs).stdout.strip()


def json_output(arguments, **kwargs):
    try:
        return json.loads(output(arguments, **kwargs))
    except (ValueError, TypeError):
        raise UpdateError("Docker returned an unexpected response; no deployment change was attempted.") from None


def require_local_docker(environment):
    context = environment.get("DOCKER_CONTEXT")
    if context:
        endpoint = None
    elif environment.get("DOCKER_HOST"):
        endpoint = environment["DOCKER_HOST"]
    else:
        context = output(["docker", "context", "show"], environment=environment)
        endpoint = None
    if context:
        try:
            endpoint = json_output(["docker", "context", "inspect", context], environment=environment)[0]["Endpoints"]["docker"]["Host"]
        except (KeyError, IndexError, TypeError):
            raise UpdateError("Cannot determine the active Docker endpoint.") from None
    if not isinstance(endpoint, str) or not endpoint.startswith("unix:///"):
        raise UpdateError("Run this updater on the Docker host with a local Unix-socket Docker endpoint.")


def existing_server(environment):
    identifiers = output([
        "docker", "ps", "-aq", "--filter", "label=" + PREFIX + "project=" + PROJECT,
        "--filter", "label=" + PREFIX + "service=server",
        "--filter", "label=" + PREFIX + "oneoff=False",
    ], environment=environment).split()
    if len(identifiers) != 1 or not re.fullmatch(r"[0-9a-fA-F]{12,64}", identifiers[0]):
        raise UpdateError("Expected exactly one existing MiniCodeBridge server container, including stopped containers.")
    items = json_output(["docker", "inspect", "--type", "container", identifiers[0]], environment=environment)
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        raise UpdateError("Docker returned an unexpected server container description.")
    container = items[0]
    labels = container.get("Config", {}).get("Labels") or {}
    expected = {"project": PROJECT, "service": "server", "oneoff": "False"}
    if not isinstance(labels, dict) or any(labels.get(PREFIX + key) != value for key, value in expected.items()):
        raise UpdateError("The discovered container does not match the supported Compose project and service.")
    mounts = container.get("Mounts") or []
    data = [item for item in mounts if isinstance(item, dict) and item.get("Destination") == "/data"]
    if (len(data) != 1 or data[0].get("Type") != "volume"
            or data[0].get("Name") != PROJECT + "_bridge-data"
            or any(isinstance(item, dict) and str(item.get("Destination", "")).startswith("/data/") for item in mounts)):
        raise UpdateError("The existing /data mount is customized or ambiguous; preserve its mapping before using this updater.")
    return container


def label_paths(value, label, *, optional=False):
    if optional and not value:
        return []
    if not isinstance(value, str) or not value or any(ord(char) < 32 for char in value):
        raise UpdateError(f"The container's {label} label is missing or invalid; inspect its saved Compose configuration.")
    paths = [Path(part) for part in value.split(",")]
    if any(not path.is_absolute() for path in paths):
        raise UpdateError(f"The container's {label} label must contain absolute local paths.")
    return paths


def regular(path):
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except OSError:
        return False


def checkout_candidate(path):
    try:
        root = path.resolve(strict=True)
        git = (root / ".git").lstat()
        env = (root / ".env").lstat()
        return (root.is_dir() and (stat.S_ISDIR(git.st_mode) or stat.S_ISREG(git.st_mode))
                and stat.S_ISREG(env.st_mode) and env.st_nlink == 1
                and all(regular(root / name) for name in (*COMPOSE_FILES, "server/minicodebridge/__init__.py")))
    except OSError:
        return False


def discover_checkout(container, override=None):
    labels = container["Config"]["Labels"]
    files = label_paths(labels.get(PREFIX + "project.config_files"), "config_files")
    environment_files = label_paths(labels.get(PREFIX + "project.environment_file"), "environment_file", optional=True)
    working = label_paths(labels.get(PREFIX + "project.working_dir"), "working_dir", optional=True)
    if len(working) > 1:
        raise UpdateError("The Compose working-directory label is ambiguous.")
    if override is not None:
        candidates = [Path(override).expanduser()]
    else:
        candidates = []
        for path in [*(item.parent for item in files), *(item.parent for item in environment_files), *working]:
            candidates.extend((path, *path.parents))
    roots = {path.resolve() for path in candidates if checkout_candidate(path)}
    if len(roots) != 1:
        raise UpdateError("Cannot uniquely locate the existing checkout from Compose labels. "
                          "Confirm that the saved paths still exist; --repo can select a matching candidate.")
    root = roots.pop()
    if [path.resolve() for path in files] != [(root / name).resolve() for name in COMPOSE_FILES]:
        raise UpdateError("The saved Compose configuration contains different paths or extra overrides; it will not be replaced.")
    if environment_files and [path.resolve() for path in environment_files] != [root / ".env"]:
        raise UpdateError("The saved Compose environment file differs from the checkout's .env; it will not be replaced.")
    if working and working[0].resolve() not in {root, root / "installers/server"}:
        raise UpdateError("The Compose working directory conflicts with the existing checkout.")
    return root


def git_prefix(root):
    owner = (root / ".git").lstat().st_uid
    if owner == 0:
        return ["git", "-C", str(root)]
    try:
        username = pwd.getpwuid(owner).pw_name
    except KeyError:
        raise UpdateError("The Git checkout owner has no local user account; ownership was not changed.") from None
    return ["runuser", "-u", username, "--", "git", "-C", str(root)]


def expected_origin(value):
    if re.fullmatch(r"git@github\.com:MiniLangProject/MiniCodeBridge(?:\.git)?/?", value, re.IGNORECASE):
        return True
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in {"https", "ssh"} or parsed.hostname != "github.com" or parsed.query or parsed.fragment:
            return False
        if parsed.port not in (None, 443 if parsed.scheme == "https" else 22):
            return False
        if parsed.scheme == "ssh" and (parsed.username != "git" or parsed.password is not None):
            return False
        path = parsed.path.rstrip("/")
        if path.endswith(".git"):
            path = path[:-4]
        return path.lower() == "/minilangproject/minicodebridge"
    except ValueError:
        return False


def update_checkout(root, revision, environment):
    arguments = git_prefix(root)
    git_environment = {key: value for key, value in environment.items() if not key.startswith("GIT_")}

    def git(*args, check=True, timeout=120):
        return run([*arguments, *args], cwd=root, environment=git_environment, check=check, timeout=timeout)

    if Path(git("rev-parse", "--show-toplevel").stdout.strip()).resolve() != root:
        raise UpdateError("The discovered directory is not the Git checkout root.")
    if git("status", "--porcelain", "--untracked-files=normal").stdout.strip():
        raise UpdateError("Local source changes or untracked files exist. They were preserved; update stopped before fetching.")
    if not expected_origin(git("remote", "get-url", "origin").stdout.strip()):
        raise UpdateError("origin must refer to MiniLangProject/MiniCodeBridge on GitHub; its URL was not printed.")
    before = git("rev-parse", "HEAD").stdout.strip()
    git("fetch", "--no-tags", "origin", "main", timeout=300)
    tip = git("rev-parse", "--verify", "FETCH_HEAD^{commit}").stdout.strip()
    selected = revision.lower() if revision else tip
    if not REVISION.fullmatch(tip) or not REVISION.fullmatch(selected):
        raise UpdateError("The fetched main revision is not a supported full commit ID.")
    if git("rev-parse", "--verify", selected + "^{commit}").stdout.strip().lower() != selected:
        raise UpdateError("The requested revision must name a commit.")

    def require_ancestor(first, second, message):
        result = git("merge-base", "--is-ancestor", first, second, check=False)
        if result.returncode != 0:
            raise UpdateError(message)

    require_ancestor(selected, tip, "The requested revision is not part of the fetched origin/main history.")
    require_ancestor(before, selected, "The checkout contains commits outside the selected main revision; no checkout or reset was performed.")
    main_exists = git("show-ref", "--verify", "--quiet", "refs/heads/main", check=False)
    if main_exists.returncode not in (0, 1):
        raise UpdateError("Cannot safely inspect the existing main branch.")
    if main_exists.returncode == 0:
        require_ancestor("refs/heads/main", selected, "The local main branch cannot fast-forward to the selected revision; its commits were preserved.")
    if (git("rev-parse", "HEAD").stdout.strip() != before
            or git("status", "--porcelain", "--untracked-files=normal").stdout.strip()):
        raise UpdateError("The checkout changed during the fetch; no checkout or merge was performed.")
    if main_exists.returncode == 0:
        git("switch", "main")
        git("merge", "--ff-only", selected)
    else:
        git("switch", "--create", "main", selected)
    if (git("rev-parse", "HEAD").stdout.strip().lower() != selected
            or git("branch", "--show-current").stdout.strip() != "main"):
        raise UpdateError("The checked-out main revision does not match the selected commit; deployment was not started.")
    return selected


def execute_lifecycle(root, environment):
    source = root / LIFECYCLE
    if not regular(source):
        raise UpdateError("The updated checkout has no regular lifecycle script; deployment was not started.")
    with tempfile.TemporaryDirectory(prefix="minicodebridge-update-") as temporary:
        destination = Path(temporary) / "update_server.sh"
        shutil.copyfile(source, destination)
        destination.chmod(0o700)
        return run(["bash", str(destination)], cwd=root, environment=environment,
                   timeout=None, check=False, capture=False).returncode


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", help="Optional full 40-character commit ID from origin/main")
    parser.add_argument("--repo", type=Path, help="Explicit existing checkout; it must match the saved Compose paths")
    args = parser.parse_args(argv)
    if args.revision and not REVISION.fullmatch(args.revision):
        parser.error("--revision must be a full 40-character hexadecimal commit ID.")
    if sys.platform != "linux" or os.geteuid() != 0:
        print("Run this updater as root on the Linux Docker host (for example with sudo python3).", file=sys.stderr)
        return 1
    environment = {key: value for key, value in os.environ.items() if not key.startswith("MCB_")}
    try:
        require_local_docker(environment)
        container = existing_server(environment)
        root = discover_checkout(container, args.repo)
        print(f"Existing checkout: {root}", flush=True)
        selected = update_checkout(root, args.revision, environment)
        print(f"Updating deployment from main at {selected}.", flush=True)
        return execute_lifecycle(root, environment)
    except UpdateError as error:
        print(f"Update stopped: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError):
        print("Update stopped: could not safely read local deployment metadata. "
              "No automatic database rollback was attempted.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
