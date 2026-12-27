// routes/plugins.mjs — 本节点已装 antigravity 插件清单（GET /plugins，形状对齐 dsh-web-service /plugins）
//
// 数据源：引擎侧 `agy plugin list --json`（首选，agy 官方口径）；引擎不可用时回退扫描
// antigravity 全局插件目录 `~/.gemini/config/plugins/*/plugin.json`
// （可用 ANTIGRAVITY_PLUGINS_DIR 覆盖；工作区级 .agents/plugins/ 因需逐会话 cwd 不在此扫）。
// 每条带 `family:'antigravity'`——控制台「从节点导入插件」用家族属性与目标 AGENT 做适用匹配。
// `sourcePath` 为节点上的绝对目录路径（`agy plugin list` 条目缺路径时无 sourcePath），供导入端在节点上打包。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sendJson } from '../http.mjs'

/** antigravity 全局插件目录（ANTIGRAVITY_PLUGINS_DIR > ~/.gemini/config/plugins） */
function agyPluginsDir() {
  return process.env.ANTIGRAVITY_PLUGINS_DIR || join(homedir(), '.gemini', 'config', 'plugins')
}

/** 扫描插件目录下每个子目录的 plugin.json（损坏/缺失 → 跳过） */
function pluginsFromPluginDirs(root) {
  const out = []
  if (!existsSync(root)) return out
  let entries = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const dir = join(root, ent.name)
    const mf = join(dir, 'plugin.json')
    if (!existsSync(mf)) continue
    try {
      const m = JSON.parse(readFileSync(mf, 'utf8'))
      if (m && typeof m.name === 'string') {
        out.push({ name: m.name, version: m.version, displayName: m.displayName, description: m.description, sourcePath: dir })
      }
    } catch { /* 损坏清单跳过 */ }
  }
  return out
}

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

      // 1) `agy plugin list --json`（首选，与引擎同一数据源）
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
      } catch { /* 引擎不可用 → 落到插件目录兜底 */ }

      // 2) 插件目录兜底：~/.gemini/config/plugins/*/plugin.json（引擎不可用时尽力而为）
      if (!listed) {
        for (const p of pluginsFromPluginDirs(agyPluginsDir())) {
          push({ ...p, marketplace: 'antigravity-plugins-dir' })
        }
      }

      // 3) 配置的额外目录（每条是一个插件目录，读通用清单文件）
      for (const dir of extraDirs) {
        if (!dir || !existsSync(dir)) continue
        for (const f of ['plugin.json', 'package.json']) {
          const p = join(dir, f)
          if (!existsSync(p)) continue
          try {
            const m = JSON.parse(readFileSync(p, 'utf8'))
            if (m && typeof m.name === 'string') push({ name: m.name, version: m.version, displayName: m.displayName, description: m.description, sourcePath: dir })
          } catch { /* 忽略损坏清单 */ }
        }
      }

      const plugins = [...byName.values()]
      return sendJson(res, 200, { ok: true, data: { count: plugins.length, family: 'antigravity', plugins } })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `读取插件清单失败: ${err?.message || err}`, code: 'INTERNAL_ERROR' })
    }
  })
}
