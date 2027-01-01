---
id: task-11
title: '[文件操作API#契约] 契约扩展 + dsh-web-service 参照实现（先行）'
status: Done
assignee:
created_date: '2027-01-01T09:52:02Z'
updated_date: '2027-01-01T10:01:47Z'
labels:
  - file-api
  - dsh-web-service
  - contract
dependencies:
priority: high
ordinal: 11000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
接口范围（本次补全的 AI Agent 文件操作接口，全部遵循 agent-web-service 现有 REST+SSE 契约风格、/api/v1 前缀、OpenAPI 文档同步）：
1. move/copy/rename：原子文件与目录操作（含跨目录移动、重命名，返回最终路径）
2. stat：单文件元数据（size/mtime/ctime/type/symlink 目标/sha256/ETag）
3. tree：递归列目录（depth/glob/type 过滤/since 增量游标/分页）
4. edit：search+replace 局部修改；patch：应用 unified diff
5. append：追加写（日志场景，避免全量读写回）
6. batch：批量 move/copy/delete/upload，逐文件返回结构化结果 ok/error
7. archive：服务端打包目录为 zip/tar.gz 并返回下载句柄
8. Range 读：head/tail/offset+length 字节区间，支持二进制
9. 条件写：If-Match（ETag 防并发覆盖）；写操作支持 Idempotency-Key 幂等重试
10. 契约明示：mkdir 递归语义、upload 父目录自动创建、非 UTF-8 编码处理
11. dryRun 预览与软删除（回收站，可恢复）为可选加分项
验收：
- web-service-contract 契约包与 docs/INTERFACE-CONTRACT.md 同步新增上述端点定义
- 每个端点有单元测试与集成测试（真实文件系统验证读写一致性）
- /api/v1/docs OpenAPI 文档自动包含新端点
- 现有 101 条基准路由回归不受影响
本条为流水线第一步：先定稿契约，再在 packages/dsh-web-service 完成参照实现（含测试），作为其余插件对接基准。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
<!-- AC:END -->

### 2027-01-01T09:52:15Z 派发为任务
task-d9ff30b1 · mode=chat · 成员=0

### 2027-01-01T09:53:16Z 派发为任务
task-1a3e6c43 · mode=chat · 成员=0

### 2027-01-01T10:01:47Z 派发执行（成功）
任务 task-1a3e6c43 · 结果=成功
这是一个大型的契约+实现任务。让我来跟进并执行它。现在向 `/fs/download` 添加 Range 支持：Now OpenAPI declarations. Add new paths before `/api-keys/auth` in openapi.ts:找到了 —— type/glob 过滤器会在目录被遍历之前对其执行 `continue`。现在我来修复 walkTree：task-11 完成：契约定稿 + dsh-web-service 参照实现，全部门禁通过。

## 契约扩展（本次补全的 13 条 fs v2 端点 + 1 条扩展）

| 端点 | 能力 |
|---|---|
| `POST /fs/move` `/fs/copy` `/fs/rename` | 原子移动/递归拷贝/重命名，目录目标自动追加 basename，返回最终路径；409/404/403 |
| `GET /fs/stat` | size/mtime/ctime/atime/mode/type/symlink 目标/**sha256/ETag** |
| `GET /fs/tree` | 
