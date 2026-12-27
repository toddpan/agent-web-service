#!/usr/bin/env node
// server/onenat-cli.mjs — antigravity-onenat 终端授权 CLI（login | status | logout | logs）。
// 共享实现见 server/onenat-relay/cli.mjs；本文件只是宿主包装（读本服务配置 → 注入端点/令牌）。
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createOnenatCli } from './onenat-relay/cli.mjs'
import { DEFAULT_CONFIG } from './app.mjs'

// ---------- 配置装载（与 service.mjs 同口径，但不写日志、不起服务） ----------

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config') out.config = argv[++i]
    else if (a === '--data-dir') out.dataDir = argv[++i]
  }
  return out
}

const cliArgs = parseArgs(process.argv)
const dataDir = cliArgs.dataDir || process.env.ANTIGRAVITY_WS_DATA_DIR || path.join(os.homedir(), '.antigravity', 'antigravity-web-service')
const configPath = cliArgs.config || process.env.ANTIGRAVITY_WS_CONFIG || path.join(dataDir, 'config.json')

async function loadConfig() {
  let fileCfg = {}
  if (existsSync(configPath)) {
    try { fileCfg = JSON.parse(await readFile(configPath, 'utf8')) }
    catch { /* 配置损坏时按缺省值走 */ }
  }
  return { ...DEFAULT_CONFIG, ...fileCfg }
}

const cfg = await loadConfig()
const adminTokenPath = path.join(dataDir, 'admin-token')

const cli = createOnenatCli({
  appName: 'Antigravity Web Service',
  binName: 'antigravity-onenat',
  resolveDataDir: () => dataDir,
  loadServiceEndpoint: async () => ({ port: Number(cfg.port) || 3085, bind: cfg.bind || '127.0.0.1' }),
  adminToken: async () => (await readFile(adminTokenPath, 'utf8').catch(() => '')).trim(),
  apiPrefix: cfg.pathPrefix || '/api/v1',
  defaultServerUrl: cfg.defaultOnenatUrl,
  fallbackPorts: [3085, 3081, 3080],
})

cli.run(process.argv).catch(err => {
  console.error('✗', err?.message || String(err))
  process.exit(1)
})
