from __future__ import annotations

import ipaddress
import json
import logging
import re
import time
from collections.abc import Callable, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any
from urllib.parse import urlsplit

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ContentBlock, ToolAnnotations
from pydantic import BeforeValidator, Field
from sqlalchemy import select
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import Settings, get_settings
from app.db import (
    TenantContext,
    get_session_factory,
    require_tenant_context,
    reset_tenant_context,
    set_tenant_context,
)
from app.exceptions import ConflictError, DuplicateSuspectedError, NotFoundError
from app.models import ApiToken, User, format_memory_ref
from app.schemas import CategoryLiteral, normalize_scope, normalize_tags
from app.security import constant_time_equals, hash_api_token
from app.services import audit_service, memory_service
from app.services.embedding import EmbeddingClient, get_embedding_client

logger = logging.getLogger(__name__)

MCP_INSTRUCTIONS = (
    "MemVault is the user's durable, cross-device personal memory vault.\n"
    "1. Read before answering: call recall_memories before answering questions about user "
    "preferences, past decisions, known pitfalls, workflows, or project conventions. Pass "
    'scope="project:<slug>" with include_global=true inside a known project. Call '
    "list_memory_scopes_and_tags once when unsure which project:<slug> names or tags exist.\n"
    "2. Progressive disclosure: recall_memories returns full Markdown for the top 3 hits and "
    "title+ref stubs for the rest. Call get_memories with short refs (e.g. ['M-4']) to hydrate "
    "promising stubs.\n"
    "3. Write discipline: call save_memory ONLY for durable, reusable knowledge (preferences, "
    "decisions, pitfalls, architecture, workflows, stable facts) or when the user explicitly "
    "asks to remember something — NEVER store ephemeral task logs, greetings, or raw secrets. "
    'If save_memory returns status="duplicate_suspected", call update_memory to refine the '
    "existing entry or re-call save_memory with supersedes_id instead of passing force=true.\n"
    "4. Short refs first: every memory has a per-user short ref (e.g. M-1, M-42) alongside its "
    "canonical id (mem_...). Prefer short ref when referencing memories to the user and when "
    "calling get_memories, update_memory, forget_memory, or save_memory(supersedes_id); full "
    "ids are also accepted."
)

_CATEGORY_DESC = (
    "Memory category enum: 'preference' (user habits/style), 'decision' (architectural choice & "
    "rationale), 'pitfall' (root cause & avoidance rule), 'architecture' (topology/contracts), "
    "'workflow' (repeatable runbook/process), 'fact' (stable reference mapping)."
)
_SCOPE_DESC = (
    "Ownership scope: 'global' for cross-project knowledge, or 'project:<slug>' "
    "(lowercase a-z/0-9/_/-, e.g. 'project:acme-web'). Call list_memory_scopes_and_tags first "
    "if unsure of existing project slugs."
)
_REF_OR_ID_DESC = (
    "Short per-user ref (e.g. 'M-1', preferred, case-insensitive) or canonical ID ('mem_...')."
)


def _normalize_required_category(value: Any) -> Any:
    if isinstance(value, str):
        return value.strip().lower()
    return value


def _normalize_optional_category(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        cleaned = value.strip().lower()
        return cleaned or None
    return value

_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
_REG_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")


@dataclass
class _McpCallAuditState:
    tool_name: str
    scope: str | None = None
    query_text: str | None = None
    hit_count: int | None = None
    status: str = "ok"
    error_message: str | None = None
    persisted: bool = False


_mcp_call_audit_var: ContextVar[_McpCallAuditState | None] = ContextVar(
    "memvault_mcp_call_audit_state",
    default=None,
)


def _format_host(hostname: str, port: int | None) -> str:
    host_fmt = f"[{hostname}]" if ":" in hostname else hostname
    return f"{host_fmt}:{port}" if port is not None else host_fmt


def _has_control_or_space(value: str) -> bool:
    return any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in value)


def _parse_port(port_str: str) -> int | None:
    if not port_str or not port_str.isascii() or not port_str.isdigit():
        return None
    # Strip leading zeros before int() so equivalent decimal ports (e.g. 0443 -> 443)
    # match standard URL parsing while bounding significant digits to avoid CPython's
    # int_max_str_digits ValueError on oversized port values.
    digits = port_str.lstrip("0")
    if not digits or len(digits) > 5:
        return None
    port = int(digits)
    if not (1 <= port <= 65535):
        return None
    return port


def _parse_host_port(authority: str) -> tuple[str, int | None] | None:
    # Validate raw authority delimiters before normalization so urlsplit cannot erase empty
    # userinfo (@), query (?), or fragment (#) components.
    if not authority or not authority.isascii() or _has_control_or_space(authority):
        return None
    if any(ch in authority for ch in "@/\\?#"):
        return None
    if authority.startswith("["):
        close_idx = authority.find("]")
        if close_idx == -1:
            return None
        host_part = authority[1:close_idx]
        if not host_part or "%" in host_part:
            return None
        try:
            ipaddress.IPv6Address(host_part)
        except ValueError:
            return None
        rest = authority[close_idx + 1 :]
        if rest == "":
            port = None
        elif rest.startswith(":"):
            port = _parse_port(rest[1:])
            if port is None:
                return None
        else:
            return None
        return host_part.lower(), port
    if "[" in authority or "]" in authority:
        return None
    if ":" in authority:
        host_part, port_str = authority.split(":", 1)
        if ":" in port_str:
            return None
        port = _parse_port(port_str)
        if port is None:
            return None
    else:
        host_part = authority
        port = None
    if not host_part or not _REG_NAME_RE.fullmatch(host_part):
        return None
    return host_part.lower(), port


def _normalize_origin(raw: str, *, require_empty_path: bool) -> str | None:
    cleaned = raw.strip(" \t")
    if not cleaned or not cleaned.isascii() or _has_control_or_space(cleaned):
        return None
    if any(ch in cleaned for ch in "?#\\"):
        return None
    if "://" not in cleaned:
        return None
    scheme_raw, remainder = cleaned.split("://", 1)
    scheme = scheme_raw.lower()
    if scheme not in {"http", "https"}:
        return None
    if "/" in remainder:
        if require_empty_path:
            return None
        authority, _ = remainder.split("/", 1)
    else:
        authority = remainder
    parsed = _parse_host_port(authority)
    if parsed is None:
        return None
    hostname, port = parsed
    default_port = 80 if scheme == "http" else 443
    effective_port = None if (port is None or port == default_port) else port
    return f"{scheme}://{_format_host(hostname, effective_port)}"


def _normalize_host(raw: str) -> str | None:
    cleaned = raw.strip(" \t")
    parsed = _parse_host_port(cleaned)
    if parsed is None:
        return None
    hostname, port = parsed
    return _format_host(hostname, port)


def _split_csv(raw: str) -> list[str]:
    return [item.strip() for item in raw.split(",") if item.strip()]


def build_mcp_transport_security(
    settings: Settings,
) -> tuple[TransportSecuritySettings, frozenset[str], frozenset[str]]:
    """Build exact canonical Host and Origin allowlists shared by ASGI wrapper and MCP SDK."""
    allowed_origins: set[str] = set()
    allowed_hosts: set[str] = set()

    def _add_origin(origin_raw: str) -> None:
        normalized = _normalize_origin(origin_raw, require_empty_path=False)
        if not normalized:
            return
        allowed_origins.add(normalized)

    def _add_host(host_raw: str) -> None:
        normalized = _normalize_host(host_raw)
        if not normalized:
            return
        allowed_hosts.add(normalized)

    public_origin = _normalize_origin(settings.public_url, require_empty_path=False)
    if public_origin:
        _add_origin(public_origin)
        pub_parts = urlsplit(public_origin)
        if pub_parts.hostname:
            default_port = 80 if pub_parts.scheme == "http" else 443
            _add_host(_format_host(pub_parts.hostname, pub_parts.port))
            if pub_parts.port is None:
                _add_host(_format_host(pub_parts.hostname, default_port))

    for loopback in _LOOPBACK_HOSTS:
        _add_host(loopback)
        _add_host(_format_host(loopback, settings.port))
        _add_origin(f"http://{_format_host(loopback, settings.port)}")

    for extra_origin in _split_csv(settings.allowed_origins):
        _add_origin(extra_origin)
    for extra_host in _split_csv(settings.allowed_hosts):
        _add_host(extra_host)

    security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=sorted(allowed_hosts),
        allowed_origins=sorted(allowed_origins),
    )
    return security, frozenset(allowed_hosts), frozenset(allowed_origins)


def _get_audit_state(tool_name: str) -> _McpCallAuditState:
    state = _mcp_call_audit_var.get()
    if state is None:
        return _McpCallAuditState(tool_name=tool_name)
    return state


async def _persist_write_audit(
    db: Any,
    *,
    ctx: TenantContext,
    state: _McpCallAuditState,
    started: float,
) -> None:
    latency_ms = int(round((time.perf_counter() - started) * 1000))
    try:
        await audit_service.record_audit_event(
            user_id=ctx.user_id,
            token_id=ctx.token_id,
            token_name=ctx.token_name,
            source="mcp",
            tool_name=state.tool_name,
            scope=state.scope,
            query_text=state.query_text,
            hit_count=state.hit_count,
            latency_ms=latency_ms,
            status="ok",
            session=db,
            commit=True,
        )
    except Exception as exc:
        await db.rollback()
        state.status = "error"
        state.error_message = "Audit log persistence failed"
        logger.error("MCP write audit failed (%s)", type(exc).__name__)
        raise RuntimeError("Audit log persistence failed") from exc
    state.persisted = True


class AuditedFastMCP(FastMCP):
    """FastMCP subclass auditing every authenticated tools/call at one dispatch boundary."""

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any],
    ) -> Sequence[ContentBlock] | dict[str, Any]:
        ctx = require_tenant_context()
        safe_args = arguments if isinstance(arguments, dict) else {}
        raw_scope = safe_args.get("scope")
        raw_query = safe_args.get("query")
        state = _McpCallAuditState(
            tool_name=name[:120],
            scope=raw_scope if isinstance(raw_scope, str) and raw_scope.strip() else None,
            query_text=(
                raw_query.strip() if isinstance(raw_query, str) and raw_query.strip() else None
            ),
        )
        started = time.perf_counter()
        state_token = _mcp_call_audit_var.set(state)
        call_error: Exception | None = None
        try:
            return await super().call_tool(name, arguments)
        except Exception as exc:
            call_error = exc
            state.status = "error"
            if not state.error_message:
                state.error_message = str(exc)
            raise
        finally:
            _mcp_call_audit_var.reset(state_token)
            if not state.persisted:
                latency_ms = int(round((time.perf_counter() - started) * 1000))
                try:
                    await audit_service.record_audit_event(
                        user_id=ctx.user_id,
                        token_id=ctx.token_id,
                        token_name=ctx.token_name,
                        source="mcp",
                        tool_name=state.tool_name,
                        scope=state.scope,
                        query_text=state.query_text,
                        hit_count=state.hit_count,
                        latency_ms=latency_ms,
                        status=state.status,
                        error_message=state.error_message,
                    )
                except Exception as audit_exc:
                    logger.error("MCP audit persistence failed (%s)", type(audit_exc).__name__)
                    if call_error is None:
                        raise RuntimeError("Audit log persistence failed") from audit_exc


def create_mcp_server(
    *,
    settings: Settings | None = None,
    embed_client_provider: Callable[[], EmbeddingClient] = get_embedding_client,
) -> AuditedFastMCP:
    app_settings = settings or get_settings()
    transport_security, _, _ = build_mcp_transport_security(app_settings)
    mcp = AuditedFastMCP(
        "MemVault",
        instructions=MCP_INSTRUCTIONS,
        stateless_http=True,
        json_response=True,
        streamable_http_path="/mcp",
        transport_security=transport_security,
    )

    @mcp.tool(
        title="List Memory Scopes, Tags & Pinned",
        description=(
            "Inspect the user's memory index: existing scopes ('global' and 'project:<slug>'), "
            "active counts per category, top 25 tags, and pinned memory refs. Call ONCE at "
            "session start or before writing when unsure which project slugs or tags already "
            "exist; do NOT call repeatedly in the same session."
        ),
        annotations=ToolAnnotations(
            title="List Memory Scopes, Tags & Pinned",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def list_memory_scopes_and_tags() -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("list_memory_scopes_and_tags")
        async with get_session_factory()() as db:
            tax = await memory_service.get_taxonomy(db, user_id=ctx.user_id)
        state.hit_count = len(tax.scopes)
        return {
            "scopes": [{"scope": s.scope, "active_count": s.active_count} for s in tax.scopes],
            "categories": [c.model_dump(mode="json") for c in tax.categories],
            "top_tags": [t.model_dump(mode="json") for t in tax.tags[:25]],
            "pinned": [p.model_dump(mode="json") for p in tax.pinned],
        }

    @mcp.tool(
        title="Recall Relevant Memories",
        description=(
            "Search active memories via hybrid semantic + keyword + tag/scope ranking. Call "
            "BEFORE answering questions about user preferences, past decisions, known pitfalls, "
            "workflows, or project conventions. Pass scope='project:<slug>' with "
            "include_global=true inside a known project, or omit query to browse pinned/recent "
            "entries. Returns full Markdown for the top full_content_limit hits and title+ref "
            "stubs for the rest — call get_memories to hydrate."
        ),
        annotations=ToolAnnotations(
            title="Recall Relevant Memories",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def recall_memories(
        query: Annotated[
            str,
            Field(
                description=(
                    "Natural-language question or keywords to search across memory titles, "
                    "bodies, and tags. Pass empty string '' to browse pinned and most recent "
                    "memories."
                ),
            ),
        ] = "",
        scope: Annotated[
            str | None,
            Field(
                description=(
                    "Optional scope filter: 'global' or 'project:<slug>' (e.g. "
                    "'project:acme-web'). Omit to search across all scopes."
                ),
            ),
        ] = None,
        include_global: Annotated[
            bool,
            Field(
                description=(
                    "When scope is 'project:<slug>', also include 'global' memories while "
                    "boosting same-project matches. Defaults to true."
                ),
            ),
        ] = True,
        category: Annotated[
            CategoryLiteral | None,
            BeforeValidator(_normalize_optional_category),
            Field(description=f"Optional category filter. {_CATEGORY_DESC}"),
        ] = None,
        tags: Annotated[
            list[str] | None,
            Field(
                max_length=8,
                description=(
                    "Optional 1–8 lowercase tags used as soft ranking boosts (or hard filter "
                    "if strict_tags=true). Auto-lowercased and leading '#' stripped."
                ),
            ),
        ] = None,
        strict_tags: Annotated[
            bool,
            Field(
                description=(
                    "If true, require every tag in `tags` to match. Keep false (default) so "
                    "minor tag wording differences do not cause zero hits."
                ),
            ),
        ] = False,
        limit: Annotated[
            int,
            Field(
                ge=1,
                le=50,
                description="Maximum number of memories to return (1–50, default 8).",
            ),
        ] = 8,
        full_content_limit: Annotated[
            int,
            Field(
                ge=0,
                le=50,
                description=(
                    "How many top-ranked hits include full Markdown `content` (0–50, default 3). "
                    "Remaining hits return title+ref stubs to save context tokens; call "
                    "get_memories to hydrate stubs."
                ),
            ),
        ] = 3,
    ) -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("recall_memories")
        norm_scope = normalize_scope(scope) if scope and scope.strip() else None
        state.scope = norm_scope or state.scope
        state.query_text = query.strip() or None
        norm_tags = normalize_tags(tags) if tags else []
        embed_client = embed_client_provider()
        async with get_session_factory()() as db:
            res = await memory_service.hybrid_recall(
                db,
                user_id=ctx.user_id,
                embed_client=embed_client,
                query=query,
                scope=norm_scope,
                include_global=include_global,
                category=category,
                tags=norm_tags,
                strict_tags=strict_tags,
                limit=limit,
                full_content_limit=full_content_limit,
            )
            if res.items:
                await memory_service.record_memory_recalls(
                    db,
                    user_id=ctx.user_id,
                    memory_ids=[item.memory.id for item in res.items],
                )
        state.hit_count = res.mcp_payload["total_returned"]
        return res.mcp_payload

    @mcp.tool(
        title="Get Full Memories by Ref or ID",
        description=(
            "Fetch full Markdown content and supersession lineage (supersedes / superseded_by) "
            "for one or more memories in a single batch. Use after recall_memories returns "
            "title-only hits (content_included=false) or to read the full body of a pinned "
            "memory from list_memory_scopes_and_tags."
        ),
        annotations=ToolAnnotations(
            title="Get Full Memories by Ref or ID",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def get_memories(
        ids: Annotated[
            list[str],
            Field(
                min_length=1,
                max_length=20,
                description=(
                    "1–20 memory identifiers to fetch in one batch. Prefer short refs such as "
                    "['M-1', 'M-4'] (case-insensitive); canonical IDs ('mem_...') are also "
                    "accepted."
                ),
            ),
        ],
    ) -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("get_memories")
        async with get_session_factory()() as db:
            items, missing_ids = await memory_service.get_memories_batch(
                db,
                user_id=ctx.user_id,
                ids=ids,
            )
            if items:
                await memory_service.record_memory_recalls(
                    db,
                    user_id=ctx.user_id,
                    memory_ids=[str(item["id"]) for item in items],
                )
        state.hit_count = len(items)
        return {"items": items, "missing_ids": missing_ids}

    @mcp.tool(
        title="Save Durable Memory",
        description=(
            "Store one durable, reusable memory (preference, decision, pitfall, architecture, "
            "workflow, or stable fact), or whenever the user explicitly asks to remember "
            "something. NEVER store ephemeral chat logs, temporary debug traces, greetings, or "
            "raw secrets. If status='duplicate_suspected' is returned with similar[], do NOT "
            "blindly pass force=true — instead call update_memory to refine the existing entry "
            "or re-call save_memory with supersedes_id to replace an outdated conclusion."
        ),
        annotations=ToolAnnotations(
            title="Save Durable Memory",
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    async def save_memory(
        scope: Annotated[str, Field(description=_SCOPE_DESC)],
        category: Annotated[
            CategoryLiteral,
            BeforeValidator(_normalize_required_category),
            Field(description=_CATEGORY_DESC),
        ],
        title: Annotated[
            str,
            Field(
                min_length=1,
                max_length=240,
                description=(
                    "Concise, self-explanatory one-sentence summary (1–240 chars) optimized for "
                    "keyword and semantic recall."
                ),
            ),
        ],
        content: Annotated[
            str,
            Field(
                min_length=1,
                max_length=32000,
                description=(
                    "Self-contained durable Markdown body (1–32000 chars) stating the concrete "
                    "rule, decision, root cause, or facts and why they matter. Never include raw "
                    "passwords, API keys, or bearer tokens."
                ),
            ),
        ],
        tags: Annotated[
            list[str],
            Field(
                max_length=8,
                description=(
                    "0–8 concise lowercase tags (e.g. ['pgvector', 'auth']); auto-lowercased, "
                    "leading '#' stripped, deduplicated. Prefer reusing tags from "
                    "list_memory_scopes_and_tags."
                ),
                json_schema_extra={"default": []},
            ),
        ] = Field(default_factory=list, json_schema_extra={"default": []}),
        pinned: Annotated[
            bool,
            Field(
                description=(
                    "Pin only high-value always-apply rules so they appear in "
                    "list_memory_scopes_and_tags.pinned and get a gentle ranking boost. Default "
                    "false."
                ),
            ),
        ] = False,
        supersedes_id: Annotated[
            str | None,
            Field(
                description=(
                    f"Optional memory being replaced by this new memory. {_REF_OR_ID_DESC} "
                    "Marks the old memory 'superseded' and preserves lineage."
                ),
            ),
        ] = None,
        force: Annotated[
            bool,
            Field(
                description=(
                    "Bypass same-scope similarity duplicate check (sim >= 0.88). Keep false by "
                    "default; set true ONLY after verifying the new entry is genuinely distinct "
                    "from every candidate in `similar[]`."
                ),
            ),
        ] = False,
    ) -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("save_memory")
        started = time.perf_counter()
        norm_scope = normalize_scope(scope)
        state.scope = norm_scope
        cleaned_title = title.strip()
        if not cleaned_title or len(cleaned_title) > 240:
            raise ValueError("title must be between 1 and 240 characters")
        if not content.strip() or len(content) > 32000:
            raise ValueError("content must be between 1 and 32000 characters")
        norm_tags = normalize_tags(tags)
        embed_client = embed_client_provider()

        try:
            async with get_session_factory()() as db:
                created = await memory_service.create_memory(
                    db,
                    user_id=ctx.user_id,
                    scope=norm_scope,
                    category=category,
                    title=cleaned_title,
                    content=content,
                    tags=norm_tags,
                    pinned=pinned,
                    supersedes_id=supersedes_id,
                    force=force,
                    embed_client=embed_client,
                    commit=False,
                )
                state.hit_count = 1
                await _persist_write_audit(db, ctx=ctx, state=state, started=started)
                return {
                    "status": "created",
                    "memory": memory_service.memory_to_item(created.memory).model_dump(
                        mode="json"
                    ),
                    "superseded_id": created.superseded_id,
                    "superseded_ref": created.superseded_ref,
                    "embedding_status": created.embedding_status,
                }
        except DuplicateSuspectedError as dup:
            state.hit_count = len(dup.similar)
            state.status = "ok"
            return {
                "status": "duplicate_suspected",
                "similar": dup.similar,
            }
        except (NotFoundError, ConflictError) as exc:
            raise ValueError(exc.message) from exc

    @mcp.tool(
        title="Update Existing Memory",
        description=(
            "Update an existing memory in place (creates an immutable version revision snapshot "
            "and refreshes embeddings). Use when facts evolve, details are clarified, or "
            "save_memory flagged a duplicate to merge into. Prefer save_memory(supersedes_id=...) "
            "instead when replacing an obsolete decision whose old version should remain visible "
            "as 'superseded'."
        ),
        annotations=ToolAnnotations(
            title="Update Existing Memory",
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def update_memory(
        id: Annotated[str, Field(description=f"Target memory to update. {_REF_OR_ID_DESC}")],
        scope: Annotated[
            str | None,
            Field(description=f"Optional new scope. {_SCOPE_DESC}"),
        ] = None,
        category: Annotated[
            CategoryLiteral | None,
            BeforeValidator(_normalize_optional_category),
            Field(description=f"Optional new category. {_CATEGORY_DESC}"),
        ] = None,
        title: Annotated[
            str | None,
            Field(
                min_length=1,
                max_length=240,
                description="Optional replacement one-sentence title (1–240 chars).",
            ),
        ] = None,
        content: Annotated[
            str | None,
            Field(
                min_length=1,
                max_length=32000,
                description="Optional replacement Markdown body (1–32000 chars).",
            ),
        ] = None,
        tags: Annotated[
            list[str] | None,
            Field(
                max_length=8,
                description="Optional replacement tag list (0–8 tags; replaces existing tags).",
            ),
        ] = None,
        pinned: Annotated[
            bool | None,
            Field(description="Optional pin state toggle (true/false)."),
        ] = None,
        change_note: Annotated[
            str | None,
            Field(
                max_length=500,
                description=(
                    "Short explanation of why this revision was made (recorded in version "
                    "history, <=500 chars)."
                ),
            ),
        ] = None,
    ) -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("update_memory")
        started = time.perf_counter()
        norm_scope = normalize_scope(scope) if scope is not None else None
        if norm_scope is not None:
            state.scope = norm_scope
        cleaned_title: str | None = None
        if title is not None:
            cleaned_title = title.strip()
            if not cleaned_title or len(cleaned_title) > 240:
                raise ValueError("title must be between 1 and 240 characters")
        if content is not None and (not content.strip() or len(content) > 32000):
            raise ValueError("content must be between 1 and 32000 characters")
        norm_tags = normalize_tags(tags) if tags is not None else None
        embed_client = embed_client_provider()

        try:
            async with get_session_factory()() as db:
                updated = await memory_service.update_memory(
                    db,
                    user_id=ctx.user_id,
                    memory_id=id,
                    embed_client=embed_client,
                    scope=norm_scope,
                    category=category,
                    title=cleaned_title,
                    content=content,
                    tags=norm_tags,
                    pinned=pinned,
                    change_note=change_note,
                    commit=False,
                )
                state.scope = updated.memory.scope
                state.hit_count = 1
                await _persist_write_audit(db, ctx=ctx, state=state, started=started)
                return {
                    "status": "updated",
                    "memory": memory_service.memory_to_item(updated.memory).model_dump(
                        mode="json"
                    ),
                    "version": updated.version,
                    "embedding_status": updated.embedding_status,
                }
        except (NotFoundError, ConflictError) as exc:
            raise ValueError(exc.message) from exc

    @mcp.tool(
        title="Forget (Soft-Archive) Memory",
        description=(
            "Soft-archive an obsolete, incorrect, or user-revoked memory so it immediately exits "
            "default recall_memories results (recoverable in the Web UI, not permanently "
            "deleted). Use when the user asks to forget/remove a memory or when a stored rule is "
            "confirmed invalid."
        ),
        annotations=ToolAnnotations(
            title="Forget (Soft-Archive) Memory",
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def forget_memory(
        id: Annotated[str, Field(description=f"Target memory to soft-archive. {_REF_OR_ID_DESC}")],
        reason: Annotated[
            str | None,
            Field(
                max_length=500,
                description=(
                    "Optional short reason why this memory is obsolete or invalid (<=500 chars)."
                ),
            ),
        ] = None,
    ) -> dict[str, Any]:
        ctx = require_tenant_context()
        state = _get_audit_state("forget_memory")
        started = time.perf_counter()
        try:
            async with get_session_factory()() as db:
                archived = await memory_service.archive_memory(
                    db,
                    user_id=ctx.user_id,
                    memory_id=id,
                    reason=reason,
                    commit=False,
                )
                state.scope = archived.scope
                state.hit_count = 1
                await _persist_write_audit(db, ctx=ctx, state=state, started=started)
                return {
                    "status": "archived",
                    "ref": format_memory_ref(archived.seq_num),
                    "id": archived.id,
                    "title": archived.title,
                }
        except (NotFoundError, ConflictError) as exc:
            raise ValueError(exc.message) from exc

    return mcp


def _get_header_values(scope: Scope, target_name: bytes) -> list[str]:
    headers = scope.get("headers") or []
    return [
        raw_value.decode("latin-1")
        for raw_name, raw_value in headers
        if raw_name.lower() == target_name
    ]


def _extract_bearer_token(scope: Scope) -> str | None:
    values = _get_header_values(scope, b"authorization")
    for raw_value in values:
        parts = raw_value.strip().split(" ", 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            token = parts[1].strip()
            return token or None
    return None


async def _send_json_error(
    send: Send,
    status_code: int,
    code: str,
    message: str,
    extra_headers: list[tuple[bytes, bytes]] | None = None,
) -> None:
    body = json.dumps({"error": {"code": code, "message": message}}).encode("utf-8")
    headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    await send({"type": "http.response.start", "status": status_code, "headers": headers})
    await send({"type": "http.response.body", "body": body})


class BearerAuthMcpApp:
    """ASGI wrapper enforcing exact Host/Origin checks and Personal Bearer Token auth."""

    def __init__(
        self,
        inner_app: ASGIApp,
        *,
        allowed_hosts: frozenset[str],
        allowed_origins: frozenset[str],
    ) -> None:
        self._inner_app = inner_app
        self._allowed_hosts = allowed_hosts
        self._allowed_origins = allowed_origins

    def _validate_host(self, scope: Scope) -> str | None:
        host_values = _get_header_values(scope, b"host")
        if len(host_values) != 1:
            return None
        normalized = _normalize_host(host_values[0])
        if normalized is None or normalized not in self._allowed_hosts:
            return None
        return normalized

    def _validate_origin(self, scope: Scope) -> tuple[bool, str | None]:
        origin_values = _get_header_values(scope, b"origin")
        if not origin_values:
            # Native CLI and desktop MCP clients omit Origin.
            return True, None
        if len(origin_values) != 1:
            return False, None
        normalized = _normalize_origin(origin_values[0], require_empty_path=True)
        if normalized is None or normalized not in self._allowed_origins:
            return False, None
        return True, normalized

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._inner_app(scope, receive, send)
            return

        normalized_host = self._validate_host(scope)
        if normalized_host is None:
            await _send_json_error(send, 421, "misdirected_request", "Invalid Host header")
            return

        origin_ok, normalized_origin = self._validate_origin(scope)
        if not origin_ok:
            await _send_json_error(send, 403, "forbidden", "Invalid Origin header")
            return

        plaintext = _extract_bearer_token(scope)
        if not plaintext:
            await _send_json_error(
                send,
                401,
                "unauthorized",
                "Invalid or revoked bearer token",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        digest = hash_api_token(plaintext)
        async with get_session_factory()() as db:
            row = (
                await db.execute(
                    select(ApiToken, User.status)
                    .join(User, User.id == ApiToken.user_id)
                    .where(ApiToken.token_hash == digest)
                )
            ).one_or_none()
            token_row = row[0] if row is not None else None
            user_status = row[1] if row is not None else None

        if (
            token_row is None
            or token_row.revoked_at is not None
            or not constant_time_equals(token_row.token_hash, digest)
        ):
            await _send_json_error(
                send,
                401,
                "unauthorized",
                "Invalid or revoked bearer token",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        if user_status != "active":
            await _send_json_error(
                send,
                401,
                "unauthorized",
                "Account is not active",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        expires_at = token_row.expires_at
        if expires_at is not None and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=UTC)
        if expires_at is not None and expires_at <= datetime.now(UTC):
            await _send_json_error(
                send,
                401,
                "unauthorized",
                "Bearer token has expired",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        # Normalize /mcp/ to /mcp in place so trailing-slash clients never trigger a 307 redirect,
        # lowercase header keys as required by ASGI/Starlette, and forward canonical Host/Origin
        # values so the MCP SDK matches our allowlists.
        normalized_scope = dict(scope)
        rewritten_headers: list[tuple[bytes, bytes]] = []
        for raw_name, raw_value in scope.get("headers") or []:
            lower_name = raw_name.lower()
            if lower_name == b"host":
                rewritten_headers.append((b"host", normalized_host.encode("latin-1")))
            elif lower_name == b"origin" and normalized_origin is not None:
                rewritten_headers.append((b"origin", normalized_origin.encode("latin-1")))
            else:
                rewritten_headers.append((lower_name, raw_value))
        normalized_scope["headers"] = rewritten_headers
        if normalized_scope.get("path") == "/mcp/":
            normalized_scope["path"] = "/mcp"
            raw_path = normalized_scope.get("raw_path")
            if raw_path == b"/mcp/":
                normalized_scope["raw_path"] = b"/mcp"

        ctx_token = set_tenant_context(
            TenantContext(
                user_id=token_row.user_id,
                token_id=token_row.id,
                token_name=token_row.name,
            )
        )
        try:
            await self._inner_app(normalized_scope, receive, send)
        finally:
            reset_tenant_context(ctx_token)
