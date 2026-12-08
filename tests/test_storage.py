"""Database compatibility and failures that must never replay a write."""

import sqlite3

import pymysql
import pytest

from minicodebridge import storage


def mysql_settings(**changes):
    return {
        "DATABASE_BACKEND": "mysql", "MYSQL_HOST": "database.example", "MYSQL_PORT": "3306",
        "MYSQL_DATABASE": "minicodebridge", "MYSQL_USER": "minicodebridge",
        "MYSQL_PASSWORD": "private-password-do-not-print", **changes,
    }


def test_mysql_settings_keep_credentials_out_of_representations():
    target = storage.database_config(mysql_settings())
    assert target.backend == "mysql"
    assert target.port == 3306
    assert target.password == "private-password-do-not-print"
    assert target.password not in repr(target)
    with pytest.raises(Exception):
        target.password = "changed"


@pytest.mark.parametrize("port", [True, False, 0, 65536, "3306.5", "not-a-port"])
def test_mysql_port_is_validated_without_revealing_credentials(port):
    with pytest.raises(ValueError) as error:
        storage.database_config(mysql_settings(MYSQL_PORT=port))
    assert "MYSQL_PORT" in str(error.value)
    assert "private-password" not in str(error.value)


def test_shared_environment_configuration(monkeypatch, tmp_path):
    for key in ("DATABASE_BACKEND", "DATABASE", "MYSQL_HOST", "MYSQL_PORT", "MYSQL_DATABASE",
                "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_SSL_CA"):
        monkeypatch.delenv("MCB_" + key, raising=False)
    settings = storage.environment_config(default_database=tmp_path / "legacy.sqlite3")
    assert storage.database_config(settings).path == str(tmp_path / "legacy.sqlite3")
    monkeypatch.setenv("MCB_DATABASE_BACKEND", "mysql")
    monkeypatch.setenv("MCB_MYSQL_PASSWORD", "separate-secret")
    monkeypatch.setenv("MCB_MYSQL_SSL_CA", "/private/mysql-ca.pem")
    target = storage.database_config(storage.environment_config(default_database="unchanged.sqlite3"))
    assert target.ssl_ca == "/private/mysql-ca.pem"
    assert target.password == "separate-secret"
    assert target.host == "127.0.0.1"


def test_sqlite_adapter_retains_transaction_rollback_and_precise_duplicates(tmp_path):
    connection = storage.connect(tmp_path / "data.sqlite3")
    try:
        connection.execute("CREATE TABLE owners(id INTEGER PRIMARY KEY)")
        connection.execute("CREATE TABLE records(id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES owners(id), value TEXT NOT NULL)")
        connection.execute("INSERT INTO owners(id) VALUES(1)")
        with pytest.raises(RuntimeError, match="injected"):
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute("INSERT INTO records(id,owner,value) VALUES(1,1,'uncommitted')")
                raise RuntimeError("injected transaction failure")
        assert connection.execute("SELECT COUNT(*) FROM records").fetchone()[0] == 0
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            assert connection.insert_ignore("INSERT INTO records(id,owner,value) VALUES(1,1,'original')").rowcount == 1
            assert connection.insert_ignore("INSERT INTO records(id,owner,value) VALUES(1,1,'duplicate')").rowcount == 0
            with pytest.raises(sqlite3.IntegrityError):
                connection.insert_ignore("INSERT INTO records(id,owner,value) VALUES(2,999,'bad owner')")
            with pytest.raises(sqlite3.IntegrityError):
                connection.insert_ignore("INSERT INTO records(id,owner,value) VALUES(3,1,NULL)")
        assert dict(connection.execute("SELECT * FROM records").fetchone()) == {"id": 1, "owner": 1, "value": "original"}
    finally:
        connection.close()


def test_mysql_rows_keep_named_positional_and_mapping_access():
    result = storage.Result(names=("id", "Value"), rows=((7, "original"), (8, "next")), rowcount=2)
    row = result.fetchone()
    assert row[0] == row["ID"] == 7
    assert row[-1] == row["value"] == "original"
    assert tuple(row) == (7, "original")
    assert dict(row) == {"id": 7, "Value": "original"}
    assert row[:] == (7, "original")
    assert [tuple(item) for item in result] == [(8, "next")]
    assert result.fetchone() is None


def test_qmark_translation_respects_literals_comments_and_percent_values():
    sql = "SELECT '?', `a?`, \"b?\", 'it''s?', 'back\\\'?', ?, '100%' /* ? */ -- ?\n, ? # ?\n"
    translated = storage._mysql_parameters(sql)
    assert translated == "SELECT '?', `a?`, \"b?\", 'it''s?', 'back\\\'?', %s, '100%%' /* ? */ -- ?\n, %s # ?\n"
    raw = pymysql.connections.Connection(defer_connect=True)
    raw.server_status = 0
    with raw.cursor() as cursor:
        bound = cursor.mogrify(translated, ("'; DELETE FROM users; --?%", "😀?%"))
    assert "'100%'" in bound
    assert "'\\'; DELETE FROM users; --?%'" in bound
    assert "'😀?%'" in bound


class RecordingCursor:
    def __init__(self, raw):
        self.raw = raw
        self.description = None
        self.rowcount = 0
        self.lastrowid = None

    def execute(self, sql, parameters):
        self.raw.queries.append((sql, parameters))
        if "FOR UPDATE" in sql:
            if self.raw.fail_lock:
                raise pymysql.OperationalError(1205, "Lock wait expired")
            self.description = (("id",),)
        if sql.startswith("UPDATE"):
            self.raw.writes += 1
            self.rowcount = 1

    def fetchall(self):
        return ((1,),) if self.description else ()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class RecordingRaw:
    def __init__(self, *, fail_commit=False, fail_lock=False):
        self.queries = []
        self.writes = self.commits = self.rollbacks = 0
        self.closed = False
        self.fail_commit = fail_commit
        self.fail_lock = fail_lock

    def cursor(self):
        return RecordingCursor(self)

    def commit(self):
        self.commits += 1
        if self.fail_commit:
            raise pymysql.OperationalError(2013, "Connection lost during COMMIT")

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = True


def test_uncertain_mysql_commit_invalidates_connection_without_replaying_update():
    raw = RecordingRaw(fail_commit=True)
    connection = storage.Connection(raw, "mysql")
    with pytest.raises(pymysql.OperationalError, match="COMMIT"):
        connection.execute("UPDATE devices SET revoked_at=? WHERE id=?", (123, "device"))
    assert raw.writes == raw.commits == 1
    assert raw.closed
    with pytest.raises(pymysql.InterfaceError):
        connection.execute("UPDATE devices SET revoked_at=? WHERE id=?", (123, "device"))
    assert raw.writes == raw.commits == 1


def test_mysql_lock_failure_does_not_dispatch_or_retry_a_write():
    raw = RecordingRaw(fail_lock=True)
    connection = storage.Connection(raw, "mysql")
    with pytest.raises(pymysql.OperationalError, match="Lock wait"):
        connection.execute("UPDATE devices SET revoked_at=? WHERE id=?", (123, "device"))
    assert raw.writes == raw.commits == 0
    assert raw.rollbacks == 1
    assert sum("FOR UPDATE" in sql for sql, _ in raw.queries) == 1
    assert not connection.in_transaction


def test_mysql_read_snapshot_cannot_bypass_writer_admission():
    raw = RecordingRaw()
    connection = storage.Connection(raw, "mysql")
    with connection:
        connection.execute("BEGIN")
        with pytest.raises(RuntimeError, match="cannot be upgraded"):
            connection.execute("UPDATE devices SET revoked_at=123")
    assert raw.writes == 0
    assert any("WITH CONSISTENT SNAPSHOT, READ ONLY" in sql for sql, _ in raw.queries)


def test_mysql_ca_enables_both_certificate_and_hostname_verification(monkeypatch):
    supplied = {}
    raw = RecordingRaw()

    def fake_connect(**settings):
        supplied.update(settings)
        return raw

    monkeypatch.setattr(pymysql, "connect", fake_connect)
    target = storage.database_config(mysql_settings(MYSQL_SSL_CA="/private/mysql-ca.pem"))
    connection = storage.connect(target)
    try:
        assert supplied["ssl_ca"] == "/private/mysql-ca.pem"
        assert supplied["ssl_verify_cert"] is supplied["ssl_verify_identity"] is True
        assert supplied["local_infile"] is False
        assert supplied["autocommit"] is True
        assert supplied["client_flag"] & pymysql.constants.CLIENT.FOUND_ROWS
    finally:
        connection.close()
