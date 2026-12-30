from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from cryptography.fernet import Fernet, InvalidToken
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

SESSION_COOKIE_NAME = "mv_session"
SESSION_MAX_AGE_SECONDS = 14 * 24 * 3600
_SESSION_SALT = "memvault-session-v1"
_TOKEN_ENC_DOMAIN = "memvault-token-enc-v1:"
_INVITE_ENC_DOMAIN = "memvault-invite-enc-v1:"
_INVITE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

_password_hasher = PasswordHasher()


def hash_password(password: str) -> str:
    return _password_hasher.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return _password_hasher.verify(password_hash, password)
    except (VerifyMismatchError, InvalidHashError, VerificationError):
        return False


def _session_serializer(secret_key: str) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(
        secret_key,
        salt=_SESSION_SALT,
        signer_kwargs={"digest_method": hashlib.sha256},
    )


def create_session_token(user_id: str, secret_key: str) -> str:
    return _session_serializer(secret_key).dumps({"uid": user_id})


def verify_session_token(token: str, secret_key: str) -> str | None:
    if not token:
        return None
    try:
        data = _session_serializer(secret_key).loads(token, max_age=SESSION_MAX_AGE_SECONDS)
    except (BadSignature, SignatureExpired):
        return None
    if isinstance(data, dict) and isinstance(data.get("uid"), str) and data["uid"]:
        return data["uid"]
    return None


def generate_api_token() -> tuple[str, str, str]:
    """Return (plaintext_token, display_prefix, sha256_hash)."""
    prefix_hex = secrets.token_hex(4)
    # 24 random bytes encode to exactly 32 URL-safe base64 characters without padding.
    secret_part = secrets.token_urlsafe(24)
    plaintext = f"mv_{prefix_hex}_{secret_part}"
    display_prefix = f"mv_{prefix_hex}"
    return plaintext, display_prefix, hash_api_token(plaintext)


def hash_api_token(plaintext: str) -> str:
    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()


def _token_fernet(secret_key: str) -> Fernet:
    digest = hashlib.sha256(f"{_TOKEN_ENC_DOMAIN}{secret_key}".encode()).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_api_token(plaintext: str, secret_key: str) -> str:
    return _token_fernet(secret_key).encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_api_token(ciphertext: str, secret_key: str) -> str | None:
    if not ciphertext:
        return None
    try:
        return _token_fernet(secret_key).decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeEncodeError, UnicodeDecodeError, ValueError):
        return None


def constant_time_equals(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def normalize_invite_code(raw: str) -> str:
    return raw.strip().upper()


def generate_invite_code() -> tuple[str, str, str]:
    """Return (plaintext_code, display_prefix, sha256_hash)."""
    groups = ["".join(secrets.choice(_INVITE_ALPHABET) for _ in range(4)) for _ in range(4)]
    plaintext = f"MV-{'-'.join(groups)}"
    display_prefix = f"MV-{groups[0]}"
    return plaintext, display_prefix, hash_invite_code(plaintext)


def hash_invite_code(code: str) -> str:
    normalized = normalize_invite_code(code)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _invite_fernet(secret_key: str) -> Fernet:
    digest = hashlib.sha256(f"{_INVITE_ENC_DOMAIN}{secret_key}".encode()).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_invite_code(plaintext: str, secret_key: str) -> str:
    return _invite_fernet(secret_key).encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_invite_code(ciphertext: str, secret_key: str) -> str | None:
    if not ciphertext:
        return None
    try:
        return _invite_fernet(secret_key).decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeEncodeError, UnicodeDecodeError, ValueError):
        return None
