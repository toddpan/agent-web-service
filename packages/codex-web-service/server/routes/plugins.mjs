// routes/plugins.mjs — 本节点已装 Codex 插件清单（GET /plugins，形状对齐 dsh-web-service /plugins）
//
// 数据源：codex app-server `plugin/list`（marketplace 树形清单）→ 摊平为 {name, version, …} 数组；
// 引擎不可用时回退扫描 `~/.codex`（cfg.pluginDirs 可补第三方安装位）。
// 每条带 `family:'codex'`——控制台「从节点导入插件」用家族属性与目标 AGENT 做适用匹配。
// `sourcePath` 为节点上的绝对目录，供导入端在节点上打包。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sendJson } from '../http.mjs'

export function registerPluginRoutes(router, cfg, ctx) {
  const extraDirs = (cfg.pluginDirs || []).slice()

  router.get('/plugins', async (_req, res) => {
    try {
      const byName = new Map()
      const push = entry => {
        if (!entry?.name) return
        const cur = byName.get(entry.name)
        if (!cur) byName.set(entry.name, entry)
        else if (String(entry.version || '0') > String(cur.version || '0')) byName.set(entry.name, entry)
      }

      // 1) codex app-server plugin/list（首选）
      let listed = false
      try {
        const plugins = await ctx.engine.listPlugins()
        for (const p of plugins || []) {
          push({
            name: p.name,
            version: p.version,
            displayName: p.displayName,
            description: p.description,
            sourcePath: p.sourcePath,
            marketplace: p.marketplace,
          })
        }
        listed = true
      } catch { /* 引擎不可用 → 落到文件系统兜底 */ }

      // 2) 文件系统兜底：~/.codex 下的 marketplace / plugin 清单（引擎不可用时尽力而为）
      if (!listed) {
        const codexHome = join(homedir(), '.codex')
        for (const mpDir of [join(codexHome, '.tmp', 'bundled-marketplaces'), join(codexHome, 'marketplaces')]) {
          scanMarketplace(mpDir, 0, push)
        }
      }

      // 3) 配置的额外目录（每条是一个插件目录，读 codex 风格清单文件）
      for (const dir of extraDirs) {
        if (!dir || !existsSync(dir)) continue
        for (const f of ['plugin.json', 'marketplace.json']) {
          const p = join(dir, f)
          if (!existsSync(p)) continue
          try {
            const m = JSON.parse(readFileSync(p, 'utf8'))
            if (m && typeof m.name === 'string') push({ name: m.name, version: m.version, displayName: m.displayName, description: m.description, sourcePath: dir })
          } catch { /* 忽略损坏清单 */ }
        }
      }

      const plugins = [...byName.values()]
      return sendJson(res, 200, { ok: true, data: { count: plugins.length, family: 'codex', plugins } })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `读取插件清单失败: ${err?.message || err}`, code: 'INTERNAL_ERROR' })
    }
  })
}

/** 递归找 marketplace.json（最多 4 层；readdir 异常视为空） */
function scanMarketplace(dir, depth, push) {
  if (depth > 4 || !existsSync(dir)) return
  const mpFile = join(dir, 'marketplace.json')
  if (existsSync(mpFile)) {
    try {
      const mp = JSON.parse(readFileSync(mpFile, 'utf8'))
      for (const p of mp?.plugins || []) {
        if (!p?.name) continue
        push({
          name: String(p.name).split('@')[0],
          version: p.version || p.localVersion || undefined,
          displayName: p.interface?.displayName || p.displayName,
          description: p.description,
          sourcePath: p.source?.path || dir,
          marketplace: mp.name || undefined,
        })
      }
    } catch { /* 清单损坏跳过 */ }
  }
  let entries = []
  try { entries = readdirSync(dir) } catch { return }
  for (const e of entries) {
    try {
      if (existsSync(join(dir, e))) scanMarketplace(join(dir, e), depth + 1, push)
    } catch { /* 跳过不可访问项 */ }
  }
}
