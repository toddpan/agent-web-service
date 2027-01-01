# Changelog

## 0.5.0 — 2027-01-01

**文件操作 v2（fs-ops 契约扩展，对齐 dsh-web-service 0.11.0 参照实现）**：新增 `server/routes/fs-ops.mjs` 13 条端点，接口路径/参数/响应结构与 dsh 逐项一致；写操作支持 `Idempotency-Key` 头幂等重试（回放附 `Idempotent-Replayed: true`）与 `dryRun` 预览；`/fs/download` 补字节区间读（`?offset=&length=` 与 `Range` 头 → 206 + Content-Range，越界 416 `RANGE_NOT_SATISFIABLE`）。

- `POST /fs/move`（to 为目录时追加 basename、overwrite、原子 rename）、`POST /fs/copy`（递归）、`POST /fs/rename`
- `GET /fs/stat`（size/mtime/ctime/atime/mode/type/symlink + 文件 sha256/etag）
- `GET /fs/tree`（depth/glob/type/since 过滤 + cursor 游标分页；glob 只过滤文件，目录恒下钻——dsh 同语义）
- `POST /fs/edit`（字面量 search+replace；0 次 409 `SEARCH_NOT_FOUND`、多次且 `all:false` 409 `AMBIGUOUS_MATCH`、二进制 415 `NOT_TEXT_FILE`）
- `POST /fs/patch`（unified diff；上下文不匹配 422 `PATCH_CONTEXT_MISMATCH` 且不落盘、无 hunk 头 400 `PARSE_FAILED`）
- `POST /fs/append`、`POST /fs/write`（ifMatch 乐观并发，不匹配 412 `PRECONDITION_FAILED`）
- `POST /fs/batch`（≤100 条 move/copy/delete，逐条结构化 results）、`POST /fs/archive`（最小 zip / ustar tar.gz 打包到目录旁）
- `GET /fs/head`、`GET /fs/tail`（二进制安全区间读，`X-Range-Start/End/Total-Size` 头）
- **OpenAPI**：`/fs/download` 参数声明补 `offset/length`（206/416 响应码），新增 fs-v2 13 条路径声明（与 dsh openapi.ts 摘要/错误码对齐）
- **测试**：新增 `test/unit/fs-ops.test.mjs` 12 用例；契约 fs-v2 套件 12/12 绿，全套 125/125 绿，`npm test` 215/215 绿

## 0.4.0 — 2026-12-16

接口对齐 `dsh-web-service@0.10.4`：契约一致性套件（`web-service-contract`）**113 项检查全部通过**（基线为 75 过 / 37 挂；v0.1.1 新增「OpenAPI 声明响应码与契约表逐条相等」）。本轮为「同步实现 + 共享模块 vendoring」：

- **会话级 systemPrompt（契约 3.1）**：vendoring `agent-web-service/packages/web-service-shared` 到 `server/shared/`（`system-prompt-store.mjs` + `routes/system-prompt.mjs`，字节相同）。新增 `GET/PUT /sessions/:id/system-prompt`；`POST /sessions` 接受 `systemPrompt`/`appendSystemPrompt` 等价别名（先校验再建会话，无效输入 400 不产生孤儿会话）并在 201 data 回 `systemPrompt`/`systemPromptApplied`；`GET /sessions/:id` 恒带 systemPrompt 元数据；`DELETE /sessions/:id` 连带清理。存储 `<dataDir>/session-system-prompts.json`（原子写），配置 `maxSystemPromptLength`（默认 65536）。**ZCode 原生不支持会话级 system prompt 注入**（调研结论：`zcode.cjs@0.18.4` 的 `session/create`/`session/resume` 参数是 `.strict()` zod schema，无 `systemPrompt` 字段；不存在 `session/setRuntimePreferences` 方法，`session/requestRuntimePreferences` 的响应 schema 也没有该字段且为 strict；无 `--append-system-prompt` 类 CLI 标志；bundle 里的 `config.systemPrompt` 只来自 agent profile（markdown agent 文件正文，供子代理/workflow 子会话使用））——因此 `supported:false`，文本仍落盘为期望状态（`applied:false` + reason），PUT 更新恒 `applied:true`（下一次模型步语义，与 dsh 一致），不谎报。
- **teamMode（契约 3.2）**：ZCode 无 agentTeams/团队协作会话开关（bundle 无 `teamMode`/`agentTeams`；`session/subagents` 只是子会话只读视图）。`GET /models` 回 `teamModeSupported:false`；`GET /sessions/:id` 恒带 `teamMode:{supported:false}`；`PUT /sessions/:id` 的 `teamMode` 回 `{supported:false, applied:false, reason:'host-not-supported'}`；`POST /sessions` 提供时回 `{supported:false}`。
- **/model-config/*（契约 3.4，管理员面）**：vendoring 共享模块 `routes/model-config.mjs` 接线 9 条路由。`GET /model-config/inspect` 从引擎模型目录 + 目录会话 current 投影只读快照（version 1 / runtime zcode / source node-manager / capabilities 8 字段 / models 带 isDefault / activation future-sessions / instanceId 进程级随机）；`?runtime=` 不符 501 NOT_SUPPORTED；`native/*` 与 `preview|apply|rollback` 恒 501；`node/*` 恒 503 MODEL_NODE_NOT_INSTALLED。管理面鉴权统一走 `routes/keys.mjs` 导出的同一个 `rejectAdmin`。
- **oneNat 公网中继（契约 3.7/5，已接线）**：vendoring 共享模块 `onenat-relay`（`server/onenat-relay/`，字节相同）+ `web-service-shared/relay-keys.mjs` keys 适配器。`createApp` 构造真实 `OnenatRelay`（状态存 `<dataDir>/onenat-relay/`；设备令牌 AES-256-GCM 静态加密；托管 API Key 幂等复用宿主 Key 存储并自动开鉴权；`deps.onenatRelay`/`deps.onenatFactory` 测试注入缝保留），监听成功后 `relay.restore()` 自动重连/提示；11 条 `/onenat-relay/*` 管理路由由共享 `registerOnenatRelayRoutes` 注册（与 dsh 形状一致，`local-token` 仅本机回环同源）。设置页改双标签「基础服务 / 公网中继 · oneNat」：设备码授权向导、隧道状态轮询、公网 API 地址直显 + 一键复制、curl 示例在线时自动切公网地址。新增 `bin.zcode-onenat`（`server/onenat-cli.mjs`：`login|status|logout|logs`，headless 设备码授权，`--data-dir`/`ZCODE_WS_DATA_DIR`/`~/.zcode/zcode-web-service` 与主服务同套解析）。新增配置 `defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）与 `onenatAppType`（缺省 `'dsh-web-service'`——oneNat 服务端 app_type 白名单只认这个「API 协议族」名，兄弟插件与 dsh 同接口故同属该族）。`capabilities.onenatRelay:true`。
- **/system/status（契约 3.6）**：补 `workspacesCount`（number，派生工作区数）、`providers`（string[]，模型目录 provider 去重；目录失败降级为 []）与 `capabilities` 家族扩展位 `{sessionSystemPrompt, teamMode, onenatRelay, modelConfig:{inspect,native,node}}`。
- **questions（契约 3.3）**：`GET /sessions/:id/questions` 恒带 `source:'rest-bridge'`；`POST /sessions/:id/answers` 的 `data.answered` 改为答复条数（number；此前透传引擎对象）。
- **PUT /api-keys/port（dsh 兼容旧端点，三兄弟统一口径）**：`fixedPort`（1024-65535）和/或 `bindIp`（127.0.0.1|0.0.0.0）→ 写入 `<dataDir>/config.json` → **重启后生效**（`requiresRestart:true` + launchctl 指引）；`fixedPort:0`（dsh 的「停止服务」语义）→ **501 `NOT_SUPPORTED`**（launchd 托管常驻进程无法经接口停止，与 dsh 对不支持动态启停环境的形状一致）；两者皆缺/非法 → 400 `BAD_REQUEST`；写盘失败 → 500 `SERVICE_START_FAILED`。
- **OpenAPI（契约 3.5）**：声明集合补齐 dsh 0.10.4 全部操作（system-prompt 2 条、model-config 9 条、`GET /plugins`、onenat 11 条、`PUT /api-keys/port`）；`/fs/list|download|mkdir|remove|upload` 五端点的参数/请求体声明与 dsh 逐项一致（`all/files/path` 可选性、`path!`/`inline`、`path!`/`filename`、mkdir body required、multipart + application/octet-stream）。
- **三兄弟交叉复核后的修正**（与 claude-code-web-service 0.3.0 黑盒差分）：
  - `--port 0`（随机端口）此前被当作未传而落回默认端口；现支持随机端口，启动日志回填真实端口。`GET /api-keys/service`、`GET /api-keys/port` 如实回报当前监听端口（此前拿的是注册时的配置副本，随机端口下会回落报默认端口）；`PUT /api-keys/port` 成功后、重启前仍如实回报旧端口（不谎报新端口，`requiresRestart:true` + message 说明）。
  - OpenAPI 声明与兄弟插件逐条对齐：共享路由（`/model-config/*` 9 条、`/sessions/{id}/system-prompt`、`/onenat-relay/*` 11 条）的声明改由共享模块生成（`server/shared/routes/openapi.mjs`、`server/onenat-relay/openapi.mjs`，与路由代码同源）；修正 `/onenat-relay/*` 沿用接线前「503 未接线」的旧声明（真实为 200/400，`local-token` 200/403）、`PUT /models/default` 补 400。
- **测试**：`test/unit/` 8 个单测文件 54 用例（system-prompt 接线与引擎钩子、teamMode、model-config 投影、questions、PUT /api-keys/port、system/status、onenat 路由/设置页与 CLI），`npm test` 167/167 绿；`test/contract/`（一致性套件快照 v0.1.1）113/113 绿。

## 0.3.1 — 2026-10-27

- 修复 >180s 流式对话断开：轮次超时改为**停滞看门狗**（持续有事件不超时，无事件停滞默认 180s 收口），SSE 三条流式路由加 15s `: ping` 心跳（同步/OpenAI 路径同样受益）。
- `GET /plugins` 本节点 ZCode 插件清单（对齐 dsh 形状）；配置级 `defaultModel`（provider/model）兜底上层未带模型的会话。
- 首次 npm 打包（`files` 白名单 + bin `zcode-web-service`），OpenAPI/配置/文档对齐收口。

## 0.3.0 — 2026-10-25（仓库版，未发 npm）

- 会话协作 REST（`session/goal` 长期目标、plan 计划模式开关、`session/compact` 压缩，对齐 dsh collaboration.ts）；API 服务管理（`/api-keys/service*`、`GET /api-keys/port`，恒 running + launchd 指引）；APP 任务索引登记（`/sessions/:id/app-registration`，写入 APP 私有任务索引 sqlite，写前自动备份）。

## 2026-10-18 — 仓库初版（未发 npm，无版本记录）

- 初始版本：ZCode `app-server --stdio` JSON-RPC 协议客户端（会话/订阅/事件环/停滞看门狗雏形）、HTTP + SSE 服务（统一响应信封、多 Key 鉴权 + 管理令牌）、会话/工作区/模型/文件/技能/提问桥/`/fs/*` 远端文件、OpenAPI + 自托管 Swagger UI、launchd 安装脚本。
