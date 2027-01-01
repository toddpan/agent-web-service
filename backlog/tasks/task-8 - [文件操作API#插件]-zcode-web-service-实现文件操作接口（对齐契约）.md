---
id: task-8
title: '[文件操作API#插件] zcode-web-service 实现文件操作接口（对齐契约）'
status: Done
assignee:
created_date: '2027-01-01T09:51:14Z'
updated_date: '2027-01-01T10:14:58Z'
labels:
  - file-api
  - zcode-web-service
dependencies:
  - TASK-11
priority: normal
ordinal: 8000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
按 web-service-contract 新增的文件操作端点契约，在 packages/zcode-web-service 实现同一套接口，接口路径/参数/响应结构与 dsh-web-service 参照实现完全一致；补充测试与 OpenAPI 文档。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
<!-- AC:END -->

### 2027-01-01T09:59:40Z 备注
## 并行执行安全守则（本任务可能与其他 5 个插件任务同时运行，共享同一仓库） - 只修改 packages/<本插件>/ 目录内的文件，禁止改动根 package.json、锁文件、其他 packages/* - 共享契约类型从 packages/web-service-contract 引用，禁止本地复制修改 - git 操作前先 git status；遇到 index.lock 冲突等待 5 秒重试，最多 5 次 - 提交前 git pull --rebase；CHANGELOG.md 追加条目时只加在自己插件小节下 - 禁止 npm install / 全仓构建，只对本插件目录做测试

### 2027-01-01T10:09:11Z 派发为任务
task-b0cda66b · mode=chat · 成员=0

### 2027-01-01T10:14:58Z 派发执行（成功）
任务 task-b0cda66b · 结果=成功
现在我已经了解了整体情况。正在实现：移植 `fs-ops` 的 v2 endpoints，为 `/fs/download` 添加 range 支持，注册路由，扩展 OpenAPI 规范，并添加测试。现在更新 `fs.mjs` 的下载逻辑以增加范围支持，并在 `app.mjs` 中注册：Now the OpenAPI spec additions (fs-v2 paths + download range params):接下来添加单元测试套件：发现了两处测试环境问题：目录即使在使用 glob 时也会被包含（dsh 对齐行为——我之前的测试预期错了），以及 /tmp 中残留的 /tmp/arc.zip 导致了归档冲突。正在修复测试并清理：全部 12 个测试均已通过。现在针对 zcode 运行完整的单元测试以及官方 contract fs-v2 套件：稳定通过。现在运行完整的合约 runner 并更新文档：版本来自 package.json。升级版本、编写 CHANGELOG 并完善 README：全部完成，所有验证绿。task-8（zcode-web-service 文件操作接口对齐契约
