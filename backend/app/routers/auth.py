from __future__ import annotations

import ipaddress
import math
import time
from collections import deque
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db import get_db
from app.deps import get_app_settings, get_current_user
from app.exceptions import ConflictError, ForbiddenError, MemVaultError, UnauthorizedError
from app.models import InviteCode, User, new_user_id
from app.schemas import (
    AuthConfigOut,
    AuthRegisterResponse,
    AuthUserResponse,
    ChangePasswordRequest,
    LoginRequest,
    RegisterRequest,
    UserOut,
)
from app.security import (
    SESSION_COOKIE_NAME,
    SESSION_MAX_AGE_SECONDS,
    constant_time_equals,
    create_session_token,
    hash_invite_code,
    hash_password,
    verify_password,
)

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])

_RATE_LIMIT_WINDOW_SECONDS = 60.0


class _SlidingWindowRateLimiter:
    def __init__(self, window_seconds: float = _RATE_LIMIT_WINDOW_SECONDS) -> None:
        self._window = window_seconds
        self._buckets: dict[str, deque[float]] = {}

    def check_and_record(self, key: str, limit: int) -> int | None:
        """Return Retry-After seconds when over limit; otherwise record attempt and return None."""
        if limit <= 0:
            return None
        now = time.monotonic()
        cutoff = now - self._window
        if len(self._buckets) > 1024:
            stale_keys = [k for k, dq in self._buckets.items() if not dq or dq[-1] <= cutoff]
            for k in stale_keys:
                del self._buckets[k]
        bucket = self._buckets.get(key)
        if bucket is None:
            bucket = deque()
            self._buckets[key] = bucket
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            return max(1, math.ceil(self._window - (now - bucket[0])))
        bucket.append(now)
        return None


IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network


def _parse_ip(raw: str) -> IPAddress | None:
    try:
        addr = ipaddress.ip_address(raw.strip())
    except ValueError:
        return None
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return addr


def _is_trusted_proxy(addr: IPAddress, networks: tuple[IPNetwork, ...]) -> bool:
    return any(addr.version == net.version and addr in net for net in networks)


def _client_ip(request: Request, settings: Settings) -> str:
    # Uvicorn runs with --no-proxy-headers so request.client.host stays the immediate TCP peer
    # and MEMVAULT_TRUSTED_PROXIES is the single source of truth for X-Forwarded-For handling.
    peer_host = request.client.host if request.client and request.client.host else ""
    if not peer_host:
        return "unknown"
    trusted_networks = settings.trusted_proxy_networks
    peer_ip = _parse_ip(peer_host)
    if not trusted_networks or peer_ip is None or not _is_trusted_proxy(peer_ip, trusted_networks):
        return str(peer_ip) if peer_ip is not None else peer_host

    xff_values = request.headers.getlist("x-forwarded-for")
    if not xff_values:
        return str(peer_ip)

    # Walk right-to-left so client-supplied leftmost entries cannot spoof the rate-limit key.
    hops = [part.strip() for header in xff_values for part in header.split(",") if part.strip()]
    current_ip: IPAddress = peer_ip
    for hop in reversed(hops):
        hop_ip = _parse_ip(hop)
        if hop_ip is None:
            return str(current_ip)
        current_ip = hop_ip
        if not _is_trusted_proxy(hop_ip, trusted_networks):
            return str(hop_ip)
    return str(current_ip)


def _enforce_auth_rate_limit(request: Request, settings: Settings) -> None:
    if settings.auth_rate_limit_per_min <= 0:
        return
    limiter: _SlidingWindowRateLimiter | None = getattr(
        request.app.state, "auth_rate_limiter", None
    )
    if limiter is None:
        limiter = _SlidingWindowRateLimiter()
        request.app.state.auth_rate_limiter = limiter
    retry_after = limiter.check_and_record(
        _client_ip(request, settings), settings.auth_rate_limit_per_min
    )
    if retry_after is not None:
        raise MemVaultError(
            "rate_limited",
            "Too many authentication attempts, please try again later",
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            headers={"Retry-After": str(retry_after)},
        )


def _set_session_cookie(
    response: Response,
    user_id: str,
    session_version: int,
    settings: Settings,
) -> None:
    token = create_session_token(user_id, settings.secret_key, session_version=session_version)
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_MAX_AGE_SECONDS,
        httponly=True,
        samesite="lax",
        path="/",
        secure=settings.cookie_secure,
    )


@router.get("/config", response_model=AuthConfigOut)
async def get_auth_config(
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthConfigOut:
    user_count = int((await db.execute(select(func.count(User.id)))).scalar_one())
    has_users = user_count > 0
    return AuthConfigOut(
        registration_enabled=True,
        has_users=has_users,
        invite_required=has_users,
        approval_required=has_users,
        public_url=settings.public_url,
    )


@router.post("/register", response_model=AuthRegisterResponse, status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthRegisterResponse:
    _enforce_auth_rate_limit(request, settings)
    # Serialize registration checks so concurrent bootstrap calls cannot both claim admin
    # and concurrent invite redemptions cannot race past max_uses.
    await db.execute(text("SELECT pg_advisory_xact_lock(742091)"))

    user_count = int((await db.execute(select(func.count(User.id)))).scalar_one())
    is_bootstrap = user_count == 0
    invite: InviteCode | None = None

    if not is_bootstrap:
        if not payload.invite_code:
            raise ForbiddenError("Registration requires a valid invite code")

        code_digest = hash_invite_code(payload.invite_code)
        invite = (
            await db.execute(
                select(InviteCode)
                .where(InviteCode.code_hash == code_digest)
                .with_for_update()
            )
        ).scalar_one_or_none()

        now = datetime.now(UTC)
        invite_expires = invite.expires_at if invite is not None else None
        if invite_expires is not None and invite_expires.tzinfo is None:
            invite_expires = invite_expires.replace(tzinfo=UTC)

        if (
            invite is None
            or not constant_time_equals(invite.code_hash, code_digest)
            or invite.revoked_at is not None
            or (invite_expires is not None and invite_expires <= now)
            or invite.used_count >= invite.max_uses
        ):
            raise ForbiddenError("Invalid, expired, or exhausted invite code")

    existing = (
        await db.execute(select(User.id).where(User.username == payload.username))
    ).scalar_one_or_none()
    if existing is not None:
        raise ConflictError("username_exists", "Username already exists")

    user = User(
        id=new_user_id(),
        username=payload.username,
        password_hash=hash_password(payload.password),
        is_admin=is_bootstrap,
        status="active" if is_bootstrap else "pending",
        invited_by_code_id=invite.id if invite is not None else None,
    )
    if invite is not None:
        invite.used_count += 1
    db.add(user)
    await db.commit()
    await db.refresh(user)

    if is_bootstrap:
        _set_session_cookie(response, user.id, user.session_version, settings)
    return AuthRegisterResponse(
        user=UserOut.model_validate(user),
        pending_approval=not is_bootstrap,
    )


@router.post("/login", response_model=AuthUserResponse)
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthUserResponse:
    _enforce_auth_rate_limit(request, settings)
    user = (
        await db.execute(select(User).where(User.username == payload.username))
    ).scalar_one_or_none()
    if user is None or not verify_password(payload.password, user.password_hash):
        raise UnauthorizedError("Invalid username or password")

    if user.status == "pending":
        raise MemVaultError(
            "account_pending",
            "Account is awaiting administrator approval",
            status_code=status.HTTP_403_FORBIDDEN,
        )
    if user.status == "disabled":
        raise MemVaultError(
            "account_disabled",
            "Account has been disabled by an administrator",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    _set_session_cookie(response, user.id, user.session_version, settings)
    return AuthUserResponse(user=UserOut.model_validate(user))


@router.post("/change-password", response_model=AuthUserResponse)
async def change_password(
    payload: ChangePasswordRequest,
    request: Request,
    response: Response,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthUserResponse:
    _enforce_auth_rate_limit(request, settings)
    if not verify_password(payload.current_password, user.password_hash):
        raise MemVaultError(
            "invalid_current_password",
            "Current password is incorrect",
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    user.password_hash = hash_password(payload.new_password)
    user.session_version += 1
    await db.commit()
    await db.refresh(user)

    # Rotate this browser's session cookie so the current device stays logged in while
    # all older sessions on other devices are immediately invalidated.
    _set_session_cookie(response, user.id, user.session_version, settings)
    return AuthUserResponse(user=UserOut.model_validate(user))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    response: Response,
    settings: Settings = Depends(get_app_settings),
) -> Response:
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    response.status_code = status.HTTP_204_NO_CONTENT
    return response


@router.get("/me", response_model=AuthUserResponse)
async def me(user: User = Depends(get_current_user)) -> AuthUserResponse:
    return AuthUserResponse(user=UserOut.model_validate(user))
