"""MiniCodeBridge: authenticated access to user-owned OpenCode connectors."""

from __future__ import annotations

import getpass
import hmac
import json
import os
import queue
import re
import secrets
import threading
import time
import uuid
from collections import OrderedDict, deque
from functools import wraps
from pathlib import Path
from urllib.parse import urlsplit

import click
from flask import (
    Flask, Response, flash, g, jsonify, redirect, render_template, request,
    session, stream_with_context,
)
from flask_sock import Sock
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

from . import db, i18n, passkeys, relay_audit, totp
from .bridge import AgentConnection, Bridge, BridgeError, MAX_EVENT, strict_json, validate_request
from .capacity import CapacityPool
from .codex import public_services, validate_codex_request, validate_services
from .monitoring import MonitorChannel, MonitoringStore
from .proxy import TrustedProxyFix
from .statistics import CountingInput, CountingIterable, MeteredSocket, StatisticsStore, validate_export_report


__version__ = "0.1.0.dev22"

# A password alone no longer reaches the portal.  These paths stay reachable
# until the signed-in account has confirmed a passkey or an authenticator.
MFA_SETUP_PATHS = {"/account/security", "/api/me", "/api/me/password", "/logout"}
MFA_LOGIN_TTL = 120


class RateLimiter:
    """Bounded process-local throttling; deployments use one relay process."""

    def __init__(self):
        self.lock = threading.Lock()
        self.buckets = OrderedDict()
        self.periods = {}

    def allow(self, key: tuple, limit: int, period: int) -> bool:
        timestamp = time.monotonic()
        with self.lock:
            if key not in self.buckets and len(self.buckets) >= 4096:
                # Never evict active authentication limits to admit new,
                # attacker-controlled IPs or identifiers.
                for existing, items in list(self.buckets.items()):
                    if not items or items[-1] <= timestamp - self.periods[existing]:
                        del self.buckets[existing]
                        del self.periods[existing]
                if len(self.buckets) >= 4096:
                    return False
            timestamps = self.buckets.setdefault(key, deque())
            self.periods[key] = period
            self.buckets.move_to_end(key)
            while timestamps and timestamps[0] <= timestamp - period:
                timestamps.popleft()
            if len(timestamps) >= limit:
                return False
            timestamps.append(timestamp)
            return True


def create_app(config: dict | None = None) -> Flask:
    app = Flask(__name__, instance_relative_config=True)
    i18n.install(app)
    app.config.from_mapping(
        SECRET_KEY=os.environ.get("MCB_SECRET_KEY"),
        **db.environment_config(default_database=Path(app.instance_path) / "bridge.sqlite3"),
        ALLOW_HTTP=os.environ.get("MCB_ALLOW_HTTP") == "1",
        TRUST_PROXY=os.environ.get("MCB_TRUST_PROXY") == "1",
        TRUSTED_PROXIES=os.environ.get("MCB_TRUSTED_PROXIES", "127.0.0.1/32,::1/128"),
        TRUSTED_HOSTS=os.environ.get("MCB_TRUSTED_HOSTS", "").replace(",", " ").split() or None,
        SESSION_COOKIE_NAME="mcb_session",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=True,
        SESSION_LIFETIME=12 * 60 * 60,
        PAIRING_LIFETIME=10 * 60,
        RPC_TIMEOUT=30.0,
        SSE_HEARTBEAT=15.0,
        MAX_STREAMS=int(os.environ.get("MCB_MAX_STREAMS", "16")),
        MAX_STREAMS_PER_USER=int(os.environ.get("MCB_MAX_STREAMS_PER_USER", "8")),
        MAX_RPCS=int(os.environ.get("MCB_MAX_RPCS", "8")),
        MAX_RPCS_PER_USER=int(os.environ.get("MCB_MAX_RPCS_PER_USER", "4")),
        HASH_CONCURRENCY=4,
        MAX_CONTENT_LENGTH=2 * 1024 * 1024,
        WEBAUTHN_RP_ID=os.environ.get("MCB_WEBAUTHN_RP_ID", ""),
        WEBAUTHN_ORIGIN=os.environ.get("MCB_WEBAUTHN_ORIGIN", ""),
        SOCK_SERVER_OPTIONS={"ping_interval": 25, "max_message_size": 8 * 1024 * 1024},
    )
    if config:
        app.config.update(config)
    secret = app.config["SECRET_KEY"]
    if not isinstance(secret, str) or len(secret) < 32:
        raise RuntimeError("Set MCB_SECRET_KEY to a persistent random secret of at least 32 characters.")
    app.config["SESSION_COOKIE_SECURE"] = not app.config["ALLOW_HTTP"]
    if app.config["TRUST_PROXY"]:
        app.wsgi_app = TrustedProxyFix(app.wsgi_app, app.config["TRUSTED_PROXIES"])
    app.teardown_appcontext(db.close_db)
    with app.app_context():
        from .migration import require_migrated_database

        db.initialize()
        require_migrated_database(app.config, db.get_db())
        relay_audit.initialize()

    bridge = Bridge()
    limiter = RateLimiter()
    app.extensions["bridge"] = bridge
    app.extensions["rate_limiter"] = limiter
    # The supported deployment has 32 threads; preserve at least eight for
    # ordinary HTTP, authentication and revocation even under sustained load.
    if app.config["MAX_STREAMS"] + app.config["MAX_RPCS"] > 24:
        raise RuntimeError("The single-worker stream and RPC budgets must total at most 24.")
    streams = CapacityPool(app.config["MAX_STREAMS"], app.config["MAX_STREAMS_PER_USER"])
    rpc_slots = CapacityPool(app.config["MAX_RPCS"], app.config["MAX_RPCS_PER_USER"])
    hash_slots = threading.BoundedSemaphore(app.config["HASH_CONCURRENCY"])
    app.extensions["stream_capacity"] = streams
    app.extensions["rpc_capacity"] = rpc_slots
    app.extensions["password_capacity"] = hash_slots
    statistics = StatisticsStore(db.database_config(app.config))
    app.extensions["statistics"] = statistics
    monitoring = MonitoringStore(db.database_config(app.config))
    app.extensions["monitoring"] = monitoring
    dummy_password = generate_password_hash(secrets.token_urlsafe(32))

    def error(message: str, status: int = 400):
        return jsonify(error=message), status

    def body_owner():
        return g.user["id"] if g.user is not None else ("address", request.remote_addr)

    def form_data():
        if "bounded_form" not in g:
            release = rpc_slots.acquire(body_owner())
            try:
                g.bounded_form = request.form
            finally:
                release()
        return g.bounded_form

    def json_object(*, precise_numbers=False):
        if not request.is_json:
            raise ValueError("A JSON object is required.")
        release = rpc_slots.acquire(body_owner())
        try:
            value = strict_json(request.get_data(), precise_numbers=precise_numbers)
        except (ValueError, RecursionError) as exc:
            raise ValueError("A valid JSON object without duplicate keys is required.") from exc
        finally:
            release()
        if not isinstance(value, dict):
            raise ValueError("A JSON object is required.")
        return value

    def bounded_password_work(function):
        @wraps(function)
        def guarded(*args, **kwargs):
            if request.method == "GET":
                return function(*args, **kwargs)
            if not hash_slots.acquire(blocking=False):
                return error("Password verification is busy. Please try again later.", 429)
            try:
                return function(*args, **kwargs)
            finally:
                hash_slots.release()
        return guarded

    def require_user(function):
        @wraps(function)
        def guarded(*args, **kwargs):
            if g.user is None:
                return error("Please sign in.", 401)
            return function(*args, **kwargs)
        return guarded

    def require_admin(function):
        @wraps(function)
        @require_user
        def guarded(*args, **kwargs):
            if not g.user["is_admin"]:
                return error("Administrator access is required.", 403)
            return function(*args, **kwargs)
        return guarded

    def owned_device(device_id: str):
        return db.get_db().execute(
            "SELECT * FROM devices WHERE id=? AND user_id=?",
            (device_id, g.user["id"]),
        ).fetchone()

    def issue_session(user, *, password_hash: str | None = None, action: str = "session.login") -> bool:
        """Issue a durable browser session after all required factors passed."""
        sid = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(32)
        connection = db.get_db()
        issued = False
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            # Password verification runs without a writer lock.  Recheck the
            # observed credential state before issuing the session so a
            # concurrent password change still invalidates this sign-in.
            statement = "SELECT id FROM users WHERE id=? AND active=1"
            parameters: list[str] = [user["id"]]
            if password_hash is not None:
                statement += " AND password_hash=?"
                parameters.append(password_hash)
            current = connection.execute(statement, tuple(parameters)).fetchone()
            if current is not None:
                timestamp = db.now()
                connection.execute("DELETE FROM auth_sessions WHERE expires_at<=?", (timestamp,))
                connection.execute(
                    "INSERT INTO auth_sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,?)",
                    (db.token_hash(sid), user["id"], csrf, timestamp + app.config["SESSION_LIFETIME"]),
                )
                db.audit(action, user["id"])
                issued = True
        if issued:
            session.clear()
            session["sid"] = sid
        return issued

    def good_csrf(expected: str | None) -> bool:
        supplied = request.headers.get("X-CSRF-Token")
        if not supplied and (
            request.path.startswith("/login") or request.path == "/logout"
            or request.path.startswith("/account/")
        ):
            supplied = form_data().get("csrf_token")
        return isinstance(supplied, str) and isinstance(expected, str) and hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))

    @app.before_request
    def measure_request_payload():
        # Install before guards or form/JSON parsing. Reading is left entirely
        # to existing handlers, including their content-length/size limits.
        source = CountingInput(request.environ["wsgi.input"])
        request.environ["wsgi.input"] = source
        g.statistics_input = source

    @app.after_request
    def measure_response_payload(response):
        # Accepted socket upgrades are measured as complete WS messages below.
        # Rejected HTTP handshakes remain ordinary HTTP requests/errors.
        if request.path == "/api/agent/connect" and response.status_code < 400:
            return response
        source = g.get("statistics_input")
        statistics.record(
            http_requests=1,
            http_errors=int(response.status_code >= 400),
            http_received_bytes=source.bytes_read if source is not None else 0,
        )
        response.response = CountingIterable(response.response, statistics)
        return response

    @app.before_request
    def request_guards():
        g.user = None
        if request.path == "/healthz":
            return None
        if not request.is_secure:
            if not app.config["ALLOW_HTTP"] or request.remote_addr not in {"127.0.0.1", "::1"}:
                return error("HTTPS is required. Plain HTTP is permitted only for explicit loopback development.", 400)
        g.user = db.session_user(session.get("sid"))
        if g.user is None and session.get("sid"):
            session.clear()
        if request.path == "/api/agent/connect":
            auth = request.headers.get("Authorization", "")
            token = auth[7:] if auth.startswith("Bearer ") else None
            g.agent = db.agent_device(token)
            if g.agent is None:
                return error("Invalid device credentials.", 401)
            origin = request.headers.get("Origin")
            if origin:
                parsed = urlsplit(origin)
                expected_scheme = "https" if request.is_secure else "http"
                if parsed.scheme != expected_scheme or parsed.netloc != request.host or parsed.path or parsed.query or parsed.fragment:
                    return error("Invalid WebSocket origin.", 403)
            if not limiter.allow(("agent-connect", g.agent["user_id"]), 60, 60):
                return error("Too many connection attempts. Please try again later.", 429)
            # Admission precedes the upgrade and the ten-second hello wait.
            # Two slots per device allow a replacement while its predecessor
            # closes, but not unlimited authenticated half-open handshakes.
            g.agent_lease = streams.acquire(g.agent["user_id"], ("agent", g.agent["id"]), 2)
        if (
            g.user is not None
            and g.user["mfa_enrolled_at"] is None
            and request.path != "/api/agent/connect"
            and not request.path.startswith("/static/")
            and request.path not in MFA_SETUP_PATHS
            and not request.path.startswith("/account/")
        ):
            # A password alone must not reach devices, conversations or the
            # relay.  The security page stays reachable so the account can
            # satisfy the requirement immediately after signing in.
            if request.path.startswith("/api/"):
                return error("Set up a passkey or an authenticator before using the portal.", 403)
            return redirect("/account/security")
        if (
            request.method in {"POST", "PUT", "PATCH", "DELETE"}
            and (request.path.startswith("/api/") or request.path.startswith("/account/"))
        ):
            if request.path == "/api/agent/register":
                return None
            if g.user is None:
                return error("Please sign in.", 401)
            if not good_csrf(g.user["csrf_token"]):
                return error("Invalid or missing CSRF token.", 403)
        return None

    @app.teardown_request
    def release_agent_capacity(_error=None):
        release = g.pop("agent_lease", None)
        if release is not None:
            release()

    @app.after_request
    def response_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )
        if request.path != "/healthz" and not request.path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-store"
        if request.is_secure:
            response.headers["Strict-Transport-Security"] = "max-age=31536000"
        return response

    @app.errorhandler(ValueError)
    def value_error(exc):
        return error(str(exc), 400)

    @app.errorhandler(BridgeError)
    def bridge_error(exc):
        return error(str(exc), exc.status)

    @app.errorhandler(db.AuthorizationError)
    def authorization_error(exc):
        if exc.status == 401:
            session.clear()
        return error(str(exc), exc.status)

    @app.errorhandler(HTTPException)
    def http_error(exc):
        if request.path.startswith("/api/"):
            return error(exc.description, exc.code)
        return exc

    @app.get("/healthz")
    def health():
        try:
            db.get_db().execute("SELECT 1").fetchone()
        except db.ERRORS:
            return jsonify(status="unavailable", version=__version__), 503
        return jsonify(status="ok", version=__version__)

    @app.route("/login", methods=["GET", "POST"])
    @bounded_password_work
    def login():
        if g.user is not None:
            return redirect("/")
        if "login_csrf" not in session:
            session["login_csrf"] = secrets.token_urlsafe(32)
        message = None
        status = 200
        if request.method == "POST":
            if not good_csrf(session.get("login_csrf")):
                message, status = "Your sign-in form expired. Please try again.", 403
            elif not db.allow_login_attempt(form_data().get("username", ""), request.remote_addr):
                message, status = "Too many sign-in attempts. Please try again later.", 429
            else:
                username = form_data().get("username", "")
                password = form_data().get("password", "")
                user = None
                # Match account creation before the ASCII/case-insensitive SQL
                # lookup. MySQL's account-name collation pads spaces; invalid
                # Unicode or trailing spaces must not alias a valid account.
                if re.fullmatch(r"[A-Za-z0-9._-]{3,64}", username):
                    user = db.get_db().execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
                try:
                    matches = bool(password) and check_password_hash(user["password_hash"] if user else dummy_password, password)
                except UnicodeEncodeError:
                    matches = False
                if user and user["active"] and matches:
                    factors = db.mfa_status(user["id"])
                    if factors["totp"]:
                        # The password is correct but only the first factor.
                        # Hold the browser in a short-lived signed state and
                        # collect the code before any session exists.
                        session.clear()
                        session["login_csrf"] = secrets.token_urlsafe(32)
                        session["mfa_login"] = {
                            "user": user["id"],
                            "hash": db.token_hash(user["password_hash"]),
                            "at": db.now(),
                        }
                        db.audit("session.login.password", user["id"])
                        return redirect("/login/mfa")
                    if factors["passkeys"]:
                        # A passkey-only account must not be reachable with the
                        # password, not even for enrollment.
                        message, status = "This account signs in with a passkey. Use the passkey button below.", 401
                    elif issue_session(user, password_hash=user["password_hash"]):
                        # Unenrolled accounts get a restricted session that can
                        # only open the security page and enroll a factor.
                        return redirect("/")
                if message is None:
                    message, status = "Invalid username or password.", 401
        return render_template("login.html", csrf_token=session["login_csrf"], error=message), status

    @app.route("/login/mfa", methods=["GET", "POST"])
    def login_mfa():
        """Collect the authenticator code after a correct password."""
        if g.user is not None:
            return redirect("/")
        state = session.get("mfa_login")
        if not isinstance(state, dict):
            return redirect("/login")
        user_id, observed, started = state.get("user"), state.get("hash"), state.get("at")
        if (
            not isinstance(user_id, str) or not isinstance(observed, str) or not isinstance(started, int)
            or db.now() - started > MFA_LOGIN_TTL
        ):
            session.clear()
            return redirect("/login")
        user = db.get_db().execute("SELECT * FROM users WHERE id=? AND active=1", (user_id,)).fetchone()
        if user is None or not hmac.compare_digest(db.token_hash(user["password_hash"]), observed):
            session.clear()
            return redirect("/login")
        if not db.mfa_status(user_id)["totp"]:
            session.clear()
            return redirect("/login")
        if "login_csrf" not in session:
            session["login_csrf"] = secrets.token_urlsafe(32)
        message = None
        status = 200
        if request.method == "POST":
            if not good_csrf(session.get("login_csrf")):
                message, status = "Your sign-in form expired. Please try again.", 403
            elif not limiter.allow(("mfa-user", user_id), 5, 300) or not limiter.allow(
                ("mfa-address", request.remote_addr or "invalid"), 10, 300,
            ):
                message, status = "Too many codes. Please try again later.", 429
            else:
                outcome = db.verify_second_factor(user_id, form_data().get("code", ""))
                if outcome is None:
                    message, status = "That code is not valid. Try the next one.", 401
                else:
                    if not issue_session(user, password_hash=user["password_hash"]):
                        session.clear()
                        return redirect("/login")
                    if outcome == "backup":
                        flash("A backup code was used. Generate new codes soon.", "warning")
                    return redirect("/")
        return render_template("login-mfa.html", csrf_token=session["login_csrf"], error=message), status

    def webauthn_target() -> tuple[str, str]:
        """Return the relying party ID and expected origin for this request.

        Deployments behind a trusted proxy already see the public host in
        ``request.host``.  The optional pinning variables exist for unusual
        proxy setups and for automated tests.
        """
        return (
            passkeys.rp_id_for(app.config.get("WEBAUTHN_RP_ID") or None, request.host),
            passkeys.origin_for(app.config.get("WEBAUTHN_ORIGIN") or None, request.host_url),
        )

    def remember_ceremony(kind: str, challenge: bytes, user_id: str | None = None) -> None:
        """Store one pending challenge in the signed session cookie."""
        state = passkeys.challenge_state(kind, challenge, user_id)
        state["at"] = db.now()
        session["passkey_ceremony"] = state

    def take_ceremony(kind: str, user_id: str | None = None) -> bytes | None:
        """Consume the pending challenge so it cannot be replayed."""
        state = session.pop("passkey_ceremony", None)
        if not isinstance(state, dict) or state.get("kind") != kind:
            return None
        started = state.get("at")
        if not isinstance(started, int) or not 0 <= db.now() - started <= passkeys.CHALLENGE_TTL:
            return None
        if kind == "register" and state.get("user") != user_id:
            return None
        return passkeys.challenge_value(state)

    def passkey_reauth_problem(password: str, code: str) -> str | None:
        """Confirm a factor change; passkey-only accounts rely on their session."""
        if not db.mfa_status(g.user["id"])["totp"]:
            return None
        return password_and_code_problem(password, code)

    @app.post("/login/passkey/options")
    def login_passkey_options():
        """Start a usernameless, discoverable-credential sign-in."""
        if g.user is not None:
            return error("You are already signed in.", 400)
        if "login_csrf" not in session:
            session["login_csrf"] = secrets.token_urlsafe(32)
        if not good_csrf(session.get("login_csrf")):
            return error("Your sign-in form expired. Please try again.", 403)
        if not limiter.allow(("passkey-options", request.remote_addr or "invalid"), 30, 300):
            return error("Too many sign-in attempts. Please try again later.", 429)
        try:
            rp_id, _origin = webauthn_target()
        except passkeys.PasskeyError as exc:
            return error(str(exc), 400)
        payload, challenge = passkeys.authentication_options(rp_id)
        remember_ceremony("login", challenge)
        return Response(payload, mimetype="application/json")

    @app.post("/login/passkey/verify")
    def login_passkey_verify():
        """Verify one assertion and issue a session without a password."""
        if g.user is not None:
            return error("You are already signed in.", 400)
        if not good_csrf(session.get("login_csrf")):
            return error("Your sign-in form expired. Please try again.", 403)
        try:
            body = json_object()
        except ValueError as exc:
            return error(str(exc), 400)
        if not limiter.allow(("passkey-verify", request.remote_addr or "invalid"), 20, 300):
            return error("Too many sign-in attempts. Please try again later.", 429)
        challenge = take_ceremony("login")
        if challenge is None:
            return error("Your passkey request expired. Please try again.", 401)
        try:
            rp_id, origin = webauthn_target()
        except passkeys.PasskeyError as exc:
            return error(str(exc), 400)
        try:
            asserted = passkeys.parse_assertion(body.get("credential"))
        except passkeys.PasskeyError as exc:
            return error(str(exc), 401)
        credential_id = passkeys.credential_id_text(asserted.raw_id)
        row = db.passkey_credential(credential_id)
        if row is None:
            return error("This passkey is not registered.", 401)
        if not limiter.allow(("passkey-credential", row["id_hash"]), 10, 300):
            return error("Too many sign-in attempts. Please try again later.", 429)
        user = db.get_db().execute(
            "SELECT * FROM users WHERE id=? AND active=1", (row["user_id"],),
        ).fetchone()
        if user is None:
            return error("This passkey cannot sign in.", 401)
        try:
            verified = passkeys.verify_authentication(
                body.get("credential"), challenge, rp_id, origin,
                row["public_key"], row["sign_count"],
            )
        except passkeys.PasskeyError as exc:
            return error(str(exc), 401)
        try:
            db.passkey_used(credential_id, verified.new_sign_count)
        except ValueError:
            return error("This passkey cannot sign in.", 401)
        if not issue_session(user, action="session.login.passkey"):
            session.clear()
            return error("This account cannot sign in.", 401)
        return jsonify(ok=True, redirect="/")

    @app.post("/account/security/passkey/options")
    def account_passkey_options():
        """Prepare a registration ceremony for the signed-in account."""
        if g.user is None:
            return error("Please sign in.", 401)
        if not security_change_allowed():
            return error("Too many security changes. Please try again later.", 429)
        try:
            body = json_object()
        except ValueError as exc:
            return error(str(exc), 400)
        problem = passkey_reauth_problem(body.get("password", ""), body.get("code", ""))
        if problem is not None:
            return error(problem, 403)
        try:
            rp_id, _origin = webauthn_target()
        except passkeys.PasskeyError as exc:
            return error(str(exc), 400)
        payload, challenge = passkeys.registration_options(
            rp_id, g.user, db.passkey_credentials(g.user["id"]),
        )
        remember_ceremony("register", challenge, g.user["id"])
        return Response(payload, mimetype="application/json")

    @app.post("/account/security/passkey/register")
    def account_passkey_register():
        """Verify one attestation and store the credential."""
        if g.user is None:
            return error("Please sign in.", 401)
        if not security_change_allowed():
            return error("Too many security changes. Please try again later.", 429)
        try:
            body = json_object()
        except ValueError as exc:
            return error(str(exc), 400)
        problem = passkey_reauth_problem(body.get("password", ""), body.get("code", ""))
        if problem is not None:
            return error(problem, 403)
        challenge = take_ceremony("register", g.user["id"])
        if challenge is None:
            return error("Your passkey request expired. Please try again.", 403)
        try:
            rp_id, origin = webauthn_target()
        except passkeys.PasskeyError as exc:
            return error(str(exc), 400)
        credential = body.get("credential")
        try:
            verified = passkeys.verify_registration(credential, challenge, rp_id, origin)
        except passkeys.PasskeyError as exc:
            return error(str(exc), 400)
        transports = credential.get("response", {}).get("transports", []) if isinstance(credential, dict) else []
        try:
            db.passkey_add(
                g.user["id"],
                passkeys.credential_id_text(verified.credential_id),
                passkeys.public_key_text(verified.credential_public_key),
                verified.sign_count,
                body.get("name", ""),
                transports,
            )
        except ValueError as exc:
            return error(str(exc), 409 if "already" in str(exc) else 400)
        db.audit("mfa.passkey_added", g.user["id"])
        return jsonify(ok=True)

    @app.post("/account/security/passkey/remove")
    def account_passkey_remove():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        problem = passkey_reauth_problem(
            form_data().get("password", ""), form_data().get("code", ""),
        )
        if problem is not None:
            flash(problem, "error")
            return redirect("/account/security")
        try:
            db.passkey_remove(g.user["id"], form_data().get("credential", ""))
        except ValueError as exc:
            flash(str(exc), "error")
            return redirect("/account/security")
        db.audit("mfa.passkey_removed", g.user["id"])
        flash("The passkey was removed.", "success")
        return redirect("/account/security")

    def security_context(**extra):
        status = db.mfa_status(g.user["id"])
        secret = db.totp_pending_secret(g.user["id"]) if status["totp_setup"] else None
        provisioning_uri = totp.provisioning_uri(secret, g.user["username"]) if secret else None
        context = {
            "user": db.public_user(g.user),
            "csrf_token": g.user["csrf_token"],
            "status": status,
            "secret": secret,
            "provisioning_uri": provisioning_uri,
            "qr": totp.qr_data_uri(provisioning_uri) if provisioning_uri else None,
            "passkeys": [{
                "credential_id": row["credential_id"],
                "name": row["name"],
                "created": _day(row["created_at"]),
                "last_used": _day(row["last_used_at"]),
            } for row in db.passkey_credentials(g.user["id"])],
            "codes": None,
        }
        context.update(extra)
        return context

    def _day(timestamp) -> str | None:
        if not isinstance(timestamp, int) or timestamp <= 0:
            return None
        return time.strftime("%Y-%m-%d", time.gmtime(timestamp))

    def security_change_allowed() -> bool:
        return limiter.allow(("mfa-manage", g.user["id"]), 10, 600)

    def password_and_code_problem(password: str, code: str) -> str | None:
        """Reauthenticate before changing or removing a factor."""
        try:
            matches = bool(password) and check_password_hash(g.user["password_hash"], password)
        except UnicodeEncodeError:
            matches = False
        if not matches:
            return "Your password is not correct."
        if db.verify_second_factor(g.user["id"], code) is None:
            return "The authenticator or backup code is not valid."
        return None

    @app.get("/account/security")
    def account_security():
        if g.user is None:
            return redirect("/login")
        return render_template("security.html", **security_context())

    @app.post("/account/security/totp/start")
    def account_totp_start():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        if db.mfa_status(g.user["id"])["totp"]:
            flash("An authenticator is already active. Use replace to move it to a new device.", "error")
            return redirect("/account/security")
        db.totp_begin(g.user["id"])
        db.audit("mfa.totp_started", g.user["id"])
        return redirect("/account/security")

    @app.post("/account/security/totp/confirm")
    def account_totp_confirm():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        secret = db.totp_pending_secret(g.user["id"])
        if secret is None:
            flash("Start the authenticator setup first.", "error")
            return redirect("/account/security")
        step = totp.matching_step(secret, form_data().get("code", ""))
        if step is None:
            flash("That code is not valid yet. Check your device clock and try the next code.", "error")
            return redirect("/account/security")
        db.totp_confirm(g.user["id"], step)
        codes = totp.new_backup_codes()
        db.backup_codes_replace(g.user["id"], [totp.backup_code_hash(code) for code in codes])
        db.audit("mfa.totp_enabled", g.user["id"])
        # The plaintext codes are shown exactly once and never stored.
        return render_template("security.html", **security_context(codes=codes))

    @app.post("/account/security/totp/replace")
    def account_totp_replace():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        problem = password_and_code_problem(
            form_data().get("password", ""), form_data().get("code", ""),
        )
        if problem is not None:
            flash(problem, "error")
            return redirect("/account/security")
        db.totp_disable(g.user["id"])
        db.totp_begin(g.user["id"])
        db.audit("mfa.totp_replaced", g.user["id"])
        flash("Scan the new secret and confirm it with a fresh code.", "success")
        return redirect("/account/security")

    @app.post("/account/security/totp/disable")
    def account_totp_disable():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        if db.mfa_status(g.user["id"])["passkeys"] == 0:
            # Never fall back to password-only access.
            flash("Add a passkey before removing the authenticator.", "error")
            return redirect("/account/security")
        problem = password_and_code_problem(
            form_data().get("password", ""), form_data().get("code", ""),
        )
        if problem is not None:
            flash(problem, "error")
            return redirect("/account/security")
        db.totp_disable(g.user["id"])
        db.audit("mfa.totp_disabled", g.user["id"])
        flash("The authenticator was removed.", "success")
        return redirect("/account/security")

    @app.post("/account/security/backup-codes")
    def account_backup_codes():
        if g.user is None:
            return redirect("/login")
        if not security_change_allowed():
            flash("Too many security changes. Please try again later.", "error")
            return redirect("/account/security")
        problem = password_and_code_problem(
            form_data().get("password", ""), form_data().get("code", ""),
        )
        if problem is not None:
            flash(problem, "error")
            return redirect("/account/security")
        codes = totp.new_backup_codes()
        db.backup_codes_replace(g.user["id"], [totp.backup_code_hash(code) for code in codes])
        db.audit("mfa.backup_codes", g.user["id"])
        return render_template("security.html", **security_context(codes=codes))

    @app.post("/logout")
    def logout():
        if g.user is None:
            return redirect("/login")
        if not good_csrf(g.user["csrf_token"]):
            return error("Invalid or missing CSRF token.", 403)
        db.get_db().execute("DELETE FROM auth_sessions WHERE token_hash=?", (db.token_hash(session["sid"]),))
        session.clear()
        return redirect("/login")

    @app.get("/")
    def index():
        if g.user is None:
            return redirect("/login")
        return render_template("index.html", user=db.public_user(g.user), csrf_token=g.user["csrf_token"])

    @app.get("/api/me")
    @require_user
    def me():
        return jsonify(
            id=g.user["id"], username=g.user["username"], is_admin=bool(g.user["is_admin"]),
            csrf_token=g.user["csrf_token"],
        )

    @app.get("/api/me/recent")
    @require_user
    def me_recent():
        return jsonify(limit=db.recent_limit(g.user["id"]), items=db.recent_conversations(g.user["id"]))

    @app.post("/api/me/recent")
    @require_user
    def record_recent():
        value = json_object()
        fields = {"device_id", "service", "project_id", "session_id", "title"}
        if set(value) != fields:
            return error("Provide device_id, service, project_id, session_id and title.")
        if not all(isinstance(value[field], str) for field in fields):
            return error("Recent-conversation fields must be strings.")
        device = owned_device(value["device_id"])
        if device is None or device["revoked_at"] is not None:
            return error("Device not found.", 404)
        if value["service"] not in public_services(device["services"]):
            return error("This service is not enabled for the selected computer.")
        db.record_recent(
            g.user["id"], device_id=device["id"], service=value["service"],
            project_id=value["project_id"], session_id=value["session_id"], title=value["title"],
        )
        return jsonify(recorded=True)

    @app.post("/api/me/preferences")
    @require_user
    def update_preferences():
        value = json_object()
        if set(value) != {"recent_limit"}:
            return error("Provide recent_limit.")
        return jsonify(recent_limit=db.set_recent_limit(g.user["id"], value["recent_limit"]))

    @app.post("/api/me/password")
    @require_user
    @bounded_password_work
    def change_password():
        if not limiter.allow(("password", g.user["id"]), 5, 600):
            return error("Too many password change attempts. Please try again in ten minutes.", 429)
        value = json_object()
        if set(value) != {"current_password", "new_password", "confirm_password"}:
            return error("Provide the current password, new password and password confirmation.")
        current_password = value["current_password"]
        new_password = value["new_password"]
        confirmation = value["confirm_password"]
        if not all(isinstance(item, str) for item in (current_password, new_password, confirmation)):
            return error("Passwords must be strings.")
        if not current_password:
            return error("Enter your current password.")
        if not new_password:
            return error("Enter a new password.")
        try:
            current_password.encode("utf-8")
            new_bytes = new_password.encode("utf-8")
            confirmation_bytes = confirmation.encode("utf-8")
        except UnicodeEncodeError:
            return error("Passwords must contain valid Unicode characters.")
        if not hmac.compare_digest(new_bytes, confirmation_bytes):
            return error("The new passwords do not match.")
        observed_hash = g.user["password_hash"]
        if not check_password_hash(observed_hash, current_password):
            return error("Your current password is incorrect.")
        password_hash = generate_password_hash(new_password)
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            # Recheck the session and password after the costly hash operations.
            # A concurrent logout, deactivation or password change wins cleanly.
            current = db.session_user(session.get("sid"))
            if current is None or current["id"] != g.user["id"] or current["password_hash"] != observed_hash:
                session.clear()
                return error("Your session changed. Please sign in again.", 401)
            connection.execute("UPDATE users SET password_hash=? WHERE id=?", (password_hash, current["id"]))
            connection.execute("DELETE FROM auth_sessions WHERE user_id=?", (current["id"],))
            connection.execute("DELETE FROM pairing_codes WHERE user_id=?", (current["id"],))
            db.audit("user.password_changed", current["id"], current["id"])
        session.clear()
        flash("Password changed. Sign in with your new password.", "success")
        return jsonify(changed=True, reauthenticate=True)

    @app.get("/api/devices")
    @require_user
    def devices():
        # Revocation removes a computer from the ordinary directory. Retain
        # its database identity for token rejection, audit and stored history.
        rows = db.get_db().execute(
            """SELECT * FROM devices WHERE user_id=? AND revoked_at IS NULL
               ORDER BY created_at DESC, id""", (g.user["id"],)
        ).fetchall()
        return jsonify(devices=[{
            "id": row["id"], "name": row["name"], "platform": row["platform"],
            "version": row["version"], "last_seen": row["last_seen"],
            "services": public_services(row["services"]),
            "online": row["revoked_at"] is None and bridge.online(row["id"]),
            "revoked": row["revoked_at"] is not None,
            "monitoring": monitoring.summary(row["id"], version=row["version"],
                                             online=row["revoked_at"] is None and bridge.online(row["id"])),
        } for row in rows])

    @app.get("/api/devices/<device_id>/monitoring")
    @require_user
    def device_monitoring(device_id):
        device = owned_device(device_id)
        if device is None:
            return error("Device not found.", 404)
        if device["revoked_at"] is not None:
            return error("Device access was revoked.", 410)
        if set(request.args) - {"hours"} or len(request.args.getlist("hours")) > 1:
            return error("Monitoring accepts one hours value: 1, 24 or 168.")
        hours = request.args.get("hours", "24")
        if hours not in {"1", "24", "168"}:
            return error("Monitoring hours must be 1, 24 or 168.")
        snapshot = monitoring.read(device_id, version=device["version"], online=bridge.online(device_id), hours=int(hours))
        # A query can span logout, account deactivation or device revocation.
        # Never return the captured data under an authorization that expired.
        current = db.session_user(session.get("sid"))
        if current is None or current["id"] != g.user["id"] or not db.device_authorized(device_id, g.user["id"]):
            return error("Device authorization changed.", 403)
        snapshot["online"] = bridge.online(device_id)
        if not snapshot["online"]:
            snapshot["stale"] = True
        return jsonify(snapshot)

    @app.post("/api/pairing-codes")
    @require_user
    def pairing_code():
        if not limiter.allow(("pair", g.user["id"]), 10, 600):
            return error("Too many pairing codes. Please try again later.", 429)
        code = secrets.token_urlsafe(24)
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            # The request's cached user may predate a password change/logout.
            current = db.session_user(session.get("sid"))
            if current is None or current["id"] != g.user["id"]:
                session.clear()
                return error("Your session changed. Please sign in again.", 401)
            timestamp = db.now()
            expires = timestamp + app.config["PAIRING_LIFETIME"]
            connection.execute("DELETE FROM pairing_codes WHERE expires_at<=?", (timestamp,))
            connection.execute(
                "INSERT INTO pairing_codes(code_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)",
                (db.token_hash(code), current["id"], expires, timestamp),
            )
            db.audit("device.pairing_created", current["id"])
        return jsonify(code=code, expires_at=expires), 201

    @app.post("/api/agent/register")
    def agent_register():
        if not limiter.allow(("register", request.remote_addr), 20, 600):
            return error("Too many registration attempts. Please try again later.", 429)
        value = json_object()
        code = value.get("code")
        name, platform, version = value.get("name"), value.get("platform"), value.get("version")
        if not isinstance(code, str) or not 16 <= len(code) <= 128:
            return error("Invalid or expired pairing code.", 401)
        for field, item, maximum in [("name", name, 80), ("platform", platform, 32), ("version", version, 64)]:
            if not isinstance(item, str) or not 1 <= len(item.strip()) <= maximum or any(ord(c) < 32 for c in item):
                return error(f"Invalid device {field}.")
        token = secrets.token_urlsafe(32)
        device_id = uuid.uuid4().hex
        connection = db.get_db()
        # A writer transaction makes redemption and device creation atomic.
        # Two simultaneous registrations cannot both consume the same code.
        connection.execute("BEGIN IMMEDIATE")
        try:
            pairing = connection.execute(
                """SELECT p.* FROM pairing_codes p JOIN users u ON u.id=p.user_id
                   WHERE p.code_hash=? AND p.expires_at>? AND u.active=1""",
                (db.token_hash(code), db.now()),
            ).fetchone()
            if pairing is None:
                connection.rollback()
                return error("Invalid or expired pairing code.", 401)
            connection.execute("DELETE FROM pairing_codes WHERE code_hash=?", (pairing["code_hash"],))
            connection.execute(
                """INSERT INTO devices(id,user_id,name,platform,version,token_hash,created_at)
                   VALUES(?,?,?,?,?,?,?)""",
                (device_id, pairing["user_id"], name.strip(), platform.strip(), version.strip(), db.token_hash(token), db.now()),
            )
            db.audit("device.paired", pairing["user_id"], device_id)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        return jsonify(device_id=device_id, device_token=token), 201

    @app.post("/api/devices/<device_id>/revoke")
    @require_user
    def revoke(device_id):
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            current = db.session_user(session.get("sid"))
            if current is None or current["id"] != g.user["id"]:
                raise db.AuthorizationError("Your session changed. Please sign in again.", 401)
            if owned_device(device_id) is None:
                return error("Device not found.", 404)
            updated = connection.execute(
                "UPDATE devices SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
                (db.now(), device_id, current["id"]),
            )
            if updated.rowcount:
                db.audit("device.revoked", current["id"], device_id)
                db.forget_recent_device(current["id"], device_id)
        bridge.disconnect(device_id)
        return jsonify(revoked=True)

    @app.route("/api/admin/users", methods=["GET", "POST"])
    @require_admin
    @bounded_password_work
    def users():
        if request.method == "GET":
            rows = db.get_db().execute("SELECT * FROM users ORDER BY username").fetchall()
            return jsonify(users=[db.public_user(row) for row in rows])
        value = json_object()
        try:
            user = db.create_user(
                value.get("username"), value.get("password"), value.get("is_admin", False),
                actor_id=g.user["id"], actor_sid=session.get("sid"),
            )
        except db.INTEGRITY_ERRORS:
            return error("This username is already in use.", 409)
        return jsonify(user=user), 201

    @app.get("/api/admin/statistics")
    @require_admin
    def admin_statistics():
        if set(request.args) - {"days"} or len(request.args.getlist("days")) > 1:
            return error("Only one days parameter is supported.")
        days = request.args.get("days", "7")
        if days not in {"7", "30", "90"}:
            return error("Statistics days must be 7, 30 or 90.")
        try:
            return jsonify(statistics.snapshot(int(days), bridge.online))
        except db.ERRORS:
            return error("Statistics are temporarily unavailable.", 503)

    @app.post("/api/devices/<device_id>/exports")
    @require_user
    def report_export(device_id):
        if owned_device(device_id) is None:
            return error("Device not found.", 404)
        if not limiter.allow(("export-report", g.user["id"]), 60, 60):
            return error("Too many export reports. Please try again later.", 429)
        value = validate_export_report(json_object())
        # The file was already generated locally in the browser. The report
        # stays valid if the owner's device disconnected in the meantime.
        recorded = statistics.export_report(device_id, value)
        return jsonify(recorded=bool(recorded)), 202

    @app.patch("/api/admin/users/<user_id>")
    @require_admin
    def update_user(user_id):
        value = json_object()
        if set(value) != {"active"} or not isinstance(value.get("active"), bool):
            return error("Only a boolean active field can be updated.")
        if user_id == g.user["id"] and not value["active"]:
            return error("You cannot deactivate your own account.", 409)
        connection = db.get_db()
        connection.execute("BEGIN IMMEDIATE")
        try:
            db.require_admin_session(g.user["id"], session.get("sid"))
            target = connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
            if target is None:
                connection.rollback()
                return error("User not found.", 404)
            connection.execute("UPDATE users SET active=? WHERE id=?", (int(value["active"]), user_id))
            if not value["active"]:
                connection.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
                connection.execute("DELETE FROM pairing_codes WHERE user_id=?", (user_id,))
            rows = connection.execute("SELECT id FROM devices WHERE user_id=?", (user_id,)).fetchall()
            db.audit("user.activated" if value["active"] else "user.deactivated", g.user["id"], user_id)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        if not value["active"]:
            for row in rows:
                bridge.disconnect(row["id"], "Device account was disabled; delivery may be unknown.")
        return jsonify(user=db.public_user(connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()))

    @app.post("/api/devices/<device_id>/request")
    @app.post("/api/devices/<device_id>/codex")
    @require_user
    def relay(device_id):
        device = owned_device(device_id)
        if device is None:
            return error("Device not found.", 404)
        statistics.record(relay_requests=1)
        value, result, succeeded = None, None, False
        audit_id, outcome = None, "rejected"
        try:
            if device["revoked_at"] is not None:
                return error("Device access was revoked.", 410)
            codex = request.path.endswith("/codex")
            value = validate_codex_request(json_object(precise_numbers=True)) if codex else validate_request(json_object())
            release = rpc_slots.acquire(g.user["id"])
            try:
                audit_id = relay_audit.begin(g.user["id"], device_id, value)
                outcome = "unknown"
                result = bridge.request(
                    device_id, value, app.config["RPC_TIMEOUT"],
                    lambda: db.device_authorized(device_id, g.user["id"]) and db.session_user(session.get("sid")) is not None,
                )
                outcome = "accepted" if 200 <= result["status"] < 300 else "upstream_error"
            except BridgeError as exc:
                outcome = "unknown" if exc.delivery_unknown else "rejected"
                raise
            finally:
                release()
            # Recheck after the local response. A disabled account must not receive
            # a response that was pending when an administrator removed access.
            if not db.device_authorized(device_id, g.user["id"]) or db.session_user(session.get("sid")) is None:
                return error("Access was revoked while the request was in progress.", 403)
            succeeded = 200 <= result["status"] < 300
            return jsonify(result)
        finally:
            relay_audit.finish(audit_id, outcome, result["status"] if result is not None else None)
            statistics.relay_finished(device_id, value, result, succeeded)

    @app.get("/api/devices/<device_id>/events")
    @require_user
    def events(device_id):
        device = owned_device(device_id)
        if device is None:
            return error("Device not found.", 404)
        if device["revoked_at"] is not None:
            return error("Device access was revoked.", 410)
        owner_id = g.user["id"]
        sid = session.get("sid")
        release = streams.acquire(owner_id, ("events", device_id), 8)
        try:
            channel = bridge.subscribe(device_id)
        except Exception:
            release()
            raise

        def cleanup():
            bridge.unsubscribe(device_id, channel)
            release()

        @stream_with_context
        def generate():
            try:
                yield "event: status\ndata: " + json.dumps({"online": bridge.online(device_id)}) + "\n\n"
                yield "event: resync\ndata: {\"reason\":\"browser_connected\"}\n\n"
                while True:
                    try:
                        kind, payload = channel.get(timeout=app.config["SSE_HEARTBEAT"])
                    except queue.Empty:
                        kind, payload = "heartbeat", None
                    if db.session_user(sid) is None or not db.device_authorized(device_id, owner_id):
                        yield "event: status\ndata: {\"online\":false,\"revoked\":true}\n\n"
                        return
                    if kind == "heartbeat":
                        yield ": heartbeat\n\n"
                    else:
                        # Re-encode event data onto one SSE line. An untrusted
                        # agent cannot smuggle an additional SSE event header.
                        yield f"event: {kind}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n"
            finally:
                cleanup()

        response = Response(generate(), mimetype="text/event-stream")
        response.headers["X-Accel-Buffering"] = "no"
        response.call_on_close(cleanup)
        return response

    sock = Sock(app)

    @sock.route("/api/agent/connect")
    def agent_connect(ws):
        ws = MeteredSocket(ws, statistics)
        device_id = g.agent["id"]
        connection = None
        try:
            ws.send(json.dumps({"type": "welcome", "protocol": 1}))
            raw = ws.receive(timeout=10)
            hello = strict_json(raw) if isinstance(raw, str) else None
            if not isinstance(hello, dict) or not {"type", "protocol", "version", "platform"} <= set(hello) <= {"type", "protocol", "version", "platform", "services"} or hello.get("type") != "hello" or type(hello.get("protocol")) is not int or hello["protocol"] != 1:
                ws.close(reason=1008, message="Protocol 1 hello is required.")
                return
            for field, maximum in [("version", 64), ("platform", 32)]:
                value = hello.get(field)
                if (
                    not isinstance(value, str) or not value.strip() or len(value) > maximum
                    or any(ord(c) < 32 or ord(c) == 127 for c in value)
                ):
                    raise ValueError(f"Invalid connector {field}.")
                # SQLite cannot store malformed Unicode, and metadata must not
                # turn an otherwise bounded hello into an internal error.
                value.encode("utf-8")
            services = validate_services(hello.get("services", ["opencode"]))
            connection = AgentConnection(device_id, ws, services=services)
            bridge.attach(connection, lambda: db.refresh_agent_metadata(
                device_id, g.agent["user_id"], g.agent["token_hash"],
                hello["version"].strip(), hello["platform"].strip(),
                services=services,
            ))
            monitor = MonitorChannel(bridge, connection, hello["version"].strip(), monitoring)
            last_touch = 0
            while not connection.closed:
                if not db.device_authorized(device_id):
                    break
                timestamp = db.now()
                if timestamp - last_touch >= 5:
                    db.get_db().execute("UPDATE devices SET last_seen=? WHERE id=?", (timestamp, device_id))
                    last_touch = timestamp
                monitor.request(lambda: db.device_authorized(device_id))
                raw = ws.receive(timeout=15)
                if raw is None:
                    continue
                if not isinstance(raw, str):
                    raise ValueError("Only text protocol messages are accepted.")
                message = strict_json(raw)
                if not isinstance(message, dict):
                    raise ValueError("An object protocol message is required.")
                kind = message.get("type")
                if kind == "response":
                    if set(message) - {"type", "id", "status", "body"}:
                        raise ValueError("Unexpected response fields.")
                    connection.resolve(message)
                elif kind == "telemetry":
                    monitor.receive(message, lambda: db.device_authorized(device_id), raw_bytes=len(raw.encode("utf-8")))
                elif kind == "event":
                    if set(message) != {"type", "payload"}:
                        raise ValueError("Unexpected event fields.")
                    payload = message.get("payload")
                    if not isinstance(payload, str) or len(payload.encode("utf-8")) > MAX_EVENT:
                        raise ValueError("Event payload is invalid or too large.")
                    document = strict_json(payload)
                    if not isinstance(document, dict):
                        raise ValueError("OpenCode events must be JSON objects.")
                    bridge.publish(device_id, "opencode", document)
                elif kind == "heartbeat":
                    if set(message) != {"type"}:
                        raise ValueError("Unexpected heartbeat fields.")
                    continue
                else:
                    raise ValueError("Unsupported protocol message.")
        except (ValueError, RecursionError, BridgeError):
            try:
                ws.close(reason=1008, message="Invalid protocol message or revoked access.")
            except Exception:
                pass
        finally:
            if connection is not None:
                bridge.detach(connection)

    @app.cli.command("create-admin")
    @click.option("--username", prompt=True, help="Administrator username (3–64 ASCII characters).")
    def create_admin(username):
        """Create an administrator without putting a password in shell history."""
        password = getpass.getpass("Password: ")
        confirmation = getpass.getpass("Repeat password: ")
        try:
            matches = hmac.compare_digest(password.encode("utf-8"), confirmation.encode("utf-8"))
        except UnicodeEncodeError as exc:
            raise click.ClickException("Passwords must contain valid Unicode characters.") from exc
        if not matches:
            raise click.ClickException("Passwords do not match.")
        try:
            user = db.create_user(username, password, True)
        except (ValueError, *db.INTEGRITY_ERRORS) as exc:
            raise click.ClickException("Username already exists." if isinstance(exc, db.INTEGRITY_ERRORS) else str(exc)) from exc
        db.audit("user.bootstrap_admin", user["id"], user["id"])
        click.echo(f"Created administrator {user['username']}.")

    @app.cli.command("reset-mfa")
    @click.argument("username")
    @click.option("--yes", is_flag=True, help="Skip the confirmation prompt.")
    def reset_mfa(username, yes):
        """Remove all second factors so an account can enroll again.

        This is the only recovery path when both the authenticator and the
        backup codes are lost.  It requires local access to the server.
        """
        user = db.get_db().execute("SELECT id,username FROM users WHERE username=?", (username,)).fetchone()
        if user is None:
            raise click.ClickException("Unknown account.")
        if not yes and not click.confirm(
            f"Remove passkeys and the authenticator for {user['username']}?", default=False,
        ):
            raise click.Abort()
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM user_totp WHERE user_id=?", (user["id"],))
            connection.execute("DELETE FROM totp_backup_codes WHERE user_id=?", (user["id"],))
            connection.execute("DELETE FROM webauthn_credentials WHERE user_id=?", (user["id"],))
            connection.execute("UPDATE users SET mfa_enrolled_at=NULL WHERE id=?", (user["id"],))
            connection.execute("DELETE FROM auth_sessions WHERE user_id=?", (user["id"],))
            db.audit("mfa.reset", user["id"], user["id"])
        click.echo(f"Second factors cleared for {user['username']}. The next sign-in must enroll again.")

    @app.cli.command("init-db")
    def init_db():
        """Ensure the database schema exists; existing records are preserved."""
        db.initialize()
        click.echo("Database is ready.")

    return app
