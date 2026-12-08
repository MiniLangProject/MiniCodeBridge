"""SQLite source, backup and CLI regressions for the offline MySQL importer.

These tests never substitute SQLite for a MySQL destination. Destination
transactions and actual data conversion are checked in test_mysql_migration.py.
"""

from collections import Counter
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
from types import SimpleNamespace

from flask import Flask
import pymysql
import pytest
from werkzeug.security import generate_password_hash

from minicodebridge import db, migration, mysql_schema, relay_audit
from minicodebridge.storage import DatabaseConfig


PASSWORD = "Retained password with spaces, ö and 🔐"
SESSION_TOKEN = "existing-browser-session-token-unchanged"
DEVICE_TOKEN = "existing-device-token-must-survive-migration"
SECRET = "persistent-test-signing-secret-with-over-thirty-two-characters"
STAMP = 1_700_000_000


def make_sqlite_source(path, *, legacy_services=False):
    """Use the real SQLite initializers and populate every application table."""
    app = Flask(__name__)
    app.config.update(DATABASE_BACKEND="sqlite", DATABASE=str(path))
    app.teardown_appcontext(db.close_db)
    password_hash = generate_password_hash(PASSWORD)
    user, inactive, device, revoked = "1" * 32, "2" * 32, "d" * 32, "e" * 32
    payload = json.dumps({"note": "東京 💻 ' ? 50% " * 4000, "cpu": {"percent": 17.5}}, ensure_ascii=False)
    history = json.dumps({"timestamp": STAMP, "note": "Schreibtisch 💻 東京"}, ensure_ascii=False)
    with app.app_context():
        db.initialize()
        relay_audit.initialize()
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.executemany(
                "INSERT INTO users(id,username,password_hash,is_admin,active,created_at) VALUES(?,?,?,?,?,?)",
                [(user, "Alice.Example", password_hash, 1, 1, STAMP),
                 (inactive, "disabled_user", password_hash, 0, 0, STAMP + 1)],
            )
            connection.execute(
                "INSERT INTO auth_sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,?)",
                (db.token_hash(SESSION_TOKEN), user, "retained-csrf-token", 9_999_999_999),
            )
            connection.executemany(
                "INSERT INTO login_attempts(bucket_hash,attempted_at) VALUES(?,?)",
                [(db.token_hash("identical-bucket"), STAMP)] * 2 + [(db.token_hash("other-bucket"), STAMP + 1)],
            )
            connection.execute(
                "INSERT INTO pairing_codes(code_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)",
                (db.token_hash("retained-pairing-code"), user, 9_999_999_999, STAMP),
            )
            connection.executemany(
                """INSERT INTO devices(id,user_id,name,platform,version,token_hash,created_at,last_seen,revoked_at,services)
                   VALUES(?,?,?,?,?,?,?,?,?,?)""",
                [(device, user, "Schreibtisch 💻 東京 ' 50% ?", "linux-x64", "0.1.8", db.token_hash(DEVICE_TOKEN),
                  STAMP, STAMP + 30, None, '["opencode","codex"]'),
                 (revoked, inactive, "Revoked computer", "windows-x64", "0.1.7", db.token_hash("revoked-device-token"),
                  STAMP + 1, None, STAMP + 50, '["opencode"]')],
            )
            connection.executemany(
                "INSERT INTO audit_events(id,actor_id,action,subject_id,created_at) VALUES(?,?,?,?,?)",
                [(7, user, "user.created", inactive, STAMP), (42, None, "device.revoked", revoked, STAMP + 50)],
            )
            connection.execute(
                "UPDATE statistics_metadata SET tracking_started_at=?,capture_failures=?,last_failure_at=? WHERE id=1",
                (STAMP - 100, 3, STAMP + 60),
            )
            connection.executemany(
                "INSERT INTO statistics_daily(date,metric,value) VALUES(?,?,?)",
                [("2023-11-14", "sessions_created", 12), ("2023-11-14", "exports_downloaded", 5)],
            )
            connection.executemany(
                "INSERT INTO statistics_seen(kind,id_hash,first_seen) VALUES(?,?,?)",
                [("session", db.token_hash("original-session-東京"), STAMP),
                 ("message", db.token_hash("original-message-💻"), STAMP + 1)],
            )
            connection.execute(
                "INSERT INTO statistics_export_reports(id_hash,reported_at) VALUES(?,?)",
                (db.token_hash("retained-export-report"), STAMP + 3),
            )
            connection.execute("UPDATE monitoring_metadata SET capture_degraded=1 WHERE id=1")
            connection.execute(
                "INSERT INTO monitoring_latest(device_id,received_at,payload) VALUES(?,?,?)",
                (device, STAMP + 60, payload),
            )
            connection.execute(
                "INSERT INTO monitoring_history(id,device_id,timestamp,minute,payload,payload_bytes) VALUES(?,?,?,?,?,?)",
                (19, device, STAMP, STAMP // 60, history, len(history.encode("utf-8"))),
            )
            connection.execute(
                """INSERT INTO relay_audit(id,actor_id,device_id,session_id,operation,created_at,finished_at,outcome,upstream_status)
                   VALUES(?,?,?,?,?,?,?,?,?)""",
                ("f" * 32, user, device, "ses_Original_東京_?%'", "prompt", STAMP, None, "unknown", None),
            )
        if legacy_services:
            connection.execute("ALTER TABLE devices DROP COLUMN services")
    return SimpleNamespace(path=path, user_id=user, device_id=device, password_hash=password_hash,
                           payload=payload, session_token=SESSION_TOKEN, device_token=DEVICE_TOKEN)


@pytest.fixture
def sqlite_source(tmp_path):
    return make_sqlite_source(tmp_path / "source.sqlite3")


def content_rows(connection, table):
    """Compare unordered row multisets, including duplicate login attempts."""
    return Counter(json.dumps(dict(row), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                   for row in connection.execute(f'SELECT * FROM "{table}"'))


def source_content(path):
    with closing(sqlite3.connect(path)) as connection:
        connection.row_factory = sqlite3.Row
        return {table: content_rows(connection, table) for table in mysql_schema.TABLES}


def test_source_connection_is_read_only_and_does_not_change_source_bytes(sqlite_source):
    before = sqlite_source.path.read_bytes()
    with closing(migration._source_connection(sqlite_source.path)) as source:
        assert migration._check_source(source) == set(mysql_schema.TABLES)
        with pytest.raises(sqlite3.OperationalError, match="readonly|read.only"):
            source.execute("UPDATE users SET active=0")
        assert source.execute("SELECT active FROM users WHERE id=?", (sqlite_source.user_id,)).fetchone()[0] == 1
    assert sqlite_source.path.read_bytes() == before


def test_private_backup_contains_committed_wal_rows_and_preserves_source(sqlite_source, tmp_path):
    backup = tmp_path / "backups/snapshot.sqlite3"
    with closing(sqlite3.connect(sqlite_source.path, isolation_level=None)) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        original = sqlite_source.path.read_bytes()
        writer.execute("INSERT INTO audit_events(id,action,created_at) VALUES(777,'committed-in-wal',?)", (STAMP,))
        wal = Path(str(sqlite_source.path) + "-wal")
        assert wal.stat().st_size > 32
        wal_before = wal.read_bytes()
        assert sqlite_source.path.read_bytes() == original
        with closing(migration._source_connection(sqlite_source.path)) as source:
            digest = migration._backup(source, backup)
        with closing(sqlite3.connect(backup)) as snapshot:
            assert snapshot.execute("PRAGMA quick_check").fetchone()[0] == "ok"
            assert snapshot.execute("SELECT action FROM audit_events WHERE id=777").fetchone()[0] == "committed-in-wal"
        assert sqlite_source.path.read_bytes() == original and wal.read_bytes() == wal_before
    assert digest == hashlib.sha256(backup.read_bytes()).hexdigest()
    if os.name == "posix":
        assert stat.S_IMODE(backup.stat().st_mode) == 0o600
        assert stat.S_IMODE(backup.parent.stat().st_mode) == 0o700


@pytest.mark.parametrize("kind", ["existing", "symlink", "hardlink"])
def test_backup_never_overwrites_an_existing_or_linked_file(sqlite_source, tmp_path, kind):
    retained = tmp_path / "retained"
    retained.write_bytes(b"operator-backup-must-not-change")
    backup = tmp_path / "backup.sqlite3"
    if kind == "existing":
        backup.write_bytes(b"earlier-backup")
    elif kind == "symlink":
        backup.symlink_to(retained)
    else:
        os.link(retained, backup)
    with closing(migration._source_connection(sqlite_source.path)) as source:
        with pytest.raises((OSError, migration.MigrationError)):
            migration._backup(source, backup)
    assert retained.read_bytes() == b"operator-backup-must-not-change"
    if kind == "existing":
        assert backup.read_bytes() == b"earlier-backup"


@pytest.mark.parametrize("kind", ["same-path", "hardlink", "symlink"])
def test_source_can_never_be_used_as_its_own_backup(sqlite_source, tmp_path, monkeypatch, kind):
    backup = sqlite_source.path
    if kind != "same-path":
        backup = tmp_path / "source-alias.sqlite3"
        if kind == "hardlink":
            os.link(sqlite_source.path, backup)
        else:
            backup.symlink_to(sqlite_source.path)
    original = sqlite_source.path.read_bytes()
    monkeypatch.setattr(migration.db, "connect", lambda *a, **k: pytest.fail("Unsafe source/backup must fail before MySQL"))
    with pytest.raises(migration.MigrationError, match="distinct"):
        migration.migrate_sqlite(DatabaseConfig(backend="mysql"), sqlite_source.path, backup)
    assert sqlite_source.path.read_bytes() == original


@pytest.mark.parametrize("kind", ["empty", "directory", "symlink"])
def test_source_must_be_a_regular_unlinked_sqlite_database(tmp_path, kind):
    path = tmp_path / "source.sqlite3"
    if kind == "empty":
        path.write_bytes(b"not-a-database")
    elif kind == "directory":
        path.mkdir()
    else:
        retained = tmp_path / "original.sqlite3"
        make_sqlite_source(retained)
        path.symlink_to(retained)
    with pytest.raises((OSError, migration.MigrationError)):
        migration._source_connection(path)


@pytest.mark.parametrize("statement", [
    "CREATE TABLE unrelated(secret TEXT)",
    "CREATE TABLE sqliteXprivate(secret TEXT)",
    "CREATE VIEW user_view AS SELECT * FROM users",
    "CREATE TRIGGER changing_users AFTER INSERT ON users BEGIN UPDATE users SET active=0; END",
    "DROP TABLE auth_sessions",
])
def test_unsupported_or_incomplete_sources_fail_before_target_access(sqlite_source, tmp_path, monkeypatch, statement):
    with closing(sqlite3.connect(sqlite_source.path)) as connection:
        connection.execute(statement)
        connection.commit()
    monkeypatch.setattr(migration.db, "connect", lambda *a, **k: pytest.fail("Invalid source must not contact MySQL"))
    with pytest.raises(migration.MigrationError):
        migration.migrate_sqlite(DatabaseConfig(backend="mysql"), sqlite_source.path, tmp_path / "backup.sqlite3")
    assert not (tmp_path / "backup.sqlite3").exists()


def test_broken_foreign_keys_are_rejected_before_target_access(sqlite_source, tmp_path, monkeypatch):
    with closing(sqlite3.connect(sqlite_source.path)) as connection:
        connection.execute("UPDATE auth_sessions SET user_id='missing-owner'")
        connection.commit()
    monkeypatch.setattr(migration.db, "connect", lambda *a, **k: pytest.fail("Invalid source must not contact MySQL"))
    with pytest.raises(migration.MigrationError, match="foreign.key"):
        migration.migrate_sqlite(DatabaseConfig(backend="mysql"), sqlite_source.path, tmp_path / "backup.sqlite3")


def test_import_requires_an_explicit_mysql_target(sqlite_source, tmp_path, monkeypatch):
    monkeypatch.setattr(migration, "_source_connection", lambda *a: pytest.fail("Wrong backend must fail before opening files"))
    with pytest.raises(migration.MigrationError, match="explicitly.*MySQL"):
        migration.migrate_sqlite(DatabaseConfig(backend="sqlite", path=str(sqlite_source.path)),
                                 sqlite_source.path, tmp_path / "backup.sqlite3")


def test_cli_database_failure_does_not_print_database_passwords(monkeypatch, capsys):
    monkeypatch.setattr(migration.db, "environment_config", lambda **k: {})

    def fail(*args):
        raise pymysql.OperationalError(1045, "private-database-password-and-server-detail")

    monkeypatch.setattr(migration, "migrate_sqlite", fail)
    assert migration.main(["--source", "/fake/source.sqlite3", "--backup", "/fake/backup.sqlite3"]) == 1
    output = capsys.readouterr()
    assert not output.out
    assert "private-database-password" not in output.err
    assert "not confirmed" in output.err and "automatically replayed" in output.err


@pytest.mark.skipif(os.name != "posix", reason="POSIX private directory and symlink guarantees")
@pytest.mark.parametrize("kind", ["symlink", "other-writable"])
def test_backup_requires_a_private_real_parent(sqlite_source, tmp_path, kind):
    outside = tmp_path / "outside"
    outside.mkdir(mode=0o700)
    parent = tmp_path / "backup-dir"
    if kind == "symlink":
        parent.symlink_to(outside, target_is_directory=True)
    else:
        parent.mkdir(mode=0o777)
        parent.chmod(0o777)
    backup = parent / "backup.sqlite3"
    with closing(migration._source_connection(sqlite_source.path)) as source:
        with pytest.raises((OSError, migration.MigrationError)):
            migration._backup(source, backup)
    assert not backup.exists() and list(outside.iterdir()) == []


@pytest.mark.skipif(os.name != "posix", reason="POSIX durability guarantees")
def test_verified_backup_is_synchronized_before_it_is_reported(sqlite_source, tmp_path, monkeypatch):
    kinds = []
    actual = os.fsync

    def synced(descriptor):
        kinds.append("directory" if stat.S_ISDIR(os.fstat(descriptor).st_mode) else "file")
        actual(descriptor)

    monkeypatch.setattr(migration.os, "fsync", synced)
    with closing(migration._source_connection(sqlite_source.path)) as source:
        migration._backup(source, tmp_path / "backup.sqlite3")
    assert "file" in kinds and "directory" in kinds
