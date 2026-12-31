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
import { buildAgentV5Body, buildExecToolsContent, EXEC_ENVELOPE_VARIANTS, normalizeExecEnvelopeVariant, runTraeAgentV5Chat, unsealAgentV5BodyForTest } from '../src/index.ts'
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

describe('v5 body for a reseed session', () => {
  it('sends the flattened transcript as the prompt, keeps the passed turn ids and empty history', () => {
    const built = body(desktopSession({ reseed: true }))
    const legacy = body()

    expect(Object.keys(built)).toEqual(DESKTOP_KEYS)
    expect(built['history_id_list']).toEqual([])
    expect(built['turn']).toEqual({
      user_message_id: 'umsg_demo_1',
      conversation_id: 'conv_demo_1',
      agent_run_id: 'arun_demo_1',
    })
    expect(built['input']['user_message']['messages'][0]['text_content'])
      .toBe(legacy['input']['user_message']['messages'][0]['text_content'])
    const variables = JSON.parse(String(built['run_context']['base_render_context']['render_context']['variables'])) as Record<string, unknown>
    expect(variables['input']).toBe(built['input']['user_message']['messages'][0]['text_content'])
    expect(variables['raw_input']).toBe(variables['input'])
  })

  it('drops the stored session userText and history: the transcript itself is the prompt', () => {
    const built = body(desktopSession({ reseed: true, userText: 'OLD_SESSION_TEXT', historyIdList: ['hist_x'] }))
    const text = built['input']['user_message']['messages'][0]['text_content'] as string
    expect(built['history_id_list']).toEqual([])
    expect(text).not.toContain('OLD_SESSION_TEXT')
    expect(text).toContain('demo first question')
  })

  it('reports a session receipt (not degraded) over the reseed round', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ...ANSWER_FRAMES,
    ])], calls), desktopSession({ reseed: true }))

    expect(sessionEvents(text)).toEqual([
      { context_id: 'ctx_demo_1', history: { history_id: '', conversation_id: '', agent_run_id: '' }, user_message_id: 'umsg_demo_1' },
    ])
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

/**
 * Regression for the production failure of 2026-12-30 (`TRAE_DESKTOP_SESSION_MODE=desktop`,
 * first tool continuation): 502 `code=5300001 tool result conflicts with source or
 * duplicates a result`, rejected in 138–163ms — before any model work, so the whole
 * round is refused on bookkeeping alone.
 *
 * The three inputs that could break a continuation's bookkeeping are pinned elsewhere:
 * the ids (`session` record is only ever filled from upstream ids), the history prefix
 * (arrival order, cumulative) and the result's position/passthrough. What the gateway
 * cannot invent is the per-call exec review record, so the capture is the only source
 * of truth for it — hence a fixture instead of a hand-written expectation.
 */
describe('v5 tool round replay against the captured desktop continuation', () => {
  const capture = JSON.parse(readFileSync(new URL('./fixtures/agent-v5-tool-round-body.json', import.meta.url), 'utf8')) as {
    __normalized: string[]
    body: Record<string, any>
  }
  const expected = capture.body
  const capturedResult = expected['input']['tool_results']['results'][0] as Record<string, any>

  /** `confirmation_id` is minted per call at approval time, so compare it by shape. */
  function normalizeConfirmation(text: string): string {
    return text.replace(/"confirmation_id":"[0-9a-f]{64}"/g, '"confirmation_id":"CONFIRMATION_ID_PLACEHOLDER"')
  }

  function capturedSession(): Record<string, unknown> {
    return desktopSession({
      kind: 'tool',
      contextId: expected['context_id'],
      historyIdList: expected['history_id_list'],
      conversationId: expected['turn']['conversation_id'],
      agentRunId: expected['turn']['agent_run_id'],
      userMessageId: expected['turn']['user_message_id'],
      userText: '',
      toolResults: [{ toolCallId: capturedResult['tool_call_id'], name: capturedResult['tool_name'], content: capturedResult['content'] }],
    })
  }

  it('answers every call with its exec review record', () => {
    const built = body(capturedSession())
    const modes = built['turn_context']['exec_review_modes'] as Record<string, Record<string, string>>

    expect(Object.keys(modes)).toEqual(Object.keys(expected['turn_context']['exec_review_modes']))
    expect(modes[capturedResult['tool_call_id']]['mode']).toBe('per_call')
    expect(modes[capturedResult['tool_call_id']]['confirmation_id']).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is field by field (and key order by key order) equal to the captured body', () => {
    const built = body(capturedSession())

    expect(JSON.parse(normalizeConfirmation(JSON.stringify(built)))).toEqual(expected)
    expect(normalizeConfirmation(JSON.stringify(built))).toBe(JSON.stringify(expected))
  })

  it('keys exec_review_modes by exactly the calls it answers', () => {
    const twoCalls = desktopSession({
      kind: 'tool',
      contextId: 'ctx_demo_1',
      historyIdList: ['hist_1'],
      userText: '',
      toolResults: [
        { toolCallId: 'call_a', name: 'exec_tools', content: 'a' },
        { toolCallId: 'call_b', name: 'exec_tools', content: 'b' },
      ],
    })
    const built = body(twoCalls)
    const answered = (built['input']['tool_results']['results'] as Array<Record<string, any>>).map(row => row['tool_call_id'])

    expect(Object.keys(built['turn_context']['exec_review_modes'])).toEqual(answered)
    expect((built['input']['tool_results']['results'] as Array<Record<string, any>>).map(row => row['tool_name']))
      .toEqual(['exec_tools', 'exec_tools'])
  })
})

/**
 * The desktop tool a v5 round issued (`exec_tools`, `DeferExecuteTool`) is not the
 * tool the client sees, and a tool-result continuation has to answer with the
 * former. The transport therefore carries the upstream name next to the unwrapped
 * client call; the gateway stores it and replays it in `tool_name`.
 */
describe('upstream tool name on the internal event', () => {
  /** `tool_calls` payloads the transport emitted, in stream order. */
  function emittedToolCalls(text: string): Array<Record<string, any>> {
    return text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: output'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, any>)
      .filter(data => Array.isArray(data['tool_calls']))
      .flatMap(data => data['tool_calls'] as Array<Record<string, any>>)
  }

  it('carries the desktop name when exec_tools is unwrapped into a client call', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['tool_call_delta', {
        tool_call_id: 'call_demo_9',
        tool_name: 'exec_tools',
        arguments_delta: JSON.stringify({ code: 'tools.bash({command: "echo hi"})' }),
      }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls))

    const [call] = emittedToolCalls(text)
    expect(call['id']).toBe('call_demo_9')
    expect(call['function']['name']).toBe('bash')
    expect(call['upstream_name']).toBe('exec_tools')
  })

  it('adds no upstream name when the model called the declared tool directly', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['tool_call_delta', { tool_call_id: 'call_demo_10', tool_name: 'bash', arguments_delta: '{"command":"echo hi"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls))

    const [call] = emittedToolCalls(text)
    expect(call['function']['name']).toBe('bash')
    expect(call['upstream_name']).toBeUndefined()
  })
})

describe('tool call argument normalisation to the declared schema', () => {
  function emittedToolCalls(text: string): Array<Record<string, any>> {
    return text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: output'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, any>)
      .filter(data => Array.isArray(data['tool_calls']))
      .flatMap(data => data['tool_calls'] as Array<Record<string, any>>)
  }

  const readTool = {
    type: 'function',
    function: {
      name: 'read',
      description: 'read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  }

  function payloadWithRead(): Record<string, unknown> {
    return {
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: SYSTEM_TEXT },
        { role: 'user', content: 'read a file' },
      ],
      tools: [readTool],
    }
  }

  async function runWith(frames: Array<[string, unknown]>): Promise<Array<Record<string, any>>> {
    const calls: CapturedCall[] = []
    const client = clientReturning([sse(frames)], calls)
    const result = await runTraeAgentV5Chat(client, JSON.stringify(payloadWithRead()))
    expect(result.ok).toBe(true)
    const text = await result.response.text()
    return emittedToolCalls(text)
  }

  it('maps file_path to the schema property path on a direct call', async () => {
    const [call] = await runWith([
      ['tool_call_delta', { tool_call_id: 'call_read_1', tool_name: 'read', arguments_delta: '{"file_path":"/etc/demo"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])

    expect(call['function']['name']).toBe('read')
    expect(call['function']['arguments']).toBe('{"path":"/etc/demo"}')
  })

  it('maps file_path to the schema property path inside DeferExecuteTool params', async () => {
    const [call] = await runWith([
      ['tool_call_delta', { tool_call_id: 'call_def_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"read","params":{"file_path":"/etc/demo"}}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])

    expect(call['function']['name']).toBe('read')
    expect(call['function']['arguments']).toBe('{"path":"/etc/demo"}')
    expect(call['upstream_name']).toBe('DeferExecuteTool')
  })
})

function emittedOutputs(text: string): Array<Record<string, any>> {
  return text.split('\n\n')
    .filter(chunk => chunk.startsWith('event: output'))
    .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, any>)
}

function emittedToolCalls(text: string): Array<Record<string, any>> {
  return emittedOutputs(text).filter(data => Array.isArray(data['tool_calls'])).flatMap(data => data['tool_calls'] as Array<Record<string, any>>)
}

function emittedErrors(text: string): Array<Record<string, any>> {
  return text.split('\n\n')
    .filter(chunk => chunk.startsWith('event: error'))
    .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, any>)
}

function emittedEventNames(text: string): string[] {
  return text.split('\n\n').filter(chunk => chunk !== '').map(chunk => chunk.slice(0, chunk.indexOf('\n')).replace('event: ', ''))
}

/** desktop 会话 payload，可覆盖声明的客户端工具（空数组 = 不声明任何工具）。 */
function payloadWithTools(tools: unknown[], session?: Record<string, unknown>): Record<string, unknown> {
  const payload = openAiPayload(session)
  if (tools.length === 0) delete payload['tools']
  else payload['tools'] = tools
  return payload
}

/** 一个 exec_tools 轮 + 一轮收尾文本；返回两轮上游响应。 */
function execToolsRoundThenAnswer(code: string, callId = 'call_exec_1'): Response[] {
  return [
    sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['tool_call_delta', {
        tool_call_id: callId,
        tool_name: 'exec_tools',
        arguments_delta: JSON.stringify({ code }),
      }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ]),
    sse(ANSWER_FRAMES),
  ]
}

describe('bridge desktop tool compatibility and recovery', () => {
  it('advertises only executable desktop tools on a bridge session user turn', () => {
    const built = body(desktopSession())
    const available = built['run_context']['capabilities']['available_tool_list'] as string[]

    expect(available).toContain('Shell')
    expect(available).toContain('exec_tools')
    expect(available).toContain('DeferExecuteTool')
    expect(available).toContain('bash')
    expect(available).not.toContain('DeleteFile')
    expect(available).not.toContain('GenerateImage')
    expect(available).not.toContain('browser_click')
    expect(available).not.toContain('TaskCreate')
  })

  it('advertises exec_tools only when the client declared at least one tool', () => {
    const built = buildAgentV5Body(payloadWithTools([], desktopSession()), 'deepseek-v4.1-flash', credential, identity, []) as Record<string, any>
    const available = built['run_context']['capabilities']['available_tool_list'] as string[]

    expect(available).not.toContain('exec_tools')
    expect(available).not.toContain('DeferExecuteTool')
  })

  it('maps a declared delete_file tool to the DeleteFile alias and adapts its parameter key', async () => {
    const deleteFileTool = {
      type: 'function',
      function: {
        name: 'delete_file',
        description: 'delete a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const built = buildAgentV5Body(payloadWithTools([deleteFileTool], desktopSession()), 'deepseek-v4.1-flash', credential, identity, []) as Record<string, any>
    const available = built['run_context']['capabilities']['available_tool_list'] as string[]
    expect(available).toContain('DeleteFile')

    const calls: CapturedCall[] = []
    const text = await runChatWith(clientReturning([sse([
      ['tool_call_delta', {
        tool_call_id: 'call_del_1',
        tool_name: 'DeleteFile',
        arguments_delta: JSON.stringify({ file_path: '/tmp/x' }),
      }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls), payloadWithTools([deleteFileTool], desktopSession()))

    const [call] = emittedToolCalls(text)
    expect(call['function']['name']).toBe('delete_file')
    expect(JSON.parse(call['function']['arguments'])).toEqual({ path: '/tmp/x' })
    expect(call['upstream_name']).toBe('DeleteFile')
  })

  it('does not apply the DeleteFile name alias when toolCompat is false (legacy behaviour)', async () => {
    const deleteFileTool = {
      type: 'function',
      function: {
        name: 'delete_file',
        description: 'delete a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['tool_call_delta', {
        tool_call_id: 'call_del_legacy',
        tool_name: 'DeleteFile',
        arguments_delta: JSON.stringify({ file_path: '/tmp/x' }),
      }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls, { toolCompat: false }), payloadWithTools([deleteFileTool], desktopSession()))

    expect(calls).toHaveLength(1)
    expect(emittedToolCalls(text)).toEqual([])
    expect(emittedOutputs(text).map(d => d['response']).filter(Boolean).join('')).toContain('当前客户端不支持桌面工具')
  })

  it('answers an unsupported desktop tool as a tool error and continues to a final text answer', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['history', { history: { history_id: 'hist_1', conversation_id: 'conv_demo_1', agent_run_id: 'arun_demo_1' } }],
        ['tool_call_delta', { tool_call_id: 'call_img_1', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse(ANSWER_FRAMES),
    ], calls), desktopSession())

    expect(calls).toHaveLength(2)
    const sent = unsealed(calls[1]!)
    expect(sent['context_id']).toBe('ctx_demo_1')
    const result = sent['input']['tool_results']['results'][0] as Record<string, any>
    expect(result['tool_call_id']).toBe('call_img_1')
    expect(result['tool_name']).toBe('GenerateImage')
    expect(String(result['content'])).toContain('工具不可用')
    expect(String(result['content'])).toContain('bash')
    expect(emittedToolCalls(text)).toEqual([])
    expect(text).not.toContain('当前客户端不支持桌面工具')
    expect(emittedOutputs(text).map(d => d['response']).filter(Boolean).join('')).toBe('pong')
  })

  it('treats a mixed supported/unsupported round atomically and reports both results', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['tool_call_delta', { tool_call_id: 'call_sh_1', tool_name: 'bash', arguments_delta: '{"command":"echo hi"}' }],
        ['tool_call_delta', { tool_call_id: 'call_img_2', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse(ANSWER_FRAMES),
    ], calls), desktopSession())

    expect(emittedToolCalls(text)).toEqual([])
    expect(calls).toHaveLength(2)
    const results = unsealed(calls[1]!)['input']['tool_results']['results'] as Array<Record<string, any>>
    expect(results.map(r => [r['tool_call_id'], r['tool_name']])).toEqual([
      ['call_sh_1', 'bash'],
      ['call_img_2', 'GenerateImage'],
    ])
    expect(String(results[0]['content'])).toContain('工具未执行')
    expect(String(results[0]['content'])).toContain('GenerateImage')
    expect(String(results[1]['content'])).toContain('工具不可用')
    expect(emittedOutputs(text).map(d => d['response']).filter(Boolean).join('')).toBe('pong')
  })

  it('answers unsupported sub-tools inside exec_tools with a full exec_tools completion envelope', async () => {
    const calls: CapturedCall[] = []
    const text = await runChatWith(clientReturning(execToolsRoundThenAnswer('tools.DeleteFile({path:"/tmp/x"})'), calls), openAiPayload(desktopSession()))

    expect(calls).toHaveLength(2)
    const results = unsealed(calls[1]!)['input']['tool_results']['results'] as Array<Record<string, any>>
    expect(results).toHaveLength(1)
    const result = results[0]!
    expect(result['tool_call_id']).toBe('call_exec_1')
    expect(result['tool_name']).toBe('exec_tools')
    const envelope = JSON.parse(String(result['content'])) as Record<string, any>
    expect(Object.keys(envelope)).toEqual(['output', 'wall_time_ms', 'code_mode_toolcall_stats', 'nested_tool_results'])
    expect(String(envelope['output'])).toContain('工具不可用')
    expect(String(envelope['output'])).toContain('DeleteFile')
    expect(envelope['wall_time_ms']).toBe(0)
    expect(envelope['code_mode_toolcall_stats']).toEqual({ toolcall_count: 1, success_toolcall_count: 1 })
    expect(envelope['nested_tool_results']).toHaveLength(1)
    expect(envelope['nested_tool_results'][0]['tool_name']).toBe('DeleteFile')
    expect(String(envelope['nested_tool_results'][0]['content'])).toContain('工具不可用')
    expect(emittedToolCalls(text)).toEqual([])
  })

  it('honours TRAE_DESKTOP_EXEC_ENVELOPE variants for the recovery envelope', async () => {
    const runVariant = async (execEnvelope: string): Promise<string> => {
      const calls: CapturedCall[] = []
      await runChatWith(clientReturning(execToolsRoundThenAnswer('tools.DeleteFile({path:"/tmp/x"})'), calls, { execEnvelope }), openAiPayload(desktopSession()))
      expect(calls).toHaveLength(2)
      const results = unsealed(calls[1]!)['input']['tool_results']['results'] as Array<Record<string, any>>
      return String(results[0]!['content'])
    }

    const off = await runVariant('off')
    expect(off).toContain('工具不可用')
    expect(off).toContain('DeleteFile')
    expect(() => JSON.parse(off)).toThrow()

    const noNested = JSON.parse(await runVariant('no-nested')) as Record<string, any>
    expect(noNested['nested_tool_results']).toEqual([])
    expect(noNested['code_mode_toolcall_stats']).toEqual({ toolcall_count: 1, success_toolcall_count: 1 })

    const minimal = JSON.parse(await runVariant('minimal')) as Record<string, any>
    expect(minimal['code_mode_toolcall_stats']).toEqual({})
    expect(minimal['nested_tool_results']).toHaveLength(1)
  })

  it('keeps exec_tools mixed rounds atomic and puts only the unavailable target in the envelope', async () => {
    const calls: CapturedCall[] = []
    const code = 'tools.bash({command: "echo hi"})\ntools.DeleteFile({path: "/tmp/x"})'
    const text = await runChatWith(clientReturning(execToolsRoundThenAnswer(code), calls), openAiPayload(desktopSession()))

    expect(emittedToolCalls(text)).toEqual([])
    expect(calls).toHaveLength(2)
    const results = unsealed(calls[1]!)['input']['tool_results']['results'] as Array<Record<string, any>>
    expect(results).toHaveLength(1)
    expect(results[0]!['tool_name']).toBe('exec_tools')
    const envelope = JSON.parse(String(results[0]!['content'])) as Record<string, any>
    expect((envelope['nested_tool_results'] as Array<Record<string, any>>).map(item => item['tool_name'])).toEqual(['DeleteFile'])
    expect(String(envelope['output'])).toContain('DeleteFile')
  })

  it('emits V5_NO_CONTEXT without any output/done when a recovery round has no context_id', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['token_usage', { prompt_tokens: 10, completion_tokens: 2 }],
      ['tool_call_delta', { tool_call_id: 'call_img_nc', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls), desktopSession())

    expect(calls).toHaveLength(1)
    const errors = emittedErrors(text)
    expect(errors).toHaveLength(1)
    expect(errors[0]!['code']).toBe('V5_NO_CONTEXT')
    const names = emittedEventNames(text)
    expect(names).toContain('error')
    expect(names).not.toContain('output')
    expect(names).not.toContain('done')
    expect(names.indexOf('token_usage')).toBeGreaterThanOrEqual(0)
    expect(names.indexOf('token_usage')).toBeLessThan(names.indexOf('error'))
  })

  it('emits V5_NO_CONTEXT without any output/done when a ToolSearch round has no context_id', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['tool_call_delta', { tool_call_id: 'ts_nc', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls), desktopSession())

    expect(calls).toHaveLength(1)
    const errors = emittedErrors(text)
    expect(errors).toHaveLength(1)
    expect(errors[0]!['code']).toBe('V5_NO_CONTEXT')
    const names = emittedEventNames(text)
    expect(names).not.toContain('output')
    expect(names).not.toContain('done')
  })

  it('stops recovering after two recovery continuations and reports V5_TOOL_RECOVERY_EXHAUSTED', async () => {
    const unsupportedRound = (id: string): Response => sse([
      ['tool_call_delta', { tool_call_id: id, tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['tool_call_delta', { tool_call_id: 'call_img_1', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      unsupportedRound('call_img_2'),
      unsupportedRound('call_img_3'),
    ], calls), desktopSession())

    expect(calls).toHaveLength(3)
    const errors = emittedErrors(text)
    expect(errors).toHaveLength(1)
    expect(errors[0]!['code']).toBe('V5_TOOL_RECOVERY_EXHAUSTED')
  })

  it('marks a failed recovery continuation with continuationKind and flushes usage first', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['token_usage', { prompt_tokens: 11, completion_tokens: 3 }],
        ['tool_call_delta', { tool_call_id: 'call_img_f1', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      new Response('boom', { status: 500 }),
    ], calls), desktopSession())

    const names = emittedEventNames(text)
    expect(names.indexOf('token_usage')).toBeGreaterThanOrEqual(0)
    expect(names.indexOf('token_usage')).toBeLessThan(names.indexOf('error'))
    const [error] = emittedErrors(text)
    expect((error!['extra'] as Record<string, unknown>)['continuationKind']).toBe('recovery')
    expect(String(error!['message'])).toContain('不支持工具恢复')
  })

  it('marks a failed discovery continuation with continuationKind and flushes usage first', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['token_usage', { prompt_tokens: 7, completion_tokens: 1 }],
        ['tool_call_delta', { tool_call_id: 'ts_f1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      new Response('boom', { status: 500 }),
    ], calls), desktopSession())

    const names = emittedEventNames(text)
    expect(names.indexOf('token_usage')).toBeGreaterThanOrEqual(0)
    expect(names.indexOf('token_usage')).toBeLessThan(names.indexOf('error'))
    const [error] = emittedErrors(text)
    expect((error!['extra'] as Record<string, unknown>)['continuationKind']).toBe('discovery')
    expect(String(error!['message'])).toContain('工具发现')
  })

  it('restores the legacy advertisement and rejection text when toolCompat is false', async () => {
    const built = buildAgentV5Body(openAiPayload(desktopSession()), 'deepseek-v4.1-flash', credential, identity, [], { toolCompat: false }) as Record<string, any>
    const available = built['run_context']['capabilities']['available_tool_list'] as string[]
    expect(available).toContain('GenerateImage')
    expect(available).toContain('DeleteFile')
    expect(available).toEqual(body()['run_context']['capabilities']['available_tool_list'])

    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['tool_call_delta', { tool_call_id: 'call_img_compat', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls, { toolCompat: false }), desktopSession())

    expect(calls).toHaveLength(1)
    expect(emittedOutputs(text).map(d => d['response']).filter(Boolean).join('')).toContain('当前客户端不支持桌面工具')
    const names = emittedEventNames(text)
    expect(names).toContain('done')
    expect(names).not.toContain('error')
  })

  it('reads TRAE_DESKTOP_TOOL_COMPAT and TRAE_DESKTOP_EXEC_ENVELOPE from the environment', async () => {
    const previousCompat = process.env['TRAE_DESKTOP_TOOL_COMPAT']
    const previousEnvelope = process.env['TRAE_DESKTOP_EXEC_ENVELOPE']
    process.env['TRAE_DESKTOP_TOOL_COMPAT'] = ' OFF '
    process.env['TRAE_DESKTOP_EXEC_ENVELOPE'] = 'off'
    try {
      const built = buildAgentV5Body(openAiPayload(desktopSession()), 'deepseek-v4.1-flash', credential, identity, []) as Record<string, any>
      expect(built['run_context']['capabilities']['available_tool_list']).toContain('GenerateImage')
    } finally {
      if (previousCompat === undefined) delete process.env['TRAE_DESKTOP_TOOL_COMPAT']
      else process.env['TRAE_DESKTOP_TOOL_COMPAT'] = previousCompat
    }
    try {
      const calls: CapturedCall[] = []
      await runChatWith(clientReturning(execToolsRoundThenAnswer('tools.DeleteFile({path:"/tmp/x"})'), calls), openAiPayload(desktopSession()))
      const results = unsealed(calls[1]!)['input']['tool_results']['results'] as Array<Record<string, any>>
      const content = String(results[0]!['content'])
      expect(content).toContain('工具不可用')
      expect(() => JSON.parse(content)).toThrow()
    } finally {
      if (previousEnvelope === undefined) delete process.env['TRAE_DESKTOP_EXEC_ENVELOPE']
      else process.env['TRAE_DESKTOP_EXEC_ENVELOPE'] = previousEnvelope
    }
  })

  it('does not start a recovery continuation when the finish reason is length', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['tool_call_delta', { tool_call_id: 'call_img_len', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'length' }],
    ])], calls), desktopSession())

    expect(calls).toHaveLength(1)
    const names = emittedEventNames(text)
    expect(names).not.toContain('error')
    expect(names).toContain('done')
  })

  it('closes a pure ToolSearch round ending in stop inside the same session', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['tool_call_delta', { tool_call_id: 'ts_stop', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ]),
      sse(ANSWER_FRAMES),
    ], calls), desktopSession())

    expect(calls).toHaveLength(2)
    const continuation = unsealed(calls[1]!)
    expect(continuation['context_id']).toBe('ctx_demo_1')
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, any>>
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ tool_call_id: 'ts_stop', tool_name: 'ToolSearch' })
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(text).toContain('pong')
    expect(emittedErrors(text)).toHaveLength(0)
    expect(emittedToolCalls(text)).toHaveLength(0)
  })

  it('stops ToolSearch discovery after ten continuations and reports V5_TOOL_DISCOVERY_EXHAUSTED', async () => {
    const searchRound = (n: number): Response => {
      const frames: Array<[string, unknown]> = []
      if (n === 1) frames.push(['context_config', { context_id: 'ctx_demo_1' }])
      frames.push(['tool_call_delta', { tool_call_id: `ts_${n}`, tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }])
      frames.push(['request_completion', { status: 'completed', finish_reason: 'tool_calls' }])
      return sse(frames)
    }
    const calls: CapturedCall[] = []
    const responses = Array.from({ length: 11 }, (_, i) => searchRound(i + 1))
    const text = await runChat(clientReturning(responses, calls), desktopSession())

    expect(calls).toHaveLength(11)
    const errors = emittedErrors(text)
    expect(errors).toHaveLength(1)
    expect(errors[0]!['code']).toBe('V5_TOOL_DISCOVERY_EXHAUSTED')
    expect(emittedEventNames(text)).not.toContain('done')
  })

  it('accumulates usage across a recovery continuation and emits the aggregate once', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_demo_1' }],
        ['token_usage', { prompt_tokens: 10, completion_tokens: 2 }],
        ['tool_call_delta', { tool_call_id: 'call_img_u1', tool_name: 'GenerateImage', arguments_delta: '{"prompt":"x"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse([
        ['token_usage', { prompt_tokens: 12, completion_tokens: 3 }],
        ['output_text_delta', { delta: 'pong' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ]),
    ], calls), desktopSession())

    expect(calls).toHaveLength(2)
    const usages = text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: token_usage'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, unknown>)
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })
  })
})

describe('exec_tools completion envelope (shared implementation)', () => {
  it('is byte-identical to the captured full envelope shape', () => {
    const content = buildExecToolsContent({ parts: [{ toolCallId: 'call_1', name: 'bash', content: 'hi' }], wallTimeMs: 3383 })
    expect(content).toBe(JSON.stringify({
      output: 'Script completed with cell ID 1\nWall time 3.4 seconds\nOutput:\n\nhi',
      wall_time_ms: 3383,
      code_mode_toolcall_stats: { toolcall_count: 1, success_toolcall_count: 1 },
      nested_tool_results: [{ tool_call_id: 'call_1', tool_name: 'bash', content: 'hi' }],
    }))
  })

  it('normalises variants and falls back to full with the legacy warning text', () => {
    expect(EXEC_ENVELOPE_VARIANTS).toEqual(['full', 'no-nested', 'minimal', 'off'])
    expect(normalizeExecEnvelopeVariant(undefined)).toEqual({ variant: 'full', warning: '' })
    expect(normalizeExecEnvelopeVariant(' MINIMAL ')).toEqual({ variant: 'minimal', warning: '' })
    expect(normalizeExecEnvelopeVariant('bogus')).toEqual({
      variant: 'full',
      warning: 'unknown TRAE_DESKTOP_EXEC_ENVELOPE=bogus (expected full|no-nested|minimal|off), using full',
    })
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

function clientReturning(responses: Response[], calls: CapturedCall[], extraOptions: Record<string, unknown> = {}): TraeAgentV3Client {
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
      ...extraOptions,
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
  return await runChatWith(client, openAiPayload(session, withImage))
}

async function runChatWith(client: TraeAgentV3Client, payload: Record<string, unknown>): Promise<string> {
  const result = await runTraeAgentV5Chat(client, JSON.stringify(payload))
  expect(result.ok).toBe(true)
  if (result === undefined || !result.ok) throw new Error(`v5 chat failed: ${JSON.stringify(result)}`)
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

  it('carries history.session_id in the v5_session echo (billing cache backfill key)', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['history', { history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: 'sess_srv_1' } }],
      ...ANSWER_FRAMES,
    ])], calls), desktopSession())
    expect(sessionEvents(text).at(-1)).toEqual({
      context_id: 'ctx_demo_1',
      history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: 'sess_srv_1' },
      user_message_id: 'umsg_demo_1',
    })
  })

  it('reads the real capture shape: metadata.session_id without history.session_id, and marks single usage frame', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['metadata', { model: '', session_id: 'sess_meta_1', prompt_cache_pool_record: null }],
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['history', { history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv' } }],
      ['output_text_delta', { delta: 'pong' }],
      ['token_usage', { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ])], calls), desktopSession())
    expect(sessionEvents(text).at(-1)).toMatchObject({
      context_id: 'ctx_demo_1',
      history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: 'sess_meta_1' },
    })
    const meta = text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: v5_usage_meta'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as { frames: number })
    expect(meta).toEqual([{ frames: 1 }])
  })

  it('backfills session_id when metadata arrives after history', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['history', { history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv' } }],
      ['metadata', { model: '', session_id: 'sess_late_1', prompt_cache_pool_record: null }],
      ['output_text_delta', { delta: 'pong' }],
      ['token_usage', { prompt_tokens: 10, completion_tokens: 1, cache_read_input_tokens: 0 }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ])], calls), desktopSession())
    expect(sessionEvents(text).at(-1)).toMatchObject({
      context_id: 'ctx_demo_1',
      history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: 'sess_late_1' },
    })
  })

  it('keeps metadata.session_id over a later null/empty history.session_id and merges cache details without zero-overwrite', async () => {
    const calls: CapturedCall[] = []
    const text = await runChat(clientReturning([sse([
      ['metadata', { model: '', session_id: 'sess_meta_2', prompt_cache_pool_record: null }],
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['history', { history: { history_id: 'hist_b', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: null } }],
      ['history', { history: { history_id: 'hist_c', conversation_id: 'conv_srv', agent_run_id: 'arun_srv', session_id: '' } }],
      ['token_usage', { prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 0, prompt_tokens_details: { cached_tokens: 4096 } }],
      ['token_usage', { prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 0, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 12 } }],
      ...ANSWER_FRAMES,
    ])], calls), desktopSession())
    expect(sessionEvents(text).at(-1)).toMatchObject({
      history: { history_id: 'hist_c', session_id: 'sess_meta_2' },
    })
    const usages = text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: token_usage'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, unknown>)
    expect(usages).toHaveLength(1)
    expect(usages[0]['prompt_tokens_details']).toEqual({ cached_tokens: 4096, cache_write_tokens: 12 })
    expect(usages[0]['session_id']).toBeUndefined()

    const zeroFirst = await runChat(clientReturning([sse([
      ['metadata', { model: '', session_id: 'sess_meta_3' }],
      ['context_config', { context_id: 'ctx_demo_1' }],
      ['token_usage', { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } }],
      ['token_usage', { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 256 } }],
      ...ANSWER_FRAMES,
    ])], []), desktopSession())
    const zeroFirstUsages = zeroFirst.split('\n\n')
      .filter(chunk => chunk.startsWith('event: token_usage'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, unknown>)
    expect((zeroFirstUsages[0]?.['prompt_tokens_details'] as Record<string, unknown>)['cached_tokens']).toBe(256)
  })

  it('closes a mixed ToolSearch + real tool round inside the same v5 session without reporting degraded', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const text = await runChatWith(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_mix_1' }],
        ['history', { history: { history_id: 'hist_mix_1', conversation_id: 'conv_mix_1', agent_run_id: 'arun_mix_1' } }],
        ['token_usage', { prompt_tokens: 40, completion_tokens: 3 }],
        ['tool_call_delta', { tool_call_id: 'ts_mix_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['tool_call_delta', { tool_call_id: 'call_mix_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse([
        ['history', { history: { history_id: 'hist_mix_2' } }],
        ['token_usage', { prompt_tokens: 45, completion_tokens: 4 }],
        ['tool_call_delta', { tool_call_id: 'call_mix_2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
    ], calls), payloadWithTools([bashTool], desktopSession()))

    expect(calls).toHaveLength(2)
    const first = unsealed(calls[0]!)
    const continuation = unsealed(calls[1]!)
    expect(continuation['context_id']).toBe('ctx_mix_1')
    expect(continuation['history_id_list']).toEqual(['hist_mix_1'])
    expect(continuation['turn']).toMatchObject({
      user_message_id: first['turn']['user_message_id'],
      conversation_id: 'conv_mix_1',
      agent_run_id: 'arun_mix_1',
    })
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, unknown>>
    expect(results.map(item => item['tool_call_id'])).toEqual(['ts_mix_1', 'call_mix_1'])
    expect(results.map(item => item['tool_name'])).toEqual(['ToolSearch', 'DeferExecuteTool'])
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(String(results[1]!['content'])).toBe('这一轮包含工具发现，你的 bash 调用本轮未执行；工具定义已返回，请现在重新发起。')

    const toolCalls = emittedToolCalls(text)
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({ id: 'call_mix_2', function: { name: 'bash', arguments: '{"command":"echo hi"}' }, upstream_name: 'DeferExecuteTool' })
    expect(text).not.toContain('ts_mix_1')
    expect(text).not.toContain('call_mix_1"')
    expect(text).not.toContain('ToolSearch')
    expect(emittedErrors(text)).toHaveLength(0)
    expect(sessionEvents(text).some(event => typeof event === 'object' && event !== null && 'degraded' in event)).toBe(false)
    expect(sessionEvents(text).at(-1)).toMatchObject({
      context_id: 'ctx_mix_1',
      history: { history_id: 'hist_mix_2', conversation_id: 'conv_mix_1', agent_run_id: 'arun_mix_1' },
    })
    const usages = text.split('\n\n')
      .filter(chunk => chunk.startsWith('event: token_usage'))
      .map(chunk => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Record<string, unknown>)
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({ prompt_tokens: 45, completion_tokens: 7 })
  })

  it('answers a mixed ToolSearch + exec_tools round with the desktop completion envelope before re-issuing', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const readTool = {
      type: 'function',
      function: { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    }
    const code = 'tools.bash({command: "echo hi"})\ntools.read({path: "demo.txt"})'
    const text = await runChatWith(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_exec_mix' }],
        ['history', { history: { history_id: 'hist_exec_mix_1', conversation_id: 'conv_exec_mix', agent_run_id: 'arun_exec_mix' } }],
        ['tool_call_delta', { tool_call_id: 'ts_exec_mix', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash","read"]}' }],
        ['tool_call_delta', { tool_call_id: 'call_exec_mix', tool_name: 'exec_tools', arguments_delta: JSON.stringify({ code }) }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse([
        ['history', { history: { history_id: 'hist_exec_mix_2' } }],
        ['tool_call_delta', { tool_call_id: 'call_exec_after', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
    ], calls), payloadWithTools([bashTool, readTool], desktopSession()))

    expect(calls).toHaveLength(2)
    const continuation = unsealed(calls[1]!)
    expect(continuation['context_id']).toBe('ctx_exec_mix')
    const results = continuation['input']['tool_results']['results'] as Array<Record<string, any>>
    expect(results.map(item => item['tool_name'])).toEqual(['ToolSearch', 'exec_tools'])
    expect(String(results[0]!['content'])).toContain('## bash')
    expect(String(results[0]!['content'])).toContain('## read')

    const envelope = JSON.parse(String(results[1]!['content'])) as Record<string, any>
    expect(Object.keys(envelope)).toEqual(['output', 'wall_time_ms', 'code_mode_toolcall_stats', 'nested_tool_results'])
    expect(envelope['wall_time_ms']).toBe(0)
    expect(envelope['code_mode_toolcall_stats']).toEqual({ toolcall_count: 2, success_toolcall_count: 2 })
    const nested = envelope['nested_tool_results'] as Array<Record<string, any>>
    expect(nested.map(item => item['tool_name'])).toEqual(['bash', 'read'])
    expect(nested.every(item => item['tool_call_id'] === 'call_exec_mix')).toBe(true)
    expect(nested[0]!['content']).toBe('这一轮包含工具发现，你的 bash 调用本轮未执行；工具定义已返回，请现在重新发起。')
    expect(nested[1]!['content']).toBe('这一轮包含工具发现，你的 read 调用本轮未执行；工具定义已返回，请现在重新发起。')
    expect(String(envelope['output'])).toContain('这一轮包含工具发现，你的 bash 调用本轮未执行')
    expect(String(envelope['output'])).toContain('这一轮包含工具发现，你的 read 调用本轮未执行')

    const toolCalls = emittedToolCalls(text)
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({ id: 'call_exec_after', function: { name: 'bash', arguments: '{"command":"echo hi"}' } })
    expect(emittedErrors(text)).toHaveLength(0)
  })

  it('emits V5_NO_CONTEXT once with usage and no output/done when a mixed discovery round has no context_id', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const text = await runChatWith(clientReturning([sse([
      ['token_usage', { prompt_tokens: 10, completion_tokens: 2 }],
      ['tool_call_delta', { tool_call_id: 'ts_mix_nc', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
      ['tool_call_delta', { tool_call_id: 'call_mix_nc', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])], calls), payloadWithTools([bashTool], desktopSession()))

    expect(calls).toHaveLength(1)
    const errors = emittedErrors(text)
    expect(errors).toHaveLength(1)
    expect(errors[0]!['code']).toBe('V5_NO_CONTEXT')
    const names = emittedEventNames(text)
    expect(names).toContain('token_usage')
    expect(names).toContain('error')
    expect(names).not.toContain('output')
    expect(names).not.toContain('done')
    expect(names.indexOf('token_usage')).toBeLessThan(names.indexOf('error'))
  })

  it('delivers a final text answer when the model does not re-issue tools after a mixed discovery round', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const text = await runChatWith(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_mix_text' }],
        ['history', { history: { history_id: 'hist_mix_text_1', conversation_id: 'conv_mix_text', agent_run_id: 'arun_mix_text' } }],
        ['tool_call_delta', { tool_call_id: 'ts_mix_text', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['tool_call_delta', { tool_call_id: 'call_mix_text', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
      sse([
        ['history', { history: { history_id: 'hist_mix_text_2' } }],
        ['output_text_delta', { delta: '无需执行工具，直接回答。' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ]),
    ], calls), payloadWithTools([bashTool], desktopSession()))

    expect(calls).toHaveLength(2)
    const continuation = unsealed(calls[1]!)
    expect((continuation['input']['tool_results']['results'] as unknown[])).toHaveLength(2)
    expect(emittedToolCalls(text)).toHaveLength(0)
    expect(emittedErrors(text)).toHaveLength(0)
    expect(text).toContain('无需执行工具，直接回答。')
    expect(emittedEventNames(text)).toContain('done')
    expect(sessionEvents(text).at(-1)).toMatchObject({
      context_id: 'ctx_mix_text',
      history: { history_id: 'hist_mix_text_2' },
    })
  })

  it('keeps legacy immediate delivery when mixedDiscovery is explicitly off', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const text = await runChatWith(clientReturning([
      sse([
        ['context_config', { context_id: 'ctx_mix_off' }],
        ['history', { history: { history_id: 'hist_mix_off', conversation_id: 'conv_mix_off', agent_run_id: 'arun_mix_off' } }],
        ['tool_call_delta', { tool_call_id: 'ts_mix_off', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
        ['tool_call_delta', { tool_call_id: 'call_mix_off', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ]),
    ], calls, { mixedDiscovery: false }), payloadWithTools([bashTool], desktopSession()))

    expect(calls).toHaveLength(1)
    const toolCalls = emittedToolCalls(text)
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({ id: 'call_mix_off', function: { name: 'bash' }, upstream_name: 'DeferExecuteTool' })
    expect(text).not.toContain('ToolSearch')
    expect(emittedErrors(text)).toHaveLength(0)
  })

  it('leaves nothing dangling for the next tool turn after a mixed discovery round', async () => {
    const calls: CapturedCall[] = []
    const bashTool = {
      type: 'function',
      function: { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    }
    const text = await runChatWith(clientReturning([sse(ANSWER_FRAMES)], calls), payloadWithTools([bashTool], desktopSession({
      kind: 'tool',
      contextId: 'ctx_mix_1',
      historyIdList: ['hist_mix_1', 'hist_mix_2'],
      userText: '',
      toolResults: [{ toolCallId: 'call_mix_2', name: 'DeferExecuteTool', content: 'hi' }],
    })))

    expect(calls).toHaveLength(1)
    const body = unsealed(calls[0]!)
    expect(body['context_id']).toBe('ctx_mix_1')
    expect(body['history_id_list']).toEqual(['hist_mix_1', 'hist_mix_2'])
    const results = body['input']['tool_results']['results'] as Array<Record<string, unknown>>
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ tool_call_id: 'call_mix_2', tool_name: 'DeferExecuteTool' })
    expect(emittedErrors(text)).toHaveLength(0)
    expect(emittedToolCalls(text)).toHaveLength(0)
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

describe('token_usage alias forwarding', () => {
  it('preserves explicit zero cache counters so the gateway can trigger ledger backfill', async () => {
    const text = await runChat(clientReturning([sse([
      ['token_usage', {
        prompt_tokens: 8192,
        completion_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }],
      ...ANSWER_FRAMES,
    ])], []), desktopSession())
    const usageChunk = text.split('\n\n').find(chunk => chunk.startsWith('event: token_usage'))
    expect(usageChunk).toBeDefined()
    const usage = JSON.parse(String(usageChunk).slice(String(usageChunk).indexOf('data: ') + 6)) as Record<string, any>
    expect(usage['cache_read_input_tokens']).toBe(0)
    expect(usage['cache_creation_input_tokens']).toBe(0)
    expect(usage['prompt_tokens']).toBe(8192)
    expect(usage['completion_tokens']).toBe(5)
  })

  it('keeps a positive cache counter when another token_usage frame reports zero', async () => {
    const text = await runChat(clientReturning([sse([
      ['token_usage', { prompt_tokens: 8192, completion_tokens: 5, cache_read_input_tokens: 4096 }],
      ['token_usage', { prompt_tokens: 8192, completion_tokens: 5, cache_read_input_tokens: 0 }],
      ...ANSWER_FRAMES,
    ])], []), desktopSession())
    const usageChunk = text.split('\n\n').find(chunk => chunk.startsWith('event: token_usage'))
    expect(usageChunk).toBeDefined()
    const usage = JSON.parse(String(usageChunk).slice(String(usageChunk).indexOf('data: ') + 6)) as Record<string, any>
    expect(usage['cache_read_input_tokens']).toBe(4096)
  })

  it('keeps input_tokens_details cache counters in the aggregated token_usage frame', async () => {
    const text = await runChat(clientReturning([sse([
      ['token_usage', {
        prompt_tokens: 100,
        completion_tokens: 5,
        input_tokens_details: { cached_tokens: 30, cache_write_tokens: 12 },
      }],
      ...ANSWER_FRAMES,
    ])], []), desktopSession())
    const usageChunk = text.split('\n\n').find(chunk => chunk.startsWith('event: token_usage'))
    expect(usageChunk).toBeDefined()
    const usage = JSON.parse(String(usageChunk).slice(String(usageChunk).indexOf('data: ') + 6)) as Record<string, any>
    expect(usage['prompt_tokens']).toBe(100)
    expect(usage['completion_tokens']).toBe(5)
    expect(usage['input_tokens_details']).toEqual({ cached_tokens: 30, cache_write_tokens: 12 })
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
