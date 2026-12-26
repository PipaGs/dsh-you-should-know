# Design: Local-only metrics for Double Take 0.9.0

**Status: proposed. The owner has not approved this spec yet.**

Observation baseline: repository PipaGs/dsh-double-take, branch ysk-local-metrics, base commit edc37c8 (merged v0.8.0), read on 2026-12-26. All line references are to this baseline. This document proposes work; it does not implement it.

## 0. Provenance

| Tag | Meaning in this document |
|---|---|
| `[OWNER]` | Said or selected by the owner, as relayed in the assignment. |
| `[ENGINEER]` | A design choice proposed here. It is not approved until the owner approves the spec. |
| `[UNVERIFIED]` | Read from the baseline source or a DSH type declaration, but not executed in a live run. |
| `[PENDING OWNER]` | A product choice that needs the owner before implementation. |

`[OWNER]` Owner request, 2026-12-26: "в 0.8.0 надо собрать все метрики сколько экономит сколько тратит сколько поставили и т.д." The owner chose the collection point: "Локально в плагине". The owner then specified: show tokens, time, notes and reactions on this device; privacy stays unchanged; an install count can only come from public npm/GitHub counters when available.

| Decision | Provenance |
|---|---|
| Collect metrics locally in the plugin. Add no telemetry server and send no metrics off the device. | `[OWNER]` |
| Show token use, elapsed time, notes and reactions on this device. Keep privacy unchanged. | `[OWNER]` |
| Treat install count as an external public counter, not a device count. | `[OWNER]` constraint |
| Target the next minor, 0.9.0. Version 0.8.0 is published and immutable. | `[ENGINEER]` |
| Exact counters, schema, storage path, route, UI, tests and release mechanics below. | `[ENGINEER]`, all proposed |

The whole design is proposed. Section 15 lists the decisions still reserved for the owner.

## 1. Intent

Extend Double Take from review behavior into a small, truthful record of what the plugin did and what it cost in this profile on this device. The owner asked for "all metrics": what it saves, spends and how many installs. Two of those three cannot be known locally. The design separates what can be counted from what cannot.

- The plugin can count review jobs, model calls, outcomes, notes, reactions, reported token categories, and provider stream duration in this profile on this device. It can keep these counts across sessions and host restarts.
- The plugin cannot know how many installs exist. It cannot know what a review would have cost without Double Take, so it cannot measure tokens or time saved. It also has no price source, so it reports tokens and time, not dollars.
- The truthful "saves" view is a named proxy: notes the user acted on with Thanks or Added to chat, shown next to notes delivered and the other reactions. The UI does not call this saved tokens, saved money or saved time.

## 2. Goals

- **G1 — Record broad local usage.** Count reviews, Explain, notes, all four human reactions, automatic closes, every review outcome with failures kept distinct, six token categories for both review and Explain, and provider stream time.
- **G2 — Stay honest about unknowns.** A missing usage field is unknown, not zero. A failure is visible. No currency, no counterfactual saving, no combined "cost" number with a made-up formula.
- **G3 — Persist through the existing settings row.** Use one new bounded, versioned `localMetrics` string beside `topicMemory`. Add no service, dependency, file write, or browser storage.
- **G4 — Fit the existing client.** Add one collapsible Local metrics fieldset in the existing Double Take settings card. Keep the UI fully English. Use a read-only local route; no separate dashboard, chart or export.
- **G5 — Keep route, self-check and docs truthful.** Add the metrics route to the human-only route list and the self-check capability list. Update the privacy, limitations, schema and configuration docs.
- **G6 — Ship as 0.9.0.** Update version pins, samples and the old 0.8.0 migration text without rewriting historical specs.

## 3. Non-goals

- No telemetry service, analytics identifier, device identifier, account identifier, or metrics payload sent to any server. Existing update-check and install behavior is not changed.
- No note text, note id, source path, source excerpt, conversation text, prompt, custom instruction, explanation, evidence capsule, tool data, provider secret, credential, raw error text or session id in the metrics schema.
- No cost in dollars, no price table, no token-saved formula, and no time-saved formula. The host provides no price source; the counterfactual is unknown.
- No per-session drilldown, per-note history, time series, charts, export (JSON, CSV, clipboard) or reset control in this slice. The schema is aggregate-only. Reset and export are `[PENDING OWNER]`.
- No local install count. No dynamic network request for npm or GitHub counters.
- No change to review admission, review outcomes, recent-check diagnostics, note delivery, reaction behavior, Explain behavior, budgets, or the human-only invariant.
- No backfill of activity from before the 0.9.0 upgrade. There is no earlier history to migrate.
- No change to the existing `topicMemory` format or retention except sharing a serialized settings-write queue, described in section 6.5.

## 4. Invariants and constraints

- **I1 — Local only.** Metrics travel only from plugin memory to the settings row through the host settings service, and from that memory to the local client through the authenticated route. The client fetches only its own relative `api/dsh-double-take/...` URLs. No new `fetch` to an external host, no new network client, no new dependency. The existing update checker is out of scope and unchanged. `[UNVERIFIED]` baseline: its host-mediated check exists at `src/update.ts` and has its own tests.
- **I2 — Human-only.** The metrics route is a host-authenticated connection Fetch route, reached by the human settings UI. Metrics never enter model context, tool schemas, prompts, agent inboxes, session logs, or steering. `test/invariant.test.js` must keep passing for every shipped file, including the new metrics module. The route is added to the README human-only route list.
- **I3 — Existing persistence seam.** The only durable state is the settings row `double-take`, read and written through the host settings service as today. No `fs`, `writeFile`, `localStorage`, `sessionStorage`, `child_process`, `process.env` or new storage in shipped code. The plugin owns no file.
- **I4 — Privacy-by-schema.** The schema allows only numeric counters, the six token categories, millisecond totals and two epoch timestamps. It has no free-text field and no identifiers. Nothing in the metrics path reads or copies note or conversation content.
- **I5 — Existing review and Explain behavior is untouched.** Usage and timing observation is additive: text accumulation, finish handling, abort/timeout behavior, note grounding, note admission, budgets, and `recentCheckDiagnostics` keep their current results. A metrics write failure never fails a review, an Explain request, or a config save.
- **I6 — Bounded and forgiving.** The serialized blob is at most 4096 characters. Every counter saturates at a fixed maximum. Parsing never throws; a malformed, oversized, future-version or inconsistent blob becomes the empty version-1 blob. Missing optional usage is unknown, not zero.
- **I7 — Repository artifacts are English.** The new spec, README, reference, tests, UI strings and release text are English. The only non-English text in this spec is the owner quote as provenance.
- **I8 — History is not rewritten.** Existing specs and historical reports stay as they are. Live README migration text may be made version-neutral because it is product documentation, not historical evidence (section 10).
- **I9 — A config replace cannot roll durable fields back.** The in-process row writer serializes only the `topicMemory` callback, the `localMetrics` callback and the config handler's `settings.update`/`settings.replace`; `preserveFields()` is evaluated inside the slot. The update checker's `persist` (`src/index.ts:346-364`) is outside this queue and unchanged. No generic settings lock is added. See section 6.4.

## 5. What is recorded and what it means

All values are aggregates for this plugin's settings row in the current profile on this device. Because settings rows are per profile, the counters cover only that profile's sessions and another profile has separate counters. They are not removed when a session is forgotten and survive restarts of that profile through its settings row. There is no per-session breakdown. The existing per-session `engine.status(sessionId)` snapshot and the recent-check diagnostics remain separate and unchanged.

### 5.1 Reviews

| Event | Where it is observed today | Metric |
|---|---|---|
| An admitted review job starts | `src/core.ts:2352`, after all gates: `state.reviewStarts += 1` | `reviews.jobs += 1` |
| A reviewer provider stream is invoked | `src/runtime.ts:495` in `attemptOnce`; every retry is another invocation | `reviews.calls += 1`, plus one token/time call sample |
| An admitted job reaches a terminal runtime result | `src/core.ts:2387` after `await runtime.enqueue(...)`, the route-time `unroutable` return around line 2381, or the catch at 2403-2407 | exactly one key in `reviews.outcomes` |

Gates that return before `state.reviewStarts += 1` (in-flight busy, notes budget, cooldown, rate limit, empty turn, below-minimum delta; around `src/core.ts:2306-2317`) do not create a review job, a call or an outcome. Counting them as reviews would distort every rate. The existing per-session snapshot still exposes its budgets and state.

`reviews.outcomes` deliberately does not use `mapRuntimeOutcome()` (`src/core.ts:2043-2046`). That mapping folds `empty`, `unparsed`, `dropped` and `filtered` into the recent-check value `silent`, which would hide failures. The metrics vocabulary is the raw terminal status, with one engine-level addition and one fallback:

| Outcome key | Meaning |
|---|---|
| `noted` | A valid note was delivered as a new note. |
| `silent` | A successful reply produced no note. |
| `empty` | The reviewer reply was empty. |
| `unparsed` | The reviewer reply could not be parsed. |
| `filtered` | A candidate note failed grounding or admission. |
| `duplicate` | The note repeated a known fingerprint. |
| `suppressed` | A known topic or stored fingerprint suppressed the note. |
| `budget` | The per-session note budget rejected delivery. |
| `unroutable` | No reviewer route was available, or the runtime could not invoke the stream. |
| `error` | `observe` caught an unexpected exception. |
| `aborted` | The in-flight or queued job was aborted. |
| `halted` | The session runtime was halted. |
| `queue_full` | The runtime queue rejected the job. |
| `disposed` | The runtime was already disposed. |
| `dropped` | The final runtime failure path dropped the job after any retry. |
| `other` | Any unrecognized future status. |

The value is taken from the terminal `outcome.status` before any mapping, and is recorded once per job at the same places that already record the final result. A route-time `unroutable` and an `observe` catch each count. The catch at `src/core.ts:2403-2407` bypasses `recordOutcome`; increment its `error` outcome exactly once in that catch. Do not also put an outcome counter in a catch around `runtime.enqueue`; that would double-count the same job. The existing `recordOutcome`/`recordRecentCheck` values are not altered. Unknown status strings go to `other`; no raw status text is stored.

`quota_exhausted` is not an outcome key. Per `src/runtime.ts:655-658` and 697-701, a quota result returns `{retain: true, result: {status: "quota_exhausted"}}`; `runDrain` puts the entry back, sets `paused`, and does not resolve the job promise. No outcome is recorded at the quota result. The job records exactly one outcome only when its original enqueue promise finally settles, after a later resume or dispose. Its earlier calls and tokens still count. Therefore `sum(reviews.outcomes)` is the number of settled jobs; it can be lower than `reviews.jobs` because of in-flight jobs, a quota-paused job, or a forgotten session. The UI says "not settled" for this difference and never labels it an error.

`reviews.calls` counts actual `streamFn(...)` invocations inside `attemptOnce` (`src/runtime.ts:495`). The pre-invocation returns at 479, 481 and 491 create no call. It does not count job starts, runtime attempts that never invoke a stream, or route lookup. A retry is a separate call. A job rejected for `getStream` unavailable has a job and an `unroutable` outcome but no call. Conversely `reviews.calls` can exceed `reviews.jobs` after retries.

### 5.2 Explain

- `explain.cached += 1` for the existing cache branch in `engine.explain` (`src/core.ts:2527-2529`): an existing explanation is returned with `{ok: true, cached: true}`, with no provider call and no Explain outcome.
- A caller that reaches `if (note.explanationPending !== undefined) return note.explanationPending` (`src/core.ts:2530`) joins a pending call and makes no model call. It does not increment `explain.calls`, any outcome, or `explain.cached`; only the request that created the pending call increments the eventual call and outcome once.
- `explain.calls += 1` when `consumeExplanation` (`src/core.ts:1958-2024`) actually invokes `llm.stream(...)`. Invocation that throws before returning a source still counts; a request rejected before the call does not.
- Each such call ends in exactly one `explain.outcomes` key: `ok` when a parsed explanation is stored; `timeout` for the timeout error; `unparsable` when parsing the explanation fails; `failed` for every other ended call, including the consume result that the current `engine.explain` maps to the error string `failed` and an unexpected catch.
- Requests that return before a model call (`disposed`, `invalid`, `unknown-note`, `unroutable`, `unavailable`, `rate_limited`) do not increment `calls` or any outcome. They are not model usage.
- At rest, `sum(explain.outcomes) == explain.calls`. `explain.cached` is separate and is not added to either.

### 5.3 Notes and reactions

| Metric | Trigger |
|---|---|
| `notes.shown` | `deliverNote` (`src/core.ts:1812-1860`) returns `noted` for a new note. Duplicate, suppressed, budget, filtered and silent results do not count. |
| `notes.thanks`, `notes.added_to_chat`, `notes.knew_it`, `notes.dismissed` | A valid first resolution in `resolve()` (`src/core.ts:2482-2512`) changes an unresolved note. Repeat calls return false and do not increment. |
| `notes.auto_closed` | The next completed turn auto-closes a note by setting `resolution: "auto_closed"` (`src/core.ts:2296-2304`), once per note. |

`annotateDismissReason` adds a reason annotation to an already dismissed note; it is not a second dismissal and changes no metric. The four human resolution names match `FEEDBACK_RESOLUTIONS`. A known topic written to `topicMemory` by `knew_it` is unchanged. `notes.shown` and the `reviews.outcomes.noted` count describe the same delivery from two sides; both are kept because each is a direct counter for its section.

### 5.4 The version-1 schema

Stored in the settings row field `localMetrics` as compact JSON. Every value shown is a non-negative integer; timestamps are epoch milliseconds from the existing wall-clock seam. Zero is the empty state.

```json
{
  "version": 1,
  "since": 0,
  "updatedAt": 0,
  "reviews": {
    "jobs": 0,
    "calls": 0,
    "outcomes": {
      "noted": 0, "silent": 0, "empty": 0, "unparsed": 0,
      "filtered": 0, "duplicate": 0, "suppressed": 0, "budget": 0,
      "unroutable": 0, "error": 0, "aborted": 0, "halted": 0,
      "queue_full": 0, "disposed": 0, "dropped": 0, "other": 0
    }
  },
  "explain": {
    "cached": 0,
    "calls": 0,
    "outcomes": { "ok": 0, "timeout": 0, "unparsable": 0, "failed": 0 }
  },
  "notes": {
    "shown": 0,
    "thanks": 0, "added_to_chat": 0, "knew_it": 0, "dismissed": 0, "auto_closed": 0
  },
  "tokens": {
    "reviews": {
      "inputTokens": { "sum": 0, "reported": 0 },
      "outputTokens": { "sum": 0, "reported": 0 },
      "totalTokens": { "sum": 0, "reported": 0 },
      "cacheReadTokens": { "sum": 0, "reported": 0 },
      "cacheWriteTokens": { "sum": 0, "reported": 0 },
      "reasoningTokens": { "sum": 0, "reported": 0 }
    },
    "explain": {
      "inputTokens": { "sum": 0, "reported": 0 },
      "outputTokens": { "sum": 0, "reported": 0 },
      "totalTokens": { "sum": 0, "reported": 0 },
      "cacheReadTokens": { "sum": 0, "reported": 0 },
      "cacheWriteTokens": { "sum": 0, "reported": 0 },
      "reasoningTokens": { "sum": 0, "reported": 0 }
    }
  },
  "timeMs": {
    "reviews": { "totalMs": 0, "measuredCalls": 0 },
    "explain": { "totalMs": 0, "measuredCalls": 0 }
  }
}
```

- `since` is set to the wall-clock time of the first recorded event and kept thereafter. `updatedAt` is the later of the previous value and the current wall-clock time of each event. Both stay 0 for a pristine blob. A valid non-empty blob has `since > 0`, `updatedAt >= since`; a parser rejects an inconsistent pair.
- `tokens.<scope>.<category>.sum` is the sum of the last valid value reported for that category on each call that reported it. `.reported` is the number of calls that reported that category at least once. It is not the number of stream calls. `totalTokens` is never derived from input plus output; it is counted only when the provider supplies it. The six names are exactly the DSH `TokenUsage` fields.
- `timeMs.<scope>.totalMs` is the sum of rounded whole milliseconds for measured stream calls; `.measuredCalls` is how many calls contributed. No average is stored.
- There is no per-call record, no session id, no note id, no outcome text, no error message, and no `installCount` field.

### 5.5 Bounds, validation and corrupt input

- `MAX_LOCAL_METRICS_CHARS = 4096` and `MAX_METRIC_VALUE = 999_999_999_999_999` live in the new pure `src/metrics.ts`. All counts, sums and totals saturate at `MAX_METRIC_VALUE`; no addition overflows. A value at the cap is displayed with a `+` and its derived average is omitted. The compact worst-case document with every number at the cap and every key present is about 1900 characters, below the cap. The serializer must keep it at or below 4096; a computed over-cap string is treated as an error, keeps the previous stored blob and is never written.
- The new `Config` field is `z.string().max(4096).volatile().default("")`. As with `rawTopicMemory`, setup reads the raw `localMetrics` value from the initial row before `normalizeConfig()` can drop it (`src/index.ts:281-289`). The parser receives what was stored, including oversized or malformed text, and returns the empty blob on failure. The schema never becomes a reason to throw.
- Accept version `1` only. Root must be a plain object. Recognized fields that are present must have the exact named shapes and valid integer ranges; recognized fields that are missing default to zero, so an older partial version-1 document still loads. Unknown extra keys are ignored on read and dropped on the next serialization. Any wrong type, negative, fractional, non-finite or out-of-range value, invalid timestamp pair, or a valid root with malformed required section object invalidates the whole blob. There is no partial salvage. Version `2` or any other version, malformed JSON, an over-cap string, or any non-object is also invalid.
- An invalid blob returns the all-zero version-1 blob with `since = updatedAt = 0` and is never thrown. No error message is surfaced to the user beyond the empty state. The next metric change produces a fresh valid blob and writes it. A future-version blob is therefore not preserved by a downgrade; this matches the existing `topicMemory` reset-to-empty rule.
- Reads are pure and never write. A corrupt read leaves the old settings text in place until the next metric change. A read does not count as usage.

### 5.6 Honest derived values

- **Acted-on proxy:** `actedOn = notes.thanks + notes.added_to_chat`; its rate is `actedOn / notes.shown` when `shown > 0`, otherwise no rate (`null`, rendered as not available). The UI heading is exactly **"Acted on (Thanks + Added to chat)"** and carries the line **"A reaction proxy, not a measured saving."** `knew_it` and `dismissed` stay visible beside it. No wording calls the proxy saved tokens, saved time, saved money or avoided reviews. The owner asked how much it saves; this is the most the data can honestly show because no run without Double Take exists to compare against.
- **Token averages:** per scope and category, `sum / reported` when `reported > 0`; otherwise not shown. Every token display includes `reported in R of C calls`, where C is `reviews.calls` or `explain.calls`. If R is 0, display "not reported by the provider", not 0 tokens.
- **Time averages:** per scope, `totalMs / measuredCalls` when `measuredCalls > 0`; otherwise not shown. The label is provider stream time, not time saved. Tokens and time are never converted to currency. No dollar estimate, price table or saved-token formula is added; the host supplies no price source.
- **Total review outcomes:** the UI may show the sum of `reviews.outcomes`; it does not compute a success rate because "success" depends on the outcome. At most it shows the counts and, when `jobs > sum(outcomes)`, a neutral "not settled" number.
- **Time ranges:** show `since` and `updatedAt` as ISO UTC when `since > 0`; show "No metrics recorded yet." when the blob is empty. Local display formatting must stay English (`Intl.NumberFormat("en-US")`, ISO timestamps).

## 6. Capture, storage and transport

### 6.1 One meter for both provider streams

Today `src/runtime.ts:513-540` reads only `text-delta` and `finish`; `src/core.ts:1958-2024` (Explain) reads only text and finish and ignores finish reason. DSH `StreamChunk` declares a `usage` chunk carrying `TokenUsage` with `inputTokens`, `outputTokens`, optional `totalTokens`, `cacheReadTokens`, `cacheWriteTokens` and `reasoningTokens`. `[UNVERIFIED]` these declarations were read from the installed DSH types; the live stream was not observed in this read-only task.

A small pure call meter in `src/metrics.ts`, shared by both paths, does this:

- Start its monotonic timer immediately before the actual stream invocation: `streamFn(buildOptions(...))` in `attemptOnce` (`src/runtime.ts:495`) and `llm.stream({...})` in `consumeExplanation` (`src/core.ts:1958-2024`). Use an injected monotonic reader whose default is `performance.now`, not `Date.now`. The existing wall-clock `now` is for `since`/`updatedAt` only; tests inject a deterministic monotonic reader.
- Finalize the meter exactly once at that call's settlement boundary, not only when the iterator loop ends. Use an idempotent once-guard around finalization. For `attemptOnce`, finalize on every exit after the invocation at `src/runtime.ts:495`: normal `finish`/stream end, a synchronous throw from `streamFn`, invalid iterable or iterator returns at 499-506, and the `withDeadline` race result (`src/runtime.ts:542-563`). `withDeadline` (`src/runtime.ts:456-475`) can settle on timeout or dispose while `consume` still awaits, so finalize at that race result before returning. For `consumeExplanation`, finalize at the first call to `finish` (`src/core.ts:1963-1968`), which the timeout at 1969-1976, the synchronous throw, the invalid-source return, or the resolve/reject at 2020-2021 can trigger. That timeout can settle while the iterator loop still awaits; finalize at `finish`, not when the late loop ends. After finalization, ignore late `usage` chunks, late continuation and late errors: they add no usage or time. Every post-invocation exit gets its one time sample, including no-usage calls, synchronous throws and invalid iterables. A return before stream invocation (`src/runtime.ts:479,481,491` or an early `engine.explain` return) counts neither call nor time.
- The value is the actual provider stream call duration, including time to first chunk and any wait before timeout. It excludes queue wait, routing and adaptive work, parsing, note delivery and settings writes. Whole rounded milliseconds are summed. Finalization covers normal `finish`, stream end, thrown error, abort, deadline timeout, closing the iterator at the reply cap, synchronous throw and an invalid iterable or iterator; a no-usage call still gets its time sample.
- Accept every chunk object, and before the existing `text-delta`/`finish` handling read `chunk.type === "usage"` and `chunk.usage`. Keep the last valid value for each of the six fields seen on that call, and never add two usage chunks together. At the one finalization, add each field exactly once to `sum` and add one to `reported` if at least one valid value was seen. Do not change what the existing branches do with text, finish reasons, errors, abort or close.
- A field is valid when it is a finite non-negative integer. Absent, null, NaN, Infinity, negative, fractional or wrongly typed fields are ignored individually and do not increment `reported`; absent is never counted as zero. A supplied zero is valid and counts as reported. A valid large value saturates the sum at the cap. A valid `usage` value accepted before finalization stays counted, including before a later error, abort or timeout, because those tokens were observed as spent. A late continuation after finalization adds no usage or time. A call with no valid usage before finalization leaves all reported counts unchanged; its `calls` and time still count.
- Because the review loop breaks at the reply cap before reaching later chunks, a call cut off there may report no usage. Do not read further chunks just to get usage. Its missing categories remain unknown. The same holds for any provider or stream that emits no usage chunk.
- `reviews.calls` and `explain.calls` increment exactly when the stream is invoked, including a synchronous throw from that invocation. A missing `getStream`/non-callable stream, an early return, an awaiting pending-Explain caller, and a cached Explain never count as a call. A review retry invokes the meter again and is a second call; each review attempt and each Explain call has one timer and exactly one time sample.

### 6.2 Wiring the counters

- The new `src/metrics.ts` owns the version-1 shape, validation and normalization, the saturating add helpers, the usage reader, the call meter, and in-memory metric mutations. It is pure TypeScript over plain numbers and strings. It must be added to the compiled output list, `npm run check:js`, and `SHIPPED` in `test/invariant.test.js` as `lib/metrics.js`; it has no filesystem, process, network or storage access.
- `createEngine` owns one metrics value independent of session state; `createRuntime` receives a call-sample callback for its review attempts. `consumeExplanation` reports through the same engine accumulator. The engine exposes a snapshot getter for the route and persistence. `forget(sessionId)` and `dispose()` do not clear lifetime metrics.
- Counting points are exactly those in section 5: the admitted-job point (`src/core.ts:2352`), terminal job settlement in `observe` (including the route failure and catch), `deliverNote` returning `noted`, `resolve()` after a valid first resolution, the auto-close assignment, the cached Explain branch, and the final `engine.explain` classification. Keep `recordRecentCheck` and `mapRuntimeOutcome` untouched. Ensure each job/settlement path calls the metric mutation once and only once: the catch at `src/core.ts:2403-2407` records its `error` outcome there, with no second outcome counter in a catch around `runtime.enqueue`. Call-meter finalization has its own once-guard in section 6.1.
- Metric mutations must never throw into review or Explain paths. A bad clock reading, count addition or serialization attempt is contained; the in-memory snapshot may fall back unchanged and the provider path continues.

### 6.3 Persistence through the settings row

- Add `localMetrics` to the `Config` schema in `src/index.ts` beside `topicMemory`: bounded string, `.volatile().default("")`. Read the raw initial value before normalization exactly as `rawTopicMemory` does (`src/index.ts:281-289`) and pass it into the engine metrics initializer. `normalizeConfig()` dropping this field is expected; the engine accumulator, not the config snapshot, is the source of truth. `engine.updateConfig` on `loader/volatile-update` and config edits must never reset or load the accumulator from the incoming snapshot; only initial setup reads it.
- Every mutation sets the timestamps, saturating counters and serializes the latest blob. Persist by calling the host settings service with a merge update that contains only `{ localMetrics: blob }` for `ROW_ID = "double-take"`. A merge update leaves all other fields alone. Never use `replace` for metrics.
- Persistence is asynchronous and coalesced: at most one settings update is in flight for metrics; changes during it mark the latest snapshot pending, and when that write succeeds the newest blob is written once. Do not write on every chunk (write counts at call end, job end, and note/reaction events). No polling timer. A failed write stays in memory and is retried on the next metric mutation; there is no background retry timer.
- Expose `storage.state` from the metrics route: `saved` means there are no unsaved in-memory changes (the initial state; a write is not implied); `pending` means a write is scheduled or in flight, or newer changes await it; `unsaved` means the latest write threw or rejected; `unavailable` means the host settings service or its `update` method is missing. A failed state keeps the previous persisted blob. This state is runtime-only and is never stored in the schema. The metrics route still returns 200 with the in-memory metrics in every state.
- The host settings seam exposes no proactive read-only flag. Existing config-writable detection only checks that `update` and `replace` exist (`src/core.ts:3599-3602`). A read-only host is therefore discovered only when a write throws or rejects, and it is reported as `unsaved`, not `unavailable`. `unavailable` means the settings service is missing or has no `update` method; it does not claim the host is read-only. The next metric change retries an `unsaved` write.
- A synchronous throw and a rejected promise from `settings.update` are both caught. No unhandled rejection, no review failure, no added raw error text in the response. If the host stops before a pending write settles, the latest change is lost; the previous blob is safe. There is no special shutdown flush.

### 6.4 Config replace and settings preservation

- `createConfigHandlers` in `src/core.ts` uses `settings.replace` for automatic mode and `settings.update` for pinned mode. Its `preserveFields` hook in `src/index.ts:450-456` already carries `...update.state`, `recentCheckDiagnostics` and `topicMemory`. Extend it with `localMetrics: engine.localMetricsSnapshot()`. Without this, a config save can reset the field to the schema default.
- Adding the field is not enough: the existing `preserveFields` snapshot is taken before the asynchronous settings write. A metrics flush that occurs after that snapshot but before a replace completes would be rolled back by the older snapshot. Therefore an in-process row writer serializes only three writers: the existing `topicMemory` callback, the new metrics writer, and config-handler `settings.update`/`settings.replace`. It is not a generic settings lock. The update checker's `persist` at `src/index.ts:346-364` remains outside this queue and unchanged; this design does not close any existing race between its state write and a config save. `createConfigHandlers` takes an optional serialized-write hook (or an equivalent wrapper); with no hook it keeps today's direct call for existing tests.
- A write holds the queue slot from immediately before it reads `preserveFields()` through the awaited settings mutation. `preserveFields()` is evaluated inside the slot so the config patch always includes the newest `topicMemory` and `localMetrics`, and any metric mutation arriving during a replace is persisted by the next queued update. The queue continues after a rejection; a config write failure still returns the existing config error response and does not call `engine.updateConfig`. Metrics failures use section 6.3 state handling. Do not change any other config semantics.
- A successful config write triggers the existing engine config update. That update must not replace the metrics accumulator with the old snapshot embedded in the config patch (section 6.3). `topicMemory` keeps its current initialization and behavior.

### 6.5 Edge cases at a glance

- **Missing usage, partial usage, usage after an error, an early close and unknown counters:** count the stream call and its time; report only the token fields actually observed; never turn an unknown field into zero. See section 6.1.
- **Retries, timeout, abort and dispose:** each stream invocation is one call with one time sample; a retry is another call. Only a settled job increments an outcome once. A quota pause leaves a job unsettled and shows in the difference described in section 5.1.
- **Repeated or invalid reactions, a late dismiss reason and auto-close:** count only the first valid resolution per note. `annotateDismissReason` adds no reaction count. Auto-close counts once.
- **Config save while metrics are flushing:** the in-process row writer serializes the `topicMemory` callback, the `localMetrics` callback and config-handler `settings.update`/`settings.replace` only. `preserveFields()` is evaluated inside the slot. The update checker's `persist` stays outside and unchanged; see section 6.4.
- **Read-only host or a failed write:** there is no proactive read-only flag. A write that throws or rejects produces `unsaved`; the next metric change retries and the previous stored blob stays. A missing settings service or `update` method produces `unavailable`. Keep counting in memory and return 200 from the route; never fail a review or Explain call.
- **Corrupt, oversized, future-version, partial or inconsistent stored data:** reset to the empty version-1 blob without throwing; no partial salvage; the next change writes a fresh blob. See section 5.5.
- **Empty state and zero denominators:** show "No metrics recorded yet." and "Not available" for undefined rates or averages; never show `NaN`, `Infinity` or an invented value.
- **Saturation:** counts and sums stop at the cap; show `+` and drop the affected average. Do not re-enable a dollar or time-saved formula.
- **Read-only host settings UI:** Show metrics still works because it is a GET route, not a form save. It works when the config form is disabled or a settings write has failed.
- **No install inference:** never treat an update-check result, settings row presence, or uninstall state as an install counter. Public counters remain external snapshots only.

## 7. Read-only metrics route and self-check

Add **one** route, **`GET/HEAD /api/dsh-double-take/metrics`** (client-relative `api/dsh-double-take/metrics`). Do not overload the existing per-session `status` route: status requires/reads a `sessionId` and returns one session snapshot; lifetime metrics are profile-wide for this plugin's settings row on this device and aggregate across sessions in that profile.

- Register a new entry at the end of `ROUTE_CAPABILITIES` in `src/self-check.ts:41-51`: name `metrics`, path above, methods `GET` and `HEAD`, request body `buffered`. Register the handler in `routeHandlers` beside the others. Use the existing response helper and `methodNotAllowed` behavior: GET/HEAD 200, HEAD the same status with no body, other methods 405. It takes no `sessionId` and has no query input. The route is read-only and never triggers a write.
- Response shape (bounded by the schema):

```json
{ "ok": true, "metrics": { "version": 1, "since": 0, "updatedAt": 0, "reviews": {}, "explain": {}, "notes": {}, "tokens": {}, "timeMs": {} }, "storage": { "state": "saved" } }
```

The sample is abbreviated; the real `metrics` object is the full section 5.4 schema. `storage.state` is one of the four values in section 6.3. A corrupt stored blob returns the empty schema, never an error. No other property is added to the response.
- Add a `localMetrics` capability to the self-check payload in `src/self-check.ts` (`true` when the metrics handler is a function, matching how the other capability flags derive from handlers). The route capability view then reports 10 routes, with `metrics` registered. The healthy rule keeps requiring every route and the existing configured/running conditions. Update the tests and the README/reference self-check samples: they include the route list and the capability list, so both change. No new auth flag: the host connection Fetch carrier stays the only auth boundary, with the same Host/Origin fence and browser-session auth. Do not add `webServer.register`, token parsing, or a path allowlist entry.
- Update the README human-only route list with this path. `test/invariant.test.js` must continue to see no agent-context or tool paths in any shipped source and must now scan `lib/metrics.js` too.

## 8. Settings UI

Place one **Local metrics** fieldset inside the existing `YouShouldKnowSettings` component in `src/client.ts`, next to the existing Diagnostics fieldset. It uses the existing `h = React.createElement` style, inline styles, `useState`, and relative URL constants. Add `METRICS_URL = "api/dsh-double-take/metrics"`. No new slot, panel, tab, page, chart library, or client module is needed.

- A `Show metrics` button (toggles to `Hide metrics`) with `aria-expanded` and a result region is the only entry point. Metrics are fetched only on open, with a loading text; opening again fetches again. Closing hides the content. No polling and no initial fetch on settings mount. Use a request guard so a late response after closing does not overwrite a newer open. A network/HTTP error shows a short English error and leaves the collapsed control usable.
- The button must stay usable when the config form is read-only or disabled (`writable === false`) and after a failed settings write: it reads the local route, not a settings form. It must not depend on the Save button, the config form, `writable`, or `storage.state`. The fieldset title and all labels, errors, units, and accessibility text are English only, matching the repository invariant.
- When empty: "No metrics recorded yet." Otherwise show "Recorded since <ISO UTC>" and "Last change <ISO UTC>", then these groups. Render all six note/reaction counters and all six token categories per scope. Render review and Explain outcome keys with a non-zero count (or "No outcomes yet."); the zero keys still exist in the schema and route payload.
  1. **Reviews** — `jobs`, `calls`, each non-zero outcome, and "Not settled: N" only when `jobs > sum(outcomes)`. Explain this number is in-flight, quota-paused or forgotten work, not a failure.
  2. **Explain** — `calls`, `cached`, each non-zero outcome.
  3. **Notes and reactions** — shown; Thanks; Added to chat; Knew it; Dismissed; auto-closed; the Acted-on proxy heading, count and rate, and the exact line "A reaction proxy, not a measured saving."
  4. **Tokens** — for Reviews and Explain separately, each category with its sum and "reported in R of C calls"; its average over reported calls when R > 0; "not reported by the provider" when R = 0. No combined cross-category sum. A saturated sum gets `+` and no average.
  5. **Provider stream time** — for Reviews and Explain separately, total milliseconds or a readable ms/s value, measured call count, and mean when measuredCalls > 0. State that this is time spent in model streams, not time saved.
  6. **Saving** — show the storage state line: saved: "Saved in this profile on this device."; pending: "Saving in this profile on this device…"; unsaved: "Not saved in this profile on this device yet." plus "The host did not accept the last write. New metrics are kept in memory and retried on the next change."; unavailable: "Not saved: host settings are unavailable." plus "New metrics are kept in memory." Never show raw errors, note text, source paths, or a dollar sign.
- If `notes.shown = 0`, show "Not available" for the rate, never `NaN`, `Infinity` or `0%` as a fake rate. Use English number formatting and round only for display; all stored values stay integers. Do not compute or show a "saved" numeric metric. There is no JSON view, export, clearing button, or refresh timer in this slice.

## 9. Install count and public counters

A local plugin cannot know installations. It has no device identifier, no telemetry upload, and no registration. No field in the schema or route and no label in the UI may claim a local install count. The owner's "when available" means public external snapshots, never device installs.

For 0.9.0 the procedure is **docs-only**, in `docs/reference.md` (and a short pointer in the README limitations area): a maintainer may read the public npm download point for package name `dsh-double-take` only if it is actually published and returns data, and the public GitHub release/repository counters for `PipaGs/dsh-double-take` when available. The exact availability and URLs are `[UNVERIFIED]`; no network request was made while writing this spec. If a maintainer records a snapshot, state the source, the retrieval date, and these caveats: npm downloads count package fetches, not distinct users or successful installs; CI, mirrors and repeated installs inflate them; GitHub stars, forks and release asset downloads do not count git-clone installs and are not installs. If data is unavailable, omit it. Never present any of these numbers as Double Take installs.

Add no collector script in 0.9.0 and no dynamic network call in the plugin or client. A script would add network fixtures, auth/rate-limit handling and a maintenance surface for data that still cannot answer the question. `[PENDING OWNER]` If the owner wants a maintainer-run script or a recorded snapshot, that is a separate small addition.

## 10. Privacy, docs and 0.9.0 release changes

Documentation updates (English):

- **README** — version and scope at line 11 become 0.9.0; the settings-card description mentions Local metrics; the human-only route list at lines 61-69 adds the metrics path; the privacy and cost section (199-206) states both durable fields and the new schema properties; limitations (212-222) say session notes, Explain results and history still reset, while `topicMemory` and `localMetrics` survive; the self-check sample (229-240) shows 0.9.0 and the new route/capability; the install addresses are `#v0.9.0`. Add the install-counter caveat and the local-only statement. State that the aggregate is for this plugin's row in the current profile on this device, not device-wide. Do not claim note text is stored.
- **docs/reference.md** — add a "Local metrics" section with the schema, vocabulary, bounds/fallback, storage states, capture semantics, honest proxy, profile-scoped aggregate statement, install-counter procedure and route response. Update "Status and self-check routes" samples (including the 10-route/capability view and 0.9.0 versions), the config fields section for the raw `localMetrics` field and the statement at line 305 that `topicMemory` is the only durable feedback state, limitations (345) and test coverage (365).
- **New spec** — this file. No other new product file is required for the proposal.

Version and pin mechanics:

- Bump `package.json` version, `PLUGIN_VERSION` in `src/index.ts`, and README scope to `0.9.0`. Rebuild `lib/index.js` and create `lib/metrics.js` through `npm run build`; do not hand-edit `lib`. No CHANGELOG or lockfile exists in the baseline; do not add one for this change.
- `test/release-consistency.test.js`: set `CURRENT = "0.9.0"` and `PREVIOUS = "0.8.0"`. It requires every README `dsh plugin ... add` address to be `github:PipaGs/dsh-double-take#v0.9.0`, forbids the literal string `0.8.0` in `package.json`, `README.md`, `docs/reference.md` and `lib/index.js`, and checks the README "Operational verification" and reference "Status and self-check routes" samples. Update its version anchors accordingly.
- The README section "### Upgrade to Double Take 0.8.0 (manual migration)" (83-113) and its pinned install command conflict with that rule. Make this live migration text version-neutral (heading without a version, refer to the current install command above, keep the manual steps and the keep-`topicMemory` warning) rather than weakening the version check. The historical rename spec and its evidence remain untouched; this README section is current product documentation. `test/rename-acceptance.test.js` must be updated for the version-neutral heading/fragments, the 0.9.0 version mirrors and the expected route list, without deleting its other non-migration checks.
- Update every other pinned expectation: `test/plugin.test.js` versions and route/capability lists; `test/self-check.test.js` expected routes and capabilities; `test/update-route.test.js` and `test/invariant.test.js` manifest version pins; any self-check sample assertions in README/reference; add `lib/metrics.js` to `package.json` `check:js` and `test/invariant.test.js` `SHIPPED`. Add config tests for `localMetrics` preservation. Update `test/config.test.js` only for the new schema field and preservation; do not weaken existing checks.
- `test/rename-acceptance.test.js` currently requires every route except `status` to appear in the client. The client gets a metrics URL constant and uses it on open, so update the expected list to include `metrics` and keep that check.
- New export entry points? None. `lib/metrics.js` is an internal module in the package; version-1 blob shape is the compatibility contract, not a new public API.

Compatibility: an existing row without `localMetrics` reads as empty; first use starts at zero and `since = now`. A 0.9.0 blob is local to the row; a downgrade has no support promise. Unknown version parsing resets as specified. `topicMemory` remains interoperable with its current format and caps.

## 11. Acceptance tests

All tests below are proposed additions or targeted updates. They must not relax an existing invariant. `[UNVERIFIED]` the baseline test files named here exist; none was changed or run for this proposal.

- **A1 — Schema and bounds (new `test/metrics.test.js`).** The pristine blob matches the version-1 shape. A fully saturated worst-case blob round-trips and stays at or below 4096 characters. Missing recognized fields default to zero; unknown extra keys are ignored and dropped. `null`, wrong types, negative, fractional, NaN, Infinity, out-of-range values, inconsistent `since`/`updatedAt`, malformed JSON, over-cap strings, unknown versions and non-objects all return the all-zero blob without throwing. Counts/sums add saturating at the cap and never overflow. No typed access path can create a field outside the schema.
- **A2 — Review count and outcome truth (`test/runtime.test.js`, `test/engine.test.js`, `test/core.test.js`).** With a fake clock, one admitted review increments `jobs` once; gates before admission do not. A retry increments `calls` twice with one job and one terminal outcome. A failed stream, empty reply, unparsed reply, filtered note, route-time `unroutable` and an `observe` throw each land in the correct raw key; `filtered`, `empty`, `unparsed`, `dropped` remain distinct and `recordRecentCheck` values are unchanged. An unknown raw status goes to `other`. No path double-counts a settlement. A quota-paused job adds call/token time but no outcome until resume/dispose; after resume it has one terminal outcome, and `jobs - sum(outcomes)` is the unsettled count. A job with no stream invocation has a job and outcome but no call.
- **A3 — Tokens and latency for both streams (new metrics tests plus `test/runtime.test.js`, `test/explain.test.js`).** A `usage` chunk is read for a review and for Explain; all six fields accumulate sum and reported independently. Missing optional fields, an invalid value and a call with no usage chunk do not increment that field's reported; a supplied zero does. Two usage chunks with different values do not add; the last valid value per field wins. Usage accepted before finalization, including before a later error, abort or timeout, is kept; time is still measured. After finalization at a `withDeadline` timeout/dispose race or the Explain timeout `finish` while the iterator still awaits, a late continuation adds no usage or time. Normal completion and timeout finalize exactly once. A synchronous throw at invocation or an invalid iterable/iterator counts one call and one time sample without usage. A call cut off at the reply cap without a later usage chunk has unknown tokens, not zero. A known monotonic 250 ms call yields totalMs 250, measuredCalls 1, and a mean of 250; zero measurements yield no mean. A retried review yields two measured calls. The existing text, finish, abort, timeout and parse expectations still pass unchanged.
- **A4 — Explain counters (`test/explain.test.js`).** Cache hit increments only `cached`; no call/outcome. Actual stream outcomes map to `ok`, `timeout`, `unparsable` and `failed` per section 5.2, and sum to `calls`. Early errors (`invalid`, `unknown-note`, `unavailable`, `rate_limited`, `disposed`, `unroutable`) add neither calls nor outcomes. Awaiting an already pending explanation (`src/core.ts:2530`) adds no call, outcome, or cached count; only the creating request records the call and its eventual one outcome. A timeout that settles at `finish` while the iterator still awaits records time and usage once and ignores late continuation. A synchronous throw from `llm.stream` records one call, one time sample and one `failed` outcome without usage. At rest outcomes sum to calls.
- **A5 — Notes and reactions (`test/feedback.test.js`, `test/feedback-route.test.js`, `test/core.test.js`).** A delivered new note increments `shown`; duplicate, suppressed, budget, filtered and silent do not. Each of the four valid first resolutions increments exactly the matching key; a repeated resolution returns false and adds nothing. `annotateDismissReason` adds no resolution count. Auto-close increments `auto_closed` once per note. A note still shows no text or ids in the metrics snapshot. With `shown = 0`, the derived acted-on rate is `null`; with thanks and added-to-chat the numerator is their sum; no derived "saved" field exists.
- **A6 — Persistence, serialization and failure (`test/config.test.js`, `test/plugin.test.js`, new metrics/writer tests).** Initial raw `localMetrics` loads before normalization and survives `updateConfig`/config reload; an existing valid blob keeps `since` and counters. A metric mutation calls `settings.update("double-take", {localMetrics: "<valid JSON>"})` only; the stored string is at most 4096 and parses equal to the snapshot. Concurrent bursts coalesce to at most one in-flight flush and finish with the newest blob. A config save in automatic mode uses `replace` and preserves latest `localMetrics`; pinned mode preserves it too. A deferred `settings.update` raced against a config replace cannot place an older blob after the newest one; the serialized queue test covers both orders. `settings.update` throwing synchronously or rejecting produces no unhandled rejection and no review/Explain failure; in-memory counters still advance, `storage.state` is `unsaved`, and the next mutation retries. A missing settings service or missing `update` method yields `unavailable`. A settings object whose `update`/`replace` exist but whose write throws or rejects is not `unavailable`; it is `unsaved` after that failed write, because read-only is discovered by the failure. In both cases the route returns 200 with in-memory data and the previous blob stays. The queue tests cover exactly the three row writers; the update-checker `persist` remains outside and unchanged. A successful retry moves state to `saved`; pending state is observed while a deferred write is open. A separate profile starts from its own empty row and never reads another profile's counters.
- **A7 — Route, self-check and invariants (`test/self-check.test.js`, `test/plugin.test.js`, `test/invariant.test.js`, route tests).** GET and HEAD on `/api/dsh-double-take/metrics` return 200; HEAD has no body; other methods are 405. The body has exactly `ok`, `metrics`, `storage.state`; no session id is required; no session text, note text, paths, prompts or credentials appear. `ROUTE_CAPABILITIES` has 10 entries with the new path, once; `routeCapabilityView` shows it registered; `capabilities.localMetrics` is true when the handler exists and false when absent; the self-check healthy rule still checks all routes. Route auth uses the existing host connection only; no bypass token/attribute is introduced. `test/invariant.test.js` scans `lib/metrics.js`, still finds no forbidden agent or storage shapes, and the human-only route list is updated in README. `npm run check:js` lists the new compiled file.
- **A8 — UI (virtual-DOM tests in `test/client-ui.test.js` / `test/client.test.js`).** The settings card has an English Local metrics Show/Hide control inside the Double Take settings area; opening fetches the relative metrics URL once, closing hides it, reopening fetches again, and no fetch occurs on initial mount. Loading and error states are shown. The rendered data includes review job/call/outcome counts, Explain call/cache/outcome counts, all six note/reaction counters, all six token categories per scope with reported denominators, time totals and averages, the exact "Acted on (Thanks + Added to chat)" label and "A reaction proxy, not a measured saving." line, ISO dates, and a storage state line per state. Zero shown yields no NaN/Infinity and "Not available". Saturated sums show `+` and no average. The control works while the config form is read-only or disabled (`writable` false) and after a failed settings write. Storage labels match the state text in section 8; `unsaved` says the host did not accept the last write and never calls it read-only, and `unavailable` says host settings are unavailable rather than non-writable. There is no export/reset control, no dollar amount, no network URL other than local route fetches, and no non-English UI text.
- **A9 — Version and docs (`test/release-consistency.test.js`, `test/rename-acceptance.test.js`, `test/update-route.test.js`, `test/plugin.test.js`, `test/invariant.test.js`, README/reference assertions).** All version mirrors read 0.9.0; every README install command uses `#v0.9.0`; none of the release-checked files contains `0.8.0`; the migration text is version-neutral and keeps its manual steps; the self-check samples show 10 routes, `localMetrics`, and 0.9.0; README privacy and limitations no longer say only `topicMemory` is durable; docs mention the external-only install counter caveat. `npm run check:js` knows `lib/metrics.js`; no historical spec was edited.

## 12. Gates

Run these from the implementation worktree after the source, compiled output, docs and tests are complete:

```text
npm run typecheck
npm run build
npm run check:drift
npm test
npm run check:js
npm run smoke:local
git diff --check
```

`npm run typecheck` must report zero diagnostics. `npm run build` must produce committed `lib/*.js`; `npm run check:drift` proves the compiled files match the TypeScript. `npm test` runs the invariant tests and the rest of the suite. `npm run check:js` must include the new `lib/metrics.js`. `npm run smoke:local` must pass. `git diff --check` must report no whitespace errors. Do not relax a failing gate to make the feature pass. This proposal itself changes no implementation and no test; no commit is made for it.

## 13. Implementation order (proposed)

1. Write `src/metrics.ts` and its pure tests for schema, bounds, corrupt input, saturation, usage parsing and meter math.
2. Add the call meter and metrics callbacks to `attemptOnce` and `consumeExplanation`; wire review job/outcome, Explain, note and resolution counting; keep existing behavior and recent-check tests green.
3. Add the settings field, initial raw read, persistence scheduler, storage state, serialized write path and config preservation; test coalescing, failure and config-replace race.
4. Add the metrics route to `createFetchHandlers`, `ROUTE_CAPABILITIES` and self-check capability; update route tests and payload samples.
5. Add the Local metrics settings fieldset and its virtual-DOM tests.
6. Update version pins, docs, release consistency and acceptance tests; run every gate in section 12.

## 14. Risks and resolved questions

| ID | Risk or question | Resolution in this design |
|---|---|---|
| R1 | A config `replace` could restore an older metrics snapshot. | Serialize the three in-process row writers (`topicMemory`, `localMetrics`, config-handler `update`/`replace`) and compute `preserveFields()` inside the serialized slot; add `localMetrics` to `preserveFields`. The update-checker `persist` remains outside and unchanged. Test both races. |
| R2 | "How much it saves" has no counterfactual. | Do not measure savings. Show only the labelled acted-on reaction proxy and the caveat. No dollars or time-saved formula. |
| R3 | The host has no price source. | Report tokens, not costs. Adding prices needs an owner-supplied source and a separate approved design. |
| R4 | Providers omit optional usage fields or usage never arrives. | Count reported calls per field; unknown stays unknown and is shown as not reported; calls/time still count. |
| R5 | `quota_exhausted` is not a settled job outcome. | Do not add it to outcomes. Count calls/tokens; expose the job/sum difference as not settled. |
| R6 | Recent-check mapping hides failure detail. | Use the metrics-local raw outcome vocabulary; leave `mapRuntimeOutcome` unchanged. |
| R7 | Version pins and the 0.8.0 migration text conflict with 0.9.0 checks. | Make live migration text version-neutral, update the rename acceptance pins; leave historical specs alone. |
| R8 | A corrupt or future-version blob must not break setup. | Version-1 parser resets to empty on any invalid shape, with no throw; no partial salvage. |
| R9 | Public counters are not installs. | Docs-only external snapshots with caveats; never put a counter in the plugin or UI. |
| R10 | Writing on every event could create excessive settings writes. | Coalesce to at most one in-flight update with the newest snapshot; no timer. |
| R11 | Clock changes could make latency meaningless. | Use injected monotonic time for duration; wall clock only for the two displayed timestamps. |

## 15. Open questions for the owner

1. **Reset and export.** The proposed first slice has neither a clear-metrics control nor export. Is that acceptable for 0.9.0, or must this release include reset and/or export?
2. **Install counters.** The proposal keeps them out of the plugin and UI and documents a manual public-counter check only. Is docs-only enough, or do you want a maintainer-run collector script or a dated snapshot included elsewhere?
3. **Always-on local collection.** The proposal records metrics with no on/off setting because collection stays local and stores no content. Do you want an off switch or an opt-in step?

## 16. Not verified

- This spec is based on static reads of the baseline tree and the installed DSH type declarations. No implementation, test, build, smoke run or live plugin session was performed for it; line references and expected test changes were not machine-verified here.
- The exact frequency and live arrival of DSH usage chunks across providers was not observed. The design relies only on the declared usage chunk and keeps missing data unknown.
- No npm download data or GitHub counters were fetched. It is unknown whether the package is published on npm; do not assume that endpoint exists.
- No owner price numbers or accepted savings formula exist. None was invented.

## 17. Origins

Repository exploration for this proposal read `src/index.ts`, `src/runtime.ts`, `src/core.ts`, `src/client.ts`, `src/self-check.ts`, `src/feedback.ts`, `src/explain.ts`, `src/update.ts`, `package.json`, `README.md`, `docs/reference.md`, the 2026-12-19 and 2026-12-25 specs, and the named tests. The owner request, collection-point choice and privacy/install constraint came through the assignment message. No other source was used.
