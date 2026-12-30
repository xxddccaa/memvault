from __future__ import annotations

import os
import re
import secrets
from datetime import datetime

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base

_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"
_MAX_PG_INT = 2_147_483_647
_SHORT_REF_RE = re.compile(r"^[Mm]-([1-9][0-9]{0,9})$")
EMBED_DIM = int(os.environ.get("MEMVAULT_EMBED_DIM", "1024"))


def format_memory_ref(seq_num: int) -> str:
    return f"M-{seq_num}"


def parse_short_ref(raw: str) -> int | None:
    cleaned = raw.strip()
    match = _SHORT_REF_RE.fullmatch(cleaned)
    if match is None:
        return None
    value = int(match.group(1))
    if 1 <= value <= _MAX_PG_INT:
        return value
    return None


def _short_id(prefix: str, length: int = 10) -> str:
    suffix = "".join(secrets.choice(_ID_ALPHABET) for _ in range(length))
    return f"{prefix}_{suffix}"


def new_memory_id() -> str:
    return _short_id("mem")


def new_user_id() -> str:
    return _short_id("usr")


def new_token_id() -> str:
    return _short_id("tok")


def new_revision_id() -> str:
    return _short_id("rev")


def new_audit_id() -> str:
    return _short_id("aud")


def new_invite_id() -> str:
    return _short_id("inv")


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint(
            "status IN ('pending', 'active', 'disabled')",
            name="ck_users_status_valid",
        ),
        CheckConstraint(
            "session_version >= 1",
            name="ck_users_session_version_positive",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_user_id)
    username: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    is_admin: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'"))
    session_version: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    invited_by_code_id: Mapped[str | None] = mapped_column(
        Text, ForeignKey("invite_codes.id", ondelete="SET NULL"), nullable=True
    )
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    approved_by: Mapped[str | None] = mapped_column(
        Text, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    next_memory_seq: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class InviteCode(Base):
    __tablename__ = "invite_codes"
    __table_args__ = (
        CheckConstraint("max_uses >= 1", name="ck_invite_codes_max_uses_positive"),
        CheckConstraint(
            "used_count >= 0 AND used_count <= max_uses",
            name="ck_invite_codes_used_count_bounds",
        ),
        Index("idx_invite_codes_created_at", text("created_at DESC")),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_invite_id)
    created_by: Mapped[str | None] = mapped_column(
        Text, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    code_prefix: Mapped[str] = mapped_column(Text, nullable=False)
    code_hash: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    code_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    max_uses: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    used_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class ApiToken(Base):
    __tablename__ = "api_tokens"
    __table_args__ = (Index("idx_api_tokens_user_id", "user_id"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_token_id)
    user_id: Mapped[str] = mapped_column(
        Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(Text, nullable=False)
    token_prefix: Mapped[str] = mapped_column(Text, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    token_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    call_count: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class Memory(Base):
    __tablename__ = "memories"
    __table_args__ = (
        UniqueConstraint("user_id", "seq_num", name="uq_memories_user_seq_num"),
        CheckConstraint("seq_num >= 1", name="ck_memories_seq_num_positive"),
        CheckConstraint("recall_count >= 0", name="ck_memories_recall_count_non_negative"),
        Index(
            "idx_memories_user_scope_status_updated",
            "user_id",
            "scope",
            "status",
            text("updated_at DESC"),
        ),
        Index(
            "idx_memories_user_status_recall",
            "user_id",
            "status",
            text("recall_count DESC"),
            text("last_recalled_at DESC"),
        ),
        Index("idx_memories_tags_gin", "tags", postgresql_using="gin"),
        Index(
            "idx_memories_title_trgm",
            "title",
            postgresql_using="gin",
            postgresql_ops={"title": "gin_trgm_ops"},
        ),
        Index(
            "idx_memories_content_trgm",
            "content",
            postgresql_using="gin",
            postgresql_ops={"content": "gin_trgm_ops"},
        ),
        Index(
            "idx_memories_embedding_hnsw",
            "embedding",
            postgresql_using="hnsw",
            postgresql_ops={"embedding": "vector_cosine_ops"},
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_memory_id)
    user_id: Mapped[str] = mapped_column(
        Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    seq_num: Mapped[int] = mapped_column(Integer, nullable=False)
    scope: Mapped[str] = mapped_column(Text, nullable=False)
    category: Mapped[str] = mapped_column(Text, nullable=False)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    tags: Mapped[list[str]] = mapped_column(
        ARRAY(Text), nullable=False, server_default=text("'{}'::text[]")
    )
    embedding: Mapped[list[float] | None] = mapped_column(Vector(EMBED_DIM), nullable=True)
    embedding_model: Mapped[str | None] = mapped_column(Text, nullable=True)
    pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'"))
    superseded_by: Mapped[str | None] = mapped_column(Text, nullable=True)
    archive_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    recall_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    last_recalled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class MemoryRevision(Base):
    __tablename__ = "memory_revisions"
    __table_args__ = (
        Index(
            "idx_memory_revisions_user_memory_version",
            "user_id",
            "memory_id",
            text("version DESC"),
        ),
        UniqueConstraint("memory_id", "version", name="uq_memory_revisions_memory_version"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_revision_id)
    memory_id: Mapped[str] = mapped_column(
        Text, ForeignKey("memories.id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[str] = mapped_column(
        Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    scope: Mapped[str] = mapped_column(Text, nullable=False)
    category: Mapped[str] = mapped_column(Text, nullable=False)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    tags: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False)
    change_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class McpAuditLog(Base):
    __tablename__ = "mcp_audit_logs"
    __table_args__ = (Index("idx_mcp_audit_logs_user_created", "user_id", text("created_at DESC")),)

    id: Mapped[str] = mapped_column(Text, primary_key=True, default=new_audit_id)
    user_id: Mapped[str] = mapped_column(
        Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    token_id: Mapped[str | None] = mapped_column(
        Text, ForeignKey("api_tokens.id", ondelete="SET NULL"), nullable=True
    )
    token_name: Mapped[str | None] = mapped_column(Text, nullable=True)
    source: Mapped[str] = mapped_column(Text, nullable=False)
    tool_name: Mapped[str] = mapped_column(Text, nullable=False)
    scope: Mapped[str | None] = mapped_column(Text, nullable=True)
    query_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    hit_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    latency_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
