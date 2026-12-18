"""WebAuthn passkeys for the portal.

Two ceremonies are supported:

* Registration adds a discoverable platform credential to an account.  User
  verification (Face ID, Touch ID, Windows Hello or the device PIN) is
  required so the passkey can replace the password instead of merely
  decorating it.
* Authentication runs without a user name.  The browser offers only
  discoverable credentials for this relying party; the server resolves the
  account from the returned credential ID.

The relying party ID and origin are derived from the current request unless
``MCB_WEBAUTHN_RP_ID`` / ``MCB_WEBAUTHN_ORIGIN`` pin them.  A passkey is bound
to that domain: another host name or port cannot use it.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import re
from urllib.parse import urlsplit

from webauthn import (
    base64url_to_bytes,
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import (
    bytes_to_base64url,
    parse_authentication_credential_json,
    parse_registration_credential_json,
)
from webauthn.helpers.exceptions import (
    InvalidAuthenticationResponse,
    InvalidRegistrationResponse,
)
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    AuthenticatorTransport,
    PublicKeyCredentialDescriptor,
    PublicKeyCredentialType,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)


RP_NAME = "MiniCodeBridge"
CHALLENGE_TTL = 300
HOST_PATTERN = re.compile(r"^(?=.{1,253}$)(?!-)[A-Za-z0-9.-]+(?<!-)$")
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


class PasskeyError(ValueError):
    """A ceremony or configuration failed; the text is safe to display."""


def rp_id_for(configured: str | None, host: str) -> str:
    """Return the relying party ID, rejecting ports, schemes and IP literals.

    ``localhost`` is the one allowed non-domain name because browsers treat it
    as a secure context for development and automated tests.
    """
    value = (configured or (host or "").rsplit(":", 1)[0]).strip().rstrip(".")
    # Browsers only accept domain names as relying party IDs; ``localhost`` is
    # the documented development exception.  Raw IP addresses are rejected.
    if value == "localhost":
        return value
    if not HOST_PATTERN.fullmatch(value) or value.replace(".", "").isdigit():
        raise PasskeyError("Passkeys are not available for this host name.")
    if "." not in value:
        raise PasskeyError("Passkeys are not available for this host name.")
    return value


def origin_for(configured: str | None, host_url: str) -> str:
    """Return the expected browser origin without a path or trailing slash."""
    value = (configured or host_url or "").rstrip("/")
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"https", "http"} or not parsed.netloc
        or parsed.path or parsed.query or parsed.fragment or parsed.username
        or parsed.password
    ):
        raise PasskeyError("Passkeys need a plain HTTPS origin.")
    if parsed.scheme != "https" and parsed.hostname not in LOOPBACK_HOSTS:
        raise PasskeyError("Passkeys need HTTPS.")
    return value


def user_handle(user_id: str) -> bytes:
    """Return a stable, opaque WebAuthn user handle for an account."""
    return hashlib.sha256(("minicodebridge-user:" + str(user_id)).encode("utf-8")).digest()


def challenge_state(kind: str, challenge: bytes, user_id: str | None = None) -> dict:
    """Build the signed-session entry for one pending ceremony."""
    state = {"kind": kind, "challenge": bytes_to_base64url(challenge)}
    if user_id is not None:
        state["user"] = user_id
    return state


def challenge_value(state) -> bytes | None:
    """Return the stored challenge bytes, or ``None`` for malformed state."""
    if not isinstance(state, dict):
        return None
    value = state.get("challenge")
    if not isinstance(value, str) or not 20 <= len(value) <= 200:
        return None
    try:
        return base64url_to_bytes(value)
    except (ValueError, binascii.Error, TypeError):
        return None


def _transports(values) -> list[AuthenticatorTransport]:
    known = {item.value: item for item in AuthenticatorTransport}
    result = []
    if isinstance(values, str):
        values = [part for part in values.split(",") if part]
    if not isinstance(values, (list, tuple)):
        return result
    for value in values:
        transport = known.get(value) if isinstance(value, str) else None
        if transport is not None:
            result.append(transport)
    return result


def descriptor(credential_id: str, transports="") -> PublicKeyCredentialDescriptor:
    return PublicKeyCredentialDescriptor(
        type=PublicKeyCredentialType.PUBLIC_KEY,
        id=base64url_to_bytes(credential_id),
        transports=_transports(transports) or None,
    )


def registration_options(rp_id: str, user, existing: list) -> tuple[str, bytes]:
    """Return the browser options JSON and the raw challenge."""
    descriptors = []
    for row in existing:
        try:
            descriptors.append(descriptor(row["credential_id"], row["transports"]))
        except (ValueError, binascii.Error):
            continue
    options = generate_registration_options(
        rp_id=rp_id,
        rp_name=RP_NAME,
        user_id=user_handle(user["id"]),
        user_name=user["username"],
        user_display_name=user["username"],
        # Discoverable storage is mandatory because sign-in starts without a
        # user name.  Platform authenticators implement this as a passkey.
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.REQUIRED,
            user_verification=UserVerificationRequirement.REQUIRED,
        ),
        exclude_credentials=descriptors,
    )
    return options_to_json(options), options.challenge


def authentication_options(rp_id: str) -> tuple[str, bytes]:
    """Return usernameless request options; no allowed credentials are sent."""
    options = generate_authentication_options(
        rp_id=rp_id,
        allow_credentials=[],
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    return options_to_json(options), options.challenge


def parse_assertion(credential) -> object:
    try:
        return parse_authentication_credential_json(credential)
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        raise PasskeyError("The passkey could not be read.") from exc


def verify_registration(credential, challenge: bytes, rp_id: str, origin: str):
    """Validate one attestation and return the verified credential."""
    if isinstance(credential, (str, bytes)) or not isinstance(credential, dict):
        raise PasskeyError("The passkey could not be read.")
    try:
        parsed = parse_registration_credential_json(credential)
        return verify_registration_response(
            credential=parsed,
            expected_challenge=challenge,
            expected_rp_id=rp_id,
            expected_origin=origin,
            require_user_presence=True,
            require_user_verification=True,
        )
    except (InvalidRegistrationResponse, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise PasskeyError("The passkey could not be verified. Please try again.") from exc


def verify_authentication(credential, challenge: bytes, rp_id: str, origin: str,
                          public_key: str, sign_count: int):
    """Validate one assertion against a stored public key."""
    try:
        stored_key = base64url_to_bytes(public_key)
    except (ValueError, binascii.Error, TypeError) as exc:
        raise PasskeyError("The stored passkey is invalid.") from exc
    try:
        return verify_authentication_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=rp_id,
            expected_origin=origin,
            credential_public_key=stored_key,
            credential_current_sign_count=int(sign_count or 0),
            require_user_verification=True,
        )
    except (InvalidAuthenticationResponse, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise PasskeyError("The passkey could not be verified. Please try again.") from exc


def public_key_text(credential) -> str:
    """Store the COSE key as unpadded base64url text."""
    return base64.urlsafe_b64encode(credential).rstrip(b"=").decode("ascii")


def credential_id_text(raw_id: bytes) -> str:
    """Store the credential ID in the same encoding the browser reports."""
    return bytes_to_base64url(raw_id)
