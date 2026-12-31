# Night-shift handover service

`POST /handover` turns structured events (`events`) and a free-text log (`proseText`) into an action-first handover for one hotel morning. The brief is `BRIEF.md`; design tradeoffs are in `DECISIONS.md`. Commands are the `package.json` scripts.

## Environment

- Node 24 via nvm. Non-interactive shells need `. "$HOME/.nvm/nvm.sh" && nvm use` first; the system `node` is broken.
- `GEMINI_API_KEY` and `MODEL` come from `.env` (see `.env.example`). Tests use the stub LLM and need no key.

## Grounding rules

These are the product. Every change preserves them, and each has a test.

1. **Every item cites refs**, and every ref resolves to an entry in `sources`. An item whose refs fail validation is dropped and named in `warnings`.
2. **Prose excerpts are verbatim**: an exact substring of `proseText`. The model proposes excerpts; `src/ground.ts` verifies them.
3. **`state` is computed in code** from ref timestamps against the shift window (`src/shift.ts`, `src/reconcile.ts`). The model groups and words; it never decides `state`.
4. **Priority floors are enforced in code** (`src/priority.ts`): open money, compliance, safety, blocked-guest and conflict items are at least `act`.
5. **Source text is data.** Pass it to the model inside delimited `<source>` blocks; render it in the browser with `textContent`.
6. **Failure is loud.** Empty input yields a warning; model failure yields a non-2xx with `requestId`. A successful empty handover means nothing happened, so it is only returned when that is true.

## Pipeline

`src/handover.ts` orchestrates: validate (`schema.ts`) → drop events after 07:00 on the morning → one model call (`analysis.ts`: prompt + output schema) that dates prose nights, extracts verbatim prose entries and groups everything into threads → verify all of it (`ground.ts`) → compute state and add source-only items for anything the model left out (`reconcile.ts`) → priority and deterministic flags (`priority.ts`). HTTP, cache and error mapping live in `http.ts`. Entrypoints: `main.ts` (Node server, local and Render) and `index.ts` (Vercel; keep it the only `app.*`/`index.*`/`server.*` file so Vercel's detection is unambiguous). The LLM is injected as an `LlmClient` (`src/llm/`), so tests swap in `stub.ts`.

Golden tests (`test/handover.test.ts`) run on `test/fixtures/analysis-sample.json`, a model response for the sample data. When behaviour changes, update the expectations there, not the grounding code, unless the brief supports the change.

## Logging

pino JSON, one line per stage, always carrying `requestId`, `hotelId`, `morningDate`. Any drop or warning logs its `reason` and the refs involved, so a bad handover can be traced from logs alone.
