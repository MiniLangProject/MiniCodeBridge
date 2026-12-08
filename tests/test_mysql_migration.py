"""Actual SQLite-to-MySQL 8.4 imports and rollback/startup invariants."""

from collections import Counter
from contextlib import closing
import hashlib
import json
import sqlite3

import pytest
from werkzeug.security import check_password_hash

from minicodebridge import create_app, db, migration, mysql_schema, storage
from test_mysql_storage import mysql_target  # Reuse the isolated mcb_test_UUID database fixture.
from test_migration import (
    PASSWORD, SECRET, STAMP, make_sqlite_source, source_content, sqlite_source,
)


@pytest.fixture
def empty_mysql_target(mysql_target):
    with closing(storage.connect(mysql_target)) as connection:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM auth_sessions")
            connection.execute("DELETE FROM users")
    return mysql_target


def mysql_content(target):
    with closing(storage.connect(target)) as connection:
        return {
            table: Counter(json.dumps(dict(row), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                           for row in connection.execute(f"SELECT * FROM `{table}`"))
            for table in mysql_schema.TABLES
        }


def assert_empty_target(target):
    with closing(storage.connect(target)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM bridge_migrations").fetchone()[0] == 0
        for table in mysql_schema.TABLES:
            rows = connection.execute(f"SELECT * FROM `{table}`").fetchall()
            if table == "statistics_metadata":
                assert [dict(row) for row in rows] == [{"id": 1, "tracking_started_at": 1000,
                                                      "capture_failures": 0, "last_failure_at": None}]
            elif table == "monitoring_metadata":
                assert [dict(row) for row in rows] == [{"id": 1, "capture_degraded": 0}]
            else:
                assert rows == [], table


def app_config(target, source):
    return {
        "TESTING": True, "SECRET_KEY": SECRET, "ALLOW_HTTP": True, "TRUST_PROXY": False,
        "DATABASE_BACKEND": "mysql", "DATABASE": str(source), "MYSQL_HOST": target.host,
        "MYSQL_PORT": target.port, "MYSQL_DATABASE": target.database, "MYSQL_USER": target.user,
        "MYSQL_PASSWORD": target.password,
    }


def test_import_preserves_every_table_value_identity_hash_and_report_digest(empty_mysql_target, sqlite_source, tmp_path):
    before_bytes, expected = sqlite_source.path.read_bytes(), source_content(sqlite_source.path)
    backup = tmp_path / "backups/verified.sqlite3"
    report = migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, backup)
    assert sqlite_source.path.read_bytes() == before_bytes
    assert report["verified"] is True and report["backend"] == "mysql"
    assert report["backup_sha256"] == hashlib.sha256(backup.read_bytes()).hexdigest()
    assert set(report["tables"]) == set(mysql_schema.TABLES) and len(report["tables"]) == 14
    assert mysql_content(empty_mysql_target) == expected == source_content(backup)
    with closing(storage.connect(empty_mysql_target)) as connection, closing(sqlite3.connect(backup)) as snapshot:
        snapshot.row_factory = sqlite3.Row
        for table in mysql_schema.TABLES:
            rows = snapshot.execute(f'SELECT * FROM "{table}"').fetchall()
            assert report["tables"][table]["rows"] == len(rows)
            hashes = sorted(hashlib.sha256(json.dumps(list(row), ensure_ascii=False,
                                                     separators=(",", ":"), allow_nan=False).encode()).digest()
                            for row in rows)
            digest = hashlib.sha256(str(len(rows)).encode("ascii") + b"\0" + b"".join(hashes)).hexdigest()
            assert report["tables"][table]["sha256"] == digest
        marker = connection.execute("SELECT * FROM bridge_migrations").fetchone()
        assert marker["name"] == migration.MARKER
        assert marker["completed_at"] > 0 and marker["source_sha256"] == report["backup_sha256"]
        assert json.loads(marker["summary"]) == report["tables"]
        user = connection.execute("SELECT * FROM users WHERE id=?", (sqlite_source.user_id,)).fetchone()
        assert user["password_hash"] == sqlite_source.password_hash and check_password_hash(user["password_hash"], PASSWORD)
        assert connection.execute("SELECT token_hash FROM auth_sessions").fetchone()[0] == db.token_hash(sqlite_source.session_token)
        assert connection.execute("SELECT token_hash FROM devices WHERE id=?", (sqlite_source.device_id,)).fetchone()[0] == db.token_hash(sqlite_source.device_token)
        assert len(connection.execute("SELECT payload FROM monitoring_latest").fetchone()[0].encode()) > 65535
        # Explicit imported auto-increment IDs remain intact and subsequent IDs advance.
        inserted = connection.execute("INSERT INTO audit_events(action,created_at) VALUES('after-import',?)", (STAMP + 70,))
        assert inserted.lastrowid > 42


def test_import_is_committed_once_and_refuses_a_second_run(empty_mysql_target, sqlite_source, tmp_path):
    migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "first.sqlite3")
    committed = mysql_content(empty_mysql_target)
    with pytest.raises(migration.MigrationError, match="migration record|twice"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "second.sqlite3")
    assert mysql_content(empty_mysql_target) == committed
    with closing(storage.connect(empty_mysql_target)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM bridge_migrations").fetchone()[0] == 1
        assert connection.execute("SELECT outcome FROM relay_audit").fetchone()[0] == "unknown"


def test_existing_mysql_application_data_is_never_overwritten(mysql_target, sqlite_source, tmp_path):
    before = mysql_content(mysql_target)
    with pytest.raises(migration.MigrationError, match="contains application data"):
        migration.migrate_sqlite(mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert mysql_content(mysql_target) == before
    with closing(storage.connect(mysql_target)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM bridge_migrations").fetchone()[0] == 0


def test_unknown_target_tables_are_refused_and_preserved(empty_mysql_target, sqlite_source, tmp_path):
    with closing(storage.connect(empty_mysql_target)) as connection:
        connection.execute("CREATE TABLE unrelated_application (id INT PRIMARY KEY, value VARCHAR(32)) ENGINE=InnoDB")
        connection.execute("INSERT INTO unrelated_application(id,value) VALUES(1,'retained-external-data')")
    with pytest.raises(migration.MigrationError, match="target|Target"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    with closing(storage.connect(empty_mysql_target)) as connection:
        assert connection.execute("SELECT value FROM unrelated_application WHERE id=1").fetchone()[0] == "retained-external-data"
    assert_empty_target(empty_mysql_target)


def test_target_triggers_cannot_change_rows_already_verified_during_import(empty_mysql_target, sqlite_source, tmp_path):
    with closing(storage.connect(empty_mysql_target)) as connection:
        connection.execute(
            "CREATE TRIGGER changing_import AFTER INSERT ON relay_audit FOR EACH ROW "
            "UPDATE users SET password_hash='trigger-modified-hash'",
        )
    with pytest.raises(migration.MigrationError, match="trigger|Trigger"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert_empty_target(empty_mysql_target)


def test_nontransactional_target_table_is_refused_before_any_import(empty_mysql_target, sqlite_source, tmp_path):
    with closing(storage.connect(empty_mysql_target)) as connection:
        connection.execute("ALTER TABLE relay_audit ENGINE=MyISAM")
    with pytest.raises(migration.MigrationError, match="InnoDB|transactional"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert_empty_target(empty_mysql_target)


def test_full_import_includes_committed_rows_still_in_source_wal(empty_mysql_target, sqlite_source, tmp_path):
    with closing(sqlite3.connect(sqlite_source.path, isolation_level=None)) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        original = sqlite_source.path.read_bytes()
        writer.execute("INSERT INTO audit_events(id,action,created_at) VALUES(888,'wal-only-event',?)", (STAMP,))
        assert sqlite_source.path.read_bytes() == original
        report = migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
        assert sqlite_source.path.read_bytes() == original
        assert report["tables"]["audit_events"]["rows"] == 3
        with closing(storage.connect(empty_mysql_target)) as connection:
            assert connection.execute("SELECT action FROM audit_events WHERE id=888").fetchone()[0] == "wal-only-event"


def test_deleted_sqlite_autoincrement_ids_are_never_reused_after_import(empty_mysql_target, sqlite_source, tmp_path):
    with closing(sqlite3.connect(sqlite_source.path)) as source:
        source.execute("INSERT INTO audit_events(id,action,created_at) VALUES(12000,'removed-old-event',?)", (STAMP,))
        source.execute("DELETE FROM audit_events WHERE id=12000")
        source.execute(
            "INSERT INTO monitoring_history(id,device_id,timestamp,minute,payload,payload_bytes) VALUES(?,?,?,?,?,?)",
            (23000, sqlite_source.device_id, STAMP + 60, STAMP // 60 + 1, "{}", 2),
        )
        source.execute("DELETE FROM monitoring_history WHERE id=23000")
        source.commit()
        assert source.execute("SELECT seq FROM sqlite_sequence WHERE name='audit_events'").fetchone()[0] == 12000
        assert source.execute("SELECT seq FROM sqlite_sequence WHERE name='monitoring_history'").fetchone()[0] == 23000
    migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    with closing(storage.connect(empty_mysql_target)) as connection:
        audit = connection.execute("INSERT INTO audit_events(action,created_at) VALUES('new-event',?)", (STAMP + 120,))
        history = connection.execute(
            "INSERT INTO monitoring_history(device_id,timestamp,minute,payload,payload_bytes) VALUES(?,?,?,?,?)",
            (sqlite_source.device_id, STAMP + 120, STAMP // 60 + 2, "{}", 2),
        )
        assert audit.lastrowid > 12000 and history.lastrowid > 23000


def test_explicit_zero_autoincrement_ids_are_preserved(empty_mysql_target, sqlite_source, tmp_path):
    with closing(sqlite3.connect(sqlite_source.path)) as source:
        source.execute("INSERT INTO audit_events(id,action,created_at) VALUES(0,'explicit-zero',?)", (STAMP,))
        source.commit()
    migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    with closing(storage.connect(empty_mysql_target)) as connection:
        assert connection.execute("SELECT action FROM audit_events WHERE id=0").fetchone()[0] == "explicit-zero"


def test_mid_import_failure_rolls_back_all_rows_and_metadata(empty_mysql_target, sqlite_source, tmp_path, monkeypatch):
    original = migration._copy_table

    def fail_after_devices(source, destination, table):
        result = original(source, destination, table)
        if table == "devices":
            raise RuntimeError("Injected interrupted import")
        return result

    monkeypatch.setattr(migration, "_copy_table", fail_after_devices)
    with pytest.raises(RuntimeError, match="Injected"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert_empty_target(empty_mysql_target)
    assert (tmp_path / "backup.sqlite3").exists()


def test_marker_and_all_imported_rows_rollback_together_before_commit(empty_mysql_target, sqlite_source, tmp_path, monkeypatch):
    original = storage.Connection.execute
    seen = []

    def interrupt_after_marker(connection, sql, parameters=()):
        if sql.startswith("INSERT INTO bridge_migrations"):
            with closing(storage.connect(empty_mysql_target)) as observer:
                assert observer.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0
                assert observer.execute("SELECT COUNT(*) FROM bridge_migrations").fetchone()[0] == 0
            original(connection, sql, parameters)
            seen.append(True)
            raise RuntimeError("Interrupted after marker insertion, before commit")
        return original(connection, sql, parameters)

    monkeypatch.setattr(storage.Connection, "execute", interrupt_after_marker)
    with pytest.raises(RuntimeError, match="before commit"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert seen == [True]
    assert_empty_target(empty_mysql_target)


def test_readback_content_mismatch_aborts_import(empty_mysql_target, sqlite_source, tmp_path, monkeypatch):
    original = storage.Connection.executemany
    altered = []

    def corrupt_one_hash(connection, sql, parameters):
        if sql.startswith("INSERT INTO `users`"):
            values = [list(row) for row in parameters]
            values[0][2] += "-different-hash"
            parameters = values
            altered.append(True)
        return original(connection, sql, parameters)

    monkeypatch.setattr(storage.Connection, "executemany", corrupt_one_hash)
    with pytest.raises(migration.MigrationError, match="content verification"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert altered == [True]
    assert_empty_target(empty_mysql_target)


def test_committed_source_write_during_import_aborts_target_transaction(empty_mysql_target, sqlite_source, tmp_path, monkeypatch):
    original = migration._copy_table

    def concurrent_source_write(source, destination, table):
        result = original(source, destination, table)
        if table == "relay_audit":
            with closing(sqlite3.connect(sqlite_source.path)) as writer:
                writer.execute("INSERT INTO audit_events(id,action,created_at) VALUES(555,'concurrent-change',?)", (STAMP,))
                writer.commit()
        return result

    monkeypatch.setattr(migration, "_copy_table", concurrent_source_write)
    with pytest.raises(migration.MigrationError, match="source changed"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert_empty_target(empty_mysql_target)
    with closing(sqlite3.connect(sqlite_source.path)) as source:
        assert source.execute("SELECT action FROM audit_events WHERE id=555").fetchone()[0] == "concurrent-change"


def test_legacy_missing_services_defaults_in_target_without_updating_source(empty_mysql_target, tmp_path):
    source = make_sqlite_source(tmp_path / "legacy.sqlite3", legacy_services=True)
    before = source.path.read_bytes()
    report = migration.migrate_sqlite(empty_mysql_target, source.path, tmp_path / "backup.sqlite3")
    assert report["verified"] is True and source.path.read_bytes() == before
    with closing(sqlite3.connect(source.path)) as original:
        assert "services" not in {row[1] for row in original.execute("PRAGMA table_info(devices)")}
    with closing(storage.connect(empty_mysql_target)) as connection:
        assert {row[0] for row in connection.execute("SELECT services FROM devices")} == {'["opencode"]'}
        assert connection.execute("SELECT token_hash FROM devices WHERE id=?", (source.device_id,)).fetchone()[0] == db.token_hash(source.device_token)


@pytest.mark.parametrize("change", [
    "ALTER TABLE audit_events ADD COLUMN unknown_field TEXT",
    "ALTER TABLE devices DROP COLUMN version",
])
def test_unrecognized_source_columns_cannot_be_silently_discarded(empty_mysql_target, sqlite_source, tmp_path, change):
    with closing(sqlite3.connect(sqlite_source.path)) as connection:
        connection.execute(change)
        connection.commit()
    with pytest.raises(migration.MigrationError, match="source columns"):
        migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    assert_empty_target(empty_mysql_target)


def test_mysql_application_refuses_unmigrated_legacy_volume(empty_mysql_target, sqlite_source):
    before = sqlite_source.path.read_bytes()
    with pytest.raises(migration.MigrationError, match="legacy SQLite"):
        create_app(app_config(empty_mysql_target, sqlite_source.path))
    assert sqlite_source.path.read_bytes() == before
    assert_empty_target(empty_mysql_target)


def test_mysql_application_can_start_fresh_without_creating_a_sqlite_file(empty_mysql_target, tmp_path):
    absent = tmp_path / "unused.sqlite3"
    app = create_app(app_config(empty_mysql_target, absent))
    assert app.test_client().get("/healthz").status_code == 200
    assert not absent.exists()


def test_migrated_app_accepts_existing_cookie_password_and_device_token(empty_mysql_target, sqlite_source, tmp_path):
    migration.migrate_sqlite(empty_mysql_target, sqlite_source.path, tmp_path / "backup.sqlite3")
    app = create_app(app_config(empty_mysql_target, sqlite_source.path))
    cookie = app.session_interface.get_signing_serializer(app).dumps({"sid": sqlite_source.session_token})
    client = app.test_client()
    client.set_cookie("mcb_session", cookie)
    response = client.get("/api/me")
    assert response.status_code == 200
    assert response.json["id"] == sqlite_source.user_id
    assert response.json["csrf_token"] == "retained-csrf-token"
    with app.app_context():
        assert db.session_user(sqlite_source.session_token)["id"] == sqlite_source.user_id
        assert db.agent_device(sqlite_source.device_token)["id"] == sqlite_source.device_id
        assert db.agent_device("revoked-device-token") is None
        row = db.get_db().execute("SELECT password_hash FROM users WHERE id=?", (sqlite_source.user_id,)).fetchone()
        assert row["password_hash"] == sqlite_source.password_hash and check_password_hash(row["password_hash"], PASSWORD)
    signed_out = app.test_client()
    signed_out.get("/login")
    with signed_out.session_transaction() as state:
        csrf = state["login_csrf"]
    assert signed_out.post("/login", data={"username": "alice.example", "password": PASSWORD, "csrf_token": csrf}).status_code == 302
