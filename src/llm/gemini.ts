import { ApiError, GoogleGenAI } from '@google/genai'
import { LlmError, LlmQuotaError, LlmUnavailableError, type LlmClient, type LlmRequest } from './client.js'

export class GeminiClient implements LlmClient {
  private readonly ai: GoogleGenAI

  constructor(
    apiKey: string,
    readonly model: string,
    private readonly timeoutMs = 40_000,
  ) {
    this.ai = new GoogleGenAI({ apiKey })
  }

  async complete(req: LlmRequest): Promise<string> {
    try {
      const res = await this.ai.models.generateContent({
        model: this.model,
        contents: req.user,
        config: {
          systemInstruction: req.system,
          temperature: 0,
          responseMimeType: 'application/json',
          responseJsonSchema: req.jsonSchema,
          abortSignal: AbortSignal.timeout(this.timeoutMs),
        },
      })
      const text = res.text
      if (!text) throw new LlmError(`empty response (finishReason=${res.candidates?.[0]?.finishReason})`)
      return text
    } catch (err) {
      if (err instanceof LlmError) throw err
      if (err instanceof ApiError && err.status === 429) {
        throw new LlmQuotaError('model quota exhausted', 60)
      }
      if (err instanceof ApiError && err.status >= 500) {
        throw new LlmUnavailableError(`provider unavailable (${err.status})`, 30)
      }
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new LlmUnavailableError('provider timed out', 30)
      }
      throw new LlmError(err instanceof Error ? err.message : String(err), { cause: err })
    }
  }
}
