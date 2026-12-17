# Changelog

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
