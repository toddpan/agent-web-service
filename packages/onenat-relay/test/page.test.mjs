// page.test.mjs — 设置页片段：关键 DOM 符号、三步引导、公网地址展示、无 WorkBuddy 耦合、
// 内联脚本可解析（new Function 零语法错误）、cliName/hostLabel/publicApiUrl 参数化。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  renderOnenatRelayStyles,
  renderOnenatRelayTabButton,
  renderOnenatRelayBridgeBanner,
  renderOnenatRelayPublicRow,
  renderOnenatRelayPanel,
  renderOnenatRelayScript,
  renderOnenatRelayTab,
  ONENAT_PROJECT_URL,
} from '../src/page.mjs'

const tab = renderOnenatRelayTab({ prefix: '/api/v1' })

test('tab fragment contains the oneNat project, three-step guide, device code UI and status polling', () => {
  assert.ok(tab.includes(ONENAT_PROJECT_URL), 'must guide users to the oneNat project')
  assert.ok(tab.includes('id="relayPanel"'), 'must render oneNat Relay tab panel')
  assert.ok(tab.includes('id="relayStepsGuide"'), 'must render the guide')
  assert.ok(tab.includes('1. 生成设备码'), 'three-step guide step 1')
  assert.ok(tab.includes('2. 网页登录确认'), 'three-step guide step 2')
  assert.ok(tab.includes('3. 自动上线'), 'three-step guide step 3')
  assert.ok(tab.includes('id="relayUserCode"'), 'must render device code UI')
  assert.ok(tab.includes('id="relayVerifyLink"'), 'must render oneNat verification link')
  assert.ok(tab.includes('id="relayUnboundForm"'), 'unbound state form')
  assert.ok(tab.includes('id="relayPendingBox"'), 'pending state box')
  assert.ok(tab.includes('id="relayBoundBox"'), 'bound state box')
  assert.ok(tab.includes('id="relayClientDetails"'), 'client maintenance details')
  assert.ok(tab.includes('id="relayLogs"'), 'client logs area')
  assert.ok(tab.includes('formatRelayApiUrl'), 'must format public API URL with prefix')
  assert.ok(tab.includes("fetch(RELAY_API_BASE + '/onenat-relay/local-token'"), 'boot must fetch the local setup token')
  assert.ok(tab.includes('X-Relay-Setup-Token'), 'requests must carry the local setup token')
  assert.ok(tab.includes("localStorage.setItem('dsh_settings_main_tab'"), 'tab restore parity with dsh')
})

test('tab fragment has zero WorkBuddy coupling and self-contained styling/script', () => {
  assert.equal(/workbuddy/i.test(tab), false, 'must not reference WorkBuddy')
  assert.equal(/dsh-onenat\b/.test(tab), false, 'must not hardcode the dsh CLI name')
  assert.ok(tab.includes('<style>'), 'styles must be inlined')
  assert.ok(tab.includes('<script>'), 'script must be inlined')
  for (const code of [...tab.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])) {
    assert.doesNotThrow(() => new Function(code), 'inline script must parse cleanly')
  }
})

test('status().publicApiUrl is preferred over the client-side computation', () => {
  assert.ok(tab.includes('data.publicApiUrl'), 'renderRelay must prefer status publicApiUrl')
  assert.ok(tab.includes("if (RELAY_STATE && RELAY_STATE.publicApiUrl) return RELAY_STATE.publicApiUrl;"), 'currentRelayApiUrl must prefer it too')
})

test('panel publicApiUrl prefills the bound-state URL and enables copy', () => {
  const withUrl = renderOnenatRelayPanel({ publicApiUrl: 'https://node.natpass.yikaihui.com/api/v1' })
  assert.ok(withUrl.includes('https://node.natpass.yikaihui.com/api/v1'))
  assert.ok(withUrl.includes('<code class="inline svc-url" id="relayPublicUrl">https://node.natpass.yikaihui.com/api/v1</code>'))
  assert.ok(withUrl.includes('id="relayCopyUrlBtn" onclick="copyRelayApiUrl()" >复制</button>'), 'copy button enabled')
  const withoutUrl = renderOnenatRelayPanel({})
  assert.ok(withoutUrl.includes('id="relayPublicUrl">等待隧道上线…'))
  assert.ok(withoutUrl.includes('onclick="copyRelayApiUrl()" disabled>复制'))
})

test('cliName parameterizes the terminal hint; defaultServerUrl prefills input and console links', () => {
  const panel = renderOnenatRelayPanel({ cliName: 'zcode-onenat', defaultServerUrl: 'https://my-onenat.example.com' })
  assert.ok(panel.includes('<code class="inline">zcode-onenat login</code>'))
  assert.ok(panel.includes('placeholder="https://my-onenat.example.com"'))
  assert.ok(panel.includes('href="https://my-onenat.example.com" data-nav="external"'))
  assert.equal(renderOnenatRelayPanel({}).includes('dsh-onenat'), false)
})

test('script takes the API prefix and the helper exports keep dsh DOM ids', () => {
  assert.ok(renderOnenatRelayScript({ prefix: '/api/v2' }).includes('var RELAY_API_BASE = "/api/v2"'))
  assert.equal(renderOnenatRelayScript({ prefix: '' }).includes('var RELAY_API_BASE = ""'), true)
  const button = renderOnenatRelayTabButton()
  assert.ok(button.includes('id="mainTab-relay"'))
  assert.ok(button.includes('id="mainTabRelayDot"'))
  assert.ok(button.includes('switchMainTab(\'relay\')'))
  const bridge = renderOnenatRelayBridgeBanner()
  assert.ok(bridge.includes('id="relayBridge"'))
  assert.ok(bridge.includes('id="relayBridgeAction"'))
  const pubRow = renderOnenatRelayPublicRow()
  assert.ok(pubRow.includes('id="svcPublicRow"'))
  assert.ok(pubRow.includes('id="svcPublicUrl"'))
  assert.ok(pubRow.includes('id="btnSvcPublicCopy"'))
})

test('styles carry the relay classes and the fallback url-row family', () => {
  const css = renderOnenatRelayStyles()
  assert.ok(css.includes('.relay-code'), 'device code card style')
  assert.ok(css.includes('.main-tab[aria-selected="true"]'), 'tab style')
  assert.ok(css.includes('.relay-dot.is-online'), 'status dot style')
  assert.ok(css.includes('#relayStatusMsg:empty'), 'empty status message style')
  assert.ok(css.includes('.svc-url-block'), 'fallback block (zcode page lacks it)')
  assert.ok(css.includes('.url-row'), 'fallback url-row')
  assert.ok(css.includes('.svc-url.is-preview'), 'preview state')
})
