---
name: zcode-web-service
description: "管理与使用 zcode-web-service：把 ZCode 能力开放为 HTTP + SSE API 的 launchd 常驻服务，接口形状对齐 dsh-web-service。安装/更新/卸载/排障服务，以及指导外部客户端通过 API 驱动 ZCode（会话、同步/流式对话、OpenAI 兼容、文件、技能、提问桥、密钥管理）。当用户要求「把 ZCode 开放成 API / 远程调用 ZCode / web 服务」或反馈该服务问题时使用。"
---

# zcode-web-service

把 ZCode（桌面版内置 `zcode.cjs` CLI 的 `app-server` 协议）封装成 HTTP + SSE 服务，launchd 常驻、远程可访问。**接口形状对齐 dsh-web-service**（同一响应信封 `{ok,data?,error?,code?,timestamp}`、X-API-Key/Bearer 鉴权、同一路由族）。本技能的 base directory 向上两级即插件根目录（含 `scripts/`、`server/`）。

## 架构

- 服务本体：零依赖 Node，spawn `zcode.cjs app-server --stdio`（ZCode Protocol v1，行分帧 JSON-RPC，无 `jsonrpc` 字段）。
- 常驻：launchd `com.zcode.webservice`（KeepAlive + RunAtLoad）；服务代码同步到稳定目录 `~/.zcode/zcode-web-service/app/`（与插件缓存解耦）。
- 数据目录：`~/.zcode/zcode-web-service/`（`config.json`、`api-keys.json`、`admin-token`、`logs/`）。

## 安装 / 更新 / 卸载

```bash
bash <skill-base>/../../scripts/install.sh     # 安装或更新（同步最新 server/ 并重启）
#   --port 3081 | --remote（开放远程）| --reset-key
bash <skill-base>/../../scripts/uninstall.sh   # 卸载（保留数据目录）
```

首次安装自动生成 `config.json`（含一个 `zws_` 开头数据面 Key）与 `admin-token`。把 Key/令牌的**文件路径**告诉用户，不要在聊天里打印完整值。注意：管理令牌对本机（回环）访问同样强制校验（对齐 dsh 安全模型，令牌错误 401 `ADMIN_UNAUTHORIZED`、失败累计限流 429），令牌值在数据目录 `admin-token` 文件（48 hex）。

## 状态与排障

```bash
launchctl print gui/$(id -u)/com.zcode.webservice | grep -E 'state|pid'
curl -s http://127.0.0.1:3081/api/v1/healthz
tail -50 ~/.zcode/zcode-web-service/logs/service.log      # 服务+引擎日志
tail -30 ~/.zcode/zcode-web-service/logs/launchd.err.log
```

- 改配置后：`launchctl kickstart -k gui/$(id -u)/com.zcode.webservice`
- 引擎反复重启：看 `engine stderr tail`（ZCode 升级后 provider 配置自动发现会自适配）
- 会话「not active」：服务自动 resume 重试；仍失败走 `POST /sessions` 带 `sessionId`

## API 速查（完整：/api/v1/docs 与 /api/v1/openapi.json）

数据面鉴权 `Authorization: Bearer <key>` 或 `X-API-Key`；管理面（/api-keys*）需管理令牌 `X-Admin-Token`（对回环与非回环请求一律强制校验，比对 admin-token 文件值；对齐 dsh 安全模型），令牌错误 401、失败累计限流 429。数据面远程访问需 config `allowRemote:true`（默认 false）。

```bash
KEY=$(python3 -c "import json;print(json.load(open('$HOME/.zcode/zcode-web-service/config.json'))['apiKeys'][0])")
B=http://127.0.0.1:3081/api/v1

# 会话 + 同步对话
SID=$(curl -s -X POST $B/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/abs/dir","mode":"plan"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $B/sessions/$SID/prompt -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"prompt":"..."}'
# → {ok:true, data:{content, reasoning?, toolCalls, usage, resultType}}

# 流式对话（SSE：connected/delta/reasoning/tool_call/usage/turn_end/done）
curl -sN -X POST $B/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"prompt":"..."}'

# OpenAI 兼容（stream 两态；usage 含缓存命中映射）
curl -s $B/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"..."}],"cwd":"/abs/dir"}'

# 会话族：GET /sessions?search= | GET /sessions/:id (含 effectiveMode) | /history /stats /todos /skills
#          PUT /sessions/:id {provider,model} 或 {reasoningEffort} 或 {permission:preset}
#          POST /sessions/:id/cancel | DELETE /sessions/:id
# 会话协作（对齐 dsh collaboration）：
#          GET/POST/PUT /sessions/:id/goal  长期目标（POST {objective} 创建并立即推进；
#          PUT {action: edit|replace|set|pause|resume|clear}；complete/blocked/disarm 无对应操作）
#          GET/PUT /sessions/:id/plan       计划模式开关 {active:boolean}（立即生效）
#          POST /sessions/:id/compact {instructions?}  手动压缩历史（异步受理；409=已有压缩进行中）
# 提问桥：GET /sessions/:id/questions → POST /sessions/:id/answers {answers:[{id,selected,custom?}]}
#         或原生 {action:'accept'|'decline', content?}（挂起 10 分钟自动 decline）
# 文件：POST $B/sessions/$SID/files?filename=a.txt（multipart 或 --data-binary）→ 落盘工作区，path 告诉 AI 即可
# 技能：GET $B/skills?root=user|agents|project&cwd= | POST(JSON/multipart) | PUT/DELETE /skills/:name
# 服务：GET /api-keys/service（状态+可达地址）· GET /api-keys/service/free-port · GET /api-keys/port（dsh 别名）
#         POST /api-keys/service/start|stop 恒 501（launchd 托管，用 launchctl kickstart/bootout）
# 密钥管理页：$B/settings/api-keys（本机打开即用；远程时管理令牌闸门）
```

超时/断流语义（2026-10-27 修复，对齐 pi-web-service）：对话超时**不按总时长掐断**，而是「停滞看门狗」——本轮只要还有事件（delta/工具/usage）就重置计时，持续生成的长输出不会被 180s 截断；只有完全无事件停滞超过默认 `cfg.turnStallTimeoutMs`（180s，可 `timeoutMs`/`stallTimeoutMs` 覆盖）才 `session/stop` 收口（同步返回 `stalled:true` 部分内容，流式发 `error:TURN_TIMEOUT` + `done`）。SSE 路由自带 15s `: ping` 心跳防中间层空闲断流。

模式语义：`plan` 是叠加开关（planEnabled），`build/edit/yolo/guarded/auto` 是基础模式；dsh 风格 permission 别名自动映射（`danger-full-access→yolo`、`workspace-write→build`、`read-only→plan`）。服务对新会话默认 `plan`（只读规划）。`GET /sessions/:id` 的 `effectiveMode` 是当前有效模式。

## 安全底线

- 该 API 等于把「能在本机执行命令的智能体」开放到网络。默认只绑 127.0.0.1；开远程必须确认 Key 强度，建议前置 nginx TLS 反代或防火墙白名单。
- 远程调用慎用 `mode:"yolo"`（全自动执行、无确认）。
- 密钥管理接口对所有请求（含回环）强制校验管理令牌（比对数据目录 `admin-token` 文件值，对齐 dsh 安全模型；令牌错误 401 `ADMIN_UNAUTHORIZED`、失败累计限流 429 `RATE_LIMITED`）。