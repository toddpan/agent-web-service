# Changelog

## 0.5.0 追补（2027-01-01）— dsh-web-service 0.11.1 兼容 DSH 0.4+

- **`dsh-web-service@0.11.1`**：移除 `peerDependencies` 中 `@deepseek-ai/dsh-host-webserver` / `@deepseek-ai/dsh-tools` 的逐版本枚举区间，彻底解决每次 DSH 升级（如 0.4.0-rc.2）被 DSH 插件管理器拦截「新版本需要更新 DSH」的问题（DSH 兼容性检查仅看 `engines.dsh` 或 `@deepseek-ai/dsh*` peer，见 `deepseek-harness/packages/boot/app-boot/src/plugin-compatibility.ts`；semver 实测矩阵 0.3.5 / 0.4.0-rc.2 / 0.4.0 / 0.5.0-rc.1 / 1.0.0 全 PASS）。伞包成员其余版本不变。

## 0.5.0 — 2027-01-01（fs v2 + batch upload + 管理面安全）

- **POST /fs/batch upload 同步进 CrewMate MCP 工具定义与 SKILL（task-13）**：`workbuddy_file_manage`（crewmate_file_manage）的 `operations` 批量元素新增 `op:"upload"`（契约 0.11.0 batch upload 对齐节点侧实现）——`tool-contracts.ts` 元素 schema 放行 `path`（必填绝对路径）/ `content` / `contentBase64`（二选一）/ `overwrite` / `createDirs` / 条内 `dryRun`，分支校验补 content 二选一与体积预检（单条解码后 ≤1MiB、单批总量 ≤10MiB，与节点侧 PAYLOAD_TOO_LARGE 阈值一致）；`tool-ops.ts` batch 逐条路径授权判界支持 upload 对 `op.path` 判界（`createDirs` 时父目录按递归授权）并透传至直连节点 `/api/v1/fs/batch`；`workbuddy-mcp` SKILL.md 与 `onenat-workbuddy` files-resources.md 同步 `batch upload` 用法说明；`tool-contracts` / `tool-ops` 单测补 batch upload 正反例（path 必填、content/contentBase64 二选一、单条/总量超限、未知 op 拒绝、透传载荷形状）；`wbmcp.sh schema workbuddy_file_manage` 本地自检确认 upload 元素随 tools/list 暴露。

- **fs v2 文件操作接口同步进 CrewMate MCP 工具定义与 SKILL（task-10 收官）**：`workbuddy_file_manage`（crewmate_file_manage）action 枚举扩展 `move` / `copy` / `rename` / `stat` / `tree` / `edit` / `patch` / `append` / `write` / `batch` / `archive` / `head` / `tail`，与契约 0.11.0「文件操作 v2」一一对应；服务端（onenat-workbuddy-web）代理直连节点 `/api/v1/fs/*` v2 端点（`remote-client.ts` 新增 `fsOpsPost` / `fsOpsGet` / `fsOpsBytes` 通用通道），全部路径经既有授权目录判界（move/copy 双端判界、batch 逐条判界），写操作透传 `dryRun`；`tool-policy` 权限表（stat/tree/head/tail 按读口径）与参数适用性守卫同步收录；`workbuddy-mcp` SKILL.md 与 `onenat-workbuddy` files-resources.md 更新工具清单、fs v2 用法示例，`service-contract` 版本升至 `2027-01-01.1`（与 `TOOL_CONTRACT_VERSION` 同步）；契约回归测试覆盖枚举/必填/范围正反例；`wbmcp.sh schema workbuddy_file_manage` 自检确认新 action 与参数随 tools/list 暴露。

- **管理面安全收紧（pi / zcode，对齐 dsh 安全模型）**：`/api-keys*`、`/settings/api-keys`、`/model-config/*`、`/onenat-relay/*` 等管理接口由「回环免令牌」改为**对所有请求（含回环）强制校验 `X-Admin-Token`**（一律比对数据目录 `admin-token` 文件值，48 hex 惰性生成；令牌错误 401 `ADMIN_UNAUTHORIZED`，失败累计限流 429 `RATE_LIMITED`）——回环限制是必要非充分防线（本机其他用户/进程、SSRF 类链条、反代穿透都可触达回环）。Hub 回环调用引擎管理接口（`lib/hub.mjs`）改为自动携带引擎 admin-token，首次被拒后惰性重读令牌文件重试一次；`setup` 完成输出新增首个托管 API Key 的位置/取值/带 Key 调用示例（`lib/hub-cli.mjs`，含单测）。本机直连管理页/管理接口的脚本若未携带令牌将从成功变为 401，属预期收紧。
- **技能文档对齐统一 Hub 部署**：`pi-web-service` / `codex-web-service` / `antigravity-web-service` 三份 `skills/*/SKILL.md` 重写——后台服务改查统一 Hub（macOS `com.agent-web-service.hub` / Linux `agent-web-service.service`，旧版单引擎 label 注记为「仅旧版部署存在」）；KEY 提取命令改读各引擎数据目录 `api-keys.json` 的 `keys[]`（首个 `status:active` 的 `plaintext`），不再引用全新安装不存在的 `config.json` `apiKeys` 字段；脚本引用改为插件根绝对路径并说明 `scripts/install-skill.sh` 一键安装技能。`zcode-web-service` SKILL.md 同步管理令牌新语义（含回环强制校验）。
- **新增 `scripts/install-skill.sh`**（pi / codex / antigravity 三包，镜像 dsh-web-service 同名脚本）：自定位插件根目录、本地优先安装 SKILL.md、缺失时从 GitHub raw 拉取，支持 `--dir` 指定技能目录与 `--uninstall` 卸载。
- **README（中/英）首次 Key 指引**：快速上手补「取首个可用 API Key → healthz → 带 Bearer 发起首次调用」完整命令链，并说明 Key 明文位置与「全新安装无 config.json」；新增「部署形态与安全边界（统一 Hub）」小节：单一后台服务、config.json 懒创建、管理面安全模型（跨源 403 / 管理令牌一律比对数据目录 admin-token 文件值 / pi·zcode 含回环强制校验、其余引擎回环免令牌 / 远程需 adminRemoteAccess + X-Admin-Token + 限流；pi 引擎管理面仅本机；Hub 管理 API 仅回环）。
- **版本与契约口径统一**：README 家族表 `pi-web-service` 版本 0.4.0 → **0.4.1**（与伞包 package.json 依赖一致）；「113 项」与 pi 包 README 测试项数补口径换算说明（113 = 家族统一契约检查项数；插件 `node --test` 全量项数 = 113 契约 + 自有单测，随管理令牌用例新增刷新为 177）。
- 各引擎数据目录 `config.json` 为懒创建文件（服务启动只读不写，首次改配置才生成），文档明示不得据其取 Key。

## 0.4.8 — 2026-12-27

- **新增第七个引擎插件 `antigravity-web-service@0.1.0`**（家族首个 monorepo 直建包）：把 Google **Antigravity CLI**（`agy`，stream-json 无头协议）开放成与 dsh-web-service 同一契约的 HTTP + SSE 接口（默认端口 **3085**，契约套件 **113/113**）。引擎为每会话一个 `agy --input-format stream-json` 长驻进程：多轮复用、空闲回收、崩溃后 `--conversation` 复活、SIGINT 取消；默认 `skipPermissions: true` 无人值守（`config.json` 可关）。能力退化面如实降级（systemPrompt `applied:false`、goal/plan 501、提问桥恒空）。
- 注册面：`lib/engines.mjs` 引擎表 + `scripts/{sync-shared,sync-all,check-sync,test-all}.mjs` 清单 + `scripts/install.sh`（usage/`LEGACY_ENGINE_IDS`/`pkg_of`/`label_of`）+ 中英 README 家族表与 oneNat 拓扑图 + `docs/RELEASING.md` §0 版本表 + `docs/ARCHITECTURE.md` 端口清单（3085）。
- 测试：`test/engines.test.mjs` 断言更新为 7 引擎；`test/cli.test.mjs` engines 输出断言含 opencode/antigravity。

## 0.4.7 — 2026-12-23

- 修复 Linux 下 `agent-web-service setup` / 一键安装脚本在 root SSH、无用户 systemd 会话（如容器）环境报 `Failed to connect to bus: No medium found` 而安装失败的问题：新增三级回落——systemd 用户服务不可用时自动改用系统级 systemd 服务（root + 系统 systemd 在运行时），两者均不可用（容器）时回落为 nohup 后台常驻进程并写入 `~/.agent-web-service/hub.pid`；`--uninstall` 同步清理三种形态。

## 0.4.5 — 2026-12-22

- 修复 macOS 重复运行 `agent-web-service setup` / 一键安装脚本升级时 `launchctl bootout` 异步卸载尚未完成就执行 `launchctl bootstrap` 触发 `Bootstrap failed: 5: Input/output error` 的竞态问题（增加等待卸载完成、XML 转义、`enable` 与退避重试）。

## 0.4.4 — 2026-12-22

- 明确两层能力定位（不绑定 oneNat 开箱即用）：
  - `setup` 与 `scripts/install.sh` 默认直接安装并启动本地 Web Service API，输出各引擎的 `http://127.0.0.1:<port>/api/v1` 地址、`/docs` 接口文档与快速 `curl` 示例，不再在安装时强制拦截询问 oneNat 绑定；需要一步绑定公网可显式传 `--login`。
  - 本地控制台（`http://127.0.0.1:3079`）与 `agent-web-service status` 将「本地 Web Service API 应用列表（含文档与密钥入口）」置顶，oneNat 公网映射作为可选卡片/区块展示。
  - 中英文 `README.md` / `README.en.md` 按「功能一：本地 Web Service API（无需 oneNat）」与「功能二（可选）：绑定 oneNat 映射到外网」重排。

## 0.4.2 — 2026-12-22

- 升级一键在线安装脚本 `scripts/install.sh`（参考 OpenClaw 体验）：支持无 Node.js 环境自动安装用户级 Node.js LTS（免 `sudo`）、自动回落 `~/.local` 前缀与干净缓存避免权限报错、`curl ... | bash` 管道下自动接管 `/dev/tty` 引导交互式 1 次绑定 oneNat。
- 重写中英文 `README.md` / `README.en.md`，聚焦一键安装、30 秒上手与单隧道多应用架构（并补齐 6 引擎完整清单）。

## 0.4.1 — 2026-12-22

- 修复 `agent-web-service login`（含热绑定与离线预绑定）在轮询 oneNat `/api/device/token` 时兼容服务端返回的 `status: "authorization_pending"` 与 `"slow_down"`（线上 `natpass.yikaihui.com` 实测发现并回归单测覆盖）。

## 0.4.0 — 2026-12-22

- **统一节点 Hub 守护进程 + 单 oneNat 隧道多应用端口映射**：
  - 新增 `lib/hub.mjs`、`lib/hub-relay.mjs`、`lib/hub-cli.mjs`、`lib/onenat-tunnel.mjs`：单进程托管本机全部已启用的 CLI 引擎（ZCode / Claude Code / Codex / PI / OpenCode 及未来扩展；DSH 插件保持独立隧道），全机只需执行 **1 次** `agent-web-service login`、占用 **1 条** oneNat 隧道，每个应用自动占 1 个端口映射并关联 oneNat 管理员维护的公共应用模板、各自独立持有 `Mapping.Auth` 密钥。
  - 新增极简命令：`agent-web-service setup`（单后台服务 `launchd`/`systemd` + 交互式一键绑定引导）、`login` / `logout`、`status`（隧道与全应用公网入口总览）、`scan`（新装 CLI 后一键热同步，无需重登）、`enable/disable <engine>`、`hub`（本地管理台 `http://127.0.0.1:3079`）。
  - 简化 `scripts/install.sh` 为单一 Hub 后台服务安装器，并自动停用旧版逐引擎常驻服务。
  - 共享模块 `packages/onenat-relay/src/{relay,tunnel}.mjs` 支持 `ONENAT_RELAY_MANAGED_BY=hub` 防重复隧道与多映射热同步，已同步分发到全部 5 个 CLI 插件包。

## 0.3.0 — 2026-12-17

- **纳入第六个引擎 `opencode`（opencode CLI）**：新建 `opencode-cli-web-service@0.1.0` 并入——`packages/opencode-cli-web-service`（workspace 成员 + 伞包依赖精确 0.1.0；npm 名用 `opencode-cli-web-service`，因 `opencode-web-service` 已被第三方占用；GitHub 仓名仍为 `toddpan/opencode-web-service`）。opencode 宿主能力（对 1.19.6 实测）：`opencode serve`（HTTP + SSE）经 `OpencodeEngine` 适配；权限预设如实映射内置 agent（plan|read-only → plan，其余 → build，不放宽/收紧宿主权限）；systemPrompt 经旧版 message 端点 per-message `system` 逐轮携带；goal 501 降级（宿主无目标运行时）；压缩/计划模式/中断/会话级模型与 variant 原生。契约 **113/113**、单测 154/154；独立仓库初始提交 d2eadad。
- `lib/engines.mjs` 引擎表增至 6 个（opencode：端口 3084、数据目录 `~/.opencode/opencode-web-service`、`opencode-onenat`）；一键安装脚本 `--engine` 支持 opencode（`auto` 探测 `opencode` CLI 或 `~/.opencode/bin/opencode`）；`scripts/test-all.mjs`、`scripts/check-sync.mjs`（补齐 pi 的既有缺口）、中英 README 包表/数据目录同步。

## 0.2.0 — 2026-12-17

- **纳入第五个引擎 `pi`（PI）**：`pi-web-service@0.4.0` 完成家族接口同步（契约 113/113、单测 168/168）后并入——`packages/pi-web-service`（workspace 成员 + 伞包依赖精确 0.4.0）。PI 宿主能力：会话级 systemPrompt 以「期望状态 + agent_settled 后重启子进程携带 `--append-system-prompt`」原生生效；goal/plan/compact 部分降级（如实）；宿主私有路由（WorkBuddy 节点接入、旧版 `/onenat/*` 双轨）保留。
- `lib/engines.mjs` 引擎表增至 5 个（pi：端口 3091、数据目录 `~/.pi/pi-web-service`、`pi-onenat`）；一键安装脚本 `--engine` 支持 pi（`auto` 探测 `pi` CLI）；中英 README 包表/数据目录同步。
- 修复 codex `PUT /api-keys/port` 的 501 文案缺 "/systemd"（四方逐字对齐）。

## 0.1.1 — 2026-12-17

- **新增家族在线一键安装脚本 `scripts/install.sh`**（随 npm 包分发）：
  `curl -fsSL "$(npm view agent-web-service dist.tarball)" | tar -xzO package/scripts/install.sh | bash -s --`
  自动探测本机 agent CLI（zcode / claude / codex）→ 全局安装伞包与对应插件 → 委托各插件自带安装器完成配置生成与常驻注册（macOS launchd / Linux systemd 用户单元）→ 健康检查汇总。支持 `--engine`、`--port`、`--remote`、`--reset-key`、`--plugin-version`、`--skip-umbrella`、`--uninstall`、`--dry-run`；脚本自身不依赖存放路径（curl 管道安全）。
- README（中/英）快速开始补充一键安装与逐插件安装方式。

本文件是 **伞包 `agent-web-service`** 的变更记录。各插件包的变更见各自仓库/包内的
CHANGELOG.md（`packages/<包>/CHANGELOG.md`）。

## 0.1.0 — 2026-12-16

首个版本：把 `*-web-service` 插件家族合成为统一项目（monorepo）。

纳入的包与版本：

- `zcode-web-service@0.4.0`（ZCode → HTTP+SSE，MIT）
- `claude-code-web-service@0.3.0`（Claude Code → HTTP+SSE，MIT）
- `codex-web-service@0.1.0`（Codex → HTTP+SSE，MIT；仓库开发中，合并项目内暂为占位目录，
  待导入后以 `scripts/import-plugins.mjs` 替换）
- `dsh-web-service@0.10.4`（DSH 插件形态的契约基准插件，BSD-3-Clause；随包原样并入，
  不是 workspace 成员）
- `web-service-contract@0.1.1`（接口契约一致性套件：routes.json 101 条、
  openapi-responses 98 操作、14 suite / 113 项检查）
- `web-service-shared@0.1.0`、`onenat-relay@0.1.0`（宿主无关共享模块，字节相同分发）

新增：

- 统一启动器 CLI `agent-web-service`（engines / start / status / onenat / contract /
  check / sync / version / help）。
- 开发脚本：`import-plugins` / `test-all` / `contract-all` / `sync-all` / `check-sync`。
- 溯源文件 `docs/PROVENANCE.md`（每个包的来源仓库、HEAD、导入模式与时间）。
- 文档：README（中/英）、`docs/ARCHITECTURE.md`（架构与扩展指南）、
  `docs/RELEASING.md`（单插件与合并项目发版步骤）、`docs/INTERFACE-CONTRACT.md`
  （家族接口契约 v1，随伞包发布）。
- CI：GitHub Actions（Node 20/22/24 矩阵，全部离线）。
