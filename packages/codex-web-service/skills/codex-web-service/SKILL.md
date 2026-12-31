---
name: codex-web-service
description: 把本机 OpenAI Codex CLI 封装成 HTTP + SSE REST 服务（codex-web-service，接口对齐 dsh-web-service）。创建/管理 Codex 会话、流式对话、审批答复桥、模型配置、oneNat 公网中继、API Key 管理等操作，全部走这个服务而不是直接调 codex CLI。
---

# codex-web-service 服务操作

本机常驻服务，默认 `http://127.0.0.1:3083/api/v1`，把 `codex app-server`（v2 JSON-RPC）开放成 REST + SSE。接口形状与 dsh-web-service 家族一致：成功 `{ok:true, data, timestamp}`，失败 `{ok:false, error, code?, timestamp}`。

## 部署形态（统一 Hub）

- 统一后台服务（伞包 `agent-web-service`，setup 注册）：macOS launchd `com.agent-web-service.hub`；Linux systemd `agent-web-service.service`；无 systemd 环境回落 nohup。Hub 以子进程方式启动每个启用的引擎（含 codex，默认 `127.0.0.1:3083`），随 Hub 常驻、崩溃自动拉起。
- 单引擎 launchd label `com.codex.webservice` **仅在旧版单引擎部署下存在**；`agent-web-service setup` 一键安装后不存在该独立服务，排障一律先查 Hub。
- 数据目录：`~/.codex/codex-web-service/`（`api-keys.json`、`admin-token`、`logs/`；`config.json` 为**懒创建**——服务启动只读取不写入，首次写配置/改端口时才生成，全新安装不存在）。

## 连接

- 服务地址：`http://127.0.0.1:3083/api/v1`（配置 `~/.codex/codex-web-service/config.json` 的 `port`/`bind`；该文件懒创建，全新安装不存在）
- 鉴权：请求头 `Authorization: Bearer <key>` 或 `X-API-Key`。Key 明文在 `~/.codex/codex-web-service/api-keys.json` 的 `keys[]`（`cws_` 前缀，取首个 `status:active` 的 `plaintext`），或经设置页管理。**不要读 `config.json` 的 `apiKeys` 字段**（全新安装无此文件，照读直接 FileNotFoundError）。
- KEY 提取（可直接执行）：

```bash
KEY=$(python3 -c "import json,os; ks=[k for k in json.load(open(os.path.expanduser('~/.codex/codex-web-service/api-keys.json')))['keys'] if k.get('status')=='active' and k.get('plaintext')]; print(ks[0]['plaintext'] if ks else '')")
```

- 管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`）：回环请求免管理令牌；跨源一律 403（`FORBIDDEN_ORIGIN`）；远程需 `adminRemoteAccess:true` + `X-Admin-Token`（令牌 `~/.codex/codex-web-service/admin-token`），令牌错误 401（`ADMIN_UNAUTHORIZED`）、失败累计限流 429（`RATE_LIMITED`）。
- 文档：`GET /openapi.json`、Swagger `GET /docs/reference`；健康探针 `GET /healthz`

## 核心操作

### 会话与对话
1. 建会话：`POST /sessions {"cwd":"/abs/dir","mode":"workspace-write"}` → `data.sessionId`
2. 同步对话（等整轮完成）：`POST /sessions/:id/prompt {"prompt":"..."}` → `data.content`/`data.usage`
3. 流式对话（SSE）：`POST /sessions/:id/prompt-stream {"prompt":"..."}`，帧序 connected→delta/reasoning/tool_call/tool_result/usage→turn_end→done('[DONE]')
4. 取消当前轮：`POST /sessions/:id/cancel`
5. 历史与统计：`GET /sessions/:id/history?maxMessages=50`、`GET /sessions/:id/stats`
6. 关闭会话：`DELETE /sessions/:id`（归档线程 + 清理 systemPrompt）

### 提问/审批答复桥
Codex 运行时征询（工具提问/命令审批/文件审批/权限审批）会挂起为批次：
1. `GET /sessions/:id/questions` → `data.batches[]`（`batchId`、`kind: user_input|approval`、`questions[]`）
2. `POST /sessions/:id/answers {"batchId":"...","answers":[{"id":"q1","selected":["Yes"]}]}`（或原生形状 `{"action":"accept"}`）
3. 挂起超过 10 分钟自动 decline；无挂起批次时答复返回 409 `NO_PENDING_QUESTION`

### 会话级 systemPrompt
- 创建时带：`POST /sessions {"cwd":"...","systemPrompt":"..."}`（原生 developerInstructions，首轮即生效）
- 更新/清空：`PUT /sessions/:id/system-prompt {"systemPrompt":"新内容"}`（空串=清空）；回合进行中会回 `applied:false` + reason
- 读回全文：`GET /sessions/:id/system-prompt`

### 协作（目标/计划/压缩）
- 长期目标（原生 thread/goal）：`POST /sessions/:id/goal {"objective":"..."}`、`PUT .../goal {"action":"pause|resume|clear|set|edit"}`、`GET .../goal`
- 计划模式：`PUT /sessions/:id/plan {"active":true}`（read-only 沙箱预设，下一轮生效）
- 压缩历史：`POST /sessions/:id/compact`（异步受理）

### 模型与配置
- 目录：`GET /models`、`GET /providers`、`GET /models/default`
- 全局默认：`PUT /models/default {"provider":"...","model":"..."}`
- 会话级：`PUT /sessions/:id {"provider":"...","model":"...","reasoningEffort":"low|medium|high"}`
- 巡检（管理面）：`GET /model-config/inspect`

### 文件
- 会话工作区：`GET /sessions/:id/files?path=`、上传 `POST /sessions/:id/files?filename=a.txt`（原始流或 multipart）、下载 `GET /sessions/:id/files/download?path=`
- 绝对路径：`GET /fs/list?path=`、`GET /fs/download?path=`、`POST /fs/mkdir {"path","name"}`、`DELETE /fs/remove?path=`、`POST /fs/upload?path=`

### oneNat 公网中继
- 状态：`GET /onenat-relay`（`tunnel.phase` online 时带 `publicApiUrl`）
- 终端 CLI（推荐）：`codex-onenat login|status|logs|logout`
- 管理：`POST /onenat-relay/device/start {"name":"节点名"}` → 拿 `verificationUriComplete` 浏览器确认 → 轮询 `GET /onenat-relay` 至 online；解绑 `POST /onenat-relay/unbind`
- 设置页：`/settings/api-keys` 的「公网中继 · oneNat」标签

## 注意事项

- 未发起过对话的线程可能未加载：接口会自动 `thread/resume` 重试一次
- 权限预设（`mode`/`permission`）：`read-only`/`workspace-write`/`danger-full-access` 直映 codex sandbox；`plan`=read-only 沙箱组合；`yolo`/`bypassPermissions`=全开放（慎用远程）
- 流式接口是停滞看门狗语义：持续有事件不会超时；完全无事件超过 `turnStallTimeoutMs`（默认 180s）才收口
- OpenAI 兼容：`POST /chat/completions`（`stream:true` 走 SSE data 帧）；`model` 传 `provider/model` 可临时切模型
- 服务管理：macOS 重启统一 Hub `launchctl kickstart -k gui/$(id -u)/com.agent-web-service.hub`（连带重启引擎；单引擎 label `com.codex.webservice` 仅旧版单引擎部署存在）；Linux `systemctl --user restart agent-web-service.service`。日志 `~/.codex/codex-web-service/logs/service.log`，Hub 日志 `~/.agent-web-service/logs/hub.err.log`
