# 架构（ARCHITECTURE）

本文说明合并项目（monorepo）的布局、请求的数据流、「vendoring + 漂移校验」与
「契约驱动」两个模型、独立仓库与合并项目的关系，以及新增宿主插件的检查清单。
家族接口的规范性定义见 `docs/INTERFACE-CONTRACT.md`（本文件不重复其内容）。

## 1. monorepo 布局

```text
agent-web-service/
├── package.json                # 伞包：bin=启动器；dependencies 精确锁定三个 CLI 型插件版本
├── bin/  lib/                  # 统一启动器（bin 是薄壳，lib/engines.mjs 是数据驱动的引擎表）
├── scripts/                    # 导入 / 分发 / 校验 / 测试编排（见 §2）
├── test/                       # 伞包自己的测试（不放进契约包目录）
├── packages/
│   ├── zcode-web-service/      # CLI 型插件（workspace 成员 + 伞包依赖）
│   ├── claude-code-web-service/# CLI 型插件（同上）
│   ├── codex-web-service/      # CLI 型插件（占位，待导入）
│   ├── dsh-web-service/        # DSH 插件形态（原样并入，不是 workspace 成员，见 §3）
│   ├── web-service-shared/     # 共享模块：单一事实来源（workspace 成员，不发布）
│   ├── onenat-relay/           # 共享模块：oneNat 中继（同上）
│   └── web-service-contract/   # 契约一致性套件（workspace 成员，不发布）
└── docs/                       # 契约、架构、发版、溯源
```

两类包的分工：

- **workspace 成员**（6 个）：伞包 `npm install` 时被软链进 `node_modules/`，在本地
  一起跑测试与契约。三个 CLI 型插件同时是伞包的 `dependencies`（**精确版本**，不用
  `^`——契约保证的是「一起测过的这一组版本」，启动器又依赖各包的入口路径）。
- **并入的第三方包**（dsh-web-service）：原样拷贝进 `packages/`，自带自己的
  package.json / LICENSE，随包文件清单发布时整体带走。

## 2. 请求的数据流（CLI 型插件）

```text
HTTP 客户端
   │  GET/POST http://127.0.0.1:<port>/api/v1/…
   ▼
server/service.mjs（进程薄壳：CLI 参数 → 配置装载 → 日志落盘 → 信号处理）
   ▼
server/app.mjs  createApp()（路由构造 + createServer，不 listen 不预热）
   ├─ server/http.mjs          HttpRouter：路径匹配、鉴权（apiKeys）、CORS、JSON 信封
   ├─ server/routes/*.mjs      各资源路由（sessions / models / files / skills / questions…）
   ├─ server/shared/           ← vendored：会话级 systemPrompt、/model-config、relay-keys
   ├─ server/onenat-relay/     ← vendored：oneNat 设备码绑定、受管隧道、管理面路由、设置页
   ▼
server/engine.mjs（把路由层调用翻译成宿主 CLI 的协议：spawn 子进程、事件流折叠、问答桥）
   ▼
agent CLI（zcode app-server / claude -p / codex …，由各宿主提供）
```

- SSE 流式（`prompt-stream`、`/v1/chat/completions` 的 `stream:true`）走同一条路由 →
  引擎事件流，事件形状对齐 dsh 基准（契约 3.x / 4.x）。
- 测试路径：路由层不依赖真实 CLI——`test/harness.mjs` 注入 `FakeEngine`（契约 4.2/4.3），
  随机端口 + 临时数据目录，契约 126 项检查因此可以离线跑。

共享模块与契约的位置：

- **共享模块**活在 `packages/web-service-shared/src` 与 `packages/onenat-relay/src`
  （单一事实来源），由 `scripts/sync-shared.mjs` 分发进各插件的 `server/shared/`、
  `server/onenat-relay/`。
- **契约**活在 `packages/web-service-contract`（`contract/routes.json`、
  `contract/openapi-responses.json`、`suites/*.check.mjs`、`run.mjs`），由
  `scripts/sync-contract.mjs` 快照进各插件的 `test/contract/`（自包含，含自己的
  `vendor/run.test.mjs`，可被 `node --test` 发现）。

## 3. 为什么 dsh-web-service 不是 workspace 成员

`dsh-web-service` 是装进 DSH（DeepSeek Harness）宿主的**插件**：

- 它声明 `@deepseek-ai/*` 的 peerDependencies 与自身 dependencies，安装需要 DSH 宿主
  环境；列进 workspaces 会让根目录 `npm install` 试图解析并安装这些依赖，把伞包的
  「零外部依赖、离线可装」破坏掉。
- 它的测试体系（pnpm、TS 源码 `src/`、编译产物 `lib/`）与 CLI 型插件的
  `node --test` 契约不同，`npm test` 全仓跑测时也不应触碰它。
- 它的角色是**契约基准**（routes.json / openapi 的 source 就是
  `dsh-web-service@0.10.4`），以「原样并入 + PROVENANCE 溯源」的方式进合并项目
  （`git archive HEAD`，只取已提交内容）。
- 安装方式照旧走 DSH：`dsh plugin --profile web add …/dsh-web-service.tgz`，
  详见包内 `README.md` / `INSTALL.md`。启动器 `start/onenat` 遇到 `--engine dsh`
  会给出明确提示并以非零码退出。

## 4. 模型一：vendoring + 漂移校验

共享代码不发包，而是**字节相同地拷贝**进各插件（vendoring），再用脚本保证不漂移：

```text
packages/web-service-shared/src ──sync-shared.mjs──▶ <插件>/server/shared/
packages/onenat-relay/src       ──sync-shared.mjs──▶ <插件>/server/onenat-relay/
packages/web-service-contract   ──sync-contract.mjs─▶ <插件>/test/contract/（快照带来源头注释）
```

- 改共享代码**只改** `packages/*/src`，然后 `npm run sync` 重新分发；
  `npm run check`（`scripts/check-sync.mjs`）做两件事：
  1. `sync-shared.mjs --check`：逐文件字节比对（任何手改 vendored 拷贝都会被列出）；
  2. 契约快照漂移：把契约包重新快照到临时目录，与各插件 `test/contract/` 逐文件比对
     （文件集合或任何字节不同即漂移）。
- 任一漂移 → 退出码 1 并逐项列出；CI 与 `npm test` 前都应先过 `npm run check`。

## 5. 模型二：契约驱动

家族一致性不靠口头约定，靠三份可执行的数据：

- `contract/routes.json`：**101 条基准路由**（dsh-web-service@0.10.4 权威表；
  `class: core|degraded` 区分「必须同语义」与「路由必须在、不支持时返回文档化形状」）；
  `meta.allowedExtra` 列出允许的家族附加路由。
- `contract/openapi-responses.json`：**98 个操作**在 `GET /openapi.json` 里必须声明的
  响应码集合（逐条相等）；`meta.hostSpecific`（6 条）显式声明允许宿主差异的操作
  （如 `PUT /models/default`、app-registration、goal 写面）。
- `suites/*.check.mjs`：**14 个 suite / 126 项检查**，形状契约的逐条断言；同一份代码
  既能被 `run.mjs`（跨包运行器）执行，也能被快照后的 `vendor/run.test.mjs`
  （`node --test`）执行。

运行入口：

- 伞包：`npm run test:contract`（= `scripts/contract-all.mjs`，对每个带
  `test/contract/run.mjs` 的包跑 `node test/contract/run.mjs --target .`）；
- 启动器：`agent-web-service contract`；
- 单包复验：插件目录内 `node test/contract/run.mjs --target .`。

## 6. 独立仓库与合并项目的关系

- 每个插件包仍有自己的独立仓库（zcode `toddpan/zcode-web-service`、claude-code
  `toddpan/claude-code-web-service`、codex `toddpan/codex-web-service`、dsh
  `toddpan/dsh-webapi`），**当前仍从独立仓库发布到 npm**。
- 合并项目是家族的**统一视图与后续开发的主场**：契约、共享模块、启动器、文档、
  CI 都在这里演进；插件代码以导入为界，不在这里直接手改（避免与独立仓库分叉）。
- 发布路径与版本对应关系见 `docs/RELEASING.md`；「合并项目的内容 = 各独立仓库已发布
  提交」由 `docs/PROVENANCE.md`（导入时自动记录来源仓库、HEAD、模式、dirty、时间）
  与 `scripts/import-plugins.mjs` 的幂等导入保证。

## 7. 新增宿主插件检查清单（对照契约第 4/5 节逐条）

新增 `foo-web-service` 时，逐条完成后再注册进家族：

1. **程序化入口**（契约 4.1）：
   - [ ] `server/app.mjs` 导出 `createApp({cfg,dataDir,engine,keyStore,log,deps})`、
         `DEFAULT_CONFIG`、`SERVICE_VERSION`（版本以 package.json 为单一事实来源）；
   - [ ] `server/service.mjs` 是进程薄壳：`--config/--port/--data-dir`，
         `--port 0` 随机端口，SIGTERM 优雅退出码 0，启动日志含 `listening` 与 data dir；
   - [ ] 默认端口不与家族冲突（3081 zcode / 3082 claude-code / 3083 codex / 3084 opencode / 3085 antigravity / 3091 pi / dsh 由宿主管理）。
2. **测试夹具**（契约 4.2/4.3）：
   - [ ] `test/fake-engine.mjs`：`FakeEngine` 实现路由层实际调用的全部引擎方法，
         事件形状与真实引擎一致，暴露 `fake.calls` / `fake.queuePrompt`；
   - [ ] `test/harness.mjs`：导出 `startHarness()`，返回契约 4.3 的
         `{base,cfg,dataDir,engine,keyStore,app,call,sse,adminHeaders,close}`；
         随机端口、临时数据目录、真实 CLI 路径替换为不存在路径；
   - [ ] `test/fake-onenat.mjs`：实现 onenat-relay 的宿主适配接口（契约 3.7/5.1）。
3. **oneNat 接线**（契约 5.2）：
   - [ ] `server/onenat-cli.mjs` 是 `<engine>-onenat` 终端 CLI（login/status/logout/logs）；
   - [ ] app.mjs 构造真实 `OnenatRelay`（状态存 `<dataDir>/onenat-relay/`，密钥经
         relay-keys 适配器），并提供 `deps.onenatRelay`/`deps.onenatFactory` 测试接缝；
   - [ ] `PUT /api-keys/port` 三兄弟统一口径（契约 5.3）。
4. **npm scripts**（契约 4.4）：
   - [ ] `"test": "node --test"`（无参自动发现，测试文件 `*.test.mjs`）；
   - [ ] `"test:contract": "node test/contract/run.mjs --target ."`。
5. **契约达成**：
   - [ ] `node test/contract/run.mjs --target .` 126/126（允许的宿主差异只走
         openapi-responses 的 hostSpecific 声明）；
   - [ ] README 写明与基准的「语义差异」逐条。
6. **注册进合并项目**：
   - [ ] 独立仓库建成后，`node scripts/import-plugins.mjs foo-web-service=<仓库路径>` 导入；
   - [ ] 根 `package.json`：workspaces 列表 + dependencies 精确版本；
   - [ ] `lib/engines.mjs`：引擎表加一行（id/pkg/host/home/defaultPort/onenatCli/detect）；
   - [ ] `scripts/sync-shared.mjs` 与 `sync-all.mjs`/`check-sync.mjs`/`test-all.mjs`
         的默认包列表加上 `foo-web-service`；
   - [ ] `npm install && npm run sync && npm run check && npm test`（126/126、全绿）；
   - [ ] README（中/英）包一览表加行；`docs/RELEASING.md` 版本对应表加行。
