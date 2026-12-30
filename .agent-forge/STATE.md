# MemVault 当前状态

- 当前阶段：**v1.2 自托管加固、邀请码审批与记忆洞察已上线，并完成数据一致性与体验收口**。
- 目标：面向个人与多 Agent 协作的自托管、多租户长期记忆库（产品名 **MemVault**，默认 MCP 挂载名 **`agent_memory`**），基于 PostgreSQL 17（`pgvector` + `pg_trgm`）、FastAPI、Official Stateless MCP Streamable HTTP 与 React 19 单进程交付。
- 基线：当前 `main` 分支已包含：
  - 完整多租户后端、5 份 Alembic 迁移（`0001_initial` ~ `0005_session_and_insights`）与实库 PG17 集成测试；
  - 管理员角色、邀请码注册与审批队列、密码管理与 `session_version` 会话失效机制；
  - 6 个自解释动词+宾语 MCP 工具（`list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`），配齐 `ToolAnnotations`、单行 `description` 与字段级 `inputSchema`/枚举；
  - React 19 + Tailwind CSS v4 单进程 Web 控制台（工作台、召回测试、记忆洞察、Token 与接入、用户与邀请码管理、调用日志）、全套自适应品牌图标/Favicon/Manifest 与 Vitest 回归测试；
  - 开源卫生基线（`AGENTS.md`、`.gitignore`/`.dockerignore` 隔离 `.runtime/`、离线零 CDN 文档与敏感词零命中门禁）。

## 当前任务

- **评审收口与数据一致性加固**（已实施并验证）：
  1. `supersedes_id` 空串归一化与非活跃目标防护（`409 memory_not_active`）；
  2. 同用户并发创建记忆与并发导入的事务级串行化（`pg_advisory_xact_lock`），防止并发绕过查重；
  3. 覆盖导入恢复非 `superseded` 状态时自动清理残留 `superseded_by`；
  4. CLI `reembed` 统一复用 `memory_service.reembed_memories` 的行锁与内容快照比对，避免旧向量覆盖新正文；
  5. 工作台 `GET /api/v1/taxonomy` 返回真实 `filtered_count` 并保持 `active_count` 语义稳定，侧边栏联动展示；
  6. 记忆洞察知识缺口在后续命中后自动消解，累计召回命中口径不再因归档下降；
  7. 管理员审批/拒绝/启停/删除用户统一加 `FOR UPDATE` 行锁；`hybrid_recall` 延迟加载 `embedding` 并在无标签空查询时下推 SQL `ORDER BY + LIMIT`。

## 有效关键决策

1. 核心架构、单库双索引混合召回与 `agent_memory` 六工具 MCP 契约（`decisions/0001-core-architecture-and-mcp-surface.md`）。
2. 公网单人/私有自托管加固、云端 Embedding 适配与 v1.1 范围边界（`decisions/0002-public-selfhost-hardening-and-v1-1-scope.md`）。

## 接续读取

- 长期宪章：`constitution.md`；仓库开发与隐私规范：`AGENTS.md`。
- 锁定 API/MCP 契约：`docs/API_CONTRACT.md`；离线交互手册：`docs/2026-12-29-001-mcp-domain-guide.html`。
