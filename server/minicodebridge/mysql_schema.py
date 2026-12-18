"""Explicit MySQL 8.4 / InnoDB schema, also used by the SQLite importer."""


# Dependency order for imports. The writer lock is internal, not user data.
TABLES = (
    "users", "auth_sessions", "login_attempts", "pairing_codes", "devices", "audit_events",
    "user_totp", "totp_backup_codes", "webauthn_credentials", "recent_conversations",
    "statistics_metadata", "statistics_daily", "statistics_seen", "statistics_export_reports",
    "monitoring_metadata", "monitoring_latest", "monitoring_history", "relay_audit",
)

_OPTIONS = " ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_bin"

# Opaque identities use the table's case-sensitive NO PAD collation. In
# particular, an ID plus a trailing space must never match an existing ID.
# Fixed SHA-256 digests are ASCII. Account names are restricted to ASCII in
# the application and retain SQLite's case-insensitive uniqueness.
SCHEMA = (
    """CREATE TABLE IF NOT EXISTS bridge_migrations (
        name VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        completed_at BIGINT NOT NULL,
        source_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin,
        summary LONGTEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(32) PRIMARY KEY,
        username VARCHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        is_admin TINYINT NOT NULL DEFAULT 0,
        active TINYINT NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL,
        mfa_enrolled_at BIGINT NULL,
        recent_limit INT NOT NULL DEFAULT 5
    )""",
    """CREATE TABLE IF NOT EXISTS user_totp (
        user_id VARCHAR(32) PRIMARY KEY,
        secret VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        confirmed_at BIGINT,
        last_step BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS totp_backup_codes (
        user_id VARCHAR(32) NOT NULL,
        code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        used_at BIGINT,
        PRIMARY KEY(user_id,code_hash),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS webauthn_credentials (
        id_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        credential_id VARCHAR(1400) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        public_key VARCHAR(4096) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        sign_count BIGINT NOT NULL DEFAULT 0,
        name VARCHAR(80) NOT NULL,
        transports VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        last_used_at BIGINT,
        INDEX webauthn_credentials_user(user_id),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        csrf_token VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        expires_at BIGINT NOT NULL,
        INDEX auth_sessions_user(user_id),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS login_attempts (
        bucket_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        attempted_at BIGINT NOT NULL,
        INDEX login_attempts_bucket(bucket_hash,attempted_at),
        INDEX login_attempts_expiry(attempted_at)
    )""",
    """CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        expires_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS devices (
        id VARCHAR(32) PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        name VARCHAR(80) NOT NULL,
        platform VARCHAR(32) NOT NULL,
        version VARCHAR(64) NOT NULL,
        token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
        created_at BIGINT NOT NULL,
        last_seen BIGINT,
        revoked_at BIGINT,
        services VARCHAR(128) NOT NULL DEFAULT '["opencode"]',
        INDEX devices_user(user_id),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS recent_conversations (
        user_id VARCHAR(32) NOT NULL,
        device_id VARCHAR(32) NOT NULL,
        service VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        project_id VARCHAR(128) NOT NULL,
        session_id VARCHAR(128) NOT NULL,
        title VARCHAR(512) NOT NULL,
        visited_at BIGINT NOT NULL,
        PRIMARY KEY(user_id,device_id,session_id),
        INDEX recent_conversations_user(user_id,visited_at),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS audit_events (        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        actor_id VARCHAR(32),
        action VARCHAR(64) NOT NULL,
        subject_id VARCHAR(32),
        created_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS statistics_metadata (
        id TINYINT PRIMARY KEY CHECK(id=1),
        tracking_started_at BIGINT NOT NULL,
        capture_failures BIGINT NOT NULL DEFAULT 0,
        last_failure_at BIGINT
    )""",
    """CREATE TABLE IF NOT EXISTS statistics_daily (
        date CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        metric VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        value BIGINT NOT NULL,
        PRIMARY KEY(date,metric)
    )""",
    """CREATE TABLE IF NOT EXISTS statistics_seen (
        kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        id_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        first_seen BIGINT NOT NULL,
        PRIMARY KEY(kind,id_hash)
    )""",
    """CREATE TABLE IF NOT EXISTS statistics_export_reports (
        id_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        reported_at BIGINT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS monitoring_metadata (
        id TINYINT PRIMARY KEY CHECK(id=1),
        capture_degraded TINYINT NOT NULL DEFAULT 0
    )""",
    """CREATE TABLE IF NOT EXISTS monitoring_latest (
        device_id VARCHAR(32) PRIMARY KEY,
        received_at BIGINT NOT NULL,
        payload MEDIUMTEXT NOT NULL,
        INDEX monitoring_latest_expiry(received_at),
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS monitoring_history (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        device_id VARCHAR(32) NOT NULL,
        timestamp BIGINT NOT NULL,
        minute BIGINT NOT NULL,
        payload MEDIUMTEXT NOT NULL,
        payload_bytes BIGINT NOT NULL,
        UNIQUE(device_id,minute),
        INDEX monitoring_history_device(device_id,timestamp),
        INDEX monitoring_history_expiry(timestamp,id,payload_bytes),
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
    )""",
    """CREATE TABLE IF NOT EXISTS relay_audit (
        id VARCHAR(32) PRIMARY KEY,
        actor_id VARCHAR(32) NOT NULL,
        device_id VARCHAR(32) NOT NULL,
        session_id VARCHAR(128),
        operation VARCHAR(64) NOT NULL,
        created_at BIGINT NOT NULL,
        finished_at BIGINT,
        outcome VARCHAR(32) NOT NULL,
        upstream_status INTEGER,
        INDEX relay_audit_created(created_at)
    )""",
)


def initialize(connection, timestamp):
    """Create missing tables and metadata without replacing existing records."""
    if connection.dialect != "mysql":
        raise ValueError("The MySQL schema requires a MySQL connection.")
    connection.initialize_writer_lock()
    for statement in SCHEMA:
        connection.execute(statement + _OPTIONS)
    columns = {
        row["COLUMN_NAME"] for row in connection.execute(
            "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'",
        )
    }
    if "mfa_enrolled_at" not in columns:
        connection.execute("ALTER TABLE users ADD COLUMN mfa_enrolled_at BIGINT NULL AFTER created_at")
    if "recent_limit" not in columns:
        connection.execute("ALTER TABLE users ADD COLUMN recent_limit INT NOT NULL DEFAULT 5 AFTER mfa_enrolled_at")
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.insert_ignore("INSERT INTO monitoring_metadata(id) VALUES(1)")
        connection.insert_ignore(
            "INSERT INTO statistics_metadata(id,tracking_started_at) VALUES(1,?)", (timestamp,),
        )
