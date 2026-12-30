from __future__ import annotations

from collections.abc import AsyncIterator

from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, get_settings
from app.db import TenantContext, get_db, reset_tenant_context, set_tenant_context
from app.exceptions import ForbiddenError, UnauthorizedError
from app.models import User
from app.security import SESSION_COOKIE_NAME, verify_session_token
from app.services.embedding import EmbeddingClient, get_embedding_client


def get_app_settings() -> Settings:
    return get_settings()


def get_embed_client() -> EmbeddingClient:
    return get_embedding_client()


async def get_current_user(
    request: Request,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AsyncIterator[User]:
    cookie_token = request.cookies.get(SESSION_COOKIE_NAME)
    if not cookie_token:
        raise UnauthorizedError("Authentication required")

    verified = verify_session_token(cookie_token, settings.secret_key)
    if not verified:
        raise UnauthorizedError("Invalid or expired session")
    user_id, session_version = verified

    user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if user is None or user.status != "active" or user.session_version != session_version:
        raise UnauthorizedError("Invalid or expired session")

    ctx_token = set_tenant_context(TenantContext(user_id=user.id))
    try:
        yield user
    finally:
        reset_tenant_context(ctx_token)


async def get_admin_user(user: User = Depends(get_current_user)) -> User:
    if not user.is_admin:
        raise ForbiddenError("Administrator access required")
    return user
