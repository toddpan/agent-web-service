# opencode-web-service

把 **opencode CLI**（`opencode serve`，HTTP + SSE 协议）封装成 **HTTP + SSE Web 服务**：launchd 常驻、远程可访问。**接口形状对齐家族基准 [`dsh-web-service@0.10.4`](https://github.com/toddpan/dsh-webapi)**——同一个路由族、同一套响应信封 `{ok, data?, error?, code?, timestamp}`，给 dsh-web-service 写的客户端基本可以直接换 baseUrl 使用。

接口一致性由家族契约套件保证：`node test/contract/run.mjs --target .`（126 项检查全绿，见「契约测试」节）。

## 功能一览

- **会话**：创建（工作目录 + 权限预设 + 模型/推理档位 + 会话级 systemPrompt）、原生重命名、列表/详情/历史/统计/todos、原生归档关闭
- **流式对话**：同步 prompt、SSE 流式、事件广播（断线续传）、OpenAI 兼容 `/chat/completions`
- **协作**：计划模式（原生 `plan` agent）、历史压缩（原生 compact）、取消当前轮（interrupt）；长期目标 501 降级（opencode 无目标运行时）
- **提问/审批桥**：opencode 的 `question.v2.asked` / `permission.v2.asked` 事件 → REST 挂起批次 → 远程答复（超时自动拒绝）
- **模型管理**：模型目录（含 variant 推理档位）、提供方列表、服务级默认模型、管理面 `/model-config/*` 巡检
- **文件与技能**：会话工作区文件上传/下载/分片续传、绝对路径 FS 接口、SKILL.md 技能 CRUD 与归档
- **oneNat 公网中继**：设备码一键绑定，获得专属 HTTPS 公网 API 地址（含终端 CLI 与设置页双标签）
- **密钥管理**：多 API Key（`ows_` 前缀）+ 管理令牌 + 设置页（双标签：基础服务 / 公网中继）
- **文档**：OpenAPI 3.0 + Swagger UI（离线自托管）

## 架构

```
远程客户端 ──HTTP/SSE──▶ opencode-web-service (Node ≥18, launchd 常驻, 127.0.0.1:3084)
                              │ HTTP + SSE（Basic 口令，每次启动随机）
                              ▼
                      opencode serve ──▶ opencode.db（SQLite 会话库）/ opencode 配置目录
                              │
                              ├─ GET /api/event（SSE：session.next.*、message.*、
                              │    question.v2.*、permission.v2.*…）
                              │    → 翻译成家族统一事件形状 → 每会话 ring 缓冲 → SSE
                              └─ 挂起的 question / permission
                                   → interactions 挂起队列 → /sessions/:id/questions|answers
```

服务端模块：`server/engine.mjs`（OpencodeEngine：子进程管理、HTTP 请求、SSE 事件翻译、轮次收集、问答桥）、`server/http.mjs`（路由/信封/SSE）、`server/keys-store.mjs`（多 Key 存储 + 管理令牌）、`server/routes/*`（各业务路由族）、`server/shared/*` 与 `server/onenat-relay/*`（家族共享模块，字节一致 vendoring）、`server/routes/openapi-spec.mjs`（OpenAPI 3.0）。`vendor/swagger-ui/` 自托管，`/docs` 离线可用。

## 安装

要求：macOS（launchd）、Node ≥ 18、`opencode` CLI（`opencode --version`；本插件按 `opencode 1.19.6` 的 serve 协议对接）。

```bash
# 方式一：仓库内安装（rsync 同步 + launchd 注册）
bash scripts/install.sh                # 默认 127.0.0.1:3084
# bash scripts/install.sh --remote    # 开放远程访问（确认 Key 强度后）

# 方式二：在线安装（curl | bash，走 npm registry tarball，不依赖 GitHub 仓库可见性）
curl -fsSL https://raw.githubusercontent.com/toddpan/opencode-web-service/main/scripts/install.sh | bash
# 指定版本: OPENCODE_WS_VERSION=0.1.0 curl -fsSL ... | bash
```

卸载：`bash scripts/uninstall.sh`（数据目录保留；彻底清除 `rm -rf ~/.opencode/opencode-web-service`）。

- 数据目录：`~/.opencode/opencode-web-service/`（env `OPENCODE_WS_DATA_DIR` / `OPENCODE_WS_CONFIG` 可覆盖）
- 数据面 API Key：`~/.opencode/opencode-web-service/config.json` 的 `apiKeys`（前缀 `ows_`），日常管理走设置页
- 管理令牌（仅远程管理时需要）：`cat ~/.opencode/opencode-web-service/admin-token`

## 快速开始

```bash
KEY=...; BASE=http://127.0.0.1:3084/api/v1

# 建会话并同步对话（等待本轮完成）
SID=$(curl -s -X POST $BASE/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/tmp","mode":"workspace-write"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $BASE/sessions/$SID/prompt -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"统计本目录文件数"}'

# 流式对话（SSE：connected/delta/reasoning/tool_call/tool_result/usage/turn_end/done）
curl -sN -X POST $BASE/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"继续"}'

# OpenAI 客户端直连（base_url=http://127.0.0.1:3084/api/v1，api_key=$KEY）
curl -s $BASE/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}],"cwd":"/tmp"}'

# 会话级 systemPrompt（旧版 message 端点的 per-message system，逐轮携带）
curl -X PUT $BASE/sessions/$SID/system-prompt -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"systemPrompt":"始终用中文回答"}'

# 上传文件到会话工作区 → 把返回 path 告诉会话即可被 AI 读取
curl -X POST "$BASE/sessions/$SID/files?filename=a.txt" -H "X-API-Key: $KEY" --data-binary @a.txt
```

## 鉴权

- 数据面：`Authorization: Bearer <key>` 或 `X-API-Key`；恒公开 `/docs`、`/openapi.json`、`/healthz`、`/system/updates`。
- 管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`、设置页）：本机回环免凭证直接管理；跨源请求拒绝；配置 `adminRemoteAccess:true` 放开远程后需 `X-Admin-Token`（失败限流 10 次/60 秒）。

## 路由表（对齐 dsh-web-service 0.10.4）

| 分组 | 路由 |
|---|---|
| system | `GET /system/status`（含 `opencodeVersion`、`workspacesCount`、`providers`、`capabilities`）· `GET /system/updates` · `GET /ping`（IP/MAC 指纹）· `GET /healthz`（附加） |
| workspaces | `GET/POST /workspaces` · `GET/PUT/DELETE /workspaces/:id` · `GET /workspaces/:id/sessions`（从会话派生 + 标题覆写登记） |
| sessions | `GET/POST /sessions` · `GET/PUT/DELETE /sessions/:id` · `GET/PUT /sessions/:id/system-prompt` · `GET /sessions/:id/history` · `GET /sessions/:id/stats` · `GET /sessions/:id/todos` · `GET /sessions/:id/skills` · `GET/PUT /sessions/:id/permission` · `GET/POST/PUT /sessions/:id/goal`（501 降级）· `GET/PUT /sessions/:id/plan` · `POST /sessions/:id/compact` · `POST /sessions/:id/cancel` · `GET/PUT/DELETE /sessions/:id/app-registration`（zcode 专属能力位，缺省 501 DISABLED） |
| streaming | `POST /sessions/:id/prompt`（同步）· `POST /sessions/:id/prompt-stream`（SSE）· `GET /sessions/:id/events`（SSE 广播；附加 `?afterSeq=` 续传、`?live=false` JSON）· `POST /chat/completions`（OpenAI 兼容） |
| models | `GET /models`（`teamModeSupported:false`）· `GET/PUT /models/default`（PUT 写服务 config.json）· `GET /providers` · `GET /presets`（恒空）· `GET /settings` · `PATCH /settings/:namespace`（仅 web-service 子集） |
| model-config | `GET /model-config/inspect`（runtime=opencode 真实巡检）· `GET /model-config/native/inspect`、`POST /model-config/{preview,apply,rollback}`（恒 501 NOT_SUPPORTED）· `GET /model-config/node/inspect`、`POST /model-config/node/{preview,apply,rollback}`（恒 503 MODEL_NODE_NOT_INSTALLED） |
| fs | `GET /fs/list` · `GET /fs/download`（支持 `?offset=&length=` 与 `Range` 头区间读，206/416）· `POST /fs/mkdir` · `DELETE /fs/remove` · `POST /fs/upload`（multipart 或原始流） |
| fs-v2 | `POST /fs/move` · `POST /fs/copy` · `POST /fs/rename` · `GET /fs/stat`（sha256/ETag）· `GET /fs/tree`（depth/glob/type/since 过滤 + 游标分页）· `POST /fs/edit` · `POST /fs/patch` · `POST /fs/append` · `POST /fs/write`（If-Match 条件写）· `POST /fs/batch` · `POST /fs/archive`（zip/tar.gz）· `GET /fs/head` · `GET /fs/tail`（写操作支持 `Idempotency-Key` 幂等重试与 `dryRun` 预览，契约 0.11.0 对齐 dsh 参照实现） |
| files | `GET/POST /sessions/:id/files` · `GET /sessions/:id/files/download` · `POST /sessions/:id/files/resumable` + `GET/PUT/DELETE .../resumable/:uploadId` + `POST .../complete`（分片断点续传，落盘会话工作区） |
| skills | `GET/POST /skills` · `GET /skills/:name` · `GET /skills/:name/body` · `GET /skills/:name/archive`（.tgz）· `PUT/DELETE /skills/:name`（根：user=opencode 配置目录 skills / agents=`~/.agents/skills` / project（`.opencode/skills` 优先）/ custom=`cfg.customSkillDirs`；兼容 `root=user-dsh` 别名） |
| plugins | `GET /plugins`（opencode 配置 `plugin` 数组投影，`family:'opencode'`） |
| questions | `GET /sessions/:id/questions`（`source:'rest-bridge'`）· `POST /sessions/:id/answers`（答复桥；附加 `GET /questions` 全局视角） |
| keys | `GET /settings/api-keys`（管理页，双标签）· `GET/POST /api-keys` · `PATCH/DELETE /api-keys/:id` · `POST /api-keys/:id/{rotate,reveal,revoke}` · `GET/PUT /api-keys/auth` · `GET /api-keys/service` + `GET /api-keys/service/free-port` + `GET/PUT /api-keys/port` · `POST /api-keys/service/{start,stop}`（恒 501，launchd 托管） |
| onenat | `GET /onenat-relay` · `POST /onenat-relay/device/{start,cancel}` · `POST /onenat-relay/{start,stop,unbind}` · `GET /onenat-relay/client/update` · `POST /onenat-relay/client/{install,upgrade}` · `GET /onenat-relay/client/logs` · `GET /onenat-relay/local-token`（仅本机回环同源） |
| docs | `GET /docs` · `GET /docs/reference`（Swagger UI）· `GET /openapi.json` |

## 权限预设映射表

opencode 的权限由**会话的 agent** 决定：内置 `plan`（"Plan mode. Disallows all edit tools."）对编辑类工具判 deny，`build` 判 allow；会话级 permission 规则集可写但求值端点不据此判 deny（1.19.6 实测）。因此预设只做如实的 agent 映射（引擎 `PRESETS` 表），`sandbox`/`approvalPolicy` 字段仅为家族形状的标签位，**本服务不放宽也不收紧宿主权限**：

| 预设名 | → agent | sandbox（标签） | approval（标签） | 说明 |
|---|---|---|---|---|
| `read-only` | `plan` | read-only | on-request | dsh 预设直映（禁编辑类工具） |
| `plan` | `plan` | read-only | on-request | 计划模式（原生 plan agent） |
| `workspace-write` | `build` | workspace-write | host-config | dsh 预设直映（**服务缺省**） |
| `danger-full-access` | `build` | danger-full-access | host-config | dsh 预设直映（权限遵循宿主配置） |
| `full-access` / `full` | `build` | danger-full-access | host-config | dsh/claude 别名 |
| `acceptEdits` | `build` | workspace-write | host-config | 自动接受编辑 |
| `default` | `build` | workspace-write | host-config | claude 风格缺省 |
| `bypassPermissions` / `yolo` | `build` | danger-full-access | host-config | zcode 风格 |
| `build` | `build` | workspace-write | host-config | zcode 近似 |
| `edit` | `build` | workspace-write | host-config | zcode 近似 |

生效时机：`POST /sessions` 的 mode 随建会话即刻生效（显式带 agent，未指定 agent 的新会话在 opencode 权限求值里走向不确定）；`PUT /sessions/:id/permission` 与计划模式**立即切换 agent 生效**（`POST /api/session/{id}/agent`）。工具执行审批仍按用户 opencode 配置弹出（经提问桥转 REST 答复）。

## opencode 能力说明（systemPrompt / teamMode / goal / compact / plan）

- **systemPrompt（原生生效）**：opencode 支持旧版 message 端点的 per-message `system` 覆盖——会话带 systemPrompt 时，本服务每轮经 `POST /session/{id}/message` 携带（不影响宿主消息历史的其它字段）；不带时走新面 `POST /api/session/{id}/prompt`。`POST /sessions {systemPrompt}` 直接记入会话（首轮即生效，`systemPrompt` 与 `appendSystemPrompt` 等价别名）；`PUT /sessions/:id/system-prompt` 在会话空闲时更新。回合进行中更新返回 `applied:false` + reason「当前回合进行中，下一回合起生效」——**不谎报 applied**。`capabilities.sessionSystemPrompt: true`。
- **teamMode（不支持）**：opencode 无稳定的会话级多智能体开关 → `POST/PUT /sessions` 的 `teamMode` 返回 `{supported:false, applied:false, reason:'host-not-supported'}`，`GET /sessions/:id` 的 `teamMode` 恒出现（`supported:false`），`GET /models` 的 `teamModeSupported:false`。
- **goal（501 降级）**：opencode 无长期目标运行时 → `GET` 已知会话恒 `{goal:null}`（未知 409）；`POST/PUT` 入参校验先行（缺 objective / 非法 action → 400 形状）后恒 `501 SERVICE_UNAVAILABLE`，绝不 404。
- **compact（原生）**：`POST /sessions/:id/compact` → opencode 原生 compact（异步受理 `state:'accepted'`，完成时 `session.compacted` 事件进事件流）。注意 compact 会调用一次模型做摘要。
- **plan（原生）**：`PUT /sessions/:id/plan {active:true}` 切换到内置 `plan` agent（禁编辑类工具，立即生效）；`{active:false}` 切回基础预设的 agent。`GET /plan` 返回 `{active, pending:false, baseMode}`。

## oneNat 公网中继

把本机 3084 端口经开源内网穿透项目 [oneNat](https://github.com/toddpan/onenat) 暴露为专属 HTTPS 公网地址（无需公网 IP/端口映射）：

```bash
# 终端授权（推荐）：设备码 → 浏览器确认 → 隧道自动上线
opencode-onenat login [--server https://natpass.yikaihui.com] [--name 我的节点]
opencode-onenat status
opencode-onenat logs
opencode-onenat logout
```

或打开设置页 `http://127.0.0.1:3084/api/v1/settings/api-keys` →「公网中继 · oneNat」标签完成设备码绑定。绑定在线后：

- 「基础服务」页直显完整公网 API 地址（`https://<节点>.natpass.yikaihui.com/api/v1`）+ 一键复制，curl 示例自动切换公网地址；
- 托管 API Key 自动创建（`oneNat Relay（自动托管）`）并开启鉴权，设备令牌 AES-256-GCM 静态加密落盘（`relay-seal.key`，0600）；
- `GET /onenat-relay` 可查状态（`tunnel.phase: online` 时带 `publicApiUrl`）；解绑 `POST /onenat-relay/unbind` 吊销托管 Key。

相关配置：`defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）、`onenatAppType`（缺省 `'dsh-web-service'`——oneNat 服务端 app_type 白名单只认 API 协议族，兄弟插件与 dsh 同接口同协议族，故沿用同一白名值）。

## 流式与超时语义

`prompt` / `prompt-stream` / `/chat/completions` 的超时**不按总运行时长掐断**，而是**停滞看门狗（stall watchdog）**：

- 只要本轮还有会话事件到来（文本/推理/工具调用/结果/usage），计时就被**重置**；持续生成、多轮工具调用永不中断。
- 间隔默认 `cfg.turnStallTimeoutMs`（默认 180_000），请求体 `timeoutMs` / `stallTimeoutMs` 可覆盖。
- 真「无事件停滞」时：引擎主动 interrupt 收口，同步路径返回已收集的部分内容（附 `stalled:true`），流式路径发 `error`（`TURN_TIMEOUT`）后 `done` 收束。
- SSE 路由自带 15s `: ping` 注释帧心跳。

## 契约测试

```bash
npm test                # node --test：契约套件（vendor 包装）+ 引擎/路由单测，全部离线
npm run test:contract   # node test/contract/run.mjs --target .（126 项检查）
```

- 契约夹具（`test/harness.mjs` + `test/fake-engine.mjs` + `test/fake-onenat.mjs`）：随机端口、临时数据目录、FakeEngine/FakeOnenatRelay，全程不触真实 opencode 与真实 oneNat。
- `/model-config/*`、`/sessions/{id}/system-prompt`、`/onenat-relay/*` 的 OpenAPI 声明由共享模块同源生成（`server/shared/routes/openapi.mjs`、`server/onenat-relay/openapi.mjs`），与路由代码字节同源；其余家族操作的响应码集合与契约表 `openapi-responses.json` 逐条相等。

**宿主专属（hostSpecific）6 条操作的响应码取值与理由**（契约允许各宿主不同，opencode 按真实行为声明）：

| 操作 | 声明 | 理由 |
|---|---|---|
| `PUT /models/default` | 200/400/500 | 写**本服务** config.json 的 `defaultModel`（不改用户 opencode 配置）→ 成功 200；缺 `provider`/`model` → 400；写盘失败 → 500 |
| `POST /sessions/{id}/goal` | 400/501 | opencode 无目标运行时：缺 objective → 400 `INVALID_INPUT`；校验通过后恒 501 `SERVICE_UNAVAILABLE`（与 pi 同款降级口径） |
| `PUT /sessions/{id}/goal` | 400/501 | action 非法/缺 objective → 400；校验通过后恒 501 `SERVICE_UNAVAILABLE` |
| `GET /sessions/{id}/app-registration` | 200/500/501 | zcode 专属 APP 任务索引能力位。本服务**缺省关闭**（config.appTaskIndex 未开启）→ 恒 501 `DISABLED`；显式启用后 200（读状态）/500 |
| `PUT /sessions/{id}/app-registration` | 200/409/500/501/503 | 同上：缺省 501；启用后 200（登记成功）/409（会话未持久化）/503（索引不可用）/500 |
| `DELETE /sessions/{id}/app-registration` | 200/500/501 | 同上：缺省 501；启用后 200（摘除幂等）/500 |

- 引擎单测宿主是 `test/fixtures/fake-opencode-serve.mjs`（HTTP + SSE 假 `opencode serve`，带 Basic 口令校验与 `/api/event` 事件流），覆盖：启动轮询、请求超时、崩溃记录、口令校验、会话创建/恢复/重命名/归档、新面与旧面（systemPrompt）两路事件翻译、waitTurn 正常结束与停滞看门狗、取消、提问/审批挂起与答复桥（含超时自动拒绝）、systemPrompt 空闲/进行中两态、模型目录/默认模型、会话级模型与推理档位、插件清单。
- `test/contract/` 是契约包自包含快照，**勿手改**：`node agent-web-service/scripts/sync-contract.mjs <插件目录>` 重新生成；`server/shared/`、`server/onenat-relay/` 同理由 `sync-shared.mjs` 分发。

## 安全

默认只绑 `127.0.0.1`；`install.sh --remote` 才会 `bind 0.0.0.0 + allowRemote:true`。API Key 管理面默认仅回环（本机免管理令牌）；`adminRemoteAccess:true` 放开远程后仍需管理令牌 + 失败限流（10 次/60 秒）。公网暴露务必前置 TLS 反代/防火墙白名单。引擎侧：`opencode serve` 子进程只绑回环、口令每次启动随机（48 hex）并强制 Basic 认证，远程不可直连。远程调用慎用 `danger-full-access`/`yolo` 预设。

## FAQ

**Q：没配付费模型能用吗？**
能。opencode 自带免费 `opencode` provider，`GET /models` / `GET /providers` / `/model-config/inspect` 会如实反映可用模型（`/api/model` + `/api/provider` 投影，绝不回显凭据）。本服务的 `PUT /models/default` 只写**本服务** config.json 的 `defaultModel`，不改你的 `opencode.json`；也可以按会话覆盖：`POST /sessions {provider, model, reasoningEffort}`（→ opencode model.variant，下一轮生效）。

**Q：`opencode` 不在 launchd 的 PATH 里？**
`scripts/install.sh` 会依次找 PATH、`/usr/local/bin`、`/opt/homebrew/bin`、`~/.opencode/bin`、`~/.local/bin`，把解析出的绝对路径写进 `config.json` 的 `opencodeBin`；手动部署时也可以在配置里显式指定。

**Q：远程访问怎么开？**
`bash scripts/install.sh --remote`（`bind=0.0.0.0` + `allowRemote:true`），或经 `PATCH /settings/web-service` 修改后重启。远程务必配合强 API Key 与 TLS 反代；管理面远程还需 `adminRemoteAccess:true` + `X-Admin-Token`。

**Q：与 zcode-web-service / claude-code-web-service / codex-web-service / pi-web-service 的关系？**
同一家族的五个插件：同一套 HTTP+SSE 契约（`docs/INTERFACE-CONTRACT.md`）、同一份宿主无关共享代码（`server/shared/`、`server/onenat-relay/`），只是把不同 agent 宿主开放成同一 REST 面。给 dsh-web-service 写的客户端换 baseUrl 即可用于任一插件。

**Q：引擎反复重启 / 会话 404？**
`tail -50 ~/.opencode/opencode-web-service/logs/service.log` 找 `engine exited`/`stderr tail`；opencode 退出后 3 秒自动重启。改配置后 `launchctl kickstart -k gui/$(id -u)/com.opencode.webservice`。
