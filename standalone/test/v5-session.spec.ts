/**
 * Desktop-session reuse contract for the v5 transport (`payload.v5_session`).
 *
 * A gateway that owns a Trae CN desktop session injects `v5_session` into the
 * OpenAI request body so the transport can replay the wire shape the official
 * 3.4.46 client sends (capture-derived):
 *
 *   - user turn: 11 top-level keys, no `context_id`, full `run_context`,
 *     `input.user_message.messages` carries ONLY the current user input, the
 *     session's `conversation_id` is reused and a fresh
 *     `user_message_id`/`agent_run_id` pair is minted;
 *   - tool turn: 11 top-level keys, `context_id` instead of `run_context`,
 *     `input.tool_results`, all three `turn` ids identical to the previous turn.
 *
 * Without `v5_session` the transport must keep producing exactly the body it
 * produced before this contract existed (fixture: `fixtures/agent-v5-legacy-body.json`).
 *
 * Fixtures use fake credentials/id shapes only.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAgentV5Body, runTraeAgentV5Chat, unsealAgentV5BodyForTest } from '../src/index.ts'
import type { TraeAgentV3Client, TraeCredential, TraeIdentity } from '../src/index.ts'

const FIXED_NOW = Date.parse('2026-12-31T02:00:00Z')

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: '100000000000000001',
  host: 'https://api.trae.cn',
  userRegion: 'CN',
  expiresAtMs: 0,
  edition: 'cn',
  source: 'desktop',
}

const identity: TraeIdentity = {
  edition: 'cn',
  deviceId: '100000000000001',
  machineId: 'a'.repeat(64),
  platform: 'win32',
}

/** Top-level key order of the captured 3.4.46 desktop body (11 keys). */
const DESKTOP_KEYS = [
  'run_context',
  'history_id_list',
  'input',
  'turn_context',
  'options',
  'render_state',
  'turn',
  'biz_context',
  'compaction_capabilities',
  'output_length_recovery_supported',
  'trustlayer_context',
]

/** Same transcript as the legacy fixture: current user input is `FOLLOW_UP`. */
const FOLLOW_UP = 'demo follow up'
const SYSTEM_TEXT = 'demo system rule'
/** Canonical 1x1 PNG: `currentTurnImages` only accepts base64 data URLs. */
const DEMO_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

function openAiPayload(session?: Record<string, unknown>, withImage = false): Record<string, unknown> {
  return {
    model: 'deepseek-v4.1-flash',
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: SYSTEM_TEXT },
      { role: 'user', content: 'demo first question' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_demo_1', type: 'function', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }] },
      { role: 'tool', tool_call_id: 'call_demo_1', content: 'hi' },
      withImage
        ? { role: 'user', content: [{ type: 'text', text: FOLLOW_UP }, { type: 'image_url', image_url: { url: DEMO_PNG } }] }
        : { role: 'user', content: FOLLOW_UP },
    ],
    tools: [
      { type: 'function', function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
    ],
    ...session === undefined ? {} : { v5_session: session },
  }
}

function desktopSession(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'desktop',
    kind: 'user',
    userId: '100000000000000001',
    conversationId: 'conv_demo_1',
    agentRunId: 'arun_demo_1',
    userMessageId: 'umsg_demo_1',
    contextId: null,
    historyIdList: [],
    userText: FOLLOW_UP,
    toolResults: [],
    ...overrides,
  }
}

function body(session?: Record<string, unknown>, images: readonly string[] = []): Record<string, any> {
  return buildAgentV5Body(openAiPayload(session), 'deepseek-v4.1-flash', credential, identity, images) as Record<string, any>
}

/** Replace per-request randomness so two builds are comparable byte for byte. */
function normalize(bodyText: string): string {
  return bodyText
    .replace(/arun_[0-9a-f]{20}/g, 'arun_PLACEHOLDER')
    .replace(/\b[0-9a-f]{32}\b/g, 'PLACEHOLDER_CONVERSATION')
    .replace(/\b[0-9a-f]{24}\b/g, 'PLACEHOLDER_USER_MESSAGE')
}

beforeEach(() => {
  // Only Date is faked: the body carries a Beijing wall clock (`date`,
  // `current_time`), and every stream/timer path must stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FIXED_NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('v5 body without v5_session (pre-existing DSH path)', () => {
  it('is byte-identical to the body captured before session support existed', () => {
    const golden = JSON.parse(readFileSync(new URL('./fixtures/agent-v5-legacy-body.json', import.meta.url), 'utf8')) as unknown
    expect(JSON.parse(normalize(JSON.stringify(body())))).toEqual(golden)
    expect(normalize(JSON.stringify(body()))).toBe(JSON.stringify(golden))
  })
})

describe('v5 body for a session user turn', () => {
  it('replays the desktop continuation turn: no context_id, verbatim input, session conversation id', () => {
    const built = body(desktopSession({ historyIdList: ['hist_1'] }))

    expect(Object.keys(built)).toEqual(DESKTOP_KEYS)
    expect(built['context_id']).toBeUndefined()
    expect(built['turn']).toEqual({
      user_message_id: 'umsg_demo_1',
      conversation_id: 'conv_demo_1',
      agent_run_id: 'arun_demo_1',
    })
    expect(built['input']['user_message']['messages']).toEqual([{ type: 'text', text_content: FOLLOW_UP }])
    expect(built['history_id_list']).toEqual(['hist_1'])
  })

  it('carries the client system instructions on the first turn of a new conversation', () => {
    const built = body(desktopSession())
    const text = built['input']['user_message']['messages'][0]['text_content'] as string
    const variables = JSON.parse(String(built['run_context']['base_render_context']['render_context']['variables'])) as Record<string, unknown>

    expect(text).toBe(`${SYSTEM_TEXT}\n\n${FOLLOW_UP}`)
    expect(text).toContain(SYSTEM_TEXT)
    expect(variables['input']).toBe(text)
    expect(variables['raw_input']).toBe(text)
  })

  it('does not resend system instructions on a continuation turn', () => {
    const text = body(desktopSession({ historyIdList: ['hist_1'] }))['input']['user_message']['messages'][0]['text_content'] as string
    expect(text).toBe(FOLLOW_UP)
    expect(text).not.toContain(SYSTEM_TEXT)
  })

  it('keeps text_content and render_context.variables.input/raw_input from one source', () => {
    const built = body(desktopSession({ userText: '  多行输入\nsecond line  ' }))
    const text = built['input']['user_message']['messages'][0]['text_content'] as string
    const variables = JSON.parse(String(built['run_context']['base_render_context']['render_context']['variables'])) as Record<string, unknown>

    expect(text).toBe(`${SYSTEM_TEXT}\n\n  多行输入\nsecond line  `)
    expect(variables['input']).toBe(text)
    expect(variables['raw_input']).toBe(text)
  })

  it('preserves history_id_list in arrival order and never reorders it', () => {
    const history = ['hist_c', 'hist_a', 'hist_b']
    expect(body(desktopSession({ historyIdList: history }))['history_id_list']).toEqual(history)

    const long = Array.from({ length: 400 }, (_v, i) => `hist_${400 - i}`)
    const built = body(desktopSession({ historyIdList: long }))
    expect(built['history_id_list']).toEqual(long)
  })

  it('mints the two per-turn ids when the gateway only owns the conversation', () => {
    const built = body(desktopSession({ userMessageId: '', agentRunId: '' }))
    expect(built['turn']['conversation_id']).toBe('conv_demo_1')
    expect(built['turn']['user_message_id']).toMatch(/^[0-9a-f]{24}$/)
    expect(built['turn']['agent_run_id']).toMatch(/^arun_[0-9a-f]{20}$/)
  })
})

describe('v5 body for a session tool turn', () => {
  const toolSession = (overrides: Record<string, unknown> = {}): Record<string, unknown> => desktopSession({
    kind: 'tool',
    contextId: 'ctx_demo_1',
    historyIdList: ['hist_1', 'hist_2'],
    userText: '',
    toolResults: [{ toolCallId: 'call_demo_1', name: 'bash', content: 'hi' }],
    ...overrides,
  })

  it('sends context_id instead of run_context and replays tool_results', () => {
    const built = body(toolSession())

    expect(Object.keys(built)).toEqual(['context_id', ...DESKTOP_KEYS.filter(key => key !== 'run_context')])
    expect(built['run_context']).toBeUndefined()
    expect(built['context_id']).toBe('ctx_demo_1')
    expect(built['history_id_list']).toEqual(['hist_1', 'hist_2'])
    expect(built['input']).toEqual({
      tool_results: {
        results: [{ tool_call_id: 'call_demo_1', tool_name: 'bash', status: 'success', content: 'hi', is_truncated: false }],
        materials: { goal: { reason: 4 }, session_initial_items: null },
      },
    })
  })

  it('stays under 6KB like the captured desktop continuation', () => {
    const built = body(toolSession({ toolResults: [{ toolCallId: 'call_demo_1', name: 'bash', content: 'x'.repeat(512) }] }))
    expect(JSON.stringify(built).length).toBeLessThan(6 * 1024)
  })

  it('reuses the three turn ids of the user turn it continues', () => {
    const userTurn = body(desktopSession())['turn']
    const toolTurn = body(toolSession())['turn']
    expect(toolTurn).toEqual(userTurn)
    expect(toolTurn).toEqual({
      user_message_id: 'umsg_demo_1',
      conversation_id: 'conv_demo_1',
      agent_run_id: 'arun_demo_1',
    })
  })

  it('degrades to the legacy flattened body when context_id is null', () => {
    const built = body(toolSession({ contextId: null }))
    expect(built['context_id']).toBeUndefined()
    expect(built['run_context']).toBeDefined()
    expect(built['history_id_list']).toEqual([])
    expect(built['input']['user_message']['messages'][0]['text_content']).toContain('User: demo follow up')
  })

  it('accepts an empty toolResults list without inventing results', () => {
    const built = body(toolSession({ toolResults: [] }))
    expect(Object.keys(built)).toHaveLength(11)
    expect(built['input']['tool_results']['results']).toEqual([])
  })
})

describe('v5 session contract boundaries', () => {
  const legacyGolden = (): unknown => JSON.parse(readFileSync(new URL('./fixtures/agent-v5-legacy-body.json', import.meta.url), 'utf8'))

  it('falls back to the legacy body byte for byte when kind is not user/tool', () => {
    expect(normalize(JSON.stringify(body(desktopSession({ kind: 'assistant' }))))).toBe(JSON.stringify(legacyGolden()))
  })

  it('falls back to the legacy body byte for byte when mode is not desktop', () => {
    expect(normalize(JSON.stringify(body(desktopSession({ mode: 'web' }))))).toBe(JSON.stringify(legacyGolden()))
  })

  it('ignores a historyIdList that is not a string array and keeps the order of the rest', () => {
    const built = body(desktopSession({ historyIdList: ['hist_a', 7, '', 'hist_b', null] }))
    expect(built['history_id_list']).toEqual(['hist_a', 'hist_b'])
  })

  it('degrades to the flattened body when the session text exceeds the v5 budget', () => {
    const huge = 'a'.repeat(1_200_000)
    const built = body(desktopSession({ userText: huge }))
    const text = built['input']['user_message']['messages'][0]['text_content'] as string
    const variables = JSON.parse(String(built['run_context']['base_render_context']['render_context']['variables'])) as Record<string, unknown>

    expect(text).not.toBe(huge)
    expect(text).toContain('User: demo follow up')
    expect(variables['input']).toBe(text)
    expect(variables['raw_input']).toBe(text)
  })

  it('degrades to the flattened body when the turn uploaded images', () => {
    const built = body(desktopSession(), ['img_demo_1'])
    expect(built['input']['user_message']['messages'][0]['text_content']).toContain('User: demo first question')
  })
})

interface CapturedCall {
  body: string
  headers: Record<string, string>
}

function clientReturning(responses: Response[], calls: CapturedCall[]): TraeAgentV3Client {
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    calls.push({
      body: String(init?.body ?? ''),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra upstream call')
    return next
  }) as unknown as typeof fetch
  return {
    options: {
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      fetchImpl,
    },
    fetchImpl,
  } as unknown as TraeAgentV3Client
}

function sse(frames: Array<[string, unknown]>): Response {
  return new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function unsealed(call: CapturedCall): Record<string, any> {
  return JSON.parse(unsealAgentV5BodyForTest(
    call.body,
    call.headers['x-request-pin'] ?? '',
    call.headers['x-requested-at'] ?? '',
  )) as Record<string, any>
}

async function runChat(client: TraeAgentV3Client, session?: Record<string, unknown>, withImage = false): Promise<string> {
  const result = await runTraeAgentV5Chat(client, JSON.stringify(openAiPayload(session, withImage)))
  expect(result.ok).toBe(true)
  if (result === undefined || !result.ok) throw new Error('v5 chat failed')
  return await result.response.text()
}

/** Every `v5_session` payload the transport produced, in stream order. */
function sessionEvents(text: string): unknown[] {
  return text.split('\n\n')
    .filter(chunk => chunk.startsWith('event: v5_session'))
    .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as unknown)
}

const ANSWER_FRAMES: Array<[string, unknown]> = [
  ['output_text_delta', { delta: 'pong' }],
  ['request_completion', { status: 'completed', finish_reason: 'stop' }],
]

describe('v5_session state reported to the gateway', () => {
  it('reports context and history ids after the frames that carry them, in arrival order', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['history', { history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv' } }],
      ['history', { history: { history_id: 'hist_a' } }],
      ...ANSWER_FRAMES,
    ])], calls), desktopSession())

    const reported = text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: v5_session'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as unknown)
    expect(reported).toEqual([
      { context_id: 'ctx_demo_1', history: { history_id: '', conversation_id: '', agent_run_id: '' }, user_message_id: 'umsg_demo_1' },
      { context_id: 'ctx_demo_1', history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv' }, user_message_id: 'umsg_demo_1' },
      { context_id: 'ctx_demo_1', history: { history_id: 'hist_a', conversation_id: 'conv_srv', agent_run_id: 'arun_srv' }, user_message_id: 'umsg_demo_1' },
    ])
  })

  it('leaves the legacy SSE stream byte-identical when v5_session is absent', async () => {
    const text = await runChat(clientReturning([sse(ANSWER_FRAMES)], []))
    expect(text).toBe('event: output\ndata: {"response":"pong"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
  })

  it('puts the tool round on the wire as a context_id continuation', async () => {
    const calls: CapturedCall[] = []
    await runChat(clientReturning([sse(ANSWER_FRAMES)], calls), desktopSession({
      kind: 'tool',
      contextId: 'ctx_demo_1',
      historyIdList: ['hist_1'],
      userText: '',
      toolResults: [{ toolCallId: 'call_demo_1', name: 'bash', content: 'hi' }],
    }))
    const sent = unsealed(calls[0]!)
    expect(sent['context_id']).toBe('ctx_demo_1')
    expect(sent['run_context']).toBeUndefined()
    expect(sent['input']['tool_results']['results'][0]).toEqual({
      tool_call_id: 'call_demo_1',
      tool_name: 'bash',
      status: 'success',
      content: 'hi',
      is_truncated: false,
    })
  })

  it('reports a degraded session when the turn exceeds the budget, and never advances history', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse(ANSWER_FRAMES)], calls), desktopSession({
      historyIdList: ['hist_1', 'hist_2'],
      userText: 'a'.repeat(1_200_000),
    }))

    expect(sessionEvents(text)).toEqual([{ degraded: 'over_budget' }])
    const sent = unsealed(calls[0]!)
    expect(sent['turn']['conversation_id']).not.toBe('conv_demo_1')
    expect(sent['history_id_list']).toEqual([])
    expect(sent['input']['user_message']['messages'][0]['text_content']).not.toContain('a'.repeat(1_000))
  })

  it('reports a degraded session when the turn uploaded images, and never advances history', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      new Response(JSON.stringify({ data: { store_infos: [{ store_uri: 'https://upload.example/demo-oid-1', auth: 'demo-auth' }], session_key: 'demo-session' } }), { status: 200 }),
      new Response('', { status: 200 }),
      new Response(JSON.stringify({ data: {} }), { status: 200 }),
      sse(ANSWER_FRAMES),
    ], calls), desktopSession({ historyIdList: ['hist_1'] }), true)

    expect(sessionEvents(text)).toEqual([{ degraded: 'images' }])
    const sent = unsealed(calls.at(-1)!)
    expect(sent['turn']['conversation_id']).not.toBe('conv_demo_1')
    expect(sent['history_id_list']).toEqual([])
  })
})

describe('tool-result continuation construction', () => {
  it('builds internal ToolSearch and external tool rounds with the same shape', async () => {
    const internalCalls: CapturedCall[] = []
    await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['history', { history: { history_id: 'hist_1', conversation_id: 'conv_demo_1', agent_run_id: 'arun_demo_1' } }],
        ['tool_call_delta', { tool_call_id: 'ts1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse(ANSWER_FRAMES),
    ], internalCalls))
    const internal = unsealed(internalCalls[1]!)

    const externalCalls: CapturedCall[] = []
    await runChat(clientReturning([sse(ANSWER_FRAMES)], externalCalls), desktopSession({
      kind: 'tool',
      contextId: 'ctx_demo_1',
      historyIdList: ['hist_1'],
      userText: '',
      toolResults: [{ toolCallId: 'ts1', name: 'ToolSearch', content: 'found' }],
    }))
    const external = unsealed(externalCalls[0]!)

    expect(Object.keys(internal)).toEqual(Object.keys(external))
    expect(Object.keys(internal['input']['tool_results']['results'][0])).toEqual(Object.keys(external['input']['tool_results']['results'][0]))
    expect(internal['input']['tool_results']['materials']).toEqual(external['input']['tool_results']['materials'])
    for (const section of ['turn_context', 'options', 'render_state', 'biz_context', 'compaction_capabilities', 'output_length_recovery_supported', 'trustlayer_context']) {
      expect(internal[section]).toEqual(external[section])
    }
    expect(internal['run_context']).toBeUndefined()
    expect(external['run_context']).toBeUndefined()
  })

  it('keeps exactly one construction site for the tool_results wire literal', () => {
    const source = readFileSync(new URL('../../src/agent-v5.ts', import.meta.url), 'utf8')
    expect(source.match(/tool_results: \{/g) ?? []).toHaveLength(1)
    expect(source.match(/is_truncated: false/g) ?? []).toHaveLength(1)
  })
})
