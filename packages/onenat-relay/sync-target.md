# sync-target.md — vendoring 目标路径与校验方式

## 目标路径

`packages/onenat-relay/src/` 整目录**原样拷贝**（字节相同）为各 CLI 型插件的：

```
zcode-web-service/server/onenat-relay/
claude-code-web-service/server/onenat-relay/
codex-web-service/server/onenat-relay/
```

分发脚本：合并项目的 `scripts/sync-shared.mjs`（单一事实来源为本目录 `src/`）。

## 文件清单（8 个）

```
VERSION.mjs    index.mjs    page.mjs    relay.mjs    routes.mjs    tunnel.mjs    cli.mjs    openapi.mjs
```

不拷贝本包的 `package.json` / `README.md` / `sync-target.md` / `test/`（测试留在合并项目内，插件包不发布 test）。

## 校验方式

```bash
# 1. 字节一致
for f in VERSION index page relay routes tunnel cli openapi; do
  diff -q packages/onenat-relay/src/$f.mjs <插件根>/server/onenat-relay/$f.mjs
done

# 2. 语法
for f in <插件根>/server/onenat-relay/*.mjs; do node --check "$f"; done

# 3. 冒烟（不联网）：在插件测试里 import index.mjs 并断言导出面
node -e "import('<插件根>/server/onenat-relay/index.mjs').then(m => {
  const need = ['OnenatRelay','OnenatTunnel','installOnenatClient','onenatReleaseAsset',
    'compareVersionTags','registerOnenatRelayRoutes','renderOnenatRelayTab','createOnenatCli','ONENAT_RELAY_VERSION',
    'onenatRelayPaths','ONENAT_RELAY_OPERATIONS']
  for (const k of need) if (!(k in m)) throw new Error('missing export ' + k)
  console.log('exports ok')
})"

# 4. 版本标记：ONENAT_RELAY_VERSION.source 必须含 'dsh-web-service@0.10.4'
```

## 更新流程

改 `packages/onenat-relay/src/` → 跑 `npm test`（本包）→ 跑 `scripts/sync-shared.mjs` 分发 → 各插件 `npm test`（其 contract/单测目录含 vendored 拷贝的冒烟断言）。
