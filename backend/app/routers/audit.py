from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.deps import get_current_user
from app.models import McpAuditLog, User
from app.schemas import AuditListResponse, AuditLogItem

router = APIRouter(prefix="/api/v1/audit", tags=["audit"])


@router.get("", response_model=AuditListResponse)
async def list_audit_logs(
    tool_name: str | None = Query(default=None),
    only_zero_hits: bool = Query(default=False),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> AuditListResponse:
    filters = [McpAuditLog.user_id == user.id]
    if tool_name and tool_name.strip():
        filters.append(McpAuditLog.tool_name == tool_name.strip())
    if only_zero_hits:
        filters.append(McpAuditLog.hit_count == 0)

    total = int((await db.execute(select(func.count(McpAuditLog.id)).where(*filters))).scalar_one())
    stmt = (
        select(McpAuditLog)
        .where(*filters)
        .order_by(McpAuditLog.created_at.desc(), McpAuditLog.id.desc())
        .limit(limit)
        .offset(offset)
    )
    items = (await db.execute(stmt)).scalars().all()
    return AuditListResponse(
        items=[AuditLogItem.model_validate(item) for item in items],
        total=total,
    )
