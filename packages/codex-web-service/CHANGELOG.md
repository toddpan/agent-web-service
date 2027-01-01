# Changelog

## 0.2.0 — 2027-01-01

文件操作 v2 契约扩展（对齐 `dsh-web-service@0.11.0` 参照实现，契约 `web-service-contract` fs-v2 路由族；本套件按能力探测校验，12 项检查全部通过）：

- **新增 `server/routes/fs-ops.mjs`（13 条 fs-v2 端点，与 dsh 参照实现逐项一致）**：`POST /fs/move`、`POST /fs/copy`（递归）、`POST /fs/rename`、`GET /fs/stat`（size/mtime/ctime/type/symlink/sha256/etag）、`GET /fs/tree`（depth/glob/type/since 过滤 + 游标分页）、`POST /fs/edit`（search+replace，仅合法 UTF-8；0 次 409 `SEARCH_NOT_FOUND`、二进制 415 `NOT_TEXT_FILE`）、`POST /fs/patch`（unified diff，上下文不匹配 422 `PATCH_CONTEXT_MISMATCH`）、`POST /fs/append`（追加写）、`POST /fs/write`（If-Match ETag 条件写，412 `PRECONDITION_FAILED`）、`POST /fs/batch`（批量 move/copy/delete，逐文件结构化结果）、`POST /fs/archive`（zip/tar.gz 打包，返回 `/fs/download` 可取的绝对路径句柄）、`GET /fs/head`、`GET /fs/tail`（二进制安全区间读）。
- **通用约定**：写操作支持 `Idempotency-Key` 头幂等重试（10 分钟 TTL，重放附 `Idempotent-Replayed: true`，不二次落盘）；`dryRun:true` 只校验预览不落盘；`overwrite` / `createDirs` 语义与 dsh 一致；根目录与用户主目录根为保护目标（403）。
- **`GET /fs/download` 字节区间读**：`?offset=&length=`（200）与 `Range: bytes=a-b / a- / -N`（206 + `Content-Range` + `Accept-Ranges`）；区间越界 416 `RANGE_NOT_SATISFIABLE`。
- **OpenAPI**：`/openapi.json` 补齐全部 fs-v2 端点声明与 `/fs/download` 的 offset/length 参数、206/416 响应码（契约 3.5 套件同步放宽为「dsh 参数须为子集 + 允许 206/416 扩展」，fs-v2 整族声明须与 routes.json 逐条相等）。
- **契约包**：`web-service-contract/suites/openapi.check.mjs` 放开 fs-v2 渐进对接约束（已随 `npm run sync` 分发到全部兄弟插件快照；未对接的插件行为不变）。
- **测试**：新增 `test/unit/fs-ops.test.mjs` 8 用例（纯函数 glob/diff/crc32/zip/tar + 真实 HTTP 端到端：move/copy/rename/stat/tree/edit/patch/append/write/batch/archive/head/tail、区间读、幂等重试与全部错误码）。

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
