// test/unit/onenat-page-cli.test.mjs — oneNat 设置页双标签与 pi-onenat CLI 包装单测
// 全部离线：页面是服务端渲染字符串断言；CLI 只跑 --help / --json 解析面，不访问真实 oneNat。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { generateApiKeysHtml } from '../../server/routes/keys-page.mjs'
import { renderOnenatRelayTab } from '../../server/onenat-relay/page.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('设置页双标签：tablist/双面板/桥引导条/公网地址行/片段脚本齐全', () => {
  const html = generateApiKeysHtml('/api/v1', '/tmp/admin-token', false, '0.4.0', { defaultServerUrl: 'https://natpass.example' })
  assert.ok(html.includes('id="mainTab-basic"'), '基础服务标签')
  assert.ok(html.includes('id="mainTab-relay"'), '公网中继标签')
  assert.ok(html.includes('role="tablist"'), 'tablist 骨架')
  assert.ok(html.includes('id="basicPanel"'), '基础面板容器')
  assert.ok(/id="relayPanel"[^>]*hidden/.test(html), 'relay 面板存在且默认隐藏')
  assert.ok(html.includes('id="relayBridge"'), '未绑定引导条')
  assert.ok(html.includes('id="svcPublicRow"'), '公网地址行')
  assert.ok(html.includes('id="svcPublicUrl"'), '公网地址展示位')
  assert.ok(html.includes('RELAY_API_BASE'), 'oneNat 片段脚本已内联')
  // 面板与标签互为 aria 控制
  assert.ok(html.includes('aria-controls="relayPanel"'))
  // 脚本标签配平（片段 <script> 与宿主 <script> 均成对闭合）
  assert.equal((html.match(/<script/g) || []).length, (html.match(/<\/script>/g) || []).length)
})

test('设置页无 WorkBuddy 耦合；宿主名/CLI 名为 pi 侧', () => {
  const html = generateApiKeysHtml('/api/v1', '/tmp/admin-token', false, '0.4.0')
  assert.ok(!/workbuddy/i.test(html), '不得残留 WorkBuddy 耦合（dsh 专有）')
  assert.ok(html.includes('pi-onenat'), 'CLI 提示命令名应为 pi-onenat')
  assert.ok(html.includes('公网中继 · oneNat'), '标签文案')
  assert.ok(!/zcode-onenat/.test(html), '不得残留 zcode 侧 CLI 名')
})

test('renderOnenatRelayTab 输出自包含片段（样式 + 面板 + 脚本；local-token 自引导）', () => {
  const frag = renderOnenatRelayTab({ prefix: '/api/v1', cliName: 'pi-onenat', hostLabel: 'pi-web-service' })
  for (const marker of ['<style', 'id="relayPanel"', '<script', 'local-token', 'pi-onenat']) {
    assert.ok(frag.includes(marker), `片段应包含 ${marker}`)
  }
  assert.ok(!/dsh-onenat/.test(frag), 'CLI 命令名不得残留 dsh 侧缺省')
})

test('pi-onenat --help 可运行且列出 login|status|logout|logs', async () => {
  const { stdout } = await execFileAsync(process.execPath, [join(repoRoot, 'server', 'onenat-cli.mjs'), '--help'], {
    env: { ...process.env, PI_WS_DATA_DIR: repoRoot }, // 指向仓库目录（只读帮助，不触网）
    timeout: 15000,
  })
  for (const cmd of ['login', 'status', 'logout', 'logs']) {
    assert.ok(stdout.includes(cmd), `--help 应包含 ${cmd}`)
  }
  assert.ok(stdout.includes('pi-onenat'), '帮助应以 binName 开头')
})
