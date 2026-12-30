from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

CategoryLiteral = Literal["preference", "decision", "pitfall", "architecture", "workflow", "fact"]
StatusLiteral = Literal["active", "superseded", "archived"]
UserStatusLiteral = Literal["pending", "active", "disabled"]
ToolNameLiteral = Literal[
    "list_memory_scopes_and_tags",
    "recall_memories",
    "get_memories",
    "save_memory",
    "update_memory",
    "forget_memory",
]

VALID_CATEGORIES: tuple[str, ...] = (
    "preference",
    "decision",
    "pitfall",
    "architecture",
    "workflow",
    "fact",
)
SCOPE_RE = re.compile(r"^(global|project:[a-z0-9][a-z0-9_-]{0,62})$")
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.-]{3,40}$")
_WHITESPACE_RE = re.compile(r"\s+")


def normalize_scope(raw_scope: str) -> str:
    value = raw_scope.strip().lower()
    if value.startswith("project:"):
        slug = value.removeprefix("project:").strip().replace(" ", "-").replace(".", "-")
        value = f"project:{slug}"
    if not SCOPE_RE.match(value):
        raise ValueError(
            "scope must be 'global' or 'project:<slug>' matching ^[a-z0-9][a-z0-9_-]{0,62}$"
        )
    return value


def normalize_tags(raw_tags: list[str] | None) -> list[str]:
    if raw_tags is None:
        return []
    if len(raw_tags) > 8:
        raise ValueError("a memory may have at most 8 tags")
    normalized: list[str] = []
    seen: set[str] = set()
    for item in raw_tags:
        tag = item.strip().lstrip("#").strip().lower()
        tag = _WHITESPACE_RE.sub("-", tag)
        if not tag:
            raise ValueError("tags must not contain empty strings")
        if len(tag) > 48:
            raise ValueError("each tag must be between 1 and 48 characters")
        if tag not in seen:
            seen.add(tag)
            normalized.append(tag)
    if len(normalized) > 8:
        raise ValueError("a memory may have at most 8 tags")
    return normalized


class ErrorDetail(BaseModel):
    code: str
    message: str


class ErrorEnvelope(BaseModel):
    error: ErrorDetail


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    username: str
    is_admin: bool = False
    status: UserStatusLiteral = "active"
    created_at: datetime


class AuthConfigOut(BaseModel):
    registration_enabled: bool
    has_users: bool
    invite_required: bool = False
    approval_required: bool = False
    public_url: str


class AuthUserResponse(BaseModel):
    user: UserOut


class AuthRegisterResponse(BaseModel):
    user: UserOut
    pending_approval: bool = False


class RegisterRequest(BaseModel):
    username: str = Field(..., min_length=3, max_length=40)
    password: str = Field(..., min_length=8, max_length=256)
    invite_code: str | None = Field(default=None, max_length=128)

    @field_validator("username")
    @classmethod
    def validate_username(cls, value: str) -> str:
        cleaned = value.strip()
        if not USERNAME_RE.match(cleaned):
            raise ValueError("username must be 3-40 chars matching ^[a-zA-Z0-9_.-]+$")
        return cleaned

    @field_validator("invite_code")
    @classmethod
    def normalize_optional_invite_code(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=80)
    password: str = Field(..., min_length=1, max_length=256)

    @field_validator("username")
    @classmethod
    def strip_username(cls, value: str) -> str:
        return value.strip()


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=256)
    new_password: str = Field(..., min_length=8, max_length=256)


class MemoryItem(BaseModel):
    id: str
    ref: str
    scope: str
    category: CategoryLiteral
    title: str
    content: str
    tags: list[str]
    pinned: bool
    status: StatusLiteral
    superseded_by: str | None = None
    archive_reason: str | None = None
    has_embedding: bool
    embedding_model: str | None = None
    recall_count: int = 0
    last_recalled_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class MemoryRevisionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    version: int
    scope: str
    category: CategoryLiteral
    title: str
    content: str
    tags: list[str]
    change_note: str | None = None
    created_at: datetime


class MemoryRefOut(BaseModel):
    id: str
    ref: str
    title: str
    status: StatusLiteral
    updated_at: datetime


class MemoryDetailResponse(BaseModel):
    memory: MemoryItem
    revisions: list[MemoryRevisionOut]
    supersedes: list[MemoryRefOut]
    superseded_by_memory: MemoryRefOut | None = None


class MemoryListResponse(BaseModel):
    items: list[MemoryItem]
    total: int


class SimilarMemoryItem(BaseModel):
    id: str
    ref: str
    title: str
    scope: str
    similarity: float


class MemoryCreateRequest(BaseModel):
    scope: str
    category: CategoryLiteral
    title: str = Field(..., max_length=240)
    content: str = Field(..., max_length=32000)
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    supersedes_id: str | None = None
    force: bool = False

    @field_validator("scope")
    @classmethod
    def validate_scope(cls, value: str) -> str:
        return normalize_scope(value)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title must not be empty")
        if len(cleaned) > 240:
            raise ValueError("title must be at most 240 characters")
        return cleaned

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content must not be empty")
        if len(value) > 32000:
            raise ValueError("content must be at most 32000 characters")
        return value

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str]) -> list[str]:
        return normalize_tags(value)

    @field_validator("supersedes_id")
    @classmethod
    def normalize_supersedes_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class MemoryCreateResponse(BaseModel):
    memory: MemoryItem
    superseded_id: str | None = None
    superseded_ref: str | None = None
    embedding_status: Literal["ok", "deferred"]


class MemoryUpdateRequest(BaseModel):
    scope: str | None = None
    category: CategoryLiteral | None = None
    title: str | None = Field(default=None, max_length=240)
    content: str | None = Field(default=None, max_length=32000)
    tags: list[str] | None = None
    pinned: bool | None = None
    change_note: str | None = Field(default=None, max_length=500)

    @field_validator("scope")
    @classmethod
    def validate_scope(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return normalize_scope(value)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title must not be empty")
        if len(cleaned) > 240:
            raise ValueError("title must be at most 240 characters")
        return cleaned

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value.strip():
            raise ValueError("content must not be empty")
        if len(value) > 32000:
            raise ValueError("content must be at most 32000 characters")
        return value

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return normalize_tags(value)


class MemoryUpdateResponse(BaseModel):
    memory: MemoryItem
    embedding_status: Literal["ok", "deferred"]


class MemoryRollbackRequest(BaseModel):
    version: int = Field(..., ge=1)


class MemoryArchiveRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


class MemorySingleResponse(BaseModel):
    memory: MemoryItem


class ScopeStat(BaseModel):
    scope: str
    active_count: int
    total_count: int
    filtered_count: int


class CategoryStat(BaseModel):
    category: str
    count: int


class TagStat(BaseModel):
    tag: str
    count: int


class StatusCounts(BaseModel):
    active: int
    superseded: int
    archived: int


class PinnedMemorySummary(BaseModel):
    id: str
    ref: str
    scope: str
    category: CategoryLiteral
    title: str
    tags: list[str]
    updated_at: datetime


class TaxonomyResponse(BaseModel):
    scopes: list[ScopeStat]
    categories: list[CategoryStat]
    tags: list[TagStat]
    status_counts: StatusCounts
    pinned: list[PinnedMemorySummary]
    deferred_embedding_count: int = 0


MAX_IMPORT_ITEMS = 2000


class MemoryExportRevision(BaseModel):
    version: int = Field(..., ge=1)
    scope: str
    category: CategoryLiteral
    title: str = Field(..., max_length=240)
    content: str = Field(..., max_length=32000)
    tags: list[str] = Field(default_factory=list)
    change_note: str | None = Field(default=None, max_length=500)
    created_at: datetime | None = None

    @field_validator("scope")
    @classmethod
    def validate_scope(cls, value: str) -> str:
        return normalize_scope(value)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title must not be empty")
        return cleaned

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content must not be empty")
        return value

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str]) -> list[str]:
        return normalize_tags(value)


class MemoryExportItem(BaseModel):
    ref: str | None = None
    scope: str
    category: CategoryLiteral
    title: str = Field(..., max_length=240)
    content: str = Field(..., max_length=32000)
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    status: StatusLiteral = "active"
    archive_reason: str | None = Field(default=None, max_length=500)
    created_at: datetime | None = None
    updated_at: datetime | None = None
    revisions: list[MemoryExportRevision] = Field(default_factory=list)

    @field_validator("scope")
    @classmethod
    def validate_scope(cls, value: str) -> str:
        return normalize_scope(value)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title must not be empty")
        return cleaned

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content must not be empty")
        return value

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str]) -> list[str]:
        return normalize_tags(value)


class MemoryBackupPayload(BaseModel):
    schema_version: Literal[1] = 1
    exported_at: datetime
    items: list[MemoryExportItem] = Field(default_factory=list)


class MemoryImportRequest(BaseModel):
    backup: MemoryBackupPayload
    conflict_mode: Literal["skip", "overwrite"] = "skip"

    @field_validator("backup")
    @classmethod
    def validate_import_limit(cls, value: MemoryBackupPayload) -> MemoryBackupPayload:
        if len(value.items) > MAX_IMPORT_ITEMS:
            raise ValueError(f"backup may contain at most {MAX_IMPORT_ITEMS} items per import")
        return value


class MemoryImportResponse(BaseModel):
    imported: int
    updated: int
    skipped: int
    deferred_embeddings: int


class MemoryReembedResponse(BaseModel):
    configured: bool
    processed: int
    succeeded: int
    failed: int
    remaining: int


class RecallDebugRequest(BaseModel):
    query: str = ""
    scope: str | None = None
    include_global: bool = True
    category: CategoryLiteral | None = None
    tags: list[str] = Field(default_factory=list)
    strict_tags: bool = False
    limit: int = Field(default=8, ge=1, le=50)
    full_content_limit: int = Field(default=3, ge=0, le=50)

    @field_validator("scope")
    @classmethod
    def validate_scope(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return normalize_scope(value)

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str] | None) -> list[str]:
        if not value:
            return []
        return normalize_tags(value)


class RecallScores(BaseModel):
    final_score: float
    semantic_score: float
    semantic_rank: int | None = None
    keyword_score: float
    keyword_rank: int | None = None
    tag_overlap: float
    scope_bonus: float
    recency_score: float
    pinned_bonus: float


class RecallDebugResult(BaseModel):
    rank: int
    memory: MemoryItem
    content_included_in_mcp: bool
    scores: RecallScores


class RecallDebugResponse(BaseModel):
    embedding_used: bool
    latency_ms: int
    results: list[RecallDebugResult]
    mcp_preview_payload: dict[str, Any]


class TokenItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    token_prefix: str
    call_count: int
    last_used_at: datetime | None = None
    expires_at: datetime | None = None
    is_expired: bool = False
    can_copy: bool = False
    revoked_at: datetime | None = None
    created_at: datetime


class TokenListResponse(BaseModel):
    items: list[TokenItem]


class TokenCreateRequest(BaseModel):
    name: str = Field(..., max_length=80)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("token name must not be empty")
        if len(cleaned) > 80:
            raise ValueError("token name must be at most 80 characters")
        return cleaned

    @field_validator("expires_in_days", mode="before")
    @classmethod
    def reject_bool_expires_in_days(cls, value: object) -> object:
        if isinstance(value, bool):
            raise ValueError("expires_in_days must be an integer between 1 and 3650")
        return value


class TokenCreateResponse(BaseModel):
    token: TokenItem
    plaintext_token: str


class TokenRevealResponse(BaseModel):
    id: str
    plaintext_token: str


class TokenSingleResponse(BaseModel):
    token: TokenItem


class AuditLogItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    user_id: str
    token_id: str | None = None
    token_name: str | None = None
    source: Literal["mcp", "web"]
    tool_name: str
    scope: str | None = None
    query_text: str | None = None
    hit_count: int | None = None
    latency_ms: int
    status: Literal["ok", "error"]
    error_message: str | None = None
    created_at: datetime


class AuditListResponse(BaseModel):
    items: list[AuditLogItem]
    total: int


class HealthResponse(BaseModel):
    status: str
    db: str
    embed_configured: bool
    embed_model: str
    embed_dim: int


class InviteCodeItem(BaseModel):
    id: str
    note: str | None = None
    code_prefix: str
    max_uses: int
    used_count: int
    remaining_uses: int
    expires_at: datetime | None = None
    is_expired: bool = False
    is_exhausted: bool = False
    can_copy: bool = False
    revoked_at: datetime | None = None
    created_at: datetime


class InviteCodeListResponse(BaseModel):
    items: list[InviteCodeItem]


class InviteCodeCreateRequest(BaseModel):
    note: str | None = Field(default=None, max_length=120)
    max_uses: int = Field(default=1, ge=1, le=100)
    expires_in_days: int | None = Field(default=7, ge=1, le=3650)

    @field_validator("note")
    @classmethod
    def clean_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("max_uses", "expires_in_days", mode="before")
    @classmethod
    def reject_bool_numbers(cls, value: object) -> object:
        if isinstance(value, bool):
            raise ValueError("must be an integer")
        return value


class InviteCodeCreateResponse(BaseModel):
    invite: InviteCodeItem
    plaintext_code: str


class InviteCodeRevealResponse(BaseModel):
    id: str
    plaintext_code: str


class InviteCodeSingleResponse(BaseModel):
    invite: InviteCodeItem


class AdminUserItem(BaseModel):
    id: str
    username: str
    is_admin: bool
    status: UserStatusLiteral
    invited_by_code_prefix: str | None = None
    invited_by_note: str | None = None
    memory_count: int = 0
    active_token_count: int = 0
    approved_at: datetime | None = None
    created_at: datetime


class AdminUserListResponse(BaseModel):
    items: list[AdminUserItem]
    pending_count: int = 0


class AdminUserSingleResponse(BaseModel):
    user: AdminUserItem


class AdminUserResetPasswordResponse(BaseModel):
    user: AdminUserItem
    temporary_password: str


class MemoryInsightsSummary(BaseModel):
    active_count: int
    recalled_active_count: int
    never_recalled_active_count: int
    total_recall_hits: int
    zero_hit_query_count: int


class MemoryInsightItem(BaseModel):
    id: str
    ref: str
    scope: str
    category: CategoryLiteral
    title: str
    tags: list[str]
    pinned: bool
    recall_count: int
    last_recalled_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class ZeroHitGapItem(BaseModel):
    query_text: str
    scope: str | None = None
    miss_count: int
    last_seen_at: datetime


class MemoryInsightsResponse(BaseModel):
    dormant_days: int
    summary: MemoryInsightsSummary
    top_recalled: list[MemoryInsightItem]
    zero_hit_gaps: list[ZeroHitGapItem]
    dormant_memories: list[MemoryInsightItem]
