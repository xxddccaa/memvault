Status: Active

# 0002 — 公网私有自托管加固、云端 Embedding 适配与 v1.1 范围决议

## 背景

MemVault v1.0 核心闭环已就绪，用户准备将其部署至公网供个人多设备/多 Agent 长期使用，并计划同步作为开源仓库推送至 GitLab / GitHub。部署前评审确认需补齐：关闭外部公开注册的安全默认、公网登录防爆破、无 GPU 环境下对接云端 Embedding API 的维度兼容、Web 端备份导出/导入与一键补算向量，以及标准开源仓库门面。

## 决策

1. **默认关闭外部公开注册**：
   - 复用既有 `MEMVAULT_ALLOW_REGISTRATION=false` 机制（首用户可在空库时完成初始化注册，建好第 1 个账号后 `/api/v1/auth/register` 经 PostgreSQL 咨询锁永久返回 `403`）；
   - 将 `.env.example` 的默认模板改为 `MEMVAULT_ALLOW_REGISTRATION=false`，确保公网自托管开箱即私有。
2. **公网鉴权防暴力破解与口令运维**：
   - 为 `/api/v1/auth/login` 与 `/api/v1/auth/register` 增加零依赖进程内滑动窗口 IP 限流（默认 15 次/分钟，由 `MEMVAULT_AUTH_RATE_LIMIT_PER_MIN` 配置，设 `0` 可关闭；正确解析直连来源或反代头）；
   - 在 `backend/app/cli.py` 新增 `reset-password` 子命令，支持公网 VPS 无损重置用户密码。
3. **公网无 GPU 场景下的 Embedding 接入策略**：
   - MemVault 对接任意 OpenAI 兼容 `/v1/embeddings` 端点；新增可选开关 `MEMVAULT_EMBED_SEND_DIMENSIONS`（默认 `false` 兼容本地 vLLM/Ollama；设 `true` 时请求体传递 `"dimensions": MEMVAULT_EMBED_DIM`，开箱兼容 OpenAI `text-embedding-3-small`、百炼 `text-embedding-v3`/`v4` 等支持 Matryoshka 维度的云端 API）；
   - 支持无 Embedding 裸跑词法降级，后续补填 API 后在 Web 台一键补算向量。
4. **Web 数据主权与免 SSH 运维（v1.1 核心功能）**：
   - 新增 `GET /api/v1/memories/export`（导出当前用户全量记忆与修订历史 JSON，不含向量保持轻量）与 `POST /api/v1/memories/import`（支持 `skip` / `overwrite` 冲突策略恢复，自动分配短号与尝试向量化），在工作台提供克制的导出/导入入口；
   - 新增 `POST /api/v1/memories/reembed` 并在 `GET /api/v1/taxonomy` 返回 `deferred_embedding_count`；仅当存在待向量化记忆时在工作台展示「一键补算向量」操作条。
5. **开源门面与交付规范**：
   - 新增根目录 MIT `LICENSE` 与 `.github/workflows/ci.yml`（含 PG17 集成测试、前端检查构建与隐私门禁）；
   - 推公开仓库前必须由用户明确授权，并将早期本地开发分支历史 squash 为单条干净初始提交。

## 备选与取舍

- 明确不做复杂知识图谱、自动后台 LLM 总结/做梦任务：成本高且容易篡改用户原始精准决策。
- 明确不在导入/导出中包含浮点向量数组：避免备份体积暴涨且跨 Embedding 模型不可复用，导入后按需补算更稳妥。

## 影响

- 本决议作为 v1.1 实施单的权威范围边界；完成后即可直接按 `deploy/docker-compose.yml` + `deploy/Caddyfile.example` 部署至公网私有实例。
