// Copies the sample feed into public/data so the browser view can load it on
// hosts that serve public/ from a CDN (Vercel) and ignore serveStatic().
import { cpSync, mkdirSync } from 'node:fs'

mkdirSync('public/data', { recursive: true })
for (const file of ['events.json', 'night-logs.md']) cpSync(`data/${file}`, `public/data/${file}`)
console.log('copied sample feed to public/data')
