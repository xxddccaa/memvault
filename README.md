<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/memvault-logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/memvault-logo-light.svg" />
  <img src="docs/assets/memvault-logo-light.svg" alt="MemVault — Multi-Tenant Agent Memory · MCP" width="376" height="68" />
</picture>

面向多 Agent 协作的自托管长期记忆库，基于 **PostgreSQL 17**（`pgvector` + `pg_trgm`）、**FastAPI**、**MCP Streamable HTTP**（`/mcp`）与 **React 19** 单进程构建。

<p>
  <img src="docs/assets/badge-python.svg" alt="Python 3.12" height="20" />
  <img src="docs/assets/badge-postgres.svg" alt="PostgreSQL 17: pgvector · pg_trgm" height="20" />
  <img src="docs/assets/badge-mcp.svg" alt="MCP: Streamable HTTP" height="20" />
  <img src="docs/assets/badge-react.svg" alt="Web UI: React 19 · Vite" height="20" />
  <img src="docs/assets/badge-deploy.svg" alt="Deploy: Docker · Caddy" height="20" />
</p>

[核心特性](#核心特性) · [系统架构](#系统架构) · [Web 控制台](#web-控制台) · [目录结构](#目录结构) · [快速启动](#快速启动) · [MCP 客户端接入](#mcp-客户端接入) · [维护 CLI](#维护-cli) · [测试与校验](#测试与校验) · [Docker 部署](#docker-部署与-https-反代) · [文档索引](#项目文档索引)

## 核心特性

| 维度 | 能力说明 |
| :--- | :--- |
| 三层领域模型 | `scope`（`global` 或 `project:<slug>`）/ `category`（6 选 1 枚举：`preference`、`decision`、`pitfall`、`architecture`、`workflow`、`fact`）/ `tags`（最多 8 个归一化短标签）；规范 ID 为 `mem_`、`usr_`、`tok_`、`rev_`、`aud_` 前缀，并为每位用户提供单调递增短号 `M-1`（与 `mem_...` 双格式兼容） |
| 三路混合召回 | RRF（`k=60`）融合向量语义（`pgvector` HNSW，权重 `1.0`）、词法三元组（`pg_trgm`，权重 `0.9`）、标签/作用域/置顶加权与温和时间衰减；Embedding 端点未配置或不可用时自动降级至词法召回 |
| 渐进披露 | `recall_memories` 默认仅返回 Top-3（`full_content_limit=3`）完整 Markdown 正文，其余条目返回元数据与分数，按需调用 `get_memories(ids=[...])` 拉取全文，控制上下文 token 开销 |
| 6 个原子 MCP 工具 | `list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`（全自解释命名 + `ToolAnnotations` + 参数级 Schema/Enum；软归档可恢复，替代链路通过 `superseded_by` 追踪） |
| 多租户隔离与 Token | 全表强制 `user_id` 作用域隔离；Argon2id 口令哈希与 HttpOnly `mv_session` Cookie；Bearer Token（`mv_...`）支持有效期 `expires_at`、吊销清密、SHA-256 校验与基于 `MEMVAULT_SECRET_KEY` 的 Fernet 加密密文存储（支持 Web 控制台回显复制，历史无密文行除外） |
| 单进程交付 | FastAPI 同时承载 `/mcp`、`/api/v1` 与 `frontend/dist` 静态 SPA 托管（`GET /healthz` 无需鉴权），零额外前端运行时进程 |

## 系统架构

```mermaid
flowchart LR
  MCP["MCP 客户端<br/>Antigravity / Claude Code / Codex / Cursor"] -->|POST /mcp<br/>Bearer mv_...| API
  WEB["浏览器 Web 控制台<br/>React 19 SPA"] -->|/api/v1/* & SPA<br/>mv_session Cookie| API

  subgraph API["FastAPI 单进程服务 (127.0.0.1:8200)"]
    R_MCP["MCP Streamable HTTP (/mcp)"]
    R_REST["REST API (/api/v1/*, /healthz)"]
    R_SPA["静态托管 (frontend/dist)"]
  end

  API --> DB[("PostgreSQL 17<br/>pgvector HNSW + pg_trgm GIN")]
  API -.可选 OpenAI 兼容接口.-> EMB["Embedding 服务<br/>默认 Qwen3-Embedding-0.6B"]
```

## Web 控制台

| 模块 | 职责与核心能力 |
| :--- | :--- |
| **工作台** | 按 `scope` / `category` / `tags` / 状态（活跃、已替代、已归档）浏览与筛选记忆，支持置顶、Markdown 预览编辑、修订历史与替代链查看、JSON 备份导出/导入（无向量轻量备份、支持跳过/覆盖策略）与待向量化一键补算 |
| **召回测试** | 复现三路混合召回过程，实时检查 `semantic` / `keyword` / `tag_scope` / `recency` 分量与 Top-3 渐进披露结果，一键跳转至工作台详情 |
| **Token 与接入** | 创建、查看、复制与吊销 Personal Bearer Token（支持设置过期时间），自动生成 Antigravity、Claude Code、Codex、Cursor 四类客户端接入片段 |
| **调用日志** | 审计来自 `mcp` 与 `web` 的工具调用记录（工具名、作用域、查询词、命中数、耗时、状态与错误信息） |

## 目录结构

```text
memvault/
├── backend/
│   ├── alembic/                 # 数据库迁移（0001_initial, 0002_token_expiry_and_ciphertext, 0003_memory_short_ref）
│   ├── alembic.ini
│   ├── app/
│   │   ├── cli.py               # 维护 CLI（reembed / reset-password）
│   │   ├── config.py            # 环境变量与校验配置
│   │   ├── db.py                # SQLAlchemy AsyncSession 与连接池
│   │   ├── deps.py              # 鉴权与依赖注入
│   │   ├── exceptions.py        # 统一错误信封
│   │   ├── main.py              # FastAPI 入口、/mcp 挂载与 frontend/dist 静态托管
│   │   ├── mcp_server.py        # 6 个 MCP 工具与 Streamable HTTP 安全校验
│   │   ├── models.py            # ORM 模型（users, api_tokens, memories, memory_revisions, mcp_audit_logs）
│   │   ├── routers/             # auth, health, memories, recall, taxonomy, tokens, audit
│   │   ├── schemas.py           # Pydantic 请求/响应契约
│   │   ├── security.py          # Argon2id、Session 签名与 Fernet Token 加解密
│   │   └── services/            # embedding, memory_service, audit_service
│   ├── pyproject.toml
│   ├── tests/                   # 鉴权/Token、混合召回、MCP HTTP 与租户隔离测试
│   └── uv.lock
├── frontend/
│   ├── index.html               # 首帧防闪烁主题脚本、meta 与图标/manifest 入口
│   ├── package.json
│   ├── pnpm-lock.yaml
│   ├── public/                  # favicon.svg, favicon.ico, apple-touch-icon.png, icon-192/512.png, site.webmanifest
│   ├── src/
│   │   ├── App.tsx              # 桌面侧栏、移动抽屉与路由外壳
│   │   ├── api/                 # Fetch 客户端与类型定义
│   │   ├── components/
│   │   │   ├── ui/              # BrandMark 及基础语义化 UI 组件
│   │   │   └── workspace/       # TaxonomySidebar, MemoryListPane, MemoryDetailPane, MemoryEditor
│   │   ├── hooks/               # useAuth, useTheme
│   │   ├── lib/                 # 领域常量、校验与 MCP 配置生成器
│   │   ├── pages/               # AuthPage, WorkspacePage, RecallPlaygroundPage, TokensPage, ActivityPage
│   │   ├── styles/              # tokens.css（OKLCH 矿物青单强调色）与 global.css
│   │   └── __tests__/           # auth, branding, pages, workspace 测试用例
│   ├── tsconfig.json
│   ├── vite.config.ts           # 开发代理 /api、/mcp、/healthz -> 127.0.0.1:8200
│   └── vitest.config.ts
├── deploy/
│   ├── Caddyfile.example        # HTTPS 反向代理示例
│   ├── docker-compose.yml       # 应用与 PostgreSQL 17 编排
│   └── Dockerfile
├── docs/
│   ├── API_CONTRACT.md          # 锁定领域模型、Schema、REST 与 MCP 契约
│   ├── 2026-12-29-001-mcp-domain-guide.html  # MCP 领域模型与 Agent 使用手册（离线 HTML）
│   └── assets/                  # 品牌 Mark、明暗自适应 Logo 与本地零 CDN SVG 徽章
├── .dockerignore                # 容器构建上下文排除清单（忽略 .runtime/、.env*、docs/ 等）
├── .env.example
├── .runtime/                    # 本地运行态目录（可选，存 .env、日志、PID；已被 Git 与 Docker 忽略）
├── AGENTS.md                    # 开源协作与 AI Agent 工作契约
├── Makefile
└── README.md
```

## 快速启动

### 1. 环境准备与 `.env` 配置

```bash
mkdir -p .runtime
cp .env.example .runtime/.env
```

本地非容器开发与测试的 `.env`、运行日志、PID 与启动脚本统一放入 `.runtime/`（已被 `.gitignore` 与 `.dockerignore` 排除，避免敏感运行态进入仓库或 Docker 构建上下文）。**部署例外**：`deploy/docker-compose.yml` 第 26 行（`env_file: ../.env`）固定读取仓库根目录 `.env`，使用 Docker Compose 时仍需在根目录维护 `.env`。

编辑 `.runtime/.env`（Compose 部署时为根目录 `.env`）并填写关键变量（启动时拒绝空值与示例占位符）：

| 变量名 | 说明 | 默认/示例 |
| :--- | :--- | :--- |
| `MEMVAULT_SECRET_KEY` | Session 签名与 Token Fernet 加密密钥（32+ 字符） | `openssl rand -hex 32` |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Docker Compose Postgres 凭据（密码建议纯十六进制/字母数字） | `memvault` / `openssl rand -hex 24` / `memvault` |
| `MEMVAULT_DATABASE_URL` | 本地非 Docker 后端数据库连接串（需启用 `pgvector` 与 `pg_trgm`） | `postgresql+asyncpg://...` |
| `MEMVAULT_TEST_DATABASE_URL` | 后端测试库连接串 | `postgresql+asyncpg://...` |
| `MEMVAULT_DOCKER_DATABASE_URL` | 仅 Compose 可选覆盖（对接外部托管库时设置） | 空（默认连 Compose `postgres`） |
| `MEMVAULT_EMBED_BASE_URL` | 可选 OpenAI 兼容 Embedding 服务 Base URL（留空自动降级为词法召回） | 默认空（示例：`http://127.0.0.1:8000/v1`） |
| `MEMVAULT_EMBED_API_KEY` | 可选 Embedding 服务 API Key（无鉴权本地端点可留空） | 默认空 |
| `MEMVAULT_EMBED_MODEL` | 可选 Embedding 模型名 | `Qwen3-Embedding-0.6B` |
| `MEMVAULT_EMBED_DIM` | 可选 Embedding 向量维度（须为正整数） | `1024` |
| `MEMVAULT_EMBED_SEND_DIMENSIONS` | 是否在 `/embeddings` 请求体附带 `dimensions` 字段（适配 OpenAI / 百炼等云端 API；本地 vLLM/Ollama 保持 `false`） | `false` |
| `MEMVAULT_HOST` / `MEMVAULT_PORT` | 服务监听地址与端口 | `127.0.0.1` / `8200` |
| `MEMVAULT_PUBLIC_URL` | 对外暴露的基准地址（用于 MCP 接入片段拼接） | `http://127.0.0.1:8200` |
| `MEMVAULT_ALLOW_REGISTRATION` | 是否开放公开注册（`.env.example` 默认 `false`；首个用户总是允许初始化注册，建号后锁定对外注册） | `false` |
| `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN` | `/api/v1/auth/login` 与 `/register` 的每 IP 60s 滑动窗口限流（`0` 关闭） | `15` |
| `MEMVAULT_TRUSTED_PROXIES` | 允许提供 `X-Forwarded-For` 的可信反代 IP/CIDR（逗号分隔；Uvicorn 启动带 `--no-proxy-headers`，此项为唯一信任配置；留空忽略转发头并按直连对端限流） | 空 |
| `MEMVAULT_COOKIE_SECURE` | HTTPS 部署下设为 `true` | `false` |
| `MEMVAULT_ALLOWED_ORIGINS` / `MEMVAULT_ALLOWED_HOSTS` | 可选逗号分隔的额外 MCP Origin/Host 白名单 | 空 |
| `MEMVAULT_FRONTEND_DIST` | FastAPI 托管的前端构建产物路径 | `../frontend/dist` |

### 2. 启动后端

```bash
cd backend
uv sync --python 3.12
set -a && source ../.runtime/.env && set +a
uv run alembic upgrade head
uv run uvicorn app.main:app --host 127.0.0.1 --port 8200 --no-proxy-headers
```

也可在仓库根目录使用 `Makefile` 快捷命令（`Makefile` 不会自动加载环境变量；`make backend-migrate` 与 `make backend-dev` 前需先在当前 shell 加载 `.runtime/.env`）：

```bash
set -a && source .runtime/.env && set +a
make backend-sync
make backend-migrate
make backend-dev
```

### 3. 前端开发与生产构建

```bash
cd frontend
pnpm install
pnpm dev       # 本地开发（默认 :5173，代理 /api、/mcp、/healthz -> http://127.0.0.1:8200）
pnpm build     # 生产构建输出至 frontend/dist
```

生产环境下执行 `pnpm build` 后，无需额外 Node 进程：FastAPI 会自动托管 `MEMVAULT_FRONTEND_DIST`（默认 `../frontend/dist`）中的 SPA 页面、`favicon.svg`、`favicon.ico`、`apple-touch-icon.png`、`icon-192.png`、`icon-512.png` 与 `site.webmanifest`。

## MCP 客户端接入

登录 Web 控制台后，在 **Token 与接入** 页面创建 Personal Bearer Token（`mv_...`），将任意支持 Streamable HTTP 的 MCP 客户端指向 `POST ${MEMVAULT_PUBLIC_URL}/mcp` 并携带请求头 `Authorization: Bearer mv_...`：

```json
{
  "mcpServers": {
    "agent_memory": {
      "url": "http://127.0.0.1:8200/mcp",
      "headers": {
        "Authorization": "Bearer mv_YOUR_TOKEN"
      }
    }
  }
}
```

常见客户端差异（如 Antigravity 使用 `serverUrl`、Claude Code 支持 `claude mcp add --transport http` 与 `.mcp.json`、Codex 使用 `~/.codex/config.toml`、Cursor 使用 `.cursor/mcp.json`）均可在控制台 **Token 与接入** 页面一键复制对应片段。

## 维护 CLI

补齐缺失的向量索引、强制全量重算 Embedding（例如切换 `MEMVAULT_EMBED_MODEL` 后），或重置已有账号密码（Argon2id）：

```bash
cd backend
uv run python -m app.cli reembed
uv run python -m app.cli reembed --all
uv run python -m app.cli reset-password <username>
```

## 开源许可与 CI

- 许可证：MIT（见根目录 [`LICENSE`](LICENSE)）。
- 持续集成：[`.github/workflows/ci.yml`](.github/workflows/ci.yml) 并行执行后端（PG 17 + `pgvector`、`ruff`、`pytest`）与前端/卫生检查（`typecheck`、`vitest`、`build`、秘密与本机路径扫描）。

## 测试与校验

以下两个命令块均从仓库根目录独立执行。后端测试依赖回环地址上的专用 PostgreSQL 17 测试库（库名需为 `test`、`test_*` 或 `*_test`，可用 `pgvector` 与 `pg_trgm` 扩展，且不能与 `MEMVAULT_DATABASE_URL` 指向同一库）；运行 `pytest` 或 `make backend-test` 前需先导出 `MEMVAULT_TEST_DATABASE_URL`（`Makefile` 不会自动加载 `.runtime/.env`）。

后端 Lint 与测试（从仓库根目录执行）：

```bash
set -a && source .runtime/.env && set +a
cd backend
uv run ruff check app tests
uv run pytest -q
```

前端类型检查、单测与生产构建（从仓库根目录执行）：

```bash
cd frontend
pnpm typecheck
CI=true pnpm test
pnpm build
```

## Docker 部署与 HTTPS 反代

**部署例外说明**：与本地开发使用 `.runtime/.env` 不同，`deploy/docker-compose.yml` 第 26 行（`env_file: ../.env`）要求部署用环境变量文件位于仓库根目录 `.env`。

启动前请为 `MEMVAULT_SECRET_KEY` 与 `POSTGRES_PASSWORD` 生成唯一随机值（应用会拒绝空值与示例占位符，Compose 在任一变量缺失时直接失败）。Docker Compose 默认忽略本地 `MEMVAULT_DATABASE_URL`（`127.0.0.1`）并自动连接内置 `postgres` 服务；仅在对接外部托管数据库时显式设置 `MEMVAULT_DOCKER_DATABASE_URL`（若密码含 URL 保留字符，请改用已 URL 编码的 `MEMVAULT_DOCKER_DATABASE_URL`）：

```bash
cp .env.example .env
# 编辑 .env，设置：
#   MEMVAULT_SECRET_KEY=$(openssl rand -hex 32)
#   POSTGRES_PASSWORD=$(openssl rand -hex 24)
# 如需连接外部数据库，显式设置 MEMVAULT_DOCKER_DATABASE_URL。

docker compose --env-file .env -f deploy/docker-compose.yml up --build -d
```

如需在同机 Docker 内一并自托管 CPU 友好的 `Qwen3-Embedding-0.6B`（1024 维，基于轻量 `llama.cpp` 服务端，仅约 610 MB 模型文件），先下载官方 GGUF 权重至 `.runtime/models/`，再叠加 `deploy/docker-compose.embed.yml` 启动即可：

```bash
mkdir -p .runtime/models
curl -fL -o .runtime/models/Qwen3-Embedding-0.6B-Q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf

docker compose --env-file .env \
  -f deploy/docker-compose.yml \
  -f deploy/docker-compose.embed.yml \
  up --build -d
```

HTTPS 反向代理配置模板见 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)（线上启用 HTTPS 后同步将 `MEMVAULT_COOKIE_SECURE=true` 并更新 `MEMVAULT_PUBLIC_URL`）。镜像与开发命令默认传入 `--no-proxy-headers` 关闭 Uvicorn 内置代理头改写，由 `MEMVAULT_TRUSTED_PROXIES` 作为唯一信任配置：宿主机直跑配合本机 Caddy 时设为 `127.0.0.1,::1`；Docker Compose 容器内看到的是桥接网关或 Caddy 容器 IP（而非 `127.0.0.1`），须填写应用实际见到的代理对端 IP/CIDR，留空则忽略 `X-Forwarded-For` 并按直连对端（或代理地址）限流。

## 项目文档索引

| 文档 | 内容说明 |
| :--- | :--- |
| [`AGENTS.md`](AGENTS.md) | 面向开源协作者与 AI Agent 的仓库边界、领域不变量、命令与隐私红线 |
| [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md) | 锁定的领域模型、PostgreSQL Schema、三路混合召回算法、REST API 与 MCP 工具契约 |
| [`docs/2026-12-29-001-mcp-domain-guide.html`](docs/2026-12-29-001-mcp-domain-guide.html) | 离线交互式 MCP 领域模型与 Agent 接入使用手册（内嵌同源 SVG favicon） |
