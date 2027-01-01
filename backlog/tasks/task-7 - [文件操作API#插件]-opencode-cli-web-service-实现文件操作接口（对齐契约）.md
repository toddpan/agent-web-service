---
id: task-7
title: '[文件操作API#插件] opencode-cli-web-service 实现文件操作接口（对齐契约）'
status: Done
assignee:
created_date: '2027-01-01T09:51:13Z'
updated_date: '2027-01-01T10:17:42Z'
labels:
  - file-api
  - opencode-cli-web-service
dependencies:
  - TASK-11
priority: normal
ordinal: 7000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
按 web-service-contract 新增的文件操作端点契约，在 packages/opencode-cli-web-service 实现同一套接口，接口路径/参数/响应结构与 dsh-web-service 参照实现完全一致；补充测试与 OpenAPI 文档。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
<!-- AC:END -->

### 2027-01-01T09:59:39Z 备注
## 并行执行安全守则（本任务可能与其他 5 个插件任务同时运行，共享同一仓库） - 只修改 packages/<本插件>/ 目录内的文件，禁止改动根 package.json、锁文件、其他 packages/* - 共享契约类型从 packages/web-service-contract 引用，禁止本地复制修改 - git 操作前先 git status；遇到 index.lock 冲突等待 5 秒重试，最多 5 次 - 提交前 git pull --rebase；CHANGELOG.md 追加条目时只加在自己插件小节下 - 禁止 npm install / 全仓构建，只对本插件目录做测试

### 2027-01-01T10:09:11Z 派发为任务
task-3bb0133f · mode=chat · 成员=0

### 2027-01-01T10:17:42Z 派发执行（成功）
任务 task-3bb0133f · 结果=成功
Now the reference implementation:Now I'll implement. First the fs-ops module (port of dsh fs-ops.ts):Now extend `/fs/download` with range support in fs.mjs:Now add the fs-v2 family declarations after `/fs/upload`:All fs-v2 contract checks now pass (12/12, total 125/125). Run the package test suite, and add a unit test:The root cause: `web-service-contract/vendor/run.test.mjs` creates a fresh harness per check, while `run.mjs` uses one harness per suite — the stateful fs-v2 suite breaks under the
