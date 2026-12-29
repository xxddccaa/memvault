from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db import get_db
from app.deps import get_app_settings, get_current_user
from app.exceptions import ConflictError, NotFoundError
from app.models import ApiToken, User, new_token_id
from app.schemas import (
    TokenCreateRequest,
    TokenCreateResponse,
    TokenItem,
    TokenListResponse,
    TokenRevealResponse,
    TokenSingleResponse,
)
from app.security import decrypt_api_token, encrypt_api_token, generate_api_token

router = APIRouter(prefix="/api/v1/tokens", tags=["tokens"])


def serialize_token(token: ApiToken, now: datetime) -> TokenItem:
    expires_at = token.expires_at
    if expires_at is not None and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    is_expired = expires_at is not None and expires_at <= now
    return TokenItem(
        id=token.id,
        name=token.name,
        token_prefix=token.token_prefix,
        call_count=token.call_count,
        last_used_at=token.last_used_at,
        expires_at=expires_at,
        is_expired=is_expired,
        can_copy=token.token_ciphertext is not None and token.revoked_at is None,
        revoked_at=token.revoked_at,
        created_at=token.created_at,
    )


@router.get("", response_model=TokenListResponse)
async def list_tokens(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> TokenListResponse:
    now = datetime.now(UTC)
    stmt = (
        select(ApiToken)
        .where(ApiToken.user_id == user.id)
        .order_by(ApiToken.created_at.desc(), ApiToken.id.desc())
    )
    tokens = (await db.execute(stmt)).scalars().all()
    return TokenListResponse(items=[serialize_token(tok, now) for tok in tokens])


@router.post("", response_model=TokenCreateResponse, status_code=status.HTTP_201_CREATED)
async def create_token(
    payload: TokenCreateRequest,
    user: User = Depends(get_current_user),
    settings: Settings = Depends(get_app_settings),
    db: AsyncSession = Depends(get_db),
) -> TokenCreateResponse:
    now = datetime.now(UTC)
    expires_at = (
        now + timedelta(days=payload.expires_in_days)
        if payload.expires_in_days is not None
        else None
    )
    plaintext, prefix, token_hash = generate_api_token()
    token = ApiToken(
        id=new_token_id(),
        user_id=user.id,
        name=payload.name,
        token_prefix=prefix,
        token_hash=token_hash,
        token_ciphertext=encrypt_api_token(plaintext, settings.secret_key),
        expires_at=expires_at,
    )
    db.add(token)
    await db.commit()
    await db.refresh(token)
    return TokenCreateResponse(
        token=serialize_token(token, now),
        plaintext_token=plaintext,
    )


@router.get("/{token_id}/reveal", response_model=TokenRevealResponse)
async def reveal_token(
    token_id: str,
    response: Response,
    user: User = Depends(get_current_user),
    settings: Settings = Depends(get_app_settings),
    db: AsyncSession = Depends(get_db),
) -> TokenRevealResponse:
    response.headers["Cache-Control"] = "no-store"
    stmt = select(ApiToken).where(ApiToken.id == token_id, ApiToken.user_id == user.id)
    token = (await db.execute(stmt)).scalar_one_or_none()
    if token is None:
        raise NotFoundError("Token not found")
    if token.revoked_at is not None or not token.token_ciphertext:
        raise ConflictError("token_not_copyable", "Token cannot be copied")
    plaintext = decrypt_api_token(token.token_ciphertext, settings.secret_key)
    if not plaintext:
        raise ConflictError("token_not_copyable", "Token cannot be copied")
    return TokenRevealResponse(id=token.id, plaintext_token=plaintext)


@router.delete("/{token_id}", response_model=TokenSingleResponse)
async def revoke_token(
    token_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> TokenSingleResponse:
    now = datetime.now(UTC)
    stmt = select(ApiToken).where(ApiToken.id == token_id, ApiToken.user_id == user.id)
    token = (await db.execute(stmt)).scalar_one_or_none()
    if token is None:
        raise NotFoundError("Token not found")

    if token.revoked_at is None or token.token_ciphertext is not None:
        if token.revoked_at is None:
            token.revoked_at = func.now()  # type: ignore[assignment]
        token.token_ciphertext = None
        await db.commit()
        await db.refresh(token)
    return TokenSingleResponse(token=serialize_token(token, now))
