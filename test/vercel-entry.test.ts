import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Vercel finds the Hono app by file name (app.*, index.*, server.* at the root,
// then under src/). More than one candidate makes detection ambiguous.
describe('Vercel entrypoint', () => {
  it('src/index.ts is the only candidate entry file', () => {
    const candidate = /^(app|index|server)\.(js|cjs|mjs|ts|cts|mts)$/
    const found = [
      ...readdirSync('.').filter((f) => candidate.test(f)),
      ...readdirSync('src').filter((f) => candidate.test(f)).map((f) => `src/${f}`),
    ]
    expect(found).toEqual(['src/index.ts'])
  })

  it('tsconfig does not pin compilerOptions.types', () => {
    // Vercel's TypeScript step fails with TS2688 "Cannot find type definition
    // file for 'node'" when types: ["node"] is set; @types/node is picked up
    // automatically without it.
    const config = JSON.parse(readFileSync('tsconfig.json', 'utf8'))
    expect(config.compilerOptions.types).toBeUndefined()
  })

  it('default-exports a working Hono app', async () => {
    const { default: app } = await import('../src/index.js')
    const res = await app.request('/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
  })
})
