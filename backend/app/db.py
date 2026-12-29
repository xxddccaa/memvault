from __future__ import annotations

from collections.abc import AsyncIterator
from contextvars import ContextVar, Token
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.pool import NullPool

from app.config import get_settings, normalize_async_database_url


class Base(DeclarativeBase):
    pass


@dataclass(frozen=True, slots=True)
class TenantContext:
    user_id: str
    token_id: str | None = None
    token_name: str | None = None


_tenant_context_var: ContextVar[TenantContext | None] = ContextVar(
    "memvault_tenant_context",
    default=None,
)


def set_tenant_context(ctx: TenantContext) -> Token[TenantContext | None]:
    return _tenant_context_var.set(ctx)


def reset_tenant_context(token: Token[TenantContext | None]) -> None:
    _tenant_context_var.reset(token)


def get_tenant_context() -> TenantContext | None:
    return _tenant_context_var.get()


def require_tenant_context() -> TenantContext:
    ctx = _tenant_context_var.get()
    if ctx is None:
        raise RuntimeError("TenantContext is missing for this operation")
    return ctx


_engine: AsyncEngine | None = None
_session_factory: async_sessionmaker[AsyncSession] | None = None
_engine_url: str | None = None


def configure_database(database_url: str | None = None, *, use_null_pool: bool = False) -> None:
    """Create or replace the module-level async engine and session factory."""
    global _engine, _session_factory, _engine_url
    target_url = normalize_async_database_url(database_url or get_settings().async_database_url)
    kwargs: dict[str, object] = {"pool_pre_ping": True}
    if use_null_pool:
        # NullPool avoids reusing asyncpg connections across pytest event loops.
        kwargs["poolclass"] = NullPool
    _engine = create_async_engine(target_url, **kwargs)
    _session_factory = async_sessionmaker(_engine, expire_on_commit=False, class_=AsyncSession)
    _engine_url = target_url


def get_engine() -> AsyncEngine:
    if _engine is None:
        configure_database()
    assert _engine is not None
    return _engine


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    if _session_factory is None:
        configure_database()
    assert _session_factory is not None
    return _session_factory


async def dispose_database() -> None:
    global _engine, _session_factory, _engine_url
    if _engine is not None:
        await _engine.dispose()
    _engine = None
    _session_factory = None
    _engine_url = None


async def get_db() -> AsyncIterator[AsyncSession]:
    session_factory = get_session_factory()
    async with session_factory() as session:
        yield session
