"""Small database adapter for MySQL deployments and legacy SQLite files.

Queries keep their existing bound ``?`` parameters; SQL dialect differences
remain explicit at call sites. Every MySQL writer participates in one InnoDB
row lock, including standalone updates such as logout. This preserves the
authorization and capacity boundary previously supplied by BEGIN IMMEDIATE.
Connections and statements are never retried after a network failure.
"""

from __future__ import annotations

import math
import os
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

import pymysql
from pymysql.constants import CLIENT


ERRORS = (sqlite3.Error, pymysql.MySQLError)
INTEGRITY_ERRORS = (sqlite3.IntegrityError, pymysql.IntegrityError)


@dataclass(frozen=True)
class DatabaseConfig:
    backend: str
    path: str | None = None
    host: str | None = None
    port: int = 3306
    database: str | None = None
    user: str | None = None
    password: str | None = field(default=None, repr=False)
    ssl_ca: str | None = None


def environment_config(*, default_database: str | Path) -> dict:
    """Use identical environment names/defaults in the app and offline importer."""
    return {
        "DATABASE_BACKEND": os.environ.get("MCB_DATABASE_BACKEND", "sqlite"),
        "DATABASE": os.environ.get("MCB_DATABASE", str(default_database)),
        "MYSQL_HOST": os.environ.get("MCB_MYSQL_HOST", "127.0.0.1"),
        "MYSQL_PORT": os.environ.get("MCB_MYSQL_PORT", "3306"),
        "MYSQL_DATABASE": os.environ.get("MCB_MYSQL_DATABASE", "minicodebridge"),
        "MYSQL_USER": os.environ.get("MCB_MYSQL_USER", "minicodebridge"),
        "MYSQL_PASSWORD": os.environ.get("MCB_MYSQL_PASSWORD"),
        "MYSQL_SSL_CA": os.environ.get("MCB_MYSQL_SSL_CA"),
    }


def database_config(config: Mapping) -> DatabaseConfig:
    """Validate settings without ever putting a password into an error/repr."""
    backend = config.get("DATABASE_BACKEND", "sqlite")
    if not isinstance(backend, str) or backend not in {"sqlite", "mysql"}:
        raise ValueError("DATABASE_BACKEND must be sqlite or mysql.")
    if backend == "sqlite":
        path = config.get("DATABASE")
        if not isinstance(path, (str, Path)) or not str(path):
            raise ValueError("DATABASE must name a SQLite file.")
        return DatabaseConfig(backend="sqlite", path=str(path))

    settings = {}
    for key in ("HOST", "DATABASE", "USER", "PASSWORD"):
        value = config.get("MYSQL_" + key)
        if not isinstance(value, str) or not value or "\0" in value:
            raise ValueError(f"MYSQL_{key} must be a nonempty string without null characters.")
        settings[key.lower()] = value
    try:
        port_value = config.get("MYSQL_PORT", 3306)
        if isinstance(port_value, bool):
            raise ValueError
        port = int(port_value)
        if str(port) != str(port_value) or not 1 <= port <= 65535:
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("MYSQL_PORT must be an integer between 1 and 65535.") from None
    ssl_ca = config.get("MYSQL_SSL_CA") or None
    if ssl_ca is not None and (not isinstance(ssl_ca, str) or "\0" in ssl_ca):
        raise ValueError("MYSQL_SSL_CA must name a CA certificate file.")
    return DatabaseConfig(backend="mysql", port=port, ssl_ca=ssl_ca, **settings)


class Row(Sequence):
    """SQLite-compatible named and positional access to a buffered MySQL row."""

    __slots__ = ("_names", "_values", "_positions")

    def __init__(self, names, values):
        self._names = names
        self._values = tuple(values)
        self._positions = {}
        for index, name in enumerate(names):
            self._positions.setdefault(name.lower(), index)

    def keys(self):
        return list(self._names)

    def __getitem__(self, key):
        if isinstance(key, str):
            try:
                key = self._positions[key.lower()]
            except KeyError:
                raise IndexError("No item with that key") from None
        return self._values[key]

    def __len__(self):
        return len(self._values)

    def __iter__(self):
        return iter(self._values)

    def __eq__(self, other):
        if not isinstance(other, Row):
            return NotImplemented
        return self._names == other._names and self._values == other._values


class Result:
    """A buffered result independent of the underlying socket/cursor."""

    def __init__(self, *, names=(), rows=(), rowcount=0, lastrowid=None):
        self._names = tuple(names)
        self._rows = rows
        self._position = 0
        self.rowcount = rowcount
        self.lastrowid = lastrowid

    def fetchone(self):
        if self._position == len(self._rows):
            return None
        value = Row(self._names, self._rows[self._position])
        self._position += 1
        return value

    def fetchall(self):
        return list(self)

    def __iter__(self):
        return self

    def __next__(self):
        value = self.fetchone()
        if value is None:
            raise StopIteration
        return value


def _mysql_parameters(sql: str) -> str:
    """Translate only parameter tokens, respecting quotes and SQL comments.

    PyMySQL interpolates its escaped values with Python's percent operator,
    so literal percent signs must be doubled even inside strings/comments.
    This scanner does not rewrite SQL syntax or interpolate parameter values.
    """
    output = []
    index = 0
    quoted = None
    comment = None
    while index < len(sql):
        char = sql[index]
        next_char = sql[index + 1] if index + 1 < len(sql) else ""
        if comment == "line":
            if char in "\r\n":
                comment = None
        elif comment == "block":
            if char == "*" and next_char == "/":
                output.append("*/")
                index += 2
                comment = None
                continue
        elif quoted is not None:
            if char == "\\" and next_char:
                output.append(char + ("%%" if next_char == "%" else next_char))
                index += 2
                continue
            if char == quoted:
                if next_char == quoted:
                    output.append(char + next_char)
                    index += 2
                    continue
                quoted = None
        elif char in {"'", '"', "`"}:
            quoted = char
        elif char == "#" or (char == "-" and next_char == "-"):
            comment = "line"
        elif char == "/" and next_char == "*":
            comment = "block"
        elif char == "?":
            output.append("%s")
            index += 1
            continue
        output.append("%%" if char == "%" else char)
        index += 1
    return "".join(output)


def _command(sql: str) -> str:
    """Find the first keyword, skipping ordinary leading SQL comments."""
    value = sql.lstrip()
    while value:
        if value.startswith("/*"):
            end = value.find("*/", 2)
            if end < 0 or value.startswith("/*!"):
                raise ValueError("Unsupported SQL comment.")
            value = value[end + 2:].lstrip()
        elif value.startswith(("--", "#")):
            _, separator, value = value.partition("\n")
            if not separator:
                return ""
            value = value.lstrip()
        else:
            return value.split(None, 1)[0].upper().rstrip(";")
    return ""


class Connection:
    def __init__(self, raw, dialect: str, *, autocommit=True):
        self._raw = raw
        self.dialect = dialect
        self._autocommit = autocommit
        self._transaction = None
        self._closed = False

    @property
    def in_transaction(self):
        if self.dialect == "sqlite":
            return self._raw.in_transaction
        return self._transaction is not None

    def _run(self, sql, parameters=(), *, many=False):
        if self.dialect == "sqlite":
            method = self._raw.executemany if many else self._raw.execute
            return method(sql, parameters)
        with self._raw.cursor() as cursor:
            method = cursor.executemany if many else cursor.execute
            method(_mysql_parameters(sql), parameters)
            return Result(
                names=[column[0] for column in cursor.description] if cursor.description else (),
                rows=cursor.fetchall() if cursor.description else (),
                rowcount=cursor.rowcount, lastrowid=cursor.lastrowid,
            )

    def _begin_write(self):
        if self.in_transaction:
            raise RuntimeError("A database transaction is already active.")
        if self.dialect == "sqlite":
            return self._run("BEGIN IMMEDIATE")
        self._run("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        self._run("START TRANSACTION")
        self._transaction = "write"
        try:
            locked = self._run("SELECT id FROM bridge_write_lock WHERE id=1 FOR UPDATE").fetchone()
            if locked is None:
                raise pymysql.OperationalError("Database writer lock is missing.")
        except BaseException:
            self._rollback_after_error()
            raise
        return Result()

    def _begin_read(self):
        if self.in_transaction:
            raise RuntimeError("A database transaction is already active.")
        if self.dialect == "sqlite":
            return self._run("BEGIN")
        self._run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        self._run("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        self._transaction = "read"
        return Result()

    def _execute(self, sql, parameters, *, many=False):
        if self._closed:
            raise pymysql.InterfaceError("Database connection is closed.")
        control = " ".join(sql.strip().rstrip(";").split()).upper()
        if control in {"BEGIN", "BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"}:
            if many or parameters:
                raise ValueError("Transaction controls do not take parameters.")
            if control == "BEGIN":
                return self._begin_read()
            if control == "BEGIN IMMEDIATE":
                return self._begin_write()
            if control == "COMMIT":
                self.commit()
            else:
                self.rollback()
            return Result()

        command = _command(sql)
        writes = command in {"INSERT", "UPDATE", "DELETE", "REPLACE"}
        if self.dialect == "mysql":
            if command not in {"SELECT", "SHOW", "EXPLAIN", "DESCRIBE", "INSERT", "UPDATE", "DELETE",
                               "REPLACE", "CREATE", "ALTER", "DROP"}:
                raise ValueError("Unsupported MySQL statement; use the explicit transaction API.")
            if command in {"CREATE", "ALTER", "DROP"} and self.in_transaction:
                raise RuntimeError("Schema changes cannot run inside a transaction.")
            if writes and self._transaction == "read":
                raise RuntimeError("A read snapshot cannot be upgraded to a writer transaction.")

        automatic = writes and not self.in_transaction and (self.dialect == "mysql" or not self._autocommit)
        if automatic:
            self._begin_write()
        try:
            result = self._run(sql, parameters, many=many)
            if automatic and self._autocommit:
                self.commit()
            return result
        except BaseException:
            if automatic:
                self._rollback_after_error()
            raise

    def execute(self, sql, parameters=()):
        return self._execute(sql, parameters)

    def executemany(self, sql, parameters):
        return self._execute(sql, parameters, many=True)

    def insert_ignore(self, sql, parameters=()):
        """Ignore a duplicate key only; invalid data and foreign keys still fail."""
        if _command(sql) != "INSERT":
            raise ValueError("insert_ignore requires an INSERT statement.")
        try:
            return self.execute(sql, parameters)
        except sqlite3.IntegrityError as exc:
            if getattr(exc, "sqlite_errorcode", None) not in {
                sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY, sqlite3.SQLITE_CONSTRAINT_UNIQUE,
            }:
                raise
        except pymysql.IntegrityError as exc:
            if not exc.args or exc.args[0] != 1062:
                raise
        return Result(rowcount=0)

    def executescript(self, sql):
        if self.dialect != "sqlite":
            raise ValueError("MySQL schema statements must be explicit, separate calls.")
        return self._raw.executescript(sql)

    def initialize_writer_lock(self):
        if self.dialect != "mysql" or self.in_transaction:
            raise RuntimeError("Writer-lock initialization requires an idle MySQL connection.")
        self._run("""CREATE TABLE IF NOT EXISTS bridge_write_lock (
            id TINYINT PRIMARY KEY CHECK(id=1)
        ) ENGINE=InnoDB""")
        # Bootstrap cannot acquire the row before it exists. This idempotent
        # insert is only used during schema initialization, before serving.
        self._run("INSERT INTO bridge_write_lock(id) VALUES(1) ON DUPLICATE KEY UPDATE id=id")

    def commit(self):
        try:
            self._raw.commit()
        except ERRORS:
            # A failed COMMIT may already have reached the server. Invalidate
            # this connection and propagate uncertainty without replaying it.
            self.close()
            raise
        finally:
            self._transaction = None

    def rollback(self):
        try:
            self._raw.rollback()
        finally:
            self._transaction = None

    def _rollback_after_error(self):
        try:
            self.rollback()
        except (*ERRORS, OSError):
            self.close()

    def close(self):
        if self._closed:
            return
        self._closed = True
        self._transaction = None
        try:
            # Closing the connection rolls back an unfinished transaction.
            self._raw.close()
        except (*ERRORS, OSError):
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        if exc_type is None:
            self.commit()
        else:
            self._rollback_after_error()
        return False


def connect(target: DatabaseConfig | str | Path, *, timeout=10, autocommit=True) -> Connection:
    if not isinstance(target, DatabaseConfig):
        target = database_config({"DATABASE": target})
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("The database timeout must be a positive finite number.")
    if target.backend == "sqlite":
        raw = sqlite3.connect(target.path, timeout=timeout, isolation_level=None)
        raw.row_factory = sqlite3.Row
        raw.execute("PRAGMA foreign_keys = ON")
        return Connection(raw, "sqlite", autocommit=autocommit)
    if target.backend != "mysql":
        raise ValueError("Unsupported database backend.")
    tls = ({"ssl_ca": target.ssl_ca, "ssl_verify_cert": True, "ssl_verify_identity": True}
           if target.ssl_ca else {})
    raw = pymysql.connect(
        host=target.host, port=target.port, user=target.user, password=target.password,
        database=target.database, charset="utf8mb4", collation="utf8mb4_0900_bin",
        autocommit=True, client_flag=CLIENT.FOUND_ROWS, local_infile=False,
        connect_timeout=max(1, math.ceil(timeout)), read_timeout=timeout, write_timeout=timeout,
        # An explicit SQLite INTEGER PRIMARY KEY value of zero is a real
        # identity. Import it unchanged rather than asking MySQL to allocate.
        sql_mode="STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO",
        program_name="MiniCodeBridge", **tls,
    )
    connection = Connection(raw, "mysql", autocommit=autocommit)
    try:
        connection._run("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        # InnoDB accepts integral seconds; the shorter socket timeout still
        # bounds a metrics capture waiting on this lock. It is never retried.
        connection._run("SET SESSION innodb_lock_wait_timeout=?", (max(1, math.ceil(timeout)),))
    except BaseException:
        connection.close()
        raise
    return connection
