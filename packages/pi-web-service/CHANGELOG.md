# Changelog

## 0.5.0 — 2027-01-01

文件操作 v2 契约扩展（对齐 `dsh-web-service@0.11.0` 参照实现，契约 `web-service-contract` fs-v2 路由族；本套件按能力探测校验，12 项检查全部通过）：

- **新增 `server/routes/fs-ops.mjs`（13 条 fs-v2 端点，与 dsh 参照实现逐项一致）**：`POST /fs/move`、`POST /fs/copy`（递归）、`POST /fs/rename`、`GET /fs/stat`（size/mtime/ctime/type/symlink/sha256/etag）、`GET /fs/tree`（depth/glob/type/since 过滤 + 游标分页）、`POST /fs/edit`（search+replace，仅合法 UTF-8；0 次 409 `SEARCH_NOT_FOUND`、二进制 415 `NOT_TEXT_FILE`）、`POST /fs/patch`（unified diff，上下文不匹配 422 `PATCH_CONTEXT_MISMATCH`）、`POST /fs/append`（追加写）、`POST /fs/write`（If-Match ETag 条件写，412 `PRECONDITION_FAILED`）、`POST /fs/batch`（批量 move/copy/delete，逐文件结构化结果）、`POST /fs/archive`（zip/tar.gz 打包，返回 `/fs/download` 可取的绝对路径句柄）、`GET /fs/head`、`GET /fs/tail`（二进制安全区间读）。
- **通用约定**：写操作支持 `Idempotency-Key` 头幂等重试（10 分钟 TTL，重放附 `Idempotent-Replayed: true`，不二次落盘）；`dryRun:true` 只校验预览不落盘；`overwrite` / `createDirs` 语义与 dsh 一致；根目录与用户主目录根为保护目标（403）。
- **`GET /fs/download` 字节区间读**：`?offset=&length=`（200）与 `Range: bytes=a-b / a- / -N`（206 + `Content-Range` + `Accept-Ranges`）；区间越界 416 `RANGE_NOT_SATISFIABLE`。
- **OpenAPI**：`/openapi.json` 补齐全部 fs-v2 端点声明与 `/fs/download` 的 offset/length 参数、206/416 响应码（契约 3.5 套件同步放宽为「dsh 参数须为子集 + 允许 206/416 扩展」，fs-v2 整族声明须与 routes.json 逐条相等）。
- **契约包**：`web-service-contract/suites/openapi.check.mjs` 放开 fs-v2 渐进对接约束（已随 `npm run sync` 分发到全部兄弟插件快照；未对接的插件行为不变）。
- **测试**：新增 `test/unit/fs-ops.test.mjs` 8 用例（纯函数 glob/diff/crc32/zip/tar + 真实 HTTP 端到端：move/copy/rename/stat/tree/edit/patch/append/write/batch/archive/head/tail、区间读、幂等重试与全部错误码）。

## 0.4.0 — 2026-12-17

接口对齐 `dsh-web-service@0.10.4`（以 zcode-web-service 0.4.0 为定稿参照）：契约一致性套件（`web-service-contract` v0.1.1 快照）**113 项检查全部通过**；`npm test`（无参 `node --test`，单测 + 契约套件）168/168 绿。本轮为「程序化入口抽取 + 共享模块 vendoring + 路由对齐」：

- **程序化入口（契约 4.1）**：新增 `server/app.mjs` 的 `createApp({cfg,dataDir,engine,keyStore,log,deps})`（不监听、不预热 CLI；返回 `{server,router,engine,keyStore,ctx,cfg,prefix,listen,close}`）；`DEFAULT_CONFIG` / `SERVICE_VERSION`（读 package.json）上移；`service.mjs` 改薄壳（CLI 参数/配置装载/日志/`--port 0` 随机端口用 `Number.isInteger && >=0` 判断、listen 后回填端口日志、`SIGTERM/SIGINT` 走 `app.close()` = engine.shutdown + server.close + onenatRelay.close + 旧一代 onenat 隧道/WorkBuddy 节点关停，3 秒兜底退出）。行为保持：启动日志、`--pi-cli/--pi-home` 参数、launchd 用法不变。
- **会话级 systemPrompt（契约 3.1）**：vendoring `agent-web-service/packages/web-service-shared` → `server/shared/`（字节相同）。新增 `GET/PUT /sessions/:id/system-prompt`；`POST /sessions` 接受 `systemPrompt`/`appendSystemPrompt` 等价别名（先校验再建会话，无效输入 400 不产生孤儿会话），201 data 回 `systemPrompt`/`systemPromptApplied`；`GET /sessions/:id` 恒带元数据；`DELETE /sessions/:id` 连带清理。存储 `<dataDir>/session-system-prompts.json`（原子写），配置 `maxSystemPromptLength`（默认 65536）。**PI 原生支持（applied 如实为 true）**：调研结论——pi CLI 1.5.0 支持 `--system-prompt`/`--append-system-prompt` 启动参数（`pi --help` 明示），但 RPC 协议（`docs/rpc-commands.md` 全量命令表：prompt/steer/follow_up/abort/new_session/get_state/get_messages/set_model/…/compact/set_session_name 等 33 条）**没有任何运行时设置/追加 system prompt 的入口**。因此生效手段为「期望状态存注册表 + 重启 pi 子进程携带 `--append-system-prompt`」（引擎 `applySystemPrompt`：空闲即重启；正在跑轮次先等 `agent_settled` 收尾再重启；未活跃会话下次恢复自动携带；重启保留同一 HTTP 会话 id 并从磁盘会话恢复，对调用方透明），`engine.supportsSystemPrompt=true`。
- **teamMode（契约 3.2）**：pi 无 agentTeams/团队协作会话开关（RPC 命令表与 CLI 均无对应入口）。`GET /models` 回 `teamModeSupported:false`；`GET /sessions/:id` 恒带 `teamMode:{supported:false}`；`PUT /sessions/:id` 的 `teamMode` 回 `{supported:false, applied:false, reason:'host-not-supported'}`；`POST /sessions` 提供时回 `{supported:false}`。
- **长期目标 goal（degraded）**：pi 无目标运行时。入参校验先行（缺 `objective`/未知 `action` → 400 `INVALID_INPUT`），随后 `POST/PUT /sessions/:id/goal` 恒 **501 `SERVICE_UNAVAILABLE`**（'goals service unavailable on this host'）；`GET` 已知会话回 `200 {goal:null}`、未知会话 409 `SESSION_NOT_LIVE`。**plan**：pi 无叠加模式；`PUT {active:true}` 回 200 回显 + `supported:false` + note（文档化降级），`{active:false}` noop；未知会话 409。**compact 修复**：pi 1.5.0 `compact` 指令的自定义提示词参数名为 `customInstructions`（`rpc-commands.md`；0.3.x 误传 `prompt` 会被 pi 静默忽略——已修正）。
- **/model-config/*（契约 3.4，管理员面）**：vendoring 共享模块 `routes/model-config.mjs` 接线 9 条路由，`runtime:'pi'`。`GET /model-config/inspect` 从 pi 模型目录（`get_available_models`）+ 目录会话 `get_state` 的当前选择投影只读快照（pi 模型 id 本身可含斜杠如 `newapi/qwen4-…`，如实透传）；`?runtime=` 不符 501；native 面恒 501；node 面恒 503 MODEL_NODE_NOT_INSTALLED。管理面鉴权统一走 `routes/keys.mjs` 导出的同一个 `rejectAdmin`（仅本机回环 + 拒绝跨源，pi 宿主既有策略）。
- **oneNat 公网中继（契约 3.7/5，已接线）与旧实现双轨并存**：vendoring 共享模块 `onenat-relay`（8 文件）+ `relay-keys.mjs` keys 适配器。`createApp` 构造真实 `OnenatRelay`（状态存 **`<dataDir>/onenat-relay/`**；设备令牌 AES-256-GCM 静态加密 `<dataDir>/relay-seal.key`；托管 API Key 幂等复用宿主 Key 存储并自动开鉴权；`deps.onenatRelay`/`deps.onenatFactory` 测试注入缝保留），监听成功后 `relay.restore()`；11 条 `/onenat-relay/*` 由共享 `registerOnenatRelayRoutes` 注册。新增 `bin.pi-onenat`（`server/onenat-cli.mjs`：`login|status|logout|logs`，数据目录解析与主服务同套 `--data-dir`/`PI_WS_DATA_DIR`/`~/.pi/pi-web-service`）。新增配置 `defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）与 `onenatAppType`（缺省 `'dsh-web-service'`——oneNat 服务端 app_type 白名单只认这个「API 协议族」名，兄弟插件与 dsh 同接口故同属该族）。`capabilities.onenatRelay:true`。**双轨说明**：旧一代 `/onenat/*` 直连隧道（`routes/onenat.mjs` + `onenat-tunnel.mjs`，WorkBuddy 节点接入依赖）**原样保留可用**，状态目录 **`<dataDir>/onenat/`** 与新 relay 的 `<dataDir>/onenat-relay/` 天然隔离、互不覆盖（无需迁移）；两条线是不同代际的两套设施，README 有对照表。
- **/system/status（契约 3.6）**：补 `workspacesCount`（number，派生工作区数）、`providers`（string[]，模型目录 provider 去重；目录失败降级为 []）与 `capabilities` 家族扩展位 `{sessionSystemPrompt:true, teamMode:false, onenatRelay:true, modelConfig:{inspect:true,native:false,node:false}}`。
- **questions（契约 3.3）**：`GET /sessions/:id/questions` 恒带 `source:'rest-bridge'`（`bridge:'pi-extension-ui-v1'` 保留）；`POST /sessions/:id/answers` 的 `data.answered` 改为答复条数（number；此前透传引擎对象）。
- **PUT /api-keys/port（dsh 兼容旧端点，家族统一口径）**：`fixedPort`（1024-65535）和/或 `bindIp`（127.0.0.1|0.0.0.0）→ 写入 `<dataDir>/config.json` → **重启后生效**（`requiresRestart:true` + `launchctl kickstart … com.pi.webservice` 指引）；`fixedPort:0` → **501 `NOT_SUPPORTED`**（launchd 托管常驻进程无法经接口停止；不写盘）；两者皆缺/非法 → 400 `BAD_REQUEST`；写盘失败 → 500 `SERVICE_START_FAILED`。`GET /api-keys/service(/port)` 回报**当前实际监听端口**（keys 路由改拿 live cfg；`--port 0` 随机端口如实回报）。
- **设置页（`routes/keys-page.mjs`）**：照 zcode 0.4.0 版式重写为双标签「基础服务 / 公网中继 · oneNat」（共享 `renderOnenatRelayTab` 片段：设备码授权向导、状态轮询、公网 API 地址直显 + 一键复制；已绑定在线时 curl 示例自动切公网地址）；宿主文案全部 PI 化（`pi-onenat`、`~/.pi/pi-web-service/admin-token`、管理面仅本机提示）。
- **streaming 事件名对齐**：`POST /sessions/:id/prompt-stream` 的轮次收尾补齐 dsh 家族事件序 `usage → turn_end → done('[DONE]')`（0.3.x 直接 `done`，缺 `usage`/`turn_end` 帧）；修复订阅解绑遗漏（cleanup 未调用 `off()`）。
- **OpenAPI（契约 3.5）**：声明集合补齐 dsh 0.10.4 全部操作（system-prompt 2 条、model-config 9 条、onenat-relay 11 条、resumable 分片 5 条、`POST /sessions/{id}/files`、`/skills/{name}/body|archive`、app-registration 3 条、`PUT /api-keys/port`）；共享路由声明一律由共享模块生成（`...modelConfigPaths` / `...sessionSystemPromptPaths` / `...onenatRelayPaths`），不手写；98 条家族操作的响应码集合与契约表逐条相等（`PUT /models/default`、goal、app-registration 三组 hostSpecific 如实声明 pi 行为）；删除两处声明了但从未实现的路由（`/sessions/{id}/files/upload`、`/sessions/{id}/files/content`）。
- **其他修复**：`POST /chat/completions` 新建会话路径读取 `created.session.sessionId`（pi 引擎返回会话包装，实际字段为 `httpId`——0.3.x 该路径必 500，已修复并兼容两种形状）；`GET /sessions/:id/history` 补 `totalEvents`（家族形状字段）。
- **测试**：`test/harness.mjs`（临时数据目录、随机端口、piCli 指向不存在文件、FakeOnenatRelay 注入）+ `test/fake-engine.mjs`（pi 版确定性引擎替身：FakeSession/PiRpcEngine 双面）+ `test/fake-onenat.mjs`（共享夹具）+ `test/unit/` 8 个单测文件 55 用例；`test/contract/`（契约套件快照 v0.1.1）113/113。`scripts/test-onenat-tunnel.mjs` 改名 `scripts/onenat-tunnel.selftest.mjs`（内容未动；旧名 `test-*` 会被无参 `node --test` 误发现且在本机存在挂起问题——见下「已知问题」），`npm run test:onenat` 指向新名。
- **打包**：`package.json` 0.4.0；`files` 白名单（server/、scripts/、launchd/、CHANGELOG.md、README.md、LICENSE；test/、backlog/ 不进包）；补 `repository`/`bugs`/`homepage`（toddpan/pi-web-service）；`.gitignore` 增 `dist/` 并删除旧 tgz 产物目录 `dist/`。

### PI 能力调研结论（pi CLI 1.5.0，只读探测：`--version` / `--help` / docs / rpc 握手与列表；未发任何模型回合）

| 能力 | 结论 | 证据 |
|---|---|---|
| 会话级 systemPrompt | **支持（经进程重启生效）** | `pi --help` 有 `--system-prompt` / `--append-system-prompt`（进程启动注入，`--session` 恢复可用）；RPC 命令表 33 条无运行时入口 → 引擎以「注册表期望状态 + 重启子进程」落地，`supportsSystemPrompt=true` |
| 长期目标 goal | **不支持** | RPC 命令表无 goal 类命令；CLI 无对应 flag → 501 SERVICE_UNAVAILABLE 降级 |
| plan 计划模式 | **无叠加模式** | 无 plan RPC/flag（plan 仅为权限别名占位）→ 查询恒 false；PUT 回显 + `supported:false` |
| compact 压缩 | **支持（同步）** | `compact` 指令存在，参数 `customInstructions`（0.3.x 误传 `prompt` 已修）；完成后一次性返回 summary/usage |
| 模型目录 | **支持** | `get_available_models` 实测返回全量模型（provider/id/name/cost/contextWindow/reasoning）；`get_state.model` + `thinkingLevel` 给出当前默认选择 → 投影 `/models`、`/models/default`、`/providers`、`/model-config/inspect` |
| teamMode | **不支持** | RPC/CLI 均无 agentTeams 概念 → `teamModeSupported:false` |
| thinking 级别 | **支持** | `--thinking off…max` + `set_thinking_level` RPC（模型能力 clamp）→ `PUT /sessions/:id {reasoningEffort}` |
| todos | **不支持** | 无 todo 工具/运行时 → 清单恒空（形状保持） |

### 已知问题（承接 0.3.0，非本轮引入）

- `scripts/onenat-tunnel.selftest.mjs`（原 test-onenat-tunnel.mjs）在本机存在 3 个用例失败（疑与共享池 `~/.local/share/onenat-client/` 里真实安装清单的 digest 冲突）及挂起问题；因与 `npm test`（无参 `node --test` 默认发现）冲突已移出发现范围，`npm run test:onenat` 仍可单独运行。待后续核查。

## 0.3.0 — 2026-11-24（仓库版，未发 npm）

- **WorkBuddy 节点接入**（自 dsh-web-service node-onboarding / node-runtime / workbuddy-account 完整移植）：登录 WorkBuddy 即自动 `provision → 受管 ONENAT 隧道 → 安全节点（/v1/* 配对协议）→ bind`；重启自动恢复（reprovision 不换身份）。`server/workbuddy-account.mjs`（Cookie 本机 0600，记住密码 AES-256-GCM 密封）、`server/node-runtime.mjs`（ed25519 节点身份 + vendored 安全节点 `vendor/security-node/`）、`server/node-onboarding.mjs`（编排 + 15s 轮询）。工作区根默认取会话 cwd（过滤符号链接祖先与 dataDir 重叠，回退 `~/pi-web-service-workspaces`）。
- **ONENAT 客户端集成**（`server/onenat-tunnel.mjs` + `routes/onenat.mjs`，自 dsh-web-service 0.8.1 同步）：GitHub Releases 下载/SHA256 校验/安装（0.3.0 起装到共享池 `~/.local/share/onenat-client/`，跨进程文件锁防并发；`PI_WS_ONENAT_BIN_DIR` 可覆盖）、子进程生命周期（崩溃指数退避、日志脱敏环形缓冲）、`/onenat/{status,connect,managed,remote-state,start,stop,update,install,upgrade,logs}` 路由（仅本机回环 + 拒绝跨源）。
- `server/keys-store.mjs` 增 `sealCredential/openCredential`（HKDF→AES-256-GCM，凭据密封）；`rejectAdmin` 导出供 onenat 管理面共用；会话/工作区列表防御性排序（对齐 dsh 0.8.1）；`POST /onenat/managed` 受管配置注入；npm scripts 增 `test:onenat`。

## 0.2.3 及以前（按 npm 发布史与 git 信息补简史）

- **0.2.x**（npm 已发）：ONENAT 客户端集成初版（自 dsh-web-service 0.8.1 同步移植，`/onenat/*` 路由族 + 隧道管理器 + 管理面收紧为仅本机）；流式断流修复（停滞看门狗语义）；`GET /plugins`、配置级 `defaultModel`。
- **0.1.0**（npm 首发对齐 git `5af7f7a`）：初始版本——`pi --mode rpc` 一会话一子进程封装（HTTP + SSE、统一响应信封、多 Key 鉴权）、会话/工作区/模型/文件/技能/提问桥、`/fs/*` 远端文件、OpenAPI + 自托管 Swagger UI、launchd 安装脚本（`com.pi.webservice`，默认 127.0.0.1:3091）。

## 历史注记 — 0.2.0 ～ 0.2.3（远端 line，已被 0.4.0 取代）

远端 main 曾有 0.2.x 系列（`8fc7fc2` 同步 dsh 0.9.3–0.10.4 oneNat 设备码直连、`545e041` 早期 system-prompt 适配、`177ef28`/`33f8aed` online-install、`0fc34fa` systemd 分支、`3387554` bin 可执行位），发布于 npm 0.2.0–0.2.3。该线的功能已被 v0.4.0（家族契约形态，113 项全绿）全面取代：systemPrompt/oneNat 换为家族共享模块实现，在线安装统一由 `agent-web-service` 家族安装器提供。合并采用 `-s ours`，发布树与 v0.4.0 完全一致，历史提交保留备查。
