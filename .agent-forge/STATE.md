# MemVault 当前状态

- 当前阶段：**v1.1 公网自托管加固、备份导出/导入、一键补算向量与开源门面已完成实施并待验收**。
- 目标：面向个人与多 Agent 协作的自托管、多租户长期记忆库（产品名 **MemVault**，默认 MCP 挂载名 **`agent_memory`**），基于 PostgreSQL 17（`pgvector` + `pg_trgm`）、FastAPI、Official Stateless MCP Streamable HTTP 与 React 19 单进程交付。
- 基线：本地 `feat/v1-foundation` 分支已包含：
  - 完整多租户后端、3 份 Alembic 迁移（`0001_initial`、`0002_token_expiry_and_ciphertext`、`0003_memory_short_ref`）与 40/40 实库 PG17 集成测试；
  - 6 个自解释动词+宾语 MCP 工具（`list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`），配齐 `ToolAnnotations`、单行 `description` 与字段级 `inputSchema`/枚举；
  - React 19 + Tailwind CSS v4 单进程 Web 控制台（工作台、召回测试、Token 与接入、调用日志）、全套自适应品牌图标/Favicon/Manifest 与 74/74 Vitest 回归测试；
  - 开源卫生基线（`AGENTS.md`、`.gitignore`/`.dockerignore` 隔离 `.runtime/`、离线零 CDN 文档与敏感词零命中门禁）。
- 仓库交付约定：未来首次向公开 GitLab / GitHub 推送前，须将本地开发提交历史 squash 为干净的初始提交，仅经人工明确授权后执行 `git push`。

## 当前任务

- **v1.1 公网自托管与开源就绪收口**（已实现，待评审与终验）：
  1. Web 控制台与 API 一键导出 / 导入 JSON 备份（租户隔离、无向量轻量备份、导入支持冲突策略与自动补算）；
  2. Web 工作台一键补算 `deferred` 待向量化记忆（免 SSH 敲 CLI）；
  3. 公网自托管安全默认：`.env.example` 默认 `MEMVAULT_ALLOW_REGISTRATION=false`（首用户初始化后自动锁死对外注册）、`/api/v1/auth/login` 与 `/register` 轻量滑动窗口 IP 限流、`MEMVAULT_EMBED_SEND_DIMENSIONS` 云端 Embedding 维度适配、`app.cli reset-password` 运维口令重置；
  4. 开源门面：根目录 `LICENSE`（MIT）与 `.github/workflows/ci.yml`。

## 有效关键决策

1. 核心架构、单库双索引混合召回与 `agent_memory` 六工具 MCP 契约（`decisions/0001-core-architecture-and-mcp-surface.md`）。
2. 公网单人/私有自托管加固、云端 Embedding 适配与 v1.1 范围边界（`decisions/0002-public-selfhost-hardening-and-v1-1-scope.md`）。

## 接续读取

- 长期宪章：`constitution.md`；仓库开发与隐私规范：`AGENTS.md`。
- 锁定 API/MCP 契约：`docs/API_CONTRACT.md`；离线交互手册：`docs/2026-12-29-001-mcp-domain-guide.html`。
