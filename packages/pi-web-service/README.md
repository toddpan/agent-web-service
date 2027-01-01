# pi-web-service

把 **PI**（`pi --mode rpc`，JSONL over stdio）封装成 **HTTP + SSE Web 服务**：launchd 常驻、可远程访问。**接口形状对齐 [`zcode-web-service`](../zcode-web-service/) / dsh-web-service**——同一套路由族、同一响应信封 `{ok, data?, error?, code?, timestamp}`、同一鉴权（`Authorization: Bearer <key>` / `X-API-Key`），给 zcode/dsh-web-service 写的客户端基本可以直接换 baseUrl 使用。

服务本体零依赖 Node（≥18），不改 PI 一行代码；每个 HTTP 会话 1:1 spawn 一个 `pi --mode rpc` 子进程，空闲 30 分钟自动回收，磁盘会话（`~/.pi/agent/sessions/`）跨服务重启自动恢复。

**0.3.0 新增：WorkBuddy 节点接入**（从 dsh-web-service node-onboarding / node-runtime / workbuddy-account 完整移植）——登录 WorkBuddy 账号即自动完成 `provision → 受管 ONENAT 隧道 → 安全节点（/v1/* 配对协议）→ bind` 全流程，节点出现在 WorkBuddy 工作台的节点目录中；重启后自动恢复（reprovision 不换身份）。onenat-client 二进制从**共享池**安装（`~/.local/share/onenat-client/`，同机多个 web-service 插件共用一份安装包，跨进程文件锁防并发下载）。

**0.4.0：家族接口定稿对齐**（以 zcode-web-service 0.4.0 为参照）——`server/app.mjs` 提供程序化入口 `createApp()`（契约 4.1，测试可注入 FakeEngine/FakeOnenatRelay）；vendoring 家族共享模块 `server/shared/`（会话级 systemPrompt、/model-config/*）与 `server/onenat-relay/`（oneNat 公网中继 + `pi-onenat` CLI）；会话级 systemPrompt 经 `--append-system-prompt` 重启 pi 子进程真实生效；`PUT /api-keys/port` 家族统一口径；接口由 `web-service-contract` 一致性套件保证（126 项检查，`npm run test:contract`）。详见 [CHANGELOG.md](CHANGELOG.md)。

## 测试与契约

```bash
npm test                # 无参 node --test：test/unit/* 单测 + test/contract 契约套件（共 195 项）
npm run test:contract   # 仅契约一致性套件（126 项，跨插件同表逐条校验）
```

> **195 与 126 的口径换算**：`npm test` 总数 = 126 项家族统一契约检查（`test/contract/`，即 `packages/web-service-contract` 快照，所有 CLI 引擎同一张表）+ 本包自有单元测试（`test/unit/*` 共 64 个 test()；195 为 node --test 全量运行口径，含子测试与夹具级用例）。126 是跨插件统一的家族契约项数，195 是本包全量测试项数，两者不矛盾；伞包 README 中的「15 suite / 126 项」指前者。

## 架构

```
远程客户端 ──HTTP/SSE──▶ pi-web-service (Node, launchd 常驻)
                              │ JSONL over stdio（get_state 探针启动）
                              ▼
                    pi --mode rpc ──▶ ~/.pi/agent/sessions/*.jsonl
                              │
                              └─ pi extensions / hooks / 提问桥（extension_ui）照常工作
```

- `server/engine.mjs` — PiRpcEngine：进程池、事件折叠（pi → dsh 形状/会话事件 ring 5000）、提问桥、模型目录缓存
- `server/http.mjs` — HttpRouter / 响应信封 / SSE / multipart 解析
- `server/keys-store.mjs` — 多 Key 存储（`piws_` 前缀）+ 管理令牌 + 失败限流
- `server/routes/*` — 各业务路由族；`routes/openapi-spec.mjs` 生成 OpenAPI 3.0；`vendor/swagger-ui/` 自托管
- `server/service.mjs` — 主入口：配置解析、日志、launchd 友好

## 接口面（对齐 zcode-web-service）

| 分组 | 路由 |
|---|---|
| system | `GET /system/status` · `GET /system/updates` · `GET /ping`（IP/MAC 指纹）· `GET /healthz` |
| workspaces | `GET/POST /workspaces` · `GET/PUT/DELETE /workspaces/:id` · `GET /workspaces/:id/sessions` |
| sessions | `GET/POST /sessions`（入参 `teamMode`/`systemPrompt`）· `GET/PUT/DELETE /sessions/:id` · `GET/PUT /sessions/:id/system-prompt` · `/history` `/stats` `/todos` `/skills` · `GET/PUT /sessions/:id/permission`（工具白名单模式）· `GET/POST/PUT /sessions/:id/goal`（pi 无目标运行时 → 501 降级）· `GET/PUT /sessions/:id/plan` · `POST /sessions/:id/compact` · `POST /sessions/:id/cancel` · `/sessions/:id/app-registration`（恒 501） |
| streaming | `POST /sessions/:id/prompt`（同步）· `POST /sessions/:id/prompt-stream`（SSE：connected/delta/reasoning/tool_call/tool_result/usage/turn_end/done）· `GET /sessions/:id/events`（全局 SSE 广播 + `?afterSeq=` 续传 + `?live=false` JSON 重放）· `POST /chat/completions`（OpenAI 兼容，stream 两态 + usage 缓存映射） |
| models | `GET /models` · `GET/PUT /models/default`（PUT 写 config，作用于之后的新会话）· `GET /providers` · `GET /presets`（恒空）· `GET /settings` · `PATCH /settings/:namespace` |
| fs | `GET /fs/list` · `GET /fs/download` · `POST /fs/mkdir` · `DELETE /fs/remove` · `POST /fs/upload`（multipart 或原始流） |
| files | `GET/POST /sessions/:id/files` · `GET /sessions/:id/files/download` · resumable 分片上传族 |
| skills | `GET /skills?root=user|project&cwd=` · `GET /skills/:name(/body)` （根：user=`~/.pi/agent/skills`、project=`<cwd>/skills`、custom dirs） |
| plugins | `GET /plugins`（扫描 `~/.pi/agent/settings.json` packages + npm 树 + pluginDirs） |
| questions | `GET /sessions/:id/questions` · `GET /questions`（全局）· `POST /sessions/:id/answers`（extension_ui dialog 桥：select/confirm/input/editor；回答转 `extension_ui_response`，pi 侧超时自动取消） |
| keys | `GET /settings/api-keys`（管理页，双标签）· `GET/POST /api-keys` · `PATCH/DELETE /api-keys/:id` · `POST /api-keys/:id/{rotate,reveal,revoke}` · `GET/PUT /api-keys/auth` · `GET /api-keys/service(/free-port)` · `GET/PUT /api-keys/port`（家族统一口径：合法端口写 config.json 重启生效；`fixedPort:0` → 501）· `POST /api-keys/service/{start,stop}`（恒 501，launchd 托管） |
| model-config | `GET /model-config/inspect`（只读巡检；`?runtime=` 不符 → 501）· `GET /model-config/native/inspect` · `POST /model-config/{preview,apply,rollback}`（恒 501）· `GET /model-config/node/inspect` · `POST /model-config/node/{preview,apply,rollback}`（恒 503）——共享模块，与家族逐字一致 |
| onenat（旧一代直连，保留） | `GET /onenat/status` · `POST /onenat/connect`（带 settings 直连兜底 / 不带按受管配置启动）· `POST /onenat/managed`（注入受管配置启动）· `POST /onenat/remote-state`（权威在线状态回填）· `POST /onenat/{start,stop}` · `GET /onenat/update` · `POST /onenat/{install,upgrade}` · `GET /onenat/logs`（已脱敏最近输出） |
| onenat-relay（新一代共享中继） | `GET /onenat-relay` · `POST /onenat-relay/device/{start,cancel}` · `POST /onenat-relay/{start,stop,unbind}` · `GET /onenat-relay/client/{update,logs}` · `POST /onenat-relay/client/{install,upgrade}` · `GET /onenat-relay/local-token`（仅本机回环同源）——与 dsh OnenatRelay 形状逐项一致 |
| workbuddy | `GET /workbuddy`（状态聚合）· `POST /workbuddy/login`（登录即自动 provision+配对+绑定）· `POST /workbuddy/bind` · `POST /workbuddy/{connect,pairing,stop,workspace,forget-password}` · `GET /workbuddy/fs-dirs` · `GET /workbuddy/onenat/{update,logs}` · `POST /workbuddy/onenat/{install,upgrade}` · `GET /workbuddy/local-token`（本机 GUI）· 另有 `/v1/*` 安全节点协议（WorkBuddy 签名请求专用，运行时未启动时 503） |
| docs | `GET /docs` · `GET /docs/reference`（Swagger UI）· `GET /openapi.json` |

## 与 zcode-web-service 的语义差异（同一形状，不同底座）

- **每个 HTTP 会话 = 一个 `pi --mode rpc` 子进程**：空闲 30 分钟回收（`idleMinutes` 可调）；重启服务后按 `sessions.json` 登记自动复活（resume 磁盘会话），历史/统计/todos 从 pi jsonl 恢复。
- **创建会话**：`cwd` 必填；`permission` 预设即 pi 工具白名单（yolo/build/edit/auto/ask/read-only/plan + dsh 别名别名映射）。服务的 `GET /sessions?includePiOnly=true` 才展示 pi 自建的历史会话。
- **权限模式是工具白名单**（`--tool-preset`/`--tools`），无 zcode 的 plan 叠加语义；`PUT /sessions/:id/permission` 触发会话自动重启（上下文恢复）。
- **会话级 systemPrompt（0.4.0）**：pi 仅在进程启动时支持 `--append-system-prompt`（RPC 无运行时入口）→ `PUT /sessions/:id/system-prompt` 把期望状态存注册表并**重启 pi 子进程**携带该参数生效（保留同一 HTTP 会话 id，磁盘会话恢复历史；正在跑的轮次等收尾再重启），`supported:true`、`applied` 如实回报。
- **目标/计划/压缩**：pi 无原生 goal/plan 通道——`POST/PUT goal` 校验后恒 **501 SERVICE_UNAVAILABLE**；`GET goal` 恒 `{goal:null}`；plan 查询恒 false、`PUT {active:true}` 回显 + `supported:false`（只读规划建议切 read-only 权限模式）；compact 走 pi 原生压缩（`POST /sessions/:id/compact`，`instructions` 透传为 `customInstructions`）。
- **提问桥**：底层是 pi extension_ui dialog（`select/confirm/input/editor`），REST 答复形状与 zcode 相同（`{answers:[{id,selected[],custom?}]}`），挂起超时由 pi 侧自动取消。
- **usage 语义**：pi 的 input 已含 cacheRead（与 zcode 相同口径）；`chat/completions` 的 prompt_tokens_details.miss = uncachedInputTokens。
- **模型目录**：`GET /models` 来自活跃会话（无活跃会话则拉起临时 `--no-session` 进程），含 provider/api/baseUrl/cost/contextWindow；thinking 级别 off…max 经 `PUT /sessions/:id {reasoningEffort}`。
- **更新**：`/system/updates` 恒返回无更新（本地插件无发布渠道）。
- **ONENAT 客户端集成**（0.2.0 起自 dsh-web-service 0.8.1 同步）：`server/onenat-tunnel.mjs` 从 GitHub Releases（toddpan/onenat）下载/校验（SHA256）/安装 `onenat-client` 二进制（多源断点续传 + 镜像加速），托管子进程生命周期（崩溃指数退避重启、日志脱敏环形缓冲 ≤120 行）；`POST /onenat/managed` 接收 WorkBuddy provision 下发的受管配置（YAML ≤64KB），`POST /onenat/connect` 支持「直连 ONENAT 兜底」（serverUrl/username/password/name）。远端在线状态只来自服务端权威回填（`POST /onenat/remote-state`），绝不虚构公网 URL。管理端点与 API Key 管理面同源：**仅本机回环 + 拒绝跨源**。数据目录：`<dataDir>/onenat/`（`private.json` clientId/凭证、`managed.yml` 受管配置、`installed.json` 安装清单，全部 0600）。**0.3.0 起二进制安装到共享池** `~/.local/share/onenat-client/`（`<asset>` + `<asset>.json` 清单；同机多插件共用一份安装包，O_EXCL 锁防并发；插件私有缓存仅作旧版回退；`PI_WS_ONENAT_BIN_DIR` 可覆盖位置）。
- **WorkBuddy 节点接入**（0.3.0，自 dsh-web-service node-onboarding 0.8.x 移植）：`server/workbuddy-account.mjs`（账号会话，Cookie 仅存节点本机 `node-connection/workbuddy-account.json` 0600，记住密码以 AES-256-GCM 密封）、`server/node-runtime.mjs`（ed25519 节点身份 + vendored 安全节点，`vendor/security-node/`，Python broker 经 `PI_WS_PYTHON` 或多路径探测）、`server/node-onboarding.mjs`（provision/pair/bind 编排 + 15s 远端状态轮询 + 重启自动恢复）。工作区根目录默认取会话 cwd（过滤符号链接祖先与 dataDir 重叠，回退 `~/pi-web-service-workspaces`），可经 `POST /workbuddy/workspace` 自定义。**注意**：安全节点需要可用的 python3 ≥3.8（含 ctypes/fcntl）；python 路径探测顺序 `PI_WS_PYTHON` → `/usr/bin` → `/usr/local/bin` → `/opt/homebrew` → `/opt/local`。

## oneNat 双轨说明（旧一代直连 vs 新一代共享中继）

pi-web-service 里并存**两代 oneNat 设施**，状态目录隔离、互不覆盖：

| | 旧一代直连隧道（0.2.0 起，保留） | 新一代共享中继（0.4.0 起，家族统一） |
|---|---|---|
| 路由 | `/onenat/*`（10 条） | `/onenat-relay/*`（11 条，与 dsh 形状一致） |
| 状态目录 | `<dataDir>/onenat/` | `<dataDir>/onenat-relay/`（+ `<dataDir>/relay-seal.key` 封印密钥） |
| 绑定方式 | 直连账号密码 / WorkBuddy provision 受管配置 | oneNat 设备码授权（浏览器输入 userCode） |
| 设备令牌 | `private.json` | `relay.json`（AES-256-GCM 静态加密） |
| 用途 | WorkBuddy 节点接入的依赖；直连兜底 | 公网 API 中继：绑定后本服务经 `https://<节点>.natpass.yikaihui.com/api/v1` 公网可达 |

两代不做数据互通：旧线服务 WorkBuddy 节点接入（`/workbuddy/*`），新线服务「把本机 API 安全暴露到公网」；按需选用，互不影响。

### pi-onenat CLI（新一代中继的终端授权）

```bash
npx pi-onenat login      # 设备码授权：输出 userCode + 验证链接，浏览器确认后自动绑定并上线
pi-onenat status         # 查看绑定/隧道状态（--json 机器可读）
pi-onenat logout         # 解绑（吊销托管 API Key、停隧道）
pi-onenat logs           # onenat-client 最近输出（已脱敏）

# 常用旗标：--data-dir <dir>（缺省 PI_WS_DATA_DIR → ~/.pi/pi-web-service）
# 服务在运行时走热绑定（本机 API）；未运行时离线预绑定（写 relay.json，服务启动后自动上线）
```

绑定在线后，设置页（`/api/v1/settings/api-keys`「公网中继 · oneNat」标签）与 `GET /onenat-relay` 可看完整公网 API 地址；curl 示例自动切换公网地址。

## 安装

要求：macOS、Node ≥ 18、pi CLI 已安装（`npm i -g @earendil-works/pi-coding-agent`）。

```bash
bash scripts/install.sh                    # 默认 127.0.0.1:3091，数据目录 ~/.pi/pi-web-service
# bash scripts/install.sh --remote         # 开放远程访问（确认 Key 强度后）
# bash scripts/install.sh --pi-cli /path/to/pi --default-mode plan
```

> 统一后台服务部署（推荐）：用伞包 `agent-web-service setup`（或一键 `scripts/install.sh`）注册单一 Hub 后台服务（macOS `com.agent-web-service.hub` / Linux `agent-web-service.service`），pi 作为引擎子进程随 Hub 常驻并自动拉起；本包 `scripts/install.sh` 为单引擎独立安装路径（旧版形态，注册独立 launchd/systemd 服务）。技能安装见 `scripts/install-skill.sh`。

装完验证：

```bash
KEY=$(python3 -c "import json;print([k['plaintext'] for k in json.load(open('$HOME/.pi/pi-web-service/api-keys.json'))['keys'] if k.get('status')=='active'][0])")
curl -s http://127.0.0.1:3091/api/v1/healthz
curl -s http://127.0.0.1:3091/api/v1/system/status -H "Authorization: Bearer $KEY"
open http://127.0.0.1:3091/api/v1/docs
```

- 数据面 API Key：`~/.pi/pi-web-service/api-keys.json`（`piws_` 前缀，可管理/轮换/吊销），日常管理走 `/api/v1/settings/api-keys` 页面
- **密钥管理页与全部管理接口仅允许本机（127.0.0.1）访问**；远程一律 403。远程管理：`ssh -L 3091:127.0.0.1:3091 <host>` 后从本机打开
- config.json 不再保存 API Key 明文（历史遗留字段会被 install.sh 自动迁移并移除）

## 快速上手

```bash
KEY=...; BASE=http://127.0.0.1:3091/api/v1

# 建会话并同步对话（等待本轮完成）
SID=$(curl -s -X POST $BASE/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/tmp","mode":"yolo"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $BASE/sessions/$SID/prompt -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"统计本目录文件数"}'

# 流式对话（SSE）
curl -sN -X POST $BASE/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"prompt":"继续"}'

# OpenAI 客户端直连（base_url=$BASE，api_key=$KEY）
curl -s $BASE/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}],"cwd":"/tmp"}'

# 上传文件到会话工作区 → 把返回 path 告诉会话即可被 AI 读取
curl -X POST $BASE/sessions/$SID/files -H "X-API-Key: $KEY" -F "file=@a.txt"
```

## 安全

默认只绑 `127.0.0.1`；`install.sh --remote` 才会 `bind 0.0.0.0 + allowRemote:true`。**API Key 管理面永远只允许本机（127.0.0.1）访问**——zcode 的 `adminRemoteAccess` 放开远程的选项在本插件已不生效（config 里误写 true 会被忽略并在日志提示）；带反代 `X-Forwarded-For`/`X-Real-IP` 指向远程的请求同样拒绝（本机经反代访问 XFF=127.0.0.1 仍放行）。数据面公网暴露务必前置 TLS 反代/防火墙白名单。远程调用慎用 `mode:"yolo"`（全自动执行工具，无确认）。

## 卸载与排障

```bash
bash scripts/uninstall.sh           # 停服务、删 plist（保留 ~/.pi/pi-web-service/）
tail -50 ~/.pi/pi-web-service/logs/service.log
# 统一 Hub 部署（agent-web-service setup）下改配置后重启 Hub（连带重启本引擎）：
#   macOS:  launchctl kickstart -k gui/$(id -u)/com.agent-web-service.hub
#   Linux:  systemctl --user restart agent-web-service.service
# 单引擎 label com.pi.webservice 仅在旧版单引擎部署下存在，Hub 部署下勿用。
```

| 现象 | 处理 |
|---|---|
| 引擎反复重启 | `logs/service.log` 找 `spawn fail`；确认 `pi --version` 可用 |
| 403 FORBIDDEN_REMOTE | 远端访问未开：config 里 `allowRemote:true` |
| 403 FORBIDDEN_REMOTE（管理接口） | 正常防护：管理面仅本机。远程管理：`ssh -L 3091:127.0.0.1:3091 <host>` 后从本机打开 |
| 会话 404 空闲回收后 | 服务自动 resume 重试；仍失败走 `POST /sessions` 带 `sessionId` |
| 模型目录为空 | pi 未配置 provider：检查 `~/.pi/agent/config.json` 的 models/providers |

## 流式与超时语义（重要变更）

`POST /sessions/:id/prompt-stream` / `POST /sessions/:id/prompt`（同步路径同样受益）的超时**不按总运行时长掐断**（早期版本 180s 总时长会导致长文本流式输出在 180s 整被 `TURN_TIMEOUT` 掐断）。当前视为**停滞看门狗（stall watchdog）**：

- 任意会话事件到来（文本/推理/工具/结果流，含 SSE 心跳注释帧）都会**重置**计时间隔；持续生成/持续工具轮不会被打断。
- 间隔默认：同步路径 `timeoutMs`（默认 `cfg.promptTimeoutMs` = 180_000），流式路径 300_000；可用请求体 `timeoutMs` / `stallTimeoutMs` 覆盖。
- 真正“无事件停滞”时：先 best-effort `abort` 当前轮，再给 15s 收尾窗口，仍无回应则强杀子进程并抛 `TURN_TIMEOUT`。
- SSE 路由自带 15s `: ping` 注释帧心跳，防中间层空闲断流。
- `turn_end`（中间轮）不清空累计文本，`agent_settled` 时聚合最后一轮文本/用量作为最终回复（修复此前“最终 content 为空”的问题）。

已知边界：`agent_start` 每轮 run 触发一次（pi 语义），多工具轮的最终文本以最后一轮 assistant 输出为准。
