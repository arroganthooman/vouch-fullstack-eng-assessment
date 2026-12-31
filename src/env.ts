import { existsSync } from 'node:fs'
import type { LlmClient } from './llm/client.js'
import { GeminiClient } from './llm/gemini.js'
import { rootLogger } from './log.js'

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite'

/** The model client from environment variables, or null when no key is set (requests then get 503). */
export function llmFromEnv(): LlmClient | null {
  // Local runs read .env; hosted runs (Render, Vercel) set real environment variables.
  if (existsSync('.env')) process.loadEnvFile('.env')
  const apiKey = process.env.GEMINI_API_KEY
  const model = process.env.MODEL ?? DEFAULT_MODEL
  if (!apiKey) {
    rootLogger.warn('GEMINI_API_KEY not set; /handover will return 503 for non-empty input')
    return null
  }
  return new GeminiClient(apiKey, model)
}
