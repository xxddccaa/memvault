from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.deps import get_current_user, get_embed_client
from app.models import User
from app.schemas import RecallDebugRequest, RecallDebugResponse
from app.services import audit_service, memory_service
from app.services.embedding import EmbeddingClient

router = APIRouter(prefix="/api/v1/recall", tags=["recall"])


@router.post("/debug", response_model=RecallDebugResponse)
async def recall_debug(
    payload: RecallDebugRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> RecallDebugResponse:
    result = await memory_service.hybrid_recall(
        db,
        user_id=user.id,
        embed_client=embed_client,
        query=payload.query,
        scope=payload.scope,
        include_global=payload.include_global,
        category=payload.category,
        tags=payload.tags,
        strict_tags=payload.strict_tags,
        limit=payload.limit,
        full_content_limit=payload.full_content_limit,
    )
    await audit_service.record_audit_event(
        user_id=user.id,
        source="web",
        tool_name="recall_memories",
        scope=payload.scope,
        query_text=payload.query or None,
        hit_count=len(result.items),
        latency_ms=result.latency_ms,
        status="ok",
        session=db,
    )
    return RecallDebugResponse(
        embedding_used=result.embedding_used,
        latency_ms=result.latency_ms,
        results=memory_service.recall_result_to_debug_items(result),
        mcp_preview_payload=result.mcp_payload,
    )
