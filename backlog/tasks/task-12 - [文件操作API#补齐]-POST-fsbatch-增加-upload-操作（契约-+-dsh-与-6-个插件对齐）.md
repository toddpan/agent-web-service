---
id: task-12
title: '[文件操作API#补齐] POST /fs/batch 增加 upload 操作（契约 + dsh 与 6 个插件对齐）'
status: Done
assignee:
created_date: '2027-01-01T11:18:37Z'
updated_date: '2027-01-01T11:26:02Z'
labels:
  - file-api
  - batch-upload
  - contract
  - dsh-web-service
dependencies:
priority: high
ordinal: 12000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
补齐 task-11 原始需求第 6 条中 POST /fs/batch 遗漏的 upload 操作，并同步至契约文档、dsh-web-service 参照实现及全部 6 个兄弟插件。

## 契约规范（追加至 docs/INTERFACE-CONTRACT.md §3.8）
- `POST /fs/batch` 的 `operations` 条目新增：
  `{ op: "upload", path: "<绝对目标文件路径>", content?: string, contentBase64?: string, overwrite?: boolean, createDirs?: boolean, dryRun?: boolean }`
- 校验与语义：
  - `path` 必须为绝对路径，禁止根目录或用户主目录根（`FORBIDDEN`），且目标不能是已存在目录（`BAD_REQUEST` / `ALREADY_EXISTS`）。
  - `content`（UTF-8 文本）与 `contentBase64`（合法 Base64 二进制）必须二选一；均缺失或同时提供返回单条 `ok: false, code: "BAD_REQUEST"`。
  - 体积保护：单条解码后字节数上限 1 MiB，单次 batch 所有 upload 总字节数上限 10 MiB，超限返回 `ok: false, code: "PAYLOAD_TOO_LARGE"`（或 `BAD_REQUEST`）。
  - `overwrite` 缺省 `false`：目标已存在时返回 `ok: false, code: "ALREADY_EXISTS"`；为 `true` 时覆盖写入。
  - `createDirs` 缺省 `false`：父目录不存在返回 `ok: false, code: "BAD_REQUEST"`；为 `true` 时递归创建父目录（`mkdir({ recursive: true })`）。
  - `dryRun: true`（条目标记或顶层标记）：只做路径/参数/冲突/体积校验不落盘，返回 `{ index, op: "upload", ok: true, dryRun: true, path, size }`。
  - 成功落盘返回 `{ index, op: "upload", ok: true, path, size, sha256 }`；单条失败不影响同批其余操作，支持既有 `Idempotency-Key` 缓存回放。

## 实施范围
1. 契约与文档：`docs/INTERFACE-CONTRACT.md` §3.8、`packages/web-service-contract/suites/fs-v2.check.mjs`（补 batch upload 正反例校验），执行 `npm run sync` 同步 vendored 快照。
2. 参照实现：`packages/dsh-web-service`（`src/fs-ops.ts`、`src/openapi.ts`、`scripts/test-fs-v2.mjs`、`scripts/test-openapi-fs.mjs`）。
3. 全部 6 个兄弟插件对齐：`pi-web-service`、`claude-code-web-service`、`codex-web-service`、`opencode-cli-web-service`、`zcode-web-service`、`antigravity-web-service` 的 `server/routes/fs-ops.mjs`、OpenAPI 声明与单元测试。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 docs/INTERFACE-CONTRACT.md §3.8 与 web-service-contract/suites/fs-v2.check.mjs 补齐 batch upload 契约定义与校验用例，并同步全部 6 个插件快照
- [ ] #2 dsh-web-service 的 src/fs-ops.ts、src/openapi.ts 与 test:fs-v2 / test:openapi-fs 补齐 upload 分支（含文本/base64、overwrite、createDirs、dryRun、体积上限）且全绿
- [ ] #3 pi / claude-code / codex / opencode-cli / zcode / antigravity 6 个插件的 fs-ops.mjs、OpenAPI 与单测全部对齐且契约套件 fs-v2 全绿
- [ ] #4 既有 101 条基准路由与各包单测无回归
<!-- AC:END -->

### 2027-01-01T11:18:39Z 派发为任务
task-c99e65bf · mode=chat · 成员=0

### 2027-01-01T11:26:02Z 派发执行（成功）
任务 task-c99e65bf · 结果=成功
Now I'll implement. First, the contract doc §3.8:Now the contract suite check in `web-service-contract/suites/fs-v2.check.mjs`:Now dsh reference implementation — `src/fs-ops.ts`:Now dsh `openapi.ts`:Now add tests to dsh `test-fs-v2.mjs` (after the existing batch test) and `test-openapi-fs.mjs`:Now the plugin patch script:One brace too many. Fix in both files:I miscounted braces — properties + items + operations need 4 closers total. Fix:The generated script is mangled — I'll write step 4 directl
