# web-service-contract

`*-web-service` 家族的**接口契约一致性套件**。以 `dsh-web-service@0.10.4` 为权威基准
（`contract/routes.json` 路由表 + `contract/openapi-dsh-0.10.4.json` 声明集合），把
「给 dsh 写的客户端换 baseUrl 即可用在任一兄弟插件上」变成可执行的检查。

本包**零依赖、Node ≥18、自包含**（不 import 包外路径），会被原样快照拷贝进每个插件的
`test/contract/`。

## 目录结构

```
contract/routes.json            权威基准路由表（method/path/class: core|degraded/notes）
contract/openapi-dsh-0.10.4.json  dsh 导出的 OpenAPI（声明集合对照基准）
suites/*.check.mjs              每文件 export const checks = [{ name, run: async (h, t) => {} }]
checks.index.mjs                微型断言器 createT + suites 动态发现
run.mjs                         命令行运行器（跨包运行；快照后即 test/contract/run.mjs）
vendor/run.test.mjs             node --test 入口（每个检查项注册一个 test()）
```

## 运行方式

```sh
# 合并项目 / 本包内：对某个插件目录跑
node packages/web-service-contract/run.mjs --target /path/to/zcode-web-service
node packages/web-service-contract/run.mjs --target /path/to/claude-code-web-service --only sessions --report /tmp/r.json

# 插件仓库内（快照后，与上面是同一份运行器）
npm run test:contract          # = node test/contract/run.mjs --target .
npm test                       # = node --test（自动发现 test/contract/vendor/run.test.mjs 与 test/unit/**）
```

有失败 → 退出码 1；`--report` 输出每项 {name, suite, status, message} 的 JSON。

## 夹具约定（由各插件提供，见契约 4.x）

- `<pkg>/test/harness.mjs` — `startHarness({ dataDir, cfg, deps })` →
  `{ base, cfg, dataDir, engine, keyStore, app, call, sse, adminHeaders, close }`
- `<pkg>/test/fake-engine.mjs` — `FakeEngine extends EventEmitter`（方法面 = 该插件路由层实际调用面）
- `<pkg>/test/fake-onenat.mjs` — `FakeOnenatRelay`（3.7 形状）

`h.call(method, path, { body, headers, raw })` 默认 10s 超时，返回
`{ status, headers, json?, text? }`；`h.sse(path, { method, body, until, maxEvents, timeoutMs })`
收集 SSE 帧直至流关闭/命中 until/maxEvents/超时，返回 `[{ event, data, raw }]`
（OpenAI 纯 `data:` 帧归一为 `event:'data'`，`[DONE]` 归一为 `event:'[DONE]'`）。

## 检查项编写约定

- 期望值只来自 dsh 源码/`lib/` 真实行为（及 `packages/web-service-shared` 的逐行移植），
  不以兄弟插件现状反推。
- 只断言契约层稳定字段（信封/状态码/错误码/3.x 字段名与类型/路由存在性）；
  宿主特异值（sessionId 格式、mode 之类附加字段、引擎名）不写死。
- 允许的既有差异：404 文案后缀（`Endpoint not found: <url>`）；附加字段与附加路由；
  管理面回环免令牌；`/api-keys/service/start|stop` 的 501 进程托管降级。
- SSE 检查带超时保护，任何检查不得永久挂起。

## 快照

```sh
node scripts/sync-contract.mjs <插件目录>   # 清空并重写 <插件>/test/contract/
```

快照头注释标明来源与版本；`contract/*.json` 原样拷贝。
