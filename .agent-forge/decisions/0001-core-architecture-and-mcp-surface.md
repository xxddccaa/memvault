Status: Active

# 0001 — 核心架构、短号体系与 `agent_memory` MCP 表面契约

## 背景

个人与多 Agent 协作需要一套可公网自托管、多租户隔离、且能让大模型自主稳定调用的长期记忆系统。早期方案存在本地脚本耦合重、随机 ID 难复述、以及裸工具名在懒加载（Lazy MCP）目录下语义不清的问题。

## 决策

1. **单库单进程架构**：使用 PostgreSQL 17（`pgvector` HNSW + `pg_trgm` GIN）+ FastAPI + Official Stateless Streamable HTTP MCP (`/mcp`) + React 19 静态 SPA 托管，生产运行时零额外 Node 进程。
2. **三层领域分类**：`scope`（`global` / `project:<slug>`）+ 6 枚举 `category`（`preference` / `decision` / `pitfall` / `architecture` / `workflow` / `fact`）+ 0–8 个归一化 `tags`。
3. **三路 RRF 混合召回 + 渐进式披露**：`k=60` 融合语义向量（`1.0`）、`pg_trgm` 词面（`0.9`）与温和破平局加权（同域/标签/时效/置顶）；默认前 3 条返回完整正文，其余仅返回元数据与短号，按需批量拉取。Embedding 不可用时自动降级词法召回。
4. **每用户独立递增短号 `M-N`**：通过 `users.next_memory_seq` 原子递增分配 `memories.seq_num`，暴露 `ref: "M-N"` 与规范 `id: "mem_..."` 双格式解析，内部外键继续使用 `mem_...`。
5. **MCP 表面自解释设计**：
   - 默认 MCP Server 挂载名定为 **`agent_memory`**（产品/仓库品牌保留 **MemVault**）；
   - 6 个工具命名为 `list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`；
   - 全量补齐官方 `ToolAnnotations`（只读工具 `readOnlyHint=true` 免确认，全部工具 `destructiveHint=false`）、单行 `description` 与字段级 `inputSchema` / `enum` 约束；
   - `list_memory_scopes_and_tags` 的 `scopes` 省略对模型无用的 `total_count`，仅保留 `active_count`。
6. **Token 体验与安全**：支持 `expires_in_days`（1–3650 或永不过期）与 Fernet 加密存储以支持随时复制（`/reveal` 带 `Cache-Control: no-store`），吊销时同步清除密文。

## 备选与取舍

- 不引入 SQLite 或独立向量库（如 Qdrant/Milvus）：单 PG 17 事务一致性最强、备份部署最简单。
- 不暴露 MCP Resources 或 Prompts：主流 Agent 很少主动拉取 Resources，避免与 6 个原子工具语义重叠。
- 不把 `memories.id` 主键改为自增整数：保留 `mem_...` 主键与 `M-N` 唯一短号并存，兼顾多租户不泄总量与外键稳定。

## 影响

- MCP 契约、前端调用日志筛选、客户端一键配置生成器与文档全部以本决策为单一事实来源。
