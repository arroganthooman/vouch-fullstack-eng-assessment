// Long-running Node server: local development and container hosts such as Render.
// Vercel uses src/index.ts instead.
import { serve } from '@hono/node-server'
import { llmFromEnv } from './env.js'
import { createApp } from './http.js'
import { rootLogger } from './log.js'

const llm = llmFromEnv()
const app = createApp({ llm, log: rootLogger })
const port = Number(process.env.PORT ?? 3000)
serve({ fetch: app.fetch, port }, (info) => rootLogger.info({ port: info.port, model: llm?.model ?? null }, 'listening'))
