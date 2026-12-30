import { existsSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { GeminiClient } from './llm/gemini.js'
import { rootLogger } from './log.js'

if (existsSync('.env')) process.loadEnvFile('.env')

const apiKey = process.env.GEMINI_API_KEY
const model = process.env.MODEL ?? 'gemini-3.5-flash-lite'
if (!apiKey) rootLogger.warn('GEMINI_API_KEY not set; /handover will return 503 for non-empty input')

const app = createApp({ llm: apiKey ? new GeminiClient(apiKey, model) : null, log: rootLogger })
const port = Number(process.env.PORT ?? 3000)
serve({ fetch: app.fetch, port }, (info) => rootLogger.info({ port: info.port, model }, 'listening'))
