import { describe, expect, it } from 'vitest'
import { createApp } from '../src/http.js'
import { LlmQuotaError } from '../src/llm/client.js'
import { StubLlm } from '../src/llm/stub.js'
import { sampleAnalysis, sampleRequest, silentLog } from './helpers.js'

const post = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request('/handover', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

describe('POST /handover', () => {
  it('returns a handover with requestId', async () => {
    const res = await post(createApp({ llm: new StubLlm(() => sampleAnalysis), log: silentLog }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ morningDate: '2026-05-30', cached: false })
    expect(body.items.length).toBeGreaterThan(0)
    expect(body.requestId).toBeTruthy()
  })

  it('serves an identical repeat request from cache without a model call', async () => {
    const llm = new StubLlm(() => sampleAnalysis)
    const app = createApp({ llm, log: silentLog })
    await post(app, sampleRequest('2026-05-30'))
    const second = await (await post(app, sampleRequest('2026-05-30'))).json()
    expect(second.cached).toBe(true)
    expect(llm.calls).toHaveLength(1)
  })

  it.each([
    ['malformed JSON', '{"hotel":'],
    ['invalid date', { ...sampleRequest('2026-05-30'), morningDate: '2026-13-01' }],
    ['wrong field type', { ...sampleRequest('2026-05-30'), events: 'none' }],
    ['invalid timestamp', { ...sampleRequest('2026-05-30'), events: [{ id: 'x', timestamp: 'yesterday', type: 'note', description: 'd' }] }],
  ])('rejects %s with 400', async (_name, body) => {
    const res = await post(createApp({ llm: new StubLlm(() => sampleAnalysis), log: silentLog }), body)
    expect(res.status).toBe(400)
  })

  it('returns a warning, not all-clear, for an empty feed', async () => {
    const res = await post(createApp({ llm: null, log: silentLog }), { ...sampleRequest('2026-05-30'), events: [], proseText: '' })
    expect(res.status).toBe(200)
    expect((await res.json()).warnings).toEqual(['No input received; verify the feed.'])
  })

  it('returns 502 when the model output is unusable', async () => {
    const res = await post(createApp({ llm: new StubLlm(() => '{"oops":1}'), log: silentLog }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.items).toBeUndefined()
    expect(body.error).toMatch(/not an empty handover/)
  })

  it('returns 503 with Retry-After when the model quota is exhausted', async () => {
    const llm = new StubLlm(() => {
      throw new LlmQuotaError('quota', 30)
    })
    const res = await post(createApp({ llm, log: silentLog }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('30')
  })

  it('returns 503 when no model is configured', async () => {
    const res = await post(createApp({ llm: null, log: silentLog }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(503)
  })
})

describe('provider outages', () => {
  it('maps a temporary provider outage to 503 with Retry-After after one backoff retry', async () => {
    const { LlmUnavailableError } = await import('../src/llm/client.js')
    const llm = new StubLlm(() => {
      throw new LlmUnavailableError('model overloaded', 20)
    })
    const res = await post(createApp({ llm, log: silentLog, retryDelayMs: 0 }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('20')
    expect(llm.calls).toHaveLength(2)
  })

  it('recovers when the retry succeeds', async () => {
    const { LlmUnavailableError } = await import('../src/llm/client.js')
    let n = 0
    const llm = new StubLlm(() => {
      if (n++ === 0) throw new LlmUnavailableError('model overloaded', 20)
      return sampleAnalysis
    })
    const res = await post(createApp({ llm, log: silentLog, retryDelayMs: 0 }), sampleRequest('2026-05-30'))
    expect(res.status).toBe(200)
  })
})
