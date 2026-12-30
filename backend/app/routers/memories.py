from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Body, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.deps import get_current_user, get_embed_client
from app.exceptions import MemVaultError
from app.models import User, format_memory_ref
from app.schemas import (
    CategoryLiteral,
    MemoryArchiveRequest,
    MemoryBackupPayload,
    MemoryCreateRequest,
    MemoryCreateResponse,
    MemoryDetailResponse,
    MemoryImportRequest,
    MemoryImportResponse,
    MemoryInsightsResponse,
    MemoryListResponse,
    MemoryReembedResponse,
    MemoryRefOut,
    MemoryRevisionOut,
    MemoryRollbackRequest,
    MemorySingleResponse,
    MemoryUpdateRequest,
    MemoryUpdateResponse,
)
from app.services import memory_service
from app.services.embedding import EmbeddingClient

router = APIRouter(prefix="/api/v1/memories", tags=["memories"])


@router.get("", response_model=MemoryListResponse)
async def list_memories(
    scope: str | None = Query(default=None),
    category: CategoryLiteral | None = Query(default=None),
    tag: str | None = Query(default=None),
    memory_status: Literal["active", "superseded", "archived", "all"] = Query(
        default="active",
        alias="status",
    ),
    q: str | None = Query(default=None),
    pinned: bool | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MemoryListResponse:
    try:
        items, total = await memory_service.list_memories(
            db,
            user_id=user.id,
            scope=scope,
            category=category,
            tag=tag,
            status=memory_status,
            q=q,
            pinned=pinned,
            limit=limit,
            offset=offset,
        )
    except ValueError as exc:
        raise MemVaultError("validation_error", str(exc), status_code=422) from exc
    return MemoryListResponse(
        items=[memory_service.memory_to_item(mem) for mem in items],
        total=total,
    )


@router.post("", response_model=MemoryCreateResponse, status_code=status.HTTP_201_CREATED)
async def create_memory(
    payload: MemoryCreateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> MemoryCreateResponse:
    result = await memory_service.create_memory(
        db,
        user_id=user.id,
        scope=payload.scope,
        category=payload.category,
        title=payload.title,
        content=payload.content,
        tags=payload.tags,
        pinned=payload.pinned,
        supersedes_id=payload.supersedes_id,
        force=payload.force,
        embed_client=embed_client,
    )
    return MemoryCreateResponse(
        memory=memory_service.memory_to_item(result.memory),
        superseded_id=result.superseded_id,
        superseded_ref=result.superseded_ref,
        embedding_status=result.embedding_status,  # type: ignore[arg-type]
    )


@router.get("/export", response_model=MemoryBackupPayload)
async def export_memories(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    backup = await memory_service.export_user_memories(db, user_id=user.id)
    filename = f"memvault-backup-{datetime.now(UTC).strftime('%Y%m%d')}.json"
    return Response(
        content=backup.model_dump_json(indent=2),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/import", response_model=MemoryImportResponse)
async def import_memories(
    payload: MemoryImportRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> MemoryImportResponse:
    return await memory_service.import_user_memories(
        db,
        user_id=user.id,
        backup=payload.backup,
        conflict_mode=payload.conflict_mode,
        embed_client=embed_client,
    )


@router.post("/reembed", response_model=MemoryReembedResponse)
async def reembed_memories(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> MemoryReembedResponse:
    return await memory_service.reembed_user_memories(
        db,
        user_id=user.id,
        embed_client=embed_client,
    )


@router.get("/insights", response_model=MemoryInsightsResponse)
async def get_memory_insights(
    dormant_days: int = Query(default=30, ge=0, le=3650),
    limit: int = Query(default=15, ge=1, le=50),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MemoryInsightsResponse:
    return await memory_service.get_memory_insights(
        db,
        user_id=user.id,
        dormant_days=dormant_days,
        limit=limit,
    )


@router.get("/{memory_id}", response_model=MemoryDetailResponse)
async def get_memory(
    memory_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MemoryDetailResponse:
    mem, revisions, supersedes, superseded_by = await memory_service.get_memory_detail(
        db,
        user_id=user.id,
        memory_id=memory_id,
    )
    return MemoryDetailResponse(
        memory=memory_service.memory_to_item(mem),
        revisions=[MemoryRevisionOut.model_validate(rev) for rev in revisions],
        supersedes=[
            MemoryRefOut(
                id=item.id,
                ref=format_memory_ref(item.seq_num),
                title=item.title,
                status=item.status,  # type: ignore[arg-type]
                updated_at=item.updated_at,
            )
            for item in supersedes
        ],
        superseded_by_memory=(
            MemoryRefOut(
                id=superseded_by.id,
                ref=format_memory_ref(superseded_by.seq_num),
                title=superseded_by.title,
                status=superseded_by.status,  # type: ignore[arg-type]
                updated_at=superseded_by.updated_at,
            )
            if superseded_by is not None
            else None
        ),
    )


@router.patch("/{memory_id}", response_model=MemoryUpdateResponse)
async def update_memory(
    memory_id: str,
    payload: MemoryUpdateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> MemoryUpdateResponse:
    result = await memory_service.update_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
        embed_client=embed_client,
        scope=payload.scope,
        category=payload.category,
        title=payload.title,
        content=payload.content,
        tags=payload.tags,
        pinned=payload.pinned,
        change_note=payload.change_note,
    )
    return MemoryUpdateResponse(
        memory=memory_service.memory_to_item(result.memory),
        embedding_status=result.embedding_status,  # type: ignore[arg-type]
    )


@router.post("/{memory_id}/rollback", response_model=MemorySingleResponse)
async def rollback_memory(
    memory_id: str,
    payload: MemoryRollbackRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    embed_client: EmbeddingClient = Depends(get_embed_client),
) -> MemorySingleResponse:
    mem = await memory_service.rollback_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
        version=payload.version,
        embed_client=embed_client,
    )
    return MemorySingleResponse(memory=memory_service.memory_to_item(mem))


@router.post("/{memory_id}/archive", response_model=MemorySingleResponse)
async def archive_memory(
    memory_id: str,
    payload: MemoryArchiveRequest | None = Body(default=None),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MemorySingleResponse:
    reason = payload.reason if payload is not None else None
    mem = await memory_service.archive_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
        reason=reason,
    )
    return MemorySingleResponse(memory=memory_service.memory_to_item(mem))


@router.post("/{memory_id}/restore", response_model=MemorySingleResponse)
async def restore_memory(
    memory_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MemorySingleResponse:
    mem = await memory_service.restore_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
    )
    return MemorySingleResponse(memory=memory_service.memory_to_item(mem))


@router.delete("/{memory_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_memory(
    memory_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    await memory_service.delete_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
