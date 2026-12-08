#!/usr/bin/env python3
"""Preview or add proxy trust settings to an existing Caddy deployment's .env.

This one-time migration recognizes the route created by deploy_existing_caddy.py.
It never starts, stops, rebuilds or reloads a container. Run the normal application
update after applying the verified settings.
"""

import argparse
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "minicodebridge_deployment_helpers", Path(__file__).with_name("deploy_existing_caddy.py")
)
_helpers = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_helpers)
private_file = _helpers.private_file
sync_directory = _helpers.sync_directory
trusted_proxy_networks = _helpers.trusted_proxy_networks
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")


class MigrationError(RuntimeError):
    """An actionable failure whose message contains no configuration secrets."""


def read_regular(path, *, limit=1024 * 1024):
    """Read one bounded, non-linked file through a single no-follow descriptor."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
                raise MigrationError(f"{path.name} must be a bounded regular file without links.")
            content = handle.read(limit + 1)
            if len(content) > limit:
                raise MigrationError(f"{path.name} is too large for this migration.")
            return content, info
    except OSError:
        raise MigrationError(f"Cannot safely read {path.name}; check the file and its permissions.") from None


def require_single_line_values(text):
    """Reject multiline dotenv quoting before interpreting any apparent keys.

    The original installer writes single-line literals. An assignment-looking
    line inside a quoted secret must never be treated as an actual trust key.
    """
    for line in text.splitlines():
        assignment = re.match(r"^[ \t]*(?:export[ \t]+)?[^#=\s]+[ \t]*=[ \t]*(.*)$", line)
        if not assignment or assignment[1][:1] not in ("'", '"'):
            continue
        value, escaped, closed = assignment[1], False, False
        for index, character in enumerate(value[1:], 1):
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == value[0]:
                remaining = value[index + 1:].strip()
                closed = not remaining or remaining.startswith("#")
                break
        if not closed:
            raise MigrationError("This migration supports only single-line dotenv values; "
                                 "multiline or ambiguous quoted assignments require manual migration.")


def definitions(text, key):
    """Find literal dotenv assignments without evaluating shell or interpolation."""
    require_single_line_values(text)
    result = []
    for index, line in enumerate(text.splitlines(keepends=True)):
        if not re.match(rf"^[ \t]*(?:export[ \t]+)?{key}(?=[ \t=\r\n]|$)", line):
            continue
        match = re.fullmatch(rf"[ \t]*(?:export[ \t]+)?{key}[ \t]*=([^\r\n]*)(\r?\n)?", line)
        if not match:
            raise MigrationError(f"Unsupported {key} assignment; edit that setting manually.")
        value = match[1].strip()
        if value[:1] in ("'", '"'):
            quoted = re.fullmatch(r"(['\"])(.*?)\1(?:[ \t]+#.*)?", value)
            if not quoted:
                raise MigrationError(f"Unsupported quoted {key} value; edit it manually.")
            value = quoted[2]
        elif value.startswith("#"):
            value = ""
        else:
            value = re.split(r"[ \t]+#", value, maxsplit=1)[0].rstrip()
        result.append((index, value, match[2] or ""))
    if len(result) > 1:
        raise MigrationError(f"{key} occurs more than once; resolve the duplicate first.")
    return result


def validate_domain(value):
    if not isinstance(value, str):
        raise MigrationError("The domain must be an ASCII DNS hostname without a scheme or port.")
    domain = value.lower().rstrip(".")
    if (len(domain) > 253 or "." not in domain or not any(c.isalpha() for c in domain)
            or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part)
                   for part in domain.split("."))):
        raise MigrationError("The domain must be an ASCII DNS hostname without a scheme or port.")
    return domain


def saved_domain(root):
    try:
        payload, _ = read_regular(root / "instance/deployment-admin.json", limit=65536)
        value = json.loads(payload)["url"]
        if not isinstance(value, str):
            raise ValueError
        url = urlsplit(value)
        if (url.scheme != "https" or url.username or url.password or url.port not in (None, 443)
                or url.path not in ("", "/") or url.query or url.fragment):
            raise ValueError
        return validate_domain(url.hostname)
    except (MigrationError, ValueError, TypeError, KeyError, UnicodeError):
        raise MigrationError("Cannot read the saved installation URL; supply --domain with its hostname.") from None


def docker_query(root, environment):
    # As in the original installer, inherited MCB_* variables must not override
    # the deployment file or reach the read-only Docker queries.
    environment = {key: value for key, value in environment.items() if not key.startswith("MCB_")}

    def query(*args):
        try:
            result = subprocess.run(["docker", *args], cwd=root, env=environment,
                                    capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError):
            raise MigrationError("A Docker query failed or timed out; no Docker configuration was changed.") from None
        if result.returncode:
            # Docker/Caddy stderr can contain config fragments or credentials.
            raise MigrationError("A Docker query failed; check the engine and Caddy configuration locally.")
        return result.stdout.strip()

    return query


def json_result(query, *args):
    try:
        return json.loads(query(*args))
    except (ValueError, TypeError):
        raise MigrationError("Docker or Caddy returned invalid JSON; inspect the configuration locally.") from None


def require_local_engine(query, environment):
    if environment.get("DOCKER_CONTEXT"):
        context = environment["DOCKER_CONTEXT"]
    elif environment.get("DOCKER_HOST"):
        endpoint = environment["DOCKER_HOST"]
        context = None
    else:
        context = query("context", "show")
    if context is not None:
        try:
            endpoint = json_result(query, "context", "inspect", context)[0]["Endpoints"]["docker"]["Host"]
        except (KeyError, IndexError, TypeError):
            raise MigrationError("Cannot determine the active Docker endpoint.") from None
    if not isinstance(endpoint, str) or not endpoint.startswith("unix:///"):
        raise MigrationError("Run this migration on the Docker host with a local Unix-socket engine.")


def bridge_backend(handlers, depth=0):
    """Follow only unconditional subroutes within the already matched host route."""
    if depth > 16 or not isinstance(handlers, list):
        return False
    for handler in handlers:
        if not isinstance(handler, dict):
            continue
        if handler.get("handler") == "reverse_proxy" and any(
            isinstance(upstream, dict) and upstream.get("dial") == "minicodebridge:8000"
            for upstream in handler.get("upstreams", [])
        ):
            return True
        if handler.get("handler") == "subroute" and any(
            isinstance(route, dict) and not route.get("match")
            and bridge_backend(route.get("handle", []), depth + 1)
            for route in handler.get("routes", [])
        ):
            return True
    return False


def has_bridge_route(adapted, domain):
    try:
        servers = adapted.get("apps", {}).get("http", {}).get("servers", {}).values()
        return any(route.get("match") == [{"host": [domain]}]
                   and bridge_backend(route.get("handle", []))
                   for server in servers for route in server.get("routes", []))
    except (AttributeError, TypeError):
        raise MigrationError("Caddy returned an unsupported route structure.") from None


def inspect_container(query, identifier):
    value = json_result(query, "inspect", "--type", "container", identifier)
    if not isinstance(value, list) or len(value) != 1 or not isinstance(value[0], dict):
        raise MigrationError("Docker returned an unexpected container description.")
    return value[0]


def find_proxy(query, network, domain, container=None):
    identifiers = [container] if container else query("ps", "-q", "--filter", "network=" + network).split()
    matches = []
    for identifier in identifiers:
        if not NAME.fullmatch(identifier):
            raise MigrationError("Docker returned an invalid container identifier.")
        item = inspect_container(query, identifier)
        args = item.get("Args") or []
        attached = item.get("NetworkSettings", {}).get("Networks", {})
        if (not item.get("State", {}).get("Running") or network not in attached
                or Path(item.get("Path", "")).name != "caddy" or not args or args[0] != "run"):
            continue
        if (args.count("--config") != 1
                or args[args.index("--config") + 1:][:1] != ["/etc/caddy/Caddyfile"]
                or any(arg.startswith(("--resume", "--config=", "--adapter=")) for arg in args)):
            continue
        if ("--adapter" in args and (args.count("--adapter") != 1
                or args[args.index("--adapter") + 1:][:1] != ["caddyfile"])):
            continue
        adapted = json_result(query, "exec", identifier, "caddy", "adapt", "--config",
                              "/etc/caddy/Caddyfile", "--adapter", "caddyfile")
        if has_bridge_route(adapted, domain):
            matches.append(item)
    if len(matches) != 1:
        raise MigrationError("No unique running Caddy has the matching domain/bridge route on the saved network. "
                             "Check the deployment, then use --domain and/or --proxy-container if needed.")
    return matches[0]


def proposed_environment(text, values):
    newline = "\r\n" if "\r\n" in text else "\n"
    for key, value in values.items():
        found = definitions(text, key)
        if found:
            index, previous, ending = found[0]
            if previous == value:
                continue
            if previous:
                raise MigrationError(f"{key} is already configured differently; it will not be overwritten.")
            lines = text.splitlines(keepends=True)
            lines[index] = key + "=" + value + ending
            text = "".join(lines)
        else:
            text += ("" if not text or text.endswith("\n") else newline) + key + "=" + value + newline
    return text.encode("utf-8")


def apply_environment(root, original, info, updated, *, backup_prefix="env-before-trust-"):
    path, instance = root / ".env", root / "instance"
    if not instance.exists() and not instance.is_symlink():
        instance.mkdir(mode=0o700)
        sync_directory(root)
    metadata = instance.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_mode & 0o022:
        raise MigrationError("instance must be a regular directory that other users cannot modify.")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as current:
        fcntl.flock(current.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        check = os.fstat(current.fileno())
        if ((check.st_dev, check.st_ino) != (info.st_dev, info.st_ino)
                or check.st_nlink != 1 or current.read(len(original) + 1) != original):
            raise MigrationError(".env changed during discovery; rerun the migration after checking it.")
        backup = instance / (backup_prefix + secrets.token_hex(8) + ".bak")
        private_file(backup, original)
        temporary_fd, temporary = tempfile.mkstemp(prefix=".env-update-", dir=root)
        try:
            with os.fdopen(temporary_fd, "wb") as handle:
                os.fchown(handle.fileno(), info.st_uid, info.st_gid)
                handle.write(updated)
                handle.flush()
                os.fsync(handle.fileno())
            latest, latest_info = read_regular(path)
            if ((latest_info.st_dev, latest_info.st_ino) != (info.st_dev, info.st_ino) or latest != original):
                raise MigrationError(".env changed before replacement; the edited file was preserved.")
            os.replace(temporary, path)
            sync_directory(root)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    return backup


def migrate(*, root=ROOT, apply=False, domain=None, proxy_container=None, environment=None):
    root = Path(root).resolve()
    environment = dict(os.environ if environment is None else environment)
    if proxy_container and not NAME.fullmatch(proxy_container):
        raise MigrationError("--proxy-container must be a Docker container name or ID.")
    original, info = read_regular(root / ".env")
    try:
        text = original.decode("utf-8")
    except UnicodeError:
        raise MigrationError(".env must use UTF-8 text for this migration.") from None
    networks = definitions(text, "MCB_PROXY_NETWORK")
    if len(networks) != 1 or not NAME.fullmatch(networks[0][1]):
        raise MigrationError("MCB_PROXY_NETWORK must name one existing network without interpolation.")
    network = networks[0][1]
    domain = validate_domain(domain) if domain is not None else saved_domain(root)
    query = docker_query(root, environment)
    require_local_engine(query, environment)
    proxy = find_proxy(query, network, domain, proxy_container)
    try:
        proxies = trusted_proxy_networks(proxy["NetworkSettings"]["Networks"][network])
    except (ValueError, TypeError, RuntimeError, KeyError):
        raise MigrationError("Caddy has no usable exact IP addresses on the saved network.") from None
    values = {"MCB_TRUSTED_PROXIES": proxies, "MCB_TRUSTED_HOSTS": domain + ",127.0.0.1"}
    updated = proposed_environment(text, values)
    backup = None
    if apply and updated != original:
        current = inspect_container(query, proxy["Id"])
        if (not current.get("State", {}).get("Running") or current.get("NetworkSettings") != proxy.get("NetworkSettings")):
            raise MigrationError("The Caddy network attachment changed; rerun discovery before applying.")
        backup = apply_environment(root, original, info, updated)
    return {"domain": domain, "proxy": proxy["Name"].lstrip("/"), "values": values,
            "changed": updated != original, "backup": backup}


def main(argv=None, *, root=ROOT, environment=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Write the verified settings and a private .env backup")
    parser.add_argument("--domain", help="Public hostname when the saved installation URL is unavailable")
    parser.add_argument("--proxy-container", help="Select one existing Caddy container; its route and network are still verified")
    args = parser.parse_args(argv)
    try:
        result = migrate(root=root, apply=args.apply, domain=args.domain,
                         proxy_container=args.proxy_container, environment=environment)
    except MigrationError as error:
        print(f"Migration stopped: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError):
        print("Migration stopped: could not safely read or update local deployment metadata. "
              "No Docker configuration was changed; check the private .env and any backup locally.", file=sys.stderr)
        return 1
    print(f"Domain: {result['domain']}\nCaddy: {result['proxy']}")
    for key, value in result["values"].items():
        print(f"{key}={value}")
    if result["backup"]:
        print(f"Applied. Private backup: {result['backup']}")
    elif result["changed"]:
        print("Preview only; no files changed. Run again with --apply to write these settings.")
    else:
        print("The trust settings already match; no files changed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
