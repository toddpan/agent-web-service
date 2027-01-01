---
id: task-13
title: '[文件操作API#同步] 同步 POST /fs/batch upload 操作至 CrewMate MCP 与 SKILL'
status: Done
assignee:
created_date: '2027-01-01T11:18:38Z'
updated_date: '2027-01-01T11:37:22Z'
labels:
  - file-api
  - batch-upload
  - mcp
  - skill
dependencies:
  - task-12
priority: high
ordinal: 13000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
在 task-12 完成契约与 7 个插件的 POST /fs/batch upload 支持后，同步更新 CrewMate MCP 工具定义与 SKILL 文档：

1. 在 `/data/panzj/workspace/onenat-workbuddy-web` 仓库：
   - `src/tool-contracts.ts`：`file_manage` 的 `batch` 参数 schema 与分支校验放行 `op: "upload"`，校验 `path`（必填绝对路径）、`content`/`contentBase64` 二选一、`overwrite`/`createDirs`/`dryRun` 可选字段及单条 ≤1MiB / 总量 ≤10MiB 限制。
   - `src/tool-ops.ts`：`batch` 逐条路径授权判界支持 `op === "upload"` 对 `op.path` 做判界并透传至直连节点 `/api/v1/fs/batch`。
   - `skills/workbuddy-mcp/SKILL.md` 与 `skills/onenat-workbuddy/skills/files-resources.md` 更新 `batch` 用法说明（增加 `upload`）。
   - 补齐 `tool-contracts` / `tool-ops` 单测中 `batch upload` 的正反例，跑通 `typecheck`、定向单测与本地 `wbmcp.sh schema workbuddy_file_manage` 自检。
2. 更新 `agent-web-service/CHANGELOG.md` 未发布段说明。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 onenat-workbuddy-web 的 tool-contracts.ts 与 tool-ops.ts 支持 batch upload（含路径判界与参数/体积校验）
- [ ] #2 skills/workbuddy-mcp/SKILL.md 与 files-resources.md 同步更新 batch upload 文档
- [ ] #3 typecheck、定向单测（含新增 batch upload 用例）及本地 wbmcp.sh schema 自检全绿
- [ ] #4 agent-web-service/CHANGELOG.md 补充记录
<!-- AC:END -->

### 2027-01-01T11:26:03Z 派发为任务
task-359eedc1 · mode=chat · 成员=0

### 2027-01-01T11:37:22Z 派发执行（成功）
任务 task-359eedc1 · 结果=成功
现在我来执行实现。首先是 `tool-contracts.ts`：现在处理 `tool-ops.ts`：现在我来添加测试。先检查现有的 batch 测试：Typecheck 绿。跑定向单测：66个测试全部通过。现在进行全量类型检查和 wbmcp.sh schema 自检：自检必须针对新建的构建运行（部署的 3081 已过期）。在本地构建并在临时端口上启动一个全新的实例：自检通过。我来清理 scratch 实例，然后更新变更日志：task-13 已完成实施并全绿。汇总：

## 改动内容

**1. `/data/panzj/workspace/onenat-workbuddy-web` 契约与执行（验收 #1）**
- [src/tool-contracts.ts](../../onenat-workbuddy-web/src/tool-contracts.ts)：`file_manage` 的 `operations` 元素 schema 放行 `op:"upload"`，元素字段 `path`（必填绝对路径）、`content`/`contentBase64`（二选一）、`over
