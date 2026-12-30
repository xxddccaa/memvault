from __future__ import annotations

import math
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import Float, String, case, cast, func, null, or_, select, text, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from app.exceptions import ConflictError, DuplicateSuspectedError, MemVaultError, NotFoundError
from app.models import (
    McpAuditLog,
    Memory,
    MemoryRevision,
    User,
    format_memory_ref,
    new_memory_id,
    new_revision_id,
    parse_short_ref,
)
from app.schemas import (
    MAX_IMPORT_ITEMS,
    CategoryStat,
    MemoryBackupPayload,
    MemoryExportItem,
    MemoryExportRevision,
    MemoryImportResponse,
    MemoryInsightItem,
    MemoryInsightsResponse,
    MemoryInsightsSummary,
    MemoryItem,
    MemoryReembedResponse,
    PinnedMemorySummary,
    RecallDebugResult,
    RecallScores,
    ScopeStat,
    StatusCounts,
    TagStat,
    TaxonomyResponse,
    ZeroHitGapItem,
    normalize_scope,
    normalize_tags,
)
from app.services.embedding import EmbeddingClient, build_embedding_text

DUPLICATE_SIMILARITY_THRESHOLD = 0.88
RRF_K = 60
# Python str.strip() Unicode whitespace set so SQL btrim matches legacy audit rows.
_UNICODE_WHITESPACE = (
    "\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


@dataclass(slots=True)
class CreateMemoryResult:
    memory: Memory
    superseded_id: str | None
    superseded_ref: str | None
    embedding_status: str


@dataclass(slots=True)
class UpdateMemoryResult:
    memory: Memory
    version: int
    embedding_status: str


@dataclass(slots=True)
class RecallItemScored:
    rank: int
    memory: Memory
    content_included: bool
    scores: RecallScores
    has_embedding: bool = False


@dataclass(slots=True)
class RecallResult:
    embedding_used: bool
    latency_ms: int
    items: list[RecallItemScored]
    mcp_payload: dict[str, Any]


def escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _memory_ref_filter(user_id: str, identifier: str) -> tuple[Any, ...]:
    cleaned = identifier.strip()
    seq_num = parse_short_ref(cleaned)
    if seq_num is not None:
        return (Memory.user_id == user_id, Memory.seq_num == seq_num)
    return (Memory.user_id == user_id, Memory.id == cleaned)


async def _allocate_next_memory_seq(db: AsyncSession, user_id: str) -> int:
    stmt = (
        update(User)
        .where(User.id == user_id)
        .values(next_memory_seq=User.next_memory_seq + 1)
        .returning(User.next_memory_seq - 1)
    )
    seq_num = (await db.execute(stmt)).scalar_one()
    return int(seq_num)


async def _acquire_user_write_lock(db: AsyncSession, user_id: str) -> None:
    # Serialize per-user duplicate checks and imports in transaction scope
    # without holding DB locks across outbound embedding I/O.
    await db.execute(
        text("SELECT pg_advisory_xact_lock(742092, hashtext(:user_id))"),
        {"user_id": user_id},
    )


def memory_to_item(mem: Memory, *, has_embedding: bool | None = None) -> MemoryItem:
    return MemoryItem(
        id=mem.id,
        ref=format_memory_ref(mem.seq_num),
        scope=mem.scope,
        category=mem.category,  # type: ignore[arg-type]
        title=mem.title,
        content=mem.content,
        tags=list(mem.tags or []),
        pinned=bool(mem.pinned),
        status=mem.status,  # type: ignore[arg-type]
        superseded_by=mem.superseded_by,
        archive_reason=mem.archive_reason,
        has_embedding=has_embedding if has_embedding is not None else (mem.embedding is not None),
        embedding_model=mem.embedding_model,
        recall_count=int(mem.recall_count or 0),
        last_recalled_at=mem.last_recalled_at,
        created_at=mem.created_at,
        updated_at=mem.updated_at,
    )


def _memory_to_insight_item(mem: Memory) -> MemoryInsightItem:
    return MemoryInsightItem(
        id=mem.id,
        ref=format_memory_ref(mem.seq_num),
        scope=mem.scope,
        category=mem.category,  # type: ignore[arg-type]
        title=mem.title,
        tags=list(mem.tags or []),
        pinned=bool(mem.pinned),
        recall_count=int(mem.recall_count or 0),
        last_recalled_at=mem.last_recalled_at,
        created_at=mem.created_at,
        updated_at=mem.updated_at,
    )


async def record_memory_recalls(
    db: AsyncSession,
    *,
    user_id: str,
    memory_ids: list[str],
    commit: bool = True,
) -> None:
    unique_ids = list(dict.fromkeys(mid for mid in memory_ids if mid))
    if not unique_ids:
        return
    # Update recall telemetry without touching updated_at so edit recency stays accurate.
    await db.execute(
        update(Memory)
        .where(Memory.user_id == user_id, Memory.id.in_(unique_ids))
        .values(
            recall_count=Memory.recall_count + 1,
            last_recalled_at=func.now(),
        )
    )
    if commit:
        await db.commit()


async def get_memory_insights(
    db: AsyncSession,
    *,
    user_id: str,
    dormant_days: int = 30,
    limit: int = 15,
) -> MemoryInsightsResponse:
    summary_row = (
        await db.execute(
            select(
                func.count(Memory.id).filter(Memory.status == "active"),
                func.count(Memory.id).filter(Memory.status == "active", Memory.recall_count > 0),
                func.count(Memory.id).filter(Memory.status == "active", Memory.recall_count == 0),
                func.coalesce(func.sum(Memory.recall_count), 0),
            ).where(Memory.user_id == user_id)
        )
    ).one()

    top_rows = (
        await db.execute(
            select(Memory)
            .options(defer(Memory.embedding), defer(Memory.content))
            .where(
                Memory.user_id == user_id,
                Memory.status == "active",
                Memory.recall_count > 0,
            )
            .order_by(
                Memory.recall_count.desc(),
                Memory.last_recalled_at.desc().nulls_last(),
                Memory.updated_at.desc(),
                Memory.id.asc(),
            )
            .limit(limit)
        )
    ).scalars().all()

    trimmed_q = func.btrim(McpAuditLog.query_text, _UNICODE_WHITESPACE)
    norm_q = func.lower(trimmed_q)
    last_miss_at = func.max(McpAuditLog.created_at).filter(McpAuditLog.hit_count == 0)
    last_hit_at = func.max(McpAuditLog.created_at).filter(McpAuditLog.hit_count > 0)
    gap_base = (
        select(
            norm_q.label("norm_q"),
            McpAuditLog.scope.label("scope"),
            func.max(trimmed_q).filter(McpAuditLog.hit_count == 0).label("query_text"),
            func.count(McpAuditLog.id).filter(McpAuditLog.hit_count == 0).label("miss_count"),
            last_miss_at.label("last_seen_at"),
        )
        .where(
            McpAuditLog.user_id == user_id,
            McpAuditLog.source == "mcp",
            McpAuditLog.tool_name == "recall_memories",
            McpAuditLog.status == "ok",
            McpAuditLog.hit_count.is_not(None),
            McpAuditLog.query_text.is_not(None),
            trimmed_q != "",
        )
        .group_by(norm_q, McpAuditLog.scope)
        .having(
            last_miss_at.is_not(None),
            or_(last_hit_at.is_(None), last_miss_at > last_hit_at),
        )
        .subquery()
    )

    zero_hit_query_count = int(
        (await db.execute(select(func.count()).select_from(gap_base))).scalar_one()
    )
    gap_rows = (
        await db.execute(
            select(
                gap_base.c.query_text,
                gap_base.c.scope,
                gap_base.c.miss_count,
                gap_base.c.last_seen_at,
            )
            .order_by(gap_base.c.miss_count.desc(), gap_base.c.last_seen_at.desc())
            .limit(limit)
        )
    ).all()

    dormant_stmt = (
        select(Memory)
        .options(defer(Memory.embedding), defer(Memory.content))
        .where(Memory.user_id == user_id, Memory.status == "active")
    )
    if dormant_days <= 0:
        dormant_stmt = dormant_stmt.where(Memory.recall_count == 0)
    else:
        cutoff = datetime.now(UTC) - timedelta(days=dormant_days)
        dormant_stmt = dormant_stmt.where(
            or_(
                (Memory.last_recalled_at.is_(None)) & (Memory.created_at <= cutoff),
                (Memory.last_recalled_at.is_not(None)) & (Memory.last_recalled_at <= cutoff),
            )
        )

    dormant_rows = (
        await db.execute(
            dormant_stmt.order_by(
                Memory.pinned.asc(),
                func.coalesce(Memory.last_recalled_at, Memory.created_at).asc(),
                Memory.id.asc(),
            ).limit(limit)
        )
    ).scalars().all()

    return MemoryInsightsResponse(
        dormant_days=dormant_days,
        summary=MemoryInsightsSummary(
            active_count=int(summary_row[0] or 0),
            recalled_active_count=int(summary_row[1] or 0),
            never_recalled_active_count=int(summary_row[2] or 0),
            total_recall_hits=int(summary_row[3] or 0),
            zero_hit_query_count=zero_hit_query_count,
        ),
        top_recalled=[_memory_to_insight_item(mem) for mem in top_rows],
        zero_hit_gaps=[
            ZeroHitGapItem(
                query_text=str(row[0]),
                scope=row[1],
                miss_count=int(row[2]),
                last_seen_at=row[3],
            )
            for row in gap_rows
        ],
        dormant_memories=[_memory_to_insight_item(mem) for mem in dormant_rows],
    )


async def _next_revision_version(db: AsyncSession, user_id: str, memory_id: str) -> int:
    stmt = select(func.coalesce(func.max(MemoryRevision.version), 0)).where(
        MemoryRevision.user_id == user_id,
        MemoryRevision.memory_id == memory_id,
    )
    current = (await db.execute(stmt)).scalar_one()
    return int(current) + 1


def _build_revision(mem: Memory, version: int, change_note: str | None) -> MemoryRevision:
    return MemoryRevision(
        id=new_revision_id(),
        memory_id=mem.id,
        user_id=mem.user_id,
        version=version,
        scope=mem.scope,
        category=mem.category,
        title=mem.title,
        content=mem.content,
        tags=list(mem.tags or []),
        change_note=change_note,
    )


async def _find_similar_same_scope(
    db: AsyncSession,
    *,
    user_id: str,
    scope: str,
    embedding: list[float],
    threshold: float = DUPLICATE_SIMILARITY_THRESHOLD,
    exclude_id: str | None = None,
) -> list[dict[str, Any]]:
    distance = Memory.embedding.cosine_distance(embedding)
    similarity_expr = (1.0 - distance).label("similarity")
    stmt = (
        select(Memory.id, Memory.seq_num, Memory.title, Memory.scope, similarity_expr)
        .where(
            Memory.user_id == user_id,
            Memory.scope == scope,
            Memory.status == "active",
            Memory.embedding.is_not(None),
            distance <= (1.0 - threshold + 1e-6),
        )
        .order_by(distance.asc())
        .limit(5)
    )
    if exclude_id:
        stmt = stmt.where(Memory.id != exclude_id)

    rows = (await db.execute(stmt)).all()
    similar: list[dict[str, Any]] = []
    for row in rows:
        if row.similarity is None:
            continue
        sim = float(row.similarity)
        if not math.isfinite(sim):
            continue
        if sim >= threshold:
            similar.append(
                {
                    "id": row.id,
                    "ref": format_memory_ref(row.seq_num),
                    "title": row.title,
                    "scope": row.scope,
                    "similarity": round(sim, 4),
                }
            )
    return similar


async def create_memory(
    db: AsyncSession,
    *,
    user_id: str,
    scope: str,
    category: str,
    title: str,
    content: str,
    tags: list[str],
    pinned: bool,
    supersedes_id: str | None,
    force: bool,
    embed_client: EmbeddingClient,
    commit: bool = True,
) -> CreateMemoryResult:
    cleaned_supersedes_id = supersedes_id.strip() if supersedes_id else None
    cleaned_supersedes_id = cleaned_supersedes_id or None

    if cleaned_supersedes_id:
        exists_stmt = select(Memory.id, Memory.status).where(
            *_memory_ref_filter(user_id, cleaned_supersedes_id)
        )
        existing_target = (await db.execute(exists_stmt)).one_or_none()
        if existing_target is None:
            raise NotFoundError("Memory to supersede was not found")
        if existing_target.status != "active":
            raise ConflictError("memory_not_active", "Only active memories can be superseded")
        # Release the read snapshot before the outbound embedding request.
        await db.rollback()

    embed_text = build_embedding_text(
        scope=scope,
        category=category,
        tags=tags,
        title=title,
        content=content,
    )
    embedding = await embed_client.embed_text(embed_text)

    # Lock order: per-user write lock -> target memory row lock -> users.next_memory_seq update.
    await _acquire_user_write_lock(db, user_id)

    superseded_target: Memory | None = None
    if cleaned_supersedes_id:
        target_stmt = (
            select(Memory)
            .where(*_memory_ref_filter(user_id, cleaned_supersedes_id))
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        superseded_target = (await db.execute(target_stmt)).scalar_one_or_none()
        if superseded_target is None:
            raise NotFoundError("Memory to supersede was not found")
        if superseded_target.status != "active":
            raise ConflictError("memory_not_active", "Only active memories can be superseded")

    # Explicit supersedes_id is the contract's resolution path for near-duplicates,
    # so only reject collisions when creating a fresh unrelated memory without force.
    if embedding is not None and not force and cleaned_supersedes_id is None:
        similar = await _find_similar_same_scope(
            db,
            user_id=user_id,
            scope=scope,
            embedding=embedding,
        )
        if similar:
            raise DuplicateSuspectedError(similar)

    seq_num = await _allocate_next_memory_seq(db, user_id)
    mem = Memory(
        id=new_memory_id(),
        user_id=user_id,
        seq_num=seq_num,
        scope=scope,
        category=category,
        title=title,
        content=content,
        tags=list(tags),
        embedding=embedding,
        embedding_model=embed_client.model if embedding is not None else None,
        pinned=pinned,
        status="active",
    )
    db.add(mem)
    await db.flush()

    canonical_superseded_id = superseded_target.id if superseded_target is not None else None
    superseded_ref = (
        format_memory_ref(superseded_target.seq_num) if superseded_target is not None else None
    )
    note = f"Supersedes {canonical_superseded_id}" if canonical_superseded_id else "Initial version"
    db.add(_build_revision(mem, 1, note))

    if superseded_target is not None:
        superseded_target.status = "superseded"
        superseded_target.superseded_by = mem.id
        superseded_target.updated_at = func.clock_timestamp()  # type: ignore[assignment]

    await db.flush()
    if commit:
        await db.commit()
    await db.refresh(mem)
    return CreateMemoryResult(
        memory=mem,
        superseded_id=canonical_superseded_id,
        superseded_ref=superseded_ref,
        embedding_status="ok" if embedding is not None else "deferred",
    )


async def list_memories(
    db: AsyncSession,
    *,
    user_id: str,
    scope: str | None = None,
    category: str | None = None,
    tag: str | None = None,
    status: str = "active",
    q: str | None = None,
    pinned: bool | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[Memory], int]:
    filters = [Memory.user_id == user_id]
    if scope and scope.strip():
        filters.append(Memory.scope == normalize_scope(scope))
    if category and category.strip():
        filters.append(Memory.category == category.strip())
    if tag and tag.strip():
        normalized = normalize_tags([tag])[0]
        filters.append(Memory.tags.contains([normalized]))
    if status and status != "all":
        filters.append(Memory.status == status)
    if pinned is not None:
        filters.append(Memory.pinned.is_(pinned))
    if q and q.strip():
        cleaned_q = q.strip()
        pattern = f"%{escape_like(cleaned_q)}%"
        q_clauses = [
            Memory.title.ilike(pattern, escape="\\"),
            Memory.content.ilike(pattern, escape="\\"),
            cast(func.array_to_string(Memory.tags, " "), String).ilike(pattern, escape="\\"),
        ]
        seq_match = parse_short_ref(cleaned_q)
        if seq_match is not None:
            q_clauses.append(Memory.seq_num == seq_match)
        elif cleaned_q.startswith("mem_"):
            q_clauses.append(Memory.id == cleaned_q)
        filters.append(or_(*q_clauses))

    count_stmt = select(func.count(Memory.id)).where(*filters)
    total = int((await db.execute(count_stmt)).scalar_one())

    items_stmt = (
        select(Memory)
        .where(*filters)
        .order_by(Memory.pinned.desc(), Memory.updated_at.desc(), Memory.id.asc())
        .limit(limit)
        .offset(offset)
    )
    items = list((await db.execute(items_stmt)).scalars().all())
    return items, total


async def get_memory_detail(
    db: AsyncSession,
    *,
    user_id: str,
    memory_id: str,
) -> tuple[Memory, list[MemoryRevision], list[Memory], Memory | None]:
    stmt = select(Memory).where(*_memory_ref_filter(user_id, memory_id))
    mem = (await db.execute(stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    rev_stmt = (
        select(MemoryRevision)
        .where(MemoryRevision.user_id == user_id, MemoryRevision.memory_id == mem.id)
        .order_by(MemoryRevision.version.desc())
    )
    revisions = list((await db.execute(rev_stmt)).scalars().all())

    supersedes_stmt = (
        select(Memory)
        .where(Memory.user_id == user_id, Memory.superseded_by == mem.id)
        .order_by(Memory.updated_at.desc())
    )
    supersedes = list((await db.execute(supersedes_stmt)).scalars().all())

    superseded_by_memory: Memory | None = None
    if mem.superseded_by:
        sb_stmt = select(Memory).where(Memory.user_id == user_id, Memory.id == mem.superseded_by)
        superseded_by_memory = (await db.execute(sb_stmt)).scalar_one_or_none()

    return mem, revisions, supersedes, superseded_by_memory


async def get_memories_batch(
    db: AsyncSession,
    *,
    user_id: str,
    ids: list[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    raw_tokens = [raw for raw in ids if raw and raw.strip()]
    if not raw_tokens:
        return [], []

    entries: list[tuple[str, str, int | None]] = []
    raw_id_set: set[str] = set()
    seq_num_set: set[int] = set()
    for raw in dict.fromkeys(raw_tokens):
        cleaned = raw.strip()
        seq = parse_short_ref(cleaned)
        entries.append((raw, cleaned, seq))
        if seq is not None:
            seq_num_set.add(seq)
        else:
            raw_id_set.add(cleaned)

    match_clauses = []
    if raw_id_set:
        match_clauses.append(Memory.id.in_(list(raw_id_set)))
    if seq_num_set:
        match_clauses.append(Memory.seq_num.in_(list(seq_num_set)))

    stmt = select(Memory).where(Memory.user_id == user_id, or_(*match_clauses))
    fetched = list((await db.execute(stmt)).scalars().all())
    rows_by_id: dict[str, Memory] = {mem.id: mem for mem in fetched}
    rows_by_seq: dict[int, Memory] = {mem.seq_num: mem for mem in fetched}

    supersedes_map: dict[str, list[tuple[str, str]]] = {mid: [] for mid in rows_by_id}
    if rows_by_id:
        sup_stmt = (
            select(Memory.id, Memory.seq_num, Memory.superseded_by)
            .where(
                Memory.user_id == user_id,
                Memory.superseded_by.in_(list(rows_by_id.keys())),
            )
            .order_by(Memory.seq_num.asc())
        )
        for old_id, old_seq, new_id in (await db.execute(sup_stmt)).all():
            if new_id in supersedes_map:
                supersedes_map[new_id].append((old_id, format_memory_ref(old_seq)))

    sb_ref_map: dict[str, str] = {
        mem.id: format_memory_ref(mem.seq_num) for mem in rows_by_id.values()
    }
    needed_sb_ids = {
        mem.superseded_by
        for mem in rows_by_id.values()
        if mem.superseded_by and mem.superseded_by not in sb_ref_map
    }
    if needed_sb_ids:
        sb_stmt = select(Memory.id, Memory.seq_num).where(
            Memory.user_id == user_id,
            Memory.id.in_(list(needed_sb_ids)),
        )
        for sb_id, sb_seq in (await db.execute(sb_stmt)).all():
            sb_ref_map[sb_id] = format_memory_ref(sb_seq)

    items: list[dict[str, Any]] = []
    missing_ids: list[str] = []
    seen_canonical: set[str] = set()
    for raw, cleaned, seq in entries:
        mem = rows_by_seq.get(seq) if seq is not None else rows_by_id.get(cleaned)
        if mem is None:
            missing_ids.append(raw)
            continue
        if mem.id in seen_canonical:
            continue
        seen_canonical.add(mem.id)
        sup_entries = supersedes_map.get(mem.id, [])
        items.append(
            {
                "id": mem.id,
                "ref": format_memory_ref(mem.seq_num),
                "scope": mem.scope,
                "category": mem.category,
                "title": mem.title,
                "content": mem.content,
                "tags": list(mem.tags or []),
                "pinned": bool(mem.pinned),
                "status": mem.status,
                "superseded_by": mem.superseded_by,
                "superseded_by_ref": (
                    sb_ref_map.get(mem.superseded_by) if mem.superseded_by else None
                ),
                "supersedes": [old_id for old_id, _ in sup_entries],
                "supersedes_refs": [old_ref for _, old_ref in sup_entries],
                "created_at": mem.created_at.isoformat(),
                "updated_at": mem.updated_at.isoformat(),
            }
        )
    return items, missing_ids


async def update_memory(
    db: AsyncSession,
    *,
    user_id: str,
    memory_id: str,
    embed_client: EmbeddingClient,
    scope: str | None = None,
    category: str | None = None,
    title: str | None = None,
    content: str | None = None,
    tags: list[str] | None = None,
    pinned: bool | None = None,
    change_note: str | None = None,
    commit: bool = True,
) -> UpdateMemoryResult:
    # Pre-read scalar fields without locking so uncontended updates do not hold a row lock
    # across the external embedding call; re-read FOR UPDATE below to serialize concurrent writes.
    preview_stmt = select(
        Memory.scope,
        Memory.category,
        Memory.title,
        Memory.content,
        Memory.tags,
        Memory.embedding.is_not(None).label("has_embedding"),
    ).where(*_memory_ref_filter(user_id, memory_id))
    preview = (await db.execute(preview_stmt)).one_or_none()
    if preview is None:
        raise NotFoundError("Memory not found")

    pre_scope = scope if scope is not None else preview.scope
    pre_category = category if category is not None else preview.category
    pre_title = title if title is not None else preview.title
    pre_content = content if content is not None else preview.content
    pre_tags = list(tags) if tags is not None else list(preview.tags or [])
    pre_state = (pre_scope, pre_category, pre_title, pre_content, tuple(pre_tags))
    base_state = (
        preview.scope,
        preview.category,
        preview.title,
        preview.content,
        tuple(preview.tags or []),
    )
    await db.rollback()

    pre_embedding: list[float] | None = None
    did_pre_embed = False
    if pre_state != base_state or not preview.has_embedding:
        embed_text = build_embedding_text(
            scope=pre_scope,
            category=pre_category,
            tags=pre_tags,
            title=pre_title,
            content=pre_content,
        )
        pre_embedding = await embed_client.embed_text(embed_text)
        did_pre_embed = True

    stmt = (
        select(Memory)
        .where(*_memory_ref_filter(user_id, memory_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    mem = (await db.execute(stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    text_changed = False
    if scope is not None and scope != mem.scope:
        mem.scope = scope
        text_changed = True
    if category is not None and category != mem.category:
        mem.category = category
        text_changed = True
    if title is not None and title != mem.title:
        mem.title = title
        text_changed = True
    if content is not None and content != mem.content:
        mem.content = content
        text_changed = True
    if tags is not None and list(tags) != list(mem.tags or []):
        mem.tags = list(tags)
        text_changed = True
    if pinned is not None:
        mem.pinned = pinned

    locked_state = (mem.scope, mem.category, mem.title, mem.content, tuple(mem.tags or []))
    if text_changed or mem.embedding is None:
        if did_pre_embed and locked_state == pre_state:
            embedding = pre_embedding
        else:
            # A concurrent writer changed the row while we were embedding; recompute against
            # the locked merged state so the vector and revision snapshot match the final row.
            embed_text = build_embedding_text(
                scope=mem.scope,
                category=mem.category,
                tags=list(mem.tags or []),
                title=mem.title,
                content=mem.content,
            )
            embedding = await embed_client.embed_text(embed_text)
        if embedding is not None:
            mem.embedding = embedding
            mem.embedding_model = embed_client.model
            embedding_status = "ok"
        else:
            if text_changed:
                # Clear stale vectors after content edits so recall falls back to trigram search.
                mem.embedding = None
                mem.embedding_model = None
            embedding_status = "deferred"
    else:
        embedding_status = "ok"

    mem.updated_at = func.clock_timestamp()  # type: ignore[assignment]
    next_version = await _next_revision_version(db, user_id, mem.id)
    db.add(_build_revision(mem, next_version, change_note))

    await db.flush()
    if commit:
        await db.commit()
    await db.refresh(mem)
    return UpdateMemoryResult(memory=mem, version=next_version, embedding_status=embedding_status)


async def rollback_memory(
    db: AsyncSession,
    *,
    user_id: str,
    memory_id: str,
    version: int,
    embed_client: EmbeddingClient,
    commit: bool = True,
) -> Memory:
    exists_stmt = select(Memory.id).where(*_memory_ref_filter(user_id, memory_id))
    canonical_id = (await db.execute(exists_stmt)).scalar_one_or_none()
    if canonical_id is None:
        raise NotFoundError("Memory not found")

    rev_stmt = select(
        MemoryRevision.scope,
        MemoryRevision.category,
        MemoryRevision.title,
        MemoryRevision.content,
        MemoryRevision.tags,
    ).where(
        MemoryRevision.user_id == user_id,
        MemoryRevision.memory_id == canonical_id,
        MemoryRevision.version == version,
    )
    rev = (await db.execute(rev_stmt)).one_or_none()
    if rev is None:
        raise NotFoundError(f"Revision version {version} not found")
    rev_scope = rev.scope
    rev_category = rev.category
    rev_title = rev.title
    rev_content = rev.content
    rev_tags = list(rev.tags or [])
    await db.rollback()

    # Revisions are immutable, so embedding outside the row lock stays exact for this target.
    embed_text = build_embedding_text(
        scope=rev_scope,
        category=rev_category,
        tags=rev_tags,
        title=rev_title,
        content=rev_content,
    )
    embedding = await embed_client.embed_text(embed_text)

    mem_stmt = (
        select(Memory)
        .where(Memory.id == canonical_id, Memory.user_id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    mem = (await db.execute(mem_stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    mem.scope = rev_scope
    mem.category = rev_category
    mem.title = rev_title
    mem.content = rev_content
    mem.tags = rev_tags
    mem.updated_at = func.clock_timestamp()  # type: ignore[assignment]
    if embedding is not None:
        mem.embedding = embedding
        mem.embedding_model = embed_client.model
    else:
        mem.embedding = None
        mem.embedding_model = None

    next_version = await _next_revision_version(db, user_id, mem.id)
    db.add(_build_revision(mem, next_version, f"Rollback to v{version}"))

    await db.flush()
    if commit:
        await db.commit()
    await db.refresh(mem)
    return mem


async def archive_memory(
    db: AsyncSession,
    *,
    user_id: str,
    memory_id: str,
    reason: str | None = None,
    commit: bool = True,
) -> Memory:
    stmt = (
        select(Memory)
        .where(*_memory_ref_filter(user_id, memory_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    mem = (await db.execute(stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    mem.status = "archived"
    cleaned_reason = reason.strip() if reason else None
    mem.archive_reason = cleaned_reason or None
    mem.updated_at = func.clock_timestamp()  # type: ignore[assignment]
    await db.flush()
    if commit:
        await db.commit()
    await db.refresh(mem)
    return mem


async def restore_memory(db: AsyncSession, *, user_id: str, memory_id: str) -> Memory:
    stmt = (
        select(Memory)
        .where(*_memory_ref_filter(user_id, memory_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    mem = (await db.execute(stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    mem.status = "active"
    mem.archive_reason = None
    mem.superseded_by = None
    mem.updated_at = func.clock_timestamp()  # type: ignore[assignment]
    await db.commit()
    await db.refresh(mem)
    return mem


async def delete_memory(db: AsyncSession, *, user_id: str, memory_id: str) -> None:
    stmt = (
        select(Memory)
        .where(*_memory_ref_filter(user_id, memory_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    mem = (await db.execute(stmt)).scalar_one_or_none()
    if mem is None:
        raise NotFoundError("Memory not found")

    await db.execute(
        update(Memory)
        .where(Memory.user_id == user_id, Memory.superseded_by == mem.id)
        .values(superseded_by=None)
    )
    await db.delete(mem)
    await db.commit()


async def get_taxonomy(
    db: AsyncSession,
    *,
    user_id: str,
    scope: str | None = None,
    category: str | None = None,
    status: str = "active",
) -> TaxonomyResponse:
    norm_scope = normalize_scope(scope) if scope and scope.strip() else None
    norm_category = category.strip() if category and category.strip() else None
    norm_status = status.strip() if status and status.strip() else "active"

    filtered_conditions: list[Any] = []
    if norm_status != "all":
        filtered_conditions.append(Memory.status == norm_status)
    if norm_category is not None:
        filtered_conditions.append(Memory.category == norm_category)

    filtered_count_col = (
        func.count(Memory.id).filter(*filtered_conditions)
        if filtered_conditions
        else func.count(Memory.id)
    )
    active_count_col = func.count(Memory.id).filter(Memory.status == "active")
    scope_stmt = (
        select(
            Memory.scope,
            active_count_col.label("active_count"),
            func.count(Memory.id).label("total_count"),
            filtered_count_col.label("filtered_count"),
        )
        .where(Memory.user_id == user_id)
        .group_by(Memory.scope)
    )
    scope_rows = (await db.execute(scope_stmt)).all()
    scopes = sorted(
        (
            ScopeStat(
                scope=row.scope,
                active_count=int(row.active_count),
                total_count=int(row.total_count),
                filtered_count=int(row.filtered_count),
            )
            for row in scope_rows
        ),
        key=lambda s: (
            0 if s.scope == "global" else 1,
            -s.filtered_count,
            -s.active_count,
            s.scope,
        ),
    )

    cat_filters: list[Any] = [Memory.user_id == user_id]
    if norm_status != "all":
        cat_filters.append(Memory.status == norm_status)
    if norm_scope is not None:
        cat_filters.append(Memory.scope == norm_scope)
    cat_stmt = (
        select(Memory.category, func.count(Memory.id).label("count"))
        .where(*cat_filters)
        .group_by(Memory.category)
        .order_by(func.count(Memory.id).desc(), Memory.category.asc())
    )
    categories = [
        CategoryStat(category=row.category, count=int(row.count))
        for row in (await db.execute(cat_stmt)).all()
    ]

    tag_where = ["user_id = :user_id"]
    tag_params: dict[str, Any] = {"user_id": user_id}
    if norm_status != "all":
        tag_where.append("status = :status")
        tag_params["status"] = norm_status
    if norm_scope is not None:
        tag_where.append("scope = :scope")
        tag_params["scope"] = norm_scope
    if norm_category is not None:
        tag_where.append("category = :category")
        tag_params["category"] = norm_category

    tag_stmt = text(
        f"""
        SELECT tag, COUNT(DISTINCT id)::int AS count
        FROM memories, unnest(tags) AS tag
        WHERE {" AND ".join(tag_where)}
        GROUP BY tag
        ORDER BY count DESC, tag ASC
        """
    )
    tags = [
        TagStat(tag=row.tag, count=int(row.count))
        for row in (await db.execute(tag_stmt, tag_params)).all()
    ]

    status_stmt = (
        select(Memory.status, func.count(Memory.id).label("count"))
        .where(Memory.user_id == user_id)
        .group_by(Memory.status)
    )
    status_map = {row.status: int(row.count) for row in (await db.execute(status_stmt)).all()}
    status_counts = StatusCounts(
        active=status_map.get("active", 0),
        superseded=status_map.get("superseded", 0),
        archived=status_map.get("archived", 0),
    )

    pinned_stmt = (
        select(Memory)
        .where(Memory.user_id == user_id, Memory.status == "active", Memory.pinned.is_(True))
        .order_by(Memory.updated_at.desc())
    )
    pinned = [
        PinnedMemorySummary(
            id=mem.id,
            ref=format_memory_ref(mem.seq_num),
            scope=mem.scope,
            category=mem.category,  # type: ignore[arg-type]
            title=mem.title,
            tags=list(mem.tags or []),
            updated_at=mem.updated_at,
        )
        for mem in (await db.execute(pinned_stmt)).scalars().all()
    ]

    deferred_stmt = select(func.count(Memory.id)).where(
        Memory.user_id == user_id,
        Memory.status == "active",
        Memory.embedding.is_(None),
    )
    deferred_embedding_count = int((await db.execute(deferred_stmt)).scalar_one())

    return TaxonomyResponse(
        scopes=scopes,
        categories=categories,
        tags=tags,
        status_counts=status_counts,
        pinned=pinned,
        deferred_embedding_count=deferred_embedding_count,
    )


def _to_utc_timestamp(dt: datetime | None) -> float:
    if dt is None:
        return 0.0
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC).timestamp()
    return dt.timestamp()


def _conflict_entry_priority(
    status: str,
    updated_at: datetime | None,
    tie_breaker: int,
) -> tuple[int, int, float, int]:
    """Prefer active rows over non-active, then fresher updated_at, then tie_breaker."""
    return (
        1 if status == "active" else 0,
        1 if updated_at is not None else 0,
        _to_utc_timestamp(updated_at),
        tie_breaker,
    )


async def export_user_memories(db: AsyncSession, *, user_id: str) -> MemoryBackupPayload:
    # Close any prior auth read transaction so SET TRANSACTION starts a fresh snapshot.
    await db.rollback()
    await db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
    try:
        mem_stmt = (
            select(Memory)
            .options(defer(Memory.embedding))
            .where(Memory.user_id == user_id)
            .order_by(Memory.seq_num.asc())
        )
        memories = list((await db.execute(mem_stmt)).scalars().all())

        rev_stmt = (
            select(MemoryRevision)
            .where(MemoryRevision.user_id == user_id)
            .order_by(MemoryRevision.memory_id.asc(), MemoryRevision.version.asc())
        )
        revisions = list((await db.execute(rev_stmt)).scalars().all())

        revs_by_memory: dict[str, list[MemoryExportRevision]] = {}
        for rev in revisions:
            revs_by_memory.setdefault(rev.memory_id, []).append(
                MemoryExportRevision(
                    version=rev.version,
                    scope=rev.scope,
                    category=rev.category,  # type: ignore[arg-type]
                    title=rev.title,
                    content=rev.content,
                    tags=list(rev.tags or []),
                    change_note=rev.change_note,
                    created_at=rev.created_at,
                )
            )

        items = [
            MemoryExportItem(
                ref=format_memory_ref(mem.seq_num),
                scope=mem.scope,
                category=mem.category,  # type: ignore[arg-type]
                title=mem.title,
                content=mem.content,
                tags=list(mem.tags or []),
                pinned=bool(mem.pinned),
                status=mem.status,  # type: ignore[arg-type]
                archive_reason=mem.archive_reason,
                created_at=mem.created_at,
                updated_at=mem.updated_at,
                revisions=revs_by_memory.get(mem.id, []),
            )
            for mem in memories
        ]
    finally:
        await db.rollback()
    return MemoryBackupPayload(schema_version=1, exported_at=datetime.now(UTC), items=items)


async def import_user_memories(
    db: AsyncSession,
    *,
    user_id: str,
    backup: MemoryBackupPayload,
    conflict_mode: str,
    embed_client: EmbeddingClient,
    batch_size: int = 32,
) -> MemoryImportResponse:
    if len(backup.items) > MAX_IMPORT_ITEMS:
        raise MemVaultError(
            "validation_error",
            f"backup may contain at most {MAX_IMPORT_ITEMS} items per import",
            status_code=422,
        )
    if not backup.items:
        return MemoryImportResponse(imported=0, updated=0, skipped=0, deferred_embeddings=0)

    # Deduplicate within the backup payload so active/current entries win over stale superseded
    # entries with the same (scope, category, title) regardless of export order.
    winners_by_key: dict[tuple[str, str, str], tuple[int, MemoryExportItem]] = {}
    dedup_skipped = 0
    for idx, item in enumerate(backup.items):
        key = (item.scope, item.category, item.title)
        prev = winners_by_key.get(key)
        if prev is None:
            winners_by_key[key] = (idx, item)
            continue
        dedup_skipped += 1
        prev_idx, prev_item = prev
        if _conflict_entry_priority(
            item.status, item.updated_at, idx
        ) > _conflict_entry_priority(prev_item.status, prev_item.updated_at, prev_idx):
            winners_by_key[key] = (idx, item)

    ordered_winners = sorted(winners_by_key.items(), key=lambda entry: entry[1][0])
    candidate_keys = sorted(winners_by_key.keys())

    # Snapshot existing matching keys before calling the external embedding service.
    existing_keys_stmt = (
        select(Memory.scope, Memory.category, Memory.title)
        .where(
            Memory.user_id == user_id,
            tuple_(Memory.scope, Memory.category, Memory.title).in_(candidate_keys),
        )
        .distinct()
    )
    existing_keys = {
        (row.scope, row.category, row.title)
        for row in (await db.execute(existing_keys_stmt)).all()
    }
    await db.rollback()

    # Compute embeddings outside DB write locks in bounded batches for active writes only.
    embed_targets: list[tuple[tuple[str, str, str], str]] = []
    for key, (_, item) in ordered_winners:
        if item.status != "active":
            continue
        if conflict_mode == "skip" and key in existing_keys:
            continue
        embed_targets.append(
            (
                key,
                build_embedding_text(
                    scope=item.scope,
                    category=item.category,
                    tags=item.tags,
                    title=item.title,
                    content=item.content,
                ),
            )
        )

    embeddings_by_key: dict[tuple[str, str, str], list[float] | None] = {}
    if embed_client.configured:
        step = max(1, batch_size)
        for start in range(0, len(embed_targets), step):
            chunk = embed_targets[start : start + step]
            vectors = await embed_client.embed_texts([text_val for _, text_val in chunk])
            if vectors is None or len(vectors) != len(chunk):
                for key, _ in chunk:
                    embeddings_by_key[key] = None
            else:
                for (key, _), vec in zip(chunk, vectors, strict=True):
                    embeddings_by_key[key] = vec
    else:
        for key, _ in embed_targets:
            embeddings_by_key[key] = None

    # Serialize per-user import and create transactions before locking matching keys.
    await _acquire_user_write_lock(db, user_id)

    # Re-query and lock rows by current conflict key so concurrent renames committed during
    # embedding computation are never matched or overwritten.
    lock_stmt = (
        select(Memory)
        .where(
            Memory.user_id == user_id,
            tuple_(Memory.scope, Memory.category, Memory.title).in_(candidate_keys),
        )
        .order_by(Memory.id.asc())
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    current_by_key: dict[tuple[str, str, str], Memory] = {}
    for mem in (await db.execute(lock_stmt)).scalars().all():
        mem_key = (mem.scope, mem.category, mem.title)
        prev_mem = current_by_key.get(mem_key)
        if prev_mem is None or _conflict_entry_priority(
            mem.status, mem.updated_at, -mem.seq_num
        ) > _conflict_entry_priority(prev_mem.status, prev_mem.updated_at, -prev_mem.seq_num):
            current_by_key[mem_key] = mem

    max_versions: dict[str, int] = {}
    if conflict_mode == "overwrite" and current_by_key:
        overwrite_ids = sorted({mem.id for mem in current_by_key.values()})
        ver_stmt = (
            select(
                MemoryRevision.memory_id,
                func.coalesce(func.max(MemoryRevision.version), 0),
            )
            .where(
                MemoryRevision.user_id == user_id,
                MemoryRevision.memory_id.in_(overwrite_ids),
            )
            .group_by(MemoryRevision.memory_id)
        )
        for mem_id, ver in (await db.execute(ver_stmt)).all():
            max_versions[mem_id] = int(ver)

    create_count = sum(1 for key, _ in ordered_winners if key not in current_by_key)
    next_seq = 0
    if create_count > 0:
        seq_stmt = (
            update(User)
            .where(User.id == user_id)
            .values(next_memory_seq=User.next_memory_seq + create_count)
            .returning(User.next_memory_seq - create_count)
        )
        next_seq = int((await db.execute(seq_stmt)).scalar_one())

    imported = 0
    updated = 0
    skipped = dedup_skipped
    deferred_embeddings = 0

    for key, (_, item) in ordered_winners:
        existing_mem = current_by_key.get(key)
        vec = embeddings_by_key.get(key)
        if existing_mem is None:
            mem = Memory(
                id=new_memory_id(),
                user_id=user_id,
                seq_num=next_seq,
                scope=item.scope,
                category=item.category,
                title=item.title,
                content=item.content,
                tags=list(item.tags),
                embedding=vec,
                embedding_model=embed_client.model if vec is not None else None,
                pinned=bool(item.pinned),
                status=item.status,
                archive_reason=item.archive_reason,
            )
            next_seq += 1
            db.add(mem)
            await db.flush()
            db.add(_build_revision(mem, 1, "Imported from backup"))
            imported += 1
            if item.status == "active" and vec is None:
                deferred_embeddings += 1
        elif conflict_mode == "skip":
            skipped += 1
        else:
            existing_mem.scope = item.scope
            existing_mem.category = item.category
            existing_mem.title = item.title
            existing_mem.content = item.content
            existing_mem.tags = list(item.tags)
            existing_mem.pinned = bool(item.pinned)
            existing_mem.status = item.status
            if item.status != "superseded":
                existing_mem.superseded_by = None
            existing_mem.archive_reason = item.archive_reason
            existing_mem.updated_at = func.clock_timestamp()  # type: ignore[assignment]
            if item.status == "active":
                if vec is not None:
                    existing_mem.embedding = vec
                    existing_mem.embedding_model = embed_client.model
                else:
                    existing_mem.embedding = None
                    existing_mem.embedding_model = None
                    deferred_embeddings += 1
            else:
                existing_mem.embedding = None
                existing_mem.embedding_model = None
            next_ver = max_versions.get(existing_mem.id, 0) + 1
            max_versions[existing_mem.id] = next_ver
            db.add(_build_revision(existing_mem, next_ver, "Overwritten by backup import"))
            updated += 1

    await db.commit()
    return MemoryImportResponse(
        imported=imported,
        updated=updated,
        skipped=skipped,
        deferred_embeddings=deferred_embeddings,
    )


async def reembed_memories(
    db: AsyncSession,
    *,
    embed_client: EmbeddingClient,
    user_id: str | None = None,
    reembed_all: bool = False,
    active_only: bool = True,
    batch_size: int = 32,
) -> MemoryReembedResponse:
    base_filters: list[Any] = []
    if active_only:
        base_filters.append(Memory.status == "active")
    if user_id is not None:
        base_filters.append(Memory.user_id == user_id)
    if not reembed_all:
        base_filters.append(Memory.embedding.is_(None))

    pending_stmt = (
        select(
            Memory.id,
            Memory.scope,
            Memory.category,
            Memory.tags,
            Memory.title,
            Memory.content,
        )
        .where(*base_filters)
        .order_by(Memory.updated_at.asc(), Memory.id.asc())
    )
    rows = (await db.execute(pending_stmt)).all()
    if not embed_client.configured:
        return MemoryReembedResponse(
            configured=False,
            processed=0,
            succeeded=0,
            failed=0,
            remaining=len(rows),
        )
    if not rows:
        return MemoryReembedResponse(
            configured=True,
            processed=0,
            succeeded=0,
            failed=0,
            remaining=0,
        )

    await db.rollback()
    processed = 0
    succeeded = 0
    failed = 0
    step = max(1, batch_size)

    for start in range(0, len(rows), step):
        batch = rows[start : start + step]
        texts = [
            build_embedding_text(
                scope=row.scope,
                category=row.category,
                tags=list(row.tags or []),
                title=row.title,
                content=row.content,
            )
            for row in batch
        ]
        vectors = await embed_client.embed_texts(texts)
        processed += len(batch)
        if vectors is None or len(vectors) != len(batch):
            failed += len(batch)
            continue

        batch_ids = [row.id for row in batch]
        lock_filters: list[Any] = [Memory.id.in_(batch_ids), *base_filters]
        lock_stmt = (
            select(Memory)
            .where(*lock_filters)
            .order_by(Memory.id.asc())
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        locked_map = {mem.id: mem for mem in (await db.execute(lock_stmt)).scalars().all()}
        for row, vec in zip(batch, vectors, strict=True):
            mem = locked_map.get(row.id)
            if mem is None:
                continue
            row_state = (row.scope, row.category, row.title, row.content, tuple(row.tags or []))
            mem_state = (mem.scope, mem.category, mem.title, mem.content, tuple(mem.tags or []))
            if row_state != mem_state:
                continue
            mem.embedding = vec
            mem.embedding_model = embed_client.model
            succeeded += 1
        await db.commit()

    remaining_filters: list[Any] = [Memory.embedding.is_(None)]
    if active_only:
        remaining_filters.append(Memory.status == "active")
    if user_id is not None:
        remaining_filters.append(Memory.user_id == user_id)
    remaining_stmt = select(func.count(Memory.id)).where(*remaining_filters)
    remaining = int((await db.execute(remaining_stmt)).scalar_one())
    return MemoryReembedResponse(
        configured=True,
        processed=processed,
        succeeded=succeeded,
        failed=failed,
        remaining=remaining,
    )


async def reembed_user_memories(
    db: AsyncSession,
    *,
    user_id: str,
    embed_client: EmbeddingClient,
    batch_size: int = 32,
) -> MemoryReembedResponse:
    return await reembed_memories(
        db,
        user_id=user_id,
        reembed_all=False,
        embed_client=embed_client,
        batch_size=batch_size,
    )


async def get_top_tags(db: AsyncSession, *, user_id: str, limit: int = 12) -> list[str]:
    stmt = text(
        """
        SELECT tag, COUNT(*)::int AS count
        FROM memories, unnest(tags) AS tag
        WHERE user_id = :user_id AND status = 'active'
        GROUP BY tag
        ORDER BY count DESC, tag ASC
        LIMIT :limit
        """
    )
    return [row.tag for row in (await db.execute(stmt, {"user_id": user_id, "limit": limit})).all()]


async def hybrid_recall(
    db: AsyncSession,
    *,
    user_id: str,
    embed_client: EmbeddingClient,
    query: str = "",
    scope: str | None = None,
    include_global: bool = True,
    category: str | None = None,
    tags: list[str] | None = None,
    strict_tags: bool = False,
    limit: int = 8,
    full_content_limit: int = 3,
) -> RecallResult:
    started = time.perf_counter()
    now = datetime.now(UTC)
    cleaned_query = (query or "").strip()
    norm_scope = normalize_scope(scope) if scope and scope.strip() else None
    norm_tags = normalize_tags(tags) if tags else []
    query_tag_set = set(norm_tags)
    bounded_limit = max(1, min(limit, 50))
    bounded_full_limit = max(0, min(full_content_limit, bounded_limit))

    filters = [Memory.user_id == user_id, Memory.status == "active"]
    if norm_scope == "global":
        filters.append(Memory.scope == "global")
    elif norm_scope is not None:
        if include_global:
            filters.append(Memory.scope.in_([norm_scope, "global"]))
        else:
            filters.append(Memory.scope == norm_scope)
    if category and category.strip():
        filters.append(Memory.category == category.strip())
    if strict_tags and norm_tags:
        filters.append(Memory.tags.contains(norm_tags))

    def _compute_common_signals(mem: Memory) -> tuple[float, float, float, float]:
        mem_tags = set(mem.tags or [])
        tag_overlap = (len(mem_tags & query_tag_set) / len(query_tag_set)) if query_tag_set else 0.0
        scope_bonus = (
            0.15
            if (
                norm_scope is not None
                and norm_scope.startswith("project:")
                and mem.scope == norm_scope
            )
            else 0.0
        )
        pinned_bonus = 0.05 if mem.pinned else 0.0
        updated_at = mem.updated_at if mem.updated_at.tzinfo else mem.updated_at.replace(tzinfo=UTC)
        age_days = max(0.0, (now - updated_at).total_seconds() / 86400.0)
        recency_score = 1.0 / (1.0 + age_days / 90.0)
        return tag_overlap, scope_bonus, pinned_bonus, recency_score

    has_embedding_expr = Memory.embedding.is_not(None).label("has_embedding")

    if not cleaned_query:
        stmt = select(Memory, has_embedding_expr).options(defer(Memory.embedding)).where(*filters)
        if not query_tag_set:
            stmt = stmt.order_by(
                Memory.pinned.desc(),
                Memory.updated_at.desc(),
                Memory.id.asc(),
            ).limit(bounded_limit)
        browse_rows = (await db.execute(stmt)).all()
        ranked_browse: list[tuple[tuple[Any, ...], Memory, bool, RecallScores]] = []
        for row in browse_rows:
            mem: Memory = row[0]
            has_emb = bool(row.has_embedding)
            tag_overlap, scope_bonus, pinned_bonus, recency_score = _compute_common_signals(mem)
            final_score = round(
                (1.0 if mem.pinned else 0.0)
                + tag_overlap * 0.5
                + scope_bonus
                + recency_score * 0.08,
                6,
            )
            sort_key = (
                0 if mem.pinned else 1,
                -tag_overlap,
                -mem.updated_at.timestamp(),
                mem.id,
            )
            ranked_browse.append(
                (
                    sort_key,
                    mem,
                    has_emb,
                    RecallScores(
                        final_score=final_score,
                        semantic_score=0.0,
                        semantic_rank=None,
                        keyword_score=0.0,
                        keyword_rank=None,
                        tag_overlap=round(tag_overlap, 4),
                        scope_bonus=scope_bonus,
                        recency_score=round(recency_score, 4),
                        pinned_bonus=pinned_bonus,
                    ),
                )
            )
        ranked_browse.sort(key=lambda item: item[0])
        selected = ranked_browse[:bounded_limit]
        items = [
            RecallItemScored(
                rank=idx + 1,
                memory=mem,
                content_included=idx < bounded_full_limit,
                scores=scores,
                has_embedding=has_emb,
            )
            for idx, (_, mem, has_emb, scores) in enumerate(selected)
        ]
        embedding_used = False
    else:
        query_vec = await embed_client.embed_text(cleaned_query)
        embedding_used = query_vec is not None
        like_pattern = f"%{escape_like(cleaned_query)}%"
        q_lower = cleaned_query.lower()

        if query_vec is not None:
            semantic_expr = case(
                (Memory.embedding.is_not(None), 1.0 - Memory.embedding.cosine_distance(query_vec)),
                else_=None,
            ).label("semantic_score")
        else:
            semantic_expr = cast(null(), Float).label("semantic_score")

        keyword_expr = func.greatest(
            func.similarity(Memory.title, cleaned_query),
            func.word_similarity(cleaned_query, Memory.title),
            func.word_similarity(cleaned_query, Memory.content) * 0.85,
            case(
                (
                    or_(
                        Memory.title.ilike(like_pattern, escape="\\"),
                        Memory.content.ilike(like_pattern, escape="\\"),
                    ),
                    0.75,
                ),
                else_=0.0,
            ),
        ).label("keyword_score")

        stmt = (
            select(Memory, semantic_expr, keyword_expr, has_embedding_expr)
            .options(defer(Memory.embedding))
            .where(*filters)
        )
        rows = (await db.execute(stmt)).all()

        records: list[dict[str, Any]] = []
        for row in rows:
            mem = row[0]
            has_emb = bool(row.has_embedding)
            raw_sem = row.semantic_score
            sem_score = float(raw_sem) if (embedding_used and raw_sem is not None) else 0.0
            has_sem = embedding_used and raw_sem is not None and math.isfinite(sem_score)
            if not has_sem:
                sem_score = 0.0
            kw_score = float(row.keyword_score or 0.0)
            if not math.isfinite(kw_score):
                kw_score = 0.0
            mem_tags_lower = [t.lower() for t in (mem.tags or [])]
            if any((q_lower in t) or (len(t) >= 2 and t in q_lower) for t in mem_tags_lower):
                kw_score += 0.25
            tag_overlap, scope_bonus, pinned_bonus, recency_score = _compute_common_signals(mem)
            records.append(
                {
                    "mem": mem,
                    "has_embedding": has_emb,
                    "has_sem": has_sem,
                    "semantic_score": sem_score,
                    "keyword_score": kw_score,
                    "tag_overlap": tag_overlap,
                    "scope_bonus": scope_bonus,
                    "pinned_bonus": pinned_bonus,
                    "recency_score": recency_score,
                    "semantic_rank": None,
                    "keyword_rank": None,
                }
            )

        if embedding_used:
            sem_sorted = sorted(
                (r for r in records if r["has_sem"] and r["semantic_score"] > 0.0),
                key=lambda r: (r["semantic_score"], r["mem"].updated_at.timestamp()),
                reverse=True,
            )
            for rank, rec in enumerate(sem_sorted, start=1):
                rec["semantic_rank"] = rank

        kw_sorted = sorted(
            (r for r in records if r["keyword_score"] > 0.0),
            key=lambda r: (r["keyword_score"], r["mem"].updated_at.timestamp()),
            reverse=True,
        )
        for rank, rec in enumerate(kw_sorted, start=1):
            rec["keyword_rank"] = rank

        scored: list[tuple[float, float, Memory, bool, RecallScores]] = []
        for rec in records:
            sem_rank = rec["semantic_rank"]
            kw_rank = rec["keyword_rank"]
            tag_overlap = rec["tag_overlap"]
            if sem_rank is None and kw_rank is None and tag_overlap == 0.0:
                continue
            rrf_sem = (1.0 / (RRF_K + sem_rank)) if sem_rank is not None else 0.0
            rrf_kw = (0.9 / (RRF_K + kw_rank)) if kw_rank is not None else 0.0
            # Scale additive signals to the 1/k RRF magnitude so boosts stay gentle tie-breakers.
            boost = (
                tag_overlap * 0.35
                + rec["scope_bonus"]
                + rec["pinned_bonus"]
                + rec["recency_score"] * 0.08
            ) / RRF_K
            final_score = round(rrf_sem + rrf_kw + boost, 6)
            mem = rec["mem"]
            scored.append(
                (
                    final_score,
                    mem.updated_at.timestamp(),
                    mem,
                    bool(rec["has_embedding"]),
                    RecallScores(
                        final_score=final_score,
                        semantic_score=round(rec["semantic_score"], 4),
                        semantic_rank=sem_rank,
                        keyword_score=round(rec["keyword_score"], 4),
                        keyword_rank=kw_rank,
                        tag_overlap=round(tag_overlap, 4),
                        scope_bonus=rec["scope_bonus"],
                        recency_score=round(rec["recency_score"], 4),
                        pinned_bonus=rec["pinned_bonus"],
                    ),
                )
            )

        scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
        selected = scored[:bounded_limit]
        items = [
            RecallItemScored(
                rank=idx + 1,
                memory=mem,
                content_included=idx < bounded_full_limit,
                scores=scores,
                has_embedding=has_emb,
            )
            for idx, (_, _, mem, has_emb, scores) in enumerate(selected)
        ]

    latency_ms = max(0, int(round((time.perf_counter() - started) * 1000)))
    hint_top_tags = await get_top_tags(db, user_id=user_id, limit=10)
    mcp_items: list[dict[str, Any]] = []
    for item in items:
        mem = item.memory
        mcp_items.append(
            {
                "id": mem.id,
                "ref": format_memory_ref(mem.seq_num),
                "scope": mem.scope,
                "category": mem.category,
                "title": mem.title,
                "tags": list(mem.tags or []),
                "pinned": bool(mem.pinned),
                "updated_at": mem.updated_at.isoformat(),
                "score": item.scores.final_score,
                "content_included": item.content_included,
                "content": mem.content if item.content_included else None,
            }
        )

    mcp_payload: dict[str, Any] = {
        "total_returned": len(mcp_items),
        "embedding_used": embedding_used,
        "items": mcp_items,
        "hint_top_tags": hint_top_tags,
    }
    return RecallResult(
        embedding_used=embedding_used,
        latency_ms=latency_ms,
        items=items,
        mcp_payload=mcp_payload,
    )


def recall_result_to_debug_items(result: RecallResult) -> list[RecallDebugResult]:
    return [
        RecallDebugResult(
            rank=item.rank,
            memory=memory_to_item(item.memory, has_embedding=item.has_embedding),
            content_included_in_mcp=item.content_included,
            scores=item.scores,
        )
        for item in result.items
    ]
