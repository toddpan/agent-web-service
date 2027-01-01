---
id: task-5
title: '[文件操作API#插件] claude-code-web-service 实现文件操作接口（对齐契约）'
status: Done
assignee:
created_date: '2027-01-01T09:51:12Z'
updated_date: '2027-01-01T10:09:03Z'
labels:
  - file-api
  - claude-code-web-service
dependencies:
  - TASK-11
priority: normal
ordinal: 5000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
按 web-service-contract 新增的文件操作端点契约，在 packages/claude-code-web-service 实现同一套接口，接口路径/参数/响应结构与 dsh-web-service 参照实现完全一致；补充测试与 OpenAPI 文档。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
<!-- AC:END -->

### 2027-01-01T09:59:38Z 备注
## 并行执行安全守则（本任务可能与其他 5 个插件任务同时运行，共享同一仓库） - 只修改 packages/<本插件>/ 目录内的文件，禁止改动根 package.json、锁文件、其他 packages/* - 共享契约类型从 packages/web-service-contract 引用，禁止本地复制修改 - git 操作前先 git status；遇到 index.lock 冲突等待 5 秒重试，最多 5 次 - 提交前 git pull --rebase；CHANGELOG.md 追加条目时只加在自己插件小节下 - 禁止 npm install / 全仓构建，只对本插件目录做测试

### 2027-01-01T10:06:41Z 派发为任务
task-896e94b1 · mode=chat · 成员=0

### 2027-01-01T10:09:03Z 派发执行（成功）
任务 task-896e94b1 · 结果=成功
The contract (task-11) and pi reference (task-4) appear done; my task is implementing the same fs-ops endpoints in claude-code-web-service. Let me read the reference implementations.No TS in this repo — the gate maps to `node --test` for the new unit file plus the targeted contract suite. Now implementing:Now the `/fs/download` range support in fs.mjs:Register in app.mjs:Now the OpenAPI spec — update `/fs/download` and add the fs-v2 block:All 8 unit tests pass. Now version bump + CHANGELOG, then
