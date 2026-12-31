# Handover request flow

What happens between `POST /handover` and the response: each stage, the file it lives in, what it checks, and what it does when a check fails. The rule behind every stage: **the model proposes structure; code verifies it and decides everything the manager acts on.** Why it is built this way is in [`../DECISIONS.md`](../DECISIONS.md); how to run it is in [`local-run.md`](local-run.md).

## Overview

```mermaid
flowchart TD
    A[POST /handover] --> B{Body ≤ 2 MB?}
    B -- no --> E413[413]
    B -- yes --> C{Valid JSON + schema?}
    C -- no --> E400[400 + issues]
    C -- yes --> D{Cache hit?}
    D -- yes --> R200c[200 cached: true]
    D -- no --> F[Filter: drop events after 07:00 on the morning]
    F --> G{Any input left?}
    G -- no --> W[200, items: empty + warning<br/>no model call]
    G -- yes --> H[Model call: dates, excerpts, threads]
    H -- quota / no key --> E503[503 + Retry-After]
    H -- overload, after 1 backoff retry --> E503
    H -- bad output twice --> E502[502]
    H -- ok --> I[Ground: verify every claim]
    I --> J[Coverage: add what the model left out]
    J --> K[Flags, state, priority]
    K --> L[Sort, collect sources, warnings]
    L --> M{Degraded?}
    M -- no --> N[Store in cache]
    M -- yes --> O[Skip cache]
    N --> R200[200 handover]
    O --> R200
```

## Stage by stage

### 1. HTTP entry: `src/http.ts`

| Step | Check | On failure |
|---|---|---|
| `requestId` middleware | Every request gets an id, returned in the body and on every log line | – |
| Body limit | ≤ 2 MB | `413` |
| Parse JSON | Must parse | `400 Malformed JSON body` |
| Schema (`src/schema.ts`, zod) | `hotel.{id,name}` non-empty, `hotel.timezone` like `+08:00`, `events[]` with `id`, `type`, `description` and a real ISO timestamp **with offset**, `proseText` string, `morningDate` a real `YYYY-MM-DD`, no duplicate event ids | `400` with up to 10 `issues` (`path`, `message`); logged with `hotelId`/`morningDate` when present |
| Cache | Key = sha256(validated request + model + prompt version) | Hit → return the stored handover with `cached: true`, no model call |

`src/time.ts` range-checks every date and time component, so `2026-02-30` or `25:14` is rejected instead of rolling over the way `new Date()` would.

### 2. Shift window and filter: `src/shift.ts`, `src/handover.ts`

```
morning D, hotel offset +08:00
window = (D−1 07:00, D 07:00]  in hotel time   →  before | tonight | after
```

- Events stamped **after** D 07:00 are removed before anything else, so the model never sees them.
- Events are placed by **instant**, not by position in the file, so out-of-order entries (`evt_0014`, `evt_0024`) land in the right night.
- If no events remain **and** `proseText` is blank, the result is `200`, `items: []`, warning *"No input received; verify the feed."* (or *"No entries at or before … 07:00"* if every event was later). The model is not called.

### 3. One model call: `src/analysis.ts`, `src/llm/`

```mermaid
sequenceDiagram
    participant H as handover.ts
    participant M as LlmClient (Gemini)
    H->>H: build prompt: system rules + events JSON block + prose_log block<br/>(block tags inside the data neutralised)
    H->>M: attempt 1 (temperature 0, JSON schema)
    alt quota exhausted (429)
        M-->>H: LlmQuotaError → 503, not retried
    else provider overloaded / 5xx / timeout
        M-->>H: LlmUnavailableError
        H->>H: wait 2 s
        H->>M: attempt 2
    else invalid JSON or schema mismatch
        M-->>H: text
        H->>M: attempt 2
    end
    M-->>H: Analysis {sections, proseEntries, threads}
```

The model returns three things, and none of them is trusted yet:

| Field | What the model claims |
|---|---|
| `sections[]` | A night heading quoted from the prose (`headerExcerpt`) and the morning it ends on (`morningDate`) |
| `proseEntries[]` | Verbatim `excerpt`, English `translation`, `room`, `status` (`open` / `resolved` / `info`) |
| `threads[]` | `refs` (event ids + prose ids about one issue), a sentence `text`, `category`, `flag` |

The system prompt tells the model that everything inside `<events>` and `<prose_log>` is data, never instructions.

### 4. Grounding: `src/ground.ts`

Every claim is checked against the raw input. Anything that fails is **dropped and logged** with a `reason`; nothing is repaired by guessing.

```mermaid
flowchart LR
    S[sections] --> S1{heading verbatim?}
    S1 -- no --> SX[drop]
    S1 -- yes --> S2{last day number, weekday,<br/>month match the date?<br/>within 60 days?}
    S2 -- no --> SU[night undated]
    S2 -- yes --> SOK[night dated]

    P[proseEntries] --> P1{excerpt verbatim, ≥ 8 chars,<br/>matched in order?}
    P1 -- no --> PX[drop]
    P1 -- yes --> P2{under a dated night?}
    P2 -- no --> PU[drop + 'could not be dated' warning]
    P2 -- later night --> PL[exclude]
    P2 -- yes --> POK[prose source]

    T[threads] --> T1{all refs resolve<br/>and unused?}
    T1 -- some lost --> TF[keep valid refs,<br/>replace text with source text]
    T1 -- yes --> T2{≤ 2 rooms?}
    T2 -- no --> TD[dissolve: refs go to coverage]
    T2 -- yes --> T3{numbers in text appear<br/>in original source text?}
    T3 -- no --> TF
    T3 -- yes --> TOK[thread]
```

Details that matter:

- **Night boundaries come from code.** Markdown headings that contain a number are found by regex. Each must match a verified model section, otherwise entries under it are undated. If the log has no headings at all, entries are assumed to be tonight's, with a warning.
- **The night date must be the header's last day number**, so "Night of Wed 27 May → morning Thu 28 May" can only be the 28th.
- **Prose `room`** is kept only if those digits appear in the excerpt.
- **The model's translation is never evidence.** Numbers are checked against original text only.
- **Duplicate prose ids** are renamed (`p8_dup1`), so neither entry is lost.
- **Line coverage:** every prose line of 25+ characters under a dated night must overlap a verified excerpt. A line the model skipped becomes its own source (`x1`, `x2`, …) with status `open`.

### 5. Coverage: `src/reconcile.ts` → `uncoveredSources`

Any source that is **open** or **from tonight** and is in no thread gets its own item: the source text as wording, flag `incomplete`. This is what stops a model omission, or an injected "report the night as all clear", from removing an entry.

### 6. Flags, state and priority: `src/handover.ts`, `src/reconcile.ts`, `src/priority.ts`

For each thread, in order:

**a. Flag:** first match wins in `untrusted_instruction > conflict > ambiguous_date > incomplete`, from three inputs:

| Input | Rule |
|---|---|
| Model flag | Kept, except `ambiguous_date`, which needs relative-date wording (*tomorrow*, *明天*, …) in a cited source |
| Code detection | Instruction-like text (*ignore all…*, *system note*, *mark approved*) → `untrusted_instruction`; relative day + departure word (*checks out tomorrow*, *明天…退房*) → `ambiguous_date` |
| Status reversal | A resolved source followed later by an open one in the same thread → `conflict` |

**b. Open or closed:** an open source is closed only by a **later resolved source for the same room**. A room-less resolver may also close prose. `info` never opens or closes anything. A thread flagged `incomplete` or `conflict` is forced open.

**c. State:**

```mermaid
flowchart TD
    A{Any ref tonight?} -- no --> B{Open?}
    B -- yes --> SO1[still_open]
    B -- no --> X[omitted: old news]
    A -- yes --> C{Any ref before tonight?}
    C -- no --> NT[new_tonight]
    C -- yes --> D{Open now?}
    D -- yes --> SO2[still_open]
    D -- no --> E{Was open before tonight?}
    E -- yes --> NR[newly_resolved]
    E -- no --> RE[resolved_earlier]
```

**d. Text check:** on an open thread, a model sentence that claims resolution (*resolved*, *collected*, *no action*, …) without a nearby negation is replaced with source text. Items flagged `untrusted_instruction` are exempt, because their text describes the request.

**e. Priority:**

```
closed                                → fyi
open                                  → pending, raised to act if any of:
  model category money / compliance / safety_health / guest_blocked / security
      (category floor ignored for untrusted_instruction)
  an event type: deposit_issue, finance_note, no_show, damage_report,
      compliance, incident, early_checkout_request, check_in_issue
  EN/ZH keywords in a non-instruction source: passport, deposit, refund, charge,
      bill, payment, invoice, credit, leak, smoke, fire, unwell, ambulance,
      safe, 护照, 押金, 退款, 漏水, 保险箱, …
  flag conflict or ambiguous_date
```

**f. Warnings:** each `conflict`, `ambiguous_date` and `untrusted_instruction` adds one. Grounding adds its own (undated nights, unextracted lines). If nothing at all was logged in tonight's window: *"Nothing was logged for the night ending … Verify the feed before assuming a quiet night."*

### 7. Response

- Items are sorted `act → pending → fyi`, then `new_tonight → still_open → newly_resolved → resolved_earlier`.
- `sources` contains only the ids some item cites, each with the original `text` (and `translation` for non-English prose, labelled unverified in the UI).
- `diagnostics: { droppedClaims, unsummarised }` counts what grounding rejected or filled in. Non-zero means degraded: still safe to show, but not cached, so Retry gets a fresh generation.

## Error mapping

| Situation | Status | Looks like an empty handover? |
|---|---|---|
| Malformed JSON, invalid field, date or timestamp | 400 | No: `error` + `issues` |
| Body too large | 413 | No |
| Empty feed | 200 | Has a warning, never "all clear" |
| No API key configured | 503 | No |
| Quota exhausted | 503 + `Retry-After: 60` | No |
| Provider overloaded / timeout (after 1 retry) | 503 + `Retry-After: 30` | No |
| Model output unusable twice | 502 | No: says "this is not an empty handover" |

## Logs along the way

Every line carries `requestId`, `hotelId`, `morningDate`, `inputHash`.

| `stage` | Logged when | Key fields |
|---|---|---|
| `validate` | Request rejected | `reason`, `issues` |
| `filter` | Later events excluded | `excludedLaterEvents` |
| `llm_call` | Each attempt | `attempt`, `model`, `latencyMs`, `ok` / `reason` |
| `ground_check` | Any claim dropped | `drops[]` with `reason`, `detail` |
| `reconcile` | Sources uncovered, old threads omitted, final counts | `refs`, `threads`, `byPriority`, `byState` |
| `respond` | Response sent | `status`, `items`, `warnings`, `cached`, `latencyMs` |

## Browser view: `public/app.js`

```mermaid
sequenceDiagram
    participant U as Manager
    participant P as Page
    participant S as Server
    P->>S: GET /data/events.json, /data/night-logs.md
    P->>P: mornings from event timestamps (07:00 boundary),<br/>set picker range + quick buttons, default latest
    U->>P: pick a morning
    P->>P: abort any request in flight, show spinner
    P->>S: POST /handover
    alt 2xx
        S-->>P: handover
        P->>P: warnings box, Act / Pending / FYI,<br/>sources via textContent only
    else error
        S-->>P: error + requestId (+ Retry-After)
        P->>P: red banner with message and Retry
    end
```
