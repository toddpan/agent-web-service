# agent-web-service

<p align="center">
  <a href="https://github.com/toddpan/agent-web-service/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/toddpan/agent-web-service/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
  <a href="https://www.npmjs.com/package/agent-web-service"><img src="https://img.shields.io/npm/v/agent-web-service?style=flat-square&label=npm" alt="npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen?style=flat-square" alt="Node.js >= 18"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
</p>

把你本机或服务器上的 CLI AI Agent（**PI / Claude Code / Codex / OpenCode / ZCode**）变成**同一套标准 HTTP + SSE Web Service API**。

它提供两层独立能力：

1. **本地 / 内网 Web Service API（核心功能，不绑定 oneNat 也能直接用）**：
   - 安装后自动探测本机已装的 CLI，并在统一后台服务下为每个引擎启动标准 REST + SSE API（101 条基准路由、OpenAI 兼容 `/api/v1/chat/completions`、自带 `/api/v1/docs` 接口文档与 API Key 管理）；
   - **零账号、零外部依赖，装完即可直接调用本地 API**。
2. **外网映射（可选功能 · `oneNat`）**：
   - 如果需要从外网访问这些 API（或接入 [CrewMate / WorkBuddy](https://crewmate.yikaihui.com) 等远程工作台），按需运行 **1 次** `agent-web-service login`；
   - 全机仅占 **1 条 oneNat 隧道**，每个启用应用自动分配 1 个独立 HTTPS 端口映射与独立密钥；以后本机新装了其他 CLI，运行 `agent-web-service scan` 即可热同步到同一条隧道，**不用重新登录**。

> [English](README.en.md) · [接口契约](docs/INTERFACE-CONTRACT.md) · [架构设计](docs/ARCHITECTURE.md) · [更新日志](CHANGELOG.md)

---

## 一键安装

支持 **macOS / Linux / WSL2**。缺少 Node.js >= 18 时自动安装用户级运行时（免 `sudo`），装完自动探测本机 CLI 并启动本地 Web Service API：

```bash
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash
```

国内/备用加速链接（jsDelivr CDN）或已有 Node.js >= 18 直接用 npm 安装：

```bash
# 备用一键链接（jsDelivr CDN）
curl -fsSL https://cdn.jsdelivr.net/npm/agent-web-service@latest/scripts/install.sh | bash

# 已有 Node.js >= 18
npm install -g agent-web-service@latest
agent-web-service setup
```

<details>
<summary>常用安装参数（指定引擎 / 顺便绑定 oneNat / 国内 npm 镜像 / 卸载）</summary>

```bash
# 只启用指定引擎（逗号分隔）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --engine claude-code,codex,pi,antigravity

# 安装同时顺便绑定 oneNat（把本地 API 映射到外网）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --login

# 指定国内 npm 镜像
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --registry https://registry.npmmirror.com

# 仅预览计划，不做修改
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --dry-run

# 停止并移除后台服务（配置与数据保留在 ~/.agent-web-service）
curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --uninstall
```

</details>

---

## 功能一：直接作为本地 Web Service API 使用（无需 oneNat）

安装完成后，每个已检测到的 CLI 应用都已监听在各自本地端口。数据面默认开启鉴权，**首次调用前先取一个 API Key**（Key 明文保存在各引擎数据目录的 `api-keys.json`，取首个 `status:active` 的 `plaintext`；全新安装没有 `config.json`，不要读它的 `apiKeys` 字段）：

```bash
# 1. 查看所有已启动应用的本地 API 地址与端口
agent-web-service status

# 2. 取首个可用 API Key（以 Claude Code 为例；其他引擎把目录换成各自数据目录即可）
KEY=$(python3 -c "import json,os; ks=[k for k in json.load(open(os.path.expanduser('~/.claude/claude-code-web-service/api-keys.json')))['keys'] if k.get('status')=='active' and k.get('plaintext')]; print(ks[0]['plaintext'] if ks else '')")

# 3. 健康检查（以 Claude Code 默认端口 3082 为例）
curl http://127.0.0.1:3082/api/v1/healthz

# 4. 带 Key 用 OpenAI 兼容接口发起一次对话（流式 SSE 或非流式均可）
curl -X POST http://127.0.0.1:3082/api/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好，简要介绍一下当前目录"}]}'
```

> 找不到 Key 或想新建/轮换 Key：打开对应引擎的 **API Key 管理页**（`http://127.0.0.1:<端口>/api/v1/settings/api-keys`，仅本机可打开）一键创建并复制；Key 文件位置也列在页面与 `agent-web-service status` 输出中。

- **在线接口文档**：`http://127.0.0.1:<端口>/api/v1/docs`（完整 101 条路由与 OpenAPI Spec `/api/v1/openapi.json`）
- **API Key 管理页**：`http://127.0.0.1:<端口>/api/v1/settings/api-keys`（按需开启鉴权、创建/轮换 Key）
- **本地统一控制台**：[`http://127.0.0.1:3079`](http://127.0.0.1:3079)（一屏管理全部应用的启停、文档入口与扫描新 CLI；Hub 管理 API 同样仅回环可达，非本机 403）

常用本地管理命令：

```bash
agent-web-service status            # 查看各应用本地 API 地址与运行状态
agent-web-service scan              # 本机新装了 codex / opencode / pi / agy 后一键发现并启动
agent-web-service enable codex      # 启用某个应用的 Web Service
agent-web-service disable zcode     # 停用某个应用的 Web Service
agent-web-service start --engine pi # 临时在前台单独运行某一个引擎
```

### 部署形态与安全边界（统一 Hub）

- `agent-web-service setup` 只注册**一个**后台服务：macOS launchd `com.agent-web-service.hub`，Linux systemd `agent-web-service.service`（无用户/系统 systemd 时回落 nohup 常驻进程）。旧文档里的单引擎 launchd label（如 `com.pi.webservice`、`com.codex.webservice`、`com.antigravity.webservice`）**仅在旧版单引擎部署下存在**，Hub 部署下查不到属正常，排障一律先查 Hub。
- 各引擎数据目录（如 `~/.pi/pi-web-service/`）下的 `config.json` 是**懒创建**文件：服务启动只读取、不写入，首次写配置（改端口/开关远程等）时才生成，**全新安装不存在**——不要把它当作必存在的文件去读（尤其不要读它的 `apiKeys` 字段取 Key，Key 明文在 `api-keys.json`）。
- 管理面（各引擎 `/api-keys*`、`/settings/api-keys`、`/model-config/*`、`/onenat-relay/*`）安全模型：**跨源请求一律 403**；管理令牌一律比对各引擎数据目录 `admin-token` 文件值（48 hex，惰性生成），令牌错误 401（`ADMIN_UNAUTHORIZED`）、失败累计触发 429（`RATE_LIMITED`）。**pi / zcode 的管理令牌对所有请求（含回环）强制校验**（对齐 dsh 安全模型：回环限制是必要非充分防线——本机其他用户/进程、SSRF 类链条、反代穿透都可触达回环）；其余引擎回环免令牌，非回环请求需 `adminRemoteAccess:true` + `X-Admin-Token`。pi 引擎进一步收紧为**仅本机**（`adminRemoteAccess` 一律忽略，非回环直接 403）。Hub 自身管理 API（`127.0.0.1:3079`）同样仅回环可达。

---

## 功能二（可选）：绑定 oneNat，把本地 API 映射到外网

如果你需要从其他设备/外网访问这些 API，或把本机应用接入 WorkBuddy / CrewMate，只需额外执行 **1 条命令**：

```bash
# 全机仅需登录 1 次（浏览器确认后，本机所有启用应用全部映射到同一条隧道）
agent-web-service login
```

绑定后：

```text
一台机器（1 个后台服务 + 1 条 oneNat 隧道）
 ├── :3082  Claude Code  ──▶ https://cc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 Claude Code
 ├── :3083  Codex        ──▶ https://cdx-xxxx.natpass.yikaihui.com/api/v1  ──▶ 公共模板 Codex
 ├── :3091  PI           ──▶ https://pi-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 PI
 ├── :3084  OpenCode     ──▶ https://oc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 OpenCode
 ├── :3085  Antigravity  ──▶ https://ag-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 Antigravity
 └── :3081  ZCode        ──▶ https://zc-xxxx.natpass.yikaihui.com/api/v1   ──▶ 公共模板 ZCode
```

- **1 条隧道多端口映射**：不会每加一个应用就多登一次或多占一条隧道；
- **独立密钥与公共模板**：每个应用自动托管独立 API Key 并加密保存在各自映射的 `Mapping.Auth` 中；oneNat 侧复用管理员维护的公共应用模板，零重复建应用；
- **热同步免重登**：之后通过 `agent-web-service scan` / `enable` / `disable` 增减应用，自动热推送更新外网映射；
- **随时解绑**：运行 `agent-web-service logout` 即可关闭公网映射并吊销托管密钥（不影响本地 API 继续使用）。
- *(DSH 插件保持在 DSH 宿主内使用独立 oneNat 隧道，同样复用公共 DSH 模板。)*

---

## 支持的应用与默认端口

| 引擎 ID | 应用 | 本地默认 API 地址 | 数据目录 | npm 包（版本） | 说明 |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | **Claude Code** | `http://127.0.0.1:3082/api/v1` | `~/.claude/claude-code-web-service` | `claude-code-web-service` (`0.3.0`) | 封装 `claude` CLI；支持会话真重命名、默认模型与 USD 成本统计 |
| `codex` | **Codex** | `http://127.0.0.1:3083/api/v1` | `~/.codex/codex-web-service` | `codex-web-service` (`0.1.0`) | 封装 OpenAI `codex app-server` CLI |
| `pi` | **PI** | `http://127.0.0.1:3091/api/v1` | `~/.pi/pi-web-service` | `pi-web-service` (`0.4.1`) | 封装 `pi --mode rpc`；原生支持会话级 `systemPrompt` |
| `opencode` | **OpenCode** | `http://127.0.0.1:3084/api/v1` | `~/.opencode/opencode-web-service` | `opencode-cli-web-service` (`0.1.0`) | 封装 `opencode serve`（HTTP + SSE）；原生支持压缩、计划模式与中断 |
| `antigravity` | **Antigravity** | `http://127.0.0.1:3085/api/v1` | `~/.antigravity/antigravity-web-service` | `antigravity-web-service` (`0.1.0`) | 封装 Google **agy** CLI（stream-json 无头多轮）；默认自动批准工具权限（可配 `skipPermissions:false`） |
| `zcode` | **ZCode** | `http://127.0.0.1:3081/api/v1` | `~/.zcode/zcode-web-service` | `zcode-web-service` (`0.4.0`) | 封装 ZCode CLI / macOS App；原生支持 goal / plan / compact |
| `dsh` | **DSH** | DSH 宿主管理（默认 `3080`） | DSH 宿主管理 | `dsh-web-service` (`0.10.4`) | **契约基准插件**（BSD-3-Clause），装入 DSH 宿主运行（见 `packages/dsh-web-service/INSTALL.md`） |

所有 CLI 引擎通过 **14 suite / 113 项**家族统一契约检查（`packages/web-service-contract`）保证接口一致。
> 口径说明：**113 项**是家族统一契约套件（`packages/web-service-contract`，跨插件同表逐条校验）的检查项数；各引擎插件 `npm test` 的总数 = 113 项契约检查 + 该插件自有单元测试数，两者口径不同、不矛盾（例：pi 包 `npm test` 共 177 项 = 113 项家族契约 + 本包自有单测，见 `packages/pi-web-service/README.md` 的口径换算）。

---

## 仓库结构与开发

```text
agent-web-service/
├── bin/agent-web-service.mjs      # 统一 CLI（setup / status / scan / enable / disable / login / logout / hub / start）
├── lib/
│   ├── engines.mjs                # 数据驱动引擎表（CLI 探测、端口、appKey、数据目录）
│   ├── hub.mjs                    # 统一 Hub 守护进程 + 本地控制台 (127.0.0.1:3079)
│   ├── hub-relay.mjs              # 可选：节点级单隧道多映射 oneNat 中继
│   ├── hub-cli.mjs                # setup / status / scan / login / logout 命令实现
│   └── onenat-tunnel.mjs          # 可选：受管 onenat-client 进程管理器
├── scripts/
│   ├── install.sh                 # 一键在线安装脚本（自动补齐 Node + 单后台服务）
│   ├── sync-shared.mjs / sync-contract.mjs / check-sync.mjs
│   └── test-all.mjs / contract-all.mjs
├── packages/                      # 7 个引擎插件 + 共享模块 + 契约套件
├── test/                          # 伞包与 Hub 单元测试
└── docs/                          # INTERFACE-CONTRACT / ARCHITECTURE / RELEASING / PROVENANCE
```

```bash
npm install            # 安装 workspace 软链（零外部运行时依赖）
npm test               # 全仓单测
npm run test:contract  # 每个 CLI 插件 113 项家族统一契约验收（插件 npm test 总数 = 113 契约 + 自有单测）
npm run sync           # 重新分发共享模块与契约快照
npm run check          # 共享模块 + 契约快照零漂移校验
```

新增引擎插件见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，发版流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## License

伞包与 `zcode` / `claude-code` / `codex` / `pi` / `opencode` / `antigravity` 插件采用 **MIT** 协议（见 [LICENSE](LICENSE)）；`packages/dsh-web-service` 保留其 **BSD-3-Clause** 协议。
