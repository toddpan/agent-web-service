# zcode-web-service

把 **ZCode**（桌面版内置 CLI 的 `app-server` 协议）封装成 **HTTP + SSE Web 服务**：launchd 常驻、远程可访问。**接口形状对齐 [`dsh-web-service`](https://github.com/toddpan/dsh-webapi)**——同一个路由族、同一套响应信封 `{ok, data?, error?, code?, timestamp}`，给 dsh-web-service 写的客户端基本可以直接换 baseUrl 使用。

运行时走 ZCode 官方入口 `zcode app-server --stdio`（ZCode Protocol v1），不依赖逆向。

## 架构

```
远程客户端 ──HTTP/SSE──▶ zcode-web-service (Node, launchd 常驻)
                              │ JSON-RPC (stdio, 行分帧)
                              ▼
                      zcode.cjs app-server ──▶ ~/.zcode 会话存储
                              │
                              └─ 每会话 MCP / hooks / 工具 / 提问回调照常工作
```

服务端模块：`engine.mjs`（协议客户端 + 提问桥 + 轮次收集）、`http.mjs`（路由/信封/SSE）、`keys-store.mjs`（多 Key 存储 + 管理令牌）、`routes/*`（各业务路由族）、`routes/openapi-spec.mjs`（OpenAPI 3.0）、`shared/` 与 `onenat-relay/`（家族共享模块 vendoring：会话级 systemPrompt、model-config、oneNat 公网中继，字节同步自 `toddpan/agent-web-service`）。`vendor/swagger-ui/` 自托管，`/docs` 离线可用。

## 接口面（对齐 dsh-web-service）

鉴权：`Authorization: Bearer <key>` 或 `X-API-Key`（多 Key 管理 + 遗留 config.apiKeys）。管理面（/api-keys*）本机回环免凭证直接管理；仅当配置 `adminRemoteAccess:true` 从远程访问时需 `X-Admin-Token`（令牌文件 `~/.zcode/zcode-web-service/admin-token`）。

| 分组 | 路由 |
|---|---|
| system | `GET /system/status` · `GET /system/updates` · `GET /ping`（IP/MAC 指纹）· `GET /healthz`（附加） |
| workspaces | `GET/POST /workspaces` · `GET/PUT/DELETE /workspaces/:id` · `GET /workspaces/:id/sessions`（从会话派生 + 标题覆写登记） |
| sessions | `GET/POST /sessions` · `GET/PUT/DELETE /sessions/:id` · `GET /sessions/:id/history` · `GET /sessions/:id/stats` · `GET /sessions/:id/todos` · `GET /sessions/:id/skills` · `GET/PUT /sessions/:id/permission` · `GET/POST/PUT /sessions/:id/goal`（长期目标）· `GET/PUT /sessions/:id/plan`（计划模式）· `POST /sessions/:id/compact`（压缩历史）· `POST /sessions/:id/cancel` · `GET/PUT/DELETE /sessions/:id/app-registration`（登记到 APP 项目节点，附加） |
| streaming | `POST /sessions/:id/prompt`（同步）· `POST /sessions/:id/prompt-stream`（SSE：connected/delta/reasoning/tool_call/usage/turn_end/done）· `GET /sessions/:id/events`（SSE 广播；附加 `?afterSeq=` 续传、`?live=false` JSON）· `POST /chat/completions`（OpenAI 兼容，stream 两态 + usage 缓存映射） |
| models | `GET /models` · `GET/PUT /models/default`（PUT 返回 501，ZCode 全局默认归桌面端管）· `GET /providers` · `GET /presets`（恒空）· `GET /settings` · `PATCH /settings/:namespace`（仅 web-service 子集） |
| fs | `GET /fs/list` · `GET /fs/download`（支持 `?offset=&length=` 与 Range 头字节区间读）· `POST /fs/mkdir` · `DELETE /fs/remove` · `POST /fs/upload`（multipart 或原始流）· 文件操作 v2：`POST /fs/move` · `POST /fs/copy` · `POST /fs/rename` · `GET /fs/stat` · `GET /fs/tree` · `POST /fs/edit` · `POST /fs/patch` · `POST /fs/append` · `POST /fs/write`（If-Match ETag）· `POST /fs/batch` · `POST /fs/archive` · `GET /fs/head` · `GET /fs/tail`（写操作支持 Idempotency-Key 幂等与 dryRun） |
| files | `GET/POST /sessions/:id/files` · `GET /sessions/:id/files/download` · `POST /sessions/:id/files/resumable` + `GET/PUT/DELETE .../resumable/:uploadId` + `POST .../complete`（分片断点续传，落盘会话工作区） |
| skills | `GET/POST /skills` · `GET /skills/:name` · `GET /skills/:name/body` · `GET /skills/:name/archive`（.tgz）· `PUT/DELETE /skills/:name`（根：user=~/.zcode/skills / agents / project / custom；兼容 root=user-dsh 别名） |
| questions | `GET /sessions/:id/questions` · `POST /sessions/:id/answers`（ask_user/授权/plan 审批答复桥；附加 `GET /questions` 全局视角） |
| keys | `GET /settings/api-keys`（管理页）· `GET/POST /api-keys` · `PATCH/DELETE /api-keys/:id` · `POST /api-keys/:id/{rotate,reveal,revoke}` · `GET/PUT /api-keys/auth` · `GET /api-keys/service` + `GET /api-keys/service/free-port` + `GET/PUT /api-keys/port`（服务状态/空闲端口/改端口写盘重启生效）· `POST /api-keys/service/{start,stop}`（恒 501，launchd 托管） |
| model-config | `GET /model-config/inspect`（只读巡检）· `GET /model-config/native/inspect` + `POST /model-config/{preview,apply,rollback}`（恒 501，CLI 型宿主无原生写面）· `GET /model-config/node/inspect` + `POST /model-config/node/{preview,apply,rollback}`（恒 503，未装节点代理） |
| onenat-relay | `GET /onenat-relay` · `POST /onenat-relay/device/{start,cancel}` · `POST /onenat-relay/{start,stop,unbind}` · `GET /onenat-relay/client/update` + `POST /onenat-relay/client/{install,upgrade}` · `GET /onenat-relay/client/logs` · `GET /onenat-relay/local-token`（本机回环同源临时令牌；管理面，与 /api-keys* 同一把 rejectAdmin 闸） |
| plugins | `GET /plugins`（本节点 ZCode 插件清单） |
| docs | `GET /docs` · `GET /docs/reference`（Swagger UI）· `GET /openapi.json` |

## 接口对齐 dsh-web-service 0.10.4

本包接口由 [`agent-web-service`](https://github.com/toddpan/agent-web-service) 的 `web-service-contract` 一致性套件保证（126 项检查，`node test/contract/run.mjs --target .`，退出码 0 = 全绿；后续开发在合并项目 `toddpan/agent-web-service` 进行）。0.4.0 起与基准的对应关系：

- **会话级 systemPrompt**（`GET/PUT /sessions/:id/system-prompt`，`POST /sessions` 的 `systemPrompt`/`appendSystemPrompt` 别名）：文本按会话落盘 `<dataDir>/session-system-prompts.json`（上限 `cfg.maxSystemPromptLength`，默认 65536）。**ZCode 协议（0.18.4）没有会话级 system prompt 注入面**（`session/create`/`session/resume` 参数为 strict schema；无 `session/setRuntimePreferences`；无 CLI 追加标志；`config.systemPrompt` 仅来自 agent profile 文件，供子代理使用），因此 `supported:false`——存储与 REST 面照常工作，创建会话时 `applied:false` + reason，PUT 更新恒 `applied:true`（下一次模型步语义），不谎报原生生效。
- **teamMode**：ZCode 无团队协作会话开关，全部路由按契约回 `{supported:false, …}`（PUT 带 `reason:'host-not-supported'`），`GET /models` 回 `teamModeSupported:false`。
- **/model-config/***：只读巡检从引擎模型目录投影（`GET /model-config/inspect`），native/node 面按 dsh 形状恒 501/503；管理面与 `/api-keys*` 走同一个 `rejectAdmin` 闸。
- **questions**：`source:'rest-bridge'` 恒定，`data.answered` 为答复条数。
- **PUT /api-keys/port**：改端口/bindIp 写入 `config.json`，`requiresRestart:true`（launchd 托管，重启后生效）；`fixedPort:0`（dsh 的「停止服务」）→ 501 `NOT_SUPPORTED`（常驻托管进程无法经接口停止，三兄弟统一口径），写盘失败 500 `SERVICE_START_FAILED`。
- **oneNat 公网中继（已接线，契约 3.7/5）**：共享模块 `onenat-relay`（自 `toddpan/agent-web-service` vendoring 到 `server/onenat-relay/`）+ `web-service-shared/relay-keys.mjs` keys 适配器（设备令牌 AES-256-GCM 静态加密；托管 API Key 幂等复用宿主 Key 存储并自动开鉴权）。`/system/status` 的 `capabilities.onenatRelay:true`。

## oneNat 公网中继用法

把本机 API 暴露成公网 HTTPS 地址（`https://<节点>.natpass.yikaihui.com/api/v1`），无需公网 IP/端口映射：

```bash
# 方式一：设置页（本机打开 http://127.0.0.1:3081/api/v1/settings/api-keys）
#   「公网中继 · oneNat」标签 → 输入 oneNat 服务地址 → 生成设备码 → 浏览器确认 → 自动绑定上线；
#   基础服务标签会直显完整公网 API 地址并支持一键复制，curl 示例在线时自动切换公网地址。

# 方式二：headless 服务器用终端 CLI（gh auth login 风格设备码授权）
zcode-onenat login                  # 默认服务 https://natpass.yikaihui.com（--server 可换私有部署）
zcode-onenat login --name my-node   # 自定义设备显示名（默认主机名）
zcode-onenat status                 # 查看绑定与隧道在线状态（--json 脚本友好）
zcode-onenat logout                 # 解绑并吊销设备令牌（同时吊销托管 API Key）
zcode-onenat logs                   # 受管 onenat-client 日志尾部

# 绑定成功后从外网调用（鉴权用基础服务标签里生成的 API Key）
curl -H "X-API-Key: <key>" https://<节点>.natpass.yikaihui.com/api/v1/system/status
```

- 配置项（`<dataDir>/config.json`）：`defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）、`onenatAppType`（缺省 `'dsh-web-service'`——oneNat 服务端 app_type 白名单只认这个「API 协议族」名，兄弟插件与 dsh-web-service 同接口，故同属该族）。
- 绑定状态存 `<dataDir>/onenat-relay/`（`relay.json` 设备令牌静态加密、`managed-key.json` 托管 Key 记账、`onenat/` 受管客户端）；服务启动时自动重连（`autoStart`，`zcode-onenat logout` 可解绑）。
- 11 条 `/onenat-relay/*` 管理路由与 `/api-keys*` 走同一把 `rejectAdmin` 闸（回环免令牌；远程需管理令牌）；`GET /onenat-relay/local-token` 仅本机回环同源可取（带代理头即 403）。

## 与 dsh-web-service 的语义差异（同一形状，不同底座）

- **会话创建**：`cwd`（或 `workspacePath`/`workspaceId`）必填；`title` 仅回显（ZCode 标题由首轮输入自动生成，协议无重命名）；`permission` 预设映射到权限模式：`danger-full-access→yolo`、`workspace-write→build`、`read-only→plan`。
- **权限模式**：ZCode 里 `plan` 是叠加开关（`planEnabled`），`build/edit/yolo/guarded/auto` 是基础模式；`PUT /sessions/:id/permission` 自动做别名映射，详情返回 `effectiveMode`（附加字段）。
- **模型**：`PUT /models/default` 与 `presets` 在 ZCode 无对应能力（返回 501/空列表）；会话级模型用 `PUT /sessions/:id {provider, model}` 或 chat/completions 的 `model='provider/model'`。
- **工作区**：从会话派生（id=路径），标题覆写与空登记持久在服务数据目录；`DELETE` 只清登记不动文件。
- **APP 项目节点登记**（`/sessions/:id/app-registration`）：ZCode APP 侧栏「项目→任务」树读的是 APP 私有任务索引（`~/.zcode/v2/tasks-index.sqlite`），app-server 通道创建的会话默认不进该索引。`PUT` 把已发过消息的会话登记进索引——挂到 cwd 对应项目节点（无节点则自动新建，节点名取目录 basename），标题/时间取自 CLI 会话库；`GET` 查状态、`DELETE` 摘除（不动会话历史）。每次写入前自动备份到 `<dataDir>/backups/`（保留 5 份）；`config.appTaskIndex=false` 关闭，或传对象覆盖 `{taskIndexPath, cliDbPath, sqliteBin}`。注意这是 APP 私有 schema，APP 版本升级后需回归验证；APP 界面可能需要重启/切换视图才会刷新。
- **会话协作（目标/计划/压缩）**（对齐 dsh collaboration.ts）：底层用 ZCode 原生协议 `session/goal`（action: show/set/replace/pause/resume/clear）、`session/setMode` 的 plan 开关与 `session/compact`。目标视图即会话快照的 `target` 字段（objective/status/iteration/verifications…）。dsh 动作映射：`edit→replace`；`complete/blocked/disarm` 在 ZCode 无对应操作（目标完成/受阻由运行时验证驱动，返回 400）；`maxGoalRounds` 忽略（ZCode 由 token 预算/迭代自动控制）。`POST /goal` 创建目标后立即开始推进（`startedTurn:true`）。压缩是异步受理（`state: accepted` 后台执行），`already_running` 返回 409 `COMPACTION_BUSY`。计划模式转换立即生效（`pending` 恒 false），退出时恢复基础模式。会话被运行时卸载时自动 resume 后重试。
- **API 服务管理**（对齐 dsh v0.5.0）：zcode-web-service 本体就是 launchd 常驻的独立服务，没有「主端口 + 独立端口」之分——`GET /api-keys/service` 恒返回 `running:true`（端口=cfg.port，bind 0.0.0.0 时 urls 含局域网地址，管理页同步展示）；`start/stop` 属进程托管操作，恒 501 `SERVICE_PROCESS_MANAGED`（等价命令：`launchctl kickstart -k` / `launchctl bootout`）。`GET /system/status` 补齐 `standalonePort/standaloneRunning/standaloneBindIp/serviceUrls` 字段。
- **提问桥**：底层是 ZCode 的 `interaction/requestUserInput` / `interaction/requestPermission` 反向请求；答复支持 dsh 形状 `{answers:[{id,selected[],custom?}]}` 与 ZCode 原生形状 `{action:'accept'|'decline', content?, freeText?, optionId?}`。挂起超过 10 分钟自动 decline。
- **历史/统计**：从 ZCode 事件流折叠（turn.started→user、assistant 完成→assistant、turn.completed.usage→token 账本），`ttftMs/decodeMs` 等字段尽力而为。
- **更新**：`/system/updates` 恒返回无更新（本地插件无发布渠道）。

## 安装

要求：macOS、Node ≥ 18、ZCode 桌面版已登录。

```bash
bash scripts/install.sh            # 默认 127.0.0.1:3081
# bash scripts/install.sh --remote # 开放远程访问（确认 Key 强度后）
```

装完验证：

```bash
curl -s http://127.0.0.1:3081/api/v1/system/status -H "Authorization: Bearer $KEY"
open http://127.0.0.1:3081/api/v1/docs
```

- 数据面 API Key：`~/.zcode/zcode-web-service/config.json` 的 `apiKeys`（遗留强制鉴权），日常管理走 `/api/v1/settings/api-keys` 页面（本机打开即用，无需令牌）
- 管理令牌（仅远程管理时需要）：`cat ~/.zcode/zcode-web-service/admin-token`

## 快速上手

```bash
KEY=...; BASE=http://127.0.0.1:3081/api/v1

# 建会话并同步对话（等待本轮完成）
SID=$(curl -s -X POST $BASE/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/tmp","mode":"plan"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $BASE/sessions/$SID/prompt -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"统计本目录文件数"}'

# 流式对话
curl -sN -X POST $BASE/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"继续"}'

# OpenAI 客户端直连（base_url=http://127.0.0.1:3081/api/v1，api_key=$KEY）
curl -s $BASE/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}],"cwd":"/tmp"}'

# 上传文件到会话工作区 → 把返回 path 告诉会话即可被 AI 读取
curl -X POST "$BASE/sessions/$SID/files?filename=a.txt" -H "X-API-Key: $KEY" --data-binary @a.txt
```

## 流式与超时语义（重要变更）

`POST /sessions/:id/prompt-stream` / `POST /sessions/:id/prompt`（同步与 OpenAI 兼容路径同样受益）的超时**不按总运行时长掐断**（早期版本 180s 总时长超时会导致任何 >180s 的长文本/多轮任务在 180s 整被截断）。当前语义是**停滞看门狗（stall watchdog）**（移植自 pi-web-service 2026-10-27 的修复）：

- 只要本轮还有会话事件到来（文本/推理/工具调用/工具结果/usage），计时就被**重置**；持续生成、持续工具轮永远不会被打断。
- 间隔默认 `cfg.turnStallTimeoutMs`（config.json 可调，默认 180_000，即"允许 180 秒完全无事件"）；也可用请求体 `timeoutMs` / `stallTimeoutMs`（prompt-stream 也支持）覆盖。
- 真"无事件停滞"时：引擎主动 `session/stop` 收口，同步路径返回已收集的部分内容（附 `stalled: true`），流式路径发 `error`（`TURN_TIMEOUT`）后 `done` 收束，SSE 不会无限悬挂。
- SSE 路由（`prompt-stream`、`/events`、OpenAI 流式）自带 15s `: ping` 注释帧心跳，防止中间层/慢客户端空闲断流。

（ZCode 引擎为 app-server 单进程 + `session/event` 通知，无 pi 版的子进程每轮启动语义，因此不涉及 pi 版的 `agent_start`/`agent_settled` 聚合相关修复。）

## 安全

默认只绑 `127.0.0.1`；`install.sh --remote` 才会 `bind 0.0.0.0 + allowRemote:true`。API Key 管理面默认仅回环（本机免管理令牌）；`adminRemoteAccess:true` 放开远程后仍需管理令牌 + 失败限流（10 次/60 秒）。公网暴露务必前置 TLS 反代/防火墙白名单。远程调用慎用 `mode:"yolo"`。

## 卸载与排障

```bash
bash scripts/uninstall.sh           # 停服务、删 plist（保留 ~/.zcode/zcode-web-service/）
tail -50 ~/.zcode/zcode-web-service/logs/service.log
launchctl kickstart -k gui/$(id -u)/com.zcode.webservice   # 改配置后重启
```

| 现象 | 处理 |
|---|---|
| 引擎反复重启 | `logs/service.log` 找 `engine exited`/`stderr tail`；ZCode 升级后无需改配置（provider 配置自动发现） |
| 403 FORBIDDEN_REMOTE | 远端访问未开：config 里 `allowRemote:true` |
| 401 ADMIN_UNAUTHORIZED | 远程管理时令牌错误/缺失：`cat ~/.zcode/zcode-web-service/admin-token`（本机访问不会出现） |
| 会话 404/「not active」 | 空闲会话被运行时卸载，服务会自动 resume 重试；仍失败改走 `POST /sessions`（带 `sessionId` 参数） |