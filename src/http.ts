import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Logger } from 'pino'
import { hashKey, LruCache } from './cache.js'
import { PROMPT_VERSION } from './analysis.js'
import { generateHandover } from './handover.js'
import { LlmError, LlmNotConfiguredError, LlmQuotaError, LlmUnavailableError, unconfiguredLlm, type LlmClient } from './llm/client.js'
import { HandoverRequestSchema, type Handover } from './schema.js'

export function createApp(deps: { llm: LlmClient | null; log: Logger; cache?: LruCache<Handover>; retryDelayMs?: number }) {
  const { llm, log } = deps
  const cache = deps.cache ?? new LruCache<Handover>()
  const app = new Hono()

  app.use('*', requestId())
  app.use('*', secureHeaders())

  app.get('/health', (c) => c.json({ ok: true, model: llm?.model ?? null }))

  app.post('/handover', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: 'Request body too large' }, 413) }), async (c) => {
    const rid = c.get('requestId')
    const started = Date.now()
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      log.info({ requestId: rid, stage: 'validate', reason: 'malformed_json' }, 'rejected request')
      return c.json({ error: 'Malformed JSON body', requestId: rid }, 400)
    }
    const parsed = HandoverRequestSchema.safeParse(body)
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }))
      const b = (typeof body === 'object' && body !== null ? body : {}) as { hotel?: { id?: unknown }; morningDate?: unknown }
      log.info({ requestId: rid, stage: 'validate', reason: 'invalid_request', hotelId: b.hotel?.id, morningDate: b.morningDate, issues }, 'rejected request')
      return c.json({ error: 'Invalid request', issues, requestId: rid }, 400)
    }
    const req = parsed.data
    const inputHash = hashKey(req, llm?.model, PROMPT_VERSION)
    const rlog = log.child({ requestId: rid, hotelId: req.hotel.id, morningDate: req.morningDate, inputHash: inputHash.slice(0, 16) })

    const hit = cache.get(inputHash)
    if (hit) {
      rlog.info({ stage: 'respond', cached: true, latencyMs: Date.now() - started }, 'handover served from cache')
      return c.json({ ...hit, requestId: rid, cached: true })
    }
    try {
      const handover = await generateHandover(req, llm ?? unconfiguredLlm, rlog, { retryDelayMs: deps.retryDelayMs })
      // Degraded results are not cached, so Retry can get a clean generation.
      const { droppedClaims, unsummarised } = handover.diagnostics
      if (droppedClaims === 0 && unsummarised === 0) cache.set(inputHash, handover)
      rlog.info({ stage: 'respond', status: 200, items: handover.items.length, warnings: handover.warnings, latencyMs: Date.now() - started }, 'handover generated')
      return c.json({ ...handover, requestId: rid, cached: false })
    } catch (err) {
      if (err instanceof LlmUnavailableError) {
        const quota = err instanceof LlmQuotaError
        rlog.warn({ stage: 'respond', status: 503, reason: quota ? 'quota' : 'provider_unavailable' }, err.message)
        c.header('Retry-After', String(err.retryAfterSeconds))
        const msg = quota ? 'Model quota exhausted' : 'Model provider temporarily unavailable'
        return c.json({ error: `${msg}; retry later. This is not an empty handover.`, requestId: rid }, 503)
      }
      if (err instanceof LlmNotConfiguredError) {
        rlog.error({ stage: 'respond', status: 503, reason: 'llm_not_configured' }, 'GEMINI_API_KEY missing')
        return c.json({ error: 'Handover generation is not configured', requestId: rid }, 503)
      }
      const reason = err instanceof LlmError ? err.message : 'internal_error'
      rlog.error({ stage: 'respond', status: 502, reason, err }, 'handover generation failed')
      return c.json({ error: 'Handover generation failed; this is not an empty handover', requestId: rid }, 502)
    }
  })

  // Node server only. On Vercel (VERCEL=1) the CDN serves public/, including
  // public/data copied at build, and these folders are not in the function bundle.
  if (!process.env.VERCEL) {
    app.use('/data/*', serveStatic({ root: './' }))
    app.use('/*', serveStatic({ root: './public' }))
  } else {
    // Vercel's CDN serves /index.html but does not map / to it, so / reaches
    // this function; send the browser to the static page.
    app.get('/', (c) => c.redirect('/index.html', 302))
  }

  return app
}
