---
id: task-6
title: '[文件操作API#插件] codex-web-service 实现文件操作接口（对齐契约）'
status: Done
assignee:
created_date: '2027-01-01T09:51:13Z'
updated_date: '2027-01-01T10:12:16Z'
labels:
  - file-api
  - codex-web-service
dependencies:
  - TASK-11
priority: normal
ordinal: 6000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
按 web-service-contract 新增的文件操作端点契约，在 packages/codex-web-service 实现同一套接口，接口路径/参数/响应结构与 dsh-web-service 参照实现完全一致；补充测试与 OpenAPI 文档。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
<!-- AC:END -->

### 2027-01-01T09:59:39Z 备注
## 并行执行安全守则（本任务可能与其他 5 个插件任务同时运行，共享同一仓库） - 只修改 packages/<本插件>/ 目录内的文件，禁止改动根 package.json、锁文件、其他 packages/* - 共享契约类型从 packages/web-service-contract 引用，禁止本地复制修改 - git 操作前先 git status；遇到 index.lock 冲突等待 5 秒重试，最多 5 次 - 提交前 git pull --rebase；CHANGELOG.md 追加条目时只加在自己插件小节下 - 禁止 npm install / 全仓构建，只对本插件目录做测试

### 2027-01-01T10:09:03Z 派发为任务
task-80925211 · mode=chat · 成员=0

### 2027-01-01T10:12:16Z 派发执行（成功）
任务 task-80925211 · 结果=成功
Now add the fs-v2 OpenAPI block to codex's spec. Let me view the insertion point:实现完成。task-6「codex-web-service 实现文件操作接口（对齐契约）」已落地，全部校验通过。

## 改动内容（packages/codex-web-service）

- **新增 `server/routes/fs-ops.mjs`**：从 pi-web-service 移植的 13 条 fs-v2 端点，与 dsh-web-service 0.11.0 参照实现逐项一致 —— `/fs/move`、`/fs/copy`（递归）、`/fs/rename`、`/fs/stat`（sha256/etag）、`/fs/tree`（过滤+游标分页）、`/fs/edit`、`/fs/patch`、`/fs/append`、`/fs/write`（If-Match 条件写）、`/fs/batch`、`/fs/archive`（zip/tar.gz）、`/fs/head`、`/fs/tail`；含 Idempoten
