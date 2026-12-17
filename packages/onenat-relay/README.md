# onenat-relay

CLI 型 `*-web-service` 插件（`zcode-web-service` / `claude-code-web-service` / `codex-web-service`）**共享的 oneNat 公网中继模块**——把 agent 宿主的本地 HTTP API 通过 oneNat 设备码直连暴露成公网 HTTPS 地址。零依赖、纯 ESM（`.mjs`，Node ≥18），`src/` 只 import `node:` 内置模块与彼此。完整契约见 [`docs/INTERFACE-CONTRACT.md`](../../docs/INTERFACE-CONTRACT.md) 第 3.7 / 5 节。

> 私有包（不发布到 npm）。各插件 npm 包里带的是 vendored 拷贝（见 `sync-target.md`）。
> 来源：`dsh-web-service@0.10.4` 的 `src/onenat-relay.ts` / `onenat-tunnel.ts` / `onenat-cli.ts` / `onenat-relay-page.ts`。

## 模块

| 文件 | 导出 | 作用 |
| --- | --- | --- |
| `src/relay.mjs` | `OnenatRelay`、`cleanOnenatServerUrl`、`DEFAULT_ONENAT_URL`、`ONENAT_PROJECT_URL`、`DEFAULT_ONENAT_APP_TYPE`、`readJsonBody` | 设备码绑定流 + 受管隧道编排 + `relay.json` / `managed-key.json` 记账 |
| `src/tunnel.mjs` | `OnenatTunnel`、`installOnenatClient`、`onenatReleaseAsset`、`compareVersionTags` | 客户端二进制下载/校验/托管进程（GitHub `toddpan/onenat` release + `checksums.txt` SHA256） |
| `src/routes.mjs` | `registerOnenatRelayRoutes(router, options)` | 11 条 `/onenat-relay/*` 管理面路由（双路由器兼容） |
| `src/page.mjs` | `renderOnenatRelayTab`、`renderOnenatRelayStyles`、`renderOnenatRelayTabButton`、`renderOnenatRelayBridgeBanner`、`renderOnenatRelayPublicRow`、`renderOnenatRelayPanel`、`renderOnenatRelayScript`、`ONENAT_PROJECT_URL`、`DEFAULT_ONENAT_CONSOLE_URL` | 设置页「公网中继 · oneNat」片段（HTML + CSS + 内联脚本，全自包含） |
| `src/cli.mjs` | `createOnenatCli(options)` | `login / status / logout / logs` 终端授权 CLI |
| `src/openapi.mjs` | `onenatRelayPaths(helpers)`、`ONENAT_RELAY_OPERATIONS`、`ONENAT_RELAY_TAG` | 11 条路由的 OpenAPI 声明（与 `routes.mjs` 同源；宿主 spec 构造器展开进 `paths`） |
| `src/index.mjs` | 汇总导出 | 宿主统一 `import { … } from './onenat-relay/index.mjs'` |
| `src/VERSION.mjs` | `ONENAT_RELAY_VERSION` | `{ name, version, source }` 来源标记 |

## 1. `OnenatRelay`（`relay.mjs`）

```js
import { OnenatRelay } from './onenat-relay/relay.mjs'

const relay = new OnenatRelay({
  dir: dataDir,                 // 数据目录；状态存于 `${dir}/onenat-relay/`
  keys,                         // 宿主适配器（见下节）
  getLocalPort: () => port,     // 隧道回源的本地服务端口
  getMainPort: () => mainPort,  // 本机同源免令牌判定端口（兄弟插件 = getLocalPort）
  startService: async () => ({ ok: true, message: 'started' }),
  defaultServerUrl: cfg.defaultOnenatUrl,  // 可选；缺省 DEFAULT_ONENAT_URL（env ONENAT_RELAY_URL/DSH_ONENAT_URL 可覆盖）
  appType: 'dsh-web-service',              // 可选；oneNat 服务端 app_type 白名单的 API 协议族
  publicPathPrefix: '/api/v1',             // 可选；status().publicApiUrl 的前缀，缺省 '/api/v1'
  hostLabel: 'ZCode Web Service',          // 可选；文案里的宿主名，缺省 '本服务'
  cliName: 'zcode-onenat',                 // 可选；提示文案里的 CLI 命令名，缺省 'onenat'
  fetch, tunnel, log,                      // 可选注入（测试/自定义）
})
```

公开方法（与 dsh 语义一致）：`status()`、`startDeviceAuth({serverUrl?, name?})`、`cancelDeviceAuth()`、`start()`、`stop()`、`unbind()`、`restore()`、`checkClientUpdate()`、`installClient({force?})`、`upgradeClient(force)`、`clientLogs()`、`close()`、`localSetupToken(req)`、`localSetupAuthorized(req)`。

状态文件布局与 dsh 相同：`${dir}/onenat-relay/relay.json`（绑定记录，设备令牌优先 `deviceTokenSealed` 静态加密存储）、`${dir}/onenat-relay/managed-key.json`（托管 Key 记账 `{id}`）、`${dir}/onenat-relay/onenat/`（客户端目录：`private.json`、`managed.yml`、二进制、`installed.json`）。

`status()` 返回 `OnenatRelayStatus`：

```js
{ bound, serverUrl, defaultServerUrl, owner, deviceName, autoStart,
  pendingAuth?: { serverUrl, userCode, verificationUri, verificationUriComplete, expiresAt, intervalSec, deviceName },
  tunnel: <OnenatTunnel.status()>,           // phase: stopped|installing|connecting|online|error
  publicApiUrl?: string,                     // 新增：隧道 online 时 https://<节点域名><pathPrefix>（tcp 映射转 http://）
  error?: string }
```

### 1.1 `keys` 适配器（宿主必须实现，语义逐条）

| 方法 | 何时被调 | 参数 / 返回 | 语义 |
| --- | --- | --- | --- |
| `ensureReady()` | 每次读写设备令牌、托管 Key 之前 | 无参 / `Promise<void>`（也可同步） | 让宿主 Key 存储完成加载（读文件、生成主密钥）。实现必须可重复调用。 |
| `sealSecret(plain)` | `storeDeviceToken`：设备令牌写入 `relay.json` 前 | `(plain: string)` / `Promise<string>` | 静态加密。返回密文字符串即存 `deviceTokenSealed`；返回 `''`/`null`/`undefined` 或抛错以外的假值时，relay 回退存 `deviceTokenPlain`（明文，`relay.json` 权限 0600）。 |
| `openSecret(sealed)` | `readDeviceToken`：启动/调用 oneNat API 前 | `(sealed: string)` / `Promise<string>` | 与 `sealSecret` 配对解密。返回空串/`null` 表示解不开（如主密钥被重建），relay 回退读 `deviceTokenPlain`。 |
| `ensureManagedApiKey()` | `connectInternal`（每次 start/restore/设备码批准后） | 无参 / `Promise<{ id: string, plaintext: string }>` | **幂等**地找到或创建宿主的「托管 API Key」并返回明文：① 先按宿主自家记账找到既有托管 Key（`source:'managed'`、非自定义、active、无过期）；② reveal 明文并确认可用，可用则顺带 `setAuthEnabled(true)` 后返回；③ 否则创建新 Key（名字建议「oneNat Relay（自动托管）」，note 说明用途）并开启鉴权。**`managed-key.json` 的落盘由 relay 负责（`rememberManagedKey`），宿主不用写这个文件。** |
| `revokeManagedKey(id)` | `unbind()`（解绑时） | `(id: string)` / `Promise<void>` | 吊销该托管 Key（宿主自家 store 的 revoke）。relay 会吞掉本调用的异常（Key 可能已被手动删除），并自行删除 `managed-key.json`。 |

> 参考实现：`packages/web-service-shared` 的 `relay-keys.mjs`（架在各插件自家的 ApiKeyStore 上）。

## 2. 路由（`routes.mjs`）

```js
import { registerOnenatRelayRoutes } from './onenat-relay/routes.mjs'

registerOnenatRelayRoutes(router, {
  relay,
  rejectAdmin: (req, res) => rejectAdmin(req, res, keyStore, guardOpts),  // 必需；宿主管理面鉴权
  sendJson,        // 可选；宿主 sendJson（补 timestamp 信封）。缺省内置实现
  readJsonBody,    // 可选；缺省 relay.mjs 的严格实现（仅 application/json、限 16 KiB、抛 err.status）
  hostLabel: 'ZCode Web Service',  // 可选；403 文案里的宿主名，缺省 relay.hostLabel
})
```

注册的 11 条路由（全部 `auth: 'admin'`，鉴权在 handler 内做）：

| 方法 路径 | data |
| --- | --- |
| `GET /onenat-relay` | `OnenatRelayStatus` |
| `POST /onenat-relay/device/start` `{serverUrl?, name?}` | `Omit<PendingDeviceAuth,'deviceCode'>` |
| `POST /onenat-relay/device/cancel` | `OnenatRelayStatus` |
| `POST /onenat-relay/start` / `/stop` / `/unbind` | `OnenatRelayStatus` |
| `GET /onenat-relay/client/update` | `{ installed, current, latest, updateAvailable }` |
| `POST /onenat-relay/client/install` `{force?}` / `POST …/client/upgrade` `{force?}` | 隧道状态（+`noop?/message?`） |
| `GET /onenat-relay/client/logs` | `{ lines: string[] }` |
| `GET /onenat-relay/local-token` | `{ token }`（仅本机回环同源；否则 403 `请在本机 <hostLabel> 界面中操作，或输入管理令牌`） |

失败信封：`{ ok:false, code: err.code || 'ONENAT_RELAY_FAILED', error }`，HTTP 状态 `err.status || 400`。

**双路由器兼容**：同时支持 dsh 风格 `HttpRouter`（选项 `deferBody`：POST 体不在 router 预读，handler 先鉴权再 `readJsonBody(req)`）与兄弟插件 `server/http.mjs` 的 `HttpRouter`（`add(method, path, handler, {rawBody, auth})`、POST 体已预读为 JSON、未知选项被忽略）。路由器只需提供 `get/add` 与 dsh 同形的 handler `(req, res, params, query, body)`。

## 3. 设置页片段（`page.mjs`）

```js
import { renderOnenatRelayTab, renderOnenatRelayTabButton, renderOnenatRelayBridgeBanner, renderOnenatRelayPublicRow } from './onenat-relay/page.mjs'

const opts = { prefix: '/api/v1', relayProjectUrl?, defaultServerUrl?, hostLabel?, publicApiUrl?, cliName? }
html += renderOnenatRelayTab(opts)            // <style>样式 + #relayPanel + <script>脚本</script>
```

- `renderOnenatRelayTab(opts)`：一站式字符串 = `renderOnenatRelayStyles()` + `renderOnenatRelayPanel(opts)` + `<script>renderOnenatRelayScript(opts)</script>`，直接拼进宿主设置页即可。
- `renderOnenatRelayTabButton()`：顶层 tablist 的「公网中继 · oneNat」按钮（放在宿主「基础服务」按钮旁）。
- `renderOnenatRelayBridgeBanner()`：基础服务页的未绑定引导条（`#relayBridge`）。
- `renderOnenatRelayPublicRow()`：基础服务页的「公网 API 地址 · oneNat Relay」行（`#svcPublicRow`，已绑定在线时直显完整公网 API 地址 + 一键复制）。

**宿主需要提供**（zcode/claude 现有 keys-page 均已具备）：
1. 设计令牌：`--dsw-alias-*` CSS 变量块（照搬 keys-page.mjs 头部的 `:root` + `html[data-ds-dark-theme]` 两段）。
2. 基础控件类：`.btn/.btn-ghost/.btn-sm`、`.card`、`.field/.field-label/.field-hint`、`.badge(.badge-active/.badge-off)`、`.muted`、`code.inline`、`#toast`（脚本经 `typeof toast` 探测，缺失时降级为 console.log）。
3. tablist 骨架：`#mainTab-basic` + `renderOnenatRelayTabButton()` 输出、`#basicPanel` 容器（片段脚本里的 `switchMainTab` 负责切换）。
4. 页面直接用 `renderOnenatRelayTab` 自带的 `<script>` 即可——脚本自引导：先 `GET <prefix>/onenat-relay/local-token` 拿本机临时令牌，再恢复上次标签页、拉取状态并启动 15s 轮询（绑定/连接中 1.5s 快轮询）。脚本与宿主脚本共享全局：宿主的 `TOKEN`（远程管理令牌，可选）、`AUTHED`、`toast`、`writeClipboard`、`renderCurl`、`loadService`、`boot` 均为 **typeof 探测后的可选调用**，宿主没有也不会报错；`RELAY_SETUP_TOKEN` / `RELAY_API_BASE` 由片段自声明，宿主**不要重复声明**。
5. 喂数据：无需手动——脚本自己轮询 `GET <prefix>/onenat-relay`（即 `relay.status()` 的结果）并渲染；`publicApiUrl` 优先取自 status 字段，回退从 `tunnel.origin/publicUrl` 拼接。服务端渲染时若已知 `publicApiUrl`，经 `opts.publicApiUrl` 预填初值。
6. 一键复制走 `writeClipboard`（宿主已有）或 `navigator.clipboard`。

不引入任何外部资源（CSS/JS 全内联）；curl 示例等宿主区块可经 `currentRelayApiUrl()` 取公网地址（在线时自动用公网地址，见 zcode 接线第 3 步）。

## 4. 终端 CLI（`cli.mjs`）

```js
import { createOnenatCli } from './onenat-relay/cli.mjs'

const cli = createOnenatCli({
  appName: 'ZCode Web Service',
  binName: 'zcode-onenat',
  resolveDataDir: () => cfg.dataDir,                     // relay.json 存于 `${dataDir}/onenat-relay/`
  loadServiceEndpoint: async () => ({ port: cfg.port, bind: cfg.bind }),  // 取不到可返回 null
  adminToken: () => readFile(adminTokenPath, 'utf8'),    // 可选；回环免令牌宿主可省
  apiPrefix: cfg.pathPrefix,                             // 缺省 '/api/v1'
  sealSecret: plain => keyStore.sealCredential(plain),   // 可选；离线预绑定加密设备令牌
})
```

命令：`login [--server URL] [--name 设备名] [--port 端口] [--timeout 秒] [--json]`、`status`、`logout`、`logs`。双模式：检测到本机服务在运行 → 热绑定（`POST /onenat-relay/device/start` + 轮询 `GET /onenat-relay` 直到 `tunnel.phase === 'online'`）；服务未运行 → 离线预绑定（直连 oneNat 完成授权后写 `relay.json`，宿主启动后 `restore()` 自动上线）。端口探测顺序：`--port` → `loadServiceEndpoint().port` → fallbackPorts（缺省 `[3081, 3080]`）。

宿主的 bin 包装（`server/onenat-cli.mjs`，约 5 行）：

```js
#!/usr/bin/env node
// server/onenat-cli.mjs — zcode-onenat 终端授权 CLI（见 README）
import { readFile } from 'node:fs/promises'
import { createOnenatCli } from './onenat-relay/cli.mjs'
import { cfg } from './service-config.mjs'   // 宿主自己的配置装载

const cli = createOnenatCli({
  appName: 'ZCode Web Service',
  binName: 'zcode-onenat',
  resolveDataDir: () => cfg.dataDir,
  loadServiceEndpoint: async () => ({ port: cfg.port, bind: cfg.bind }),
  adminToken: async () => (await readFile(cfg.adminTokenPath, 'utf8').catch(() => '')).trim(),
  apiPrefix: cfg.pathPrefix,
})
cli.run(process.argv).catch(err => { console.error('✗', err?.message || String(err)); process.exit(1) })
```

`package.json` 增 `"bin": { "zcode-onenat": "server/onenat-cli.mjs" }`。

## 5. 宿主接线步骤（每个 CLI 型插件）

1. **vendoring**：把 `packages/onenat-relay/src/` 整目录拷为 `server/onenat-relay/`（文件清单与校验见 `sync-target.md`）。
2. **配置**：新增 `defaultOnenatUrl`（缺省 `https://natpass.yikaihui.com`）。
3. **keys 适配器**：按第 1.1 节实现 5 个方法（建议复用 `web-service-shared` 的 `relay-keys.mjs`），`ensureManagedApiKey` 幂等、`ensureReady` 可重入。
4. **构造 relay**：在 `createApp()` 里 `new OnenatRelay({ dir: dataDir, keys, getLocalPort: () => servicePort, getMainPort: () => servicePort, startService, ... })`；`deps.onenatRelay` / `deps.onenatFactory` 留测试注入缝；`close()` 时 `await relay.close()`。`startService` 如实回报（监听后才 `ok:true`）；`log` 是**单参** `(message) => void`（onenat-client 每行输出），宿主的 `(level, msg, extra)` log 要包一层：`log: msg => log('info', msg)`。
5. **启动恢复**：服务监听成功后 `void relay.restore()`（未绑定会打印一行提示指向 `<engine>-onenat login`）。`service.mjs` 的 SIGTERM/SIGINT 经 `app.close()` 关停（已绑定时停掉受管的 onenat-client）。
6. **注册路由**：`registerOnenatRelayRoutes(router, { relay, rejectAdmin, sendJson, hostLabel })`；`server/routes/keys.mjs` 的 `rejectAdmin` 需导出。
7. **OpenAPI**：`server/routes/openapi-spec.mjs` 的 `paths` 里并入 `...onenatRelayPaths({ ok, err, body, obj, security: bearer })`（不手写；响应码按 `routes.mjs` 的真实行为：200/400，`local-token` 200/403）。
7. **设置页**：`routes/keys-page.mjs` 改双标签——tablist 加 `renderOnenatRelayTabButton()`；basicPanel 内加 `renderOnenatRelayBridgeBanner()` + `renderOnenatRelayPublicRow()`；页尾（自己的脚本之后）拼 `renderOnenatRelayTab({ prefix, defaultServerUrl, hostLabel, publicApiUrl, cliName })`。已绑定在线时 curl 示例可改用 `currentRelayApiUrl()`（片段脚本提供）。
8. **bin**：按第 4 节加 `server/onenat-cli.mjs` + `package.json bin`；启动未绑定时打印提示（`relay.restore()` 已带）。
9. **system/status**：`capabilities` 加 `onenatRelay: true`。

## 6. 与 dsh 原实现的差异

1. `OnenatRelay` 构造签名收敛为单一 options 对象；`ApiKeyStore` 依赖收敛为 `keys` 适配器（`managedKey()` 拆分：宿主 `ensureManagedApiKey` 负责找/建托管 Key 与开鉴权，relay 负责 `managed-key.json` 记账与解绑时吊销）。
2. `status()` 新增 `publicApiUrl`（dsh 在设置页里算，这里上移；选项 `publicPathPrefix` 缺省 `/api/v1`）。
3. `app_type` 由硬编码 `'dsh-web-service'` 改为选项 `appType`（缺省仍为 `'dsh-web-service'`）。
4. 去掉 dsh 专有的 0.9.x `node-connection/onenat` 遗留迁移（`adoptLegacyOnenatStateSync`，含 CLI 里的对应分支）——兄弟插件无此遗留状态。
5. `tunnel.mjs` 不移植 Android 相关（`android-env.mjs`、linker64、最小 env）；`onenatReleaseAsset` 对 android/不支持平台抛同样的中文错误 `ONENAT 不支持当前平台：<platform>/<arch>`。
6. `tunnel.mjs` 去掉直连 oneNat 的账号密码 fallback（`ensure()/login()/api()`）——relay 只走受管 `startManaged` 流程；`OnenatTunnelState.settings` 形状保留。
7. `latestReleaseTag` 的 User-Agent 从 `dsh-web-service-onenat` 改为 `onenat-relay`；缺省服务地址的环境变量支持 `ONENAT_RELAY_URL`（并兼容 `DSH_ONENAT_URL`）。
8. `page.mjs` 由常量字符串改为纯函数；脚本自声明自己的全局（`RELAY_SETUP_TOKEN` 等），对宿主函数全部 typeof 探测；CLI 提示文案经 `cliName` 参数化；新增 `.svc-url*`/`.url-row` 兜底样式。
9. `cli.mjs`：`--dsh-home` 去掉（`resolveDataDir` 注入）；端口/令牌改为宿主注入（`loadServiceEndpoint`/`adminToken`）；离线预绑定默认明文令牌（宿主可注入 `sealSecret`）；状态/提示文案里的 `DSH`/`dsh-onenat` 换成 `appName`/`binName`。
10. dsh 的 `rejectAdmin`/`sendJson`/`readJsonBody` 由宿主注入（`routes.mjs`），`local-token` 403 文案宿主名走 `options.hostLabel`（dsh 固定 'DSH'）。

## 测试

```bash
npm test          # node --test（自动发现 test/*.test.mjs，48 个用例，全部离线：假 oneNat 服务端 + 假 GitHub 下载源起在回环随机端口）
```

- 用无参 `node --test` 自动发现（测试文件一律 `*.test.mjs`，夹具不以 `.test.` 命名）：Node v26 起
  `node --test test/` 目录形式会按模块路径解析报 `MODULE_NOT_FOUND`。
- 源码（`src/`）兼容 Node ≥18.0；**测试**用到 `t.after()`，需要 Node ≥18.15。
- 测试从不访问真实 oneNat / GitHub：CLI 测试把缺省服务地址钉死在确定关闭的回环端口上，
  任何意外落入离线路径的用例都不会触网。
- 已知加固项（下一补丁轮做，属 src 非测试）：`OnenatTunnel` 构造器 `this.ready = this.load()`
  是 fire-and-forget（首建 private.json 与 teardown 存在竞态，现由测试夹具 `await tunnel.ready`
  规避）；建议同时给 `ready` 挂自兜底 catch、`OnenatRelay.close()` 对 `tunnel.close()` 失败改为
  记录 lastError 的尽力而为语义。改动会触及全部已发布插件的 vendored 字节，需四包补丁发布。
