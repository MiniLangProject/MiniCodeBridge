#!/usr/bin/env python3
"""Install a fresh MiniCodeBridge application and MySQL behind local Caddy 2."""

import argparse
import base64
import fcntl
import fnmatch
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time
import urllib.request


ROOT = Path(__file__).resolve().parents[2]
ENV = {key: value for key, value in os.environ.items() if not key.startswith("MCB_")}


def run(args, *, data=None, timeout=120, raw=False):
    result = subprocess.run(args, input=data, text=not raw, capture_output=True,
                            cwd=ROOT, env=ENV, timeout=timeout)
    if result.returncode:
        # Compose/Caddy diagnostics can contain expanded credentials or config.
        # They must not be copied into installation logs, even on failure.
        raise RuntimeError(f"Command failed ({args[0]}); inspect its configuration locally.")
    return result.stdout if raw else result.stdout.strip()


def private_file(path, content):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())
    sync_directory(path.parent)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def update_caddy(path, original, addition, identity, *, restore=False):
    """Append a route, or undo only our known append; preserve a file bind mount.

    The original bytes are never rewritten. A durable recovery record is saved
    before the append, so interruption at any byte can be recovered by truncating
    that known suffix. Concurrent unrelated edits are never overwritten.
    """
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
    with os.fdopen(fd, "r+b") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = os.fstat(handle.fileno())
        if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != identity:
            raise RuntimeError("The Caddyfile was replaced concurrently; refusing to overwrite it.")
        content = handle.read()
        if restore:
            if not content.startswith(original) or not addition.startswith(content[len(original):]):
                raise RuntimeError("The Caddyfile contains unrelated changes; manual recovery is required.")
            handle.truncate(len(original))
        elif content != original:
            raise RuntimeError("The Caddyfile changed concurrently; refusing to overwrite it.")
        else:
            handle.seek(0, os.SEEK_END)
            handle.write(addition)
        handle.flush()
        os.fsync(handle.fileno())


def save_caddy_recovery(journal, source, original, addition, identity):
    content = json.dumps({
        "version": 1, "source": str(source), "device": identity[0], "inode": identity[1],
        "original": base64.b64encode(original).decode("ascii"),
        "addition": base64.b64encode(addition).decode("ascii"),
    }).encode("utf-8")
    if len(content) > 16 * 1024 * 1024:
        raise RuntimeError("The Caddy configuration is too large for automatic recovery; use manual integration.")
    private_file(journal, content)


def clear_caddy_recovery(journal):
    journal.unlink()
    sync_directory(journal.parent)


def recover_caddy(journal):
    """Recover a known incomplete file append without requiring a running proxy."""
    fd = os.open(journal, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        metadata = os.fstat(handle.fileno())
        if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.geteuid()
                or metadata.st_mode & 0o077 or metadata.st_size > 16 * 1024 * 1024):
            raise RuntimeError("Recovery requires an owner-only journal created by this operating-system user.")
        record = json.load(handle)
    fields = {"version", "source", "device", "inode", "original", "addition"}
    if (not isinstance(record, dict) or set(record) != fields or record["version"] != 1
            or not isinstance(record["source"], str) or not Path(record["source"]).is_absolute()
            or type(record["device"]) is not int or type(record["inode"]) is not int
            or not isinstance(record["original"], str) or not isinstance(record["addition"], str)):
        raise RuntimeError("Invalid Caddy recovery journal; manual recovery is required.")
    original = base64.b64decode(record["original"], validate=True)
    addition = base64.b64decode(record["addition"], validate=True)
    source = Path(record["source"])
    update_caddy(source, original, addition, (record["device"], record["inode"]), restore=True)
    clear_caddy_recovery(journal)
    print(f"Restored the original Caddyfile: {source}")
    print("Reload or start the existing Caddy container using its normal operating procedure.")
    print("Application data, credentials and the backup were preserved; do not rerun fresh installation.")


def validate_candidate(proxy_container, candidate, *, original, adapted):
    # Adapt stdin from the Caddyfile directory so relative imports resolve as
    # before. First compare the original's result: a module with other cwd-
    # dependent adaptation must use manual integration. Provision the native
    # JSON using the container's usual cwd, preserving relative runtime paths.
    # No temporary config enters an import glob or survives a process crash.
    adapt = ["docker", "exec", "-i", "--workdir", "/etc/caddy", proxy_container,
             "caddy", "adapt", "--config", "-", "--adapter", "caddyfile"]
    if json.loads(run(adapt, data=original, raw=True)) != adapted:
        raise RuntimeError("Caddy adaptation depends on its working directory; use manual integration.")
    native = run(adapt, data=candidate, raw=True)
    run(["docker", "exec", "-i", proxy_container, "caddy", "validate", "--config", "-"],
        data=native, raw=True)


def print_deployment_location(domain, username, credentials, backup):
    # Passwords are deliberately available only in the private credential file,
    # never in terminal, automation or deployment logs.
    print(f"URL: https://{domain}\nUsername: {username}")
    print(f"Private credentials: {credentials}\nOriginal Caddyfile backup: {backup}")


def fresh_deployment_environment(network, proxies, domain):
    spec = importlib.util.spec_from_file_location(
        "minicodebridge_fresh_mysql_setup", Path(__file__).with_name("setup_mysql.py")
    )
    setup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(setup)
    return setup.mysql_environment(fresh=True) + (
        "MCB_PROXY_NETWORK=" + network + "\nMCB_TRUSTED_PROXIES=" + proxies
        + "\nMCB_TRUSTED_HOSTS=" + domain + ",127.0.0.1\n"
    ).encode("utf-8")


def trusted_proxy_networks(attachment):
    """Trust only the inspected proxy addresses, never its entire shared subnet."""
    addresses = []
    for key in ("IPAddress", "GlobalIPv6Address"):
        value = attachment.get(key)
        if not value:
            continue
        address = ipaddress.ip_address(value)
        if address.is_unspecified or address.is_multicast:
            raise RuntimeError("The proxy network attachment has no usable address.")
        addresses.append(f"{address.compressed}/{address.max_prefixlen}")
    if not addresses:
        raise RuntimeError("Cannot determine the proxy's exact IP address on the selected network.")
    return ",".join(["127.0.0.1/32", "::1/128", *addresses])


def check_response(url, *, timeout=3):
    with urllib.request.urlopen(url + "/healthz", timeout=timeout) as response:
        if response.geturl() != url + "/healthz" or response.status != 200 or json.load(response).get("status") != "ok":
            raise RuntimeError("Unexpected health response.")
    with urllib.request.urlopen(url + "/login", timeout=timeout) as response:
        cookie = response.headers.get("Set-Cookie", "")
        if response.geturl() != url + "/login" or response.status != 200 or not all(item in cookie for item in
                                           ("mcb_session=", "Secure", "HttpOnly", "SameSite=Lax")):
            raise RuntimeError("Login response or secure cookie flags are incorrect.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--domain")
    parser.add_argument("--proxy-container")
    parser.add_argument("--admin", default="admin")
    parser.add_argument("--network", help="Existing network, required if selection is ambiguous")
    parser.add_argument("--recover-caddy", action="store_true", help="Restore a known interrupted Caddyfile append")
    args = parser.parse_args()
    journal = ROOT / "instance" / "caddy-update.json"
    if args.recover_caddy:
        recover_caddy(journal)
        return
    if not args.domain or not args.proxy_container:
        parser.error("--domain and --proxy-container are required for a fresh installation.")
    if journal.exists() or journal.is_symlink():
        raise RuntimeError("An unfinished Caddy update exists. Run this installer with --recover-caddy first.")
    args.domain = args.domain.lower().rstrip(".")
    labels = args.domain.split(".")
    if len(args.domain) > 253 or len(labels) < 2 or not any(c.isalpha() for c in args.domain) or any(
        not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels
    ):
        parser.error("--domain must be an ASCII DNS hostname, without scheme or port.")
    for value in (args.proxy_container, args.network):
        if value is not None and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", value):
            parser.error("Invalid container or network name.")
    if not re.fullmatch(r"[A-Za-z0-9._-]{3,64}", args.admin):
        parser.error("Invalid administrator username.")

    if os.environ.get("DOCKER_CONTEXT"):
        context = os.environ["DOCKER_CONTEXT"]
        endpoint = json.loads(run(["docker", "context", "inspect", context]))[0]["Endpoints"]["docker"]["Host"]
    elif os.environ.get("DOCKER_HOST"):
        endpoint = os.environ["DOCKER_HOST"]
    else:
        context = run(["docker", "context", "show"])
        endpoint = json.loads(run(["docker", "context", "inspect", context]))[0]["Endpoints"]["docker"]["Host"]
    if not endpoint.startswith("unix://"):
        raise RuntimeError("Run this installer on the Docker host with a local Unix-socket engine.")
    run(["docker", "info", "--format", "{{.ServerVersion}}"])
    run(["docker", "compose", "version"])
    instance, env_file = ROOT / "instance", ROOT / ".env"
    credentials = instance / "deployment-admin.json"
    if env_file.exists() or env_file.is_symlink() or credentials.exists() or credentials.is_symlink():
        raise RuntimeError("An environment or deployment credential file already exists; fresh installs only.")
    if instance.is_symlink() or (instance.exists() and not instance.is_dir()):
        raise RuntimeError("instance must be a regular directory, not a symlink.")
    project_filter = "label=com.docker.compose.project=minicodebridge"
    if run(["docker", "ps", "-aq", "--filter", project_filter]):
        raise RuntimeError("A minicodebridge Compose project already exists.")
    volumes = run(["docker", "volume", "ls", "--format", "{{.Name}}"])
    if {"minicodebridge_bridge-data", "minicodebridge_mysql-data"}.intersection(volumes.splitlines()) or run(
        ["docker", "volume", "ls", "-q", "--filter", project_filter]
    ):
        raise RuntimeError("Existing MiniCodeBridge data volumes must not be overwritten.")

    proxy = json.loads(run(["docker", "inspect", args.proxy_container]))[0]
    if not proxy["State"]["Running"]:
        raise RuntimeError("The reverse proxy container is not running.")
    caddy = ["docker", "exec", args.proxy_container, "caddy"]
    if not run(caddy + ["version"]).startswith("v2."):
        raise RuntimeError("The existing proxy must run Caddy 2.")
    cmd = proxy.get("Args") or []
    if Path(proxy.get("Path", "")).name != "caddy" or not cmd or cmd[0] != "run":
        raise RuntimeError("The proxy must use the standard caddy run startup command.")
    if any(arg.startswith("--resume") for arg in cmd) or cmd.count("--config") != 1 or cmd[cmd.index("--config") + 1:] == []:
        raise RuntimeError("Caddy must run with an explicit Caddyfile, without --resume.")
    if cmd[cmd.index("--config") + 1] != "/etc/caddy/Caddyfile":
        raise RuntimeError("Caddy uses a different startup configuration; manual integration is required.")
    mounts = [m for m in proxy["Mounts"] if m["Type"] == "bind" and m["Destination"] == "/etc/caddy/Caddyfile"]
    if len(mounts) != 1:
        raise RuntimeError("Expected a file bind mount at /etc/caddy/Caddyfile.")
    source = Path(mounts[0]["Source"])
    if source.is_symlink() or not source.is_file():
        raise RuntimeError("The Caddyfile source must be a regular local file.")
    with source.open("r+b") as handle:
        metadata, original = os.fstat(handle.fileno()), handle.read()
    if not stat.S_ISREG(metadata.st_mode):
        raise RuntimeError("The Caddyfile source is not a regular file.")
    identity = (metadata.st_dev, metadata.st_ino)
    visible_file = ["docker", "exec", args.proxy_container, "cat", "/etc/caddy/Caddyfile"]
    if run(visible_file, raw=True) != original:
        raise RuntimeError("The Caddy file bind mount is stale or mismatched; repair it manually before deployment.")
    adapted = json.loads(run(caddy + ["adapt", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]))

    def occupied(value):
        if isinstance(value, dict):
            hosts = value.get("host", [])
            return (isinstance(hosts, list) and any(isinstance(h, str) and
                    fnmatch.fnmatchcase(args.domain, h.lower()) for h in hosts)) or any(occupied(v) for v in value.values())
        return isinstance(value, list) and any(occupied(v) for v in value)

    if args.domain.encode() in original.lower() or occupied(adapted):
        raise RuntimeError("The requested hostname is already present in the Caddy configuration.")
    run(caddy + ["validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
    attached = proxy["NetworkSettings"]["Networks"]
    networks = {name: json.loads(run(["docker", "network", "inspect", name]))[0] for name in attached}
    defaults = [name for name, net in networks.items() if
                (net.get("Labels") or {}).get("com.docker.compose.network") == "default" and
                (net.get("Labels") or {}).get("com.docker.compose.project") ==
                (proxy["Config"].get("Labels") or {}).get("com.docker.compose.project")]
    network = args.network or (next(iter(attached)) if len(attached) == 1 else defaults[0] if len(defaults) == 1 else None)
    if network not in attached:
        raise RuntimeError("Specify --network with one existing network attached to the proxy.")
    net = networks[network]
    if net["Driver"] not in ("bridge", "overlay") or (net.get("Options") or {}).get("com.docker.network.bridge.default_bridge") == "true":
        raise RuntimeError("A user-defined Docker bridge/attachable overlay network is required.")
    if net["Driver"] == "overlay" and not net.get("Attachable"):
        raise RuntimeError("The selected overlay network is not attachable.")
    for container_id, container in (net.get("Containers") or {}).items():
        links = json.loads(run(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", container_id]))
        if container["Name"] == "minicodebridge" or "minicodebridge" in (links[network].get("Aliases") or []):
            raise RuntimeError("The minicodebridge network alias is already in use.")

    addition = ("\n\n" + args.domain + " {\n    reverse_proxy minicodebridge:8000 {\n        flush_interval -1\n    }\n}\n").encode()
    candidate = original + addition
    trusted_proxies = trusted_proxy_networks(attached[network])
    validate_candidate(args.proxy_container, candidate, original=original, adapted=adapted)
    instance.mkdir(mode=0o700, exist_ok=True)
    sync_directory(instance.parent)
    backup = instance / ("caddyfile-before-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + ".txt")
    private_file(backup, original)
    private_file(env_file, fresh_deployment_environment(network, trusted_proxies, args.domain))
    compose = ["docker", "compose", "--project-name", "minicodebridge", "--env-file", str(env_file),
               "-f", str(ROOT / "installers/server/compose.app.yaml"),
               "-f", str(ROOT / "installers/server/compose.docker-proxy.yaml")]
    state = {"app": False, "caddy": False}
    try:
        run(compose + ["config", "--quiet"])
        print("Building the application and preparing its private MySQL service...", flush=True)
        run(compose + ["build"], timeout=900)
        state["app"] = True
        run(compose + ["up", "-d", "--wait", "--wait-timeout", "180"], timeout=240)
        probe = """import json,urllib.request
for path in ('/healthz','/login'):
 r=urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8000'+path,headers={'Host':DOMAIN,'X-Forwarded-Proto':'https'}),timeout=3)
 assert r.status==200
 if path=='/healthz': assert json.load(r)['status']=='ok'
 else: assert all(x in r.headers.get('Set-Cookie','') for x in ('mcb_session=','Secure','HttpOnly','SameSite=Lax'))
""".replace("DOMAIN", repr(args.domain))
        for attempt in range(15):
            try:
                run(compose + ["exec", "-T", "server", "python", "-c", probe], timeout=10)
                break
            except RuntimeError:
                if attempt == 14:
                    raise
                time.sleep(1)
        account = {"username": args.admin, "password": secrets.token_urlsafe(24)}
        bootstrap = """import json,sys
from minicodebridge import create_app,db
account=json.load(sys.stdin)
with create_app().app_context():
 user=db.create_user(account['username'],account['password'],True)
 db.audit('user.bootstrap_admin',user['id'],user['id'])
"""
        run(compose + ["exec", "-T", "server", "python", "-c", bootstrap], data=json.dumps(account))
        private_file(credentials, json.dumps({"url": "https://" + args.domain, **account}, indent=2).encode())
        save_caddy_recovery(journal, source, original, addition, identity)
        state["caddy"] = True
        update_caddy(source, original, addition, identity)
        if run(visible_file, raw=True) != candidate:
            raise RuntimeError("The proxy cannot see the updated Caddyfile; its file bind mount needs manual repair.")
        run(caddy + ["validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
        run(caddy + ["reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
        clear_caddy_recovery(journal)
    except (Exception, KeyboardInterrupt):
        if state["caddy"]:
            try:
                update_caddy(source, original, addition, identity, restore=True)
                run(caddy + ["reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
                if journal.exists():
                    clear_caddy_recovery(journal)
                print("Restored the original Caddyfile.", file=sys.stderr)
            except Exception as rollback:
                print(f"Caddy rollback needs attention: {rollback}. Backup: {backup}", file=sys.stderr)
        if state["app"]:
            try:
                run(compose + ["down"])
            except Exception as cleanup:
                print(f"Stopping the new application needs attention: {cleanup}", file=sys.stderr)
        print(f"Deployment failed; data/environment preserved. Caddy backup: {backup}", file=sys.stderr)
        raise

    ready, detail, deadline = False, "", time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            check_response("https://" + args.domain)
            ready = True
            break
        except Exception as error:
            detail = str(error)
            time.sleep(min(2, max(0, deadline - time.monotonic())))
    print("Public HTTPS health/login verified." if ready else
          "Container and Caddy route configured; public HTTPS verification is PENDING (DNS/TLS/reachability): " + detail)
    print_deployment_location(args.domain, account["username"], credentials, backup)
    print("Local OpenCode access still requires pairing the native connector.")


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(f"Installation stopped: {error}", file=sys.stderr)
        sys.exit(1)
