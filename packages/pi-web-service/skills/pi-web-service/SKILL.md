---
name: pi-web-service
description: "管理与使用 pi-web-service：把 PI（pi --mode rpc）能力开放为 HTTP + SSE API 的常驻服务，接口形状对齐 zcode/dsh-web-service。安装/更新/卸载/排障服务，以及指导外部客户端通过 API 驱动 PI（会话、同步/流式对话、OpenAI 兼容、文件、提问桥、密钥管理）。当用户要求「把 PI 开放成 API / 远程调用 PI / pi web 服务」或反馈该服务问题时使用。"
---

# pi-web-service

把 PI（`pi --mode rpc`，JSONL over stdio）封装成 HTTP + SSE 服务、可远程访问。**接口形状对齐 zcode/dsh-web-service**（同一响应信封 `{ok,data?,error?,code?,timestamp}`、X-API-Key/Bearer 鉴权、同一路由族）：客户端换 baseUrl 即可。

## 部署形态（统一 Hub）

- 统一后台服务（伞包 `agent-web-service`，setup 注册）：macOS launchd `com.agent-web-service.hub`；Linux systemd `agent-web-service.service`；无 systemd 环境回落 nohup。
- 该 Hub 以子进程方式启动每个启用的引擎（含 pi，默认 `127.0.0.1:3091`），引擎随 Hub 常驻、崩溃自动拉起；服务代码同步到稳定目录 `~/.pi/pi-web-service/app/`（与插件缓存解耦）。
- 单引擎 launchd label `com.pi.webservice` **仅在旧版单引擎部署下存在**；`agent-web-service setup` 一键安装后不存在该独立服务，排障一律先查 Hub（见下）。
- 数据目录：`~/.pi/pi-web-service/`（`api-keys.json`、`admin-token`、`sessions.json`、`logs/`；`config.json` 为**懒创建**——服务启动只读取不写入，首次写配置/改端口时才生成，全新安装不存在）。

## 安装 / 更新 / 卸载

```bash
# 推荐：仓库一键安装器（自动探测 CLI、注册统一 Hub 后台服务）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash

# 已装插件后更新/维护（pi 包自带安装器，自定位插件根目录）：
bash <pi-plugin-root>/scripts/install.sh      # 安装或更新（同步最新 server/ 并重启）
#   --port 3091 | --remote（开放远程）| --reset-key | --pi-cli /path/to/pi | --default-mode yolo
bash <pi-plugin-root>/scripts/uninstall.sh    # 卸载（保留数据目录）
```

`<pi-plugin-root>` 为 pi-web-service 插件根目录（npm 全局安装或仓库 `packages/pi-web-service`）。**不要依赖技能目录相对路径找脚本**：技能被复制到 `~/.agents/skills/` 等位置后相对路径即失效，一律用上述绝对路径或一键安装器。

Key 机制：`scripts/install.sh` 首次安装/升级时生成初始 `piws_` Key 写入 `api-keys.json`；统一 Hub 部署下 Hub 还会经回环管理接口为每个引擎自动托管一把 Key（名称「oneNat Hub（自动托管）」）并开启数据面鉴权。把 Key **文件路径**告诉用户，不要在聊天里打印完整值。

## 状态与排障

```bash
# macOS：查统一 Hub（单引擎 label com.pi.webservice 在 Hub 部署下不存在，勿用）
launchctl print gui/$(id -u)/com.agent-web-service.hub | grep -E 'state|pid'
# Linux：
systemctl --user status agent-web-service.service || systemctl status agent-web-service.service

# 引擎健康（pi 默认端口 3091；实际端口以 agent-web-service status 为准）
curl -s http://127.0.0.1:3091/api/v1/healthz

# 日志
tail -50 ~/.pi/pi-web-service/logs/service.log      # 服务+引擎日志
tail -30 ~/.agent-web-service/logs/hub.err.log      # Hub 日志（macOS/Linux systemd）
```

- 改配置后：macOS `launchctl kickstart -k gui/$(id -u)/com.agent-web-service.hub`；Linux `systemctl --user restart agent-web-service.service`（Hub 会连带重启全部引擎）。
- 引擎反复重启：确认 `pi --version` 可用；看 `service.log` 的 spawn 失败原因。
- 会话 404：空闲会话已回收——服务会自动 resume 重试；仍失败走 `POST /sessions` 带 `sessionId`。

## API 速查（完整：/api/v1/docs 与 /api/v1/openapi.json）

数据面鉴权 `Authorization: Bearer <key>` 或 `X-API-Key`。**管理面（/api-keys*、/settings/api-keys）仅允许本机（127.0.0.1）访问**——远程一律 403（`adminRemoteAccess` 已不生效；带 `X-Forwarded-For`/`X-Real-IP` 指向远程的反代穿透同样拒绝）。远程管理：`ssh -L 3091:127.0.0.1:3091 <host>` 后从本机打开。数据面远程访问需 config `allowRemote:true`（默认 false）。

管理令牌（X-Admin-Token）：pi 的管理面按「仅本机」安全模型收紧（对齐 dsh）——`adminRemoteAccess` 配置一律忽略，非回环请求直接 403；**管理令牌对本机（回环）请求同样强制校验**：一律比对数据目录 `admin-token` 文件值（48 hex，惰性生成），令牌缺失/错误 401（`ADMIN_UNAUTHORIZED`），失败累计限流 429（`RATE_LIMITED`）。

KEY 提取（Key 明文在 `api-keys.json` 的 `keys[]`，取首个 `status:active` 的 `plaintext`；**全新安装没有 `config.json`，不得读它的 `apiKeys` 字段**）：

```bash
KEY=$(python3 -c "import json,os; ks=[k for k in json.load(open(os.path.expanduser('~/.pi/pi-web-service/api-keys.json')))['keys'] if k.get('status')=='active' and k.get('plaintext')]; print(ks[0]['plaintext'] if ks else '')")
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
- 统一 Hub 的管理 API（`127.0.0.1:3079`）同样仅回环可达（非回环 403），不对外暴露。