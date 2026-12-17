---
name: pi-web-service
description: "管理与使用 pi-web-service：把 PI（pi --mode rpc）能力开放为 HTTP + SSE API 的 launchd 常驻服务，接口形状对齐 zcode/dsh-web-service。安装/更新/卸载/排障服务，以及指导外部客户端通过 API 驱动 PI（会话、同步/流式对话、OpenAI 兼容、文件、提问桥、密钥管理）。当用户要求「把 PI 开放成 API / 远程调用 PI / pi web 服务」或反馈该服务问题时使用。"
---

# pi-web-service

把 PI（`pi --mode rpc`，JSONL over stdio）封装成 HTTP + SSE 服务，launchd 常驻、可远程访问。**接口形状对齐 zcode/dsh-web-service**（同一响应信封 `{ok,data?,error?,code?,timestamp}`、X-API-Key/Bearer 鉴权、同一路由族）：客户端换 baseUrl 即可。本技能的 base directory 向上两级即插件根目录（含 `scripts/`、`server/`）。

## 架构

- 服务本体：零依赖 Node（>=18），每个 HTTP 会话 1:1 spawn 一个 `pi --mode rpc` 子进程；空闲 30 分钟回收；磁盘会话（`~/.pi/agent/sessions/`）跨服务重启自动恢复。
- 常驻：launchd `com.pi.webservice`（KeepAlive + RunAtLoad）；服务代码同步到稳定目录 `~/.pi/pi-web-service/app/`（与插件缓存解耦）。
- 数据目录：`~/.pi/pi-web-service/`（`config.json`、`api-keys.json`（Key 明文）、`sessions.json`、`logs/`）。
- 引擎启动探针：spawn 后立刻发 `get_state`，首个 response 即宣布 booted（pi rpc 模式无主动 banner）。

## 安装 / 更新 / 卸载

```bash
bash <skill-base>/../../scripts/install.sh     # 安装或更新（同步最新 server/ 并重启）
#   --port 3091 | --remote（开放远程）| --reset-key | --pi-cli /path/to/pi | --default-mode yolo
bash <skill-base>/../../scripts/uninstall.sh   # 卸载（保留数据目录）
```

首次安装把初始 `piws_` 数据面 Key 写入 `api-keys.json`（可管理/轮换/吊销）。把 Key **文件路径**告诉用户，不要在聊天里打印完整值。注意：**密钥管理页/管理接口仅允许本机（127.0.0.1）访问**；远程用 `ssh -L 3091:127.0.0.1:3091 <host>` 后从本机打开。

## 状态与排障

```bash
launchctl print gui/$(id -u)/com.pi.webservice | grep -E 'state|pid'
curl -s http://127.0.0.1:3091/api/v1/healthz
tail -50 ~/.pi/pi-web-service/logs/service.log      # 服务+引擎日志
tail -30 ~/.pi/pi-web-service/logs/launchd.err.log
```

- 改配置后：`launchctl kickstart -k gui/$(id -u)/com.pi.webservice`
- 引擎反复重启：确认 `pi --version` 可用；看 `service.log` 的 spawn 失败原因
- 会话 404：空闲会话已回收——服务会自动 resume 重试；仍失败走 `POST /sessions` 带 `sessionId`

## API 速查（完整：/api/v1/docs 与 /api/v1/openapi.json）

数据面鉴权 `Authorization: Bearer <key>` 或 `X-API-Key`。**管理面（/api-keys*、/settings/api-keys）仅允许本机（127.0.0.1）访问**——远程一律 403（`adminRemoteAccess` 已不生效；带 `X-Forwarded-For`/`X-Real-IP` 指向远程的反代穿透同样拒绝）。远程管理：`ssh -L 3091:127.0.0.1:3091 <host>` 后从本机打开。数据面远程访问需 config `allowRemote:true`（默认 false）。

```bash
KEY=$(python3 -c "import json;print(json.load(open('$HOME/.pi/pi-web-service/config.json'))['apiKeys'][0])")
B=http://127.0.0.1:3091/api/v1

# 会话 + 同步对话（等待本轮完成；data.content / usage / durationMs）
SID=$(curl -s -X POST $B/sessions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"cwd":"/abs/dir","mode":"yolo"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["sessionId"])')
curl -s -X POST $B/sessions/$SID/prompt -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"prompt":"..."}'

# 流式对话（SSE：connected/model.streaming(delta/reasoning/tool_call)/tool_result/usage/turn_end/done）
curl -sN -X POST $B/sessions/$SID/prompt-stream -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"prompt":"..."}'

# OpenAI 兼容（stream 两态；usage 含缓存命中映射，miss=uncachedInputTokens）
curl -s $B/chat/completions -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"..."}],"cwd":"/abs/dir"}'

# 会话族：GET /sessions（?includePiOnly=true 展示 pi 自建历史会话）| GET /sessions/:id
#          /history /stats /todos /skills ／ PUT /sessions/:id {provider,model} 或 {reasoningEffort} 或 {permission:preset}
#          POST /sessions/:id/cancel | DELETE /sessions/:id | POST /sessions/:id/compact {instructions?}
#          GET /sessions/:id/goal · GET/PUT /sessions/:id/plan（plan 映射 read-only，最高预算谨慎）
# 协作：GET /sessions/:id/questions · POST /sessions/:id/answers {answers:[{id,selected,custom?}]}（extension_ui 桥）
# 文件：POST $B/sessions/$SID/files（multipart 或 --data-binary + ?filename=）→ 落盘工作区，path 告诉 AI 即可
# 模型：GET $B/models（provider/api/cost/contextWindow）· GET/PUT /models/default · GET /providers · GET /settings + PATCH /settings/:ns
# plugins：GET $B/plugins（settings.json packages + npm 树 + pluginDirs）
# 密钥管理页：$B/settings/api-keys（仅本机打开；远程用 SSH 端口转发）
```

模式语义：`permission` 预设 = pi 工具白名单（`yolo/build/edit/auto/ask/read-only/plan` + dsh 别名自动映射，如 `danger-full-access→yolo`、`workspace-write→build`）。切换 permission/reasoningEffort/model 会自动重启会话进程并恢复上下文。服务对新会话默认 `yolo`（可用 config `defaultMode` 改）。

## 安全底线

- 该 API 等于把「能在本机执行命令的智能体」开放到网络。默认只绑 127.0.0.1；开远程必须确认 Key 强度，建议前置 nginx TLS 反代或防火墙白名单。
- 远程调用慎用 `mode:"yolo"`（全自动执行、无确认）。
- API Key 管理面永远只允许本机访问（远程 403）。反代穿透防护：检测 `X-Forwarded-For`/`X-Real-IP`，指向远程即拒绝；本机经反代（XFF=127.0.0.1）仍放行。
