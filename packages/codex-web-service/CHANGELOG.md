# Changelog

## 0.1.0 — 2026-12-16

首个公开发布。把 OpenAI Codex CLI（`codex app-server`，v2 JSON-RPC 协议）能力封装成本机常驻的 HTTP + SSE Web 服务，接口形状对齐家族基准 `dsh-web-service@0.10.4`，由 `web-service-contract` 一致性套件保证（**113 项检查全绿**，v0.1.1 含「OpenAPI 声明响应码与契约表逐条相等」）。

- **三兄弟交叉复核后的修正**（主会话黑盒差分发现）：引擎 spawn 失败（agent CLI 路径不存在）此前以未处理的子进程 `'error'` 事件把整个服务进程打崩；现按 exit 路径同款受控清理（`lastExit.signal='spawn-error'`，请求回受控错误，不自动重启、按需重试），并有回归单测钉住。

- 会话：创建（`thread/start`，权限预设 → `{sandbox, approvalPolicy}`）、原生重命名（`thread/name/set`）、归档关闭（`thread/archive`）、列表/详情、历史与统计、todos（计划项聚合）。
- 流式对话：`POST /sessions/:id/prompt(-stream)`、SSE 事件广播、OpenAI 兼容 `/chat/completions`；通知翻译进每会话 ring 缓冲（turn.started / model.streaming / tool.updated / turn.completed），停滞看门狗语义（事件持续不会超时）。
- 会话级 systemPrompt（契约 3.1）：原生 `developerInstructions`，空闲即生效、回合进行中如实回 `applied:false` + reason。
- 长期目标 / 压缩：原生 `thread/goal/get|set|clear` 与 `thread/compact/start`；计划模式以 read-only 沙箱预设组合近似（v2 无计划模式开关，本服务记账）。
- 模型：`model/list`、`modelProvider/list`、`config/read` 巡检投影；全局默认模型经 `config/value/write` 白名单键写入（model / model_provider / model_reasoning_effort，绝不回显凭据）。
- 提问/审批桥：`item/tool/requestUserInput`、`item/commandExecution|fileChange|permissions/requestApproval` 等服务端反向请求登记为挂起批次，REST `/sessions/:id/questions` / `/answers` 答复（`source: 'rest-bridge'`）。
- oneNat 公网中继（契约 3.7 / 5.2）：设备码绑定、受管隧道、托管 API Key（静态加密）、`codex-onenat login|status|logout|logs` 终端 CLI、设置页「公网中继 · oneNat」双标签。
- 管理面：API Key 全套 CRUD/轮换/吊销、鉴权开关、服务状态、`PUT /api-keys/port`（写 config.json 重启生效）、`/model-config/*`（inspect 真实巡检 + native/node 降级形状）。
- 文件/FS/技能/插件清单/工作区/机器指纹/健康检查/OpenAPI 3.0 文档（Swagger UI 离线自托管）。
- 安装：`scripts/install.sh`（本地 rsync 或 npm registry tarball 在线模式，支持 `curl | bash`）、launchd 模板 `com.codex.webservice`、默认端口 3083、数据目录 `~/.codex/codex-web-service`。
