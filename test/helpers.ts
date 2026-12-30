import { readFileSync } from 'node:fs'
import pino from 'pino'
import type { HandoverRequest } from '../src/schema.js'

export const silentLog = pino({ level: 'silent' })
export const sampleEvents = JSON.parse(readFileSync('data/events.json', 'utf8')).events
export const sampleProse = readFileSync('data/night-logs.md', 'utf8')
export const sampleAnalysis = readFileSync('test/fixtures/analysis-sample.json', 'utf8')

export function sampleRequest(morningDate: string): HandoverRequest {
  return {
    hotel: { id: 'lumen-sg', name: 'Lumen Boutique Hotel', timezone: '+08:00' },
    events: structuredClone(sampleEvents),
    proseText: sampleProse,
    morningDate,
  }
}
