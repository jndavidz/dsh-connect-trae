/**
 * Trae CN agent-v5 (`/api/agent/v5/generate`) transport.
 *
 * The official 3.4.44 client chats on v5 with a masticate AES-256-GCM sealed
 * body; the older v3 endpoints (`create_agent_task`, `llm_utils_chat`) answer
 * third-party clients with 403 + `4011 access_rejected [U002]` (measured
 * 2026-12-26..27, and live on this workspace's account while v5 answered 200
 * in 1.7s on the same token).
 *
 * Fixtures here use fake credentials only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAgentV5Body,
  buildAgentV5Headers,
  runTraeAgentV5Chat,
  sealAgentV5Body,
  unsealAgentV5BodyForTest,
} from '../src/agent-v5.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: '100000000000000001',
  host: 'https://api.trae.cn',
  userRegion: 'CN',
  expiresAtMs: Date.now() + 3_600_000,
  edition: 'cn',
  source: 'dsh',
}

const identity: TraeIdentity = {
  edition: 'cn',
  deviceId: '100000000000001',
  machineId: 'a'.repeat(64),
  platform: 'win32',
}

function sse(frames: string[]): Response {
  return new Response(frames.map(frame => `data: ${frame}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function agentV3ishEvent(name: string, data: unknown): string {
  return JSON.stringify({ event: name, ...(data as Record<string, unknown>) })
}

async function readSsePayload(response: Response): Promise<string> {
  return await response.text()
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agent-v5 wire format', () => {
  it('seals and unseals AES-256-GCM bodies with x-request-pin and x-requested-at AAD', () => {
    const sealed = sealAgentV5Body('{"hello":"world"}')
    expect(sealed.pin).toMatch(/^[0-9a-f]{16}$/)
    expect(sealed.requestedAt).toMatch(/^\d+$/)
    expect(sealed.body).not.toContain('world')
    expect(unsealAgentV5BodyForTest(sealed.body, sealed.pin, sealed.requestedAt)).toBe('{"hello":"world"}')
  })

  it('sends official 3.4.44 client headers without legacy harness-only fields', () => {
    const raw = buildAgentV5Headers(credential, identity, { body: 'x', pin: '00'.repeat(8), requestedAt: '1700000000' })
    const headers = new Headers(raw)
    expect(headers.get('Authorization')).toBe('Cloud-IDE-JWT demo-access-token')
    expect(headers.get('x-ide-token')).toBe('demo-access-token')
    expect(headers.get('x-app-version')).toBe('3.4.44')
    expect(headers.get('x-app-version-code')).toBe('20261222')
    expect(headers.get('x-ide-version-code')).toBe('20261222')
    expect(headers.get('x-device-id')).toBe(identity.deviceId)
    expect(headers.get('x-request-pin')).toBe('00'.repeat(8))
    expect(headers.has('x-plugin-channel')).toBe(false)
    expect(headers.has('x-cloudide-token')).toBe(false)
    expect(headers.has('request-traffic-type')).toBe(false)
  })

  it('builds a solo_agent v5 body carrying the user prompt and client MCP tools', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello from demo' }],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } }],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const rc = body['run_context'] as Record<string, unknown>
    const agent = rc['agent'] as Record<string, unknown>
    expect(agent['model_name']).toBe('deepseek-v4.1-flash')
    expect(agent['agent_type']).toBe('solo_agent')
    const cap = rc['capabilities'] as Record<string, unknown>
    expect(cap['available_tool_list']).toEqual(['ToolSearch', 'DeferExecuteTool'])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const msgs = um['messages'] as Array<Record<string, unknown>>
    expect(JSON.stringify(msgs)).toContain('Hello from demo')
    // Every random id is filled, no PLACEHOLDER left.
    expect(JSON.stringify(body)).not.toContain('PLACEHOLDER')
  })

  it('normalizes draft-3 tool schemas before sending them to v5', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: {
        type: 'object', properties: { path: { type: 'string', required: true } },
      } } }],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const cap = (body['run_context'] as Record<string, any>)['capabilities']
    const schema = JSON.parse(cap['mcp_tools'][0].tools[0].input_schema) as Record<string, any>
    expect(schema['required']).toEqual(['path'])
    expect(schema['properties']['path']).not.toHaveProperty('required')
  })

  it('clears the reference home directory and numbers only current-turn images', () => {
    const image = { type: 'image_url', image_url: { url: 'https://example.com/demo.png' } }
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: [image] },
        { role: 'assistant', content: 'seen' },
        { role: 'user', content: [image] },
      ],
    }, 'deepseek-v4.1-flash', credential, identity, ['image-current'])
    const variables = JSON.parse((body['run_context'] as Record<string, any>)['base_render_context']['render_context']['variables']) as Record<string, unknown>
    const text = String((body['input'] as Record<string, any>)['user_message']['messages'][0].text_content)
    expect(variables['home_dir']).toBe('')
    expect(text).toContain('[历史图片]')
    expect(text).toContain('[Image #1]')
    expect(text).not.toContain('[Image #2]')
  })

  it('trims an oversized conversation under the v5 compaction budget while keeping system, first task and latest tail', () => {
    const longBlock = '详细说明文本段落。'.repeat(2500) // ~10k CJK chars per message
    const messages = [
      { role: 'system', content: 'SYSTEM_RULE_MARKER' },
      { role: 'user', content: 'FIRST_TASK_MARKER ' + longBlock },
      ...Array.from({ length: 30 }, (_, i) => ({ role: 'user', content: `MSG_${i}_` + longBlock })),
      { role: 'user', content: 'LATEST_USER_MARKER' },
    ]
    const body = buildAgentV5Body({ model: 'kimi-k3.2-flash', messages }, 'kimi-k3.2-flash', credential, identity, [])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const text = String((um['messages'] as Array<Record<string, unknown>>)[0]?.['text_content'] ?? '')
    // Well below the ~190k-token compaction cliff (~0.6 token per CJK char).
    expect(text.length).toBeLessThan(320_000)
    expect(text).toContain('SYSTEM_RULE_MARKER')
    expect(text).toContain('FIRST_TASK_MARKER')
    expect(text).toContain('LATEST_USER_MARKER')
    expect(text).toContain('Earlier messages were omitted')
  })

  it('tells the model to continue from tool outputs instead of replaying the call', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: 'Echo hello' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'demo_echo', arguments: '{"text":"hello"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', name: 'demo_echo', content: 'hello' },
      ],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const text = String((um['messages'] as Array<Record<string, unknown>>)[0]?.['text_content'] ?? '')
    expect(text).toContain('## Conversation Transcript')
    expect(text).toContain('Continue directly from the latest tool outputs above')
  })
})

describe('runTraeAgentV5Chat', () => {
  function clientWithFetch(fetchImpl: typeof fetch, options: Record<string, unknown> = {}) {
    return {
      fetchImpl,
      options: {
        credential: async () => credential,
        identity: async () => identity,
        route: 'solo' as const,
        ...options,
      },
    }
  }

  it('streams text and usage from v5 events translated to the plugin SSE format', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('output_text_delta', { delta: 'OK' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 5, completion_tokens: 1 }),
      agentV3ishEvent('request_completion', { status: 'completed' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Reply OK' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"OK"')
    expect(text).toContain('"finish_reason":"stop"')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const callUrl = String(vi.mocked(fetchImpl).mock.calls[0]?.[0])
    expect(callUrl).toBe('https://trae-api-cn.mchost.guru/api/agent/v5/generate')
  })

  it('ignores internal sub-agent events until the parent run completes', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('history', { parent_agent_run_id: 'sub_1', history: { history_id: 'hist_sub' } }),
      agentV3ishEvent('output_text_delta', { parent_agent_run_id: 'sub_1', delta: 'SUBAGENT_NOISE' }),
      agentV3ishEvent('tool_call_delta', { parent_agent_run_id: 'sub_1', tool_call_id: 'sub_call', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('token_usage', { parent_agent_run_id: 'sub_1', prompt_tokens: 999, completion_tokens: 999 }),
      agentV3ishEvent('request_completion', { parent_agent_run_id: 'sub_1', status: 'completed', finish_reason: 'stop' }),
      agentV3ishEvent('output_text_delta', { delta: 'parent answer' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 5, completion_tokens: 1 }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('parent answer')
    expect(text).not.toContain('SUBAGENT_NOISE')
    expect(text).not.toContain('sub_call')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).toContain('"prompt_tokens":5')
    expect(text).not.toContain('999')
  })

  it('does not turn a child completion plus parent EOF into a successful stop', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('request_completion', { parent_agent_run_id: 'sub_1', status: 'completed', finish_reason: 'stop' }),
      agentV3ishEvent('output_text_delta', { delta: 'partial parent answer' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('partial parent answer')
    expect(text).toContain('V5_STALL')
    expect(text).toContain('"stallReason":"eof_without_completion"')
    expect(text).toContain('"emittedOutput":true')
    expect(text).toContain('"finishReason":""')
    expect(text).not.toContain('"finish_reason":"stop"')
  })

  it('unwraps DeferExecuteTool calls into declared client tool calls', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo ' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: 'hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Run echo hi' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('echo hi')
    expect(text).not.toContain('DeferExecuteTool')
    expect(text).toContain('"finish_reason":"tool_calls"')
  })

  it('follows ToolSearch rounds internally and answers the next round with context_id', async () => {
    const calls: Array<{ url: string, body: string, headers: Record<string, string> }> = []
    const responses = [
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_demo_1' })}`,
        `event: history\ndata: ${JSON.stringify({ history: {
          history_id: 'hist_1',
          conversation_id: 'server-conversation-1',
          agent_run_id: 'arun_server_1',
        } })}`,
        `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'ts1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      sse([
        agentV3ishEvent('output_text_delta', { delta: 'done' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Use bash' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"done"')
    expect(calls).toHaveLength(2)
    const secondPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body,
      calls[1]!.headers['x-request-pin'] ?? '',
      calls[1]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    expect(secondPlain['context_id']).toBe('ctx_demo_1')
    expect(secondPlain['history_id_list']).toEqual(['hist_1'])
    expect(JSON.stringify(secondPlain['input'])).toContain('bash')
    const firstPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[0]!.body,
      calls[0]!.headers['x-request-pin'] ?? '',
      calls[0]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    expect(secondPlain['turn']['user_message_id']).toBe(firstPlain['turn']['user_message_id'])
    // The gateway binds the context to the ids it created, not the random ids
    // from the initial request. Reusing the latter fails with 5100013
    // "context scope does not match the request" on the ToolSearch continuation.
    expect(secondPlain['turn']).toMatchObject({
      conversation_id: 'server-conversation-1',
      agent_run_id: 'arun_server_1',
    })
  })

  it('returns soft_rate on 4011/4019/402 and never loops on an honest 429', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 429 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, kind: 'soft_rate' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('returns undefined on a 403 U002 refusal so the caller can try agent-v3', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('keeps a generic 403/4011 rate limit final instead of replaying other transports', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'rate limited' }), { status: 403 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each(['tool_calls', 'stop'] as const)('closes a mixed discovery round ending in %s in place and delivers only the re-issued real call', async finishReason => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_mixed' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_mixed', conversation_id: 'conv_mixed', agent_run_id: 'arun_mixed' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('token_usage', { prompt_tokens: 10, completion_tokens: 2 }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: finishReason }),
      ]),
      sse([
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi again"}}' }),
        agentV3ishEvent('token_usage', { prompt_tokens: 12, completion_tokens: 3 }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(calls).toHaveLength(2)
    const continuation = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body, calls[1]!.headers['x-request-pin'] ?? '', calls[1]!.headers['x-requested-at'] ?? '',
    ))
    expect(continuation['context_id']).toBe('ctx_mixed')
    expect(continuation['history_id_list']).toEqual(['hist_mixed'])
    expect(continuation['turn']).toMatchObject({ conversation_id: 'conv_mixed', agent_run_id: 'arun_mixed' })
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, unknown>>
    expect(results.map(item => item['tool_call_id'])).toEqual(['search_1', 'call_1'])
    expect(results.map(item => item['tool_name'])).toEqual(['ToolSearch', 'DeferExecuteTool'])
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(String(results[1]!['content'])).toBe('这一轮包含工具发现，你的 bash 调用本轮未执行；工具定义已返回，请现在重新发起。')
    expect(text.match(/"name":"bash"/g)).toHaveLength(1)
    expect(text).toContain('echo hi again')
    expect(text).not.toContain('call_1"')
    expect(text).not.toContain('search_1')
    expect(text).not.toContain('ToolSearch')
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(text).toContain('"prompt_tokens":12')
    expect(text).toContain('"completion_tokens":5')
  })

  it('keeps a hard finish reason for a mixed discovery round without executing tools', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'network_error' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"finish_reason":"network_error"')
    expect(text).not.toContain('"tool_calls"')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('keeps a mixed discovery continuation in the same DSH v5 context and the next DSH turn starts fresh', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_mixed' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_mixed', conversation_id: 'conv_mixed', agent_run_id: 'arun_mixed' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([agentV3ishEvent('output_text_delta', { delta: 'done' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const client = clientWithFetch(fetchImpl)
    const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }]
    const first = await runTraeAgentV5Chat(client, JSON.stringify({ model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }], tools }))
    expect(first?.ok).toBe(true)
    if (first === undefined || !first.ok) return
    const firstText = await readSsePayload(first.response)
    expect(firstText).toContain('"id":"call_2"')
    expect(firstText).not.toContain('call_1"')
    const second = await runTraeAgentV5Chat(client, JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }] },
        { role: 'tool', tool_call_id: 'call_2', name: 'bash', content: 'hi' },
      ],
      tools,
    }))
    expect(second?.ok).toBe(true)
    if (second === undefined || !second.ok) return
    expect(await readSsePayload(second.response)).toContain('done')
    expect(calls).toHaveLength(3)
    const decrypt = (index: number): Record<string, any> => JSON.parse(unsealAgentV5BodyForTest(
      calls[index]!.body, calls[index]!.headers['x-request-pin'] ?? '', calls[index]!.headers['x-requested-at'] ?? '',
    ))
    const firstBody = decrypt(0)
    const continuationBody = decrypt(1)
    const secondBody = decrypt(2)
    expect(continuationBody['context_id']).toBe('ctx_mixed')
    expect(continuationBody['history_id_list']).toEqual(['hist_mixed'])
    expect(continuationBody['turn']).toMatchObject({ conversation_id: 'conv_mixed', agent_run_id: 'arun_mixed' })
    expect(secondBody['history_id_list']).toEqual([])
    expect(secondBody).not.toHaveProperty('context_id')
    expect(secondBody['turn']['conversation_id']).not.toBe(firstBody['turn']['conversation_id'])
  })

  it('answers every source call of a multi-search multi-tool mixed round and delivers only the re-issued tools', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_multi' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_multi', conversation_id: 'conv_multi', agent_run_id: 'arun_multi' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_a', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_b', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["read"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'real_a', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'real_b', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"read","params":{"path":"demo.txt"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'real_c', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo changed"}}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'real_d', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"pwd"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'bash', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'read', parameters: { type: 'object' } } },
      ],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(calls).toHaveLength(2)
    const continuation = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body, calls[1]!.headers['x-request-pin'] ?? '', calls[1]!.headers['x-requested-at'] ?? '',
    ))
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, unknown>>
    expect(results.map(item => item['tool_call_id'])).toEqual(['ts_a', 'ts_b', 'real_a', 'real_b'])
    expect(results.map(item => item['tool_name'])).toEqual(['ToolSearch', 'ToolSearch', 'DeferExecuteTool', 'DeferExecuteTool'])
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(String(results[1]!['content'])).toContain('## read')
    expect(String(results[2]!['content'])).toBe('这一轮包含工具发现，你的 bash 调用本轮未执行；工具定义已返回，请现在重新发起。')
    expect(String(results[3]!['content'])).toBe('这一轮包含工具发现，你的 read 调用本轮未执行；工具定义已返回，请现在重新发起。')
    // The model re-issued a changed tool set (two bash calls): deliver exactly that, once.
    expect(text).toContain('"id":"real_c"')
    expect(text).toContain('"id":"real_d"')
    expect(text).not.toContain('real_a"')
    expect(text).not.toContain('real_b"')
    expect(text).not.toContain('ts_a')
    expect(text).not.toContain('ToolSearch')
    expect(text.match(/"name":"bash"/g)).toHaveLength(2)
  })

  it('closes consecutive mixed discovery rounds in the same session and counts discovery rounds', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const logs: Array<{ message: string; detail: unknown }> = []
    const mixedRound = (searchId: string, callId: string): Response => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: searchId, tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: callId, tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_chain' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_chain', conversation_id: 'conv_chain', agent_run_id: 'arun_chain' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      mixedRound('ts_2', 'call_2'),
      sse([
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_3', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const client = {
      fetchImpl,
      options: {
        credential: async () => credential,
        identity: async () => identity,
        route: 'solo' as const,
        log: (message: string, detail?: unknown) => logs.push({ message, detail }),
      },
    }
    const result = await runTraeAgentV5Chat(client, JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(calls).toHaveLength(3)
    const continuation = (index: number): Record<string, any> => JSON.parse(unsealAgentV5BodyForTest(
      calls[index]!.body, calls[index]!.headers['x-request-pin'] ?? '', calls[index]!.headers['x-requested-at'] ?? '',
    ))
    for (const [index, ids] of [[1, ['ts_1', 'call_1']], [2, ['ts_2', 'call_2']]] as const) {
      const body = continuation(index)
      expect(body['context_id']).toBe('ctx_chain')
      expect(body['history_id_list']).toEqual(['hist_chain'])
      expect((body['input']['tool_results']['results'] as Array<Record<string, unknown>>).map(item => item['tool_call_id'])).toEqual(ids)
    }
    const continuationLogs = logs.filter(item => item.message === 'v5 tool continuation').map(item => item.detail as Record<string, unknown>)
    expect(continuationLogs.map(item => item['round'])).toEqual([1, 2])
    expect(continuationLogs.map(item => item['kind'])).toEqual(['discovery', 'discovery'])
    expect(text).toContain('"id":"call_3"')
    expect(text).not.toContain('call_1"')
    expect(text).not.toContain('call_2"')
    expect(text).not.toContain('ts_1')
    expect(text).not.toContain('ts_2')
    expect(text).not.toContain('ToolSearch')
  })

  it('stops a chain of mixed discovery rounds at the discovery continuation limit', async () => {
    const responses: Response[] = []
    for (let n = 0; n < 11; n += 1) {
      const frames = n === 0 ? [agentV3ishEvent('context_config', { context_id: 'ctx_cap' })] : []
      frames.push(
        agentV3ishEvent('tool_call_delta', { tool_call_id: `ts_${n}`, tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: `call_${n}`, tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      )
      responses.push(sse(frames))
    }
    const fetchImpl = vi.fn(async () => responses.shift() ?? new Response('empty', { status: 500 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(fetchImpl).toHaveBeenCalledTimes(11)
    expect(text).toContain('V5_TOOL_DISCOVERY_EXHAUSTED')
    expect(text).not.toContain('"tool_calls"')
    expect(text).not.toContain('"finish_reason":"tool_calls"')
  })

  it('routes a mixed discovery round with an unsupported tool and stop through recovery first', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_mixed_unsupported' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_unsup', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_unsup', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"GenerateImage","params":{"prompt":"x"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ]),
      sse([
        agentV3ishEvent('output_text_delta', { delta: '该工具不可用，改用文字回答。' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(calls).toHaveLength(2)
    const continuation = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body, calls[1]!.headers['x-request-pin'] ?? '', calls[1]!.headers['x-requested-at'] ?? '',
    ))
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, unknown>>
    expect(results.map(item => item['tool_call_id'])).toEqual(['ts_unsup', 'call_unsup'])
    expect(results.map(item => item['tool_name'])).toEqual(['ToolSearch', 'DeferExecuteTool'])
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(String(results[1]!['content'])).toContain('工具未执行')
    expect(String(results[1]!['content'])).toContain('GenerateImage')
    expect(String(results[1]!['content'])).not.toContain('这一轮包含工具发现')
    expect(text).toContain('该工具不可用，改用文字回答。')
    expect(text).not.toContain('ToolSearch')
    expect(text).toContain('"finish_reason":"stop"')
  })

  it('shares one ten-round discovery budget across pure ToolSearch and mixed rounds', async () => {
    const responses: Response[] = []
    for (let n = 0; n < 11; n += 1) {
      const frames = n === 0 ? [agentV3ishEvent('context_config', { context_id: 'ctx_shared_budget' })] : []
      frames.push(agentV3ishEvent('tool_call_delta', { tool_call_id: `ts_${n}`, tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }))
      if (n >= 5) {
        frames.push(agentV3ishEvent('tool_call_delta', { tool_call_id: `call_${n}`, tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }))
      }
      frames.push(agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }))
      responses.push(sse(frames))
    }
    const fetchImpl = vi.fn(async () => responses.shift() ?? new Response('empty', { status: 500 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(fetchImpl).toHaveBeenCalledTimes(11)
    expect(text).toContain('V5_TOOL_DISCOVERY_EXHAUSTED')
    expect(text).not.toContain('"tool_calls"')
  })

  it('honours mixedDiscovery=false by delivering the real tool immediately (legacy rollback)', async () => {
    const logs: Array<{ message: string; detail?: unknown }> = []
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('context_config', { context_id: 'ctx_mixed_off' }),
      agentV3ishEvent('history', { history: { history_id: 'hist_mixed_off', conversation_id: 'conv_mixed_off', agent_run_id: 'arun_mixed_off' } }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_off', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_off', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl, {
      mixedDiscovery: false,
      log: (message: string, detail?: unknown) => { logs.push({ message, detail }) },
    }), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(text).toContain('"tool_calls"')
    expect(text).toContain('call_off')
    expect(text).not.toContain('ToolSearch')
    expect(logs.some(item => item.message.includes('mixedDiscovery off'))).toBe(true)
  })

  it('reports a failed mixed discovery continuation with the prior usage and no client tool calls', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_fail' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_fail', conversation_id: 'conv_fail', agent_run_id: 'arun_fail' } }),
        agentV3ishEvent('token_usage', { prompt_tokens: 21, completion_tokens: 4 }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_fail', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_fail', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      new Response('upstream exploded', { status: 500 }),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(calls).toHaveLength(2)
    expect(text).toContain('"continuationKind":"discovery"')
    expect(text).toContain('"prompt_tokens":21')
    expect(text).toContain('"completion_tokens":4')
    expect(text).not.toContain('"tool_calls"')
    expect(text).not.toContain('ToolSearch')
    expect(text.indexOf('"prompt_tokens":21')).toBeLessThan(text.indexOf('"continuationKind":"discovery"'))
  })

  it('aborts a mixed discovery continuation when the caller aborts while the continuation request is in flight', async () => {
    const controller = new AbortController()
    let callCount = 0
    let continuationSignalAborted = false
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      callCount += 1
      if (callCount === 1) {
        return sse([
          agentV3ishEvent('context_config', { context_id: 'ctx_abort_mixed' }),
          agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_abort', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
          agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_abort', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
          agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
        ])
      }
      const signal = init?.signal
      signal?.addEventListener('abort', () => { continuationSignalAborted = true }, { once: true })
      controller.abort()
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }), controller.signal)
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(callCount).toBe(2)
    expect(continuationSignalAborted).toBe(true)
    expect(text).not.toContain('"tool_calls"')
    expect(text).not.toContain('ToolSearch')
  })

  it('never forwards a tool call that the client did not declare', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }], tool_choice: 'none',
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_UNDECLARED_TOOL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('drops a truncated tool argument stream instead of executing an empty object', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('rejects malformed DeferExecuteTool params instead of executing a wrapped string', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":"not-json"}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('fails the whole batch when one of several tool calls is incomplete', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo ok"}}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('classifies a local image validation failure as a client error', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,not-base64' } }] }],
    }))
    expect(result).toMatchObject({ ok: false, status: 400, kind: 'client' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('preserves a hard finish reason instead of upgrading a partial call to tool_calls', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'network_error' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"finish_reason":"network_error"')
    expect(text).not.toContain('"tool_calls"')
  })

  it('maps a bare HTTP 401 to authentication', async () => {
    const fetchImpl = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 401, kind: 'authentication' })
  })

  it('forwards metadata and cache usage fields needed by billing backfill', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('metadata', { session_id: 'session_demo' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 10, completion_tokens: 2, cache_read_input_tokens: 7, prompt_tokens_details: { cached_tokens: 7 } }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('event: metadata')
    expect(text).toContain('session_demo')
    expect(text).toContain('cache_read_input_tokens')
    expect(text).toContain('cached_tokens')
  })

  it('cancels the upstream reader when the consumer cancels the translated stream', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_cancel' })}\n\n`))
      },
      cancel() { cancelled = true },
    })
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    await result.response.body?.cancel()
    expect(cancelled).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    [401, 'unauthorized', 'authentication'],
    [429, JSON.stringify({ code: 4011, message: 'rate limited' }), 'soft_rate'],
    [500, 'boom', 'server'],
  ] as const)('preserves a continuation HTTP %i failure through the bridge', async (status, body, kind) => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1) {
        return new Response([
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_status' })}`,
          `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_status', conversation_id: 'conv_status', agent_run_id: 'arun_status' } })}`,
          `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_status', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
          `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
        ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(body, { status })
    }) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result).toMatchObject({ ok: false, kind })
    expect(call).toBe(2)
  })

  it('maps a v5 stall to a retryable server failure through the bridge', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    const fetchImpl = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'server' })
  })

  it('aborts a continuation body when the caller aborts after response headers', async () => {
    const controller = new AbortController()
    let secondCall = 0
    let cancelled = false
    let markReading: (() => void) | undefined
    const reading = new Promise<void>(resolve => { markReading = resolve })
    const fetchImpl = vi.fn(async () => {
      secondCall += 1
      if (secondCall === 1) {
        return new Response([
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_abort' })}`,
          `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_abort', conversation_id: 'conv_abort', agent_run_id: 'arun_abort' } })}`,
          `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_abort', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
          `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
        ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const body = new ReadableStream<Uint8Array>({
        pull() { markReading?.(); return new Promise<void>(() => {}) },
        cancel() { cancelled = true },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }), controller.signal)
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    await reading
    controller.abort()
    await result.response.text()
    expect(cancelled).toBe(true)
    expect(secondCall).toBe(2)
  })

  it('retries a stream-level 4026 compaction refusal once with a smaller budget before any output is emitted', async () => {
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      if (bodies.length === 1) {
        return new Response(`event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      return sse([
        agentV3ishEvent('output_text_delta', { delta: 'recovered' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ])
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Hello' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"recovered"')
    expect(text).not.toContain('4026')
    expect(bodies).toHaveLength(2)
  })

  it('drops context, history and usage from a 4026-failed stream before retrying', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_old' })}`,
        `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_old', conversation_id: 'conv_old', agent_run_id: 'arun_old' } })}`,
        `event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 100, completion_tokens: 5 })}`,
        `event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_new' })}`,
        `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_new', conversation_id: 'conv_new', agent_run_id: 'arun_new' } })}`,
        `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_new', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
        `event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 200, completion_tokens: 1 })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      sse([agentV3ishEvent('output_text_delta', { delta: 'recovered' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('recovered')
    expect(text).not.toContain('4026')
    expect(calls).toHaveLength(3)
    const third = JSON.parse(unsealAgentV5BodyForTest(
      calls[2]!.body,
      calls[2]!.headers['x-request-pin'] ?? '',
      calls[2]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    expect(third['context_id']).toBe('ctx_new')
    expect(third['history_id_list']).toEqual(['hist_new'])
    expect(third['turn']).toMatchObject({ conversation_id: 'conv_new', agent_run_id: 'arun_new' })
    expect(text).toContain('"prompt_tokens":200')
    expect(text).toContain('"completion_tokens":1')
    expect(text).not.toContain('"prompt_tokens":100')
  })

  it('falls back (undefined) on 404 or v5-specific model 5900000 so callers can try legacy routes', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 5900000, message: 'V5 request failed' }), { status: 500 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'unknown-model',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toBeUndefined()
  })

  it('skips non-CN credentials and enterprise route', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const client = {
      fetchImpl,
      options: {
        credential: async () => ({ ...credential, edition: 'sg' as const, userRegion: 'SG' }),
        identity: async () => identity,
        route: 'solo' as const,
      },
    }
    expect(await runTraeAgentV5Chat(client, JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }))).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('CN chatStream route preference', () => {
  it('uses agent-v5 first for CN chat and does not touch v3 when v5 answers', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const urls: string[] = []
    const fetchImpl = (async (input: unknown) => {
      const url = String(input)
      urls.push(url)
      return new Response([
        `event: output_text_delta\ndata: ${JSON.stringify({ delta: 'v5-ok' })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'stop' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await client.chatStream(JSON.stringify({ model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }] }))
    expect(result.ok).toBe(true)
    expect(urls).toEqual(['https://trae-api-cn.mchost.guru/api/agent/v5/generate'])
  })
})
