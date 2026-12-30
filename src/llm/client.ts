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

/** The provider is temporarily unavailable (overloaded, 5xx). Retried once with backoff, then 503 + Retry-After. */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 30,
  ) {
    super(message)
    this.name = 'LlmUnavailableError'
  }
}

/** The provider refused for rate or quota reasons. Not retried; 503 + Retry-After. */
export class LlmQuotaError extends LlmUnavailableError {
  constructor(message: string, retryAfterSeconds = 60) {
    super(message, retryAfterSeconds)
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
