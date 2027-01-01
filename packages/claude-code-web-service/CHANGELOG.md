# Changelog

## 0.4.0 — 2027-01-01

文件操作 v2 契约扩展（对齐 `dsh-web-service@0.11.0` 参照实现，契约 `web-service-contract` fs-v2 路由族；本套件按能力探测校验）：

- **新增 `server/routes/fs-ops.mjs`（13 条 fs-v2 端点，与 dsh 参照实现逐项一致）**：`POST /fs/move`、`POST /fs/copy`（递归）、`POST /fs/rename`、`GET /fs/stat`（size/mtime/ctime/type/symlink/sha256/etag）、`GET /fs/tree`（depth/glob/type/since 过滤 + 游标分页）、`POST /fs/edit`（search+replace，仅合法 UTF-8；0 次 409 `SEARCH_NOT_FOUND`、二进制 415 `NOT_TEXT_FILE`）、`POST /fs/patch`（unified diff，上下文不匹配 422 `PATCH_CONTEXT_MISMATCH`）、`POST /fs/append`（追加写）、`POST /fs/write`（If-Match ETag 条件写，412 `PRECONDITION_FAILED`）、`POST /fs/batch`（批量 move/copy/delete，逐文件结构化结果）、`POST /fs/archive`（zip/tar.gz 打包，返回 `/fs/download` 可取的绝对路径句柄）、`GET /fs/head`、`GET /fs/tail`（二进制安全区间读）。
- **通用约定**：写操作支持 `Idempotency-Key` 头幂等重试（10 分钟 TTL，重放附 `Idempotent-Replayed: true`，不二次落盘）；`dryRun:true` 只校验预览不落盘；`overwrite` / `createDirs` 语义与 dsh 一致；根目录与用户主目录根为保护目标（403）。
- **`GET /fs/download` 字节区间读**：`?offset=&length=`（200）与 `Range: bytes=a-b / a- / -N`（206 + `Content-Range` + `Accept-Ranges`）；区间越界 416 `RANGE_NOT_SATISFIABLE`。
- **OpenAPI**：`/openapi.json` 补齐全部 fs-v2 端点声明与 `/fs/download` 的 offset/length 参数、206/416 响应码（契约 3.5 套件同步放宽为「dsh 参数须为子集 + 允许 206/416 扩展」，fs-v2 整族声明须与 routes.json 逐条相等）。
- **测试**：新增 `test/unit/fs-ops.test.mjs` 8 用例（纯函数 glob/diff/crc32/zip/tar + 真实 HTTP 端到端：move/copy/rename/stat/tree/edit/patch/append/write/batch/archive/head/tail、区间读、幂等重试与全部错误码）。

## 0.3.0 — 2026-12-16

接口对齐 `dsh-web-service@0.10.4`（家族契约 `agent-web-service/docs/INTERFACE-CONTRACT.md`）：一致性套件 `web-service-contract` **113 项检查全部通过**（v0.1.1 含「OpenAPI 声明响应码与契约表逐条相等」）。

- **会话级 systemPrompt（dsh 0.9.0）**：`GET/PUT /sessions/:id/system-prompt` + `POST/GET/DELETE /sessions` 的 `systemPrompt` / `systemPromptApplied` 接线。存储用家族共享模块 `server/shared/`（`session-system-prompts.json` 原子写，别名 `appendSystemPrompt` 等价、`SYSTEM_PROMPT_REQUIRED/INVALID/CONFLICT/TOO_LONG` 错误码与 dsh 逐项一致）。**宿主原生生效**：spawn 参数带 `--append-system-prompt-file <dataDir>/system-prompts/<id>.txt`（0600，提示词不进 argv）；apply 时进程空闲即回收、下一次 prompt 以新提示 `--resume` 复活；回合进行中如实回 `applied:false` + 中文 reason（不谎报）。`DELETE /sessions/:id` 连带清理提示文件。
- **teamMode（dsh 0.8.0）**：`GET /models` 增 `teamModeSupported:false`；`GET /sessions/:id` 恒回 `data.teamMode`；`PUT /sessions/:id` 回 `{supported:false, applied:false, reason:'host-not-supported'}`（Claude Code agent teams 为实验特性，无稳定会话级开关）。
- **`/model-config/*`（管理员面 9 条路由）**：`GET /model-config/inspect` 按宿主模型目录只读巡检（provider 恒 anthropic，`nodeDefault` 跟随 `config.defaultModel`）；native 面 501 `NOT_SUPPORTED`、node 面 503 `MODEL_NODE_NOT_INSTALLED`（共享模块降级形状）。管理面统一走与 `/api-keys*` 相同的 `rejectAdmin`（回环免令牌策略不变）。
- **oneNat 公网中继（dsh 0.10.x，11 条 `/onenat-relay/*` 管理面路由）**：共享模块 `server/onenat-relay/` 接线——设备码直连授权（`gh auth login` 式流）、受管客户端下载/托管隧道、`app_type` 与 dsh 同属 API 协议族（`onenatAppType`，缺省 `dsh-web-service`）；keys 适配器用 `web-service-shared` 的 `createRelayKeyProvider`（托管 Key 自动创建并开启鉴权、设备令牌 AES-256-GCM 静态加密）；监听成功后自动 `restore()`，未绑定时打印一行 `claude-code-onenat login` 指引。新增设置页「公网中继 · oneNat」标签页与基础页公网 API 地址行/引导条（curl 示例在线时自动用公网地址），新增 `claude-code-onenat login|status|logout|logs` 终端 CLI（bin）。配置项 `defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）。
- **`/system/status`**：补 dsh 同名字段 `workspacesCount`（与 `GET /workspaces` 同源派生计数）、`providers`（`['anthropic']`）；新增 `capabilities: { sessionSystemPrompt, teamMode, onenatRelay, modelConfig }` 家族扩展位。
- **questions（dsh 0.9.0）**：`GET /sessions/:id/questions` 增 `data.source:'rest-bridge'`；`POST /sessions/:id/answers` 的 `data.answered` 改为答复条数（number，此前透传引擎对象）。
- **collaboration 降级形状**：`POST/PUT /sessions/:id/goal` 从 400 `GOAL_UNSUPPORTED` 改为 dsh 的 501 `SERVICE_UNAVAILABLE`（`goals service unavailable on this host`）；缺参 400 `INVALID_INPUT` 保持。
- **`PUT /api-keys/port`**：新增（此前只有 GET 兼容路由）。入参校验与 dsh 一致（`fixedPort` 1024-65535、`bindIp` 127.0.0.1|0.0.0.0）；有效值写 `<dataDir>/config.json` 的 `port`/`bind`，响应 `200 { ...serviceState(), message, requiresRestart:true }`（launchd 托管，下次重启生效）。**`fixedPort:0`（dsh 的「停止独立服务」）→ `501 NOT_SUPPORTED`**：CLI 型插件由 launchd/systemd 托管常驻、无法经接口停止，与 dsh「不支持动态启停的环境」同一形状（三兄弟统一口径）。写配置失败 → 500 `SERVICE_START_FAILED`。另修正 start/stop 提示文案里遗留的 `com.zcode.webservice` label。
- **OpenAPI**：补声明 `GET/PUT /sessions/{id}/system-prompt`、`/model-config/*` 9 条、`/onenat-relay/*` 11 条、`PUT /api-keys/port`；`/fs/list|download|upload|mkdir|remove` 五端点参数/请求体声明与 dsh 0.10.4 逐项一致（`path!` 必填性、`all/files/inline/filename` query 参数、mkdir body required、multipart + application/octet-stream 双 body）。
- **共享模块 vendoring**：`server/shared/`（system-prompt store/routes、model-config routes、**路由的 OpenAPI 声明**、relay-keys、VERSION）与 `server/onenat-relay/`（relay/tunnel/routes/page/cli/**openapi**/VERSION）由 `agent-web-service/scripts/sync-shared.mjs` 字节相同分发。
- **三兄弟交叉复核后的修正**（与 zcode-web-service 0.4.0 黑盒差分）：
  - oneNat：relay 日志按共享模块的单参约定包装（此前直接传三参宿主 log，客户端输出会打成 `[行] undefined`）；SIGTERM/SIGINT 改经 `app.close()` 关停（= 引擎停止 + 端口关闭 + 中继关闭，已绑定时停掉受管的 onenat-client）；`startService` 如实回报监听状态。
  - `PUT /api-keys/port` 只写配置、不改内存端口：重启前 `/system/status`、`/api-keys/service` 如实回报当前仍在监听的端口；`/api-keys/service` 的端口兜底值 3081 → 3082（本包默认端口）。
  - `--port 0`（随机端口）此前被当作未传而落回默认端口；现支持随机端口。`/api-keys/service` 如实回报当前监听端口（此前拿的是注册时的配置副本）。
  - OpenAPI：共享路由（`/model-config/*` 9 条、`/sessions/{id}/system-prompt`、`/onenat-relay/*` 11 条）的声明改由共享模块生成，与路由代码同源、与兄弟插件逐字一致；补 `POST /fs/mkdir`、`DELETE /fs/remove` 的 400，`GET /sessions/{id}/goal`、`GET/PUT /sessions/{id}/plan` 的 409（代码会回 `SESSION_NOT_LIVE`），`PUT /api-keys/port` 的 500，`PUT /models/default` 的 400；tag `onenat` → `onenat-relay`，新增 `model-config`。
- **测试**：`test/unit/` 7 个单测文件 55 用例（离线确定性：假 claude 子进程脚本驱动真实引擎的 spawn/回收/复活断言、onenat 11 条路由形状、keys 适配器、真实 relay 未绑定/离线预绑定路径、设置页中继符号、CLI 包装），`npm test` 168/168 绿（含契约快照 v0.1.1 的 113 项）；`npm test` = `node --test` 自动发现。
- **包元数据**：`package.json` 补 `repository` / `bugs` / `homepage`，`bin` 增 `claude-code-onenat`；`README.md` 增补「接口对齐」与 oneNat 用法。

## 0.2.1 — 2026-10-31（此前未发布到 npm/GitHub Release）

- **Fix: root/sudo 下 bypassPermissions 启动即退**：spawn 时检测 root 特权并注入 `IS_SANDBOX=1`（CLI 对 root/sudo 下的 `--dangerously-skip-permissions` 会在启动阶段 exit 1，该变量是容器/受控节点的官方豁免开关）。

## 0.2.0 — 2026-10-30

- 启动看门狗：launchd/TCC 下 claude 偶发 spawn 后零输出挂起，首条消息超时则杀掉重建（resume）并重发一次（每会话每服务生命周期重试一次）。
- 权限模式防回写覆盖：显式 `setMode` 后 `system/init` 的 `permissionMode` 不再回写覆盖。
- 会话索引防复活：`closeSession` 后不得借索引回填产生空元数据僵尸条目（WorkBuddy E2E 修复集）。

## 0.1.0 — 2026-10-29

- 首个公开版本：把 Claude Code 封装成 HTTP + SSE Web 服务（会话/流式/OpenAI 兼容/工作区/模型/文件/技能/提问桥/密钥管理），接口形状对齐 zcode-web-service / dsh-web-service；launchd 常驻 + 在线安装脚本。
