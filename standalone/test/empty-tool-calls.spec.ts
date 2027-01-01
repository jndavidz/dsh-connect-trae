import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTraeTransport,
  EMPTY_TOOL_CALLS_AFTER_RETRY,
  EMPTY_TOOL_CALLS_STREAMED,
  isToolCallFinishReason,
  unsealAgentV5BodyForTest,
} from '../src/index.ts'

const fingerprint = {
  zone: 'home',
  machineId: 'a'.repeat(64),
  deviceId: '100000000000001',
  appVersion: '3.4.46',
  buildVersion: '20261229',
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

function sse(frames: Array<[string, Record<string, unknown>]>): Response {
  return new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeTransport(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl, ...extra })
}

function parseErrorEvent(text: string): Record<string, unknown> | undefined {
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n')
    if (!lines.includes('event: error')) continue
    const dataLine = lines.find((line) => line.startsWith('data: '))
    if (!dataLine) continue
    try {
      return JSON.parse(dataLine.slice(6)) as Record<string, unknown>
    } catch { /* ignore malformed */ }
  }
  return undefined
}

function requestBody() {
  return {
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'continue' }],
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('empty tool-call turn guard (v5 path)', () => {
  it('retries once when v5 ends with tool_calls but emits no tool_calls, then returns the retry answer', async () => {
    const urls: string[] = []
    const sealedBodies: Array<{ body: string, headers: Record<string, string> }> = []
    let attempts = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      urls.push(new URL(url).pathname)
      sealedBodies.push({
        body: String(init?.body ?? ''),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['context_config', { context_id: 'ctx_discarded' }],
          ['history', { history: { history_id: 'hist_discarded', conversation_id: 'conv_discarded', agent_run_id: 'arun_discarded' } }],
          ['reasoning_delta', { delta: 'stale reasoning from discarded attempt' }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
        ])
      }
      return sse([
        ['context_config', { context_id: 'ctx_retry' }],
        ['reasoning_delta', { delta: 'fresh reasoning' }],
        ['output_text_delta', { delta: 'recovered-v5' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch

    const sessionPayload = {
      ...requestBody(),
      v5_session: {
        mode: 'desktop',
        kind: 'user',
        userId: '100000000000000001',
        conversationId: 'conv_same_request',
        agentRunId: 'arun_same_request',
        userMessageId: 'umsg_same_request',
        contextId: null,
        historyIdList: [],
        userText: 'continue',
        toolResults: [],
      },
    }
    const result = await makeTransport(fetchImpl).chatStream(sessionPayload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('recovered-v5')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).not.toContain('stale reasoning from discarded attempt')
    expect(text).not.toContain('ctx_discarded')
    expect(text).not.toContain('conv_discarded')
    expect(attempts).toBe(2)
    expect(urls).toEqual(['/api/agent/v5/generate', '/api/agent/v5/generate'])
    const plainBodies: string[] = []
    for (const call of sealedBodies) {
      const plain = unsealAgentV5BodyForTest(
        call.body,
        call.headers['x-request-pin'] ?? '',
        call.headers['x-requested-at'] ?? '',
      )
      plainBodies.push(plain)
      expect(plain).toContain('conv_same_request')
      expect(plain).toContain('arun_same_request')
      expect(plain).toContain('umsg_same_request')
    }
    expect(plainBodies).toHaveLength(2)
    expect(JSON.parse(plainBodies[1]!)).toEqual(JSON.parse(plainBodies[0]!))
  })

  it('accepts equivalent tool_use finish reasons as empty tool-call turns', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['reasoning_delta', { delta: 'stale reasoning' }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_use' }],
        ])
      }
      return sse([
        ['output_text_delta', { delta: 'recovered-tool-use' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('recovered-tool-use')
    expect(attempts).toBe(2)
  })

  it('returns an explicit error when the single retry is still an empty tool-call turn', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      return sse([
        ['reasoning_delta', { delta: `attempt-${attempts} reasoning` }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      kind: 'server',
      code: EMPTY_TOOL_CALLS_AFTER_RETRY,
    })
    if (result.ok) return
    expect(result.message).toContain('finish_reason=tool_calls')
    expect(result.message).toContain('no tool_calls')
    expect(attempts).toBe(2)
  })

  it('does not retry a normal v5 tool_calls turn', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      return sse([
        ['tool_call_delta', { tool_call_id: 'call_ok', tool_name: 'bash', arguments_delta: '{"command":"echo ok"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }) as typeof fetch
    const payload = {
      ...requestBody(),
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }

    const result = await makeTransport(fetchImpl).chatStream(payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(attempts).toBe(1)
  })

  it('does not retry a normal v5 stop turn', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      return sse([
        ['output_text_delta', { delta: 'normal-stop' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('normal-stop')
    expect(text).toContain('"finish_reason":"stop"')
    expect(attempts).toBe(1)
  })

  it('still streams visible v5 text before the upstream turn ends', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(c) { controller = c },
    })
    const fetchImpl = (async () => new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch
    const encoder = new TextEncoder()

    const pending = makeTransport(fetchImpl).chatStream(requestBody())
    controller.enqueue(encoder.encode('event: output_text_delta\ndata: {"delta":"first-chunk"}\n\n'))
    const result = await pending
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const reader = result.response.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('first-chunk')

    controller.enqueue(encoder.encode('event: output_text_delta\ndata: {"delta":"second-chunk"}\n\n'))
    controller.enqueue(encoder.encode('event: request_completion\ndata: {"status":"completed","finish_reason":"stop"}\n\n'))
    controller.close()
    let rest = ''
    while (true) {
      const next = await reader.read()
      if (next.done) break
      rest += new TextDecoder().decode(next.value)
    }
    expect(rest).toContain('second-chunk')
    expect(rest).toContain('"finish_reason":"stop"')
  })

  it('turns an empty tool-call terminal into an explicit stream error if visible text was already sent', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      return sse([
        ['output_text_delta', { delta: 'partial-visible-answer' }],
        ['token_usage', { prompt_tokens: 111, completion_tokens: 11, total_tokens: 122 }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('partial-visible-answer')
    expect(text).toContain('event: error')
    expect(text).toContain(`"code":"${EMPTY_TOOL_CALLS_STREAMED}"`)
    expect(text).not.toContain('event: done')
    expect(text).not.toContain('"prompt_tokens"')
    expect(attempts).toBe(1)
  })
})

describe('empty tool-call turn guard (v3 fallback path)', () => {
  it('retries v3 once after v5 fallback and returns the v3 retry answer', async () => {
    const paths: string[] = []
    let v3Attempts = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      paths.push(path)
      if (path === '/api/agent/v5/generate') {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (path === '/api/agent/v3/create_agent_task') {
        v3Attempts += 1
        if (v3Attempts === 1) {
          return sse([['turn_completion', { finish_reason: 'tool_calls', task_completion: true }]])
        }
        return sse([
          ['thought', { thought: 'v3-recovered' }],
          ['turn_completion', { finish_reason: 'stop', task_completion: true }],
        ])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('v3-recovered')
    expect(text).toContain('"finish_reason":"stop"')
    expect(paths).toEqual([
      '/api/agent/v5/generate',
      '/api/agent/v3/create_agent_task',
      '/api/agent/v3/create_agent_task',
    ])
  })

  it('turns a v3 empty tool-call turn into an explicit error instead of a silent stop', async () => {
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      if (path === '/api/agent/v5/generate') {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (path === '/api/agent/v3/create_agent_task') {
        return sse([
          ['thought', { thought: 'v3-partial-thought' }],
          ['turn_completion', { finish_reason: 'tool_calls', task_completion: true }],
        ])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('v3-partial-thought')
    expect(text).toContain('event: error')
    expect(text).toContain(`"code":"${EMPTY_TOOL_CALLS_STREAMED}"`)
    expect(text).not.toContain('"finish_reason":"stop"')
    expect(text).not.toContain('event: done')
  })

  it('returns an explicit error when the v3 retry is still an empty tool-call turn', async () => {
    const paths: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      paths.push(path)
      if (path === '/api/agent/v5/generate') {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (path === '/api/agent/v3/create_agent_task') {
        return sse([['turn_completion', { finish_reason: 'tool_calls', task_completion: true }]])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      kind: 'server',
      code: EMPTY_TOOL_CALLS_AFTER_RETRY,
    })
    expect(paths).toEqual([
      '/api/agent/v5/generate',
      '/api/agent/v3/create_agent_task',
      '/api/agent/v3/create_agent_task',
    ])
  })
})


describe('empty tool-call turn guard (switch, aliases, abort, usage)', () => {
  it('covers the singular tool_call alias', () => {
    expect(isToolCallFinishReason('tool_calls')).toBe(true)
    expect(isToolCallFinishReason('tool_call')).toBe(true)
    expect(isToolCallFinishReason('tool_use')).toBe(true)
    expect(isToolCallFinishReason('function_call')).toBe(true)
    expect(isToolCallFinishReason('stop')).toBe(false)
    expect(isToolCallFinishReason('length')).toBe(false)
  })

  it('does not guard or retry when emptyToolCallGuard=false', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      return sse([
        ['reasoning_delta', { delta: 'stale reasoning' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }) as typeof fetch
    const transport = createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl, emptyToolCallGuard: false })

    const result = await transport.chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(text).not.toContain('event: error')
    expect(attempts).toBe(1)
  })

  it('returns CLIENT_ABORTED without retrying when aborted before the first visible event', async () => {
    let attempts = 0
    let started!: () => void
    const fetchStarted = new Promise<void>((resolve) => { started = resolve })
    const fetchImpl = (async () => {
      attempts += 1
      started()
      return new Response(new ReadableStream<Uint8Array>({ start() { /* deliberately never enqueues */ } }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch
    const abort = new AbortController()
    const pending = makeTransport(fetchImpl).chatStream(requestBody(), abort.signal)
    await fetchStarted
    await new Promise((resolve) => setTimeout(resolve, 0))
    abort.abort()

    const result = await pending
    expect(result).toMatchObject({ ok: false, status: 499, kind: 'client', code: 'CLIENT_ABORTED' })
    expect(attempts).toBe(1)
  })

  it('discards first-attempt token_usage and keeps only the retry usage', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['reasoning_delta', { delta: 'stale usage attempt' }],
          ['token_usage', { prompt_tokens: 111, completion_tokens: 11, total_tokens: 122 }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
        ])
      }
      return sse([
        ['output_text_delta', { delta: 'fresh-usage-answer' }],
        ['token_usage', { prompt_tokens: 22, completion_tokens: 2, total_tokens: 24 }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('fresh-usage-answer')
    expect(text).toContain('"prompt_tokens":22')
    expect(text).not.toContain('"prompt_tokens":111')
    expect(attempts).toBe(2)
  })

  it('retries v3 empty terminals whose finish_reason is function_call or tool_call', async () => {
    for (const finishReason of ['function_call', 'tool_call']) {
      const paths: string[] = []
      let v3Attempts = 0
      const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const path = new URL(url).pathname
        paths.push(path)
        if (path === '/api/agent/v5/generate') {
          return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
        }
        if (path === '/api/agent/v3/create_agent_task') {
          v3Attempts += 1
          if (v3Attempts === 1) {
            return sse([['turn_completion', { finish_reason: finishReason, task_completion: true }]])
          }
          return sse([
            ['thought', { thought: `v3-recovered-${finishReason}` }],
            ['turn_completion', { finish_reason: 'stop', task_completion: true }],
          ])
        }
        return new Response('unexpected', { status: 500 })
      }) as typeof fetch

      const result = await makeTransport(fetchImpl).chatStream(requestBody())
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const text = await result.response.text()
      expect(text).toContain(`v3-recovered-${finishReason}`)
      expect(text).toContain('"finish_reason":"stop"')
      expect(paths).toEqual([
        '/api/agent/v5/generate',
        '/api/agent/v3/create_agent_task',
        '/api/agent/v3/create_agent_task',
      ])
    }
  })

  it('retries a v3 reasoning-only turn that ends with an empty tool_calls terminal', async () => {
    const paths: string[] = []
    let v3Attempts = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      paths.push(path)
      if (path === '/api/agent/v5/generate') {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (path === '/api/agent/v3/create_agent_task') {
        v3Attempts += 1
        if (v3Attempts === 1) {
          return sse([
            ['output', { reasoning_content: 'v3-only-reasoning' }],
            ['turn_completion', { finish_reason: 'tool_calls', task_completion: true }],
          ])
        }
        return sse([
          ['thought', { thought: 'v3-after-reasoning-recovery' }],
          ['turn_completion', { finish_reason: 'stop', task_completion: true }],
        ])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const result = await makeTransport(fetchImpl).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('v3-after-reasoning-recovery')
    expect(text).not.toContain('v3-only-reasoning')
    expect(paths).toEqual([
      '/api/agent/v5/generate',
      '/api/agent/v3/create_agent_task',
      '/api/agent/v3/create_agent_task',
    ])
  })

  it('does not retry a normal v3 tool_calls turn', async () => {
    let v3Attempts = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      if (path === '/api/agent/v5/generate') {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      if (path === '/api/agent/v3/create_agent_task') {
        v3Attempts += 1
        return sse([
          ['tool_call', { toolcall_id: 'call_v3_ok', tool_name: 'bash', arguments: '{"command":"echo ok"}' }],
          ['turn_completion', { finish_reason: 'tool_calls', task_completion: true }],
        ])
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    const payload = {
      ...requestBody(),
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }

    const result = await makeTransport(fetchImpl).chatStream(payload)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(v3Attempts).toBe(1)
  })
})


describe('empty tool-call turn guard structured logs', () => {
  type LogEntry = { message: string, detail?: unknown }

  it('logs discard_retry with fields when first attempt is empty and retry succeeds', async () => {
    const logs: LogEntry[] = []
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['reasoning_delta', { delta: 'only reasoning' }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
        ])
      }
      return sse([
        ['output_text_delta', { delta: 'fresh answer' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch
    const result = await makeTransport(fetchImpl, { log: (message: string, detail?: unknown) => logs.push({ message, detail }) }).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (result.ok) await result.response.text()
    expect(logs).toHaveLength(1)
    expect(logs[0]!.message).toContain('retrying the same request once')
    expect(logs[0]!.detail).toMatchObject({
      event: 'empty_tool_call_guard',
      route: 'v5',
      branch: 'discard_retry',
      finishReason: 'tool_calls',
      visibleOutput: false,
      upstreamStatus: 200,
      attempt: 1,
    })
  })

  it('logs retry_exhausted with errorCode when retry is still an empty tool-call turn', async () => {
    const logs: LogEntry[] = []
    const fetchImpl = (async () => sse([
      ['reasoning_delta', { delta: 'still empty' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])) as typeof fetch
    const result = await makeTransport(fetchImpl, { log: (message: string, detail?: unknown) => logs.push({ message, detail }) }).chatStream(requestBody())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(EMPTY_TOOL_CALLS_AFTER_RETRY)
    expect(logs.map((entry) => (entry.detail as Record<string, unknown>)['branch'])).toEqual(['discard_retry', 'retry_exhausted'])
    expect(logs[1]!.detail).toMatchObject({
      event: 'empty_tool_call_guard',
      route: 'v5',
      branch: 'retry_exhausted',
      finishReason: 'tool_calls',
      visibleOutput: false,
      errorCode: EMPTY_TOOL_CALLS_AFTER_RETRY,
      upstreamStatus: 200,
      attempt: 2,
    })
  })

  it('logs streamed_error with visibleOutput=true when empty terminal arrives after visible output', async () => {
    const logs: LogEntry[] = []
    const fetchImpl = (async () => sse([
      ['output_text_delta', { delta: 'partial-visible-answer' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])) as typeof fetch
    const result = await makeTransport(fetchImpl, { log: (message: string, detail?: unknown) => logs.push({ message, detail }) }).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(parseErrorEvent(text)?.['code']).toBe(EMPTY_TOOL_CALLS_STREAMED)
    expect(logs).toHaveLength(1)
    expect(logs[0]!.message).toContain('after output was already streamed')
    expect(logs[0]!.detail).toMatchObject({
      event: 'empty_tool_call_guard',
      route: 'v5',
      branch: 'streamed_error',
      finishReason: 'tool_calls',
      visibleOutput: true,
      errorCode: EMPTY_TOOL_CALLS_STREAMED,
      upstreamStatus: 200,
      attempt: 1,
    })
  })

  it('logs retry_failed with the retry upstream status/code when the retry returns a server error', async () => {
    const logs: LogEntry[] = []
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['reasoning_delta', { delta: 'empty first attempt' }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
        ])
      }
      return new Response(JSON.stringify({ code: 5900001, message: 'upstream internal error' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    const result = await makeTransport(fetchImpl, { log: (message: string, detail?: unknown) => logs.push({ message, detail }) }).chatStream(requestBody())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.status).toBe(500)
    const guardLogs = logs.filter((entry) => (entry.detail as Record<string, unknown> | undefined)?.['event'] === 'empty_tool_call_guard')
    expect(guardLogs.map((entry) => (entry.detail as Record<string, unknown>)['branch'])).toEqual(['discard_retry', 'retry_failed'])
    expect(guardLogs[1]!.detail).toMatchObject({
      event: 'empty_tool_call_guard',
      route: 'v5',
      branch: 'retry_failed',
      finishReason: 'tool_calls',
      visibleOutput: false,
      upstreamStatus: 500,
      attempt: 2,
      failure: 'upstream_error',
    })
    expect((guardLogs[1]!.detail as Record<string, unknown>)['errorCode']).toBeTruthy()
  })

  it('never lets a throwing log hook break the guard flow', async () => {
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return sse([
          ['reasoning_delta', { delta: 'empty first' }],
          ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
        ])
      }
      return sse([
        ['output_text_delta', { delta: 'still recovered' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }) as typeof fetch
    const result = await makeTransport(fetchImpl, { log: () => { throw new Error('logger boom') } }).chatStream(requestBody())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('still recovered')
    expect(attempts).toBe(2)
  })
})
