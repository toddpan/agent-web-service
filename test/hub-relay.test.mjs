import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { HubOnenatRelay } from '../lib/hub-relay.mjs'

function fakeTunnel(clientId = 'agent-hub-test-00001') {
  let state = {
    configured: false,
    managed: false,
    installed: true,
    running: false,
    phase: 'stopped',
    clientId,
    tunnelId: '',
    mappings: [],
    error: '',
  }
  const calls = []
  return {
    calls,
    async status() { return { ...state } },
    async startManaged(input) {
      calls.push({ op: 'startManaged', input })
      state = {
        ...state,
        configured: true,
        managed: true,
        running: true,
        phase: 'connecting',
        tunnelId: input.tunnelId,
        mappings: input.mappings || [],
      }
      return { ...state }
    },
    async updateRemoteState(input) {
      calls.push({ op: 'updateRemoteState', input })
      state = {
        ...state,
        phase: input.online ? 'online' : 'connecting',
        mappings: input.mappings || state.mappings,
      }
      return { ...state }
    },
    async stop() {
      calls.push({ op: 'stop' })
      state = { ...state, running: false, phase: 'stopped', mappings: [] }
    },
    async close() { await this.stop() },
    tailLogs() { return ['[fake] tunnel ready'] },
  }
}

test('HubOnenatRelay binds once and syncs multiple CLI apps onto one tunnel', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aws-hub-test-'))
  const requests = []
  const tunnel = fakeTunnel('agent-hub-test-00001')
  let activeMappings = [
    { slot: 'pi', app_key: 'pi', app_name: 'PI', app_type: 'agent-web-service', protocol: 'https', local_port: 3091, api_key: 'pi_k1' },
    { slot: 'claude-code', app_key: 'claude-code', app_name: 'Claude Code', app_type: 'agent-web-service', protocol: 'https', local_port: 3082, api_key: 'cc_k1' },
  ]

    let tokenPollCount = 0
    const fetcher = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    requests.push({ url: String(url), method: init.method || 'GET', headers: init.headers, body })
    if (String(url).endsWith('/api/device/code')) {
      return new Response(JSON.stringify({
        device_code: 'dev-code-123',
        user_code: 'ABCD-1234',
        verification_uri: 'https://nat.example.com/device',
        verification_uri_complete: 'https://nat.example.com/device?code=ABCD-1234',
        expires_in: 600,
        interval: 2,
      }), { status: 200 })
    }
    if (String(url).endsWith('/api/device/token')) {
      tokenPollCount++
      if (tokenPollCount === 1) {
        return new Response(JSON.stringify({ status: 'authorization_pending', interval: 3 }), { status: 200 })
      }
      return new Response(JSON.stringify({
        status: 'approved',
        device_token: 'ond-hub-secret-token',
        owner: 'alice',
        name: 'MyMac',
      }), { status: 200 })
    }
    if (String(url).endsWith('/api/client/bootstrap')) {
      return new Response(JSON.stringify({
        tunnel_id: 'tun-hub-99',
        client_id: body.client_id,
        name: body.name,
        online: true,
        config: 'server_addr: "nat.example.com:4443"\nauth_token: "ngk-single"\ntunnels: {}\n',
        mappings: (body.mappings || []).map((m, i) => ({
          slot: m.slot,
          app_key: m.app_key,
          app_name: m.app_name,
          mapping_id: 'map-' + m.slot,
          local_port: m.local_port,
          subdomain: `${m.slot}-sub${i}`,
          public_url: `https://${m.slot}-sub${i}.nat.example.com`,
        })),
      }), { status: 200 })
    }
    if (String(url).includes('/api/client/status')) {
      return new Response(JSON.stringify({
        tunnel_id: 'tun-hub-99',
        online: true,
        mappings: activeMappings.map((m, i) => ({
          slot: m.slot,
          app_key: m.app_key,
          app_name: m.app_name,
          mapping_id: 'map-' + m.slot,
          local_port: m.local_port,
          public_url: `https://${m.slot}-sub${i}.nat.example.com`,
        })),
      }), { status: 200 })
    }
    if (String(url).endsWith('/api/client/revoke')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  try {
    const relay = new HubOnenatRelay({
      hubDir: tmpDir,
      defaultServerUrl: 'https://nat.example.com',
      fetch: fetcher,
      tunnel,
      getMappings: async () => activeMappings,
    })

    // 1. Single device auth flow
    const started = await relay.startDeviceAuth({ name: 'MyMac' })
    assert.equal(started.phase, 'awaiting_approval')
    assert.equal(started.pending?.userCode, 'ABCD-1234')
    assert.equal(requests[0].body.app_type, 'agent-web-service')

    // 2. First poll receives authorization_pending (must stay awaiting_approval), second poll approves
    await relay.pollOnce()
    const stPending = await relay.status()
    assert.equal(stPending.phase, 'awaiting_approval')
    assert.equal(stPending.error, '')
    await relay.pollOnce()
    const st1 = await relay.status()
    assert.equal(st1.bound, true)
    assert.equal(st1.phase, 'online')
    assert.equal(st1.tunnelId, 'tun-hub-99')
    assert.equal(st1.mappings.length, 2)
    assert.equal(st1.mappings[0].publicApiUrl, 'https://pi-sub0.nat.example.com/api/v1')
    assert.equal(st1.mappings[1].publicApiUrl, 'https://claude-code-sub1.nat.example.com/api/v1')

    // 3. Add Codex later -> hot-sync WITHOUT re-login!
    activeMappings = [
      ...activeMappings,
      { slot: 'codex', app_key: 'codex', app_name: 'Codex', app_type: 'agent-web-service', protocol: 'https', local_port: 3083, api_key: 'cdx_k1' },
    ]
    const st2 = await relay.syncMappings()
    assert.equal(st2.mappings.length, 3)
    assert.equal(st2.mappings[2].appKey, 'codex')
    assert.equal(requests.filter(r => r.url.endsWith('/api/device/code')).length, 1) // still only 1 login!

    // 4. Unbind cleanly revokes device token and stops tunnel
    const st3 = await relay.unbind()
    assert.equal(st3.bound, false)
    assert.equal(st3.phase, 'unbound')
    assert.equal(requests.filter(r => r.url.endsWith('/api/client/revoke')).length, 1)
    await relay.close()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
