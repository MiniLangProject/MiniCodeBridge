"""Real MySQL 8.4 transaction regressions; never substitute a SQLite/mock run.

Set MCB_TEST_MYSQL_HOST, PORT, USER and PASSWORD for an isolated test server.
The account needs CREATE/DROP and table privileges on ``mcb_test_%``. Each test
creates and removes its own randomly named database, never an application DB.
"""

import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pymysql
import pytest
from flask import Flask

from minicodebridge import db, mysql_schema, storage


@pytest.fixture
def mysql_target():
    host = os.environ.get("MCB_TEST_MYSQL_HOST")
    if not host:
        pytest.skip("Set MCB_TEST_MYSQL_HOST to run against an isolated real MySQL 8.4 server.")
    settings = {
        "host": host, "port": int(os.environ.get("MCB_TEST_MYSQL_PORT", "3306")),
        "user": os.environ.get("MCB_TEST_MYSQL_USER", "mcb_test"),
        "password": os.environ.get("MCB_TEST_MYSQL_PASSWORD", ""),
        "autocommit": True,
    }
    name = "mcb_test_" + uuid.uuid4().hex
    admin = pymysql.connect(**settings)
    try:
        with admin.cursor() as cursor:
            cursor.execute("SELECT VERSION()")
            assert cursor.fetchone()[0].startswith("8.4."), "This gate requires real MySQL 8.4."
            cursor.execute(f"CREATE DATABASE `{name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin")
        target = storage.DatabaseConfig(
            backend="mysql", database=name,
            **{key: settings[key] for key in ("host", "port", "user", "password")},
        )
        with closing(storage.connect(target)) as connection:
            mysql_schema.initialize(connection, 1000)
            connection.execute(
                "INSERT INTO users(id,username,password_hash,created_at) VALUES(?,?,?,?)",
                ("a" * 32, "Alice", "password-hash", 1000),
            )
            connection.execute(
                "INSERT INTO auth_sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,?)",
                ("b" * 64, "a" * 32, "original-csrf-token", 9999999999),
            )
        yield target
    finally:
        with admin.cursor() as cursor:
            cursor.execute(f"DROP DATABASE IF EXISTS `{name}`")
        admin.close()


def test_mysql_preserves_unicode_parameters_case_identity_and_found_rows(mysql_target):
    with closing(storage.connect(mysql_target)) as connection:
        row = connection.execute("SELECT id,username FROM users WHERE username=?", ("ALICE",)).fetchone()
        assert row[0] == row["id"] == "a" * 32
        assert dict(row) == {"id": "a" * 32, "username": "Alice"}
        assert connection.execute("SELECT id FROM users WHERE id=?", ("a" * 32 + " ",)).fetchone() is None
        assert connection.execute("SELECT id FROM users WHERE id=?", ("A" * 32,)).fetchone() is None
        assert connection.execute("UPDATE users SET active=1 WHERE id=?", (row["id"],)).rowcount == 1
        with pytest.raises(pymysql.IntegrityError):
            connection.execute(
                "INSERT INTO users(id,username,password_hash,created_at) VALUES(?,?,?,?)",
                ("c" * 32, "alice", "other", 1000),
            )
        name = "Workstation 💻 ' 50% ?"
        connection.execute(
            """INSERT INTO devices(id,user_id,name,platform,version,token_hash,created_at)
               VALUES(?,?,?,?,?,?,?)""",
            ("d" * 32, "a" * 32, name, "linux", "0.1.8", "e" * 64, 1000),
        )
        row = connection.execute(
            "SELECT name, '?' AS literal, ? AS bound, '100%' AS percentage FROM devices WHERE id=?",
            ("'; DELETE FROM users; --?%😀", "d" * 32),
        ).fetchone()
        assert row["name"] == name
        assert row["literal"] == "?"
        assert row["bound"] == "'; DELETE FROM users; --?%😀"
        assert row["percentage"] == "100%"
        assert connection.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1
        # A complete permitted telemetry frame can exceed MySQL TEXT's 64 KiB.
        payload = "😀" * (96 * 1024 // 4)
        connection.execute("INSERT INTO monitoring_latest(device_id,received_at,payload) VALUES(?,?,?)",
                           ("d" * 32, 1000, payload))
        assert connection.execute("SELECT payload FROM monitoring_latest").fetchone()[0] == payload


def test_mysql_duplicate_helper_does_not_hide_foreign_key_or_data_errors(mysql_target):
    with closing(storage.connect(mysql_target)) as connection:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            assert connection.insert_ignore(
                "INSERT INTO statistics_seen(kind,id_hash,first_seen) VALUES('session',?,1)", ("a" * 64,),
            ).rowcount == 1
            assert connection.insert_ignore(
                "INSERT INTO statistics_seen(kind,id_hash,first_seen) VALUES('session',?,2)", ("a" * 64,),
            ).rowcount == 0
            with pytest.raises(pymysql.IntegrityError):
                connection.insert_ignore(
                    "INSERT INTO auth_sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,?)",
                    ("f" * 64, "unknown", "csrf", 1000),
                )
            with pytest.raises(pymysql.DataError):
                connection.insert_ignore(
                    "INSERT INTO users(id,username,password_hash,created_at) VALUES(?,?,?,?)",
                    ("c" * 32, "x" * 65, "hash", 1000),
                )
        assert connection.execute("SELECT first_seen FROM statistics_seen").fetchone()[0] == 1


def test_mysql_standalone_logout_waits_for_the_authorizing_writer(mysql_target):
    started, completed = threading.Event(), threading.Event()

    def logout():
        with closing(storage.connect(mysql_target)) as connection:
            started.set()
            result = connection.execute("DELETE FROM auth_sessions WHERE token_hash=?", ("b" * 64,))
            completed.set()
            return result.rowcount

    with closing(storage.connect(mysql_target)) as first, ThreadPoolExecutor(max_workers=1) as pool:
        first.execute("BEGIN IMMEDIATE")
        assert first.execute("SELECT csrf_token FROM auth_sessions").fetchone()[0] == "original-csrf-token"
        pending = pool.submit(logout)
        try:
            assert started.wait(5)
            # The first transaction has only performed a nonlocking SELECT.
            # The independent DELETE must still obey the global writer lock.
            assert not completed.wait(0.1)
            first.execute("INSERT INTO audit_events(action,created_at) VALUES('authorized-write',1000)")
            first.commit()
            assert pending.result(timeout=5) == 1
        finally:
            first.rollback()
        assert first.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0] == 0
        assert first.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0] == 1


def test_mysql_waiting_writer_observes_committed_revocation(mysql_target):
    started = threading.Event()

    def authorize():
        with closing(storage.connect(mysql_target)) as connection:
            started.set()
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                return connection.execute("SELECT active FROM users WHERE id=?", ("a" * 32,)).fetchone()[0]

    with closing(storage.connect(mysql_target)) as first, ThreadPoolExecutor(max_workers=1) as pool:
        first.execute("BEGIN IMMEDIATE")
        first.execute("UPDATE users SET active=0 WHERE id=?", ("a" * 32,))
        pending = pool.submit(authorize)
        try:
            assert started.wait(5)
            first.commit()
            assert pending.result(timeout=5) == 0
        finally:
            first.rollback()


def test_mysql_read_snapshot_is_stable_without_blocking_a_writer(mysql_target):
    with closing(storage.connect(mysql_target)) as reader, closing(storage.connect(mysql_target)) as writer:
        with reader:
            reader.execute("BEGIN")
            assert reader.execute("SELECT active FROM users").fetchone()[0] == 1
            writer.execute("UPDATE users SET active=0")
            assert reader.execute("SELECT active FROM users").fetchone()[0] == 1
        assert reader.execute("SELECT active FROM users").fetchone()[0] == 0


def test_mysql_short_lock_timeout_does_not_send_the_mutation(mysql_target):
    with closing(storage.connect(mysql_target)) as first, closing(storage.connect(mysql_target, timeout=0.1)) as second:
        first.execute("BEGIN IMMEDIATE")
        try:
            with pytest.raises(pymysql.OperationalError):
                second.execute("DELETE FROM auth_sessions WHERE token_hash=?", ("b" * 64,))
            assert not second.in_transaction
        finally:
            first.commit()
        assert first.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0] == 1


def test_mysql_login_admission_is_atomic_across_request_connections(mysql_target):
    application = Flask(__name__)
    application.config.update(
        DATABASE_BACKEND="mysql", MYSQL_HOST=mysql_target.host, MYSQL_PORT=mysql_target.port,
        MYSQL_DATABASE=mysql_target.database, MYSQL_USER=mysql_target.user, MYSQL_PASSWORD=mysql_target.password,
    )
    application.teardown_appcontext(db.close_db)

    def admit(index):
        with application.app_context():
            return db.allow_login_attempt("Alice" if index % 2 else "ALICE", f"198.51.100.{index}")

    with ThreadPoolExecutor(max_workers=8) as pool:
        admitted = list(pool.map(admit, range(1, 41)))
    assert sum(admitted) == db.LOGIN_ACCOUNT_LIMIT
    with closing(storage.connect(mysql_target)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0] == 2 * db.LOGIN_ACCOUNT_LIMIT
