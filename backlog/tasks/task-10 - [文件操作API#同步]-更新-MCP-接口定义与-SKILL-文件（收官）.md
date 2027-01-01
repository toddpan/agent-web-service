---
id: task-10
title: '[文件操作API#同步] 更新 MCP 接口定义与 SKILL 文件（收官）'
status: Done
assignee:
created_date: '2027-01-01T09:51:15Z'
updated_date: '2027-01-01T10:28:00Z'
labels:
  - file-api
  - mcp
  - skill
dependencies:
  - task-4
  - task-5
  - task-6
  - task-7
  - task-8
  - task-9
  - task-11
priority: high
ordinal: 10000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
全部插件实现并验收后：1) 把新文件操作接口同步进 CrewMate MCP 工具定义（crewmate_file_manage 扩展 action 或新增工具，更新 inputSchema 枚举与参数说明）；2) 更新对应 SKILL.md（crewmate-mcp 技能的工具清单、用法示例、契约版本号）；3) cmmcp.sh schema 输出自检；4) 更新 CHANGELOG。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] AC#1 crewmate_file_manage（workbuddy_file_manage）action 枚举扩展 move/copy/rename/stat/tree/edit/patch/append/write/batch/archive/head/tail，inputSchema 参数与说明同步（tool-contracts.ts + tool-ops.ts）
- [x] AC#2 SKILL 文件更新：skills/workbuddy-mcp/SKILL.md 与 skills/onenat-workbuddy/skills/files-resources.md 工具清单、fs v2 用法示例、契约版本 2027-01-01.1（TOOL_CONTRACT_VERSION 同步）
- [x] AC#3 schema 输出自检通过：本地构建起服 → `wbmcp.sh probe` passed → `wbmcp.sh schema workbuddy_file_manage` 确认 13 个新 action 与 15 个新参数全部随 tools/list 暴露
- [x] AC#4 CHANGELOG.md（agent-web-service 伞包）补 fs v2 同步条目
- [x] AC#5 回归：typecheck 通过；tool-contracts / tool-param-guard / tool-contract-parity / skill-doc-sync / tool-policy / remote-client / tool-ops 定向单测 79+68 全绿（含新增 fs v2 契约正反例用例）
<!-- AC:END -->

### 2027-01-01T10:18:10Z 派发为任务
task-017fe58e · mode=chat · 成员=0

### 2027-01-01T18:55:00Z 收官记录

实现落点（onenat-workbuddy-web 仓库）：
- `src/tool-contracts.ts`：file_manage actionContract 枚举 +13、fs v2 参数（to/overwrite/dryRun/search/replace/all/diff/content/ifMatch/createDirs/format/bytes/depth/glob/type/since/limit/cursor/operations）与必填/范围分支校验；
- `src/tool-ops.ts`：工具定义参数与描述、FILE_READ_ACTIONS 扩 stat/tree/head/tail、execute 新增 13 个 action 分支——代理直连节点 `/api/v1/fs/*` v2 端点，全路径经既有授权判界（move/copy 双端判界、batch 逐条判界 ≤100、write 支持 ifMatch/createDirs）；隔离节点 projectId 通道维持 409 ISOLATED_OPERATION_UNSUPPORTED；
- `src/remote-client.ts`：新增 fsOpsPost / fsOpsGet / fsOpsBytes 通用代理通道；
- `src/tool-policy.ts` / `src/tool-param-guard.ts`：权限表与参数适用表同步；
- `src/tool-output.ts`：TOOL_CONTRACT_VERSION 2026-11-15.1 → 2027-01-01.1；
- 文档：skills/workbuddy-mcp/SKILL.md、skills/onenat-workbuddy/skills/files-resources.md；
- 自检：dist 构建 + 本地 mock ONENAT 起服 + `wbmcp.sh probe`/`schema workbuddy_file_manage`（脚本直连通道）实测通过。

说明/假设：① 待办描述中的「cmmcp.sh」在本仓库对应实现为 `skills/workbuddy-mcp/scripts/wbmcp.sh`（CrewMate MCP 直连脚本，历史上以 wb 前缀命名），自检即针对其 `schema` 子命令执行；② 生产端（feyagate/brain）需重新部署后方在外网 MCP 生效，本条交付范围为主干代码、SKILL 与自检，未含线上发布。

### 2027-01-01T10:28:00Z 派发执行（成功）
任务 task-017fe58e · 结果=成功
现在我来实施同步。首先，我将查看具体的合约块边界：现在我来编写修改。首先是 `tool-contracts.ts` 中的契约 schema：接下来是 `tool-contracts.ts` 中的验证分支：现在，在 `remote-client.ts` 中 `fsMkdir` 之后添加 fs-v2 客户端方法：现在修改 `tool-ops.ts` —— 包括读取操作集、工具定义以及执行分支：现在进行类型检查并运行针对性的合约测试：找到了 —— 我的注释 `X-Range-*/X-Total-Size` 导致 JSDoc 块提前闭合了：只是体积预算问题（超出 29 字节）。精简 fs v2 描述：现在进行 schema 自检。首先进行构建，然后启动一个带有全新 token 的本地服务端，并运行 `wbmcp.sh schema`：自检输出是正确的——我的断言格式错了（enum 打印时未加引号）。我来修复并重新运行：Schema 自检已通过。现在我来关闭 backlog task 并同步已安装的 skill 副本：task-10 收官完成。全部 4 项交付落实并通过自检：

## 交付内容

