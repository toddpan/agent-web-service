# 发版（RELEASING）

本文描述两级发版：**单插件**（在各自独立仓库）与**合并项目/伞包**（agent-web-service）。
红线：所有 git 提交、打 tag、GitHub Release、`npm publish` 都由发布者本人执行；
脚本与文档只定义步骤，不代跑。

## 0. 版本对应关系（伞包 ↔ 家族成员）

| 伞包版本 | zcode-web-service | claude-code-web-service | codex-web-service | opencode-cli-web-service | antigravity-web-service | dsh-web-service（基准） | web-service-contract | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 0.1.0（2026-12-16） | 0.4.0 | 0.3.0 | 0.1.0 | — | — | 0.10.4 | 0.1.1 | 首个合并项目版本 |
| 0.4.8（2026-12-27） | 0.4.0 | 0.3.0 | 0.1.0 | 0.1.0 | 0.1.0 | 0.10.4 | 0.1.1 | 新增 `antigravity-web-service`（agy stream-json 引擎，monorepo 直建） |
| 0.5.0（2027-01-01） | 0.5.0 | 0.4.0 | 0.2.0 | 0.1.1 | 0.1.1 | 0.11.0 | 0.1.1 | fs v2 文件操作接口 + batch upload（`/fs/batch` upload 操作、`/fs/edit|patch|move|copy|rename|stat|tree|archive|head|tail` 等 v2 端点，契约 126 项）；pi/zcode 管理面强制 admin-token（含回环）；CrewMate MCP/SKILL 同步 |
| 0.5.0 追补（2027-01-01） | 0.5.0 | 0.4.0 | 0.2.0 | 0.1.1 | 0.1.1 | **0.11.1** | 0.1.1 | dsh-web-service 0.11.1：移除 `@deepseek-ai/dsh-host-webserver` / `@deepseek-ai/dsh-tools` peer，兼容 DSH 0.4+（不再被插件管理器拦截），伞包其余成员不变 |

规则：

- 伞包 `dependencies` 对三个 CLI 型插件使用**精确版本**（无 `^`）——伞包发布的就是
  「一起测过的这一组版本」；任一家族成员升版 → 伞包至少升 minor/patch 并更新对应表。
- `web-service-shared` / `onenat-relay` 不对外发布（vendoring 进插件），版本只用于
  内部沟通；`web-service-contract` 版本体现在快照头注释里。

## 1. 单插件发版（在独立仓库，如 zcode-web-service）

前置：改动只发生在独立仓库；合并项目侧不动插件代码（后续用导入刷新）。

```bash
cd <独立仓库>

# 1) 契约：113/113（或当前契约版本的全量检查项）
node test/contract/run.mjs --target .          # 期望：总计: pass=113 fail=0

# 2) 单元 + 契约快照（node --test 会把 test/contract/vendor/run.test.mjs 一并跑掉）
npm test                                       # 期望全绿

# 3) 发布内容核对（files 白名单，无多余文件）
npm pack --dry-run

# 4) 版本号与 CHANGELOG
#    - package.json bump（单一事实来源；SERVICE_VERSION 读它）
#    - CHANGELOG.md 增加 vX.Y.Z 条目

# 5) 提交 + tag
git add -A && git commit -m "release vX.Y.Z: <一句话>"
git tag vX.Y.Z && git push origin main --tags

# 6) GitHub Release：正文取 CHANGELOG 里 vX.Y.Z 的条目
#    （dsh-web-service 的发布还要求 release 资产里有 dsh-web-service.tgz，
#      供 `dsh plugin add .../releases/latest/download/dsh-web-service.tgz` 使用）

# 7) 发布
npm publish
```

发布后，家族契约基准如受影响（dsh 升版）或某插件接口变化，需要同步更新
`packages/web-service-contract`（routes.json / openapi-responses.json / suites），
再走下面合并项目侧的验证。

## 2. 合并项目（伞包）发版

前置：本机已 `npm install`（workspace 软链就位）；codex 若仍未导入，其占位包会被
check/test 按「跳过」处理——**正式发版前应先完成 codex 导入**，保证 dependencies
版本真实可解析。

```bash
cd agent-web-service

# 1) 刷新导入（PROVENANCE 重录：来源 HEAD、dirty、导入时间）
node scripts/import-plugins.mjs \
  zcode-web-service=<独立仓库路径> \
  claude-code-web-service=<独立仓库路径> \
  codex-web-service=<独立仓库路径>          # 首次导入 codex；archive 模式见下
node scripts/import-plugins.mjs dsh-web-service=<独立仓库路径> --archive

# 2) 重新分发共享模块与契约快照
npm run sync

# 3) 漂移校验（共享模块 + 契约快照）
npm run check                                  # 期望：校验通过

# 4) 全量测试（根 test/ + 各 workspace 包）
npm test                                       # 期望：全绿，合计 fail=0

# 5) 契约全量（每个已导入 CLI 型插件 113/113）
npm run test:contract

# 6) 版本对齐
#    - 伞包 dependencies 三个精确版本与上表一致
#    - 更新本文 §0 对应表、CHANGELOG.md、README（中/英）包一览表
#    - docs/PROVENANCE.md 已由导入脚本自动更新（核对一遍来源 HEAD 与 dirty 状态）

# 7) 发布内容核对：伞包只带 bin/lib/docs/INTERFACE-CONTRACT.md/README*/CHANGELOG/LICENSE
npm pack --dry-run                             # 不得出现 packages/

# 8) 发布顺序：先三个插件包（若其独立仓库尚未发布对应版本），后伞包
npm publish -w packages/zcode-web-service        # 注意：workspace 包发布以独立仓库为准；
                                                 # 此 -w 形式仅当合并项目内该包已是待发布的
                                                 # 完整内容时使用（当前流程=从独立仓库发布）
npm publish                                      # 最后发伞包 agent-web-service
```

关于 `npm publish -w <包>`：npm 支持从 workspace 根发布某个 workspace 包。本家族的
**当前约定**是插件包一律从独立仓库发布（那里有自己的 tag/Release/CHANGELOG），
合并项目只用 `-w` 的场景是：某次发布决定把插件包的最新内容直接从合并项目发出
（此时必须先完成 §2 的 1–5 步，且 PROVENANCE 显示该包 clean 来源）。伞包本体
`agent-web-service` 从仓库根直接 `npm publish`。

## 3. 发布后核对清单

- [ ] `npm view agent-web-service version` 与 `npm view zcode-web-service version` 等
      与上表一致；
- [ ] 全新机器 `npm i -g agent-web-service && agent-web-service engines` 能列出 4 个引擎；
- [ ] `agent-web-service start --engine <id>` 冒烟可用；
- [ ] GitHub 上 tag/Release 与 CHANGELOG 条目对应；PROVENANCE.md 与已发布版本一致。
