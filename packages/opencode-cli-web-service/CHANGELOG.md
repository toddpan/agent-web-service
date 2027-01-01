# Changelog

## 0.1.1 — 2027-01-01

文件操作 v2 契约扩展（契约 0.11.0，`fs-v2` 路由族，对齐 dsh-web-service `fs-ops.ts` 参照实现）：

- 新增 `server/routes/fs-ops.mjs`：`POST /fs/move` / `/fs/copy` / `/fs/rename`、`GET /fs/stat`（sha256/弱 ETag）、`GET /fs/tree`（depth/glob/type/since 过滤 + 游标分页）、`POST /fs/edit`（search+replace，二进制 415）、`POST /fs/patch`（unified diff，上下文不匹配 422）、`POST /fs/append`、`POST /fs/write`（If-Match 条件写，412）、`POST /fs/batch`（≤100 条逐文件结构化结果）、`POST /fs/archive`（zip/tar.gz 内建打包器）、`GET /fs/head` / `/fs/tail`（二进制安全区间读）。
- 写操作统一支持 `Idempotency-Key` 头幂等重试（10 分钟 TTL，重放附 `Idempotent-Replayed: true`）与 `dryRun` 只校验不落盘。
- `GET /fs/download` 扩展 `?offset=&length=` 字节区间与 `Range` 头（206 + Content-Range；越界 416 RANGE_NOT_SATISFIABLE）。
- OpenAPI 声明整族补齐（13 条 fs-v2 端点 + /fs/download 追加 offset/length 参数与 206/416 响应码），`/openapi.json` 与 Swagger UI 同步可见。
- 新增 `test/unit/fs-ops.test.mjs`（9 项：dryRun/overwrite/递归拷贝/tree 过滤分页/edit 415·AMBIGUOUS_MATCH/patch PARSE_FAILED/write createDirs/batch 超限·dryRun/archive tar.gz/head-tail 边界/幂等重放）；契约一致性 125 项全绿（fs-v2 12 项由跳过转为通过）。
- 修复 `web-service-contract/vendor/run.test.mjs`：改为「每 suite 一份夹具」（与 run.mjs 语义一致），修复 fs-v2 等存在跨检查项状态依赖的 suite 在 `node --test` 下的误报（已同步全部 CLI 型插件契约快照）。

## 0.1.0 — 2026-12-17

首个公开发布。把 opencode CLI（`opencode serve`，HTTP + SSE 协议）能力封装成本机常驻的 HTTP + SSE Web 服务，接口形状对齐家族基准 `dsh-web-service@0.10.4`，由 `web-service-contract` 一致性套件保证（**113 项检查全绿**，v0.1.1 含「OpenAPI 声明响应码与契约表逐条相等」）。

- 会话：创建（`POST /api/session`，权限预设 → 内置 agent：plan|read-only → plan，其余 → build）、原生重命名（`PATCH /session/{id} {title}`）、原生归档关闭（`PATCH time.archived`，不删历史）、列表/详情、历史与统计、todos（`todo.updated` 事件聚合 + 宿主端点兜底）。
- 流式对话：`POST /sessions/:id/prompt(-stream)`、SSE 事件广播、OpenAI 兼容 `/chat/completions`；`GET /api/event` 事件流翻译进每会话 ring 缓冲（turn.started / model.streaming / tool.updated / turn.completed；`session.next.*` 新回合管线与 `message.*` 旧消息族双family 翻译，本轮见过 `session.next.*` 即停用旧族），停滞看门狗语义（事件持续不会超时）。
- 会话级 systemPrompt（契约 3.1）：旧版 message 端点的 per-message `system` 逐轮携带（opencode 原生覆盖位）；空闲即生效、回合进行中如实回 `applied:false` + reason（`TURN_IN_PROGRESS`）。
- 长期目标 501 降级（opencode 无目标运行时，校验先行保证 400 形状，与 pi 同款口径）；压缩走原生 compact（异步受理，`session.compacted` 事件进 ring）；计划模式 = 原生 `plan` agent 立即切换；取消 = 原生 interrupt（空闲 no-op）。
- 模型：`/api/model` + `/api/provider` 投影（variant → reasoning levels，绝不回显凭据字段）；服务级默认模型写本服务 config.json 的 `defaultModel`（不改用户 `opencode.json`）；会话级切模型（`POST /api/session/{id}/model`）与推理档位（model.variant）。
- 提问/审批桥：`question.v2.asked` / `permission.v2.asked`（及旧版同名事件）登记为挂起批次，REST `/sessions/:id/questions` / `/answers` 答复（`source: 'rest-bridge'`；dsh `{answers:[...]}` 与原生 `{action:...}` 双形状；超时自动拒绝，不悬挂队列）。
- oneNat 公网中继（契约 3.7 / 5.2）：设备码绑定、受管隧道、托管 API Key（静态加密）、`opencode-onenat login|status|logout|logs` 终端 CLI、设置页「公网中继 · oneNat」双标签。
- 管理面：API Key 全套 CRUD/轮换/吊销（`ows_` 前缀）、鉴权开关、服务状态、`PUT /api-keys/port`（写 config.json 重启生效）、`/model-config/*`（inspect 真实巡检 + native/node 降级形状）。
- 文件/FS/技能/插件清单（opencode 配置 `plugin` 数组投影）/工作区/机器指纹/健康检查/OpenAPI 3.0 文档（Swagger UI 离线自托管）。
- 引擎侧安全：`opencode serve` 子进程只绑回环，`OPENCODE_SERVER_PASSWORD` 每次启动随机（48 hex）强制 Basic 认证，端口由本服务自挑空闲端口传入（opencode 的 `--port 0` 会回落 4096 而非随机）。
- 安装：`scripts/install.sh`（本地 rsync 或 npm registry tarball 在线模式，支持 `curl | bash`；opencode 可执行文件解析含 `~/.opencode/bin/opencode`）、launchd 模板 `com.opencode.webservice`、默认端口 3084、数据目录 `~/.opencode/opencode-web-service`。
