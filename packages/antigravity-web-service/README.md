# antigravity-web-service

把 **Antigravity CLI**（Google **`agy`**，stream-json 无头协议）封装成 **HTTP + SSE Web 服务**：launchd 常驻、远程可访问。**接口形状对齐家族基准 [`dsh-web-service@0.10.4`](https://github.com/toddpan/dsh-webapi)**——同一个路由族、同一套响应信封 `{ok, data?, error?, code?, timestamp}`，给 dsh-web-service 写的客户端基本可以直接换 baseUrl 使用。

接口一致性由家族契约套件保证：`node test/contract/run.mjs --target .`（**126 项检查全绿**，见「契约测试」节）。

## 功能一览

- **会话**：创建（工作目录 + 权限预设 + 模型/推理档位）、重命名（服务侧标题）、列表/详情/历史/统计/todos、归档关闭
- **流式对话**：同步 prompt、SSE 流式、事件广播（断线续传）、OpenAI 兼容 `/chat/completions`
- **长驻进程**：每会话一个 `agy --input-format stream-json` 进程，多轮复用；空闲回收、崩溃后带 `--conversation <uuid>` 自动复活（agy trajectory 落盘在 agy 自身数据目录，本服务只存 publicId↔agyId 映射）
- **模型管理**：`agy models` 实时目录（档位内嵌在模型 id，如 `gemini-4-neon-high`）、服务级默认模型、会话级切模型/推理档位（换 id 档位后缀或 `--effort`）、管理面 `/model-config/*` 巡检
- **计划模式**：预设 → agy `--mode`（plan/read-only → `plan`；workspace-write 等 → `accept-edits`；危险别名 → `auto`）
- **文件与技能**：会话工作区文件上传/下载/分片续传、绝对路径 FS 接口、SKILL.md 技能 CRUD 与归档（技能根：`~/.gemini/antigravity-cli/skills`、`~/.agents/skills`、工作区 `.agents/skills`）
- **插件清单**：`agy plugin list --json` 投影（引擎不可用时扫 `~/.gemini/config/plugins/*/plugin.json` 兜底）
- **oneNat 公网中继**：设备码一键绑定，获得专属 HTTPS 公网 API 地址（含终端 CLI 与设置页双标签）
- **密钥管理**：多 API Key（`ows_` 前缀）+ 管理令牌 + 设置页（双标签：基础服务 / 公网中继）
- **文档**：OpenAPI 3.0 + Swagger UI（离线自托管）

## 无头能力边界（契约退化形状，路由恒存在、绝不 404）

agy 的 stream-json 无头通道没有交互应答与注入通道，以下能力按契约退化形状如实降级：

- **权限**：默认 `skipPermissions: true`——spawn 带 `--dangerously-skip-permissions`（无人值守可用；数据面另有 API Key 鉴权 + 默认只听回环）。保守部署在 `config.json` 设 `"skipPermissions": false`（工具权限请求将挂起该轮）
- **会话级 systemPrompt**：agy 无注入通道 → `supported:false, applied:false`（文本仍按期望状态落盘，不谎报 applied；`capabilities.sessionSystemPrompt: false`）
- **长期目标 / 会话压缩**：goal 恒 501 `SERVICE_UNAVAILABLE`（show 恒 `{goal:null}`）；compact 如实「受理」（回收空闲进程释放上下文驻留，agy cascade 自管上下文压缩）
- **提问/审批桥**：`/sessions/:id/questions` 恒空、`/answers` 恒 `NOT_FOUND`（无头模式无权限弹窗可答；会话里避免用 ask_question/审批类工具）
- **plan（GET/PUT）**：501 退化形状（agy 无独立计划产物运行时；只读审查请用 `read-only`/`plan` 预设 → `--mode plan`）

## 架构

```
远程客户端 ──HTTP/SSE──▶ antigravity-web-service (Node ≥18, launchd 常驻, 127.0.0.1:3085)
                              │ 每会话一个 agy 进程（stdin 喂 user 事件 / stdout NDJSON）
                              ▼
        agy --input-format stream-json --output-format stream-json --print-timeout 0s
            [--dangerously-skip-permissions] [--mode accept-edits|auto|plan]
            [--model <id>] [--effort <档位>] [--agent <名>] [--conversation <uuid>] [--add-dir <dir>…]
            │ init / step_update / result 三类 NDJSON → 翻译成家族统一事件形状
            ▼
        每会话 ring 缓冲（turn.started / model.streaming / tool.updated / turn.usage /
        turn.completed / turn.failed / session.updated）→ SSE 广播 + 历史折叠
```

- **进程模型**（`server/engine.mjs` `AntigravityEngine`）：每会话至多一个 agy 进程（agy 对同一 conversation 有进程锁，Hub / remote-control 占用时复活会失败并如实报错）；多轮复用同一进程；stdin 关闭即 exit 0；SIGINT 请求中断（result `INTERRUPTED` 或进程退出收口）；空闲超时回收、崩溃后下次 send 以 `--conversation <agyId>` 复活；publicId↔agyId 与会话元数据持久化在 `dataDir/sessions-index.json`（同 claude-code 引擎口径）
- ⚠ agy 的 `-p` 是贪心 flag（会吞掉后一个参数），无头多轮一律不带 `-p`、提示词走 stdin
- 其余模块：`server/http.mjs`（路由/信封/SSE）、`server/keys-store.mjs`（多 Key 存储 + 管理令牌）、`server/routes/*`（各业务路由族）、`server/shared/*` 与 `server/onenat-relay/*`（家族共享模块，字节一致 vendoring）、`server/routes/openapi-spec.mjs`（OpenAPI 3.0）。`vendor/swagger-ui/` 自托管，`/docs` 离线可用

## 安装

要求：macOS（launchd）、Node ≥ 18、`agy` CLI 已登录（`agy login --status`；本插件按 `agy 1.6.x` 的 stream-json 协议对接）。

```bash
# 方式一：仓库内安装（rsync 同步 + launchd 注册）
bash scripts/install.sh                # 默认 127.0.0.1:3085（自动找 PATH / /usr/local/bin / /opt/homebrew/bin / ~/.local/bin 的 agy）
# bash scripts/install.sh --remote    # 开放远程访问（确认 Key 强度后）

# 方式二：在线安装（curl | bash，走 npm registry tarball，不依赖 GitHub 仓库可见性）
curl -fsSL https://raw.githubusercontent.com/toddpan/antigravity-web-service/main/scripts/install.sh | bash
# 指定版本: ANTIGRAVITY_WS_VERSION=0.1.0 curl -fsSL ... | bash
```

卸载：`bash scripts/uninstall.sh`（数据目录保留；彻底清除 `rm -rf ~/.antigravity/antigravity-web-service`）。

- 数据目录：`~/.antigravity/antigravity-web-service/`（env `ANTIGRAVITY_WS_DATA_DIR` / `ANTIGRAVITY_WS_CONFIG` 可覆盖）
- 数据面 API Key：`~/.antigravity/antigravity-web-service/config.json` 的 `apiKeys`（前缀 `ows_`），日常管理走设置页
- 管理令牌（仅远程管理时需要）：`cat ~/.antigravity/antigravity-web-service/admin-token`

## 快速开始

```bash
KEY=...; BASE=http://127.0.0.1:3085/api/v1

# 建会话并同步对话（等待本轮完成）
SID=$(curl -s -X POST $BASE/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/tmp","mode":"workspace-write"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $BASE/sessions/$SID/prompt -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"统计本目录文件数"}'

# 流式对话（SSE：connected/delta/tool_call/tool_result/usage/turn_end/done）
curl -sN -X POST $BASE/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"继续"}'

# OpenAI 客户端直连（base_url=http://127.0.0.1:3085/api/v1，api_key=$KEY）
curl -s $BASE/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}],"cwd":"/tmp"}'

# 上传文件到会话工作区 → 把返回 path 告诉会话即可被 AI 读取
curl -X POST "$BASE/sessions/$SID/files?filename=a.txt" -H "X-API-Key: $KEY" --data-binary @a.txt
```

配置（`config.json`）关键项：`agyBin`（agy 路径）、`port`/`bind`/`allowRemote`、`skipPermissions`（默认 `true`）、`defaultEffort`（`low|medium|high|xhigh|max`）、`defaultModel`（`antigravity/<model-id>`，只影响之后创建的会话）、`defaultMode`。

## 鉴权

- 数据面：`Authorization: Bearer <key>` 或 `X-API-Key`；恒公开 `/docs`、`/openapi.json`、`/healthz`、`/system/updates`。
- 管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`、设置页）：本机回环免凭证直接管理；跨源请求拒绝；配置 `adminRemoteAccess:true` 放开远程后需 `X-Admin-Token`（失败限流 10 次/60 秒）。

## 路由表（对齐 dsh-web-service 0.10.4）

| 分组 | 路由 |
|---|---|
| system | `GET /system/status`（含 `agyVersion`、`workspacesCount`、`providers`、`capabilities`）· `GET /system/updates` · `GET /ping`（IP/MAC 指纹）· `GET /healthz`（附加） |
| workspaces | `GET/POST /workspaces` · `GET/PUT/DELETE /workspaces/:id` · `GET /workspaces/:id/sessions`（从会话派生 + 标题覆写登记） |
| sessions | `GET/POST /sessions` · `GET/PUT/DELETE /sessions/:id` · `GET/PUT /sessions/:id/system-prompt`（退化：`supported:false`）· `GET /sessions/:id/history` · `GET /sessions/:id/stats` · `GET /sessions/:id/todos` · `GET /sessions/:id/skills` · `GET/PUT /sessions/:id/permission` · `GET/POST/PUT /sessions/:id/goal`（501 降级）· `GET/PUT /sessions/:id/plan`（501 降级）· `POST /sessions/:id/compact`（受理）· `POST /sessions/:id/cancel` · `GET/PUT/DELETE /sessions/:id/app-registration`（zcode 专属能力位，缺省 501 DISABLED） |
| streaming | `POST /sessions/:id/prompt`（同步）· `POST /sessions/:id/prompt-stream`（SSE）· `GET /sessions/:id/events`（SSE 广播；附加 `?afterSeq=` 续传、`?live=false` JSON）· `POST /chat/completions`（OpenAI 兼容） |
| models | `GET /models`（`teamModeSupported:false`）· `GET/PUT /models/default`（PUT 写服务 config.json，不改用户 agy 配置）· `GET /providers` · `GET /presets`（恒空）· `GET /settings` · `PATCH /settings/:namespace`（仅 web-service 子集） |
| model-config | `GET /model-config/inspect`（runtime=antigravity 真实巡检）· `GET /model-config/native/inspect`、`POST /model-config/{preview,apply,rollback}`（恒 501 NOT_SUPPORTED）· `GET /model-config/node/inspect`、`POST /model-config/node/{preview,apply,rollback}`（恒 503 MODEL_NODE_NOT_INSTALLED） |
| fs | `GET /fs/list` · `GET /fs/download`（支持 `?offset=&length=` 与 `Range` 头字节区间读） · `POST /fs/mkdir` · `DELETE /fs/remove` · `POST /fs/upload`（multipart 或原始流）；v2 扩展：`POST /fs/move` · `POST /fs/copy` · `POST /fs/rename` · `GET /fs/stat` · `GET /fs/tree` · `POST /fs/edit` · `POST /fs/patch` · `POST /fs/append` · `POST /fs/write` · `POST /fs/batch` · `POST /fs/archive` · `GET /fs/head` · `GET /fs/tail`（写操作支持 `Idempotency-Key` 幂等重试与 `dryRun` 预览） |
| files | `GET/POST /sessions/:id/files` · `GET /sessions/:id/files/download` · `POST /sessions/:id/files/resumable` + `GET/PUT/DELETE .../resumable/:uploadId` + `POST .../complete`（分片断点续传，落盘会话工作区） |
| skills | `GET/POST /skills` · `GET /skills/:name` · `GET /skills/:name/body` · `GET /skills/:name/archive`（.tgz）· `PUT/DELETE /skills/:name`（根：user=`~/.gemini/antigravity-cli/skills` / agents=`~/.agents/skills` / project（`.agents/skills` 优先）/ custom=`cfg.customSkillDirs`；兼容 `root=user-dsh` 别名） |
| plugins | `GET /plugins`（`agy plugin list --json` 投影 + 插件目录兜底，`family:'antigravity'`） |
| questions | `GET /sessions/:id/questions`（恒空批次）· `POST /sessions/:id/answers`（恒 NOT_FOUND；附加 `GET /questions` 全局视角） |
| keys | `GET /settings/api-keys`（管理页，双标签）· `GET/POST /api-keys` · `PATCH/DELETE /api-keys/:id` · `POST /api-keys/:id/{rotate,reveal,revoke}` · `GET/PUT /api-keys/auth` · `GET /api-keys/service` + `GET /api-keys/service/free-port` + `GET/PUT /api-keys/port` · `POST /api-keys/service/{start,stop}`（恒 501，launchd 托管） |
| onenat | `GET /onenat-relay` · `POST /onenat-relay/device/{start,cancel}` · `POST /onenat-relay/{start,stop,unbind}` · `GET /onenat-relay/client/update` · `POST /onenat-relay/client/{install,upgrade}` · `GET /onenat-relay/client/logs` · `GET /onenat-relay/local-token`（仅本机回环同源） |
| docs | `GET /docs` · `GET /docs/reference`（Swagger UI）· `GET /openapi.json` |

## 权限预设映射表

agy 无头模式没有应答权限弹窗的通道，本服务默认带 `--dangerously-skip-permissions` spawn（`config.json` 的 `skipPermissions:false` 可关）。预设的实际作用是选择 **agy `--mode`**（进程级旗标：空闲进程立即重启进程生效；回合中下一轮生效），`sandbox`/`approvalPolicy` 字段仅为家族形状的标签位：

| 预设名 | → agy `--mode` | sandbox（标签） | approval（标签） | 说明 |
|---|---|---|---|---|
| `read-only` | `plan` | read-only | on-request | dsh 预设直映（只读审查） |
| `plan` | `plan` | read-only | on-request | 计划模式 |
| `workspace-write` | `accept-edits` | workspace-write | never | dsh 预设直映（**服务缺省**） |
| `acceptEdits` / `build` / `edit` / `default` | `accept-edits` | workspace-write | never | 自动接受编辑 |
| `danger-full-access` / `full-access` / `full` / `bypassPermissions` / `yolo` | `auto` | danger-full-access | never | 全自动 |

## oneNat 公网中继

把本机 3085 端口经开源内网穿透项目 [oneNat](https://github.com/toddpan/onenat) 暴露为专属 HTTPS 公网地址（无需公网 IP/端口映射）：

```bash
# 终端授权（推荐）：设备码 → 浏览器确认 → 隧道自动上线
antigravity-onenat login [--server https://natpass.yikaihui.com] [--name 我的节点]
antigravity-onenat status
antigravity-onenat logs
antigravity-onenat logout
```

或打开设置页 `http://127.0.0.1:3085/api/v1/settings/api-keys` →「公网中继 · oneNat」标签完成设备码绑定。绑定在线后：

- 「基础服务」页直显完整公网 API 地址（`https://<节点>.natpass.yikaihui.com/api/v1`）+ 一键复制，curl 示例自动切换公网地址；
- 托管 API Key 自动创建（`oneNat Relay（自动托管）`）并开启鉴权，设备令牌 AES-256-GCM 静态加密落盘（`relay-seal.key`，0600）；
- `GET /onenat-relay` 可查状态（`tunnel.phase: online` 时带 `publicApiUrl`）；解绑 `POST /onenat-relay/unbind` 吊销托管 Key。

相关配置：`defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）、`onenatAppType`（缺省 `'dsh-web-service'`——oneNat 服务端 app_type 白名单只认 API 协议族，兄弟插件与 dsh 同接口同协议族，故沿用同一白名值）。

## 流式与超时语义

`prompt` / `prompt-stream` / `/chat/completions` 的超时**不按总运行时长掐断**，而是**停滞看门狗（stall watchdog）**：

- 只要本轮还有会话事件到来（文本/工具调用/结果/usage），计时就被**重置**；持续生成、多轮工具调用永不中断。
- 间隔默认 `cfg.turnStallTimeoutMs`（默认 180_000），请求体 `timeoutMs` / `stallTimeoutMs` 可覆盖。
- 真「无事件停滞」时：引擎主动 SIGINT 收口，同步路径返回已收集的部分内容（附 `stalled:true`），流式路径发 `error`（`TURN_TIMEOUT`）后 `done` 收束。
- SSE 路由自带 15s `: ping` 注释帧心跳。

## 契约测试

```bash
npm test                # node --test：契约套件（vendor 包装）+ 引擎/路由单测，全部离线
npm run test:contract   # node test/contract/run.mjs --target .（126 项检查）
```

- 契约夹具（`test/harness.mjs` + `test/fake-engine.mjs` + `test/fake-onenat.mjs`）：随机端口、临时数据目录、FakeEngine/FakeOnenatRelay，全程不触真实 agy 与真实 oneNat。
- 引擎单测宿主是 `test/fixtures/fake-agy.mjs`（脚本化假 agy NDJSON 进程，场景 `normal|tool|error|stall|crash|slowinit` 经 env `FAKE_AGY_SCRIPT` 选择），覆盖：spawn 旗标（`--mode/--model/--effort/--add-dir/--conversation/--dangerously-skip-permissions`）、一轮对话事件翻译（text_delta/tool_call/tool.updated/usage/turn.completed）、error 轮、停滞看门狗、SIGINT 取消、崩溃复活（`--conversation` 带回）、spawn ENOENT 异步收口、空闲回收、index 持久化、模型目录/默认模型/会话级模型与档位、插件清单、提问桥与 systemPrompt 退化形状、预设映射表。
- `test/contract/` 是契约包自包含快照，**勿手改**：`node agent-web-service/scripts/sync-contract.mjs <插件目录>` 重新生成；`server/shared/`、`server/onenat-relay/` 同理由 `sync-shared.mjs` 分发。
- `/model-config/*`、`/sessions/{id}/system-prompt`、`/onenat-relay/*` 的 OpenAPI 声明由共享模块同源生成（`server/shared/routes/openapi.mjs`、`server/onenat-relay/openapi.mjs`），与路由代码字节同源；其余家族操作的响应码集合与契约表 `openapi-responses.json` 逐条相等。

## 安全

默认只绑 `127.0.0.1`；`install.sh --remote` 才会 `bind 0.0.0.0 + allowRemote:true`。API Key 管理面默认仅回环（本机免管理令牌）；`adminRemoteAccess:true` 放开远程后仍需管理令牌 + 失败限流（10 次/60 秒）。公网暴露务必前置 TLS 反代/防火墙白名单。引擎侧：每会话 agy 子进程只在本服务进程内驱动（无监听端口），`AGY_CLI_DISABLE_AUTO_UPDATE=1` 注入避免 launchd 下自更新换二进制；**`skipPermissions:true` 意味着 agy 会无人值守执行工具（含写文件/跑命令）**——请确保 API Key 强度与网络边界，远程调用慎用 `danger-full-access`/`yolo` 预设。

## FAQ

**Q：没配付费模型能用吗？**
能。`agy` 走登录态自带的模型目录（`agy models`，订阅内配额），`GET /models` / `GET /providers` 实时投影（登录态异常时回落静态目录）。本服务的 `PUT /models/default` 只写**本服务** config.json 的 `defaultModel`，不改你的 `~/.gemini/antigravity-cli/settings.json`；也可以按会话覆盖：`POST /sessions {model, reasoningEffort}`（下一轮 spawn 生效）。

**Q：`agy` 不在 launchd 的 PATH 里？**
`scripts/install.sh` 会依次找 PATH、`/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin`，把解析出的绝对路径写进 `config.json` 的 `agyBin`；手动部署时也可以在配置里显式指定。

**Q：远程访问怎么开？**
`bash scripts/install.sh --remote`（`bind=0.0.0.0` + `allowRemote:true`），或经 `PATCH /settings/web-service` 修改后重启。远程务必配合强 API Key 与 TLS 反代；管理面远程还需 `adminRemoteAccess:true` + `X-Admin-Token`。

**Q：为什么回答权限弹窗的工具会挂？**
agy 的 stream-json 无头通道没有应答弹窗的入口。默认 `skipPermissions:true` 直接跳过弹窗；若设了 `false`，弹窗类工具（或会话里主动用 ask_question）会挂起该轮直到停滞看门狗收口。**无头会话请避免 ask_question / 审批类工具。**

**Q：同一会话能同时在 agy CLI 和本服务里聊吗？**
不能。agy 对同一 conversation 有进程锁（CLI / Hub / remote-control / 本服务互相排斥）。先关掉占用方再让本服务复活该会话。

**Q：与 zcode-web-service / claude-code-web-service / codex-web-service / pi-web-service / opencode-cli-web-service 的关系？**
同一家族的六个插件：同一套 HTTP+SSE 契约（`docs/INTERFACE-CONTRACT.md`）、同一份宿主无关共享代码（`server/shared/`、`server/onenat-relay/`），只是把不同 agent 宿主开放成同一 REST 面。给 dsh-web-service 写的客户端换 baseUrl 即可用于任一插件。

**Q：引擎反复重启 / 会话 404？**
`tail -50 ~/.antigravity/antigravity-web-service/logs/service.log` 找 `agy exited`/`stderr`；agy 进程退出后下次 send 自动 `--conversation` 复活（无需手动重启服务）。改配置后 `launchctl kickstart -k gui/$(id -u)/com.antigravity.webservice`。
