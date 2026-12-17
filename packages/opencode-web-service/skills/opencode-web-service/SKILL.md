---
name: opencode-web-service
description: 把本机 opencode CLI 封装成 HTTP + SSE REST 服务（opencode-web-service，接口对齐 dsh-web-service）。创建/管理 opencode 会话、流式对话、审批答复桥、模型配置、oneNat 公网中继、API Key 管理等操作，全部走这个服务而不是直接调 opencode CLI。
---

# opencode-web-service 服务操作

本机常驻服务（launchd，`com.opencode.webservice`），默认 `http://127.0.0.1:3084/api/v1`，把 `opencode serve`（HTTP + SSE）开放成 REST + SSE。接口形状与 dsh-web-service 家族一致：成功 `{ok:true, data, timestamp}`，失败 `{ok:false, error, code?, timestamp}`。

## 连接

- 服务地址：`http://127.0.0.1:3084/api/v1`（配置 `~/.opencode/opencode-web-service/config.json` 的 `port`/`bind`）
- 鉴权：请求头 `Authorization: Bearer <key>` 或 `X-API-Key`。Key 在 `~/.opencode/opencode-web-service/config.json` 的 `apiKeys`（`ows_` 前缀），或经设置页管理
- 本机访问管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`）免令牌；远程需 `adminRemoteAccess:true` + `X-Admin-Token`（令牌 `~/.opencode/opencode-web-service/admin-token`）
- 文档：`GET /openapi.json`、Swagger `GET /docs/reference`；健康探针 `GET /healthz`

## 核心操作

### 会话与对话
1. 建会话：`POST /sessions {"cwd":"/abs/dir","mode":"workspace-write"}` → `data.sessionId`（`ses_` 前缀；显式带 opencode agent：plan|read-only → plan，其余 → build）
2. 同步对话（等整轮完成）：`POST /sessions/:id/prompt {"prompt":"..."}` → `data.content`/`data.usage`
3. 流式对话（SSE）：`POST /sessions/:id/prompt-stream {"prompt":"..."}`，帧序 connected→delta/reasoning/tool_call/tool_result/usage→turn_end→done('[DONE]')
4. 取消当前轮：`POST /sessions/:id/cancel`
5. 历史与统计：`GET /sessions/:id/history?maxMessages=50`、`GET /sessions/:id/stats`
6. 关闭会话：`DELETE /sessions/:id`（原生归档 + 清理 systemPrompt；不删历史）

### 提问/审批答复桥
opencode 运行时征询（`question.v2.asked` 多问题批次 / `permission.v2.asked` 工具审批）会挂起为批次：
1. `GET /sessions/:id/questions` → `data.batches[]`（`batchId`、`kind: user_input|approval`、`questions[]` 或 `approval{action,command}`）
2. `POST /sessions/:id/answers {"batchId":"...","answers":[{"id":"0","selected":["Yes"]}]}`（或原生形状 `{"action":"accept|acceptForSession|decline"}`；全空答复视为拒绝）
3. 挂起超过 10 分钟自动拒绝；无挂起批次时答复返回 409 `NO_PENDING_QUESTION`

### 会话级 systemPrompt
- 创建时带：`POST /sessions {"cwd":"...","systemPrompt":"..."}`（逐轮经旧版 message 端点携带，首轮即生效）
- 更新/清空：`PUT /sessions/:id/system-prompt {"systemPrompt":"新内容"}`（空串=清空）；回合进行中会回 `applied:false` + reason
- 读回全文：`GET /sessions/:id/system-prompt`

### 协作（目标/计划/压缩）
- 长期目标：opencode 无目标运行时 → `GET` 恒 `{goal:null}`；`POST/PUT` 校验后恒 501 `SERVICE_UNAVAILABLE`（方向性任务请直接走 prompt）
- 计划模式：`PUT /sessions/:id/plan {"active":true}`（切换原生 `plan` agent，禁编辑类工具，立即生效）
- 压缩历史：`POST /sessions/:id/compact`（异步受理；会调一次模型做摘要）

### 模型与配置
- 目录：`GET /models`（variant → reasoning）、`GET /providers`、`GET /models/default`
- 服务级默认：`PUT /models/default {"provider":"...","model":"..."}`（写本服务 config.json，不改用户 `opencode.json`）
- 会话级：`PUT /sessions/:id {"provider":"...","model":"...","reasoningEffort":"<variant>"}`
- 巡检（管理面）：`GET /model-config/inspect`

### 文件
- 会话工作区：`GET /sessions/:id/files?path=`、上传 `POST /sessions/:id/files?filename=a.txt`（原始流或 multipart）、下载 `GET /sessions/:id/files/download?path=`
- 绝对路径：`GET /fs/list?path=`、`GET /fs/download?path=`、`POST /fs/mkdir {"path","name"}`、`DELETE /fs/remove?path=`、`POST /fs/upload?path=`

### oneNat 公网中继
- 状态：`GET /onenat-relay`（`tunnel.phase` online 时带 `publicApiUrl`）
- 终端 CLI（推荐）：`opencode-onenat login|status|logs|logout`
- 管理：`POST /onenat-relay/device/start {"name":"节点名"}` → 拿 `verificationUriComplete` 浏览器确认 → 轮询 `GET /onenat-relay` 至 online；解绑 `POST /onenat-relay/unbind`
- 设置页：`/settings/api-keys` 的「公网中继 · oneNat」标签

## 注意事项

- 权限由**会话的 agent** 决定（plan 禁编辑类工具，build 允许）；预设映射不放宽/收紧宿主权限，`sandbox`/`approval` 字段仅为标签位
- 流式接口是停滞看门狗语义：持续有事件不会超时；完全无事件超过 `turnStallTimeoutMs`（默认 180s）才收口
- OpenAI 兼容：`POST /chat/completions`（`stream:true` 走 SSE data 帧）；`model` 传 `provider/model` 可临时切模型
- 服务管理：`launchctl kickstart -k gui/$(id -u)/com.opencode.webservice` 重启；日志 `~/.opencode/opencode-web-service/logs/service.log`
