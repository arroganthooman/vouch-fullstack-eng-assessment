export interface LlmRequest {
  system: string
  user: string
  /** JSON Schema the response must follow. The caller still validates the result. */
  jsonSchema: object
}

export interface LlmClient {
  readonly model: string
  /** Returns the raw response text. */
  complete(req: LlmRequest): Promise<string>
}

/** The provider refused for rate or quota reasons. Maps to 503 + Retry-After. */
export class LlmQuotaError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 60,
  ) {
    super(message)
    this.name = 'LlmQuotaError'
  }
}

/** The provider failed or returned output we cannot use. Maps to 502. */
export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LlmError'
  }
}

/** No API key configured. Maps to 503; never retried usefully. */
export class LlmNotConfiguredError extends LlmError {
  constructor() {
    super('model not configured')
    this.name = 'LlmNotConfiguredError'
  }
}

export const unconfiguredLlm: LlmClient = {
  model: 'none',
  complete: async () => {
    throw new LlmNotConfiguredError()
  },
}
