# AGENTS.md

面向开源协作者与 AI Agent 的仓库工作契约。会话开始时先读 `.agent-forge/STATE.md` 与 `.agent-forge/constitution.md`（按需查阅 `Status: Active` 的 `.agent-forge/decisions/`），再核对本文件中的目录边界、领域不变量、命令与隐私红线。

## 1. Overview & Stack

MemVault 是面向多 Agent 协作的自托管长期记忆库，采用单进程 FastAPI 同时承载 REST API、Stateless MCP Streamable HTTP 与静态 SPA 托管。

- **后端**：Python 3.12 / FastAPI / SQLAlchemy Async (`asyncpg`) / Alembic / Pydantic v2 / `uv`
- **存储与检索**：PostgreSQL 17 + `pgvector` (HNSW 余弦索引) + `pg_trgm` (GIN 词面三元组索引)
- **MCP 协议**：Official `mcp` Python SDK（`POST /mcp`，`stateless_http=True`, `json_response=True`）
- **前端**：React 19 / TypeScript / Vite / Tailwind CSS v4 / TanStack Query / Vitest / `pnpm`
- **部署**：Docker Compose (`deploy/`) + Caddy HTTPS 反代模板

## 2. Repository Map & Boundaries

| 路径 | 职责 | 边界与禁忌 |
| :--- | :--- | :--- |
| `backend/app/` | FastAPI 入口、ORM 模型、REST 路由、MCP 工具、安全鉴权、混合召回与维护 CLI (`app.cli`) | 严禁把 `user_id` 暴露为 MCP 工具参数；所有租户表查询必须带 `user_id` 条件 |
| `backend/alembic/` | PostgreSQL 17 Schema 与增量迁移（`0001_initial` ~ `0005_session_and_insights`） | 仅通过新增 Alembic revision 演进结构；禁止静默修改已发布迁移 |
| `backend/tests/` | 基于专用回环 PG 17 测试库的集成与回归测试（`conftest.py` 含确定性 `FakeEmbeddingClient`） | 测试夹具不得写入真实凭据、私网地址或个人业务项目名 |
| `frontend/src/` | React 19 SPA：API 客户端、工作台、召回测试台、记忆洞察、Token 与接入、用户与邀请码管理、调用日志、`tokens.css` 主题 | 禁止引入 `rehype-raw` 或外部 CDN 字体/脚本/图片；禁止在前端缓存明文 Token |
| `deploy/` | `Dockerfile`、`docker-compose.yml`、`Caddyfile.example` | 严禁硬编码密钥；Compose 缺失必填环境变量时应直接失败 |
| `docs/` | 锁定契约 [`API_CONTRACT.md`](docs/API_CONTRACT.md)、离线交互手册 HTML 与本地零 CDN SVG 资产 | 仅存放脱敏后的通用开源示例；不提交任务过程临时文档 |
| `.runtime/` | 本地运行态目录（本地 `.env`、日志、PID、启动脚本等） | 已被 `.gitignore` 与 `.dockerignore` 双重忽略，严禁入库或打进镜像 |

## 3. Core Domain & Invariants

1. **三层分类模型**：
   - `scope`：`global` 或 `project:<slug>`，正则 `^(global|project:[a-z0-9][a-z0-9_-]{0,62})$`（服务端统一转小写、空白/点号转 `-`）。
   - `category`：6 值强枚举：`preference` / `decision` / `pitfall` / `architecture` / `workflow` / `fact`。
   - `tags`：每条 0–8 个；服务端 trim、去前导 `#`、转小写、空白转 `-`、保序去重（单标签 1–48 字符）。
2. **双格式标识（短号 `M-N` + 规范主键 `mem_...`）**：
   - 每位用户维护原子递增计数器 `users.next_memory_seq`，记忆表拥有 `UNIQUE (user_id, seq_num)` 与 `seq_num >= 1`。
   - API 路径、MCP `get_memories`/`update_memory`/`forget_memory`/`supersedes_id` 与搜索 `q` 均接受大小写不敏感的短号 `M-N`（32 位有符号正整数 `1..2147483647`）及规范 `mem_...`；超界或非法格式安全返回 404/空结果，禁止 500。
   - 内部外键（`memory_revisions.memory_id`、`memories.superseded_by`）始终存储规范 `mem_...`；删除不复用旧编号，409 `duplicate_suspected` 不消耗编号。
3. **6 个原子 MCP 工具**：`list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`（均带 `ToolAnnotations` 与字段级 `inputSchema` 描述/枚举）。工具面保持最小收敛，禁止无充分理由膨胀工具数量。
4. **RRF 混合召回与优雅降级**：
   - 候选池强制 `user_id = :uid` 且 `status = 'active'`；`project:<slug>` 默认含 `global`（`include_global=true`）。
   - `k = 60`：语义向量 HNSW（`w = 1.00`）+ `pg_trgm` 词面与标签（`w = 0.90`）+ 温和破平局加权（`(tag_overlap * 0.35 + scope_bonus + pinned_bonus + recency * 0.08) / 60`）。
   - Embedding 未配置、超时、503 或返回非法/非有限向量时，写入仍成功（`embedding_status="deferred"`），召回自动降级为词法 + 标签/作用域（`embedding_used=false`），绝不阻塞调用方。
   - 渐进披露：默认前 `full_content_limit=3` 条返回完整 Markdown 正文，其余条目 `content: null`、`content_included: false`，按需 `get_memories`。
5. **多租户与 Token 安全**：
   - `user_id` 由 `BearerAuthMcpApp` 从 Bearer Token SHA-256 哈希反查并写入 `ContextVar`，不对模型暴露。
   - `api_tokens` 支持 `expires_at`（过期返回 401 `Bearer token has expired`）；`token_ciphertext` 使用由 `MEMVAULT_SECRET_KEY` 派生的 Fernet 密钥加密存储以支持 `/api/v1/tokens/{id}/reveal` 回显复制（响应头 `Cache-Control: no-store`）；吊销立即置 `revoked_at` 并清空 `token_ciphertext = NULL`。
   - 注册与账号治理：空库首用户自动成为管理员并激活；后续用户注册须持有有效一次性/限次邀请码并进入 `pending` 审批队列，由管理员在 `/api/v1/admin/*` 批准/拒绝/停用/重置密码；修改或重置密码会递增 `users.session_version` 使旧会话 Cookie 立即失效。`/api/v1/auth/login` 与 `/register` 受 `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN`（默认 `15`/分钟，`0` 关闭）滑动窗口 IP 限流保护（返回 `429 rate_limited` + `Retry-After`）。
   - 云端 Embedding API 可通过 `MEMVAULT_EMBED_SEND_DIMENSIONS=true` 在 `/embeddings` 请求体附带 `dimensions: MEMVAULT_EMBED_DIM`（默认 `false` 兼容本地 vLLM/Ollama）。
   - 备份与免 SSH 补算：`GET /api/v1/memories/export`、`POST /api/v1/memories/import`（上限 `2000` 条，支持 `skip`/`overwrite`）与 `POST /api/v1/memories/reembed`（配合 `GET /api/v1/taxonomy` 的 `deferred_embedding_count`）。

## 4. Local Runtime Convention (`.runtime/`)

- 本机开发/调试产生的 `.env`、服务日志、PID 文件、临时启动脚本一律放入仓库根目录 `.runtime/`。
- `.runtime/` 已被 `.gitignore` 与 `.dockerignore` 排除，避免敏感配置混入提交或容器构建上下文。
- 部署例外：`deploy/docker-compose.yml` 第 26 行（`env_file: ../.env`）固定读取仓库根目录 `.env`；仅本地非容器开发与测试命令读取 `.runtime/.env`。
- 禁止在命令行输出、测试日志、提交信息或文档中打印 `.env`、数据库连接串、Token 或密钥原文。

## 5. Development, Migrations & Verification Commands

### 环境与测试库保护约束

- 后端 `pytest` 强校验 `MEMVAULT_TEST_DATABASE_URL`：
  - 主机必须为回环地址（`127.0.0.1` / `localhost` / `::1`）；
  - 库名必须为 `test`、`test_*` 或 `*_test`；
  - PostgreSQL 主版本必须为 17 且具备 `vector`、`pg_trgm` 扩展；
  - 不得与 `MEMVAULT_DATABASE_URL` 指向同一数据库。
- 变更依赖须保持锁文件一致（`backend/uv.lock`、`frontend/pnpm-lock.yaml`）；未经明确需求禁止引入新依赖。

### 常用命令（从仓库根目录执行）

```bash
# 加载本地开发环境变量（勿 echo 打印文件内容）
set -a && source .runtime/.env && set +a

# 后端同步、迁移、开发启动与向量补算
cd backend && uv sync --python 3.12
cd backend && uv run alembic upgrade head
cd backend && uv run uvicorn app.main:app --host 127.0.0.1 --port 8200 --no-proxy-headers --reload
cd backend && uv run python -m app.cli reembed        # 加 --all 强制重算
cd backend && uv run python -m app.cli reset-password <username>

# 后端 Lint 与测试
cd backend && uv run ruff check app tests && uv run pytest -q

# 前端安装、类型检查、单测与构建（测试务必加 CI=true 避免 watch 挂起）
cd frontend && pnpm install --frozen-lockfile
cd frontend && pnpm typecheck && CI=true pnpm test && pnpm build

# Docker Compose 编排（部署例外：deploy/docker-compose.yml:26 要求根目录 .env；默认忽略本地 MEMVAULT_DATABASE_URL，连接内置 postgres 服务）
docker compose --env-file .env -f deploy/docker-compose.yml up --build -d
```

- 在无外网的隔离 worktree 中若缺少 `frontend/node_modules`，可使用 `cd frontend && pnpm install --frozen-lockfile --offline`。
- 执行验证或测试命令时保持前台同步退出，不要放到后台进程中遗留孤儿任务。

## 6. Open-Source Privacy & Hygiene Rules（硬红线）

严禁向任何被 Git 跟踪的文件（源码、测试夹具、文档、示例配置、HTML 演示页、提交信息）写入：

- 个人代理端口、非公开内网/公网 IP、固定 SSH 主机别名或私有域名；
- 内部非公开项目名、业务代号或个人私有工具名；
- 真实密钥、API Key、Bearer Token、密码或含凭据的 `DATABASE_URL`；
- 本机家目录绝对路径（例如 `<home>/...` 必须用环境变量或相对路径代替，严禁出现真实个人用户名路径）。

文档与测试统一使用中性开源示例（如 `project:acme-web`、`project:billing-api`、`http://127.0.0.1:8000/v1`、`laptop-cli`）。提交前可执行隐藏文件敏感词扫描（排除 `.git`、依赖与构建产物以及 lockfile 的哈希数字误报），确认零命中。

## 7. Frontend Aesthetics Baseline

- **单强调色系统**：严格复用 `frontend/src/styles/tokens.css` 的矿物青 OKLCH 阶梯（`--accent`、`--bg`、`--surface`、`--muted`、`--border`、`--border-control`），遵循 90/9/1 克制用色，禁止彩虹标签或渐变紫装饰。
- **明暗双主题**：所有新增界面与内联 SVG 必须同时适配浅色与 `html[data-theme="dark"]`，正文与表单控件边界保持高对比可读。
- **零外部 CDN**：图标、字体栈、文档示意图与 HTML 手册均须离线可用，严禁外链 CDN 资源。
- **安全 Markdown 渲染**：仅允许安全渲染链路，严禁启用 `rehype-raw` 或把用户/记忆内容作为原始 HTML 注入 DOM。
