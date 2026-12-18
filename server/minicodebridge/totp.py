"""Time-based one-time passwords and backup codes.

The token algorithm follows RFC 6238 with the RFC 4226 defaults that
authenticator applications expect: HMAC-SHA1, six digits, thirty-second
steps.  Only the Python standard library is used for the token arithmetic.

Enrollment secrets are sealed with AES-GCM under a key derived from the
portal's existing ``MCB_SECRET_KEY``.  A leaked database copy therefore does
not immediately allow minting codes; a lost key is recovered through the
local ``reset-mfa`` command, which cannot be reached over HTTP.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import struct
import time

STEP = 30
DIGITS = 6
# One step of clock drift is tolerated in each direction.  Larger windows
# weaken the second factor more than they help with typical clock skew.
WINDOW = 1
BACKUP_COUNT = 10
BACKUP_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"  # Crockford: no I, L, O, U
BACKUP_HASH_PREFIX = "mfa-backup:"
SEAL_PREFIX = "v1."
SEAL_CONTEXT = b"minicodebridge-totp-v1"
SECRET_BYTES = 20


def new_secret() -> str:
    """Return a fresh 160-bit secret in unpadded base32, as apps expect."""
    return base64.b32encode(secrets.token_bytes(SECRET_BYTES)).decode("ascii").rstrip("=")


def normalize_secret(value: str) -> str:
    """Validate and normalize a base32 secret typed or pasted by a user."""
    if not isinstance(value, str):
        raise ValueError("The authenticator secret is invalid.")
    compact = "".join(value.split()).replace("-", "").upper().rstrip("=")
    if len(compact) < 16 or len(compact) > 128:
        raise ValueError("The authenticator secret is invalid.")
    padded = compact + "=" * ((8 - len(compact) % 8) % 8)
    try:
        raw = base64.b32decode(padded, casefold=True)
    except (ValueError, TypeError) as exc:
        raise ValueError("The authenticator secret is invalid.") from exc
    if len(raw) < 10:
        raise ValueError("The authenticator secret is invalid.")
    return compact


def counter(at: float | None = None) -> int:
    return int((time.time() if at is None else at) // STEP)


def hotp(secret: str, value: int, digits: int = DIGITS) -> str:
    """RFC 4226 HOTP for one counter value."""
    if value < 0:
        raise ValueError("The counter must not be negative.")
    compact = normalize_secret(secret)
    key = base64.b32decode(compact + "=" * ((8 - len(compact) % 8) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", value), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    truncated = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(truncated % (10 ** digits)).zfill(digits)


def normalize_code(value: str) -> str:
    if not isinstance(value, str):
        return ""
    return "".join(value.split()).replace("-", "").replace(" ", "")


def matching_step(secret: str, code: str, *, at: float | None = None, last_step: int = 0) -> int | None:
    """Return the accepted time step, or ``None``.

    Steps at or below ``last_step`` are rejected, which prevents replaying a
    code after its window passed.  Reuse inside the current thirty-second
    window cannot be distinguished and remains bounded by login throttling.
    """
    token = normalize_code(code)
    if len(token) != DIGITS or not token.isdigit():
        return None
    current = counter(at)
    for offset in range(-WINDOW, WINDOW + 1):
        step = current + offset
        if step < last_step:
            continue
        try:
            expected = hotp(secret, step)
        except ValueError:
            return None
        if hmac.compare_digest(expected, token):
            return step
    return None


def new_backup_codes(count: int = BACKUP_COUNT) -> list[str]:
    codes = []
    for _ in range(count):
        raw = "".join(secrets.choice(BACKUP_ALPHABET) for _ in range(10))
        codes.append(raw[:5] + "-" + raw[5:])
    return codes


def normalize_backup_code(value: str) -> str:
    if not isinstance(value, str):
        return ""
    compact = "".join(character for character in value.upper() if character.isalnum())
    # Common transcriptions of Crockford's alphabet.
    compact = compact.replace("I", "1").replace("L", "1").replace("O", "0").replace("U", "V")
    if len(compact) != 10 or any(character not in BACKUP_ALPHABET for character in compact):
        return ""
    return compact


def backup_code_hash(value: str) -> str:
    normalized = normalize_backup_code(value)
    if not normalized:
        raise ValueError("The backup code is invalid.")
    return hashlib.sha256((BACKUP_HASH_PREFIX + normalized).encode("ascii")).hexdigest()


def provisioning_uri(secret: str, account: str, issuer: str = "MiniCodeBridge") -> str:
    """Build the otpauth:// URI understood by authenticator applications."""
    label = issuer + ":" + account
    return (
        "otpauth://totp/" + _quote(label)
        + "?secret=" + normalize_secret(secret)
        + "&issuer=" + _quote(issuer)
        + "&algorithm=SHA1&digits=" + str(DIGITS) + "&period=" + str(STEP)
    )


def qr_data_uri(value: str) -> str:
    """Return an inline SVG QR code as a data URI.

    The image is generated locally, so enrollment never contacts a QR service
    and the content security policy keeps ``img-src 'self' data:`` sufficient.
    """
    import segno

    svg = segno.make(value, error="m").svg_inline(
        scale=4, border=2, dark="#000000", light="#ffffff",
    )
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")


def _quote(value: str) -> str:
    from urllib.parse import quote

    return quote(value, safe="")


def _seal_key(material: str) -> bytes:
    if not isinstance(material, str) or len(material.encode("utf-8")) < 32:
        raise ValueError("A persistent server secret is required to protect authenticator secrets.")
    return hashlib.sha256(SEAL_CONTEXT + b"\x00" + material.encode("utf-8")).digest()


def seal(secret: str, material: str) -> str:
    """Encrypt an enrollment secret for storage (AES-256-GCM)."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    nonce = secrets.token_bytes(12)
    ciphertext = AESGCM(_seal_key(material)).encrypt(
        nonce, normalize_secret(secret).encode("ascii"), SEAL_CONTEXT,
    )
    return SEAL_PREFIX + base64.urlsafe_b64encode(nonce + ciphertext).decode("ascii")


def open_sealed(value: str, material: str) -> str:
    """Decrypt a stored enrollment secret, raising ``ValueError`` on mismatch."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if not isinstance(value, str) or not value.startswith(SEAL_PREFIX):
        raise ValueError("The stored authenticator secret is invalid.")
    try:
        payload = base64.urlsafe_b64decode(value[len(SEAL_PREFIX):].encode("ascii"))
        nonce, ciphertext = payload[:12], payload[12:]
        plaintext = AESGCM(_seal_key(material)).decrypt(nonce, ciphertext, SEAL_CONTEXT)
    except Exception as exc:  # cryptography raises its own InvalidTag type
        raise ValueError("The stored authenticator secret cannot be opened with this server key.") from exc
    return normalize_secret(plaintext.decode("ascii"))
