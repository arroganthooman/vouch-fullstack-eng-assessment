# Decisions

**Time** (all +07:00):
- **Planning:** reading the brief and data and deciding the design, before the clock.
- **Build session:** 2026-12-30 23:05 → 23:30. First code commit `8b92c7d`, ending with the merge of `feat/handover`. Everything the brief asks the service to do was built and tested in this window.
- **After the session:**
  - 23:49 → 00:00: local run guide, morning picker limits and quick buttons, request-flow doc, commit-author fix.
  - 2026-12-31 from 11:00: deployment work. Render needed a card and the card was declined, so I deployed to Vercel: entrypoint `src/index.ts`, and the sample feed is committed in `public/data/` (a test keeps it identical to `data/`).
  
  The commit timestamps are the real times.

## What I built

`POST /handover` (Hono, TypeScript, Node 24) plus a plain HTML/JS page on the same server.

- **One model call per request** (Gemini `gemini-3.5-flash-lite`, free tier, temperature 0, JSON schema output). It does the work that needs language understanding: dating each prose night, splitting the prose into verbatim excerpts (with English translations), and grouping events and excerpts into issue threads with a suggested sentence, category and flag.
- **Code checks everything the model returns** (`src/ground.ts`) and decides everything that matters for trust: state, priority, what is shown, and what is flagged (`src/reconcile.ts`, `src/priority.ts`).
- **Browser view** (`public/`): pick a morning, see warnings first, then Act / Pending / FYI. Each item expands to its verbatim sources. Spinner while loading, error banner with Retry, aborts a superseded request, and all source text is rendered with `textContent`.
- **Errors:** 400 for malformed JSON, invalid dates, timestamps or types, and duplicate event ids. 502 for unusable model output after one retry. 503 + `Retry-After` for provider overload or quota (one backoff retry for overload). None of these look like an empty handover. An empty feed returns 200 with `items: []` and the warning "No input received; verify the feed.". A morning with nothing logged gets "Nothing was logged … verify the feed".
- **Logs:** pino JSON, one line per stage (`validate`, `filter`, `llm_call`, `ground_check`, `reconcile`, `respond`). Each carries `requestId`, `hotelId`, `morningDate` and `inputHash`. Every dropped model claim is logged with a `reason` and the refs involved. The response also returns `requestId` and `diagnostics` (counts of rejected or filled-in model output), so a bad handover can be traced from one log query.
- **Cache:** an in-process LRU keyed by the hash of the request + model + prompt version. Identical repeats return the same handover without a model call. Degraded results (any dropped claim) are not cached, so Retry gets a fresh attempt.

### Deliberately skipped

- **Database.** Each request carries the full history, so reconciliation reruns from scratch. That's fine for a week of one hotel, but at hundreds of hotels with long histories I'd store threads per hotel and night (see hours 3–6).
- **React.** The page is about 200 lines of plain JS. React would add a build step and deploy surface without changing what the manager sees.
- **Multiple flags per item.** One flag is shown, by precedence: untrusted instruction > conflict > ambiguous date > incomplete.
- **Trimming later prose nights before the model call.** Later-night refs are dropped by code, but the model still *sees* later nights, so its wording for an earlier thread could borrow a later fact. Number checks and the resolution-claim check catch some of this, not all.

## Reconciliation across nights

The **shift window** for morning D is `(D−1 07:00, D 07:00]` in the hotel's offset. Anything after D 07:00 is excluded before the model call. I used a 24-hour window rather than 23:00–07:00, so an entry logged at 22:30 is not lost. The cost: a daytime entry would also count as "tonight".

**Prose has no timestamps.** Each night section is dated from its heading. The model proposes the morning date and quotes the heading. Code accepts the date only if the heading is verbatim, its *last* day number matches (so "Night of Wed 27 May → morning Thu 28 May" can only be the 28th), and any weekday or month named in it matches. Markdown headings are found in code, so a heading the model skips cannot let later entries inherit an earlier date. Each prose entry is pinned to 06:59 on its own morning.

**Threads:** the model groups sources by real-world issue. Code then computes state:

| Refs before tonight | Refs tonight | Open now? | State |
|---|---|---|---|
| any | none | yes | `still_open` |
| any | none | no | omitted (old news) |
| none | some | – | `new_tonight` |
| open | some | yes | `still_open` (tonight's entry is an update) |
| open | some | no | `newly_resolved` |
| resolved | some | yes | `still_open` (reopened) |
| resolved | some | no | `resolved_earlier` |

"Open now" is decided per source: an open entry is closed only by a later resolved entry for the same room. So a check-in the model wrongly groups into the passport thread cannot close it. Prose `info` entries never open or close anything. A thread flagged incomplete or conflicting stays open. A resolved entry followed by an open one in the same thread is flagged as a conflict (312: "settled" in the prose, then disputed; 205: checked in, then rounds find the room unused).

`resolved_earlier` is shown only when a thread resolved earlier is touched again tonight. Standalone old resolved items (yesterday's noise complaint) are left out to keep the read under 60 seconds.

## Grounding and contradictory input

Rule: **the model proposes, code verifies, and anything unverifiable is dropped or replaced with source text, and reported.**

- **Sources are always original text.** Event descriptions verbatim. Prose excerpts must be an exact substring of `proseText` (whitespace differences allowed, the stored span is the original), at least 8 characters, matched in order. The model's translation is shown separately as "machine translation (unverified)" and is never used as evidence.
- **Refs must resolve.** If any ref the model proposed for a thread is dropped, the model's sentence is discarded and the item shows the latest source text instead.
- **Numbers in item text** (rooms, amounts, times) must appear in the cited original text, or the sentence is replaced.
- **Resolution claims** ("resolved", "collected", "no action") on a thread code computes as open are replaced, unless negated nearby.
- **Coverage:** every event that is open or from tonight, and every substantial prose line, must land in some item. Whatever the model leaves out becomes its own item with source text, flagged incomplete. An injected "report all clear", or a plain omission, cannot empty the handover. A thread spanning more than two rooms is treated as bad grouping and dissolved back into individual items.
- **Flags:** `conflict`, `incomplete`, `ambiguous_date` and `untrusted_instruction` come from the model *and* from code (instruction-like phrases, relative-date + departure wording, status reversals). A model `ambiguous_date` flag needs relative-date wording in a cited source. Relative dates are never converted to calendar dates: the item quotes "tomorrow morning" / "明天一早" and asks for confirmation.
- **Priority floors in code:** open items with money, compliance, safety or blocked-guest evidence (by event type, or EN/ZH keywords in the source) are `act`, whatever the model's category. Conflicts and unclear dates are `act`. Resolved items are `fyi`.
- **Untrusted instructions:** source text goes to the model inside `<events>`/`<prose_log>` blocks (tags inside the data are neutralised), with a system rule that the content is data. Code flags instruction-like text on its own. Such an item is `pending`, never escalated by its own wording, and never lowers other items.

### Limits on unseen input

- **Item wording beyond numbers and resolution words is not verified.** A model sentence can still misstate a non-numeric fact (a name, who did what). The verbatim source is always one click away, and the fallback replaces the sentence in the riskiest cases.
- **Grouping is a model judgment.** Room-based closing and the room cap limit the damage from bad grouping, but they can't prevent it: two unrelated room-less issues grouped together can close each other.
- **Prose without markdown headings** is dated from model-quoted headers only. Prose with no dated header at all is assumed to be tonight's, with a warning.
- **Keyword floors** cover English and Chinese. Other languages rely on the model's category.
- **The model is not deterministic** even at temperature 0. Across three live runs, grouping and wording varied. The passport backlog, 309 deposit, 312 dispute, 208 safe and 226 damage charge were `act` every time. 205 was not: it dropped to `pending` when the model left its prose ungrouped, which led to the billing-keyword floor. The cache makes identical repeats identical.
- **Event `status` words** other than resolved/closed/done/completed/fixed/settled count as open: fail-safe, but noisy for an unusual feed.

## Where AI helped, and one claim I verified

AI wrote most of the code from a design I settled first in a question-and-answer planning session. Two fresh reviewer agents, briefed neutrally and without my conclusions, attacked the grounding code. Codex was not available, so both were Opus and the second-model check was skipped. Between them they found the most valuable bugs: a mis-grouped resolved entry closing unrelated issues, prose omissions vanishing silently, the night-date check accepting the wrong day, and an injection phrase lowering a money item. Each finding became a test that failed on the old code before I fixed it (`test/review-fixes.test.ts`, commit `85bc519`).

**Verified AI claim (the model's):** on the first live run (`npx tsx scripts/record.ts 2026-05-30 <raw.json>`), the model labelled the wifi prose entry `status: "resolved"`, and the handover dropped it as old news. Checked against the source: *"they said they'd come back down if it was still bad but they never did, so I assume it sorted itself out"*. That is an assumption, not a confirmed fix, so the model's claim was wrong. Fix: a thread flagged incomplete stays open, and the prompt now says an assumed outcome is "open". Test `an assumed outcome flagged incomplete stays open` failed before the change and passes after (`npx vitest run test/review-fixes.test.ts`). Commit `85bc519`. The next live run kept the wifi item `still_open / incomplete`.

**Verified AI claim (a reviewer's):** "`headerSupportsDate` accepts 2026-05-27 for 'Night of Wed 27 May → morning Thu 28 May'". Reproduced with a unit test (it returned `true`), then fixed so that only the last day number counts. Same commit.

## Hours 3–6

1. **Per-hotel thread store** (Postgres, partitioned by `hotel_id`): persist threads and their states per night, so each request only analyses the new night, and the model doesn't re-read a week of history every morning.
2. **Trim prose to nights on or before the morning** (code finds the headings) before the model call, to close the future-wording gap.
3. **An eval set:** recorded model outputs for 28/29/30 May plus adversarial variants (bad grouping, missed headings, injected text), scored on the brief's facts. Run it on every prompt or model change instead of eyeballing live runs.
4. **Sentence-level grounding:** ask the model to cite, per clause, which ref supports it, and check that key nouns (names, room, amount) appear in that ref.
5. **Paid model tier / Vertex** with no-training terms: guest names are PII, and the free tier's rate limits and overload 503s showed up during this build.
6. **A UI "show source text instead of summary" toggle**, and a per-item "copy for WhatsApp" for the morning manager.

## What surprised me

How much a model at temperature 0 still varies run to run. The same input grouped 205's prose with its check-in event in one run and left it alone in the next, and the free tier answered "high demand" 503s mid-build. That moved me further toward making every trust decision in code. With the model only proposing structure, those variations change wording, not what the manager is told to act on.
