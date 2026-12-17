// routes/plugins.mjs — 本节点已装 opencode 插件清单（GET /plugins，形状对齐 dsh-web-service /plugins）
//
// 数据源：opencode GET /config 的 `plugin` 数组（file:// URL / 绝对路径 / npm 包名）
// → 摊平为 {name, version, …} 数组；引擎不可用时回退解析 opencode 配置文件的同一数组
// （配置目录：OPENCODE_CONFIG_DIR > XDG_CONFIG_HOME/opencode > ~/.config/opencode）。
// 每条带 `family:'opencode'`——控制台「从节点导入插件」用家族属性与目标 AGENT 做适用匹配。
// `sourcePath` 为节点上的绝对文件路径（npm 包名条目无 sourcePath），供导入端在节点上打包。
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sendJson } from '../http.mjs'

/** 从 opencode 配置 JSON 里取 plugin 数组（损坏/缺失 → 空数组） */
function pluginsFromConfigFile(configDir) {
  for (const f of ['opencode.json', 'opencode.jsonc']) {
    const p = join(configDir, f)
    if (!existsSync(p)) continue
    try {
      const raw = readFileSync(p, 'utf8').replace(/\/\/[^\n"]*(?:"(?:[^"\\]|\\.)*"[^\n"]*)*/g, '') // 粗去行注释（jsonc）
      const cfg = JSON.parse(raw)
      if (Array.isArray(cfg.plugin)) return cfg.plugin
    } catch { /* 损坏配置跳过 */ }
  }
  return []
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

      // 1) opencode GET /config 的 plugin 数组（首选，与引擎同一数据源）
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
      } catch { /* 引擎不可用 → 落到配置文件兜底 */ }

      // 2) 配置文件兜底：opencode 配置目录的 opencode.json(.c)（引擎不可用时尽力而为）
      if (!listed) {
        const configDir = process.env.OPENCODE_CONFIG_DIR
          || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')
        for (const item of pluginsFromConfigFile(configDir)) {
          if (typeof item !== 'string' || !item) continue
          let name
          let sourcePath
          if (item.startsWith('file://')) {
            let file = item.slice('file://'.length)
            try { file = decodeURIComponent(file) } catch { /* 原样 */ }
            name = file.replace(/\/+$/, '').split('/').pop().replace(/\.(mjs|cjs|js|ts)$/, '')
            sourcePath = file
          } else if (item.startsWith('/')) {
            name = item.replace(/\/+$/, '').split('/').pop().replace(/\.(mjs|cjs|js|ts)$/, '')
            sourcePath = item
          } else {
            name = item.replace(/^@[^/]+\//, '').split(/[@/]/)[0] || item // npm 包名（可带版本/子路径）
          }
          if (name) push({ name, sourcePath, marketplace: 'opencode-config' })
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
      return sendJson(res, 200, { ok: true, data: { count: plugins.length, family: 'opencode', plugins } })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `读取插件清单失败: ${err?.message || err}`, code: 'INTERNAL_ERROR' })
    }
  })
}
