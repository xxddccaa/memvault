# MemVault v1 — Locked Architecture & API Contract

> Single source of truth shared between `backend/` (FastAPI + MCP Streamable HTTP + PostgreSQL) and `frontend/` (React 19 + Vite + TypeScript + Tailwind CSS v4). Both workstreams MUST adhere strictly to every path, status code, field name, enum, and error envelope defined here.

---

## 1. Domain Model & Taxonomy

### 1.1 Scopes (`scope: string`)
- `"global"` — cross-project personal preferences, infra/proxy conventions, general engineering rules.
- `"project:<slug>"` — project-specific knowledge, where `<slug>` matches `^[a-z0-9][a-z0-9_-]{0,62}$` (lowercased and normalized server-side; spaces/dots replaced by `-`).
- Regex validation: `^(global|project:[a-z0-9][a-z0-9_-]{0,62})$`.

### 1.2 Categories (`category: string`)
Controlled 6-value enum:
- `"preference"` — personal preferences & coding/communication habits
- `"decision"` — architectural decisions & trade-off conclusions
- `"pitfall"` — root causes & hard-won gotchas
- `"architecture"` — system topology, module boundaries, API/DB contracts
- `"workflow"` — operational runbooks, release steps, env setup
- `"fact"` — durable reference facts (ports, hostnames, paths, mappings)

### 1.3 Tags (`tags: string[]`)
- Server normalizes every tag: trim, strip leading `#`, lowercase, replace whitespace with `-`, deduplicate while preserving order, reject empty strings, enforce max 8 tags per memory, each 1–48 chars.

### 1.4 Status (`status: string`)
- `"active"` — participates in default recall
- `"superseded"` — replaced by a newer memory (`superseded_by` points to replacement ID)
- `"archived"` — soft-forgotten via `forget_memory` or UI archive; excluded from default recall, restorable

### 1.5 Short Readable IDs & Per-User Short Refs
- Memories: canonical primary key `mem_<10-char lowercase crockford/alnum>` (e.g. `mem_7x9k2ap4qz`) plus per-user monotonic display ref `M-<seq_num>` (e.g. `M-1`, `M-42`). Deleted numbers are never reused, 409 `duplicate_suspected` responses do not consume numbers, and input parsing is case-insensitive (`M-1` / `m-1`) with 32-bit signed integer bounds (`1..2147483647`).
- Users: `usr_<10-char>`
- Tokens: `tok_<10-char>` (plaintext secret format: `mv_<8-char-prefix>_<32-char-url-safe>`)
- Revisions: `rev_<10-char>`
- Audit logs: `aud_<10-char>`

---

## 2. Database Schema (PostgreSQL 17 + `pgvector` + `pg_trgm`)

All tables managed via Alembic (`backend/alembic/`). Every tenant-owned table has mandatory `user_id` + leading composite index on `user_id`. No cross-tenant leaks allowed.

1. **`users`**:
   - `id TEXT PRIMARY KEY`
   - `username TEXT NOT NULL UNIQUE` (3–40 chars, `^[a-zA-Z0-9_.-]+$`)
   - `password_hash TEXT NOT NULL` (Argon2id via `argon2-cffi`)
   - `next_memory_seq INT NOT NULL DEFAULT 1` (atomic per-user counter allocated via `UPDATE ... RETURNING next_memory_seq - 1` after duplicate check and `supersedes_id` validation)
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`

2. **`api_tokens`**:
   - `id TEXT PRIMARY KEY`
   - `user_id TEXT NOT NULL` (indexed)
   - `name TEXT NOT NULL` (1–80 chars, e.g. `"laptop-cli"`)
   - `token_prefix TEXT NOT NULL` (first 11 chars for UI display, e.g. `"mv_a8f2c910"`)
   - `token_hash TEXT NOT NULL UNIQUE` (`sha256` hex of full plaintext token)
   - `token_ciphertext TEXT` (nullable Fernet ciphertext encrypted with a key derived from `MEMVAULT_SECRET_KEY`; cleared to `NULL` on revoke; legacy pre-upgrade rows have `NULL`)
   - `call_count BIGINT NOT NULL DEFAULT 0`
   - `last_used_at TIMESTAMPTZ`
   - `expires_at TIMESTAMPTZ` (nullable; `NULL` means never expires)
   - `revoked_at TIMESTAMPTZ`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`

3. **`memories`**:
   - `id TEXT PRIMARY KEY`
   - `user_id TEXT NOT NULL`
   - `seq_num INT NOT NULL` (per-user monotonic positive integer; constraints: `ck_memories_seq_num_positive` `seq_num >= 1`, `uq_memories_user_seq_num` `UNIQUE (user_id, seq_num)`)
   - `scope TEXT NOT NULL` (`global` or `project:<slug>`)
   - `category TEXT NOT NULL`
   - `title TEXT NOT NULL` (1–240 chars)
   - `content TEXT NOT NULL` (Markdown, 1–32000 chars)
   - `tags TEXT[] NOT NULL DEFAULT '{}'`
   - `embedding vector(1024)` (nullable — graceful degradation when embed API is down; dimension configurable via `MEMVAULT_EMBED_DIM`, default `1024`)
   - `embedding_model TEXT` (model name that generated `embedding`)
   - `pinned BOOLEAN NOT NULL DEFAULT false`
   - `status TEXT NOT NULL DEFAULT 'active'` (`active` | `superseded` | `archived`)
   - `superseded_by TEXT` (nullable memory ID)
   - `archive_reason TEXT` (nullable)
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Indexes:
     - `idx_memories_user_scope_status_updated` BTREE `(user_id, scope, status, updated_at DESC)`
     - `idx_memories_tags_gin` GIN `(tags)`
     - `idx_memories_title_trgm` GIN `(title gin_trgm_ops)`
     - `idx_memories_content_trgm` GIN `(content gin_trgm_ops)`
     - `idx_memories_embedding_hnsw` HNSW `(embedding vector_cosine_ops)`

4. **`memory_revisions`**:
   - `id TEXT PRIMARY KEY`
   - `memory_id TEXT NOT NULL`
   - `user_id TEXT NOT NULL`
   - `version INT NOT NULL` (1-based monotonic per `memory_id`)
   - `scope TEXT NOT NULL`
   - `category TEXT NOT NULL`
   - `title TEXT NOT NULL`
   - `content TEXT NOT NULL`
   - `tags TEXT[] NOT NULL`
   - `change_note TEXT`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Index: `(user_id, memory_id, version DESC)`

5. **`mcp_audit_logs`**:
   - `id TEXT PRIMARY KEY`
   - `user_id TEXT NOT NULL`
   - `token_id TEXT` (nullable if triggered from Web Recall Playground)
   - `token_name TEXT` (denormalized snapshot for fast display)
   - `source TEXT NOT NULL` (`"mcp"` | `"web"`)
   - `tool_name TEXT NOT NULL` (`list_memory_scopes_and_tags` | `recall_memories` | `get_memories` | `save_memory` | `update_memory` | `forget_memory`)
   - `scope TEXT`
   - `query_text TEXT`
   - `hit_count INT`
   - `latency_ms INT NOT NULL`
   - `status TEXT NOT NULL` (`"ok"` | `"error"`)
   - `error_message TEXT`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
   - Index: `(user_id, created_at DESC)`

---

## 3. Hybrid Recall Engine Contract (RRF 3-Way Fusion)

Embedding text template:
```text
[{scope}] [{category}] tags: {comma_joined_tags}
{title}

{content[:500]}
```

Candidate pool:
- Always filtered by `user_id = :uid` and `status = 'active'` (unless debug explicitly opts in).
- Scope filtering:
  - If `scope` is `"global"`: `scope = 'global'`.
  - If `scope` is `"project:<slug>"` and `include_global=true` (default): `scope IN (:scope, 'global')`.
  - If `scope` is `"project:<slug>"` and `include_global=false`: `scope = :scope`.
  - If `scope` is omitted / `null`: all scopes of this user.
- Category filter: optional exact match `category = :category`.
- Tag filter:
  - If `strict_tags=true` and `tags` non-empty: `tags @> :tags` (hard containment).
  - If `strict_tags=false` (default): tags are a **soft boost signal**, NOT a hard filter.

Scoring & RRF (`k = 60`):
1. **Semantic rank (`semantic_score`)**: cosine similarity `1 - (embedding <=> query_vec)` on rows where `embedding IS NOT NULL` (skipped gracefully if query empty or embedding API unavailable).
2. **Keyword/Trigram rank (`keyword_score`)**: `GREATEST(similarity(title, q), word_similarity(q, title), word_similarity(q, content) * 0.85, CASE WHEN title ILIKE '%q%' OR content ILIKE '%q%' THEN 0.75 ELSE 0 END)` + tag substring match.
3. **Tag & Scope signal (`tag_scope_score`)**:
   - Tag overlap ratio: `|memory.tags ∩ query.tags| / |query.tags|` (0..1)
   - Same-scope bonus: `+0.15` when `scope` specified (`project:*`) and `memory.scope == scope`
   - Pinned bonus: `+0.05` when `pinned = true`
4. **Mild recency signal (`recency_score`)**: `1 / (1 + age_days / 90.0)` weighted gently (`0.08`) so newer decisions edge out older ties.
5. **Final fused score**: weighted RRF combining semantic rank (weight `1.0`), keyword rank (weight `0.9`), plus normalized tag/scope/recency boosts.
   - If `query` is empty (browsing by `scope`/`tags`), rank by `pinned DESC, tag_overlap DESC, updated_at DESC`.

Progressive Disclosure (`recall_memories` output):
- Default `full_content_limit = 3` (configurable 0..limit).
- Top `full_content_limit` results include `content` (full Markdown) and `content_included: true`.
- Remaining results omit `content` (`content: null`, `content_included: false`) and return `id, ref, scope, category, title, tags, pinned, updated_at, score` so the LLM can fetch full detail on demand via `get_memories(ids=[...])`.

---

## 4. REST API Contract (`/api/v1/*`)

### 4.1 Common Conventions
- JSON request/response (`Content-Type: application/json`).
- Error envelope (all 4xx/5xx):
  ```json
  { "error": { "code": "string", "message": "human readable message" } }
  ```
- Auth cookie name: `mv_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` controlled by `MEMVAULT_COOKIE_SECURE`). Signed session token (HMAC-SHA256 / itsdangerous or JWT with `MEMVAULT_SECRET_KEY`, 14-day TTL).
- Health check (no auth): `GET /healthz` → `200 { "status": "ok", "db": "ok", "embed_configured": true, "embed_model": "Qwen3-Embedding-0.6B", "embed_dim": 1024 }`.

### 4.2 Auth Endpoints
- `GET /api/v1/auth/config` → `200 { "registration_enabled": true, "has_users": false, "invite_required": false, "approval_required": false, "public_url": "http://127.0.0.1:8200" }`
- `POST /api/v1/auth/register`
  - Body: `{ "username": "string", "password": "string", "invite_code": "string | null" }` (password ≥ 8 chars)
  - First user bootstraps as active admin (`is_admin=true, status="active"`, sets `mv_session` cookie). Subsequent registrations require a valid `invite_code` and create a `pending` account (`pending_approval=true`) awaiting admin approval via `/api/v1/admin/users/{id}/approve`.
  - `201 { "user": { "id": "usr_...", "username": "...", "is_admin": false, "status": "pending", "created_at": "..." }, "pending_approval": true }`
  - `403` when `users` is non-empty and `invite_code` is missing, invalid, expired, revoked, or exhausted
  - `409` if username exists
  - `429` (`rate_limited`, with `Retry-After` header) when exceeding `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN` per IP per 60s window
- `POST /api/v1/auth/login`
  - Body: `{ "username": "string", "password": "string" }`
  - `200 { "user": { "id": "usr_...", "username": "...", "is_admin": true, "status": "active", "created_at": "..." } }` (sets `mv_session` cookie)
  - `401` on invalid credentials; `403` if account is `pending` or `disabled`
  - `429` (`rate_limited`, with `Retry-After` header) when exceeding `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN` per IP per 60s window
- `POST /api/v1/auth/change-password` → `200 { "user": { "id": "usr_...", "username": "...", "is_admin": true, "status": "active", "created_at": "..." } }` (verifies current password, increments `session_version`, re-issues current session cookie)
- `POST /api/v1/auth/logout` → `204` (clears cookie)
- `GET /api/v1/auth/me` → `200 { "user": { "id": "usr_...", "username": "...", "is_admin": true, "status": "active", "created_at": "..." } }` or `401`

### 4.3 Taxonomy Endpoint
- `GET /api/v1/taxonomy`
  - Optional query params: `scope?`, `category?`, `status?` (default `"active"`, supports `"all"`).
  - Response `200`:
    ```json
    {
      "scopes": [
        { "scope": "global", "active_count": 5, "total_count": 6, "filtered_count": 5 },
        { "scope": "project:acme-web", "active_count": 3, "total_count": 3, "filtered_count": 3 }
      ],
      "categories": [
        { "category": "decision", "count": 4 }
      ],
      "tags": [
        { "tag": "csp", "count": 3 }
      ],
      "status_counts": {
        "active": 8,
        "superseded": 1,
        "archived": 2
      },
      "pinned": [
        { "id": "mem_...", "ref": "M-1", "scope": "global", "category": "preference", "title": "...", "tags": ["proxy"], "updated_at": "..." }
      ],
      "deferred_embedding_count": 0
    }
    ```

### 4.4 Memories Endpoints
- All path IDs (`{id}`), `supersedes_id`, and `q` accept both short refs (`M-1`, case-insensitive; out-of-range integers safely return 404/no match without 500) and canonical `mem_...` IDs. Internal foreign keys (`memory_revisions.memory_id`, `memories.superseded_by`) and `superseded_id` always store/return canonical `mem_...` IDs.
- `GET /api/v1/memories`
  - Query params: `scope?`, `category?`, `tag?`, `status?` (default `"active"`, supports `"all"`), `q?` (also matches exact `seq_num` for `M-<n>` or exact `id` for `mem_...`), `pinned?` (`true`|`false`), `limit?` (default 50, max 200), `offset?` (default 0)
  - Response `200`:
    ```json
    {
      "items": [
        {
          "id": "mem_...",
          "ref": "M-1",
          "scope": "global",
          "category": "preference",
          "title": "...",
          "content": "...",
          "tags": ["proxy"],
          "pinned": false,
          "status": "active",
          "superseded_by": null,
          "archive_reason": null,
          "has_embedding": true,
          "embedding_model": "Qwen3-Embedding-0.6B",
          "created_at": "...",
          "updated_at": "..."
        }
      ],
      "total": 12
    }
    ```
- `POST /api/v1/memories`
  - Body: `{ "scope": "global", "category": "decision", "title": "...", "content": "...", "tags": ["..."], "pinned": false, "supersedes_id": null, "force": false }`
  - Blank/whitespace `supersedes_id` is normalized to `null`. When `supersedes_id` references a non-active (`archived` / `superseded`) memory, returns `409 memory_not_active`.
  - If `force=false`, `supersedes_id` is `null`, and a same-scope active memory has cosine similarity `>= 0.88`, returns `409` (without consuming `next_memory_seq`):
    ```json
    {
      "error": { "code": "duplicate_suspected", "message": "Similar active memory already exists" },
      "similar": [{ "id": "mem_...", "ref": "M-1", "title": "...", "scope": "...", "similarity": 0.92 }]
    }
    ```
  - Otherwise `201 { "memory": MemoryItem, "superseded_id": "mem_..." | null, "superseded_ref": "M-1" | null, "embedding_status": "ok" | "deferred" }`
- `GET /api/v1/memories/{id}`
  - Response `200`:
    ```json
    {
      "memory": MemoryItem,
      "revisions": [
        { "id": "rev_...", "version": 2, "scope": "...", "category": "...", "title": "...", "content": "...", "tags": [...], "change_note": "...", "created_at": "..." }
      ],
      "supersedes": [{ "id": "mem_...", "ref": "M-1", "title": "...", "status": "superseded", "updated_at": "..." }],
      "superseded_by_memory": { "id": "mem_...", "ref": "M-2", "title": "...", "status": "active", "updated_at": "..." } | null
    }
    ```
- `PATCH /api/v1/memories/{id}`
  - Body (all optional): `{ "scope"?, "category"?, "title"?, "content"?, "tags"?, "pinned"?, "change_note"? }`
  - `200 { "memory": MemoryItem, "embedding_status": "ok" | "deferred" }`
- `POST /api/v1/memories/{id}/rollback`
  - Body: `{ "version": 1 }`
  - `200 { "memory": MemoryItem }`
- `POST /api/v1/memories/{id}/archive`
  - Body: `{ "reason"?: "string" }`
  - `200 { "memory": MemoryItem }`
- `POST /api/v1/memories/{id}/restore`
  - `200 { "memory": MemoryItem }`
- `DELETE /api/v1/memories/{id}`
  - Permanent delete (also cleans `memory_revisions`). `204`
- `GET /api/v1/memories/export`
  - Registered before `GET /api/v1/memories/{id}`. Returns current user's memories and revision histories ordered by `seq_num ASC` (no embedding float arrays) with `Content-Disposition: attachment; filename="memvault-backup-YYYYMMDD.json"` and `Cache-Control: no-store`.
  - Response `200`: `{ "schema_version": 1, "exported_at": "...", "items": [{ "ref", "scope", "category", "title", "content", "tags", "pinned", "status", "archive_reason", "created_at", "updated_at", "revisions": [...] }] }`
- `POST /api/v1/memories/import`
  - Body: `{ "backup": MemoryBackupPayload, "conflict_mode": "skip" | "overwrite" }` (max `2000` items per import; `422` otherwise).
  - Deduplicates per `(user_id, scope, category, title)`: `skip` ignores existing titles; `overwrite` updates in-place and appends a revision; new entries allocate fresh short refs `M-N` and write a v1 revision. Attempts batched embedding with graceful `deferred` fallback.
  - Response `200`: `{ "imported": int, "updated": int, "skipped": int, "deferred_embeddings": int }`
- `POST /api/v1/memories/reembed`
  - Backfills missing embeddings for current user's `status == "active"` rows (`embedding IS NULL`).
  - Response `200`: `{ "configured": bool, "processed": int, "succeeded": int, "failed": int, "remaining": int }`

### 4.5 Recall Playground Endpoint
- `POST /api/v1/recall/debug`
  - Body:
    ```json
    {
      "query": "Acme Web CSP sandbox",
      "scope": "project:acme-web",
      "include_global": true,
      "category": null,
      "tags": ["csp"],
      "strict_tags": false,
      "limit": 8,
      "full_content_limit": 3
    }
    ```
  - Response `200`:
    ```json
    {
      "embedding_used": true,
      "latency_ms": 24,
      "results": [
        {
          "rank": 1,
          "memory": MemoryItem,
          "content_included_in_mcp": true,
          "scores": {
            "final_score": 0.0412,
            "semantic_score": 0.87,
            "semantic_rank": 1,
            "keyword_score": 0.64,
            "keyword_rank": 1,
            "tag_overlap": 1.0,
            "scope_bonus": 0.15,
            "recency_score": 0.99,
            "pinned_bonus": 0.0
          }
        }
      ],
      "mcp_preview_payload": {
        "total_returned": 1,
        "embedding_used": true,
        "items": [...]
      }
    }
    ```

### 4.6 API Tokens Endpoints
- `TokenItem` shape: `{ "id", "name", "token_prefix", "call_count", "last_used_at", "expires_at", "is_expired", "can_copy", "revoked_at", "created_at" }` (`token_ciphertext` and `token_hash` are NEVER exposed).
  - `expires_at`: ISO timestamp or `null` (never expires).
  - `is_expired`: `expires_at !== null && expires_at <= now`.
  - `can_copy`: `token_ciphertext !== null && revoked_at === null`.
- `GET /api/v1/tokens` → `200 { "items": [TokenItem] }`
- `POST /api/v1/tokens`
  - Body: `{ "name": "laptop-cli", "expires_in_days": 90 | null }` (`expires_in_days` optional, integer `1–3650`; omitted/`null` means never expires)
  - Response `201`:
    ```json
    {
      "token": {
        "id": "tok_...",
        "name": "laptop-cli",
        "token_prefix": "mv_a1b2c3d4",
        "call_count": 0,
        "last_used_at": null,
        "expires_at": "2027-03-29T00:00:00Z",
        "is_expired": false,
        "can_copy": true,
        "revoked_at": null,
        "created_at": "..."
      },
      "plaintext_token": "mv_a1b2c3d4_..."
    }
    ```
    *(Also persisted Fernet-encrypted in `token_ciphertext` so the owning user can retrieve it on demand until revoked.)*
- `GET /api/v1/tokens/{id}/reveal`
  - Auth: `mv_session` cookie, strictly scoped to `user_id == current_user.id`.
  - Response header includes `Cache-Control: no-store`.
  - Response `200`: `{ "id": "tok_...", "plaintext_token": "mv_a1b2c3d4_..." }`
  - `404` (`not_found`) if missing or owned by another user.
  - `409` (`token_not_copyable`) if revoked, legacy token missing `token_ciphertext`, or decryption fails.
- `DELETE /api/v1/tokens/{id}` → `200 { "token": TokenItem }` (soft-revokes by setting `revoked_at = now()` and clears `token_ciphertext = NULL`, making `can_copy = false`)

### 4.7 MCP Activity Audit Endpoint
- `GET /api/v1/audit`
  - Query params: `tool_name?`, `only_zero_hits?` (`true`|`false`), `limit?` (default 50, max 200), `offset?` (default 0)
  - Response `200`: `{ "items": [AuditLogItem], "total": 42 }`

---

## 5. MCP Protocol Contract (`/mcp` — Stateless Streamable HTTP)

- Endpoint: `POST /mcp` (and standard MCP Streamable HTTP methods handled by official `mcp` Python SDK with `stateless_http=True`, `json_response=True`).
- Auth: `Authorization: Bearer mv_...` header validated before MCP execution; missing/invalid/revoked token returns `401 {"error":{"code":"unauthorized","message":"Invalid or revoked bearer token"}}`, and an expired token (`expires_at <= now`) returns `401 {"error":{"code":"unauthorized","message":"Bearer token has expired"}}` (both with `WWW-Authenticate: Bearer`).
- Updates `api_tokens.call_count` + `last_used_at` asynchronously or on each tool call, and records every tool invocation into `mcp_audit_logs`.
- Server `instructions` concisely teaches connected LLMs:
  1. Read before answering: call `recall_memories` before answering questions about user preferences, past decisions, known pitfalls, workflows, or project conventions (`scope="project:<slug>"`, `include_global=true`); call `list_memory_scopes_and_tags` once when unsure which project slugs or tags exist.
  2. Progressive disclosure: `recall_memories` returns full Markdown for the top 3 hits and title+ref stubs for the rest; call `get_memories(ids=["M-4"])` to hydrate stubs.
  3. Write discipline: call `save_memory` ONLY for durable knowledge or explicit user remember requests — NEVER ephemeral logs, greetings, or raw secrets. On `duplicate_suspected`, prefer `update_memory` or `save_memory(supersedes_id=...)` over `force=true`.
  4. Short refs first: prefer `ref` (e.g. `M-1`) when referencing memories to the user and calling `get_memories`, `update_memory`, `forget_memory`, or `save_memory(supersedes_id)`; full `id` values are also accepted.
- Every tool publishes MCP `ToolAnnotations` (`readOnlyHint=true` on the 3 read tools; `destructiveHint=false` on all 6 tools) and self-describing `inputSchema` parameter descriptions, `category` 6-value `enum`, and numeric/length bounds.

### Exact 6 MCP Tools
1. `list_memory_scopes_and_tags()` → `{ scopes: [{ scope, active_count }], categories, top_tags, pinned }` (`pinned` items include `ref`)
2. `recall_memories(query: str = "", scope: str | None = None, include_global: bool = True, category: CategoryLiteral | None = None, tags: list[str] | None = None, strict_tags: bool = False, limit: int = 8, full_content_limit: int = 3)` → `{ total_returned, embedding_used, items: [{ id, ref, ... }], hint_top_tags: [...] }`
3. `get_memories(ids: list[str])` → accepts 1–20 mixed `M-1` (case-insensitive) and `mem_...` inputs, deduplicates matching entries in first-seen order, and places missing/cross-tenant inputs verbatim in `missing_ids`; returns `{ items: [{ id, ref, scope, category, title, content, tags, pinned, status, superseded_by, superseded_by_ref, supersedes, supersedes_refs, created_at, updated_at }], missing_ids: [...] }`
4. `save_memory(scope: str, category: CategoryLiteral, title: str, content: str, tags: list[str] = [], pinned: bool = False, supersedes_id: str | None = None, force: bool = False)` → `{ status: "created" | "duplicate_suspected", memory?, similar?: [{ id, ref, title, scope, similarity }], superseded_id?, superseded_ref?, embedding_status? }`
5. `update_memory(id: str, scope: str | None = None, category: CategoryLiteral | None = None, title: str | None = None, content: str | None = None, tags: list[str] | None = None, pinned: bool | None = None, change_note: str | None = None)` → `{ status: "updated", memory, version, embedding_status }`
6. `forget_memory(id: str, reason: str | None = None)` → `{ status: "archived", ref, id, title }`

---

## 6. Environment Variables (12-Factor Ready)

| Variable | Default | Purpose |
| --- | --- | --- |
| `MEMVAULT_DATABASE_URL` | required | Async SQLAlchemy URL (`postgresql+asyncpg://...`) |
| `MEMVAULT_TEST_DATABASE_URL` | optional | Separate PG database for `pytest` |
| `MEMVAULT_SECRET_KEY` | required | Cookie session signing secret (≥32 chars) |
| `MEMVAULT_EMBED_BASE_URL` | `""` | OpenAI-compatible base URL (e.g. `http://127.0.0.1:8000/v1`) |
| `MEMVAULT_EMBED_API_KEY` | `""` | Optional Bearer key for embedding endpoint |
| `MEMVAULT_EMBED_MODEL` | `"Qwen3-Embedding-0.6B"` | Embedding model ID |
| `MEMVAULT_EMBED_DIM` | `1024` | Vector column dimension |
| `MEMVAULT_EMBED_SEND_DIMENSIONS` | `false` | Send `"dimensions": MEMVAULT_EMBED_DIM` in `/embeddings` payload for cloud APIs |
| `MEMVAULT_HOST` | `"127.0.0.1"` | Bind host |
| `MEMVAULT_PORT` | `8200` | Bind port |
| `MEMVAULT_ALLOW_REGISTRATION` | `"false"` (in `.env.example`; code default `true`) | Allow new signups after first user |
| `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN` | `15` | Per-IP 60s sliding-window limit for `/auth/login` and `/auth/register` (`0` disables) |
| `MEMVAULT_TRUSTED_PROXIES` | `""` | Comma-separated trusted proxy IPs/CIDRs permitted to supply `X-Forwarded-For` (Uvicorn runs with `--no-proxy-headers`, so this is the sole trust config; empty ignores forwarded headers, and Compose/Caddy must specify the actual peer IP/CIDR seen by the app) |
| `MEMVAULT_COOKIE_SECURE` | `"false"` | Set `"true"` behind HTTPS in production |
| `MEMVAULT_PUBLIC_URL` | `"http://127.0.0.1:8200"` | Displayed in MCP config copy snippets |
| `MEMVAULT_FRONTEND_DIST` | `"../frontend/dist"` | Static SPA dir served by FastAPI when present |
