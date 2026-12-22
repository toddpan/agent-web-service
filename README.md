# agent-web-service

<p align="center">
  <a href="https://github.com/toddpan/agent-web-service/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/toddpan/agent-web-service/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
  <a href="https://www.npmjs.com/package/agent-web-service"><img src="https://img.shields.io/npm/v/agent-web-service?style=flat-square&label=npm" alt="npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square" alt="Node.js >= 18"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
</p>

把你本机或服务器上的所有 CLI AI Agent（**PI / Claude Code / Codex / OpenCode / ZCode**）开放为**同一套标准 HTTP + SSE REST API**，并通过 **1 个后台服务 + 1 次 `oneNat` 绑定 + 1 条公网隧道** 全部接入 [WorkBuddy / CrewMate](https://crewmate.yikaihui.com)。

- **安装极简**：1 条命令自动补齐 Node.js、安装伞包与插件、探测本机已装 CLI 并注册**唯一**后台服务（macOS `launchd` / Linux `systemd --user`）；
- **绑定极简**：全机只执行 **1 次** `agent-web-service login`，在 `oneNat` 仅占 **1 条隧道**，每个应用自动占 1 个 HTTPS 端口映射并关联公共应用模板（独立密钥，零重复建应用）；
- **扩展极简**：之后本机新装了 `codex` / `opencode` / `pi` 等任意 CLI，运行 `agent-web-service scan` 自动热同步上线，**永远不用重新登录**；
- **接口一致且可验证**：所有引擎共用 101 条基准路由，经 **14 suite / 113 项**契约测试逐项验收。

> [English](README.en.md) · [接口契约](docs/INTERFACE-CONTRACT.md) · [架构设计](docs/ARCHITECTURE.md) · [更新日志](CHANGELOG.md)

---

## 一键安装

支持 **macOS / Linux / WSL2**，缺少 Node.js >= 18 时自动安装（免 `sudo`），装完自动探测本机 CLI 应用并引导绑定 oneNat：

```bash
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash
```

国内网络或备用镜像（jsDelivr CDN），或直接通过 npm 安装：

```bash
# 备用一键链接（jsDelivr CDN，国内外直连稳定）
curl -fsSL https://cdn.jsdelivr.net/npm/agent-web-service@latest/scripts/install.sh | bash

# 已有 Node.js >= 18（直接装 npm 包 + 一键初始化）
npm install -g agent-web-service@latest
agent-web-service setup
```

<details>
<summary>常用安装参数（指定引擎 / 跳过绑定 / 国内 npm 镜像 / 卸载）</summary>

```bash
# 只启用指定引擎（逗号分隔）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --engine claude-code,codex,pi

# 指定 oneNat 地址与节点名称
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --server https://natpass.yikaihui.com --name MyMac

# 使用国内 npm 镜像并跳过交互式绑定（适合脚本自动化）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --registry https://registry.npmmirror.com --skip-login

# 仅预览计划，不做修改
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --dry-run

# 停止并移除后台服务（配置与数据保留在 ~/.agent-web-service）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --uninstall
```

</details>

---

## 快速上手

安装脚本结束后会直接提示是否绑定 oneNat；如果你跳过了引导，随时可以运行：

```bash
# 1. 绑定 oneNat（全机仅需 1 次，浏览器点一下「确认绑定」即可）
agent-web-service login

# 2. 查看本机隧道状态 + 所有应用的本地端口与公网入口
agent-web-service status

# 3. 以后新装了其他 CLI（如 codex / opencode / pi）？一键扫描并热同步到同一条隧道，无需重登
agent-web-service scan
```

其他常用命令：

```bash
agent-web-service enable codex      # 启用某个应用并热同步到 oneNat
agent-web-service disable zcode     # 停用某个应用并移除其端口映射
agent-web-service logout            # 解绑本机 oneNat 隧道并吊销托管密钥
agent-web-service engines           # 列出所有家族引擎及 CLI 探测详情
```

Hub 运行后还会提供一个**本机管理台**（仅限本机访问）：[`http://127.0.0.1:3079`](http://127.0.0.1:3079)，可在网页里一键绑定 oneNat、启停应用、扫描新 CLI 并复制各应用的公网 API 地址。

---

## 整体架构：单隧道多应用

```text
一台机器（1 次 agent-web-service setup + 1 次 agent-web-service login）
 └── agent-web-service Hub（1 个后台服务，1 条 oneNat 隧道）
      ├── :3082  Claude Code  ──▶ https://cc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 Claude Code
      ├── :3083  Codex        ──▶ https://cdx-xxxx.natpass.yikaihui.com/api/v1  ──▶ 公共模板 Codex
      ├── :3091  PI           ──▶ https://pi-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 PI
      ├── :3084  OpenCode     ──▶ https://oc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 OpenCode
      └── :3081  ZCode        ──▶ https://zc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 ZCode
                                                                                    │
                                                                                    ▼
                                                    CrewMate / WorkBuddy 按「节点 → 应用」直接识别并创建任务

（DSH 插件保持在 DSH 宿主内使用独立 oneNat 隧道，并复用同一个公共 DSH 模板）
```

- **单点状态目录**：`~/.agent-web-service/`（保存唯一的 `config.json`、`relay-seal.key`、`onenat/relay.json` 与 `onenat-client` 二进制）。
- **凭证隔离**：每个运行中的 CLI 引擎拥有各自独立的托管 API Key，加密存在 oneNat 的映射级凭证（`Mapping.Auth`）中；`oneNat` 侧的公共应用模板由管理员统一维护，跨机器与跨用户复用，不会每注册一次多出一个垃圾应用。

---

## 支持的应用与包一览

| 引擎 ID | 应用 | 默认端口 | 本地数据目录 | npm 包（版本） | 说明 |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | **Claude Code** | `3082` | `~/.claude/claude-code-web-service` | `claude-code-web-service` (`0.3.0`) | 封装 `claude` CLI；支持会话真重命名、全局默认模型、真实美元成本统计 |
| `codex` | **Codex** | `3083` | `~/.codex/codex-web-service` | `codex-web-service` (`0.1.0`) | 封装 OpenAI `codex app-server` CLI |
| `pi` | **PI** | `3091` | `~/.pi/pi-web-service` | `pi-web-service` (`0.4.0`) | 封装 `pi --mode rpc`；原生支持会话级 `systemPrompt` |
| `opencode` | **OpenCode** | `3084` | `~/.opencode/opencode-web-service` | `opencode-cli-web-service` (`0.1.0`) | 封装 `opencode serve`（HTTP + SSE）；原生支持压缩、计划模式与中断 |
| `zcode` | **ZCode** | `3081` | `~/.zcode/zcode-web-service` | `zcode-web-service` (`0.4.0`) | 封装 ZCode CLI / macOS App；原生支持 goal / plan / compact |
| `dsh` | **DSH** | 宿主管理 | DSH 宿主管理 | `dsh-web-service` (`0.10.4`) | **契约基准插件**（BSD-3-Clause），装入 DSH 宿主运行并使用独立隧道（见 `packages/dsh-web-service/INSTALL.md`） |

内部共享包（不单独发布）：`packages/web-service-shared`、`packages/onenat-relay`、`packages/web-service-contract`（14 suite / 113 项契约检查）。

---

## 进阶用法与单引擎模式

如果只需要临时在前台调试某一个引擎，或单独运行契约测试：

```bash
agent-web-service start --engine claude-code --port 3082   # 单引擎前台启动
agent-web-service hub --port 3079                          # 前台启动统一 Hub
agent-web-service contract                                 # 对所有 CLI 插件跑 113 项契约测试
```

---

## 仓库结构与开发

```text
agent-web-service/
├── bin/agent-web-service.mjs      # 统一 CLI 入口（setup / login / status / scan / enable / disable / hub）
├── lib/
│   ├── engines.mjs                # 数据驱动引擎表（CLI 探测、端口、appKey、数据目录）
│   ├── hub.mjs                    # 统一 Hub 守护进程 + 本地 Web 控制台 (127.0.0.1:3079)
│   ├── hub-relay.mjs              # 节点级单隧道多映射 oneNat 中继
│   ├── hub-cli.mjs                # setup / login / logout / status / scan 命令实现
│   └── onenat-tunnel.mjs          # 随包分发的受管 onenat-client 进程管理器
├── scripts/
│   ├── install.sh                 # 一键在线安装脚本（自动补齐 Node + 单服务注册 + 引导绑定）
│   ├── sync-shared.mjs            # 共享模块字节相同分发到各 CLI 插件
│   ├── sync-contract.mjs          # 契约快照分发
│   ├── check-sync.mjs             # 漂移校验（npm run check）
│   └── test-all.mjs / contract-all.mjs
├── packages/                      # 6 个引擎插件 + 共享模块 + 契约套件
├── test/                          # 伞包与 Hub 单元测试
└── docs/                          # INTERFACE-CONTRACT / ARCHITECTURE / RELEASING / PROVENANCE
```

```bash
npm install            # 安装 workspace 软链（零外部运行时依赖）
npm test               # 全仓单测
npm run test:contract  # 每个 CLI 插件 113 项契约验收
npm run sync           # 重新分发共享模块与契约快照
npm run check          # 共享模块 + 契约快照零漂移校验
```

新增引擎插件的完整步骤见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，发版流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## License

伞包与 `zcode` / `claude-code` / `codex` / `pi` / `opencode` 插件采用 **MIT** 协议（见 [LICENSE](LICENSE)）；`packages/dsh-web-service` 保留其 **BSD-3-Clause** 协议。
