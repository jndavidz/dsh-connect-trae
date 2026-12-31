import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTraeTransport,
  unsealAgentV5BodyForTest,
  TRAE_AGENT_V5_CLIENT,
  TRAE_SOLO_CHAT_PATH,
  TRAE_SOLO_MODELS_PATH,
} from '../src/index.ts'

const fingerprint = {
  zone: 'home',
  machineId: 'a'.repeat(64),
  deviceId: '100000000000001',
  appVersion: '3.4.46',
  buildVersion: '2.3.119685',
  osVersion: 'Windows 10.0.26100',
  deviceBrand: 'Lenovo',
  deviceCpu: 'Intel',
  platform: 'Win',
  deviceType: 'windows',
  userRegion: 'CN',
}

const token = {
  token: 'demo-access-token',
  userId: '100000000000000001',
  refreshToken: 'demo-refresh-token',
  expiredAt: '2099-01-01T00:00:00Z',
  host: 'https://api.trae.cn',
}

function v5Sse(frames: Array<[string, Record<string, unknown>]>): Response {
  return new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function v3Sse(frames: Array<[string, Record<string, unknown>]>): Response {
  return new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createTraeTransport contract', () => {
  it('accepts { token, fingerprint, zone } and chats over v5 with 3.4.44/20261222 headers', async () => {
    const calls: Array<{ url: string, headers: Record<string, string>, body: string }> = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: String(init?.body ?? ''),
      })
      return v5Sse([
        ['output_text_delta', { delta: 'pong' }],
        ['token_usage', { prompt_tokens: 3, completion_tokens: 1 }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    expect(transport.zone).toBe('home')
    expect(transport.edition).toBe('cn')
    expect(transport.region).toBe('cn')
    expect(transport.accountId()).toMatch(/^[0-9a-f]{24}$/)

    const result = await transport.chatStream({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'demo question' }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"response":"pong"')
    expect(text).toContain('"finish_reason":"stop"')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://trae-api-cn.mchost.guru/api/agent/v5/generate')
    const headers = calls[0]!.headers
    expect(headers['x-app-version']).toBe(TRAE_AGENT_V5_CLIENT.version)
    expect(headers['x-app-version-code']).toBe(TRAE_AGENT_V5_CLIENT.code)
    expect(headers['x-device-id']).toBe(fingerprint.deviceId)
    expect(headers['x-machine-id']).toBe(fingerprint.machineId)
    expect(headers['x-request-pin']).toMatch(/^[0-9a-f]{16}$/)
    expect(calls[0]!.body).not.toContain('demo question')
    const plain = JSON.parse(unsealAgentV5BodyForTest(
      calls[0]!.body,
      headers['x-request-pin'] ?? '',
      headers['x-requested-at'] ?? '',
    )) as Record<string, unknown>
    expect(JSON.stringify(plain)).toContain('demo question')
  })

  it('falls back from v5 403/4011/U002 to agent-v3 create_agent_task', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      urls.push(url)
      if (url.includes('/api/agent/v5/generate')) {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (url.includes('/api/agent/v3/create_agent_task')) {
        return v3Sse([
          ['thought', { thought: 'v3-pong' }],
          ['turn_completion', { finish_reason: 'stop', task_completion: true }],
        ])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const result = await transport.chatStream({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('v3-pong')
    expect(text).toContain('"finish_reason":"stop"')
    expect(urls.map(url => new URL(url).pathname)).toEqual([
      '/api/agent/v5/generate',
      '/api/agent/v3/create_agent_task',
    ])
  })

  it('retries v5 with a halved budget on HTTP 4026', async () => {
    const calls: Array<{ url: string, body: string }> = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, body: String(init?.body ?? '') })
      if (calls.length === 1) {
        return new Response(JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' }), { status: 400 })
      }
      return v5Sse([
        ['output_text_delta', { delta: 'ok-after-shrink' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const longText = 'long context block '.repeat(4000)
    const result = await transport.chatStream({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: 'first task ' + longText },
        { role: 'user', content: longText },
        { role: 'user', content: 'latest question' },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('ok-after-shrink')
    expect(calls).toHaveLength(2)
    expect(calls.every(call => call.url.includes('/api/agent/v5/generate'))).toBe(true)
    expect(calls[0]!.body).not.toBe(calls[1]!.body)
  })

  it('clears v5 context/history/usage before retrying an in-stream 4026', async () => {
    let count = 0
    const fetchImpl = (async () => {
      count += 1
      if (count === 1) {
        return new Response(
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_stale' })}\n\n`
          + `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_stale' } })}\n\n`
          + `event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 111, completion_tokens: 11 })}\n\n`
          + `event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return v5Sse([
        ['output_text_delta', { delta: 'after-reset' }],
        ['token_usage', { prompt_tokens: 2, completion_tokens: 1 }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const result = await transport.chatStream({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('after-reset')
    expect(text).not.toContain('111')
    expect(text).not.toContain('ctx_stale')
    expect(text).toContain('"finish_reason":"stop"')
    expect(count).toBe(2)
  })

  it('falls back to legacy llm_utils_chat when v5 and v3 both refuse with 403/4011/U002', async () => {
    const calls: Array<{ path: string, body: string }> = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      calls.push({ path, body: String(init?.body ?? '') })
      if (path === TRAE_SOLO_CHAT_PATH) {
        return new Response('event: output\ndata: {"response":"legacy-pong"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const result = await transport.chatStream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('legacy-pong')
    expect(calls.map(call => call.path)).toEqual([
      '/api/agent/v5/generate',
      '/api/agent/v3/create_agent_task',
      TRAE_SOLO_CHAT_PATH,
    ])
    const legacyBody = JSON.parse(calls[2]!.body) as Record<string, unknown>
    expect(legacyBody['function']).toBe('solo_work_lite')
    expect(legacyBody['config_name']).toBe('glm-5.2')
  })

  it('reports a plain 403/4011 rate limit as soft_rate without replaying other transports', async () => {
    let count = 0
    const fetchImpl = (async () => {
      count += 1
      return new Response(JSON.stringify({ code: 4011, message: 'rate limited' }), { status: 403 })
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const result = await transport.chatStream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] })
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(count).toBe(1)
  })

  it('reads the live model catalog from get_detail_param', async () => {
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    let seenAuth = ''
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seenAuth = new Headers(init?.headers).get('Authorization') ?? ''
      return new Response(JSON.stringify({
        config_info_list: [{
          config_name: 'Doubao-Seed-Code',
          display_config: { display_name: 'Doubao-Seed-Code' },
          model_detail_list: [{ model_name: 'demo__dev', prompt_max_tokens: 262144, max_tokens: 32768 }],
          display_contact_config: JSON.stringify({
            consumption_rate: { enable: true, data: { rate: 0.06 } },
            access: { enable: true, data: { identity_list: [0] } },
          }),
          usage: 'chat_completion',
          config_source: 1,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const models = await transport.catalog()
    expect(new URL(seenUrl).pathname).toBe(TRAE_SOLO_MODELS_PATH)
    expect(seenBody['function']).toBe('solo_agent_remote')
    expect(seenAuth).toBe('Cloud-IDE-JWT demo-access-token')
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: 'Doubao-Seed-Code',
      name: 'Doubao-Seed-Code',
      contextWindow: 262144,
      maxTokens: 32768,
      creditMultiplier: 0.06,
      function: 'solo_agent_remote',
    })
  })

  it('refreshes the token with a DeviceProof signature and updates later chats', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }) as unknown as { privateKey: string, publicKey: string }
    const privateKeyPEM = privateKey
    const publicKeyPEM = publicKey
    let refreshUrl = ''
    let refreshBody: Record<string, any> = {}
    let chatAuth = ''
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('ExchangeToken')) {
        refreshUrl = url
        refreshBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>
        return new Response(JSON.stringify({
          Result: {
            Token: 'renewed-access-demo',
            RefreshToken: 'renewed-refresh-demo',
            TokenExpireAt: Date.now() + 3_600_000,
            RefreshExpireAt: Date.now() + 86_400_000,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      chatAuth = (new Headers(init?.headers)).get('Authorization') ?? ''
      return v5Sse([
        ['output_text_delta', { delta: 'after-refresh' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }))
    const transport = createTraeTransport({
      token,
      fingerprint: { ...fingerprint, deviceKeyPair: { privateKeyPEM, publicKeyPEM } },
      zone: 'home',
    })
    const outcome = await transport.refreshToken()
    expect(refreshUrl).toBe('https://api.trae.cn/trae/api/v3/oauth/ExchangeToken')
    expect(refreshBody['RefreshToken']).toBe('demo-refresh-token')
    expect(typeof refreshBody['DeviceProof']?.['Signature']).toBe('string')
    expect(refreshBody['DeviceInfo']?.['DeviceID']).toBe(fingerprint.deviceId)
    expect(outcome.accessToken).toBe('renewed-access-demo')
    expect(transport.credential()).toMatchObject({
      accessToken: 'renewed-access-demo',
      refreshToken: 'renewed-refresh-demo',
      edition: 'cn',
    })
    const chat = await transport.chatStream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] })
    expect(chat.ok).toBe(true)
    if (!chat.ok) return
    await chat.response.text()
    expect(chatAuth).toBe('Cloud-IDE-JWT renewed-access-demo')
  })
})

describe('sessionUsage lookup (read-only billing record)', () => {
  it('posts session_id to get_session_usage and parses extra_info cache counters', async () => {
    const calls: Array<{ url: string, method: string, body: string }> = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, method: String(init?.method || 'GET'), body: String(init?.body ?? '') })
      return new Response(JSON.stringify({
        user_usage_group_by_session: {
          session_id: 'sess_demo_1',
          extra_info: { input_token: 8192, output_token: 5, cache_read_token: 4096, cache_write_token: 12 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    const record = await transport.sessionUsage('sess_demo_1')
    expect(record).toEqual({ inputTokens: 8192, outputTokens: 5, cacheReadTokens: 4096, cacheWriteTokens: 12 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://trae-api-cn.mchost.guru/api/v1/commercial/get_session_usage')
    expect(calls[0]!.method).toBe('POST')
    expect(JSON.parse(calls[0]!.body)).toEqual({ session_id: 'sess_demo_1' })
  })

  it('fails open on non-OK, malformed or mismatched records', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      user_usage_group_by_session: { session_id: 'other_session', extra_info: { input_token: 100, output_token: 5, cache_read_token: 1 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
    expect(await transport.sessionUsage('sess_demo_1')).toBeUndefined()
    expect(await transport.sessionUsage('')).toBeUndefined()
  })
})

