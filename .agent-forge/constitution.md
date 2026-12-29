# MemVault 工程宪章

1. **多租户绝对隔离**：`user_id` 永不作为 MCP 工具参数暴露，必须由服务端从签名 Cookie 或 Bearer Token 哈希解析并注入上下文；所有租户表读写强制带 `user_id` 条件。
2. **极简高信噪比 MCP 工具面**：严格维持 6 个自解释动词+宾语原子工具（`list_memory_scopes_and_tags`、`recall_memories`、`get_memories`、`save_memory`、`update_memory`、`forget_memory`），默认 MCP 挂载名 `agent_memory`；配齐 `ToolAnnotations`、单行 `description` 与自解释参数 Schema/Enum，禁止无充分依据膨胀工具数量或叠加冗余 Resources/Prompts。
3. **双格式标识与版本可追溯**：每用户维护单调递增短号 `M-N`（删后不复用、409 查重不烧号），对外复述与传参优先短号并兼容规范主键 `mem_...`；内部外键始终使用规范 `mem_...`。每次修改落盘不可变 `memory_revisions` 快照。
4. **单库三路融合与故障优雅降级**：单 PostgreSQL 17（`pgvector` + `pg_trgm`）承载关系、向量与词法检索；Embedding 外部服务未配置、超时或返回异常时，写入返回 `embedding_status="deferred"`、召回平滑降级为词法与标签评分（`embedding_used=false`），绝不阻塞调用方。
5. **公网自托管安全默认**：默认关闭对外公开注册（`MEMVAULT_ALLOW_REGISTRATION=false`，仅首个初始化管理员允许注册）；登录/注册具备基础限流防护；Token 加密密文回显必须带 `Cache-Control: no-store`，吊销立即清密。
6. **单进程交付与离线克制美学**：FastAPI 单进程托管 API、`/mcp` 与 `frontend/dist` 生产静态构建；遵循矿物青 OKLCH 单强调色、明暗双主题、零外部 CDN、禁 `rehype-raw` 安全渲染 Markdown。
7. **开源卫生与 `.runtime/` 边界**：本地 `.env`、日志、PID、启动脚本统一放 `.runtime/`（`.gitignore` 与 `.dockerignore` 双重忽略）；严禁向任何被 Git 跟踪的文件提交个人代理端口、私有 IP/域名/主机别名、非公开项目名、真实凭据或本机家目录绝对路径。
8. **反过度设计纪律**：拒绝重型知识图谱、自动后台 LLM“做梦归纳”与未经实测验证的假设性防御代码；所有功能演进以真实日常使用痛点与测试实证为准。
