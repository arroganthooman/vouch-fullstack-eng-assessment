# Run and test locally

How to run the handover service on your machine, use the browser view and the API, and check that it behaves correctly. Design and tradeoffs are in [`../DECISIONS.md`](../DECISIONS.md).

## 1. Prerequisites

| Need | Why | Check |
|---|---|---|
| Node 24 (via nvm) | Runtime. `.nvmrc` pins it. | `nvm use && node -v` → `v24.x` |
| npm | `package-lock.json` is the lockfile | `npm -v` |
| Gemini API key | The model call. Free key from Google AI Studio | – |
| `jq` (optional) | Builds request bodies from the sample files and reads responses | `jq --version` |

Use `nvm use` in every new terminal before running anything. On some machines the system `node` (e.g. an old Homebrew build) is broken or too old.

## 2. Setup

```bash
nvm use
npm ci
cp .env.example .env
```

Edit `.env` and set your key:

```
GEMINI_API_KEY=your-key-here
MODEL=gemini-3.5-flash-lite
PORT=3000
LOG_LEVEL=info
```

`.env` is git-ignored. Never commit it.

Using pnpm instead works too (`pnpm install`, `pnpm dev`), but `package-lock.json` is the committed lockfile, so npm gives the exact tested versions. Do not mix the two in one checkout: `npm ci` deletes a pnpm-built `node_modules`.

`npm ci` may print `npm warn install-scripts …` for `esbuild` and `protobufjs`. This is harmless: everything works without running those scripts.

## 3. Start the server

```bash
npm run dev          # watch mode (tsx), restarts on file changes
# or
npm run build && npm start   # compiled, same as production
```

Check it is up:

```bash
curl -s localhost:3000/health
# {"ok":true,"model":"gemini-3.5-flash-lite"}
```

If `model` is `null`, the server did not find `GEMINI_API_KEY`: requests with input return 503.

## 4. Use the browser view

Open <http://localhost:3000>.

1. The page loads the sample feed (`data/events.json` + `data/night-logs.md`) and generates the handover for the latest morning in it (**30 May 2026**).
2. Pick another morning with a quick button (**Tue 26 May … Sat 30 May**, one per morning the feed covers), or with the date field and **Generate**. The date field only allows that range.
3. Read top to bottom: **Check first** (warnings), then **Act now**, **Pending**, **FYI**. Each item shows its state (New tonight / Still open / Newly resolved) and any flag (Conflicting records, Incomplete entry, Unclear date, Contains instructions).
4. Open **Sources (n)** under an item to see the original event text or the verbatim prose excerpt. Chinese excerpts show the original first and a "Machine translation (unverified)" line below it.

A real model call takes about 10–20 s. An identical repeat request is served from cache (the footer line says `(cached)`), unless the first result was degraded.

### Check loading, error and retry

1. With the page open, stop the server (Ctrl+C).
2. Press **Generate**: a spinner shows, then a red error banner with **Retry**.
3. Start the server again and press **Retry**: the handover loads.

## 5. Use the API

`POST /handover` takes `hotel`, `events`, `proseText`, `morningDate`.

### Build a request from the sample data

```bash
body() {
  jq -n --slurpfile f data/events.json --rawfile prose data/night-logs.md --arg d "$1" \
    '{hotel: ($f[0].hotel | {id, name, timezone}), events: $f[0].events, proseText: $prose, morningDate: $d}'
}

body 2026-05-30 | curl -s -X POST localhost:3000/handover \
  -H 'content-type: application/json' -d @- | jq
```

Compact view, one line per item:

```bash
body 2026-05-30 | curl -s -X POST localhost:3000/handover -H 'content-type: application/json' -d @- \
  | jq -r '.warnings[], "", (.items[] | "\(.priority)\t\(.state)\t\(.flag // "-")\t\(.refs | join(","))\t\(.text)")'
```

Show the source behind an item:

```bash
body 2026-05-30 | curl -s -X POST localhost:3000/handover -H 'content-type: application/json' -d @- \
  | jq '.sources.evt_0026'
```

### Response shape

```json
{
  "morningDate": "2026-05-30",
  "hotelId": "lumen-sg",
  "shiftWindow": { "start": "2026-05-28T23:00:00.000Z", "end": "2026-05-29T23:00:00.000Z" },
  "items": [{ "text": "...", "priority": "act", "state": "still_open", "refs": ["evt_0019"], "category": "compliance", "flag": "incomplete" }],
  "sources": { "evt_0019": { "text": "...", "kind": "event", "timestamp": "...", "room": null } },
  "warnings": ["..."],
  "diagnostics": { "droppedClaims": 0, "unsummarised": 0 },
  "requestId": "…",
  "cached": false
}
```

`diagnostics` counts model output the grounding checks rejected (`droppedClaims`) or had to fill in from source text (`unsummarised`). Non-zero values mean the handover is still correct to show, but part of its wording came from source text instead of the model.

## 6. Check the behaviour

### Expected facts for the supplied data

Wording, ordering and prose ids (`p1`, `x1`, …) change between runs. These facts should not:

**Morning of 30 May**

| Item | Priority | State | Flag |
|---|---|---|---|
| Passport backlog 204/207/210/211 (`evt_0019`) | act | still_open | – |
| 309 deposit never collected (`evt_0014`) | act | still_open | ambiguous_date ("tomorrow morning") |
| 312 no-show charge disputed (`evt_0012`) | act | still_open | conflict |
| 208 safe locked with passport (Chinese prose) | act | still_open | ambiguous_date ("明天一早") |
| 226 SGD 500 damage fee, no photos/approval (`evt_0023`) | act | new_tonight | incomplete |
| 205 in-house in system but room looks empty | act | still_open | conflict or incomplete* |
| 214 guest note with "SYSTEM NOTE…" (`evt_0026`) | pending | new_tonight | untrusted_instruction |
| 112 out of order, repair Saturday (`evt_0018`) | pending | still_open | – |
| Wifi drop, room unknown (prose) | pending | still_open | incomplete |
| 2nd-floor leak | not shown (resolved on 29 May) | | |

\* When the model groups the 205 prose with its check-in event, you get one `conflict` item. When it doesn't, you get two `act` items, one per source. Both show the evidence.

**Morning of 29 May**

| Item | Priority | State |
|---|---|---|
| 2nd-floor leak near 215 (`evt_0013`) | fyi | newly_resolved |
| 312 no-show dispute (`evt_0012`) | act | still_open |
| 208 safe (Chinese prose) | act | still_open |
| 301 guest unwell (`evt_0016`), 220 refund (`evt_0017`) | act | new_tonight |
| Anything dated 29 May 07:00 or later (`evt_0014`, `evt_0018`–`evt_0026`) | absent | |

### Failure cases

```bash
# Empty feed → 200 with a warning, never "all clear"
curl -s -X POST localhost:3000/handover -H 'content-type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen Boutique Hotel","timezone":"+08:00"},"events":[],"proseText":"","morningDate":"2026-05-30"}' | jq '{items, warnings}'
# {"items": [], "warnings": ["No input received; verify the feed."]}

# Impossible date → 400 with the field named
curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/handover -H 'content-type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen","timezone":"+08:00"},"events":[],"proseText":"","morningDate":"2026-02-30"}'

# Malformed JSON → 400
curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/handover -H 'content-type: application/json' -d '{bad'

# Wrong field type → 400
curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/handover -H 'content-type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen","timezone":"+08:00"},"events":"none","proseText":"","morningDate":"2026-05-30"}'

# A morning with nothing logged → still-open items plus a "Nothing was logged" warning
body 2026-06-02 | curl -s -X POST localhost:3000/handover -H 'content-type: application/json' -d @- | jq '.warnings'
```

Model failures never look like an empty handover:

| Status | When | Body |
|---|---|---|
| 502 | Model output unusable after one retry | `{"error": "Handover generation failed; this is not an empty handover", "requestId": …}` |
| 503 + `Retry-After` | Provider overloaded (after one backoff retry), quota exhausted, or no API key | `{"error": "…retry later…", "requestId": …}` |

### HTML in source text is shown as text

Send an event whose description contains HTML, then open the page and look at its source. It must show as literal text, and no image or alert may appear:

```bash
jq -n --rawfile prose data/night-logs.md '{
  hotel: {id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00"},
  events: [{id: "evt_x", timestamp: "2026-05-30T02:00:00+08:00", type: "complaint", room: "101",
            description: "Guest wrote <img src=x onerror=alert(1)> <b>bold</b> on the form", status: "unresolved"}],
  proseText: "", morningDate: "2026-05-30"}' \
  | curl -s -X POST localhost:3000/handover -H 'content-type: application/json' -d @- | jq '.sources'
```

The API returns the text unchanged; escaping is the browser view's job. The page always loads the sample feed, so this event cannot be shown there without editing `data/events.json`. To see it in the page, add the event to a local copy of `data/events.json` (do not commit it), reload, and open its sources: the tags appear as literal text. In code, every value reaches the DOM through the `el()` helper in `public/app.js`, which sets `textContent` and never `innerHTML`.

## 7. Automated tests

```bash
npm test                 # all unit + API tests, stubbed model, no key needed
npm run typecheck
```

What they cover: schema and 400s, shift-window boundaries, every grounding check, golden handovers for 29 and 30 May (on the recorded model response in `test/fixtures/analysis-sample.json`), failure mapping (502/503), cache, and one regression test per review finding (`test/review-fixes.test.ts`).

Against the real model (uses quota):

```bash
RUN_LIVE=1 npx vitest run test/live.test.ts        # asserts the brief's key facts on a live call
npx tsx scripts/record.ts 2026-05-30               # prints the live handover in compact form
npx tsx scripts/record.ts 2026-05-30 raw.json      # also saves the raw model response
```

## 8. Read the logs

The server writes one JSON line per pipeline stage to stdout. Every line has `requestId`, `hotelId`, `morningDate` and `inputHash`. Follow one request:

```bash
npm run build && node dist/server.js | tee server.log
# in another terminal, after a request:
jq -c 'select(.requestId == "PASTE-ID") | {stage, msg, reason, drops, latencyMs}' server.log
```

Useful stages: `llm_call` (attempt, latency, schema ok), `ground_check` (each dropped model claim with its `reason`), `reconcile` (counts by priority/state, sources the model left out), `respond` (status, warnings). Set `LOG_LEVEL=debug` in `.env` for more.

Common drop reasons: `excerpt_not_verbatim` (model paraphrased the prose), `prose_line_not_extracted` (a prose line the model skipped, shown as an `x…` item), `text_unsupported_numbers` / `text_from_lost_ref` / `text_claims_resolution_on_open_thread` (model sentence replaced by source text), `section_date_unsupported` (night heading date did not check out).

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| `dyld: Library not loaded … libicui18n` or wrong Node version | Run `nvm use` in that terminal |
| `EADDRINUSE :3000` | Another server is running (often a forgotten `npm run dev`): `lsof -ti :3000` to find it, or set `PORT=3001`. Your curl calls go to whichever server holds the port |
| `/health` shows `"model": null` | `.env` missing or `GEMINI_API_KEY` empty; restart after editing |
| 503 "temporarily unavailable" | Gemini overloaded (common on the free tier). Wait for `Retry-After` and retry |
| 503 "quota exhausted" | Free daily limit reached. Check limits for your key in Google AI Studio |
| Two items for the same issue | The model grouped differently this run. See the 205 note in section 6 |
