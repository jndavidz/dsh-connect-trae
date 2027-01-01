import { describe, expect, it } from 'vitest'
import { createTraeTransport } from '../src/index.ts'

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

function makeTransport(fetchImpl: typeof fetch) {
  return createTraeTransport({ token, fingerprint, zone: 'home', fetchImpl })
}

async function errorEventOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  const block = text.split('\n\n').find((part) => part.split('\n').includes('event: error'))
  expect(block).toBeTruthy()
  const dataLine = block!.split('\n').find((line) => line.startsWith('data: '))!
  return JSON.parse(dataLine.slice(6)) as Record<string, unknown>
}

describe('v5 stream diagnostics', () => {
  it('marks a fast HTTP 200 SSE EOF without request_completion as eof_without_completion (not idle timeout)', async () => {
    const fetchImpl = (async () => sse([
      ['context_config', { context_id: 'ctx_early_eof' }],
      ['history', { history: { history_id: 'hist_early_eof', conversation_id: 'conv_early_eof', agent_run_id: 'arun_early_eof' } }],
    ])) as typeof fetch
    const result = await makeTransport(fetchImpl).chatStream({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'continue' }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const event = await errorEventOf(result.response)
    expect(event['code']).toBe('V5_STALL')
    expect(event['extra']).toMatchObject({
      v5Stall: true,
      stallReason: 'eof_without_completion',
      emittedOutput: false,
      finishReason: '',
    })
    expect(typeof (event['extra'] as Record<string, unknown>)['readElapsedMs']).toBe('number')
  })

  it('records emittedOutput=true when some output was emitted before the stream ended early', async () => {
    const fetchImpl = (async () => sse([
      ['reasoning_delta', { delta: 'early partial reasoning' }],
    ])) as typeof fetch
    const result = await makeTransport(fetchImpl).chatStream({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'continue' }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const event = await errorEventOf(result.response)
    expect(event['code']).toBe('V5_STALL')
    expect(event['extra']).toMatchObject({
      stallReason: 'eof_without_completion',
      emittedOutput: true,
      finishReason: '',
    })
  })
})
