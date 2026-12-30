import type { LlmClient, LlmRequest } from './client.js'

/** Test double: returns canned text or throws, and records what it was asked. */
export class StubLlm implements LlmClient {
  readonly model = 'stub'
  readonly calls: LlmRequest[] = []

  constructor(private readonly respond: (req: LlmRequest) => string | Promise<string>) {}

  async complete(req: LlmRequest): Promise<string> {
    this.calls.push(req)
    return this.respond(req)
  }
}
