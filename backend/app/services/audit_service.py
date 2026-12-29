from __future__ import annotations

from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session_factory
from app.models import ApiToken, McpAuditLog, new_audit_id


async def record_audit_event(
    *,
    user_id: str,
    source: str,
    tool_name: str,
    latency_ms: int,
    status: str,
    token_id: str | None = None,
    token_name: str | None = None,
    scope: str | None = None,
    query_text: str | None = None,
    hit_count: int | None = None,
    error_message: str | None = None,
    session: AsyncSession | None = None,
    commit: bool = True,
) -> None:
    """Persist an audit log row and increment token counters for MCP calls.

    Failures always propagate so callers can roll back associated writes or fail the call.
    """
    entry = McpAuditLog(
        id=new_audit_id(),
        user_id=user_id,
        token_id=token_id,
        token_name=token_name,
        source=source,
        tool_name=tool_name,
        scope=scope,
        query_text=query_text,
        hit_count=hit_count,
        latency_ms=max(0, int(latency_ms)),
        status=status,
        error_message=error_message[:500] if error_message else None,
    )

    async def _write(db: AsyncSession) -> None:
        db.add(entry)
        if source == "mcp" and token_id is not None:
            await db.execute(
                update(ApiToken)
                .where(ApiToken.id == token_id, ApiToken.user_id == user_id)
                .values(
                    call_count=ApiToken.call_count + 1,
                    last_used_at=func.now(),
                )
            )
        if commit:
            await db.commit()
        else:
            await db.flush()

    if session is not None:
        await _write(session)
        return

    async with get_session_factory()() as db:
        await _write(db)
