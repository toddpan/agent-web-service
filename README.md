# agent-web-service

`*-web-service` 插件家族的统一项目：把 agent 宿主（**ZCode / Claude Code / Codex / DSH**）
开放为**同一套 HTTP + SSE REST API**。本仓库（monorepo 伞包）把家族的契约套件、共享模块与
各插件包合成一处，并提供统一启动器 CLI `agent-web-service`。

- 同一份路由表（101 条基准路由）、同一份响应信封与形状契约，逐宿主实现；
- 一致性**可验证**：契约一致性套件对每个 CLI 型插件跑 **14 个 suite / 113 项检查**；
- 共享模块（systemPrompt 存储、model-config 管理面、oneNat 公网中继）在合并项目内单一维护，
  **字节相同**分发到各插件。

> [English](README.en.md)

## 包一览

| 包目录 | 宿主 | 版本 | npm 包 | 独立仓库 | 一句话能力差异 |
| --- | --- | --- | --- | --- | --- |
| `packages/zcode-web-service` | ZCode | 0.4.0 | `zcode-web-service` | `toddpan/zcode-web-service` | goal（目标）/plan/compact 走 ZCode 原生协议**真实现**；APP 任务索引登记（app-registration）ZCode 专有；全局默认模型 `PUT /models/default` 501（协议未暴露）；teamMode 恒不支持 |
| `packages/claude-code-web-service` | Claude Code | 0.3.0 | `claude-code-web-service` | `toddpan/claude-code-web-service` | 会话标题真重命名（`/rename`）；全局默认模型可写（写 `config.defaultModel`）；统计含真实美元成本 `costUsd`；goal/teamMode/app-registration 宿主不支持（501 / 恒 false） |
| `packages/codex-web-service` | Codex | 0.1.0 | `codex-web-service` | `toddpan/codex-web-service` | 把 OpenAI Codex CLI（`codex app-server`）封装为同构 HTTP + SSE API |
| `packages/pi-web-service` | PI | 0.4.0 | `pi-web-service` | `toddpan/pi-web-service` | 把 PI（`pi --mode rpc`）封装为同构 HTTP + SSE API；systemPrompt 以「期望状态 + 重启子进程携带参数」原生生效；另保留 WorkBuddy 节点接入与旧版 `/onenat/*` 双轨 |
| `packages/opencode-cli-web-service` | opencode | 0.1.0 | `opencode-cli-web-service` | `toddpan/opencode-web-service` | 把 opencode CLI（`opencode serve`，HTTP + SSE）封装为同构 HTTP + SSE API；权限预设如实映射内置 agent（plan|read-only → plan，其余 → build）；systemPrompt 经旧版 message 端点 per-message `system` 逐轮携带；goal 501 降级（宿主无目标运行时）；压缩/计划模式/interrupt/会话级模型与 variant 原生 |
| `packages/dsh-web-service` | DSH（DeepSeek Harness） | 0.10.4 | `dsh-web-service` | `toddpan/dsh-webapi` | **契约基准插件**（BSD-3-Clause）；DSH 插件形态，装进 DSH 宿主运行；systemPrompt / teamMode / goal / 全局默认模型均为原生支持 |
| `packages/web-service-shared` | —（共享模块） | 0.1.0 | （不发布） | — | 会话级 systemPrompt 存储与路由、`/model-config` 管理员面、oneNat Relay 密钥适配 |
| `packages/onenat-relay` | —（共享模块） | 0.1.0 | （不发布） | — | oneNat 公网中继：设备码绑定、受管隧道、管理面路由、设置页片段与终端 CLI |
| `packages/web-service-contract` | —（契约套件） | 0.1.1 | （不发布） | — | 以 dsh-web-service@0.10.4 为基准的接口契约一致性套件（113 项检查） |

语义差异的权威来源：各包 README 的「语义差异」章节与 `docs/INTERFACE-CONTRACT.md`；
上表只是速览，不构成契约。

## 快速开始

### 在线一键安装（推荐）

```bash
# 需要 Node ≥18 与 npm。自动探测本机 agent CLI（zcode / claude / codex），
# 全局安装伞包与对应插件，注册常驻服务（macOS launchd / Linux systemd --user），并做健康检查。
curl -fsSL "$(npm view agent-web-service dist.tarball)" | tar -xzO package/scripts/install.sh | bash -s --

# 常用变体：
#   指定引擎（逗号分隔）      … | bash -s -- --engine claude-code
#   全部三个插件               … | bash -s -- --engine all
#   开放局域网（谨慎）         … | bash -s -- --remote
#   只预览不执行               … | bash -s -- --dry-run
#   停止并移除服务（数据保留） … | bash -s -- --uninstall
```

### 手动安装

```bash
# 全局安装伞包（会随依赖装上三个 CLI 型插件）
npm i -g agent-web-service

# 看看本机有哪些引擎可用（agent CLI 是否检测到、默认端口、数据目录）
agent-web-service engines

# 启动某个引擎的 Web 服务（参数原样透传给该包的 server/service.mjs）
agent-web-service start --engine claude-code --port 3082

# 不指定引擎时，自动选第一个检测到 agent CLI 的引擎
agent-web-service start

# 健康检查（读各引擎数据目录 config.json 的端口，GET /healthz）
agent-web-service status

# oneNat 公网中继（设备码登录，交互式；stdio 继承）
agent-web-service onenat zcode login

# 对 packages/ 下每个 CLI 型插件跑契约一致性套件（113 项检查）
agent-web-service contract
```

数据目录与默认端口：zcode → `~/.zcode/zcode-web-service`（3081）、
claude-code → `~/.claude/claude-code-web-service`（3082）、
codex → `~/.codex/codex-web-service`（3083）、
pi → `~/.pi/pi-web-service`（3091）、
opencode → `~/.opencode/opencode-web-service`（3084）、
dsh → 由 DSH 宿主管理（插件形态，不能 `start`，安装方式见
`packages/dsh-web-service/INSTALL.md`）。

## 「接口一致」是怎么验证的

1. **契约套件**：`packages/web-service-contract` 以 dsh-web-service@0.10.4 为基准，逐条校验
   路由表（101 条）、响应信封、形状契约（systemPrompt / teamMode / questions.source /
   model-config / OpenAPI / onenat-relay…），共 **14 suite / 113 项检查**。
   任一插件在本机即可复验：`node test/contract/run.mjs --target .`（插件目录内）。
2. **共享模块字节相同分发**：`packages/web-service-shared/src` 与 `packages/onenat-relay/src`
   由脚本分发到各插件的 `server/shared/`、`server/onenat-relay/`；
   `npm run check` 逐字节比对，任何手改 vendored 拷贝都会被检出。
3. **契约快照漂移校验**：每个插件的 `test/contract/` 是契约包的自包含快照，
   `npm run check` 会重新生成一份并与包内快照逐文件比对。

## 仓库结构

```text
agent-web-service/
├── bin/agent-web-service.mjs      # 统一启动器 CLI（薄壳）
├── lib/engines.mjs                # 引擎表（数据驱动：宿主/包/端口/数据目录/CLI 检测）
├── scripts/
│   ├── import-plugins.mjs         # 从独立仓库导入插件包（worktree / --archive 两种模式）
│   ├── sync-shared.mjs            # 共享模块 → 各插件 server/shared/、server/onenat-relay/（主会话维护）
│   ├── sync-contract.mjs          # 契约包 → 各插件 test/contract/ 快照（主会话维护）
│   ├── sync-all.mjs               # 上面两个分发脚本的一次性入口
│   ├── check-sync.mjs             # 漂移校验（npm run check）
│   ├── test-all.mjs               # 全仓 node --test（npm test）
│   └── contract-all.mjs           # 对每个 CLI 型插件跑契约套件（npm run test:contract）
├── packages/
│   ├── zcode-web-service/         # 从独立仓库导入的插件包（含 vendored 共享模块与契约快照）
│   ├── claude-code-web-service/
│   ├── codex-web-service/         # Codex CLI 插件
│   ├── pi-web-service/            # PI CLI 插件
│   ├── opencode-cli-web-service/  # opencode CLI 插件
│   ├── dsh-web-service/           # 基准插件，原样并入（BSD-3-Clause，非 workspace 成员）
│   ├── web-service-shared/        # 宿主无关共享模块（单一事实来源）
│   ├── onenat-relay/              # oneNat 公网中继共享模块（单一事实来源）
│   └── web-service-contract/      # 契约一致性套件
├── test/                          # 伞包自己的测试（engines 表、CLI、冒烟、脚本、契约包形状）
├── docs/
│   ├── INTERFACE-CONTRACT.md      # 家族接口契约 v1（必读：3.5/4/5 节）
│   ├── ARCHITECTURE.md            # monorepo 布局、数据流、扩展指南
│   ├── RELEASING.md               # 单插件与合并项目的发版步骤
│   ├── PROVENANCE.md              # 各包来源与导入记录（自动生成）
│   └── contract-baseline-2026-12-16.md
├── README.md / README.en.md / CHANGELOG.md / LICENSE
└── .github/workflows/ci.yml       # Node 20/22/24 矩阵（全部离线）
```

## 开发

```bash
npm install          # workspace 软链（零外部依赖，无需联网）
npm test             # node --test：根 test/ + 各 workspace 包
npm run test:contract# 对每个已导入的 CLI 型插件跑 113 项契约检查
npm run sync         # 重新分发共享模块与契约快照到各插件
npm run check        # 漂移校验（共享模块 + 契约快照）
npm run engines      # agent-web-service engines
```

从独立仓库导入/刷新插件包（不改来源仓库，幂等，自动更新 `docs/PROVENANCE.md`）：

```bash
# worktree 模式（已跟踪 + 未跟踪未忽略的文件）
node scripts/import-plugins.mjs zcode-web-service=../DHS-test/plugins/zcode-web-service
# archive 模式（只含 HEAD 已提交内容；dsh 等以发布提交为准的包用这个）
node scripts/import-plugins.mjs dsh-web-service=../DHS-test/dsh-web-service --archive
```

**新增一个宿主插件**（例如 `foo-web-service`）：照 `docs/ARCHITECTURE.md` 的扩展指南走——
实现契约第 4 节的程序化入口（`server/app.mjs` / `test/fake-engine.mjs` / `test/harness.mjs`）、
`server/onenat-cli.mjs`、`npm test = node --test`，然后把它加进根 `package.json` 的
workspaces/dependencies、`lib/engines.mjs` 引擎表与本文档包一览表，跑
`npm run sync && npm run check && npm test` 直到 113/113。

## 与各插件包的关系

本启动器只是**统一入口**，不替代各插件自己的安装方式：launchd 常驻、install.sh、
config.json 字段、skills 目录等仍见各插件包内 README（`packages/<包>/README.md`）。
当前各包仍从各自独立仓库发布到 npm；合并项目是统一视图与后续开发的主场，
发布路径见 `docs/RELEASING.md`。

## License

伞包与 zcode/claude-code/codex 插件：MIT（见 LICENSE）。
`packages/dsh-web-service`：BSD-3-Clause，随包保留其 LICENSE。
