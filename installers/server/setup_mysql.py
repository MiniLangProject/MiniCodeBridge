#!/usr/bin/env python3
"""Prepare private MySQL settings without starting services or migrating data.

New installations select MySQL explicitly. Preparing an existing installation
keeps SQLite selected until the operator completes the offline data migration.
Existing signing keys, credentials and unrelated dotenv content are preserved.
"""

import argparse
import importlib.util
import ipaddress
from pathlib import Path
import re
import secrets
import sys


ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "minicodebridge_mysql_environment_helpers", Path(__file__).with_name("migrate_proxy_trust.py")
)
_env = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_env)
SetupError = _env.MigrationError


def setting(text, key):
    found = _env.definitions(text, key)
    return found[0][1] if found else ""


def mysql_environment(text="", *, fresh):
    """Return dotenv bytes, adding only absent/empty settings.

    A signing key without an explicit backend identifies the original installer
    format. It must take the migration path even when --fresh was requested.
    This function never evaluates shell expressions or prints secret values.
    """
    _env.require_single_line_values(text)
    backend = setting(text, "MCB_DATABASE_BACKEND")
    secret = setting(text, "MCB_SECRET_KEY")
    if backend and backend not in {"sqlite", "mysql"}:
        raise SetupError("MCB_DATABASE_BACKEND must be sqlite or mysql.")
    if fresh and (backend == "sqlite" or (not backend and secret)):
        raise SetupError("An existing SQLite/legacy environment cannot be selected as fresh. "
                         "Use --prepare-migration and complete the offline migration first.")
    if not fresh and not secret:
        raise SetupError("An existing deployment must retain its nonempty MCB_SECRET_KEY; "
                         "restore its private .env before preparing migration.")

    values = {"MCB_DATABASE_BACKEND": backend or ("mysql" if fresh else "sqlite")}
    if fresh and not secret:
        values["MCB_SECRET_KEY"] = secrets.token_urlsafe(48)
    defaults = {"MCB_MYSQL_HOST": "mysql", "MCB_MYSQL_PORT": "3306",
                "MCB_MYSQL_DATABASE": "minicodebridge", "MCB_MYSQL_USER": "minicodebridge"}
    for key, default in defaults.items():
        values[key] = setting(text, key) or default
    if (not re.fullmatch(r"[A-Za-z0-9_]{1,64}", values["MCB_MYSQL_DATABASE"])
            or values["MCB_MYSQL_DATABASE"].lower() in {"mysql", "sys", "performance_schema", "information_schema"}):
        raise SetupError("MCB_MYSQL_DATABASE must name a separate application database using letters, digits or underscores.")
    if (not re.fullmatch(r"[A-Za-z0-9_]{1,32}", values["MCB_MYSQL_USER"])
            or values["MCB_MYSQL_USER"].lower() == "root"):
        raise SetupError("MCB_MYSQL_USER must name a non-root application user using letters, digits or underscores.")
    if not values["MCB_MYSQL_PORT"].isascii() or not values["MCB_MYSQL_PORT"].isdigit() or not (
            1 <= int(values["MCB_MYSQL_PORT"]) <= 65535):
        raise SetupError("MCB_MYSQL_PORT must be an integer from 1 to 65535.")
    host = values["MCB_MYSQL_HOST"]
    try:
        ipaddress.ip_address(host)
    except ValueError:
        if (len(host) > 253 or any(not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
                                  for label in host.rstrip(".").split("."))):
            raise SetupError("MCB_MYSQL_HOST must be a literal host name or IP address.") from None
    for key in ("MCB_MYSQL_PASSWORD", "MCB_MYSQL_ROOT_PASSWORD"):
        previous = setting(text, key)
        if not previous:
            values[key] = secrets.token_urlsafe(48)
    return _env.proposed_environment(text, values)


def prepare(*, root=ROOT, fresh=False):
    root = Path(root).resolve()
    path = root / ".env"
    exists = path.exists() or path.is_symlink()
    if not exists and not fresh:
        raise SetupError("No existing .env was found. Restore it for migration, or use --fresh for a new installation.")
    original, info = _env.read_regular(path) if exists else (b"", None)
    try:
        text = original.decode("utf-8")
    except UnicodeError:
        raise SetupError(".env must use UTF-8 text.") from None
    if fresh:
        candidates = [root / "instance/bridge.sqlite3", root / "instance/minicodebridge.sqlite3"]
        configured = setting(text, "MCB_DATABASE")
        if configured:
            candidate = Path(configured).expanduser()
            candidates.append(candidate if candidate.is_absolute() else root / candidate)
        if any(candidate.exists() or candidate.is_symlink() for candidate in candidates):
            raise SetupError("An existing SQLite path was found; use --prepare-migration and retain that data.")
    updated = mysql_environment(text, fresh=fresh)
    backup = None
    if updated != original:
        if exists:
            backup = _env.apply_environment(root, original, info, updated, backup_prefix="env-before-mysql-")
        else:
            _env.private_file(path, updated)
    return {"changed": updated != original, "backup": backup,
            "backend": setting(updated.decode("utf-8"), "MCB_DATABASE_BACKEND")}


def main(argv=None, *, root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fresh", action="store_true", help="Generate private settings for a new MySQL deployment")
    mode.add_argument("--prepare-migration", action="store_true", help="Add MySQL settings while preserving the existing backend")
    args = parser.parse_args(argv)
    try:
        result = prepare(root=root, fresh=args.fresh)
    except SetupError as error:
        print(f"MySQL setup stopped: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError):
        print("MySQL setup stopped: could not safely read or update private deployment settings. "
              "Inspect .env and its backup locally; no services were changed.", file=sys.stderr)
        return 1
    print("Prepared private .env settings." if result["changed"] else "Settings already prepared; no files changed.")
    if result["backup"]:
        print(f"Private environment backup: {result['backup']}")
    print(f"Selected database backend: {result['backend']}.")
    if result["backend"] == "sqlite":
        print("SQLite remains selected. Stop the application and complete the documented offline migration "
              "before explicitly selecting MySQL.")
    print("No services were started and no application data was changed. Credentials were not printed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
