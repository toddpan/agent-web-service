---
name: antigravity-web-service
description: 把本机 Google Antigravity CLI（agy）封装成 HTTP + SSE REST 服务（antigravity-web-service，接口对齐 dsh-web-service）。创建/管理 agy 会话、流式对话、模型配置、oneNat 公网中继、API Key 管理等操作，全部走这个服务而不是直接调 agy CLI。
---

# antigravity-web-service 服务操作

本机常驻服务，默认 `http://127.0.0.1:3085/api/v1`，把 **`agy` CLI（stream-json 无头协议）** 开放成 REST + SSE。接口形状与 dsh-web-service 家族一致：成功 `{ok:true, data, timestamp}`，失败 `{ok:false, error, code?, timestamp}`。

## 部署形态（统一 Hub）

- 统一后台服务（伞包 `agent-web-service`，setup 注册）：macOS launchd `com.agent-web-service.hub`；Linux systemd `agent-web-service.service`；无 systemd 环境回落 nohup。Hub 以子进程方式启动每个启用的引擎（含 antigravity，默认 `127.0.0.1:3085`），随 Hub 常驻、崩溃自动拉起。
- 单引擎 launchd label `com.antigravity.webservice` **仅在旧版单引擎部署下存在**；`agent-web-service setup` 一键安装后不存在该独立服务，排障一律先查 Hub。
- 数据目录：`~/.antigravity/antigravity-web-service/`（`api-keys.json`、`admin-token`、`logs/`；`config.json` 为**懒创建**——服务启动只读取不写入，首次写配置/改端口时才生成，全新安装不存在）。

## 连接

- 服务地址：`http://127.0.0.1:3085/api/v1`（配置 `~/.antigravity/antigravity-web-service/config.json` 的 `port`/`bind`；该文件懒创建，全新安装不存在）
- 鉴权：请求头 `Authorization: Bearer <key>` 或 `X-API-Key`。Key 明文在 `~/.antigravity/antigravity-web-service/api-keys.json` 的 `keys[]`（`ows_` 前缀，取首个 `status:active` 的 `plaintext`），或经设置页管理。**不要读 `config.json` 的 `apiKeys` 字段**（全新安装无此文件，照读直接 FileNotFoundError）。
- KEY 提取（可直接执行）：

```bash
KEY=$(python3 -c "import json,os; ks=[k for k in json.load(open(os.path.expanduser('~/.antigravity/antigravity-web-service/api-keys.json')))['keys'] if k.get('status')=='active' and k.get('plaintext')]; print(ks[0]['plaintext'] if ks else '')")
```

- 管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`）：回环请求免管理令牌；跨源一律 403（`FORBIDDEN_ORIGIN`）；远程需 `adminRemoteAccess:true` + `X-Admin-Token`（令牌 `~/.antigravity/antigravity-web-service/admin-token`），令牌错误 401（`ADMIN_UNAUTHORIZED`）、失败累计限流 429（`RATE_LIMITED`）。
- 文档：`GET /openapi.json`、Swagger `GET /docs/reference`；健康探针 `GET /healthz`
- 前置：agy 已登录（`agy login --status`）；服务默认 `skipPermissions:true`（agy 无人值守执行工具）

## 核心操作

### 会话与对话
1. 建会话：`POST /sessions {"cwd":"/abs/dir","mode":"workspace-write"}` → `data.sessionId`（`sess_agy_` 前缀；mode 预设 → agy `--mode`：plan|read-only → `plan`，workspace-write 等 → `accept-edits`，危险别名 → `auto`）
2. 同步对话（等整轮完成）：`POST /sessions/:id/prompt {"prompt":"..."}` → `data.content`/`data.usage`
3. 流式对话（SSE）：`POST /sessions/:id/prompt-stream {"prompt":"..."}`，帧序 connected→delta/tool_call/tool_result/usage→turn_end→done('[DONE]')
4. 取消当前轮：`POST /sessions/:id/cancel`（SIGINT → result INTERRUPTED）
5. 历史与统计：`GET /sessions/:id/history?maxMessages=50`、`GET /sessions/:id/stats`
6. 关闭会话：`DELETE /sessions/:id`（归档 + 清 ring；agy trajectory 保留，可再恢复）

### 模型与档位
- 目录：`GET /models`（`agy models` 实时；档位内嵌在 id，如 `gemini-4-neon-high`；登录态异常回落静态目录）
- 服务级默认：`PUT /models/default {"provider":"antigravity","model":"gemini-4-neon-high"}`（写本服务 config.json，不改用户 agy settings）
- 会话级：`PUT /sessions/:id {"model":"…","reasoningEffort":"high"}`（换 id 档位后缀或 `--effort`，下一轮 spawn 生效）

### 文件与技能
- 上传：`POST /sessions/:id/files?filename=a.txt`（--data-binary @a.txt）；下载 `GET /sessions/:id/files/download?path=…`
- 技能：`GET /skills?root=user`（根 `~/.gemini/antigravity-cli/skills`；`root=agents|project|custom` 另有口径）
- 插件清单：`GET /plugins`（`agy plugin list --json` 投影）

### 提问/审批桥（退化）
agy stream-json 无头通道没有交互应答入口：`GET /sessions/:id/questions` 恒空批次、`POST /sessions/:id/answers` 恒 `NOT_FOUND`。**无头会话避免 ask_question / 审批类工具**（会挂起该轮直到停滞看门狗收口）。

### 退化能力位（路由存在、如实降级）
- systemPrompt：`PUT /sessions/:id/system-prompt` → `supported:false, applied:false`（agy 无注入通道）
- goal：501 `SERVICE_UNAVAILABLE`（show 恒 `{goal:null}`）；plan：501 退化形状
- compact：`POST /sessions/:id/compact` 如实「受理」（回收空闲进程，agy cascade 自管压缩）

## 运维

- 日志：`~/.antigravity/antigravity-web-service/logs/service.log`（找 `agy spawn` / `agy exited`）；Hub 日志 `~/.agent-web-service/logs/hub.err.log`
- 重启：macOS `launchctl kickstart -k gui/$(id -u)/com.agent-web-service.hub`（统一 Hub，连带重启引擎；单引擎 label `com.antigravity.webservice` 仅旧版单引擎部署存在）；Linux `systemctl --user restart agent-web-service.service`
- 会话进程锁：同一 agy conversation 不能同时被 CLI/Hub/本服务打开——占用时复活会失败并如实报错
- oneNat 公网：`antigravity-onenat login|status|logout|logs`，或设置页「公网中继 · oneNat」标签

## 注意

- 该服务默认让 agy **无人值守执行工具**（写文件/跑命令）。远程暴露前务必确认 API Key 强度与 TLS 边界；不想全自动时改 `config.json` 的 `"skipPermissions": false`（工具权限请求会挂起该轮）
