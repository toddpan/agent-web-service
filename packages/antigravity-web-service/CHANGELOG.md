# Changelog

## 0.1.0 — 2026-12-27

首个公开发布。把 Google **Antigravity CLI**（`agy`，stream-json 无头协议）能力封装成本机常驻的 HTTP + SSE Web 服务，接口形状对齐家族基准 `dsh-web-service@0.10.4`，由 `web-service-contract` 一致性套件保证（**113 项检查全绿**，v0.1.1 含「OpenAPI 声明响应码与契约表逐条相等」）。

- 引擎（`server/engine.mjs` `AntigravityEngine`）：每会话一个 `agy --input-format stream-json --output-format stream-json` 长驻进程，stdin 逐轮喂 `{"event":"user",…}`；`init / step_update / result` 三类 NDJSON 翻译进家族统一 ring（turn.started / model.streaming{text_delta,tool_call} / tool.updated / turn.usage / turn.completed / turn.failed / session.updated）。⚠ 不带 `-p`（agy Go flag 的 `-p` 贪心吞参），提示词走 stdin。
- 进程生命周期：多轮复用同一进程（step_index 累计）；空闲回收；崩溃后带 `--conversation <agyId>` 复活（agy trajectory 落盘 `~/.gemini/antigravity-cli/conversations/<uuid>.db`，本服务只存 publicId↔agyId 映射 `sessions-index.json`）；SIGINT 取消（result `INTERRUPTED` 或进程退出收口 + 3s 强杀兜底）；spawn ENOENT 异步 error 路径如实失败活跃回合。
- 权限：默认 `skipPermissions: true`（spawn 带 `--dangerously-skip-permissions`，无头无人值守可用）；预设 → `--mode` 映射（plan/read-only→plan；workspace-write 等→accept-edits；危险别名→auto），空闲进程改预设立即重启生效。
- 模型：`agy models` 实时目录（tab 分隔 id\tLabel；失败回落静态快照；档位内嵌 id 后缀 `-low/-medium/-high/-xhigh`）；`--effort none|low|medium|high|xhigh|max`；会话级切模型/档位（换 id 后缀或 `--effort`）；服务级默认模型写本服务 config.json（不改用户 `~/.gemini/antigravity-cli/settings.json`）。
- 契约退化形状（agy 无头通道无交互/注入能力，路由恒存在）：systemPrompt `supported:false/applied:false`（文本仍落盘为期望状态）；goal 恒 501；plan 501；compact 如实「受理」（回收空闲进程）；提问/审批桥恒空批次 + NOT_FOUND。
- 会话：创建/重命名（服务侧标题）/列表/详情/历史折叠/统计/todos/归档关闭；工作区从会话派生。
- 流式对话：同步 prompt、SSE prompt-stream、事件广播（`?afterSeq=` 断线续传）、OpenAI 兼容 `/chat/completions`（流式 + 非流式）；停滞看门狗语义（事件持续不超时）。
- 文件/FS/技能/插件：会话工作区上传下载 + 分片断点续传；绝对路径 FS 接口；SKILL.md 技能 CRUD 与归档（根：`~/.gemini/antigravity-cli/skills`、`~/.agents/skills`、工作区 `.agents/skills`）；`agy plugin list --json` 投影 + `~/.gemini/config/plugins` 目录兜底。
- oneNat 公网中继（契约 3.7 / 5.2）：设备码绑定、受管隧道、托管 API Key（静态加密）、`antigravity-onenat login|status|logout|logs` 终端 CLI、设置页「公网中继 · oneNat」双标签。
- 管理面：API Key 全套 CRUD/轮换/吊销（`ows_` 前缀）、鉴权开关、服务状态、`PUT /api-keys/port`（写 config.json 重启生效）、`/model-config/*`（inspect 真实巡检 + native/node 降级形状）。
- 安装：`scripts/install.sh`（本地 rsync 或 npm registry tarball 在线模式，支持 `curl | bash`；agy 可执行解析含 `~/.local/bin/agy`）、launchd 模板 `com.antigravity.webservice`、默认端口 3085、数据目录 `~/.antigravity/antigravity-web-service`。
- 测试：契约套件 113/113；离线引擎单测宿主 `test/fixtures/fake-agy.mjs`（脚本化假 agy NDJSON 进程，normal/tool/error/stall/crash/slowinit 场景）覆盖 spawn 旗标、事件翻译、停滞看门狗、SIGINT 取消、崩溃复活、ENOENT 异步收口、空闲回收、index 持久化、模型/档位、插件清单、退化形状、预设映射表。
