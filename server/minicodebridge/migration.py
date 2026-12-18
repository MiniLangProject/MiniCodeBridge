"""Offline, verified SQLite-to-MySQL import without creating a Flask app.

The source is opened read-only. A new private SQLite backup is retained before
any target rows are written. MySQL schema creation precedes the one import
transaction; imported rows and its completion marker commit together.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import stat
import sys
import time
from contextlib import closing
from pathlib import Path

from . import db, mysql_schema
from .storage import DatabaseConfig


MARKER = "sqlite_import_v1"
REQUIRED_TABLES = {"users", "auth_sessions", "pairing_codes", "devices", "audit_events"}
SEED_TABLES = {"statistics_metadata", "monitoring_metadata"}
MISSING_DEFAULTS = {
    ("devices", "services"): '["opencode"]', ("users", "mfa_enrolled_at"): None,
    ("users", "recent_limit"): 5,
}


class MigrationError(ValueError):
    """An import cannot safely proceed; messages never contain row contents."""


def require_migrated_database(config, connection):
    """Prevent an existing Docker volume from silently becoming an empty app."""
    if connection.dialect != "mysql":
        return
    source = config.get("DATABASE")
    if not source or not Path(source).expanduser().exists():
        return
    marker = connection.execute(
        "SELECT completed_at,source_sha256 FROM bridge_migrations WHERE name=?", (MARKER,),
    ).fetchone()
    if marker is None or not marker["completed_at"] or not marker["source_sha256"]:
        raise MigrationError(
            "A legacy SQLite database is present. Stop the old server and run "
            "python -m minicodebridge.migration before selecting the MySQL backend."
        )


def _absolute(path):
    # Do not resolve the final component: doing so would hide a symlink from
    # the explicit no-follow/regular-file checks below.
    return Path(os.path.abspath(os.path.expanduser(os.fspath(path))))


def _source_connection(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags)
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or os.read(descriptor, 16) != b"SQLite format 3\0":
            raise MigrationError("The source must be an existing regular SQLite database file.")
        identity = (metadata.st_dev, metadata.st_ino)
    finally:
        os.close(descriptor)
    connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10, isolation_level=None)
    try:
        current = path.stat(follow_symlinks=False)
        if identity != (current.st_dev, current.st_ino) or not stat.S_ISREG(current.st_mode):
            raise MigrationError("The SQLite source changed while it was being opened.")
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA trusted_schema=OFF")
        return connection
    except Exception:
        connection.close()
        raise


def _check_source(connection):
    rows = connection.execute(
        "SELECT name,type FROM sqlite_master WHERE type IN ('table','view','trigger') "
        "AND name NOT GLOB 'sqlite_*'",
    ).fetchall()
    if any(row["type"] != "table" or row["name"] not in mysql_schema.TABLES for row in rows):
        raise MigrationError("The source contains unsupported tables, views or triggers; nothing was imported.")
    present = {row["name"] for row in rows}
    if not REQUIRED_TABLES <= present:
        raise MigrationError("The source does not contain a complete MiniCodeBridge account/device schema.")
    if [row[0] for row in connection.execute("PRAGMA quick_check")] != ["ok"]:
        raise MigrationError("SQLite integrity verification failed; nothing was imported.")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise MigrationError("The source contains broken foreign-key references; nothing was imported.")
    return present


def _backup(source, path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = path.parent.stat(follow_symlinks=False)
    if not stat.S_ISDIR(parent.st_mode) or (os.name == "posix" and
            (parent.st_uid != os.geteuid() or parent.st_mode & 0o077)):
        raise MigrationError("The backup directory must be a real private directory owned by the current user.")
    # SQLite opens a pathname, so keep that pathname within an owned private
    # directory and verify both identities before and after the copy. Hold the
    # original descriptor throughout and fsync it before importing any rows.
    canonical = path.parent.resolve(strict=True) / path.name
    directory = os.open(canonical.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
                        | getattr(os, "O_NOFOLLOW", 0))
    descriptor = None
    deadline = time.monotonic() + 300

    def progress(_status, _remaining, _total):
        if time.monotonic() >= deadline:
            raise MigrationError("SQLite backup exceeded its time limit; keep the application stopped before retrying.")

    try:
        opened_parent = os.fstat(directory)
        if (opened_parent.st_dev, opened_parent.st_ino) != (parent.st_dev, parent.st_ino):
            raise MigrationError("The backup directory changed while it was being opened.")
        descriptor = os.open(canonical, os.O_CREAT | os.O_EXCL | os.O_RDWR
                             | getattr(os, "O_NOFOLLOW", 0), 0o600)
        original = os.fstat(descriptor)

        def verify_identity():
            current_parent = path.parent.stat(follow_symlinks=False)
            current = path.stat(follow_symlinks=False)
            if ((current_parent.st_dev, current_parent.st_ino) != (parent.st_dev, parent.st_ino)
                    or (current.st_dev, current.st_ino) != (original.st_dev, original.st_ino)
                    or not stat.S_ISREG(current.st_mode)
                    or (os.name == "posix" and
                        (current_parent.st_uid != os.geteuid() or current_parent.st_mode & 0o077
                         or current.st_uid != os.geteuid() or current.st_mode & 0o077 or current.st_nlink != 1))):
                raise MigrationError("The backup file or directory changed; migration stopped before writing target data.")

        verify_identity()
        with closing(sqlite3.connect(canonical.as_uri() + "?mode=rw", uri=True)) as destination:
            verify_identity()
            source.backup(destination, pages=256, progress=progress)
            destination.commit()
        verify_identity()
        os.fsync(descriptor)
        if os.name == "posix":
            os.fsync(directory)
        digest = hashlib.sha256()
        with os.fdopen(os.dup(descriptor), "rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        verify_identity()
        return digest.hexdigest()
    finally:
        if descriptor is not None:
            os.close(descriptor)
        os.close(directory)


def _row_digest(values):
    # Hash each row then sort fixed-length hashes: collation/order differences
    # do not change verification, while duplicate rows retain their multiplicity.
    encoded = json.dumps(list(values), ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return hashlib.sha256(encoded).digest()


def _table_digest(hashes):
    digest = hashlib.sha256()
    digest.update(str(len(hashes)).encode("ascii") + b"\0")
    for value in sorted(hashes):
        digest.update(value)
    return digest.hexdigest()


def _target_is_empty(connection):
    target_tables = connection.execute(
        "SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()",
    ).fetchall()
    if {row["TABLE_NAME"] for row in target_tables} - set(mysql_schema.TABLES) - {"bridge_write_lock", "bridge_migrations"}:
        raise MigrationError("The target contains unrelated tables or views; use an empty dedicated MySQL database.")
    if any(row["TABLE_TYPE"] != "BASE TABLE" or row["ENGINE"] != "InnoDB" for row in target_tables):
        raise MigrationError("Every target table must use InnoDB so the import can commit or roll back atomically.")
    if connection.execute(
        "SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() LIMIT 1",
    ).fetchone() is not None:
        raise MigrationError("The target contains triggers; use an empty dedicated MySQL database without triggers.")
    if connection.execute("SELECT 1 FROM bridge_migrations LIMIT 1").fetchone() is not None:
        raise MigrationError("The target already has a migration record; it will not be overwritten or imported twice.")
    for table in mysql_schema.TABLES:
        rows = connection.execute(f"SELECT * FROM `{table}` LIMIT 2").fetchall()
        if not rows:
            continue
        if table == "statistics_metadata" and len(rows) == 1:
            row = rows[0]
            if row["id"] == 1 and row["capture_failures"] == 0 and row["last_failure_at"] is None:
                continue
        if table == "monitoring_metadata" and len(rows) == 1:
            if rows[0]["id"] == 1 and rows[0]["capture_degraded"] == 0:
                continue
        raise MigrationError("The target contains application data; only an empty MySQL database may be imported.")


def _preserve_sequences(source, destination):
    """Retain pruned SQLite AUTOINCREMENT identities without temporary rows.

    MySQL counter changes are DDL and implicitly commit. Perform them only on
    a verified empty target, before the atomic row import; that transaction
    checks emptiness again. An aborted import may leave a higher empty counter.
    """
    if source.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone() is None:
        return
    for row in source.execute("SELECT name,seq FROM sqlite_sequence"):
        table, sequence = row["name"], row["seq"]
        if table not in {"audit_events", "monitoring_history"}:
            raise MigrationError("The source contains an unsupported auto-increment sequence.")
        if type(sequence) is not int or not 0 <= sequence < 2**63 - 1:
            raise MigrationError("A source auto-increment sequence cannot be preserved in MySQL.")
        destination.execute(f"ALTER TABLE `{table}` AUTO_INCREMENT={sequence + 1}")


def _copy_table(source, destination, table):
    # Names come only from the fixed application table list / target schema.
    columns = [row[0] for row in destination.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION", (table,),
    )]
    source_columns = {row["name"] for row in source.execute(f'PRAGMA table_info("{table}")')}
    if source_columns - set(columns):
        raise MigrationError(f"Unsupported source columns in {table}; import stopped.")
    if any((table, column) not in MISSING_DEFAULTS for column in set(columns) - source_columns):
        raise MigrationError(f"Required source columns are missing in {table}; import stopped.")
    names = ",".join("`" + name.replace("`", "``") + "`" for name in columns)
    placeholders = ",".join("?" for _ in columns)
    statement = f"INSERT INTO `{table}` ({names}) VALUES ({placeholders})"
    if table in SEED_TABLES:
        destination.execute(f"DELETE FROM `{table}`")
    hashes = []
    cursor = source.execute(f'SELECT * FROM "{table}"')
    while batch := cursor.fetchmany(100):
        values = [tuple(row[column] if column in source_columns else MISSING_DEFAULTS[(table, column)]
                        for column in columns) for row in batch]
        hashes.extend(_row_digest(row) for row in values)
        destination.executemany(statement, values)
    target_hashes = [_row_digest(tuple(row)) for row in destination.execute(f"SELECT {names} FROM `{table}`")]
    expected, actual = _table_digest(hashes), _table_digest(target_hashes)
    if len(hashes) != len(target_hashes) or expected != actual:
        raise MigrationError(f"Row counts or content verification failed for {table}; import stopped.")
    return {"rows": len(hashes), "sha256": expected}


def migrate_sqlite(config, source, backup):
    """Copy a stopped installation into an empty MySQL database exactly once."""
    target = config if isinstance(config, DatabaseConfig) else db.database_config(config)
    if target.backend != "mysql":
        raise MigrationError("The migration target must explicitly use the MySQL backend.")
    source_path, backup_path = _absolute(source), _absolute(backup)
    if source_path == backup_path or (backup_path.exists() and os.path.samefile(source_path, backup_path)):
        raise MigrationError("The backup must be a new file distinct from the source.")
    with closing(_source_connection(source_path)) as live_source:
        _check_source(live_source)
        source_version = live_source.execute("PRAGMA data_version").fetchone()[0]
        source_stat = source_path.stat(follow_symlinks=False)
        source_identity = (source_stat.st_dev, source_stat.st_ino)
        backup_sha256 = _backup(live_source, backup_path)
        with closing(_source_connection(backup_path)) as snapshot, closing(db.connect(target, timeout=10)) as destination:
            present = _check_source(snapshot)
            mysql_schema.initialize(destination, db.now())
            with destination:
                destination.execute("BEGIN IMMEDIATE")
                _target_is_empty(destination)
            _preserve_sequences(snapshot, destination)
            summary = {}
            with destination:
                destination.execute("BEGIN IMMEDIATE")
                _target_is_empty(destination)
                for table in mysql_schema.TABLES:
                    if table in present:
                        summary[table] = _copy_table(snapshot, destination, table)
                current = source_path.stat(follow_symlinks=False)
                if (live_source.execute("PRAGMA data_version").fetchone()[0] != source_version
                        or (current.st_dev, current.st_ino) != source_identity):
                    raise MigrationError("The SQLite source changed during migration. Keep the application stopped.")
                destination.execute(
                    "INSERT INTO bridge_migrations(name,completed_at,source_sha256,summary) VALUES(?,?,?,?)",
                    (MARKER, db.now(), backup_sha256, json.dumps(summary, separators=(",", ":"))),
                )
            return {"backend": "mysql", "backup": str(backup_path), "backup_sha256": backup_sha256,
                    "verified": True, "tables": summary}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Import a stopped MiniCodeBridge SQLite database into empty MySQL.")
    parser.add_argument("--source", required=True, help="Existing SQLite file, opened read-only")
    parser.add_argument("--backup", required=True, help="New private SQLite backup file; never overwritten")
    args = parser.parse_args(argv)
    try:
        config = db.environment_config(default_database=args.source)
        result = migrate_sqlite(config, args.source, args.backup)
    except db.ERRORS:
        print("Database operation failed; the import was not confirmed. The source and backup are retained. "
              "Inspect the target before retrying; no operation is automatically replayed.", file=sys.stderr)
        return 1
    except (ValueError, OSError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
