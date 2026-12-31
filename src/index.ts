// Vercel entrypoint: Vercel detects this file and runs the default-exported Hono
// app as a function. Static files in public/ are served by Vercel's CDN.
// Keep this the only file named app.*, index.* or server.* so detection is unambiguous.
import type { Hono } from 'hono'
import { llmFromEnv } from './env.js'
import { createApp } from './http.js'
import { rootLogger } from './log.js'

const app: Hono = createApp({ llm: llmFromEnv(), log: rootLogger })

export default app
