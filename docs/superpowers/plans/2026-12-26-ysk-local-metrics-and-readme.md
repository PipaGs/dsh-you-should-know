# Local Metrics and README Localization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Double Take 0.9.0 with always-on, local-only usage metrics, a read-only metrics route and settings viewer, and a shortened English README with Russian, Simplified Chinese, and Spanish translations.

**Architecture:** A new pure `src/metrics.ts` owns the version-1 document, parser, serializer, saturating accumulator, and a shared call meter. `createEngine` owns one accumulator for process lifetime; `attemptOnce` and the Explain stream report calls through one meter; the engine records review, Explain, note, and reaction counts. The engine coalesces settings writes, while `src/index.ts` serializes the three in-process row writers (`topicMemory`, `localMetrics`, config `update`/`replace`). The read-only route and the Local metrics fieldset read the engine snapshot. Version pins, docs, and translations follow the implementation. Every file edit is uncommitted.

**Tech Stack:** TypeScript 7.0.2 compiled to committed ESM `lib/*.js`, Node >=22.19.0, native `node:test`, npm scripts, schemastery `Config`, and the existing VM-loaded browser client.

**Specs:**
- [Local-only metrics design](../specs/2026-12-26-ysk-local-metrics-design.md) (authoritative; sections 4-12)
- [README localization design](../specs/2026-12-26-ysk-readme-localization-design.md) (authoritative; sections 1-7)

## Global Constraints

- Work in `/Users/pipags/work/dsh-you-should-know/.agents/worktrees/ysk-feedback-memory/.agents/worktrees/ysk-double-take/.agents/worktrees/ysk-local-metrics` on branch `ysk-local-metrics`, baseline `edc37c82273595df8f74c6e62b1604a953b1e48f`.
- Work stays uncommitted. Do not commit, push, tag, rename the repository, or publish to npm. Those are separate owner decisions.
- No new runtime dependencies. No telemetry, analytics upload, or network call beyond existing paths. The metrics routes are local reads. Install counters are documentation only: no collector script, no dynamic call.
- Source is `src/*.ts` only; `lib/*.js` is generated output committed with its source. Never hand-edit `lib`. Run `npm run build` after every source edit. Tests import `lib/*.js`, so run the build before running tests.
- Add no public export entry point. `lib/metrics.js` is an internal shipped module.
- No reset, export, or clear control; no install-count field; no dollar, price, saved-token, or saved-time claim; no on/off setting. Collection is always on and local.
- Only these docs change: `README.md`, `docs/reference.md`, the three new `README.*.md` files, and one exception sentence in `AGENTS.md`. Historical artifacts (`docs/upstream/**`, `docs/harness-reports/**`, existing specs and plans) stay untouched. Do not add `CHANGELOG` or a lockfile.
- The only non-English repository prose is the three README translations, allowed by the one `AGENTS.md` exception sentence. Every other new or edited repository-facing string, comment, and test name is English.
- The plan defines exact internal names where later tasks consume them. Keep the Interfaces blocks consistent; do not rename a type or method in one task only.
- Gates for the finished work: `npm run typecheck`, `npm run build`, `npm run check:drift`, `npm test`, `npm run check:js`, `npm run smoke:local`, `git diff --check`. `npm run check` equals typecheck + drift + check:js. Never weaken a gate to make the work pass.

## Review Focus

These are the five uncovered input or failure classes this plan must catch. Each is pinned by named tests in the task shown.

1. **Hostile or unreadable stored value.** A malformed, oversized, future-version, non-object, partially shaped, or inconsistent-timestamp `localMetrics` string must load as the zero v1 document without throwing. It must never be partially salvaged, and a read must never write. Pinned by Task 1 (`test/metrics.test.js`: parser rejection cases) and Task 6 (`test/metrics-route.test.js`: corrupt stored value returns a valid empty payload).
2. **Provider streams that end without trustworthy usage.** A stream can omit `usage`, report a partial or invalid `usage` chunk, report usage then fail or time out, emit a late chunk after settlement, be cut at the reply cap, or throw synchronously. Calls and elapsed time still count, unknown token fields stay unknown, and finalization happens exactly once. Pinned by Task 2 (`test/metrics-runtime.test.js`) and Task 4 (`test/metrics-explain.test.js`).
3. **Unsettled or unexpected review outcomes.** Retries, quota pause, no stream invocation, a route timeout, an unknown future status, or an exception must not invent an outcome or double-count a job. Pinned by Task 3 (`test/metrics-capture.test.js`: quota pause, retry, unknown status, catch error).
4. **Concurrent or failed settings writes.** A metrics flush during a config `replace`, a failed or read-only host, a missing settings service, or coalesced mutations must not roll back metrics or lose in-memory counts. The row queue must continue after rejection. Pinned by Task 5 (`test/metrics-persistence.test.js` and the apply-level cases in `test/plugin.test.js`).
5. **A read-only or broken settings form must not hide metrics.** The Local metrics control must work when `writable === false`, config is disabled, a save failed, or the host omits settings. It fetches only on open, guards stale responses, shows honest unknown values, and never shows a dollar or a saved-time claim. Pinned by Task 7 (`test/client-ui.test.js`: Local metrics tests).

## Task Map

| Task | Delivers | Spec coverage |
|---|---|---|
| 1 | Version-1 schema, parser/serializer, accumulator, call meter; module build wiring | Metrics 5.4-5.6, 6.1; A1 |
| 2 | `attemptOnce` call metering | Metrics 6.1; A3 (reviews) |
| 3 | Review job/outcome counts, notes/reactions, engine snapshot | Metrics 5.1, 5.3, 6.2; A2, A5 |
| 4 | Explain cache/call/outcome counts | Metrics 5.2, 6.2; A4 |
| 5 | Settings field, coalesced merge writes, storage states, serialized row writes, config preservation | Metrics 6.3-6.4; A6 |
| 6 | Metrics route, route capability, self-check capability | Metrics 7; A7 |
| 7 | Local metrics settings fieldset | Metrics 8; A8 |
| 8 | 0.9.0 version, shortened English README, reference updates, English docs acceptance tests | Metrics 9-10, 12; Localization 1-4, 6; A9 |
| 9 | Three README translations, `AGENTS.md` exception, localization and translation consistency tests | Localization 3, 5-7 |
| 10 | Final gates and acceptance self-review | Metrics 11-12; Localization 7 |

---

### Task 1: Pure metrics codec, accumulator, and call meter

**Files:**
- Create: `src/metrics.ts`
- Create: `test/metrics.test.js`
- Modify: `package.json` (`check:js`: add `node --check lib/metrics.js` immediately before `node --check lib/index.js`)
- Modify: `test/invariant.test.js` (`SHIPPED` near line 5: add `'lib/metrics.js'`)
- Build output: `lib/metrics.js` (generated only)

**Interfaces:**
- Consumes: nothing from other new code. No filesystem, process, network, storage, or DSH imports.
- Produces (all exported from `src/metrics.ts`):
  - `MAX_LOCAL_METRICS_CHARS = 4096`; `MAX_METRIC_VALUE = 999_999_999_999_999`.
  - `REVIEW_OUTCOMES` as a readonly tuple `['noted','silent','empty','unparsed','filtered','duplicate','suppressed','budget','unroutable','error','aborted','halted','queue_full','disposed','dropped','other']`; `type ReviewOutcome`.
  - `EXPLAIN_OUTCOMES = ['ok','timeout','unparsable','failed'] as const`; `type ExplainOutcome`.
  - `TOKEN_FIELDS = ['inputTokens','outputTokens','totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens'] as const`; `type TokenField`.
  - `type StorageState = 'saved' | 'pending' | 'unsaved' | 'unavailable'`.
  - `interface Metrics`: the exact section 5.4 shape — `version: 1`; `since: number`; `updatedAt: number`; `reviews: { jobs: number; calls: number; outcomes: Record<ReviewOutcome, number> }`; `explain: { cached: number; calls: number; outcomes: Record<ExplainOutcome, number> }`; `notes: { shown: number; thanks: number; added_to_chat: number; knew_it: number; dismissed: number; auto_closed: number }`; `tokens: { reviews: Record<TokenField, { sum: number; reported: number }>; explain: Record<TokenField, { sum: number; reported: number }> }`; `timeMs: { reviews: { totalMs: number; measuredCalls: number }; explain: { totalMs: number; measuredCalls: number } }`.
  - `function emptyMetrics(): Metrics` (all zero, `version: 1`).
  - `function parseMetrics(raw: unknown): Metrics`.
  - `function serializeMetrics(metrics: Metrics): string | null` (compact JSON; `null` when stringification fails or the result exceeds 4096 characters).
  - `interface CallSample { durationMs: number; usage: Partial<Record<TokenField, number>> }`.
  - `interface CallMeter { observe(chunk: unknown): void; finish(): CallSample }` — both methods are total (never throw); `finish` is idempotent and returns the same sample after the first call; `observe` after `finish` is ignored.
  - `interface MetricsAccumulator { snapshot(): Metrics; recordReviewJob(): void; beginReviewCall(): CallMeter; recordReviewOutcome(status: string): void; recordExplainCached(): void; beginExplainCall(): CallMeter; recordExplainOutcome(outcome: ExplainOutcome): void; recordNoteShown(): void; recordReaction(resolution: 'thanks' | 'added_to_chat' | 'knew_it' | 'dismissed'): void; recordAutoClosed(): void; serialized(): string }`.
  - `interface MetricsAccumulatorOptions { now?: () => number; monotonicNow?: () => number; onChange?: (blob: string) => void }`. Defaults: `Date.now` for `now`, `() => performance.now()` for `monotonicNow`.
  - `function createMetricsAccumulator(seed: string, options?: MetricsAccumulatorOptions): MetricsAccumulator`.
  - Later Task 5 adds `interface LocalMetricsStore` to this file; do not add it now.

**Implementation rules:**
- `parseMetrics`: version 1 only; root must be a plain object; every recognized field present must have the exact shape and an integer value in `0..MAX_METRIC_VALUE`; missing recognized fields default to zero; unknown extra keys are ignored on read. Any wrong type, negative, fractional, non-finite, over-cap value, bad timestamp pair (`since === 0` with `updatedAt > 0`, or non-zero `since` with `updatedAt < since`), malformed or over-cap string, `null`, array, other version, or malformed section invalidates the whole document. Return `emptyMetrics()`; never throw, never partially keep a valid subsection. Accept a complete worst-case document with every value at the cap.
- `serializeMetrics` returns compact JSON (no whitespace) of the supplied document and returns `null` when stringification fails or its result exceeds 4096 characters. Normalization and unknown-key dropping happen in `parseMetrics`, so an accumulator snapshot never carries unknown keys. The worst-case valid document is below 4096 characters; test that boundary.
- Saturating add helper: `min(MAX_METRIC_VALUE, a + b)` for non-negative integers. No stored average, percent, cost, or id.
- Accumulator state comes only from `parseMetrics(seed)`. A pristine blob keeps `since = updatedAt = 0`. The first recorded event sets `since` (if zero) and `updatedAt` to the wall-clock time; later events set `updatedAt` to the later of the current value and the clock reading. Every mutation that records an event (including a meter start and meter finish) updates timestamps. Reads (`snapshot()`, `serialized()`, `parseMetrics()`) write nothing and never call `onChange`.
- `recordReviewOutcome(status)` maps an unknown string to `'other'` and never stores the raw string. Validation that `recordExplainOutcome` only accepts `EXPLAIN_OUTCOMES`.
- `beginReviewCall` increments `reviews.calls` once immediately and returns a meter bound to the reviews scope; `beginExplainCall` does the same for `explain.calls`. Meter start is the current monotonic reading. At the first `finish`, add `Math.round(elapsed)` to that scope's `timeMs.totalMs` with saturation and increment `measuredCalls` once; for each token field seen valid at least once, add its last valid value to `sum` (saturating) and increment `reported` once. Duration never goes below zero.
- Usage observation: accept any chunk value; only `chunk !== null && typeof chunk === 'object' && chunk.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object'` is a usage chunk. For each of the six fields, a value is valid only when it is a finite non-negative integer not above the cap; invalid or absent fields are ignored individually; the last valid value wins and chunk values are never added together. A supplied zero is valid and counts as reported. A call without valid usage changes no token counter; missing usage is not zero.
- `onChange(blob)` fires after every mutation that produced a serialized blob, with the latest compact blob. Swallow a listener exception. A clock or listener failure must never throw out of an accumulator method; keep the snapshot a valid v1 document (drop that update if necessary). `serialized()` always returns a valid compact v1 blob, falling back to the last good serialization if a new serialization fails.

- [ ] **Step 1: Write the failing pure tests**

Create `test/metrics.test.js` importing from `../lib/metrics.js`. Include these cases with explicit assertions:
1. `emptyMetrics()` has `version: 1`, all documented keys, all six note counters, sixteen review outcomes, four Explain outcomes, six token fields per scope, and `since/updatedAt 0`.
2. A valid complete document round-trips through `serializeMetrics(parseMetrics(json))`. Missing recognized fields default to zero; unknown extra keys are ignored on read and absent from the next serialization. A complete document with every value at `MAX_METRIC_VALUE` parses and serializes to at most 4096 characters.
3. Every invalid class yields `deepEqual(result, emptyMetrics())` and does not throw: wrong version (2 or missing), malformed JSON, empty string, string over 4096 characters, `null`, array, number, wrong type in a counter, negative, fractional, `NaN`/`Infinity`, over-cap value, invalid timestamp pairs, wrong outcome/section shape, and a valid section next to an invalid section (no partial salvage).
4. Addition saturates at the cap for counts, token sums, and milliseconds.
5. `serializeMetrics` returns `null` when the string exceeds 4096 characters (construct an oversized object from a parsed snapshot by assigning an oversized string to a known field through a JS cast in the test). It returns a string for the worst-case valid document.
6. A review call increments `reviews.calls` at `beginReviewCall`; Explain increments `explain.calls` at `beginExplainCall`; no other counter changes. The first event sets `since` and `updatedAt`; a later event at a later wall time advances only `updatedAt`. A pristine accumulator returns a zero blob and never calls `onChange`.
7. One call observes several usage chunks: the last valid value per field wins and chunks are not added. A valid zero counts as reported; `null`, `undefined`, negative, fractional, `NaN`, `Infinity`, string, and over-cap values are ignored per field. No valid usage leaves all `reported` counts unchanged while the call and time still count.
8. `finish()` is idempotent; a second `finish()` returns the same sample; `observe()` and a second `finish()` after settlement change nothing. Late usage does not add tokens or time. With injected monotonic clock readings the rounded duration is added once and `measuredCalls` increments once. Saturation applies through the accumulator too.
9. `snapshot()` returns a detached copy: mutating it does not change the accumulator. `serialized()` equals `serializeMetrics(snapshot())`. `onChange` receives that blob after each mutation. A throwing clock or throwing `onChange` does not escape an accumulator method, and the snapshot stays parseable as v1.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `node --test test/metrics.test.js`
Expected: failure because `../lib/metrics.js` does not exist yet.

- [ ] **Step 3: Implement `src/metrics.ts` and wire the module**

Implement the exported types, constants, parser, serializer, saturating helpers, accumulator, and call meter. Use one internal implementation for both scopes; no React, DSH, fs, process, or network import. Update `package.json` `check:js` to check `lib/metrics.js`, and add `'lib/metrics.js'` to `SHIPPED` in `test/invariant.test.js`. Do not add it to `package.json` `files` (the whole `lib` directory is already shipped). Do not add a package export.

- [ ] **Step 4: Build and confirm the tests pass**

Run: `npm run build`
Expected: exit 0 and `lib/metrics.js` exists.

Run: `node --test test/metrics.test.js test/invariant.test.js`
Expected: exit 0. `lib/metrics.js` passes the human-only invariant scan.

---

### Task 2: Review call metering in `attemptOnce`

**Files:**
- Modify: `src/runtime.ts` (`RuntimeOptions` near 110-124; `attemptOnce` 478-564)
- Create: `test/metrics-runtime.test.js`
- Build output: `lib/runtime.js` (generated only)

**Interfaces:**
- Consumes: `CallMeter` from `./metrics.js`.
- Produces: `RuntimeOptions.beginCall?: () => CallMeter`. When present, `attemptOnce` calls it once immediately before each `streamFn(...)` invocation (`src/runtime.ts:495`), after the request options object has been built. The callback both starts the clock and increments the scope's call counter (Task 3 supplies `() => metrics.beginReviewCall()`). `createRuntime` accepts the option and carries it into its retry attempts; each retry gets a fresh call.
- No change to `RuntimeOutcome`, retry policy, deadlines, queue behavior, or reply-cap logic.

**Implementation rules:**
- Call `beginCall` only after the earlier no-invocation returns at `src/runtime.ts:479, 481, 491`. If `beginCall` is absent or throws, continue unmetered; do not break the stream. Call `observe(chunk)` on every chunk object the loop reads, before the existing `text-delta` and `finish` handling, never adding a read past the point where the existing loop breaks. Do not change how chunks are interpreted or closed.
- Finalize exactly once at the attempt's settlement boundary for every path after the invocation: normal finish/stream end, a synchronous throw from `streamFn`, invalid iterable or iterator, a thrown iteration step, abort, deadline/dispose winner of `withDeadline`, and reply-cap close. Use a single `try/finally` around the post-invocation body that finishes the meter, plus containment for meter calls, so a timeout race finalizes when `attemptOnce` settles rather than when the abandoned consume promise later ends. The meter itself is idempotent; after finalization ignore late usage and late iteration.
- An attempt that never invoked the stream gets no call and no time sample.

- [ ] **Step 1: Write the failing runtime tests**

Create `test/metrics-runtime.test.js` using `createRuntime` from `../lib/runtime.js` and a real accumulator from `../lib/metrics.js` with an injected monotonic clock. The `beginCall` option returns `accumulator.beginReviewCall()`. Cover:
1. For a normal stream, `beginCall` runs only when the stream is invoked; `reviews.calls` is 1, the sample adds the rounded elapsed milliseconds, `measuredCalls` is 1, and valid usage from the stream is added.
2. A synchronous throw from `getStream`'s returned stream function still counts one call and one measured sample, and the existing failure outcome is unchanged.
3. A non-iterable return and a throwing iterator constructor each count one call/time sample; the existing result is unchanged.
4. A stream that throws or emits a failing `finish` after a valid usage chunk keeps that usage and counts one call.
5. A never-ending stream that hits the call deadline produces one sample when `attemptOnce` returns; a late usage chunk or late continuation after that adds neither usage nor time.
6. A reply cut at the reply cap closes as before and does not read a following usage chunk.
7. A transient failure followed by retry produces two calls and two time samples; `reviews.calls` exceeds the number of jobs is allowed.
8. The no-invocation paths (for example no stream available, a null discovery result, and a pre-invocation gate) call `beginCall` zero times and record no time.
9. A `beginCall` that throws does not break the stream; the stream still completes with its previous outcome.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/metrics-runtime.test.js`
Expected: failure because the option is not implemented (or no call is recorded).

- [ ] **Step 3: Implement the option and metering**

Add the optional field to `RuntimeOptions`, thread it through `createRuntime` to `attemptOnce`, and place begin/observe/finalize exactly at the invocation, chunk read, and settlement boundaries above. Keep all existing branches and error messages unchanged. Do not import metrics into runtime beyond a type import.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/metrics-runtime.test.js test/runtime.test.js`
Expected: exit 0; new cases pass and existing runtime behavior stays green.

---

### Task 3: Engine review outcome, note, and reaction counts

**Files:**
- Modify: `src/core.ts` (`EngineOptions` 381-394; `createEngine` near 1691; `deliverNote` 1812-1860; `makeRuntime` 2053-2083; auto-close 2296-2304; review job 2340-2414; `resolve` 2482-2508; returned object 2927-2952; `type Engine` 2956)
- Create: `test/metrics-capture.test.js`
- Build output: `lib/core.js` (generated only)

**Interfaces:**
- Consumes: `MetricsAccumulator` and `createMetricsAccumulator` from `./metrics.js`; `RuntimeOptions.beginCall` from Task 2.
- Produces: `EngineOptions.localMetrics?: string` (the raw initial stored text; Task 5 supplies it from the row); `EngineOptions.monotonicNow?: () => number` (test seam for call timing; default `() => performance.now()`); `Engine.localMetricsSnapshot(): string` returning the accumulator's compact v1 document. `createEngine` creates exactly one accumulator, independent of session state, after options are available and before any runtime can be made. It seeds only from `options.localMetrics ?? ''`. `makeRuntime` passes `beginCall: () => metrics.beginReviewCall()` to `createRuntime`.
- `recordReviewJob()`, `recordReviewOutcome(status)`, `recordNoteShown()`, `recordReaction(resolution)`, `recordAutoClosed()` are called only from the counting points below; no new engine options or route payloads yet.

**Implementation rules:**
- Call `metrics.recordReviewJob()` once right after `state.reviewStarts += 1` at `src/core.ts:2352`. Gates that return earlier at 2306-2317 count nothing.
- In `observe`, record outcome counts from the raw terminal `outcome.status` exactly once per settled job: immediately after `await runtime.enqueue(...)` resolves (2387), call `recordReviewOutcome(outcome.status)` before the `noted` branch and before `mapRuntimeOutcome`. Do not record the mapped value. The two route-time `recordOutcome('unroutable')` returns (2381 and 2383) each record one `'unroutable'` outcome. The catch at 2403-2407 records one `'error'` outcome there; do not wrap `runtime.enqueue` in another catch that also records. Leave `mapRuntimeOutcome`, `recordRecentCheck`, and `recordOutcome`'s recent-check values untouched. Unknown status strings go to `'other'` through the accumulator. `quota_exhausted` is never recorded as an outcome: the job remains unsettled until its original promise later settles via resume or dispose; the calls and tokens already counted stay.
- Record `notes.shown` by calling `metrics.recordNoteShown()` in `deliverNote` only on the success path just before the `return 'noted'` at 1859 (after the note is stored). Earlier rejection returns do not count shown.
- In `resolve`, after a note is accepted and its `resolved`, `resolution`, and `resolvedAt` fields are set (2489-2491), call `metrics.recordReaction(resolution)` once with that accepted resolution. Invalid arguments, unknown note, and an already resolved note return false before any count. `annotateDismissReason` adds no count. `resolve` is the only reaction counting point.
- In the auto-close loop, after `note.resolution = 'auto_closed'` at 2302, call `metrics.recordAutoClosed()` once for that note. A note already resolved is skipped earlier, so it cannot count twice.
- Wrap metric calls so a metric failure cannot throw into `observe`, `deliverNote`, `resolve`, or the runtime. `forget` and `dispose` must not clear the accumulator. `updateConfig` must not replace it (Task 5 adds persistence; here leave the accumulator untouched by config changes).
- Add `localMetricsSnapshot: () => metrics.serialized()` to the returned engine object (or an equivalent method in its surface). Its return type is a string. Do not expose the mutable accumulator.

- [ ] **Step 1: Write the failing engine capture tests**

Create `test/metrics-capture.test.js` using `createEngine` from `../lib/core.js`, a fake LLM stream, and the existing session-event style of `test/core.test.js`. Read snapshots through `engine.localMetricsSnapshot()` and `parseMetrics`. Cover:
1. A qualifying turn that ends in `'noted'` adds one review job, one call, one `noted` outcome, one shown note. A second ineligible turn or a gate that returns before `reviewStarts` adds no job/call/outcome.
2. Each raw runtime status reaches its own outcome key without mapping through the recent-check value: at minimum `silent`, `empty`, `unparsed`, `filtered`, `duplicate`, `suppressed`, `budget`, `unroutable`, `error`, `aborted`, `halted`, `queue_full`, `disposed`, `dropped`. An unknown status string becomes `other` (no raw text stored).
3. Route discovery timeout/null records a job plus `unroutable` and no call; no available stream function does not add a call; a route-level `observe` exception records one `error`, never two.
4. A retryable stream failure settles one outcome but counts two calls. Two jobs may have more calls than jobs.
5. A quota-paused job leaves its promise unsettled, so jobs exceed the sum of outcomes; calls made before the pause still count. After resume or dispose the job settles once and gets one outcome.
6. `notes.shown` counts `noted` delivery once; `thanks`, `added_to_chat`, `knew_it`, `dismissed` each count only on the first accepted `resolve`; a repeated or invalid `resolve` does not; `annotateDismissReason` does not.
7. An auto-close of a pre-existing note increments `auto_closed` exactly once per note, including when another turn later encounters the same already-resolved note.
8. `forget(sessionId)` and `dispose()` leave the snapshot unchanged. A `localMetrics` seed parsed from a valid stored blob appears in the snapshot after setup; invalid seed appears as the zero document.
9. A throwing metrics clock or accumulator callback does not break the review or resolution path.

Use whatever fake LLM/session harness `test/core.test.js` already uses; do not change production behavior to make a fake easier. Prefer observing through the real engine surface.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/metrics-capture.test.js`
Expected: failure because review counts and `localMetricsSnapshot` are missing.

- [ ] **Step 3: Implement engine accumulator and counting points**

Add the options and engine method, wire `makeRuntime`, and add each counting call listed above. Keep every existing counter, recent-check value, and return value unchanged. Contain metric failures at the boundary.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/metrics-capture.test.js test/core.test.js test/runtime.test.js test/recent-check-diagnostics.test.js`
Expected: exit 0; capture tests pass and prior review/diagnostics behavior stays green.

---

### Task 4: Explain metering and outcome classification

**Files:**
- Modify: `src/core.ts` (`consumeExplanation` 1958-2024; `explain` 2518-2567)
- Create: `test/metrics-explain.test.js`
- Build output: `lib/core.js` (generated only)

**Interfaces:**
- Consumes: `CallMeter` and the engine accumulator from Tasks 1 and 3.
- Produces: local function signature `consumeExplanation(llm: StreamingLlm, route: ReviewerRoute, system: string, message: string, beginCall?: () => CallMeter): Promise<ExplanationOutcome>`. It calls `beginCall` once immediately before `llm.stream(...)` (1979-1987), observes every chunk it reads before its existing text/finish branches, and calls `meter.finish()` at the first `finish()` call (1963-1968). No public engine or route shape changes.
- `engine.explain` passes `() => metrics.beginExplainCall()` and records exactly one `ExplainOutcome` for every call that was made. `explain.cached` and `explain.calls` remain separate counters.

**Implementation rules:**
- Cached branch at 2527-2529 calls `metrics.recordExplainCached()` before returning; it adds no call and no outcome. A caller joining `note.explanationPending` at 2530 adds nothing. A request returning before the model call (`disposed`, `invalid`, `unknown-note`, `unroutable`, `unavailable`, `rate_limited`) adds no call and no outcome.
- `beginExplainCall` runs only inside `consumeExplanation` at the actual stream invocation. A synchronous throw from `llm.stream` counts as a call; a meter/clock failure is contained.
- The outcome vocabulary follows the final classification in `engine.explain`: a parsed and stored explanation is `'ok'`; a timeout is `'timeout'`; a null `parseExplanation` result is `'unparsable'`; every other ended call is `'failed'` (including the consume result currently mapped to the error string `failed`, an invalid stream source, a thrown stream, and an unexpected catch). Record the outcome once, only if a call was made; do not also count from inside `consumeExplanation` or the timeout callback. Structure the try/catch so a `parseExplanation` exception still yields one `'failed'` and never a second outcome.
- At rest, `sum(explain.outcomes) == explain.calls`; `explain.cached` is not included. Do not change existing error strings or cached response shape.

- [ ] **Step 1: Write failing Explain tests**

Create `test/metrics-explain.test.js` using `createEngine` with a fake streaming LLM, the same note fixture approach as `test/explain.test.js`, and `parseMetrics(engine.localMetricsSnapshot())`. Cover:
1. A successful explanation increments `explain.calls` once, `ok` once, adds measured time and usage from the stream; calling again returns the cached explanation and increments only `explain.cached`.
2. A concurrent second caller that joins a pending explanation adds no call, outcome, or cached count; the original request adds exactly one.
3. A timeout while the stream never ends records one call and one `timeout` with one measured sample; a late chunk after that adds no usage/time.
4. A reply that fails explanation parsing records one `unparsable` outcome.
5. A synchronous throw from `llm.stream` counts one call and `failed`; an invalid/iterable stream source and a consume failure end as `failed`; unexpected throw is one outcome.
6. Requests rejected before the model call — `disposed`, `invalid`, `unknown-note`, `unroutable`, `unavailable`, `rate_limited` — increment nothing (no calls, outcomes, or cached).
7. In a mixed sequence, the count of outcomes equals the count of calls, and cached calls are excluded; usage fields and elapsed milliseconds land in the `explain` scope, not the `reviews` scope.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/metrics-explain.test.js`
Expected: failure because Explain counters are absent.

- [ ] **Step 3: Implement Explain metering**

Thread the optional begin callback into `consumeExplanation`, finalize at its first `finish`, observe chunks, and add cached/call/outcome counting in `engine.explain` at the classification points. Keep old responses and errors identical.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/metrics-explain.test.js test/explain.test.js`
Expected: exit 0.

---

### Task 5: Persistence, storage states, row serialization, and config preservation

**Files:**
- Modify: `src/metrics.ts` (add the `LocalMetricsStore` interface only)
- Modify: `src/core.ts` (`EngineOptions`, engine accumulator wiring and persistence state, `ConfigHandlerOptions`, `createConfigHandlers` validate/write path `3576-3755`, `isWritableSettings` unchanged)
- Modify: `src/index.ts` (`Config` `145-168`; raw initial read `283-287`; `apply` `301-320`; `ConfigHandlerOptions.preserveFields` at 441-458; row writer near engine creation; update-checker `persist` 346-364 stays unchanged)
- Create: `test/metrics-persistence.test.js`
- Modify: `test/config.test.js` (config-write hook and preservation cases)
- Modify: `test/plugin.test.js` (apply-level seed/serialization cases using its existing `makeCtx`/`apply` harness, and update existing exact write/patch assertions invalidated by the new metrics writer; see "Existing plugin-test updates")
- Build output: `lib/metrics.js`, `lib/core.js`, `lib/index.js` (generated only)

**Interfaces:**
- Produces in `src/metrics.ts`:
  - `interface LocalMetricsStore { writable(): boolean; write(blob: string): Promise<'saved' | 'unavailable'> | 'saved' | 'unavailable' }`.
- Produces in `src/core.ts`:
  - `EngineOptions.localMetricsStore?: LocalMetricsStore`. The engine creates its coalescing writer only from this injected store; it never imports host settings and never touches files or network itself.
  - `Engine.localMetricsStorageState(): StorageState`. States are runtime-only and are never serialized into the metrics blob.
  - `ConfigHandlerOptions.serializedWrite?: <T>(work: () => Promise<T>) => Promise<T>`. When absent, config handlers perform the write directly as today. When supplied, the whole preserve-fields-read + settings-write closure runs inside it.
- Produces in `src/index.ts`: the settings field and the one in-process row writer. No new exported function is required.

**Engine persistence rules:**
- Create the accumulator with `onChange: (blob) => scheduleMetricsWrite(blob)`. Without a store, or when `store.writable()` is false initially, the state is `'unavailable'`; in-memory counting and the snapshot keep working and no write is attempted while it stays unavailable. When a store exists and is writable, initial state is `'saved'` (a write is not implied). Engine creation may call `store.writable()` to choose the initial state; that probe is not a write, and `store.write()` is not called until a metric mutation.
- On a mutation while idle: set state `'pending'`, remember the newest blob, and call `store.write(blob)` once. While that promise is in flight, further mutations only update the newest pending blob and keep `'pending'`; when the write succeeds (`'saved'`) write that newest blob once more if it differs, never the intermediate blobs. If the store returns `'unavailable'`, state becomes `'unavailable'` and no automatic retry occurs; a later mutation may retry if the store becomes writable. A thrown synchronous error and a rejected promise are both caught and set state `'unsaved'`; the latest counts stay in memory and the previous persisted blob stays untouched. Do not retry in the background; only the next metric mutation retries an `'unsaved'` write. No timers and no shutdown flush.
- Every settings write is a merge update of the single field `{ localMetrics: blob }` for `ROW_ID = 'double-take'`; never call `replace` for metrics and never write other fields. If the host later disappears, the injected write may report `'unavailable'`; never throw out to review/Explain paths.
- The engine snapshot string is what is persisted and what Task 6's route will parse; never add `storage` to the blob. Config updates through `engine.updateConfig` (including loader/volatile-update) must not reload or reset the accumulator; only initial engine construction seeds it.

**Host wiring rules (src/index.ts):**
- Add the `Config` field exactly: `localMetrics: z.string().max(4096).volatile().default('')` (use an imported constant if desired), beside `topicMemory`, and keep `topicMemory` unchanged. Read `rawLocalMetrics` from the initial raw object before `normalizeConfig()` exactly as `rawTopicMemory` is read at 285-287, and pass `localMetrics: typeof rawLocalMetrics === 'string' ? rawLocalMetrics : undefined` into `createEngine`. Let `normalizeConfig()` drop it from the reviewer config as it already does for `topicMemory`; do not make it a reviewer config field.
- Define one in-process promise-tail row writer in `apply` before `createEngine`, for example `let rowQueue: Promise<unknown> = Promise.resolve()` plus a generic `serializedRowWrite<T>(work: () => Promise<T>): Promise<T>` that chains `work` after the previous task and re-arms itself on both success and failure (a rejection must not poison the queue). It serializes exactly three writers: the existing `topicMemory` `onDurableChange` callback, the new `localMetrics` callback, and config-handler `settings.update`/`settings.replace`. It is not a general settings lock. Route `topicMemory`'s existing `settingsService()?.update?.(ROW_ID, { topicMemory: blob })` through this queue, keeping its current quiet catch and memory-authoritative behavior. Keep the update checker's `persist` at 349-364 outside this queue and otherwise unchanged.
- Pass `localMetricsStore` to `createEngine`: `writable()` is true only when `settingsService()` exists and `typeof settings.update === 'function'`; `write(blob)` runs inside `serializedRowWrite`, rechecks the service, returns `'unavailable'` when its `update` is missing, otherwise awaits `settings.update(ROW_ID, { localMetrics: blob })` and returns `'saved'`. A rejected/throwing update rejects this closure so the engine reports `'unsaved'`; a read-only host is discovered only on that failure. Never use `replace` here and never write another field.
- Extend `preserveFields` in `apply` with `localMetrics: engine.localMetricsSnapshot()` beside the existing `...update.state`, `recentCheckDiagnostics`, and `topicMemory`. Pass `serializedWrite: serializedRowWrite` into `createConfigHandlers`.

**Config handler rules (src/core.ts):**
- Validation must stop taking the `preserveFields` snapshot. Keep all existing validation, error strings, route checks, and deadlines. Return only the validated mode and request fields (and provider/model for pinned).
- In the POST success path, build a write closure: call `readPreservedFields(preserveFields)` inside it, then compose the final patch — automatic: `{ ...preserved, ...fields }`; pinned: `{ ...preserved, provider, model, ...fields }` (request fields win, as now) — then `settings.replace(rowId, patch)` for automatic or `settings.update(rowId, patch)` for pinned and return the patch. If `serializedWrite` is supplied run `await serializedWrite(write)`, else `await write()`. On a throw/rejection return the existing `409 { ok: false, error: 'read-only' }` and do not call `engine.updateConfig`. On success call `engine.updateConfig(patch)` with the same patch and return the existing success payload. Do not change any other config behavior.
- This places `preserveFields()` inside the queue slot. A metric mutation that lands while a config write waits for the slot must appear in that config patch or be flushed by the next queued metrics write; either way it must not roll back. Because `updateConfig` does not reload metrics (above), a metrics flush after a config snapshot cannot be overwritten by the old blob in the patch.
- The update-checker persistence path stays outside the row writer and unchanged.

**Existing plugin-test updates (required):**
- Do not weaken existing exact-write assertions; adapt them to the two writers. At `test/plugin.test.js:1111-1124` the pinned config `update` patch is compared with a literal object; add `localMetrics` with the exact current serialized blob (the zero version-1 snapshot at that point), because `preserveFields` now includes it.
- At `test/plugin.test.js:1326-1331`, three delivered notes still produce exactly three topic-memory merges, while the metrics writer may add separate `{ localMetrics }` merges. Filter captured updates to those whose only key is `topicMemory`; assert exactly three, each with `Object.keys(patch)` equal to `['topicMemory']`, and use the last topic-only patch's `topicMemory` as `durableBlob`. Clear the captured array at the existing point (`:1332`).
- The automatic replace assertion at `test/plugin.test.js:1366-1379` compares the full patch/section. Include the exact latest `localMetrics` blob alongside the unchanged `topicMemory` and other preserved fields, and keep the strict deepEqual.
- At `test/plugin.test.js:1446-1467`, after delivery and after `knew_it`, assert exactly one and two topic-memory merges respectively using that same topic-only filter and `Object.keys(patch) === ['topicMemory']`. Do not use raw `writes.length`: metrics-only writes are separate. Do not allow other keys inside a topic-memory patch.
- Grep `test/plugin.test.js` for other exact write counts, key lists, or exact `update`/`replace` payloads affected by the new metrics writer; update them with the same intent and leave unrelated assertions alone.

- [ ] **Step 1: Write the failing persistence tests**

Create `test/metrics-persistence.test.js` plus focused additions in `test/config.test.js` and `test/plugin.test.js`. Use a controllable fake `LocalMetricsStore` with deferred promises and a fake clock; use the existing `makeCtx` harness for `apply`-level cases. Cover:
1. `Config` has `localMetrics` defaulting to `''`, marked volatile, and rejects a string over 4096 characters; `topicMemory` behavior is unchanged. Engine seeded with a valid blob exposes it through `localMetricsSnapshot()`; invalid seed gives the zero v1 document; construction performs no write.
2. A store that is missing or reports `writable() === false` gives `'unavailable'`; mutations still update memory, and no `write` call happens. An initial writable store gives `'saved'`; after a mutation state is `'pending'` until its write resolves `'saved'`.
3. Coalescing: start one write, perform several more mutations before it resolves; no second write is started early; after the first resolves exactly one more write carries the newest blob (no intermediate blobs); the state ends `'saved'`. No timer-based writes happen.
4. A synchronous throw and a rejected promise from `write` both set `'unsaved'`, keep the new counts in memory and the prior persisted blob; the next mutation retries; with no further mutation no retry happens. A `'unavailable'` result sets that state. Writes contain only `{ localMetrics: blob }`; never `replace`, never other keys.
5. Apply-level: `apply(ctx, { ... , localMetrics: storedBlob })` seeds the engine from the raw pre-normalization value; the first metric-triggering event writes a merge with the updated blob; `replace` is never called for metrics. Invalid stored text starts empty and a later event writes a fresh valid blob.
6. Config preservation: automatic `replace` and pinned `update` patches both include the latest `localMetrics` and `topicMemory`; a metrics mutation that arrives while a config write waits for the `serializedWrite` slot is visible to `preserveFields()` evaluated inside the slot; a metric mutation during an in-flight `replace` is written by the next queued metrics update; the engine snapshot still contains the mutation after `updateConfig`.
7. Queue order/failure: `topicMemory`, `localMetrics`, and config writes execute one at a time in submission order; a rejected config write still returns the old error and leaves the engine config untouched; the following queued write still runs. The config handler's direct-write path without `serializedWrite` behaves as before.
8. Read-only host: `update` throws or rejects -> engine state `'unsaved'`, no unhandled rejection, later metric mutations retry. Missing settings/update -> `'unavailable'` with no throw. `updateChecker`'s path is not routed through the row writer (inspect/assert its call remains direct and unchanged).
9. Metric store failure or throwing clock never breaks a review/Explain call.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/metrics-persistence.test.js`
Expected: failure because the field, store option, serialization hook, and states do not exist yet.

- [ ] **Step 3: Implement engine scheduling, config hook, and host wiring**

Add the types and scheduling in `core.ts` and `metrics.ts`, refactor the config write closure, then wire `src/index.ts`: schema field, raw read, accumulator store, row writer for the three writers, `preserveFields` addition, `serializedWrite`. Do not alter the update checker's `persist`, other config semantics, or the topic memory format. No flush on dispose.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/metrics-persistence.test.js test/config.test.js test/plugin.test.js`
Expected: exit 0; existing config/plugin tests plus new ordering cases pass.

---

### Task 6: Read-only metrics route and self-check capability

**Files:**
- Modify: `src/core.ts` (`createFetchHandlers` 3293-3422 and its returned object at 3421)
- Modify: `src/self-check.ts` (`ROUTE_CAPABILITIES` 41-51; `buildCapabilities` 185-196)
- Modify: `src/index.ts` (`routeHandlers` 465-478)
- Create: `test/metrics-route.test.js`
- Modify: `test/self-check.test.js` (`EXPECTED_ROUTES` 17-27; capability-key/flag assertions near 92-100; route samples/count if any)
- Modify: `test/rename-acceptance.test.js` only the expected route path array at 59-71 to include `'/api/dsh-double-take/metrics'` at the end
- Build output: `lib/core.js`, `lib/self-check.js`, `lib/index.js` (generated only)

**Interfaces:**
- Consumes: `parseMetrics`, `Engine.localMetricsSnapshot(): string`, `Engine.localMetricsStorageState(): StorageState`.
- Produces: `createFetchHandlers(engine)` returns a new `metrics(request: Request): Promise<Response>` alongside the existing six handlers. Route: `GET/HEAD /api/dsh-double-take/metrics`, client-relative `api/dsh-double-take/metrics`, no `sessionId` and no query input. Response exactly `{ ok: true, metrics: <full v1 object>, storage: { state: <StorageState> } }` in every storage state and for a corrupt stored blob. Uses the existing `jsonResponse(200, payload, request.method === 'HEAD')` for bodyless HEAD; other methods return the existing 405 via `methodNotAllowed('GET, HEAD')`; keep the internal-error quiet wrapper. Never writes settings, files, or metrics; read does not count.
- `ROUTE_CAPABILITIES` gets one last frozen entry `{ name: 'metrics', path: '/api/dsh-double-take/metrics', methods: ['GET', 'HEAD'], requestBody: 'buffered' }`. The self-check capability object gains `localMetrics: typeof map.metrics === 'function'` (type `boolean`) after the existing flags. `routeHandlers.metrics` is registered from the fetch handlers in `apply` so the registration loop and self-check see the same handler. Route view lists 10 routes in the same table order. Healthy still requires every route plus the existing configured/running conditions. Do not add an auth flag, another server, or a path allowlist.

- [ ] **Step 1: Write the failing route tests**

Create `test/metrics-route.test.js` (use `createEngine` + `createFetchHandlers` with a seeded `localMetrics` and a fake `LocalMetricsStore`; inspect real `Response` objects) and update `test/self-check.test.js`. Cover:
1. `GET` returns 200 `{ ok: true, metrics, storage: { state } }` with a full v1 `metrics` object, no extra top-level properties, and the current engine snapshot. `HEAD` returns 200 with no body. `POST`, `PUT`, and `DELETE` return 405 with the existing allow header/body shape. No session id is required or read.
2. The route returns 200 with the in-memory metrics in all four storage states (`saved`, `pending`, `unsaved`, `unavailable`); repeat reads do not write, do not change `storage.state`, and do not increment counts.
3. A corrupt/future/oversized stored value in the engine returns the zero v1 document and 200, never an error.
4. `ROUTE_CAPABILITIES` has exactly ten entries in order ending with `metrics` with methods `['GET','HEAD']` and `requestBody 'buffered'`; route capability view reports it registered when the handler exists and not registered when absent.
5. A self-check payload with all ten handlers has `routes.length === 10` including registered `metrics`, `capabilities.localMetrics === true`, and healthy when the existing conditions hold. With the metrics handler absent `localMetrics === false` and healthy is false because a route is missing. `healthy` still requires every route. Existing self-check keys/values stay otherwise unchanged.
6. Applying the plugin registers `/api/dsh-double-take/metrics` through the connection Fetch carrier and the self-check route from the same handler map.

Update `test/self-check.test.js`'s `EXPECTED_ROUTES` and capability-key assertion. Update the expected route path array in `test/rename-acceptance.test.js`. At this point its client-includes-every-route assertion is intentionally red because `METRICS_URL` arrives in Task 7; note that in the task handoff.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/metrics-route.test.js`
Expected: failure because the handler, route entry, and capability are missing.

- [ ] **Step 3: Implement the route and capability**

Add the handler to `createFetchHandlers`, the route table entry at the end, the capability boolean, and `routeHandlers.metrics` in `apply`. Use the engine's existing snapshot string through `parseMetrics` for the payload; do not expose mutable internals. Keep every other route unchanged.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/metrics-route.test.js test/self-check.test.js test/plugin.test.js`
Expected: the executed suites exit 0. Separately, `test/rename-acceptance.test.js` remains red on its client-includes-every-route assertion until Task 7 adds `METRICS_URL`; do not run it as part of this step's pass criterion and do not weaken that assertion.

---

### Task 7: Local metrics settings fieldset

**Files:**
- Modify: `src/client.ts` (URL constants near 37-44; `YouShouldKnowSettings` state near 2134-2209; returned JSX near 2394 and the existing Diagnostics fieldset 2586-2612)
- Modify: `test/client-ui.test.js` (append Local metrics tests to the existing deterministic React/VM harness)
- Build output: `lib/client.js` (generated only)

**Interfaces:**
- Consumes: the read-only fetch response shape from Task 6: `{ ok: true, metrics: Metrics, storage: { state: StorageState } }`; `Metrics` is a client-side structural type/validation only, not a runtime import from `metrics.ts`.
- Produces: `const METRICS_URL = 'api/dsh-double-take/metrics'` beside the other document-relative URL constants; one `Local metrics` fieldset inside the existing settings component and no new slot/module. `Show metrics` / `Hide metrics` button with `aria-expanded` and an `aria-controls`-linked result region. Local component state covers open, loading, data, and error; a request guard (generation counter or equivalent) ignores stale responses after close/reopen/unmount. Fetch uses `METRICS_URL` with `{ cache: 'no-store' }`. No new exported function is required; export only if testability demands it through the existing client bundle convention.

**Render and behavior rules (exact labels from spec section 8):**
- Closed by default. No fetch on mount and no polling/interval; only clicking `Show metrics` opens and fetches. While loading show a short English loading text. Reopening fetches again. Closing hides the content and invalidates the in-flight response. A network or HTTP failure shows a short English error; the button remains usable. Never show raw error text.
- The button and fieldset must stay enabled/usable when the config form is read-only/disabled (`disabled` is `writable !== true`), the config is disabled, a save failed, or `storage.state` is `unavailable`. Do not route it through the settings form's `disabled` or `save` code.
- Empty state: exact text `No metrics recorded yet.` Otherwise show `Recorded since <ISO UTC>` and `Last change <ISO UTC>`. Format timestamps as ISO UTC; format numbers with `Intl.NumberFormat('en-US')`. Display rounding only; stored values remain integers.
- Groups: **Reviews** (`jobs`, `calls`, each non-zero outcome count, or `No outcomes yet.` when none; show `Not settled: N` only when `jobs > sum(outcomes)` with an explanation that this is in-flight, quota-paused, or forgotten work, not a failure); **Explain** (`calls`, `cached`, each non-zero outcome or `No outcomes yet.`); **Notes and reactions** (all six counters: shown, Thanks, Added to chat, Knew it, Dismissed, auto-closed; the exact heading `Acted on (Thanks + Added to chat)` with count and rate `(thanks + added_to_chat) / shown`, exact line `A reaction proxy, not a measured saving.`; when shown is 0 show `Not available` for the rate, never NaN/Infinity/0%); **Tokens** (Reviews and Explain separately; all six categories per scope with sum, `reported in R of C calls` where C is reviews.calls or explain.calls; average `sum / reported` only when R > 0; when R is 0 show `not reported by the provider`; a saturated sum displays with `+` and omits its average; no combined category sum); **Provider stream time** (Reviews and Explain separately: total ms or readable ms/s value, measured call count, mean when measuredCalls > 0; state that this is provider stream time and not time saved); **Saving** (exact storage-state strings from the spec: `Saved in this profile on this device.`; `Saving in this profile on this device…`; `Not saved in this profile on this device yet.` plus `The host did not accept the last write. New metrics are kept in memory and retried on the next change.`; `Not saved: host settings are unavailable.` plus `New metrics are kept in memory.`).
- Never show a JSON/export/reset/clear control, a dollar sign, a price, a `saved` token/time number, note text, source path, or raw errors. Zero outcome keys exist in data but only non-zero keys need display. No new client module, slot, page, chart library, or timer.

- [ ] **Step 1: Write the failing client tests**

Add tests to `test/client-ui.test.js` using its existing VM runtime, settings mount helper, and fake fetch (`jsonResponse`). Assert on rendered virtual DOM text/attributes and fetch calls. Cover:
1. Opening the settings card mounts no metrics fetch. Clicking `Show metrics` calls `fetch` once with the document-relative `api/dsh-double-take/metrics` URL and `cache: 'no-store'`; shows loading; after resolution shows the fieldset with `aria-expanded="true"` and the returned data. Clicking `Hide metrics` hides it; reopening fetches again.
2. The empty payload renders `No metrics recorded yet.`; a populated payload renders the exact `Recorded since` and `Last change` ISO UTC lines and every group heading/list from the spec.
3. Reviews shows only non-zero outcome rows; `Not settled: N` appears only when jobs exceed the outcome sum and the explanation says in-flight/quota-paused/forgotten, not failure. Explain shows calls, cached, and non-zero outcomes.
4. Notes shows all six counters, the exact acted-on heading and exact proxy sentence; a shown count of 0 renders `Not available` rather than `0%` or any `NaN`/`Infinity`; thanks + added_to_chat produce the expected rate when shown > 0.
5. Tokens renders all six categories for both scopes with `reported in R of C calls`, means only when R > 0, `not reported by the provider` when R is 0, and a saturated sum with `+` and no average. No combined cross-category total. Provider stream time renders both scopes' total/measured/mean and states stream time is not time saved.
6. Each storage state renders its exact line(s): saved, pending (with the ellipsis character), unsaved with its retry sentence, unavailable with its memory sentence. Changing `storage.state` alone never disables the button.
7. With a read-only host/config (`writable: false`), a failed save, or a 503 config response the Show metrics button remains present, enabled, and fetches successfully; the fieldset does not depend on the form's `disabled` flag.
8. A late response for an earlier open after close/reopen, or after the request guard advances, never replaces the newer open's data or the closed state. A network/HTTP failure renders a short English error without raw detail and the control still toggles/refetches.
9. The rendered fieldset contains no export/reset/JSON control and no dollar sign or saved-value claim.

- [ ] **Step 2: Confirm the tests fail**

Run: `node --test test/client-ui.test.js`
Expected: the new Local metrics tests fail because the fieldset and URL constant are absent; existing client tests stay green.

- [ ] **Step 3: Implement the fieldset and fetch lifecycle**

Add `METRICS_URL`, component state, request guard, open/close fetch handlers, and the renderer beside the Diagnostics fieldset. Use the existing `h = React.createElement` style and inline styles. Keep all existing settings behavior and JSX untouched otherwise. Use only English strings.

- [ ] **Step 4: Build and confirm**

Run: `npm run build` then `node --test test/client-ui.test.js test/rename-acceptance.test.js test/client.test.js test/client-hooks.test.js`
Expected: exit 0; the previously pending `rename-acceptance` route/client assertion is now green.

---

### Task 8: Version 0.9.0 and English documentation changes

**Files:**
- Modify: `package.json` (version `0.9.0` only)
- Modify: `src/index.ts` (`PLUGIN_VERSION` near line 129 -> `'0.9.0'`)
- Rewrite: `README.md` (299 lines -> about 120; target acceptance 110-130 lines)
- Modify: `docs/reference.md` (new Local metrics and Web UI details sections; status/self-check samples; config fields; limitations; test coverage; English-language exception)
- Modify: `test/release-consistency.test.js` (`CURRENT`/'0.9.0', `PREVIOUS`/'0.8.0', comments; README self-check sample no longer expected; translation reads added in Task 9)
- Modify: `test/rename-acceptance.test.js` (version-neutral `MIGRATION_HEADING = '### Upgrade from You Should Know (manual migration)'`; version 0.9.0 mirrors in reference; migration fragments; keep all non-migration checks)
- Modify: `test/plugin.test.js` (self-check version pins `399-401` -> 0.9.0; any route/capability assertions needing the added capability)
- Modify: `test/self-check.test.js` (any remaining version/route/capability fixture expectations; if already done in Task 6, leave)
- Modify: `test/update-route.test.js` (manifest version pin near 257 -> 0.9.0)
- Modify: `test/invariant.test.js` (manifest version `192` -> 0.9.0)
- Build output: `lib/index.js` (generated only; `lib/metrics.js` already exists from earlier tasks)

**Interfaces:**
- Consumes: all shipped behavior and tests from Tasks 1-7.
- Produces: version `0.9.0` in `package.json`, `PLUGIN_VERSION`, README status, and the reference self-check sample; final English docs only. No code API changes. (This task adds no translations; Task 9 inserts the switcher line into this README.)

**README rewrite rules (final English, about 120 lines):**
- Keep the product name `Double Take`; state the release line with `Version` followed by the `0.9.0` value in inline code and MIT in the opening. Two-sentence pitch, link to docs/reference.md. Include the human-only invariant and name `test/invariant.test.js`; mention the read-only metrics route (`/api/dsh-double-take/metrics`) and link `#local-metrics` and `#status-and-self-check-routes`.
- Sections, in order: title and opening; **What it does**; **The human-only invariant**; **Install from GitHub** (exactly one shell block with `dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.9.0`; mention a pinned ref keeps attribution, Desktop Add plugin accepts the same address, automatic DeepSeek discovery, restart/HMR; link `#install-attribution-and-route-discovery`); **Configure** (one row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml` with the YAML keys `provider`, `model`, `minDeltaChars`, `cooldownTurns`, `maxReviewerCallsPerHour`; defaults automatic; both keys pin exactly; one pins half; empty string disables; a patch replaces the whole row config so restate kept keys; live route only; link `#reviewer-config-fields`); **Upgrade from You Should Know (manual migration)** with heading `### Upgrade from You Should Know (manual migration)` (version-neutral; keep the warning to remove the old package before installing, the note that `OWNER_KEY` does not recognize the old plugin and both reviewers can run at once, the remove command `dsh plugin --profile <profile> remove dsh-you-should-know`, both rename lines, keep the whole `config` block including `topicMemory`, do not add a new row, restart/reload fragments; replace the pinned add command with a pointer to the current Install command above; no literal previous-version add address); **Using Double Take** (Add to chat is a never-sent draft; Dismiss, Knew it, Thanks, Explain; History; Critical only; settings card including Local metrics; session-header route/pending count/override/resume; empty slot; links `#web-ui-details`, `#adaptive-cadence`, `#update-checker`); **Local metrics and privacy** (local-only storage in this plugin's row in this profile on this device, not device-wide; aggregates counts/tokens/time/notes/reactions; durable `localMetrics` and `topicMemory`; notes/dismissals/Explain/history reset with the session; no note text/source path/excerpt/prompt/conversation stored; no telemetry; no saved-token/time claim; npm downloads/GitHub counters are not installs; reviewer receives only a bounded excerpt and evidence capsule, no system prompt/project instructions/tool definitions/attachments; notes never enter the transcript; browser-session auth; link `#local-metrics` and `#limitations`); **Limitations**; **Development** (source under `src/`, committed compiled `lib/`, `npm run build`; shell block with `npm run check`, `npm test`, `npm run smoke:local`; link `#test-coverage`); **Documentation** (links `./docs/reference.md`, its `#local-metrics` and `#status-and-self-check-routes` anchors, `./docs/upstream/README.md`); **Related work** (contrast with omdsh-dev/dsh-advisor); **License** (MIT, link `./LICENSE`); **Repository rules** (link `./AGENTS.md`, say English-only for repository prose).
- **Required `What it does` content:** name the qualifying turn, quiet silence, one reviewer call, no tools, and the five modes `Relaxed`, `Balanced` (default), `Strict`, `Paranoid`, and `Custom`; state that `Relaxed` is critical-only and `Custom` uses a custom prompt. Link `#gates`, `#modes-and-prompts`, and `#verdict-contract`.
- **Required `The human-only invariant` content:** no steer, inject, follow-up, inbox, wake-up, or session-log write; no primary-context change. Notes live in host memory, and only the browser reads notes and local metrics over authenticated `/api/dsh-double-take/*` routes. Name the new `metrics` route, link `#local-metrics` and `#status-and-self-check-routes`, and name `test/invariant.test.js`.
- **Required `Limitations` bullets:** notes, dismissals, Explain, and history are in memory; only `topicMemory` and `localMetrics` survive restart; polling is not push; no CLI or headless delivery; a model note is not a verified fact; the session cookie is the access boundary, so keep the server on loopback; UI and public text are English-only while documentation is translated. Link `#limitations`.
- **Required `Repository rules` section:** link `./AGENTS.md`; use the words `English-only`; state that the owner permits the three translated README files as the only non-English repository prose.
- Cut the long strictness-mode/verdict essay, detailed Web UI/update/failure/operational-verification texts, and offline note-voice section from README. Do not lose a fact: move outstanding facts into `docs/reference.md` (below). Remove the self-check JSON sample and status fetch snippet from README; reference owns them. The README must contain no "you-should-know" outside the migration section, no non-Latin prose, and no `0.8.0` literal. Keep `./AGENTS.md` link and the words `English-only` (repository-language test). Do NOT add the language switcher in this task; Task 9 adds it identically to all four READMEs.

**Reference rules:**
- Add `## Local metrics` (anchor `#local-metrics`): purpose and profile/row scope; the complete version-1 schema and vocabulary (reviews outcomes, Explain outcomes, notes counters); honest derived values (acted-on proxy heading and caveat, reported counts and averages, time meaning, not settled); bounds and corrupt-input rules (`4096` chars, cap value, saturation, all-or-nothing reset, reads are pure); capture semantics for reviews, Explain, notes/reactions (the counting points above, raw status, quota unsettled, no double count); shared call meter behavior (usage tuple, missing fields unknown, last valid per call, no chunk summing, settlement and late data); persistence and four storage states (`saved`/`pending`/`unsaved`/`unavailable`; merge-only writes, coalescing, no timer, no shutdown flush, read-only discovered on failure, queue rules); route `GET/HEAD /api/dsh-double-take/metrics` with response shape and no session/query/auth change; no reset/export/install count; and the docs-only install-counter procedure: a maintainer may consult the public npm download point for `dsh-double-take` only if the package is actually published and returns data, and the public GitHub repository counters for `PipaGs/dsh-double-take` when available. State availability and URLs are unverified; omit unavailable data; a recorded snapshot must name source, retrieval date, and caveats — npm downloads are package fetches, not users or successful installs; CI, mirrors, and repeated installs inflate them; GitHub stars, forks, and release asset downloads do not count clones and are not installs; never present any as installs. No script, no dynamic network call.
- Add `## Web UI details` (anchor `#web-ui-details`) holding facts cut from README: the empty slot shows no note/history/banner; the composer-adjacent stack keeps the bounded oldest-first newest-near-composer view (up to 12 notes per session); Critical only filters with a hidden-count and a `Show all` reveal; digest cards group by exact `source.path`; delivery-time provenance/snapshot; Add to chat writes a draft and never sends; about one in five dismissals show reason chips; 7-second polling only while the tab is visible, paused hidden, no push; the settings-card and session-header surfaces. Preserve accurately any other removed facts that are not already in reference (strictness modes, verdict details, update checking are already documented; check before writing). Keep all existing anchors intact.
- Update Status/self-check sample to `0.9.0` (`pluginVersion`, `runtimeVersion`, `installedVersion`, `currentVersion`), 10 routes including a `metrics` entry (`methods: ["GET","HEAD"], registered: true`), capability list adding `localMetrics: true`, and the field table line for `localMetrics`. Update the config fields table with `localMetrics`: raw durable JSON string, max 4096, not a reviewer config key, same row; change the sentence at `docs/reference.md:305` from "`topicMemory` is the only durable feedback state" to both `topicMemory` and `localMetrics` are durable; update the limitations at 345-363: session notes, Explain results, dismissals, and history still reset, while `topicMemory` and `localMetrics` survive; the English-only line now notes the owner-approved three README translations exception. Update test coverage at 365-369 to name the new suites and areas. Do not invent numbers in the install-counter prose (no fetched counts).
- Reference must not contain the lowercase old namespace `you-should-know` (rename-acceptance check); historical sections elsewhere stay untouched. All prose English.

**Tests/version pin changes:**
- `test/release-consistency.test.js`: `CURRENT = '0.9.0'`, `PREVIOUS = '0.8.0'`; comment says README sample removed; the self-check sample list contains only `['docs/reference.md','## Status and self-check routes']`; the stale-version scan still covers `package.json`, `README.md`, `docs/reference.md`, `lib/index.js` and remains green. README install specs must equal `github:PipaGs/dsh-double-take#v0.9.0` (exactly one). README status must contain the word `Version` followed by `0.9.0` in inline code, matching the release test's phrasing. Do not remove the version-step, tag-parse, or pinned-address checks.
- `test/rename-acceptance.test.js`: set `MIGRATION_HEADING = '### Upgrade from You Should Know (manual migration)'`; the version-mirrors test expects `0.9.0` in manifest, `PLUGIN_VERSION`, README status, and all four self-check fields in `docs/reference.md` only; the migration section keeps `remove the old package before installing the new one`, the `OWNER_KEY` sentence, remove command, both rename lines, keep-config/ topicMemory, no-new-row, restart fragment, and replaces the pinned add-command assertion with a version-neutral pointer assertion (for example that the section points to the Install from GitHub command above and contains no `0.8.0`). Keep `readme.includes('*You Should Know*')`, README no lower-case old namespace outside migration, reference none, and every other rename test untouched.
- Update `test/plugin.test.js` (`pluginVersion`, `runtimeVersion`, `installedVersion` 0.9.0), `test/update-route.test.js` manifest pin 0.9.0, `test/invariant.test.js` manifest pin 0.9.0, and any `0.8.0` fixtures in `test/self-check.test.js` that pin the release; keep self-check unit fixtures like `'0.4.1'` if they are arbitrary test inputs and not release mirrors. Grep all tests for `0.8.0` and update only real version mirrors, never historical docs. `test/install-discovery` reads the manifest version already and continues to pass.
- Self-check tests must reflect the new 10-route list and `localMetrics: true` flag (already updated in Task 6; update any remaining capability assertions here). The README no longer has a self-check sample; do not add one back.
- Historical artifacts: do not edit `docs/upstream/**`, `docs/harness-reports/**`, old specs/plans, or past release evidence. No CHANGELOG. No package `files` change for translations. No `exports` change.

- [ ] **Step 1: Write or adjust the failing docs-version tests first**

Apply the test changes above and, before rewriting docs, run the relevant tests to record the failure (README still old version/sample/section shape). For example: `node --test test/release-consistency.test.js test/rename-acceptance.test.js`. Expected: red until the README, reference, and version pins are changed. Do not weaken an assertion to get green; change the test only where the new documented contract (version-neutral migration, reference-only sample, 0.9.0) requires it.
- [ ] **Step 2: Bump versions and rewrite the English docs**

Set `package.json` version and `src/index.ts` `PLUGIN_VERSION` to `0.9.0`. Rewrite `README.md` to the outline (count its lines: target 110-130). Apply all `docs/reference.md` additions and updates. Keep all prose English and historical artifacts untouched. Run `npm run build` for `lib/index.js`.
- [ ] **Step 3: Confirm focused tests and line counts**

Run: `npm test` (or the focused docs tests first). Expected: all suites pass, including release consistency, rename acceptance, repository language, install discovery, invariant. Run `wc -l README.md` expected 110-130. Check `git diff -- docs/upstream docs/harness-reports` shows no changes. Do not add translations yet; Task 9 owns them and will extend the release test to them.

---

### Task 9: Three README translations, AGENTS exception, localization tests

**Files:**
- Modify: `README.md` (insert the switcher line immediately below H1)
- Create: `README.ru.md`, `README.zh-CN.md`, `README.es.md` (full translations of the final English README)
- Modify: `AGENTS.md` (add one English sentence under the English-only rule naming the three README translation files as the owner-permitted exception)
- Create: `test/readme-localization.test.js`
- Modify: `test/release-consistency.test.js` (apply the README install/version scans to the three translation files too; no previous-version literal in them)
- Optionally modify: `test/install-discovery.test.js` (loop its shell-block install-spec scan over all four READMEs if cheap; keep the existing helper and tests)
- Do not modify: `package.json` `files`, `exports`, `test/repository-language.test.js`, `test/invariant.test.js` (translations stay out of English-only scan and package contents)

**Interfaces:**
- Consumes: the final English README from Task 8 (the canonical text), release consistency checks.
- Produces: four README files with the identical ASCII switcher line immediately below H1, in this exact order and labels: `[English](./README.md) | [Russian](./README.ru.md) | [Simplified Chinese](./README.zh-CN.md) | [Spanish](./README.es.md)`. Each translation includes one sentence in its own language saying the English `README.md` is canonical. All four switcher links resolve to existing files.

**Translation rules:**
- Translate every heading and prose claim faithfully; do not add, remove, or soften a fact. Mirror heading levels and order exactly. Fenced code blocks must be byte-identical to the English README, including commands, paths, identifiers, UI labels, and the version string. Link targets stay the same English docs and anchors (for example `./docs/reference.md#local-metrics`); do not translate link URLs or anchors. UI labels/commands stay English and unchanged. No translated reference: `docs/reference.md` stays English.
- Each translation is about the same length as the English README (acceptance 110-150 lines). Prose in Russian, Simplified Chinese, and Spanish respectively. The English README itself remains English-only.
- `AGENTS.md`: add exactly one English sentence naming `README.ru.md`, `README.zh-CN.md`, and `README.es.md` as the owner-permitted translations of `README.md` and the only non-English repository prose; keep all existing English-only rule phrases and historical-addendum rules intact. Do not edit any other AGENTS rule.
- Review step: the English README is canonical. A fresh reviewer (not the translator) compares each translation to the English for added, lost, or changed claims and untranslated requirements; the translator applies fixes. This review is not automated. The test only checks structure. Record the review outcome in the task handoff, not in new docs.
- Translation consistency tests: `test/readme-localization.test.js` checks existence of all four files; the exact switcher line present once immediately after H1 with four markdown links that resolve to existing files; the sequence of heading levels (`#{1,6}`) matches `README.md`; and the list of fenced code block contents (strip fence lines, compare contents byte-for-byte) equals that of `README.md`. Do not compare translated prose sentence-by-sentence, add a line-count assertion, or add translations to the non-English prohibition list. `test/release-consistency.test.js` reads the translation files only for pinned install addresses (`github:PipaGs/dsh-double-take#v0.9.0`, at least one `dsh plugin ... add` per file) and absence of `0.8.0`; keep `README.md` status check on English as before. `repository-language.test.js` is unchanged and must stay green (README links `./AGENTS.md` and says English-only).

- [ ] **Step 1: Add the structural tests first**

Create `test/readme-localization.test.js` with the checks above. Insert the switcher into the English README and create the three translation files with full translated content (do not leave stubs). Extend `test/release-consistency.test.js` and optionally `test/install-discovery.test.js` to read all four READMEs. Add the AGENTS sentence. If the test file is added before the files exist, run it once to confirm the red state (for example: `node --test test/readme-localization.test.js` fails on missing files); then create the files. Do not make a test that passes on missing translations.
- [ ] **Step 2: Translate and align**

Write the Russian, Simplified Chinese, and Spanish translations from the final English README. Verify identical heading sequences and byte-identical fenced blocks programmatically through the new test. Run the independent review pass for each translation and apply its corrections. Confirm each has the canonical-English sentence and all link targets exactly match the English anchors.
- [ ] **Step 3: Confirm translation and docs tests**

Run: `node --test test/readme-localization.test.js test/release-consistency.test.js test/install-discovery.test.js test/repository-language.test.js test/rename-acceptance.test.js`
Expected: exit 0. Run `wc -l README*.md` and record the counts; English 110-130, each translation 110-150. `git diff` shows AGENTS.md added only one sentence; historical docs untouched. No commit.

---

### Task 10: Final gates and acceptance self-review

**Files:** none to edit unless a gate reveals a defect (then fix it in the owning task's scope, rebuild, and rerun affected checks). Do not edit historical docs or weaken tests.

**Interfaces:** consumes every task deliverable. Produces verification evidence only; no record file is added by this plan.

- [ ] **Step 1: Run the complete gate sequence from the worktree**

Run in order:
1. `npm run typecheck` — exit 0, zero diagnostics.
2. `npm run build` — exit 0; `lib/metrics.js` and updated `lib/*.js` are generated.
3. `npm run check:drift` — exit 0; committed lib matches a fresh build byte for byte.
4. `npm test` — exit 0; includes `test/metrics.test.js`, `test/metrics-runtime.test.js`, `test/metrics-capture.test.js`, `test/metrics-explain.test.js`, `test/metrics-persistence.test.js`, `test/metrics-route.test.js`, `test/readme-localization.test.js`, and all existing suites.
5. `npm run check:js` — exit 0 and includes `lib/metrics.js`.
6. `npm run smoke:local` — exit 0; packed install still exports and loads the client envelope.
7. `git diff --check` — exit 0; no whitespace errors.
(`npm run check` runs `typecheck` + `check:drift` + `check:js` — the first, third, and fifth commands above — and must also be green; it does not run `build` or `smoke:local`, so this explicit gate list is authoritative.) Record actual exit codes and output summaries. Do not claim a gate passed without its output. If a gate fails, fix the cause in its owning task and rerun it plus affected gates.

- [ ] **Step 2: Verify the review-focus tests exist and pass**

Confirm each of the five Review Focus classes has its named failing-first tests present and passing: corrupt/oversized stored value (Task 1 parser + Task 6 corrupt route); provider usage/time honesty (Task 2 + Task 4); quota/retry/unknown outcome counts (Task 3); concurrent/failed settings writes and read-only host (Task 5); read-only/disabled/failed-save metrics viewer and honest wording (Task 7). Add no new feature to make a test pass.

- [ ] **Step 3: Self-review spec coverage and invariants**

Check against spec sections:
- Metrics spec §4 invariants: local-only, no telemetry/network, no new dependencies, no reset/export/install counter script, always on; source in `src/*.ts` and generated `lib/*.js` committed; only intended docs changed. §5 schema/capture/vocabulary/timestamps/saturation/corrupt rules; §6 meter/persistence/coalescing/config row queue; §7 route/self-check/10 routes; §8 UI labels/read-only behavior; §9 docs-only install counters; §10 version/docs; §11 A1-A9; §12 gates. Verify A1 A2 A3 A4 A5 A6 A7 A8 A9 each maps to a passing test file or documented test assertion from Tasks 1-9.
- Localization spec §1-7: README 110-130 lines, translations 110-150, exact switcher line, canonical sentence, heading-level order equal, byte-identical code fences, identical links/anchors/commands/version, AGENTS one-sentence exception, structural test only, release consistency over translations, no translation in package `files`, English-only test unchanged, no historical edits, reviewer pass noted, all gates green.
- Check task Interfaces names stayed consistent across Tasks 1-7 (`Metrics`, `CallMeter`, `MetricsAccumulator`, `LocalMetricsStore`, `beginCall`, `localMetricsSnapshot` string, `localMetricsStorageState`, `serializedWrite` generic hook, `METRICS_URL` string). Check no task renamed an existing symbol or changed a prior behavior beyond the stated capture points.
- Check proportion: no reset/export UI, no install counter field/script, no chart library, no new slot/page/module, no new route beyond `metrics`, no new dependency, no changed historical doc, no `CHANGELOG` or lockfile, no commit.

- [ ] **Step 4: Confirm final workspace state and hand off**

Run: `git status --short` and `git diff --stat`. Expected only the intended source, generated lib, tests, README.md, README.ru.md, README.zh-CN.md, README.es.md, docs/reference.md, AGENTS.md, package.json changes plus the two untracked specs and this plan. The work is uncommitted. Report: gate outputs, task-to-acceptance mapping, README/translation line counts, known limitations if any. Do not commit, push, tag, rename, or publish.

---

## Acceptance Summary (to verify, not assumed)

| Area | Must hold | Pinned by |
|---|---|---|
| A1 schema/bounds | v1 only, zero fallback, saturation, serializer cap | `test/metrics.test.js` |
| A2 reviews | admitted jobs, raw outcomes once, retries, quota unsettled, no-stream no call | `test/metrics-capture.test.js`, `test/metrics-runtime.test.js` |
| A3 tokens/latency | both streams, last valid usage, missing unknown, sync throw, timeout, late data, reply cap | `test/metrics.test.js`, `test/metrics-runtime.test.js`, `test/metrics-explain.test.js` |
| A4 Explain | cached/pending/outcomes equality, early returns uncounted | `test/metrics-explain.test.js` |
| A5 notes/reactions | shown once, first valid resolution only, auto-close once, no text/ids | `test/metrics-capture.test.js` |
| A6 persistence | merge-only, coalescing, failure states, serialized row writers, config preservation | `test/metrics-persistence.test.js`, `test/config.test.js`, `test/plugin.test.js` |
| A7 route/self-check | 10 routes, HEAD/405, 4 states, corrupt zero, capability, invariant/check:js | `test/metrics-route.test.js`, `test/self-check.test.js`, `test/invariant.test.js` |
| A8 UI | labels, read-only works, no mount fetch, stale guard, honest proxy wording | `test/client-ui.test.js` |
| A9 versions/docs | 0.9.0 pins, release consistency, reference sample, migration neutral, README cut, translations | `test/release-consistency.test.js`, `test/rename-acceptance.test.js`, `test/readme-localization.test.js`, `test/plugin.test.js`, `test/invariant.test.js` |
| Gates | typecheck, build, drift, test, check:js, smoke:local, diff check | Task 10 actual command output |
