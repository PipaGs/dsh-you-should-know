# YSK Feedback, Visibility, Memory, and Explain Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the owner-approved releases 0.6.0 (dismiss feedback, quick-dismiss backoff, repeated-reason rule proposals, critical-only visibility, related-note digest, stricter defaults) and 0.7.0 (durable abstract topic memory, source-touch auto-close, Explain provenance) for the human-only reviewer, without changing what it can see or whom it talks to.

**Architecture:** Additive layers on the existing engine/client contract. The pure feedback/adaptive helpers gain a closed reason set, a deterministic sampling hash, and a bounded durable topic-memory codec; the engine gains quick-dismiss backoff, reason counting, rule-proposal derivation, a critical-only view filter, host-set auto-close, and a delivery-time provenance snapshot, persisted only through the existing settings-row seam. The browser half gains chips, a rule-proposal card, a critical-only toggle, a same-path digest, and a provenance line, reusing the existing full-config round-trip and session-fence guards. Release 0.6.0 ships Tasks 1-10 behind an explicit version checkpoint (Task 11); release 0.7.0 ships Tasks 12-15 behind the final gate (Task 16).

**Tech Stack:** TypeScript sources compiled to Node.js ESM `lib/` (`tsc`), `@deepseek-ai/schemastery` zod-style schema, `node --test`, vm React shim for client tests. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-19-ysk-feedback-memory-design.md`

## Global Constraints

- Human-only isolation is absolute (spec I1): no `agent.steer/inject/followup`, no inbox/wake, no transcript or session-log append, no model-context change; the `test/invariant.test.js` FORBIDDEN shapes stay absent from shipped `lib/*.js`.
- Durable state uses only the host settings seam `settings.update` / `settings.replace` on row `you-should-know` (spec I2). No `writeFile`, `localStorage`, `sessionStorage`, `child_process`, or `process.env` in shipped sources.
- Unknown fields and old settings never crash (spec I3): every new field has a safe default; `topicMemory` is version-gated (version 1); corrupt, future-version, or oversize data resets the whole blob to empty.
- TypeScript sources typecheck with zero diagnostics; committed `lib/*.js` is the current `npm run build` output (`npm run check:drift`); a `src/**/*.ts` change carries rebuilt `lib/**/*.js` in the same change; no hand-edited `lib/` (spec I4).
- The evidence capsule stays server-only (spec I5): `NoteView` (`src/core.ts:217-227`) omits it; client provenance is mode/kind/booleans only, never the capsule.
- No new runtime dependency; no new model calls beyond the existing reviewer and explain calls (spec I6). No new route family: the decline action rides the existing session POST route.
- Owner-confirmed values: `cooldownTurns` default 5, `maxReviewerCallsPerHour` default 8, `minDeltaChars` stays 1200; `topicMemory` lives in the settings row, not `ctx.storageDomain` (which is not mounted). Engineer defaults inside scope: `QUICK_DISMISS_WINDOW_MS` 30000, `REPEAT_RULE_THRESHOLD` 3, chip sampling `hash % 5 === 0`, `MAX_TOPIC_MEMORY_CHARS` 8192, `MAX_DURABLE_TOPICS` 64, `MAX_TOPIC_TOKENS` 64, `MAX_DURABLE_SEEN` 128.
- `LIMITS` ranges unchanged (`cooldownTurns` 1-100, `maxReviewerCallsPerHour` 1-60); the 12-note and 200-session caps unchanged; reviewer gating, admission, verdict contract, and hourly-budget mechanics unchanged.
- No auto-writing of `additionalInstructions` or any config field without an explicit human action; reasons are a closed enum, no free text.
- English only for every repository-facing artifact (AGENTS.md): code comments, docs, tests.
- No git commit steps: commits happen only on an explicit owner request, and none has been given. Every task ends with verification; changes stay uncommitted. Do not touch git state.
- TDD cycle: tests import from `../lib/*.js`, so each task edits `src/`, runs `npm run build`, then `node --test`. No new source files: extend `src/feedback.ts`, `src/adaptive.ts`, `src/core.ts`, `src/index.ts`, `src/explain.ts`, `src/client.ts` (keeps the SHIPPED and `check:js` lists unchanged).
- Two release checkpoints: Task 11 bumps every version mirror to 0.6.0 and runs the 0.6.0 gate over Tasks 1-10; Task 16 bumps them to 0.7.0 and runs the final gate. The final released version is 0.7.0.
- Whole-plan gates (Task 16): `npm run typecheck`, `npm run build`, `npm run check:drift`, `npm test`, `npm run check:js`, `git diff --check`, `npm run smoke:local`.
- Coordination caveat: another session currently has unrelated in-progress work in this tree (`README.md`, `package.json`, `src/continuity.ts`, `lib/continuity.js`, `scripts/install-traffic.mjs`, in-turn config fields, and related tests/docs). Do NOT edit or attribute that work to this plan. The whole-suite gates (`npm test`, `npm run check:js`) can pass only once that unrelated work is absent or also green; it currently adds `lib/continuity.js` to `check:js` and dev dependencies. Where a version bump or default-value edit touches a file that work also edits (`package.json`, `README.md`, `test/config.test.js`), change only this plan's fields and leave the unrelated fields intact.

## Test Helper Contracts (every sketch below must obey these)

- `engineWith(script, overrides)` (`test/engine.test.js:101-111`) returns `{ engine, llm, errors }` — always destructure `const { engine } = engineWith(...)`. `overrides` merge into CONFIG only; the clock is FIXED at `now: () => 1700000000000`. It cannot control delivery time and cannot seed engine options.
- `fakeLlm(script)` replies are JSON STRINGS (e.g. `'{"note":"N","importance":"high"}'`), never objects. A missing reply yields `{"note":null,"importance":null}`.
- `sessionWith(id, turns, header)` takes an ARRAY of turns: `sessionWith('s1', [{ turn: 1, answer: 'work' }])`. To add a later turn, push `userEvent`/`assistantEvent`/`turnEnd` onto `session.events` and reset `session.lastEvent` (pattern at `test/engine.test.js:658-662`).
- For a controllable clock or an engine option (`topicMemory`), call `createEngine` DIRECTLY with `config: CONFIGURED`, `getLlm: () => fakeLlm([...])`, `now: () => clock` (patterns at `test/engine.test.js:835-839`, `:1089-1107`). `CONFIGURED` is `normalizeConfig({ provider:'p', model:'m', minDeltaChars:0, cooldownTurns:1 }).config`.
- `observeAndSettle(engine, session)` returns the settled outcome; read `.status` (`'noted'`, `'duplicate'`, `'suppressed'`, ...). Counters live at `engine.status(id).session.noteCount` / `.historyCount` / `.quietStreak`, never at the top level.
- A stored `source.path` must appear verbatim in the turn excerpt to be grounded (D1); put the path in the `answer` text. `episodeSession(id, { metaPath })` builds a turn whose `tool/result` carries `meta.path`.

## Review Focus

1. A rule Add or critical-only toggle that POSTs one config field instead of the full payload silently clears every volatile field, because an automatic POST uses `settings.replace`. The full-config round-trip and the 2000-char overflow block must hold. Pinned in Task 8 and Task 9.
2. A corrupt, future-version, or oversize `topicMemory` blob must reset the whole blob to empty and never crash or leak note text; only abstract tokens and one-way hashes persist. Pinned in Task 12.
3. `auto_closed` must free no 12-note budget slot and must never close a note delivered on the same turn; only pre-existing notes with an exact touched `source.path` close. Pinned in Task 14.
4. `criticalOnly` must hide active cards only: `history()`, reviewer gating/cost, and the unresolved `noteCount` stay honest. Pinned in Task 5.
5. A reason annotation on an already-dismissed note must never re-resolve or double-count, and an unknown or absent reason must never fail the dismiss. Pinned in Task 3.

---

### Task 1: Closed dismiss-reason set and deterministic sampling hash

**Files:**
- Modify: `src/feedback.ts`
- Test: `test/feedback.test.js`

**Interfaces:**
- Consumes: nothing new.
- Produces: `DISMISS_REASONS` (frozen `['not_relevant', 'too_verbose', 'too_minor', 'incorrect', 'other']`); `type DismissReason`; `DISMISS_REASON_LABELS: Readonly<Record<DismissReason, string>>`; `isDismissReason(value: unknown): value is DismissReason`; `hashNoteId(id: string): number` (unsigned 32-bit FNV-1a); `shouldSampleChips(id: string): boolean` (`hashNoteId(id) % 5 === 0`).

**Steps:**

- [ ] **Step 1: Write the failing tests** in `test/feedback.test.js` (import the new names from `../lib/feedback.js`):

```js
test('the dismiss reason set is closed and already_known is absent', () => {
  assert.deepEqual([...DISMISS_REASONS], ['not_relevant', 'too_verbose', 'too_minor', 'incorrect', 'other'])
  assert.equal(DISMISS_REASONS.includes('already_known'), false)
  assert.equal(isDismissReason('not_relevant'), true)
  assert.equal(isDismissReason('already_known'), false)
  assert.equal(isDismissReason(''), false)
  assert.equal(DISMISS_REASON_LABELS.not_relevant, 'Not relevant to this change')
  assert.equal(DISMISS_REASON_LABELS.too_verbose, 'Too long / too much detail')
  assert.equal(DISMISS_REASON_LABELS.too_minor, 'Too minor to act on')
  assert.equal(DISMISS_REASON_LABELS.incorrect, 'Points at the wrong place')
  assert.equal(DISMISS_REASON_LABELS.other, 'Something else')
})

test('chip sampling is a deterministic 32-bit hash, stable and about one in five', () => {
  const id = 'session-a:1'
  assert.equal(hashNoteId(id), hashNoteId(id))
  assert.ok(Number.isInteger(hashNoteId(id)) && hashNoteId(id) >= 0 && hashNoteId(id) <= 0xffffffff)
  assert.equal(shouldSampleChips(id), hashNoteId(id) % 5 === 0)
  let sampled = 0
  for (let i = 1; i <= 1000; i += 1) if (shouldSampleChips(`s:${i}`)) sampled += 1
  assert.ok(sampled > 100 && sampled < 300)
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/feedback.test.js`. Expected: module link error — `../lib/feedback.js` does not provide an export named `DISMISS_REASONS`.

- [ ] **Step 3: Implement** in `src/feedback.ts`:
  - `export const DISMISS_REASONS = Object.freeze(['not_relevant', 'too_verbose', 'too_minor', 'incorrect', 'other'] as const)`; `export type DismissReason = (typeof DISMISS_REASONS)[number]`.
  - `DISMISS_REASON_LABELS` frozen record with the exact five labels above; `isDismissReason` checks membership.
  - `hashNoteId` FNV-1a: start `2166136261`; for each char code `hash ^= code; hash = Math.imul(hash, 16777619)`; return `hash >>> 0`. `shouldSampleChips(id)` returns `hashNoteId(id) % 5 === 0`. No `Math.random`, no counter.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/feedback.test.js`. Expected: PASS, including the existing fingerprint tests (unchanged).

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 2: Quick dismissal extends the cooldown

**Files:**
- Modify: `src/adaptive.ts` (`QUICK_DISMISS_WINDOW_MS`), `src/core.ts` (`resolve`)
- Test: `test/adaptive.test.js`, `test/engine.test.js`

**Interfaces:**
- Consumes: `noteQuietOutcome` / `effectiveCooldownTurns` / `createAdaptiveState` (`src/adaptive.ts`), `resolve` (`src/core.ts:2410-2428`).
- Produces: `QUICK_DISMISS_WINDOW_MS = 30000` export; a quick-dismiss branch in `resolve`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/adaptive.test.js` (import `QUICK_DISMISS_WINDOW_MS`):

```js
test('quick-dismiss quiet increment respects the 4x multiplier and the 64 cap', () => {
  const state = createAdaptiveState()
  for (let i = 0; i < 70; i += 1) noteQuietOutcome(state)
  assert.equal(state.quietStreak, 64)
  assert.equal(effectiveCooldownTurns(state, 5), 20)
  assert.equal(QUICK_DISMISS_WINDOW_MS, 30000)
})
```

In `test/engine.test.js`, use `createEngine` DIRECTLY for a controllable clock (`engineWith` fixes `now`):

```js
test('a dismissal within 30s of delivery grows the quiet streak and extends cooldown', async () => {
  let clock = 1700000000000
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"N","importance":"high"}']),
    now: () => clock,
  })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  clock += 30000
  assert.equal(engine.resolve('s1', id, 'dismissed'), true)
  assert.equal(engine.status('s1').session.quietStreak, 1)
})

test('a dismissal later than 30s leaves the quiet streak unchanged', async () => {
  let clock = 1700000000000
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"N","importance":"high"}']),
    now: () => clock,
  })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  clock += 30001
  engine.resolve('s1', id, 'dismissed')
  assert.equal(engine.status('s1').session.quietStreak, 0)
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/adaptive.test.js test/engine.test.js`. Expected: `QUICK_DISMISS_WINDOW_MS` is not exported; the quick dismissal leaves `quietStreak` at 0.

- [ ] **Step 3: Implement.** `src/adaptive.ts`: `export const QUICK_DISMISS_WINDOW_MS = 30000`. `src/core.ts` `resolve`: import `QUICK_DISMISS_WINDOW_MS`; in the `resolution === 'dismissed'` case, when `now() - note.createdAt <= QUICK_DISMISS_WINDOW_MS`, call `noteQuietOutcome(state.adaptive)`. Keep the `knew_it` / useful branches unchanged; only the first dismissal counts (an already-resolved note returns false before this branch).

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/adaptive.test.js test/engine.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 3: Dismiss reason annotation, counting, and the dismiss-route wire

**Files:**
- Modify: `src/core.ts` (`StoredNote.dismissReason`, `HistoryView.dismissReason`, engine-wide reason counts, `annotateDismissReason`, `dismissReasonCount`, dismiss-route `reason`)
- Test: `test/engine.test.js`, `test/plugin.test.js`

**Interfaces:**
- Consumes: `isDismissReason` / `DismissReason` (Task 1), `resolve`.
- Produces: `StoredNote.dismissReason?: DismissReason`; `HistoryView.dismissReason?: DismissReason`; `engine.annotateDismissReason(sessionId: unknown, noteId: unknown, reason: unknown): boolean`; `engine.dismissReasonCount(reasonId: unknown): number`; the dismiss route accepts an optional `reason`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js`:

```js
test('a reason annotation records once and never re-resolves an already-dismissed note', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  engine.resolve('s1', id, 'dismissed')
  assert.equal(engine.annotateDismissReason('s1', id, 'too_verbose'), true)
  assert.equal(engine.annotateDismissReason('s1', id, 'too_verbose'), false)
  assert.equal(engine.annotateDismissReason('s1', id, 'other'), false)
  const entry = engine.history('s1')[0]
  assert.equal(entry.resolution, 'dismissed')
  assert.equal(entry.dismissReason, 'too_verbose')
  assert.equal(engine.dismissReasonCount('too_verbose'), 1)
})

test('an unknown reason is ignored and never fails the dismissal', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  assert.equal(engine.annotateDismissReason('s1', id, 'already_known'), false)
  assert.equal(engine.resolve('s1', id, 'dismissed'), true)
})

test('the reason counter reaches 3 across three dismissed notes', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    const id = engine.notes(name)[0].id
    engine.resolve(name, id, 'dismissed')
    engine.annotateDismissReason(name, id, 'not_relevant')
  }
  assert.equal(engine.dismissReasonCount('not_relevant'), 3)
})
```

In `test/plugin.test.js`, using the mounted-plugin fetch harness: deliver a note, POST the dismiss route `{ sessionId, noteId, action:'dismissed' }`, then POST `{ sessionId, noteId, action:'dismissed', reason:'too_verbose' }` for the already-dismissed note; assert both return 200 and the history row carries `dismissReason: 'too_verbose'`.

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/plugin.test.js`. Expected: `engine.annotateDismissReason` is not a function.

- [ ] **Step 3: Implement** in `src/core.ts`:
  - `StoredNote.dismissReason?: DismissReason`; `HistoryView.dismissReason?: DismissReason`; `history()` copies `dismissReason` when present.
  - An engine-wide bounded `reasonCounts` map (the five closed ids), reset on restart. `annotateDismissReason` finds the note, requires `resolved === true && resolution === 'dismissed'` and `isDismissReason(reason)`; sets `dismissReason` only when absent (first valid reason wins) and increments the count once; returns whether it recorded. It never re-resolves and never touches adaptive.
  - `dismissReasonCount(reasonId)` returns the count (0 for an unknown id).
  - Dismiss route: after `applyResolution`, call `engine.annotateDismissReason(readSessionId(body.sessionId), readNoteId(body.noteId), body.reason)`. An unknown/absent reason is ignored and never fails the dismiss; the response payload stays backward compatible. Apply the same to the Node-style `createRequestHandlers` dismiss handler.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/plugin.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 4: Repeated-reason rule proposal and the decline action

**Files:**
- Modify: `src/feedback.ts` (`RULE_SENTENCES`, `REPEAT_RULE_THRESHOLD`), `src/core.ts` (`ruleProposal`, `declineRuleProposal`, declined set, notes envelope in both handlers, session-route action)
- Test: `test/engine.test.js`, `test/plugin.test.js`

**Interfaces:**
- Consumes: `dismissReasonCount` (Task 3), `DISMISS_REASONS`, `config.additionalInstructions`.
- Produces: `REPEAT_RULE_THRESHOLD = 3`; `RULE_SENTENCES: Readonly<Record<Exclude<DismissReason, 'other'>, string>>`; `engine.ruleProposal(): { reasonId: DismissReason, sentence: string } | null` (engine-wide); `engine.declineRuleProposal(reasonId: unknown): boolean`; a top-level optional `ruleProposal` in the notes envelope; session action `decline-rule-proposal`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js`:

```js
test('ruleProposal appears at threshold 3 for a non-other reason and respects declines and existing instructions', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  const targets = []
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    targets.push([name, engine.notes(name)[0].id])
  }
  engine.resolve(targets[0][0], targets[0][1], 'dismissed')
  engine.annotateDismissReason(targets[0][0], targets[0][1], 'not_relevant')
  engine.resolve(targets[1][0], targets[1][1], 'dismissed')
  engine.annotateDismissReason(targets[1][0], targets[1][1], 'not_relevant')
  assert.equal(engine.ruleProposal(), null)
  engine.resolve(targets[2][0], targets[2][1], 'dismissed')
  engine.annotateDismissReason(targets[2][0], targets[2][1], 'not_relevant')
  assert.deepEqual(engine.ruleProposal(), { reasonId: 'not_relevant', sentence: 'Skip findings that are not relevant to the current change.' })
  assert.equal(engine.declineRuleProposal('not_relevant'), true)
  assert.equal(engine.ruleProposal(), null)
})

test('other never proposes and a sentence already in additionalInstructions is not proposed', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  const targets = []
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    targets.push([name, engine.notes(name)[0].id])
  }
  for (const [name, id] of targets) { engine.resolve(name, id, 'dismissed'); engine.annotateDismissReason(name, id, 'other') }
  assert.equal(engine.ruleProposal(), null)
  for (const [name, id] of targets) engine.annotateDismissReason(name, id, 'too_verbose')
  engine.updateConfig({ additionalInstructions: 'Keep each note to one or two short sentences; omit background detail.' })
  assert.equal(engine.ruleProposal(), null)
})
```

In `test/plugin.test.js`: POST the session route `{ action:'decline-rule-proposal', sessionId, reasonId:'not_relevant' }` returns 200 and suppresses the proposal; an unknown `reasonId` returns a bounded 400; the notes envelope carries `ruleProposal` while pending.

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/plugin.test.js`. Expected: `engine.ruleProposal` is not a function.

- [ ] **Step 3: Implement.**
  - `src/feedback.ts`: `REPEAT_RULE_THRESHOLD = 3`; `RULE_SENTENCES` frozen map — `not_relevant`: `Skip findings that are not relevant to the current change.`; `too_verbose`: `Keep each note to one or two short sentences; omit background detail.`; `too_minor`: `Raise only findings that clear a strict importance bar; skip nitpicks and minor style issues.`; `incorrect`: `Verify each finding points at the correct source before raising it.`; `other` absent.
  - `src/core.ts`: an engine-wide in-process declined set. `ruleProposal()` returns the first non-`other` reason (enum order) whose count >= 3, whose id is not declined, and whose sentence is NOT already contained in `config.additionalInstructions`; else null. `declineRuleProposal(reasonId)` validates the closed set, adds to the declined set, returns false for an unknown id.
  - Notes envelope: both the fetch `notes` handler (`src/core.ts:3143-3149`) and the Node-style handler add `ruleProposal: engine.ruleProposal()`.
  - Session route (`src/core.ts:3206-3243`): add a `decline-rule-proposal` branch — unknown id => bounded 400 `{ ok:false, error:'invalid-reason' }`; known => 200 `{ ok:true, action, declined:true }`. No new route capability.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/plugin.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 5: criticalOnly config field and the active-note filter

**Files:**
- Modify: `src/core.ts` (`ReviewerConfig`, `DEFAULT_CONFIG`, `normalizeConfig`, `readBooleanFlag`, `ConfigView`, `configView`, `readConfigFields`, `validate`, `notes()`), `src/index.ts` (Config schema)
- Test: `test/engine.test.js`, `test/config.test.js`

**Interfaces:**
- Consumes: `normalizeConfig` / `readBooleanFlag`.
- Produces: `ReviewerConfig.criticalOnly: boolean`; `DEFAULT_CONFIG.criticalOnly = false`; `ConfigView.criticalOnly`; a `notes()` filter applied before `activeView`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js`:

```js
test('criticalOnly filters the active notes but never history or the unresolved count', async () => {
  const { engine } = engineWith(['{"note":"H","importance":"high"}', '{"note":"C","importance":"critical"}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  await observeAndSettle(engine, session)
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  await observeAndSettle(engine, session)
  engine.updateConfig({ criticalOnly: true })
  const active = engine.notes('s1')
  assert.equal(active.length, 1)
  assert.equal(active[0].importance, 'critical')
  assert.equal(engine.history('s1').length, 2)
  assert.equal(engine.status('s1').session.noteCount, 2)
})
```

In `test/config.test.js`: a full-config POST carrying `criticalOnly: true` round-trips through GET, and every other volatile field is preserved (no reset).

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/config.test.js`. Expected: `criticalOnly` is ignored; both notes stay active.

- [ ] **Step 3: Implement.**
  - `src/core.ts`: `ReviewerConfig.criticalOnly: boolean`; `DEFAULT_CONFIG.criticalOnly = false`; widen `readBooleanFlag`'s field union to `'recentCheckDiagnostics' | 'criticalOnly'`; `normalizeConfig` reads it; `ConfigView`/`configView` expose it; add `'criticalOnly'` to the `readConfigFields` loop; `validate` rejects a present non-boolean `criticalOnly` as `invalid-config`.
  - `notes()` (`src/core.ts:2372-2377`): filter `pendingNotes(state)` by `importance === 'critical'` when `config.criticalOnly`, BEFORE `activeView`. Do NOT filter inside `activeView` (history reuses it). `noteCount` (`sessionSnapshot`) stays the unresolved total.
  - `src/index.ts`: `criticalOnly: z.boolean().default(false).volatile()` in the Config schema.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/config.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 6: Owner-confirmed stricter default frequency

**Files:**
- Modify: `src/core.ts` (`DEFAULT_CONFIG`), `src/client.ts` (`DEFAULT_MAX_REVIEWER_CALLS_PER_HOUR`)
- Test: `test/engine.test.js` (new default test); update default-pinning assertions in `test/config.test.js`, `test/client-ui.test.js`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG`; the schema defaults already reference `DEFAULT_CONFIG`.
- Produces: `cooldownTurns` default 5, `maxReviewerCallsPerHour` default 8, `minDeltaChars` stays 1200.

**Steps:**

- [ ] **Step 1: Write the failing test** in `test/engine.test.js`:

```js
test('fresh config uses the owner-confirmed defaults and a saved row keeps its stored values', () => {
  assert.equal(DEFAULT_CONFIG.cooldownTurns, 5)
  assert.equal(DEFAULT_CONFIG.maxReviewerCallsPerHour, 8)
  assert.equal(DEFAULT_CONFIG.minDeltaChars, 1200)
  const { config } = normalizeConfig({ cooldownTurns: 3, maxReviewerCallsPerHour: 12 })
  assert.equal(config.cooldownTurns, 3)
  assert.equal(config.maxReviewerCallsPerHour, 12)
})
```

(Import `DEFAULT_CONFIG` from `../lib/core.js`.)

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js`. Expected: defaults are still 3 and 12.

- [ ] **Step 3: Implement and update the concrete default pins.**
  - `src/core.ts` `DEFAULT_CONFIG`: `cooldownTurns: 3 -> 5`, `maxReviewerCallsPerHour: 12 -> 8`. `LIMITS` ranges unchanged. The `src/index.ts` schema defaults already read `DEFAULT_CONFIG`, so no literal change there.
  - `src/client.ts:117`: `DEFAULT_MAX_REVIEWER_CALLS_PER_HOUR = 12 -> 8`.
  - Update these DEFAULT/fallback assertions (they read the engine default, not an explicit posted value): `test/config.test.js:101` and `:179` and `:209` `maxReviewerCallsPerHour: 12 -> 8`; `test/config.test.js:206` `cooldownTurns: 3 -> 5`; `test/client-ui.test.js:496` `maxReviewerCallsPerHour: 12 -> 8` (the Save fallback).
  - LEAVE these arbitrary mock/explicit values unchanged (they are not default assertions): `test/client-ui.test.js` `cooldownTurns: 3` at `:387, :567, :570, :623, :1979, :2055, :2125, :2245, :2474`; `test/config.test.js` explicit `cooldownTurns: 2` (`:98`), `: 4` (`:176`), `: 1` (`:393`).
  - Coordination: `test/config.test.js` currently also carries unrelated in-turn fields (`inTurnCheckEverySteps`, `maxReviewerCallsPerTurn`) from another session. Change ONLY the `cooldownTurns`/`maxReviewerCallsPerHour` default values; never touch those unrelated fields.
  - Sweep for any other assertion that pins the old defaults (grep `cooldownTurns` / `maxReviewerCallsPerHour` across `test/`); update only genuine default/fallback pins.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/config.test.js test/client-ui.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 7: Client dismiss reason chips

**Files:**
- Modify: `src/client.ts`
- Test: `test/client-ui.test.js`, `test/client-hooks.test.js`

**Interfaces:**
- Consumes: `resolveOnHost(sessionId, noteId, action)` (`src/client.ts:272`), `dismissNote` (`src/client.ts:1363`), `markResolved` (`src/client.ts:1334`), the session fence (`src/client.ts:1474-1479`), `NoteCard` (`src/client.ts:918`).
- Produces: local mirrors inside the factory of `DISMISS_REASONS`/`DISMISS_REASON_LABELS` and the FNV-1a `hashNoteId`/`shouldSampleChips` (identical to `src/feedback.ts`; the browser bundle cannot import it); `resolveOnHost(sessionId, noteId, action, reason?)` posts `reason` only when defined; a chip row rendered after a sampled dismiss.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/client-hooks.test.js` (extend `loadDock()` so the GET responder can return a `historyCount` and the dismiss mock records the body):

```js
test('dismiss posts immediately and a sampled chip posts a second reason annotation fenced to the owning session', async () => {
  // mount Dock for session A with a note whose id hashes to a sampled value;
  // click Dismiss -> first dismissCalls entry { sessionId, noteId, action: 'dismissed' } with NO reason key;
  // a chip row appears; click a chip -> a second entry adds reason: 'too_verbose';
  // switch to session B before clicking -> no chip post crosses to B.
})
```

In `test/client-ui.test.js`:

```js
test('chips render only for sampled note ids and never block or undo the dismiss', async () => {
  // a non-sampled id shows no chip row; a sampled id shows the five closed labels;
  // the note is already hidden from the active stack before any chip click;
  // knew_it/thanks/add_to_chat resolutions never show chips.
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/client-hooks.test.js test/client-ui.test.js`. Expected: no chip row renders; the dismiss body carries no `reason`.

- [ ] **Step 3: Implement** in `src/client.ts`:
  - Define local `DISMISS_REASONS`, `DISMISS_REASON_LABELS`, `hashNoteId`, `shouldSampleChips` inside the factory, behavior-identical to `src/feedback.ts` (Task 1).
  - Extend `resolveOnHost(sessionId, noteId, action, reason?)`: include `reason` in the JSON body ONLY when it is a closed id. The immediate dismiss from `dismissNote` passes NO reason, so the existing assertions at `test/client-hooks.test.js:294` and `:312` (`{ sessionId, noteId, action:'dismissed' }`, no reason) stay valid. A chip row may appear for a sampled id in those tests but must not post and must not add a `Dismiss` button.
  - Add dock chip state (page state, bound to the owning session, cleared on session switch). In `dismissNote`, after `markResolved` + the immediate reason-free `resolveOnHost(..., 'dismissed')`, when `shouldSampleChips(note.id)` record the note id as chip-eligible. Render an optional chip row (five labels); a chip click calls `resolveOnHost(owner, note.id, 'dismissed', reason)` under the same session fence. Chips never delay, block, or undo the dismiss.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/client-hooks.test.js test/client-ui.test.js`. Expected: PASS, including the existing dismiss assertions unchanged.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 8: Client rule-proposal card (Add to instructions / Not now)

**Files:**
- Modify: `src/client.ts`
- Test: `test/client-ui.test.js`, `test/client-hooks.test.js`, `test/plugin.test.js`

**Interfaces:**
- Consumes: `fetchNotes` (`src/client.ts:242`), `fetchConfig` (`src/client.ts:357`), `postConfig` (`src/client.ts:465`), `postSession` (`src/client.ts:421`), `ConfigWritePayload` (`src/client.ts:450`), `MAX_ADDITIONAL_INSTRUCTIONS_CHARS` mirror (2000).
- Produces: `NotesResult`/`NotesPayload`/`fetchNotes` carry an optional `ruleProposal: { reasonId, sentence } | null`; a local `RULE_SENTENCES` mirror; `SessionAction` gains `{ action: 'decline-rule-proposal', sessionId, reasonId }`; a rule-proposal card with Add to instructions / Not now.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/client-ui.test.js`:

```js
test('the rule-proposal card shows the exact sentence, validates the payload, and blocks Add on a 2000-char overflow', async () => {
  // notes envelope ruleProposal { reasonId: 'not_relevant', sentence: <exact> } renders the card;
  // an unknown reasonId or a sentence that does not match the closed map renders nothing;
  // when additionalInstructions is already 2000 chars, Add is disabled and shows the limit.
})
```

In `test/client-hooks.test.js`:

```js
test('Add posts the FULL config and Not now posts the decline action on the session route', async () => {
  // click Add -> a config GET then a config POST whose body carries EVERY field
  // (mode, reviewerMode, additionalInstructions with the sentence appended, customReviewerPrompt,
  //  minDeltaChars, cooldownTurns, maxContextMessages, maxTokens, maxReviewerCallsPerHour, criticalOnly);
  // click Not now -> a session POST { action: 'decline-rule-proposal', sessionId, reasonId }.
})
```

In `test/plugin.test.js` (host side of the same Add path, using the settings harness):

```js
test('the config route round-trips a rule Add through a FULL-config POST without resetting volatile fields', async () => {
  // POST a FULL config payload whose additionalInstructions contains the rule sentence;
  // assert the persisted row patch and the GET config carry EVERY field unchanged
  // (no volatile reset), and the engine stops returning that ruleProposal.
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/client-ui.test.js test/client-hooks.test.js test/plugin.test.js`. Expected: no rule card renders; `fetchNotes` drops `ruleProposal`.

- [ ] **Step 3: Implement** in `src/client.ts`:
  - Extend `NotesPayload`/`NotesResult`/`fetchNotes` to read an optional top-level `ruleProposal`, validated against the local closed `RULE_SENTENCES` map (closed `reasonId`, exact `sentence`); invalid => null.
  - Add the `decline-rule-proposal` variant to `SessionAction`.
  - Render a rule-proposal card from the polled `ruleProposal`. Add to instructions: `fetchConfig()`, append the sentence to `additionalInstructions`, and `postConfig` with the FULL payload (every field, exactly as `save()` at `src/client.ts:1662-1707`). If the append would exceed 2000 chars, show the limit and do not Add. Not now: `postSession({ action: 'decline-rule-proposal', sessionId, reasonId })`. Nothing is written until the human clicks Add; the engine never writes `additionalInstructions` itself.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/client-ui.test.js test/client-hooks.test.js test/plugin.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 9: Client critical-only toggle, hidden indicator, and settings checkbox

**Files:**
- Modify: `src/client.ts`
- Test: `test/client-ui.test.js`

**Interfaces:**
- Consumes: `fetchConfig`, `postConfig`, `ConfigWritePayload`, `SettingsForm` (`src/client.ts:1531`), `save()` (`src/client.ts:1662`), the History toggle (`src/client.ts:1438-1445`), `visible` (`src/client.ts:1415`), and the session-bound unresolved `notes` list (`src/client.ts:1269`).
- Produces: `ConfigWritePayload.criticalOnly: boolean`; `SettingsForm.criticalOnly`; a dock-header Critical only toggle; a bounded `N non-critical notes hidden` indicator; a settings-card checkbox.

**Rules:**
- The dock has NO `noteCount`: `NotesResult`/`DockView` carry only `{ notes, historyCount }` (`src/client.ts:197-207`, `:1263`); `noteCount` exists only in the settings panel (`src/client.ts:2155`). `historyCount` counts ALL notes including resolved ones; `notes` is the UNRESOLVED list. Therefore derive `hidden = notes.length - visible.length` (the unresolved list), NEVER `historyCount - visible.length` (which overcounts resolved notes).

**Steps:**

- [ ] **Step 1: Write the failing test** in `test/client-ui.test.js`:

```js
test('the critical-only toggle hides non-critical cards, shows the honest hidden count, and writes through the full-config round-trip', async () => {
  // notes envelope: one critical + two high UNRESOLVED, plus one already-resolved note
  // (historyCount = 4, notes.length = 3);
  // toggle on -> one card visible, indicator reads 2 non-critical notes hidden
  // (hidden = notes.length - visible.length = 3 - 1; the resolved note is NOT counted);
  // the toggle posts a FULL config payload with criticalOnly true and every other field preserved;
  // toggle off -> three cards visible on the next poll;
  // the settings checkbox writes criticalOnly through the same full-config round-trip.
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/client-ui.test.js`. Expected: no toggle renders; `criticalOnly` is absent from the posted payload.

- [ ] **Step 3: Implement** in `src/client.ts`:
  - `ConfigWritePayload` gains `criticalOnly: boolean`; `SettingsForm` gains `criticalOnly: FieldValue`; the settings refresh `setForm` and `save()` carry `criticalOnly` (boolean) through the same full-config round-trip.
  - Add a dock-header Critical only toggle near the History toggle. Toggling reads the current config (`fetchConfig`), merges the one field, and `postConfig` with every field (never a one-field POST). Derive `hidden = notes.length - visible.length` from the session-bound unresolved list and render `N non-critical notes hidden` with a way to turn the filter off. The toggle is page/config state, not a note resolution; the host `notes()` filter (Task 5) does the actual hiding.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/client-ui.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 10: Client related-note digest

**Files:**
- Modify: `src/client.ts`
- Test: `test/client-ui.test.js`

**Interfaces:**
- Consumes: `orderNoteCards` (`src/client.ts:850`), `visible` (`src/client.ts:1415`), `NoteCard` (`src/client.ts:918`), the per-note action handlers (`src/client.ts:1461-1504`).
- Produces: a client-side grouping of the visible stack by exact `source.path`; a digest card with header `You should know · N notes on <path>` and per-note sub-rows.

**Steps:**

- [ ] **Step 1: Write the failing test** in `test/client-ui.test.js`:

```js
test('the digest groups same-path notes and keeps every per-note action', async () => {
  // two active notes sharing source.path render one digest card with the count header;
  // each sub-row keeps its own Knew it / Thanks / Explain / Add to chat / Dismiss;
  // a note without a source path is never grouped; different paths never group;
  // resolving one member leaves the other; a single remaining member renders a normal card;
  // the digest accent is critical when any member is critical; critical-only filters before grouping.
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/client-ui.test.js`. Expected: same-path notes render as separate cards, no digest header.

- [ ] **Step 3: Implement** in `src/client.ts`: group the `visible` stack by exact, case-sensitive `source.path` equality (notes without a path are never grouped). Two or more sharing one path render one digest card: header `You should know · N notes on <path>`, each note a sub-row with its own text and its own action handlers (reusing the existing per-note handlers and session fence). The accent is critical if any member is critical. Grouping is recomputed each poll; the host notes route still returns individual notes. Apply the critical-only filter before grouping.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/client-ui.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 11: Release 0.6.0 version checkpoint and gate

**Files:**
- Modify: `package.json`, `src/index.ts` (`PLUGIN_VERSION`), `test/release-consistency.test.js`, `test/invariant.test.js`, `test/update-route.test.js`, `test/plugin.test.js`, `README.md`
- Test: the version-pin assertions above are the test; no new behavior test.

**Interfaces:**
- Consumes: the shipped 0.6.0 behavior from Tasks 1-10.
- Produces: every version mirror reads `0.6.0`; the release-consistency gate passes with `CURRENT = '0.6.0'`, `PREVIOUS = '0.5.3'` (one minor step).

**Rules:**
- `src/index.ts:129` `PLUGIN_VERSION` is a hardcoded literal, NOT derived from `package.json`; bump it explicitly and rebuild `lib/index.js`.
- `test/release-consistency.test.js` requires exactly one patch OR one minor step; `0.5.3 -> 0.6.0` is a minor step. It also pins the README status line, the tag-pinned install address, and the README/reference self-check samples, and forbids a stale `PREVIOUS` literal in released artifacts.

**Steps:**

- [ ] **Step 1: Bump every 0.6.0 version mirror.**
  - `package.json:3` `version: "0.5.3" -> "0.6.0"`.
  - `src/index.ts:129` `PLUGIN_VERSION = '0.5.3' -> '0.6.0'`; rebuild so `lib/index.js:26` matches.
  - `test/release-consistency.test.js:40-41` `CURRENT = '0.6.0'`, `PREVIOUS = '0.5.3'`.
  - `test/invariant.test.js:189` `manifest.version` assertion `'0.5.3' -> '0.6.0'`.
  - `test/update-route.test.js:257` `manifest.version` assertion `'0.5.3' -> '0.6.0'`.
  - `test/plugin.test.js:399-401` `pluginVersion`/`runtimeVersion`/`installedVersion` assertions `'0.5.3' -> '0.6.0'`.
  - `README.md:11` status `Version `0.6.0``; `README.md:76` install tag `#v0.6.0`; `README.md:194-199` self-check sample `pluginVersion`/`runtimeVersion`/`installedVersion`/`currentVersion` -> `0.6.0`.
  - `docs/reference.md:220-227` self-check sample versions -> `0.6.0`.
  - Sweep `grep -rn "0\.5\.3" src lib test README.md docs/reference.md package.json cordis.patch.yml` and update any remaining released-artifact pin (leave `docs/harness-reports` and `docs/upstream` history untouched).

- [ ] **Step 2: Run the 0.6.0 gate over Tasks 1-10.** In order: `npm run typecheck`; `npm run build` then `npm run check:drift`; `npm test`; `npm run check:js`; `git diff --check`; `npm run smoke:local` (the version/install-surface change touches packaging).

- [ ] **Step 3: Verification.** Confirm the release-consistency suite passes and no released artifact still names `0.5.3`. Leave all changes uncommitted. Do NOT start 0.7.0 work until this gate is green.

---

### Task 12: Durable topic-memory codec (pure)

**Files:**
- Modify: `src/feedback.ts`
- Test: `test/feedback.test.js`

**Interfaces:**
- Consumes: `fingerprintTokens`, `fingerprintsMatch`, `hashNoteId` (Task 1), `dedupeKey` output shape.
- Produces: `MAX_TOPIC_MEMORY_CHARS = 8192`, `MAX_DURABLE_TOPICS = 64`, `MAX_TOPIC_TOKENS = 64`, `MAX_DURABLE_SEEN = 128`; `seenHash(key: string): string` (8-char lowercase hex of the 32-bit hash); `interface TopicRecord { tokens: string[]; addedAt: number; lastMatchAt: number; matches: number }`, `interface SeenRecord { h: string; at: number }`, `interface TopicMemoryBlob { version: 1; topics: TopicRecord[]; seen: SeenRecord[] }`; `emptyTopicMemory(): TopicMemoryBlob`; `parseTopicMemory(raw: unknown): TopicMemoryBlob`; `serializeTopicMemory(blob: TopicMemoryBlob): string`; `createDurableTopicMemory(raw: unknown)` returning `{ addTopic(key: string, now: number): void; recordSeen(key: string, now: number): void; matchesTopic(key: string, now: number): boolean; hasSeen(key: string): boolean; serialize(): string; reset(): void; readonly topicCount: number; readonly seenCount: number }`.

**Steps:**

- [ ] **Step 1: Write the failing tests** in `test/feedback.test.js`:

```js
test('parseTopicMemory resets the whole blob on corrupt, future-version, or oversize input', () => {
  const empty = { version: 1, topics: [], seen: [] }
  assert.deepEqual(parseTopicMemory(''), empty)
  assert.deepEqual(parseTopicMemory(undefined), empty)
  assert.deepEqual(parseTopicMemory('not json'), empty)
  assert.deepEqual(parseTopicMemory(JSON.stringify({ version: 2, topics: [], seen: [] })), empty)
  assert.deepEqual(parseTopicMemory('x'.repeat(8193)), empty)
  assert.deepEqual(parseTopicMemory('{broken'), empty)
})

test('parseTopicMemory drops invalid entries but keeps valid ones', () => {
  const blob = parseTopicMemory(JSON.stringify({
    version: 1,
    topics: [{ tokens: ['cache', 'race'], addedAt: 1, lastMatchAt: 1, matches: 0 }, { tokens: 'bad' }],
    seen: [{ h: '1a2b3c4d', at: 1 }, { h: 'zz', at: 2 }],
  }))
  assert.equal(blob.topics.length, 1)
  assert.equal(blob.seen.length, 1)
})

test('seen keys use exact hash equality only and topics use fingerprintsMatch', () => {
  const store = createDurableTopicMemory(undefined)
  store.recordSeen('cache invalidation race corrupts reads', 1)
  assert.equal(store.hasSeen('cache invalidation race corrupts reads'), true)
  assert.equal(store.hasSeen('cache invalidation race corrupts reads again'), false)
  store.addTopic('cache invalidation race corrupts reads', 1)
  assert.equal(store.matchesTopic('cache invalidation race corrupts reads again', 2), true)
})

test('serializeTopicMemory evicts LRU and stays within 8192 chars', () => {
  const store = createDurableTopicMemory(undefined)
  for (let i = 0; i < 200; i += 1) store.recordSeen(`finding number ${i} about cache race`, i)
  assert.ok(store.seenCount <= 128)
  const text = store.serialize()
  assert.ok(text.length <= 8192)
  assert.equal(parseTopicMemory(text).version, 1)
})
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/feedback.test.js`. Expected: `parseTopicMemory` is not exported.

- [ ] **Step 3: Implement** in `src/feedback.ts`:
  - The four bounds constants and the three interfaces exactly as above; `seenHash(key)` = `hashNoteId(key).toString(16).padStart(8, '0')`.
  - `parseTopicMemory(raw)`: require a string, non-empty, length <= 8192, valid JSON, `version === 1`, arrays `topics`/`seen`; any failure returns `emptyTopicMemory()` (whole-blob reset). Validate each topic (tokens array of strings <= 64, numeric timestamps) and each seen entry (8-char lowercase hex `h`, numeric `at`); drop invalid entries, never crash.
  - `serializeTopicMemory(blob)`: enforce `MAX_DURABLE_TOPICS` (LRU by `lastMatchAt`) and `MAX_DURABLE_SEEN` (LRU by `at`); serialize; while the result exceeds 8192 chars evict the oldest seen (by `at`) first, then the oldest topics (by `lastMatchAt`), until it fits.
  - `createDurableTopicMemory(raw)`: hold a parsed blob; `addTopic` uses `fingerprintTokens`, refreshes recency on re-add, evicts oldest past 64; `recordSeen` stores `seenHash`, evicts oldest past 128; `matchesTopic` uses `fingerprintsMatch` over topic tokens and refreshes `lastMatchAt`/`matches` on a match; `hasSeen` is exact `seenHash` equality only (never `fingerprintsMatch`); `serialize` applies the size cap; `reset` clears to empty.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/feedback.test.js`. Expected: PASS, including the existing fingerprint tests (unchanged).

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 13: Engine durable wiring, settings persistence, and invariant guards

**Files:**
- Modify: `src/core.ts` (`EngineOptions`, durable store, `deliverNote`, `resolve` knew_it branch, engine return), `src/index.ts` (`topicMemory` schema field, initial load, `onDurableChange` wiring, `preserveFields`)
- Test: `test/engine.test.js`, `test/plugin.test.js`, `test/invariant.test.js`

**Interfaces:**
- Consumes: `createDurableTopicMemory` (Task 12), `dedupeKey` (`src/core.ts:1601`), `SUPPRESSING_RESOLUTION` (`src/feedback.ts`), `settings.update`/`settings.replace`, `ROW_ID` (`src/index.ts:172`).
- Produces: `EngineOptions.topicMemory?: string` (initial raw blob) and `EngineOptions.onDurableChange?: (blob: string) => void`; an engine-wide durable store; `engine.durableTopicMemory(): string`; `topicMemory: z.string().max(8192).volatile().default('')` in the schema; `preserveFields` carries `topicMemory`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js`, seed a simulated restart with `createEngine` DIRECTLY (`engineWith` cannot pass `topicMemory`):

```js
test('a knew_it topic suppresses a reworded recurring note across a simulated restart', async () => {
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"The cache invalidation race corrupts reads","importance":"high"}']),
    now: () => 1700000000000,
  })
  await observeAndSettle(first, sessionWith('s', [{ turn: 1, answer: 'work' }]))
  const id = first.notes('s')[0].id
  first.resolve('s', id, 'knew_it')
  const blob = first.durableTopicMemory()
  const second = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Cache invalidation race corrupts reads again","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(second, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(second.notes('s2').length, 0)
})

test('an exact seen repeat is dropped after restart but a reworded merely-seen note passes', async () => {
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Exact repeated finding text","importance":"high"}']),
    now: () => 1700000000000,
  })
  await observeAndSettle(first, sessionWith('s', [{ turn: 1, answer: 'work' }]))
  const blob = first.durableTopicMemory()
  const second = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Exact repeated finding text","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(second, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(second.notes('s2').length, 0)
  const third = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Reworded merely seen finding text","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(third, sessionWith('s3', [{ turn: 1, answer: 'work' }]))
  assert.equal(third.notes('s3').length, 1)
})
```

In `test/plugin.test.js`, using the settings harness (`settings.update`/`settings.replace` record calls):

```js
test('an automatic settings.replace preserves topicMemory through preserveFields', async () => {
  // seed a row with a topicMemory blob, POST an automatic config change,
  // assert the replaced section still carries the same topicMemory string.
})
test('knew_it and delivery write topicMemory through settings.update merge and fail quiet when read-only', async () => {
  // deliver a note and resolve knew_it -> settings.update called with { topicMemory: <blob> };
  // a rejecting/read-only settings service never crashes the engine.
})
```

In `test/invariant.test.js`, extend `the plugin uses only the sanctioned seams`:

```js
assert.ok(index.includes('topicMemory'), 'durable memory persists through the settings row')
assert.equal(/writeFile|child_process|process\.env/.test(core + index + feedback), false)
assert.equal(client.includes('localStorage'), false)
```

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/plugin.test.js test/invariant.test.js`. Expected: `engine.durableTopicMemory` is not a function; the restart suppression test sees a delivered note.

- [ ] **Step 3: Implement.**
  - `src/core.ts`: `EngineOptions` gains `topicMemory?: string` and `onDurableChange?: (blob: string) => void`. Create one engine-wide `const durable = createDurableTopicMemory(options.topicMemory)` (outside `SessionState`, shared by all sessions).
  - `deliverNote` (`src/core.ts:1774-1810`): after the per-session `knownFingerprints`/`seen` checks, also return `'suppressed'` when `durable.matchesTopic(key, now())` and `'duplicate'` when `durable.hasSeen(key)`. On a successful delivery call `durable.recordSeen(key, now())` and fire `onDurableChange(durable.serialize())`.
  - `resolve` knew_it branch: alongside `state.knownFingerprints.add(...)`, call `durable.addTopic(dedupeKey(note.note), now())` and fire `onDurableChange(durable.serialize())`. The callback fires only when the durable set changes; writes are bounded by the existing hourly budget.
  - Expose `durableTopicMemory(): string` (returns `durable.serialize()`) on the engine return object.
  - `src/index.ts`: add `topicMemory: z.string().max(8192).volatile().default('')` to the Config schema. Pass `topicMemory: snapshotConfig(rawConfig).topicMemory` (the raw config snapshot, not the normalized `ReviewerConfig`) and `onDurableChange: (blob) => { try { settingsService()?.update?.(ROW_ID, { topicMemory: blob }) } catch { /* fail quiet */ } }` into `createEngine`. Extend `preserveFields` (`src/index.ts:430`) to `{ ...update.state, recentCheckDiagnostics: engine.config().recentCheckDiagnostics, topicMemory: engine.durableTopicMemory() }`. A read-only or unavailable settings service degrades to in-memory only; `session/disposed` still forgets per-session state, the durable store survives.
  - Update the existing pinned-POST assertion in `test/plugin.test.js` whose expected `updates` patch now also carries `topicMemory`.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/plugin.test.js test/invariant.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`; `npm run check:js`.

---

### Task 14: Host-set auto_closed on source touch

**Files:**
- Modify: `src/core.ts` (`StoredResolution` type, `StoredNote`/`HistoryView`, `observe`), `src/client.ts` (`ResolutionTag`, `resolutionState`)
- Test: `test/engine.test.js`, `test/feedback.test.js`, `test/client-hooks.test.js`

**Interfaces:**
- Consumes: `collectEpisodeEvidence(events, turn): EpisodeEvidence` (`src/evidence.ts:185`, `.resources`; paths gathered by `resourcePathsOf` at `src/evidence.ts:143`), `observe` (`src/core.ts:2206-2347`), `pendingNotes`, `FEEDBACK_RESOLUTIONS`/`isFeedbackResolution` (`src/feedback.ts`).
- Produces: `type StoredResolution = FeedbackResolution | 'auto_closed'`; `StoredNote.resolution?: StoredResolution`; `HistoryView.resolution?: StoredResolution`; an auto-close pass in `observe`; client tag `auto_closed` with label `Closed (source touched)`.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js` (ground the source path in the delivery excerpt, then push a later turn whose `tool/result` touches that exact path):

```js
test('auto_closed closes a note whose exact source path is touched on the next turn', async () => {
  const { engine } = engineWith(['{"note":"Guard the write.","importance":"high","source":{"path":"src/touched.js"}}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'The fix is in src/touched.js, done.' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  const id = engine.notes('s1')[0].id
  const before = engine.historyCount('s1')
  session.events.push(
    userEvent(90, 'q2'),
    assistantEvent(91, 2, 'two'),
    { type: 'tool/call', seq: 92, data: { turn: 2, step: 1, callId: 'c2', name: 'edit' } },
    { type: 'tool/result', seq: 93, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'RAW' }], isError: false }, meta: { path: 'src/touched.js' } } },
    turnEnd(94, 2),
  )
  session.lastEvent = session.events[session.events.length - 1]
  await observeAndSettle(engine, session)
  const entry = engine.history('s1').find((n) => n.id === id)
  assert.equal(entry.resolved, true)
  assert.equal(entry.resolution, 'auto_closed')
  assert.equal(engine.historyCount('s1'), before, 'no budget slot is freed')
  assert.equal(engine.status('s1').session.noteCount, 0)
})

test('auto_closed never closes a different-path or pathless note, nor a note delivered on the same turn', async () => {
  // a note with source.path 'src/other.js' stays active when 'src/touched.js' is touched;
  // a note without source.path stays active;
  // a note delivered on the touching turn is not yet in state.notes and cannot close itself.
})
```

In `test/feedback.test.js`:

```js
test('auto_closed is a host-only resolution and never a client action', () => {
  assert.equal(isFeedbackResolution('auto_closed'), false)
  assert.equal(FEEDBACK_RESOLUTIONS.includes('auto_closed'), false)
})
```

In `test/client-hooks.test.js`: a history entry with `resolution: 'auto_closed'` renders the label `Closed (source touched)`.

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/feedback.test.js test/client-hooks.test.js`. Expected: the touched note stays active (`resolution` undefined).

- [ ] **Step 3: Implement.**
  - `src/core.ts`: `export type StoredResolution = FeedbackResolution | 'auto_closed'`; widen `StoredNote.resolution` and `HistoryView.resolution` to `StoredResolution`. `FEEDBACK_RESOLUTIONS` and `isFeedbackResolution` stay unchanged, so `resolve()` still rejects `auto_closed` from a client.
  - `observe`: after the turn is buffered and `state.turnIndex` increments (`src/core.ts:2228`), and BEFORE the review gates, compute `const evidence = collectEpisodeEvidence(state.events, turn)` once. For each active note with a `source.path`, if `evidence.resources` contains that exact, case-sensitive path, set `resolved = true`, `resolution = 'auto_closed'`, `resolvedAt = now()`. Reuse the same `evidence` object for the later review (remove the duplicate collection at `src/core.ts:2246`). Closure runs before `deliverNote`, so a note delivered on this turn cannot close itself. `auto_closed` never touches adaptive and frees no budget slot (the note stays in `state.notes`).
  - `src/client.ts`: `ResolutionTag` gains `'auto_closed'`; `resolutionTag` returns it; `resolutionState` maps it to `Closed (source touched)`.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/feedback.test.js test/client-hooks.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 15: Explain provenance snapshot

**Files:**
- Modify: `src/core.ts` (`NoteProvenance`, `StoredNote`, `NoteView`, `activeView`, `deliverNote`, `explain` options), `src/explain.ts` (`ExplanationPromptOptions`, `buildExplanationPrompt`, `EXPLAIN_INSTRUCTIONS`), `src/client.ts` (`ClientNote`, provenance line)
- Test: `test/engine.test.js`, `test/explain.test.js`, `test/client-ui.test.js`

**Interfaces:**
- Consumes: `state.reviewMode` (`src/core.ts:2269-2270`), `note.kind`, `config.additionalInstructions`/`config.customReviewerPrompt`, `REVIEW_MODE_LABELS` (`src/review-strictness.ts:44`), `buildExplanationPrompt` (`src/explain.ts:94`).
- Produces: `interface NoteProvenance { mode: ReviewMode; kind: NoteKind; instructionsApplied: boolean; customPromptApplied: boolean }`; `StoredNote.provenance?: NoteProvenance`; `NoteView.provenance?: NoteProvenance`; `ExplanationPromptOptions.provenance?: NoteProvenance`; `ClientNote` gains `kind`, `because`, `provenance`; a deterministic client provenance line.

**Rules:**
- The mode is rendered as its capitalized `REVIEW_MODE_LABELS` label (`balanced -> 'Balanced'`), consistently in the Explain prompt and the client line. Tests assert the label, not the raw mode id.

**Steps:**

- [ ] **Step 1: Write the failing tests.** In `test/engine.test.js`:

```js
test('provenance is captured at delivery and never altered by a later config change', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high","kind":"defect"}'])
  engine.updateConfig({ additionalInstructions: 'Be terse.' })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const view = engine.notes('s1')[0]
  assert.equal(view.provenance.instructionsApplied, true)
  assert.equal(view.provenance.customPromptApplied, false)
  assert.equal(view.provenance.kind, 'defect')
  engine.updateConfig({ additionalInstructions: '' })
  assert.equal(engine.notes('s1')[0].provenance.instructionsApplied, true)
})
```

In `test/explain.test.js`:

```js
test('the explanation prompt embeds the provenance snapshot in the FINDING section', () => {
  const prompt = buildExplanationPrompt({
    note: { note: 'N', importance: 'high' },
    provenance: { mode: 'balanced', kind: 'defect', instructionsApplied: true, customPromptApplied: false },
  })
  assert.ok(prompt.includes('Balanced'))
  assert.ok(prompt.includes('defect'))
  assert.ok(prompt.includes('custom instructions applied'))
})
```

In `test/client-ui.test.js`: a note with a provenance snapshot renders the mode label, kind, and the applied-flag text; a note without a snapshot renders no provenance line and never crashes.

- [ ] **Step 2: Run and expect failure.** `npm run build && node --test test/engine.test.js test/explain.test.js test/client-ui.test.js`. Expected: `view.provenance` is undefined; the prompt carries no provenance.

- [ ] **Step 3: Implement.**
  - `src/core.ts`: define `NoteProvenance`; `StoredNote.provenance?` and `NoteView.provenance?`; `activeView` copies `provenance` when present. In `deliverNote`, capture the immutable snapshot `{ mode: state.reviewMode, kind: note.kind, instructionsApplied: config.additionalInstructions.trim() !== '', customPromptApplied: config.customReviewerPrompt.trim() !== '' }`. The evidence capsule is NOT added to any client view.
  - `explain` (`src/core.ts:2462-2466`): pass `provenance: note.provenance` into `buildExplanationPrompt`.
  - `src/explain.ts`: `ExplanationPromptOptions` gains `provenance?: NoteProvenance` (`import type { NoteProvenance } from './core.js'` — type-only, erased at compile, so no runtime cycle). `buildExplanationPrompt` adds the snapshot lines inside the FINDING section using the capitalized `REVIEW_MODE_LABELS` mode label, the kind, and `custom instructions applied` / `custom prompt applied` when true; add one sentence to `EXPLAIN_INSTRUCTIONS` mentioning provenance. The explanation stays <= 1200 chars, cached, fail-quiet; no new model call.
  - `src/client.ts`: `ClientNote` gains optional `kind`, `because`, `provenance`; render a small deterministic provenance line from the snapshot (capitalized mode label via a local `REVIEW_MODE_LABELS` mirror, kind, and the applied-flag text), shown regardless of whether a model call runs. An absent snapshot renders nothing.

- [ ] **Step 4: Run to pass.** `npm run build && node --test test/engine.test.js test/explain.test.js test/client-ui.test.js`. Expected: PASS.

- [ ] **Step 5: Verification.** `npm run typecheck`; `npm run check:drift`.

---

### Task 16: Documentation, release 0.7.0 version, and whole-plan gates

**Files:**
- Modify: `README.md`, `docs/reference.md`, `package.json`, `src/index.ts` (`PLUGIN_VERSION`), `test/release-consistency.test.js`, `test/invariant.test.js`, `test/update-route.test.js`, `test/plugin.test.js`
- Test: none new for the docs themselves (docs-only; a behavior test is objectively not applicable). The existing `test/invariant.test.js` English-only scan already guards the new prose; the version-pin assertions are updated as below.

**Interfaces:**
- Consumes: the shipped behavior from Tasks 1-15.
- Produces: truthful README/reference text for every new field and behavior; every version mirror reads `0.7.0`; release-consistency `CURRENT = '0.7.0'`, `PREVIOUS = '0.6.0'`.

**Steps:**

- [ ] **Step 1: Update `README.md`** (English only):
  - Default table (`README.md:105-117`) and yaml example (`README.md:89-101`): `cooldownTurns` 5, `maxReviewerCallsPerHour` 8; add a `criticalOnly` row (default false) to the config-field table.
  - Note-card bullets (`README.md:127-134`): dismiss reason chips, the related-note digest, the critical-only toggle and hidden indicator, and the provenance line.
  - Feedback/Explain section (`README.md:142-146`): the closed dismiss-reason set, quick-dismiss backoff, repeated-reason rule proposals (Add to instructions / Not now), `auto_closed`, and the Explain provenance snapshot.
  - Privacy bullet (`README.md:163`) and limitations bullet (`README.md:174`): notes themselves stay in-memory and are lost on restart; a bounded set of abstract `knew_it` topic fingerprints plus bounded exact-repeat seen hashes survives restarts in the plugin settings row and contains no note text. Do NOT claim full notes persist.

- [ ] **Step 2: Update `docs/reference.md`** (English only):
  - Limitations (`docs/reference.md:318-319`): the same truthful durable-memory wording as README.
  - Partial touched-path limitation (`docs/reference.md:333`): extend to state that source-touch auto-close is best-effort because paths exist only for tools that define presentation meta.
  - Adaptive cadence (`docs/reference.md:99-102`): defaults 5/8 and the quick-dismiss quiet-streak increment.
  - Feedback resolutions (`docs/reference.md:94-97`): `auto_closed` is host-set and never a client action; `dismissReason` is an additive bounded annotation.
  - Explain (`docs/reference.md:104`): the provenance snapshot rides the existing bounded explain call.
  - Add `criticalOnly` to the reviewer config-field list ONLY (not the update-key table). Add `topicMemory` (bounded JSON string, version 1, settings-row only) to the settings/update-key-style table (`docs/reference.md:291-297`).

- [ ] **Step 3: Bump every 0.7.0 version mirror** (same set as Task 11, now `0.6.0 -> 0.7.0`):
  - `package.json:3`, `src/index.ts:129` `PLUGIN_VERSION` (+ rebuilt `lib/index.js`), `test/release-consistency.test.js:40-41` `CURRENT = '0.7.0'` / `PREVIOUS = '0.6.0'`, `test/invariant.test.js:189`, `test/update-route.test.js:257`, `test/plugin.test.js:399-401`, `README.md:11`/`:76`/`:194-199`, `docs/reference.md:220-227`.
  - Sweep `grep -rn "0\.6\.0" src lib test README.md docs/reference.md package.json cordis.patch.yml` and update any remaining released-artifact pin; leave `docs/harness-reports`/`docs/upstream` history untouched. Confirm no stale `0.5.3`/`0.6.0` literal remains in a released artifact.

- [ ] **Step 4: Run the whole-plan gates.** In order, each must pass: `npm run typecheck` (zero diagnostics); `npm run build` then `npm run check:drift`; `npm test` (includes `test/invariant.test.js` and `test/release-consistency.test.js`); `npm run check:js`; `git diff --check`; `npm run smoke:local`.
  - Coordination caveat: if the unrelated in-progress work from another session is still present and red, the whole-suite gates cannot pass; do not attribute its failures to this plan and do not edit its files. Re-run once that work is absent or also green.

- [ ] **Step 5: Verification.** Confirm every `src/**/*.ts` change carries its rebuilt `lib/**/*.js` in the same uncommitted change set; no hand-edited `lib/`. Leave all changes uncommitted (no owner commit request has been given).

---

## Self-Review Checklist (run before handing the plan to execution)

- [ ] Spec coverage: every §5.1-5.6 and §6.1-6.3 behavior, every §7 doc change, every §8 compatibility rule, and every §9 gate maps to a task above.
- [ ] Review Focus: each of the five failure classes has its test in the owning task (Task 8/9 full-config round-trip + overflow; Task 12 corrupt/future/oversize reset; Task 14 no budget slot / no self-close; Task 5 history/count honest; Task 3 no re-resolve / unknown ignored).
- [ ] Type consistency: `DismissReason`, `StoredResolution`, `NoteProvenance`, `TopicMemoryBlob`, `ConfigView.criticalOnly`, `ClientNote.kind/because/provenance`, and the engine return additions are named identically across tasks.
- [ ] Runnable sketches: every test obeys the Test Helper Contracts (destructured `engineWith`, JSON-string replies, `sessionWith` turn arrays, direct `createEngine` for clock/`topicMemory`, `status().session.*` counters, grounded source paths).
- [ ] Release checkpoints: Task 11 bumps every mirror to 0.6.0 and gates Tasks 1-10; Task 16 bumps to 0.7.0; the final released version is 0.7.0; no version pin is left behind.
- [ ] No scope creep: no new source file, dependency, route family, model call, threshold, or doc work beyond the spec; no git commit step; unrelated in-progress work is neither edited nor attributed.
- [ ] Proportion: implement steps give signatures and spec-pinned values, not full bodies; only the FNV-1a hash, blob eviction, and provenance snapshot carry minimal code.
