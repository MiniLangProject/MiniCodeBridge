#!/usr/bin/env python3
"""Install one fresh MiniCodeBridge container behind an existing local Caddy 2."""

import argparse
import fnmatch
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
        detail = result.stderr.decode(errors="replace") if raw else result.stderr
        raise RuntimeError(f"Command failed ({args[0]}): {detail[-1800:]}")
    return result.stdout if raw else result.stdout.strip()


def private_file(path, content):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())


def rewrite(path, content, identity, expected=None, before_write=None):
    """Preserve a file bind mount's inode, and reject concurrent replacement."""
    with path.open("r+b") as handle:
        current = os.fstat(handle.fileno())
        if (current.st_dev, current.st_ino) != identity:
            raise RuntimeError("The Caddyfile was replaced concurrently; refusing to overwrite it.")
        if expected is not None and handle.read() != expected:
            raise RuntimeError("The Caddyfile changed concurrently; refusing to overwrite it.")
        if before_write:
            before_write()
        handle.seek(0)
        handle.write(content)
        handle.truncate()
        handle.flush()
        os.fsync(handle.fileno())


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
    parser.add_argument("--domain", required=True)
    parser.add_argument("--proxy-container", required=True)
    parser.add_argument("--admin", default="admin")
    parser.add_argument("--network", help="Existing network, required if selection is ambiguous")
    args = parser.parse_args()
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
    if "minicodebridge_bridge-data" in volumes.splitlines() or run(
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

    instance.mkdir(mode=0o700, exist_ok=True)
    backup = instance / ("caddyfile-before-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + ".txt")
    private_file(backup, original)
    private_file(env_file, ("MCB_SECRET_KEY=" + secrets.token_urlsafe(48) + "\nMCB_PROXY_NETWORK=" + network + "\n").encode())
    compose = ["docker", "compose", "--project-name", "minicodebridge", "--env-file", str(env_file),
               "-f", str(ROOT / "installers/server/compose.app.yaml"),
               "-f", str(ROOT / "installers/server/compose.docker-proxy.yaml")]
    candidate = original + ("\n\n" + args.domain + " {\n    reverse_proxy minicodebridge:8000 {\n        flush_interval -1\n    }\n}\n").encode()
    state = {"app": False, "caddy": False, "complete_write": False}
    try:
        run(compose + ["config", "--quiet"])
        print("Building the additional application container...", flush=True)
        run(compose + ["build"], timeout=900)
        state["app"] = True
        run(compose + ["up", "-d"], timeout=120)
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
        rewrite(source, candidate, identity, expected=original, before_write=lambda: state.update(caddy=True))
        state["complete_write"] = True
        if run(visible_file, raw=True) != candidate:
            raise RuntimeError("The proxy cannot see the updated Caddyfile; its file bind mount needs manual repair.")
        run(caddy + ["validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
        run(caddy + ["reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
    except (Exception, KeyboardInterrupt):
        if state["caddy"]:
            try:
                rewrite(source, original, identity, expected=candidate if state["complete_write"] else None)
                run(caddy + ["reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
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
    print(f"URL: https://{args.domain}\nUsername: {account['username']}\nPassword: {account['password']}")
    print(f"Private credentials: {credentials}\nOriginal Caddyfile backup: {backup}")
    print("Local OpenCode access still requires pairing the native connector.")


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(f"Installation stopped: {error}", file=sys.stderr)
        sys.exit(1)
