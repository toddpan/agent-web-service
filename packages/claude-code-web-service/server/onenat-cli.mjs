#!/usr/bin/env node
// onenat-cli.mjs — claude-code-onenat 终端授权 CLI（login|status|logout|logs，共享模块 server/onenat-relay/cli.mjs）。
// 数据目录解析与 service.mjs 完全一致：--data-dir > CCWS_DATA_DIR > ~/.claude/claude-code-web-service。
// 双模式：检测到本机服务在运行 → 热绑定（走 /onenat-relay/* 管理面）；未运行 → 离线预绑定写 relay.json。
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createOnenatCli } from './onenat-relay/cli.mjs'

const argv = process.argv.slice(2)
let dataDirArg = ''
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--data-dir') dataDirArg = argv[i + 1] || ''
}
const dataDir = dataDirArg || process.env.CCWS_DATA_DIR || path.join(os.homedir(), '.claude', 'claude-code-web-service')

// 尽力读取运行中服务的配置（离线预绑定时读不到也无妨：走 fallback 探测/离线路径）
let fileCfg = {}
try { fileCfg = JSON.parse(readFileSync(path.join(dataDir, 'config.json'), 'utf8')) } catch { /* 首次无配置 */ }

const cli = createOnenatCli({
  appName: 'Claude Code Web Service',
  binName: 'claude-code-onenat',
  resolveDataDir: () => dataDir,
  loadServiceEndpoint: async () => ({ port: Number(fileCfg.port) || 3082, bind: fileCfg.bind || '127.0.0.1' }),
  adminToken: async () => (await readFile(path.join(dataDir, 'admin-token'), 'utf8').catch(() => '')).trim(),
  apiPrefix: fileCfg.pathPrefix || '/api/v1',
  defaultServerUrl: fileCfg.defaultOnenatUrl,
})

cli.run(process.argv).catch(err => { console.error('✗', err?.message || String(err)); process.exit(1) })
