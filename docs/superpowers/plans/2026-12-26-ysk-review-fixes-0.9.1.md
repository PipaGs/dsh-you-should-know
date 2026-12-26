# Review Fixes for Double Take 0.9.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close all six Important and three Minor findings from the 2026-12-26 full-range review, then prepare the 0.9.1 version mirrors without changing accepted privacy, Explain, matching, or review-gate contracts.

**Architecture:** Config writes carry the host settings revision and narrow Add/Toggle writes merge only their target field. The Config boundary normalizes bad topic memory; row writes inherit the previous owner's queue so a stale apply cannot write after handoff. Dedupe preserves Unicode letters, topic-memory docs state that tokens can reconstruct notes, and provenance flags travel from prompt construction to delivery. Two small state and UI fixes close the remaining findings; a dated addendum records the historical EOF gate failure instead of rewriting it. Every edit stays uncommitted.

**Tech Stack:** TypeScript 7.0.2 compiled to committed ESM `lib/*.js`, Node >=22.19.0, native `node:test`, npm scripts, schemastery `Config`, and the existing VM-loaded browser client.

**Specs and review input:**
- [Local-only metrics design](../specs/2026-12-26-ysk-local-metrics-design.md)
- [README localization design](../specs/2026-12-26-ysk-readme-localization-design.md)
- [ChatGPT full-range review result](../../../.superpowers/sdd/2026-12-26-ysk-local-metrics-and-readme/chatgpt-full-range-review-result.md) (verdict: With fixes; Critical 0, Important 6, Minor 3)
- [DSH Settings API used as the revision source](/Users/pipags/work/deepseek-harness/packages/settings/settings/src/index.ts): `describe()` returns descriptors with `ns` and `revision`; `update(ns, patch, expectedRevision?)` and `replace(ns, section, expectedRevision?)` throw a conflict with `code === 'SETTINGS_CONFLICT'`.

## Global Constraints

- Work in `/Users/pipags/work/dsh-you-should-know/.agents/worktrees/ysk-feedback-memory/.agents/worktrees/ysk-double-take/.agents/worktrees/ysk-local-metrics` on branch `ysk-review-fixes`, baseline `6444ca8`. All baseline line numbers below are from `6444ca8`; after an earlier task moves code, locate the named symbol.
- Work stays uncommitted. Do not commit, push, tag, release, rename the repository, or publish. Do not add `CHANGELOG` or a lockfile.
- Make only the fixes named in the review verdict. No unrelated refactor, feature, dependency, network call, or test weakening. Do not change the accepted local-only metrics/privacy model, Explain finish reasons, exact-only matching for notes over 64 tokens, or review gate semantics.
- Do not edit historical artifacts. `docs/superpowers/specs/*` and `docs/superpowers/plans/2026-12-25-dsh-double-take-rename.md` keep their bytes. `docs/reference.md` and the four READMEs are live contracts and are updated. Minor 3 gets a new dated English addendum only.
- Source is `src/*.ts` only; never hand-edit `lib/*.js`. Run `npm run build` after every source edit. Tests import `lib/*.js`, so always build before running tests after an implementation edit.
- Every new or edited repository-facing string is English. The only non-English prose is in `README.ru.md`, `README.zh-CN.md`, and `README.es.md`, which receive faithful translations of the same privacy and behavior contract.
- Keep the exact interfaces below consistent across tasks. Do not rename a consumed symbol in only one task. Tests named below are required and must be added before the implementation that makes them pass.
- No gate may be weakened. The full historical range gate has a known failure; report the real exit code and do not claim it passed.

## Review Focus

1. **Settings write races and lost pins (Important 1).** A one-sided provider or model pin must survive a critical-only toggle. Concurrent Add and Toggle must not overwrite one another. Revision-aware full writes must not turn a stale form into a fresh overwrite. Pinned by Task 1 server tests in `test/config.test.js` and client conflict tests in `test/client-hooks.test.js` and `test/client-ui.test.js`.
2. **Corrupt topic memory must not block startup (Important 2).** A non-string or oversized `topicMemory` must normalize to the empty string at the Config schema boundary while other fields and route registration survive. Pinned by `test/plugin.test.js`: `Config resets corrupt and oversized topicMemory so apply still registers routes`.
3. **Stale apply instance must not overwrite newer metrics (Important 3).** Two real `apply` instances share one settings row. The new owner waits for an already-sent old write, and an old queued write that has not started never reaches settings. Pinned by `test/plugin.test.js`: `a new apply instance waits for the previous owner's in-flight row write before writing its newer metrics` and `a stale queued write from a disposed apply instance never reaches settings and the new owner remains last`.
4. **Unicode dedupe meaning and old keys (Important 4).** Different non-English notes with the same digit are different; identical notes still dedupe after restart; old collapsed hashes do not suppress the new keys. Pinned by `test/core.test.js`: `dedupeKey keeps distinct non-English notes with the same digit`, and `test/engine.test.js`: `non-English notes dedupe after restart and old collapsed hashes do not suppress them`.
5. **Truthful topic-memory privacy promise (Important 5).** The live docs and translations say plainly that normalized topic tokens may reproduce the acknowledged note body, including short and CJK notes. Pinned by `test/plugin.test.js`: `short CJK note tokens can reproduce the acknowledged note body while local metrics stay text-free` plus the updated existing acknowledgement assertion.
6. **Provenance came from the wrong config moment (Important 6).** Flags recorded on a note must be the flags used when the prompt was built, even if config changes between send and delivery. Pinned by `test/engine.test.js`: `provenance uses prompt-time flags when instructions and custom prompt change during the request`.
7. **False unsaved state after a successful save (Minor 1).** If an earlier write failed and a newer queued blob equals the successful full-save blob, acknowledgement clears pending and reports saved. Pinned by `test/config.test.js`: `a successful full save acknowledges the queued metrics blob after an earlier failed write instead of leaving unsaved state`.
8. **Add stays blocked after instructions shrink (Minor 2).** The dock rechecks the limit when settings change while the proposal remains mounted. Pinned by `test/client-ui.test.js`: `Add becomes enabled when settings shrink instructions while the dock stays mounted`.
9. **Historical EOF range gate (Minor 3).** `git diff --check 73b715d..6444ca8` really exits 2 for a blank line at EOF in the old rename plan. Do not edit that plan; add the dated English addendum and record the actual result. Pinned by Task 9 and the final gate evidence.

## Task Map

| Task | Finding | Delivers | Main tests |
|---|---|---|---|
| 1 | Important 1 | Host revisions, narrow config patches, serialized conflict-safe Add/Toggle/Save | `test/config.test.js`, `test/client-hooks.test.js`, `test/client-ui.test.js` |
| 2 | Important 2 | Forgiving `topicMemory` schema boundary | `test/plugin.test.js` |
| 3 | Important 3 | Ownership-owned row writer queue across real apply instances | `test/plugin.test.js`, `test/config.test.js` |
| 4 | Important 4 | Unicode-aware dedupe with explicit legacy-key behavior | `test/core.test.js`, `test/engine.test.js` |
| 5 | Important 5 | Truthful privacy contract and CJK regression | `test/plugin.test.js`, live docs/translations |
| 6 | Important 6 | Prompt-time provenance snapshot | `test/engine.test.js` |
| 7 | Minor 1 | Correct acknowledgement of equal queued metrics blob | `test/config.test.js` |
| 8 | Minor 2 | Recheck Add limit after settings change | `test/client-ui.test.js` |
| 9 | Minor 3 | Dated historical EOF addendum and honest range evidence | addendum review |
| 10 | Docs for 1,2,3,4,6 | Live reference, READMEs, and translations match the fixes | docs tests |
| 11 | Release | 0.9.1 version mirrors and rebuilt `lib` | release/rename/invariant/update tests |
| 12 | All | Final gates and evidence | all commands |

---

### Task 1: Revision-aware config writes and targeted Add/Toggle patches

**Files:**
- Modify: `src/core.ts` — `SettingsService` (427-430), `ValidateResult` and `ConfigHandlerOptions` (446-460), `configView` (3694-3712), `createConfigHandlers` validation/response/write paths (3869-3971).
- Modify: `src/index.ts` — `HostSettings` (41-45) already exposes optional `describe?: () => unknown`; add only the optional third `expectedRevision?: number` parameter to `update` and `replace`; pass the real settings object with the extended shape.
- Modify: `src/client.ts` — `ConfigPayload` (433-440), `ConfigWriteBody` / `ConfigWritePayload` / `postConfig` (543-585), `configWritePayload` / `ruleConfigPayload` (593-621), rule limit effect (1604-1626), `addRuleProposal` (1752-1781), `toggleCriticalOnly` (1804-1825), settings load/save (2466-2570).
- Test: `test/config.test.js`, `test/client-hooks.test.js`, `test/client-ui.test.js`.

**Interfaces:**
- Consumes: host `settings.describe()`, `settings.update(rowId, patch, expectedRevision?)`, `settings.replace(rowId, section, expectedRevision?)`; existing `createConfigHandlers` `serializedWrite` and `preserveFields`.
- Produces: `readSettingsRevision(settings, rowId): number | undefined` and `isSettingsConflict(error): boolean` in `src/core.ts`; `SettingsService` gains `describe?: () => unknown`; `HostSettings` already exposes optional `describe`; add only the optional third `expectedRevision?: number` parameter to `update` and `replace`.
- Produces: GET `/api/dsh-double-take/config` response gains optional `revision: number`; POST accepts optional top-level `expectedRevision`; optional patch request `{ "patch": { "additionalInstructions"?: string, "criticalOnly"?: boolean }, "expectedRevision"?: number }`. A conflicting write returns `409` with `{ ok: false, error: "stale-config" }`.
- Client: `ConfigPayload` gains optional validated `revision`; add `ConfigPatchPayload` `{ patch: { additionalInstructions?: string; criticalOnly?: boolean }; expectedRevision?: number }` and widen `postConfig` to accept `ConfigWritePayload | ConfigPatchPayload`. Settings keeps the revision from the same GET that populated its form; Add and Toggle read a fresh payload and send its revision. Add/Toggle retry once after a stale conflict; Save does not auto-retry.

**Implementation rules:**
- Read `revision` from the synchronous `settings.describe()` descriptor whose `ns === rowId`. Return `undefined` when describe is absent, throws, has no matching descriptor, or the revision is not a non-negative integer. Omit the field when undefined. Do not require describe for writability.
- Validate optional `expectedRevision` as a non-negative integer; invalid values are `400` `invalid-config`. Pass the revision to `settings.update`/`replace` only when present. Existing hosts and test doubles without describe keep working.
- Full POST keeps today's body, `mode`, `provider/model` rules, compose rules, `preserveFields()` inside the serialized slot, and automatic `replace` versus pinned `update`. Pass `expectedRevision` as the third argument. On `SETTINGS_CONFLICT` return `409` `stale-config`, do not call `engine.updateConfig`, do not acknowledge metrics. Other settings errors keep `409` `read-only`.
- A patch body is accepted only when it has own key `patch`, a plain patch object with at least one and only keys from `additionalInstructions` and `criticalOnly`, valid existing bounded text/strict boolean values, and no full-config top-level fields. Validate it with the same validators; unknown keys, empty patch, or invalid values are `400` `invalid-config`. The user-bounded text rule stays 2000 characters and NUL-free.
- Inside `serializedWrite`, a patch calls only `settings.update(rowId, patch, expectedRevision)`. It never calls `replace` or `preserveFields()`; the host merge preserves an omitted provider or model pin and all other row fields. On success call `engine.updateConfig({ ...engine.config(), ...patch })`, not `updateConfig(patch)` alone, then return the normal payload with fresh revision and config. A patch never carries `localMetrics` and does not acknowledge metrics.
- Client Add and Toggle no longer send full config writes. Both make a fresh GET, use its valid revision only when present, and POST a narrow patch. On `stale-config` retry once: GET again, recompute Add's instructions from the fresh `additionalInstructions`, recheck the 2000-character limit, then POST with the fresh revision. If Add would exceed the limit after retry, set `checked` and `overLimit` and do not send. A second conflict shows `Add failed: stale-config` or `Critical only failed: stale-config`. Preserve existing owner/key guards and busy state. Toggle retries the same intended boolean; Add must never resend stale instructions.
- Settings Save stays a full `ConfigWritePayload` and includes `expectedRevision` from the revision captured with the config GET that populated the form (and refreshed from each successful response). Do not fetch a fresh revision at Save time: a stale form must conflict rather than overwrite a newer Add. On `stale-config` show `Save failed: stale-config` and keep the form and user input; a later manual Save may retry. Update revision state on load, focus/visibility refresh, and successful save.
- Update existing tests that assert the old full payload for Add/Toggle. Settings Save still asserts a full payload, now with `expectedRevision` when the backend supplies one. No revision field is required from hosts without describe.

- [ ] **Step 1: Write failing tests.** In `test/config.test.js` extend the settings double (37-55) with a stored row, `describe()` revision, and third-argument conflict checks. Add cases: GET exposes the host revision and full POST passes `expectedRevision` to the owning write; a targeted `criticalOnly` patch preserves a provider-only pin and a model-only pin across a settings toggle; a stale expected revision returns `409 stale-config` without changing the live engine; invalid revisions and invalid/extra patch keys are `400` with no write; a targeted Add patch changes only instructions and a targeted Toggle patch changes only `criticalOnly`. In `test/client-hooks.test.js` and `test/client-ui.test.js` replace old full-payload Add/Toggle expectations with narrow patch expectations, test one conflict retry that recomputes from fresh instructions, and cover Add-then-Toggle and Toggle-then-Add both surviving with a one-sided pin unchanged. Name the race tests `Add to instructions retries once after a stale-config conflict and keeps a concurrent critical-only toggle` and `critical-only toggle retries once after a stale-config conflict and keeps concurrent instructions`.
- [ ] **Step 2: Run the focused tests against baseline `lib` and confirm the new expectations fail.** `node --test test/config.test.js test/client-hooks.test.js test/client-ui.test.js`. Do not edit `lib` by hand.
- [ ] **Step 3: Implement** the server revision/helper and patch validation/writes, then the client payload, revision state, conflict retry and Save behavior. Keep `serializedWrite` and `preserveFields` intact.
- [ ] **Step 4: Build and verify.** Run `npm run build`, then the same focused test command; also run `node --test test/plugin.test.js` because `src/index.ts` changed. Confirm both one-sided pins, both conflict retry orders, and the old no-describe doubles pass.

---

### Task 2: Normalize corrupt topicMemory at the Config schema boundary

**Files:**
- Modify: `src/index.ts` — `Config` `topicMemory` at 181; import `MAX_TOPIC_MEMORY_CHARS` from `./feedback.js` (constant at `src/feedback.ts:194`).
- Test: `test/plugin.test.js` — extend the schema/apply coverage next to the oversized `localMetrics` case at 1727-1762.

**Interfaces:**
- Consumes: `MAX_TOPIC_MEMORY_CHARS = 8192` and the existing `z.transform(...).volatile().default('')` pattern used for `localMetrics` at `src/index.ts:186`.
- Produces: `topicMemory` schema is `z.transform(z.any(), (value) => typeof value === 'string' && value.length <= MAX_TOPIC_MEMORY_CHARS ? value : '').volatile().default('')`.

**Implementation rules:**
- Keep `localMetrics` behavior unchanged; this finding is only `topicMemory`. A non-string, non-plain, null, or over-8192-character value becomes `''` at validation time. A valid string at or below the limit is unchanged, including its existing stored blob.
- Normalization must not write to settings, clear other configured fields, or prevent `apply` from registering its routes. Other fields such as provider, model, `minDeltaChars`, and `cooldownTurns` keep their validated values.

- [ ] **Step 1: Write the failing test** `Config resets corrupt and oversized topicMemory so apply still registers routes`. Assert real `Config(...)` accepts `'x'.repeat(8193)`, `7`, an object/array, and `null` as `''`; keeps a valid blob unchanged; and after passing the validated config into `apply` the notes, config, and metrics routes still register while no settings write happens merely from normalization and other settings are preserved.
- [ ] **Step 2: Run** `node --test test/plugin.test.js` and see the old schema reject the bad values before the protective parser.
- [ ] **Step 3: Implement** the forgiving `topicMemory` schema and keep the existing volatile/default behavior.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/plugin.test.js`; confirm route registration and other settings survive.

---

### Task 3: Tie the row write queue to row ownership

**Files:**
- Modify: `src/index.ts` — `createSerializedRowWriter` (130-137), `OWNER_KEY`/`OwnershipToken`/`claimOwnership`/`releaseOwnership` (203-226), `apply` serializer creation (326) and teardown (416-428).
- Test: `test/plugin.test.js` — update the existing process-global ownership test at 1055-1080 (old assertion at line 1073), add two-real-`apply`-instance tests via `makeCtx` and a stale-disposer regression; keep the existing serialization test at 1764 and update-checker-outside-queue test at 2055. `test/config.test.js`:810 exercises the no-argument serializer.

**Interfaces:**
- Produces: `interface OwnershipToken { active: boolean; queue: Promise<unknown> }`; `createSerializedRowWriter(owner?: { active: boolean; queue: Promise<unknown> }): <T>(work: () => Promise<T>) => Promise<T>` in `src/index.ts`. Calling it with no owner keeps today's standalone behavior.
- `claimOwnership(): OwnershipToken | null` returns `null` while the registry token is active; when the prior token is inactive it installs a fresh active token whose `queue` is `existing?.queue ?? Promise.resolve()`. `releaseOwnership(token): void` deactivates only when `ownership[OWNER_KEY] === token`: it then sets `token.active = false`, leaves the inactive token as the queue tail carrier, and never deletes the registry entry. A stale disposer for an older token therefore cannot deactivate or clear a newer owner. `apply` passes its ownership token to `createSerializedRowWriter(token)`.

**Implementation rules:**
- With an owner, reject before enqueueing when `!owner.active`. Append each accepted task to `owner.queue`. At the head, re-check `owner.active` immediately before calling `work()`; if inactive, reject with an error whose message is `row owner changed` and never call settings. Update `owner.queue` to a settled-to-`undefined` tail after both fulfillment and rejection.
- `releaseOwnership(token)` must guard deactivation by identity: `if (ownership[OWNER_KEY] === token) token.active = false`. It must not delete the registry entry. A late old disposer after a new claim is therefore a no-op and cannot clear or deactivate the newer token; claim overwrites the inactive carrier with a fresh token inheriting the queue tail.
- A new owner starts from the prior tail, so its first write waits for an old task already executing `settings.update` to settle. That old task is allowed to finish; it cannot be canceled. An old task still queued behind it reaches its head after release, sees the old token inactive, and skips the write. This prevents both the old metrics race and an old queued topicMemory write from overwriting the new owner.
- All three serialized writers (metrics store 342-347, topicMemory persistence 351-359, config handler 507) must use the token-owned writer. Keep existing caller handling: metrics reports its own failure, topic persistence catches quietly, and config's existing catch keeps its status. Leave the update checker's direct persist at 391-406 outside this queue, as the accepted metrics spec says; do not add a generic settings lock.
- Keep `createSerializedRowWriter()` without an argument working for direct callers.

- [ ] **Step 1: Write failing tests with two real apply instances and one shared settings row.** Cover (a) old owner starts a `localMetrics` settings write carrying jobs=1 and holds its deferred; dispose the old owner, apply a new owner, trigger its review with jobs=2; the new owner's settings write must not be called until the old deferred settles, and the final row is the new owner's jobs=2 metrics. (b) While the old owner's first write is pending, queue an old `topicMemory` write; after the handoff and new owner write, resolve the old first write; the old queued `topicMemory` update must never be called and the final row must remain the new owner's data. Name them `a new apply instance waits for the previous owner's in-flight row write before writing its newer metrics` and `a stale queued write from a disposed apply instance never reaches settings and the new owner remains last`. Assert settings updates happen in the required order, not merely eventual values. Also update the existing global ownership test (`test/plugin.test.js:1055-1080`): after `first.disposeAll()`, assert the retained registry token is defined and `active === false` (not `undefined`), and that a third `apply` can claim a fresh active token and register listeners. Add the regression `a stale disposer cannot deactivate a newer ownership token`: dispose the first owner to leave its inactive carrier, apply a third owner that claims the fresh active token, call the old `first.disposeAll()` again, and assert `globalThis[Symbol.for('dsh-double-take.reviewer-owner')]` is still the third owner's token with `active === true` and its listeners intact; clean up all claims.
- [ ] **Step 2: Run** `node --test test/plugin.test.js` and see the per-apply queue let the stale write land after the new owner or start before the old write settles.
- [ ] **Step 3: Implement** the ownership-owned queue, claim/release handoff, identity-guarded deactivation, and pass the token in `apply`. Preserve the standalone serializer behavior and keep formerly active claims inactive as queue carriers.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/plugin.test.js test/config.test.js`; keep the updated global-ownership test, stale-disposer regression, old single-instance serialization, and update-checker cases green.

---

### Task 4: Preserve Unicode meaning in dedupe keys and define legacy behavior

**Files:**
- Modify: `src/core.ts` — `dedupeKey` at 1648 and its durable use around 1932/2665 (no storage format change).
- Test: `test/core.test.js` — `dedupeKey` cases at 502-510; `test/engine.test.js` — restart/dedupe cases around 606 and 1800-1905.

**Interfaces:**
- Produces: `dedupeKey(note: unknown): string` keeps non-ASCII letters, combining marks, and numbers. For a trimmed note, normalize with `NFKC`, lowercase, replace every run outside `[\p{L}\p{M}\p{N}]` (Unicode property escapes, `/gu`) with one space, trim and collapse whitespace. If the result is empty, keep the existing trimmed lowercase 200-character fallback so punctuation-only notes still behave as before. ASCII keys remain exactly as before (for example `Use HTTPS!!` -> `use https`, `!!!` -> `!!!`).
- Consumes: `seenHash` and topic token/hash storage in `src/feedback.ts` unchanged. No blob version bump, no migration, no rewriting old hashes or topics.

**Implementation rules:**
- Different non-English notes that used to collapse (for example two Chinese notes both containing the digit `1`) must get different keys and both deliver. Identical normalized non-English notes must produce the same key and dedupe after a fresh engine simulates a restart from the serialized durable blob. Preserve combining marks so accented text is not split or lost.
- Legacy policy: unchanged ASCII keys still match their old hashes. Old collapsed non-English hashes such as the hash of `1` remain inert exact-only entries; they must not suppress a new Chinese note. Old non-ASCII hashes from the old fallback (which kept punctuation/case) may differ from the new key; an identical note can therefore appear once after upgrade and then be recorded under the new key. Old topics are not rewritten or deleted. Document this policy in Task 10; do not silently migrate.

- [ ] **Step 1: Write the failing tests.** Add `dedupeKey keeps distinct non-English notes with the same digit` to `test/core.test.js` (two Chinese sentences sharing `1` differ; identical Chinese text equals; punctuation/case collapse on Latin remains; ASCII expectations stay). Add `non-English notes dedupe after restart and old collapsed hashes do not suppress them` to `test/engine.test.js` using `createEngine` and real serialized durable memory: different Chinese notes with the same digit both deliver after restart; the identical Chinese note is suppressed in a new session; a seeded version-1 blob with `seenHash('1')` and a legacy collapsed topic does not suppress either new note; a seeded ASCII seen hash still suppresses its exact ASCII repeat.
- [ ] **Step 2: Run** `node --test test/core.test.js test/engine.test.js` and see the Chinese pair collapse to `1` under the current regex.
- [ ] **Step 3: Implement** the Unicode-aware normalization while keeping the fallback and all storage code unchanged.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/core.test.js test/engine.test.js test/feedback.test.js`; confirm old ASCII and punctuation-only tests remain green.

---

### Task 5: State the truthful topicMemory privacy contract and test short CJK notes

**Files:**
- Modify: `src/feedback.ts` only if needed for a clarifying comment; do not change tokenization or fuzzy matching. The reviewed behavior is at 45-53 and 383-392.
- Modify: `docs/reference.md` — `topicMemory` row 314-317 and privacy paragraph 504 (also the live `topicMemory` wording elsewhere if it repeats the false promise).
- Modify: `README.md`, `README.ru.md`, `README.zh-CN.md`, `README.es.md` — `Local metrics and privacy` section around 85-97.
- Test: `test/plugin.test.js` — replace the false assertion at 1585-1590; add a short/CJK acknowledgement capture.

**Interfaces:**
- Consumes: `rawTokens` / `fingerprintTokens` in `src/feedback.ts:45-53` and `createDurableTopicMemory`; unchanged serialization remains the version-1 `topicMemory` JSON.
- Produces: no runtime behavior change. The contract becomes: `topicMemory` stores normalized tokens reconstructed from notes acknowledged with `Knew it`; those tokens can reveal the note body, and for short notes or CJK text a single token can reproduce the whole normalized body. `localMetrics` still has no note text, and no telemetry is added.

**Implementation rules:**
- Remove every unconditional "no full note text or excerpt is stored" or equivalent promise for `topicMemory` from live docs and translations. State the limitation plainly in English and translate accurately into Russian, Chinese, and Spanish. Keep the code's fuzzy matching and 64-token cap unchanged; do not choose a behavior change in this fix.
- The false review example `请先备份数据库。` must be covered: after `knew_it` the stored blob contains reconstructable token(s) that reproduce the normalized note body (punctuation/space normalization may differ), even when that is the whole note. Assert that fact, not its absence. Keep `localMetrics` assertions text-free.
- Update the existing English assertion at `test/plugin.test.js:1585-1590` to assert normalized reconstructable topic words, not absence of full text. Existing long-English behavior and fuzzy tests stay unchanged.

- [ ] **Step 1: Write the failing privacy test** `short CJK note tokens can reproduce the acknowledged note body while local metrics stay text-free`: acknowledge a short CJK note through the real route/engine path with `knew_it`, capture the `topicMemory` settings blob, assert its topic tokens include or reconstruct the normalized body (one token may equal the whole body), and assert the `localMetrics` blob contains no note text. Adjust the existing assertion to match the truthful contract.
- [ ] **Step 2: Run** `node --test test/plugin.test.js` with the baseline behavior/old wording to see the assertion exposing the false promise.
- [ ] **Step 3: Update the docs and translations** with the contract above; keep `localMetrics` and telemetry statements intact and keep all four versions structurally consistent.
- [ ] **Step 4: Build and verify.** `npm run build`, then `node --test test/plugin.test.js test/readme-localization.test.js` and inspect all five live docs for removed false promises and translated equivalents. No behavior change test should need a source edit beyond optional comment.

---

### Task 6: Capture provenance flags from the prompt snapshot, not delivery

**Files:**
- Modify: `src/core.ts` — `SessionState` fields at 536-543, initialization around 2388-2403, prompt build at 2498-2506, note delivery at 1962-1969, cleanup at 2579.
- Test: `test/engine.test.js` — existing provenance tests at 1908-1948 and `fakeLlm` helper at 72-99.

**Interfaces:**
- Produces: two `SessionState` boolean fields (for example `reviewInstructionsApplied` and `reviewCustomPromptApplied`), initialized false and assigned in the same synchronous block that reads the configuration and calls `buildReviewerSystemPrompt`. `deliverNote` reads these fields into `note.provenance.instructionsApplied` and `note.provenance.customPromptApplied`, never the live config. `mode` and `kind` keep their current prompt-time/delivery values.
- Consumes: `buildStrictnessSection` conditions: additional instructions apply when `additionalInstructions.trim() !== ''`; the custom prompt applies only when the effective profile id is `custom` and `customReviewerPrompt.trim() !== ''`. Do not change `buildReviewerSystemPrompt` or any Explain finish reason.

**Implementation rules:**
- Compute the flags from the same local configuration values used to construct the prompt, immediately alongside `state.reviewMode`. Store them before any await. Keep them through the request and delivery; clear or reset only when the review settles after delivery. If a review is filtered or emits no note, no provenance is stored. Existing delivery-after-config-change tests keep their semantics; only the moment the flags are snapped changes.
- If a config change happens after prompt construction but before delivery, the note records the original prompt's flags in both directions: adding instructions or a custom prompt mid-flight must not mark the note applied; removing them mid-flight must not mark it unapplied. Config changes after delivery still never alter stored provenance.

- [ ] **Step 1: Write the failing test** `provenance uses prompt-time flags when instructions and custom prompt change during the request` in `test/engine.test.js`. Use a deferred fake LLM that exposes when the first request has been sent and pauses before the note resolves. Start with blank instructions (and separately blank/custom prompt settings), change config via `engine.updateConfig` while the request is in flight, release the result, and assert `note.provenance` reflects what the prompt actually contained; cover the inverse removal direction too. Confirm the prompt string seen by the fake matches those flags.
- [ ] **Step 2: Run** `node --test test/engine.test.js` and see delivery-time reads fail the in-flight cases.
- [ ] **Step 3: Implement** prompt-time snapshot fields and use them in `deliverNote`. Leave existing mode, kind, delivery, and finish semantics alone.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/engine.test.js test/explain.test.js test/strictness.test.js`. All prior provenance tests stay green.

---

### Task 7: Clear false unsaved state when a successful full save persists the queued blob

**Files:**
- Modify: `src/core.ts` — `acknowledgeLocalMetricsPersisted` at 1792-1797, using the write state around 1740-1790.
- Test: `test/config.test.js` — acknowledgements at 591-637 and the older-pending case at 639-734.

**Interfaces:**
- Produces: `acknowledgeLocalMetricsPersisted(blob: string): void` behavior: when the confirmed blob equals the current serialized metrics, it may clear a pending blob equal to that confirmed blob, and reports `saved`, provided no in-flight write carries a different blob and no pending blob differs. A newer pending or in-flight different blob still keeps the state pending/unsaved. Existing same-blob and stale-blob semantics remain.
- Consumes: full config save handler's `engine.acknowledgeLocalMetricsPersisted(patch.localMetrics)` after a successful settings write (`src/core.ts` around 3922-3969).

**Implementation rules:**
- Reproduce the reported transition: write A is in flight and fails; blob B arrived while A was in flight and is queued as pending; state is `unsaved`. A later successful full settings save persists exactly B and returns `200`. Acknowledgement of B must clear the pending entry and set `saved` instead of returning early because some pending blob exists. It must not start a duplicate write for B.
- Do not clear pending when it differs from the confirmed blob, and do not claim saved while a conflicting write is in flight. Existing test where an old acknowledged blob leaves newer pending data remains exactly green.

- [ ] **Step 1: Write the failing test** `a successful full save acknowledges the queued metrics blob after an earlier failed write instead of leaving unsaved state`: drive the store with a rejected A and queued B, perform the config POST whose stored row carries exact B, assert `200`, assert the metrics storage state becomes `saved`, pending is cleared, and no extra store write starts for B. Keep a companion negative check for a different pending blob.
- [ ] **Step 2: Run** `node --test test/config.test.js` and see the early pending guard leave `unsaved` after 200.
- [ ] **Step 3: Implement** the narrow acknowledgement condition described above.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/config.test.js test/metrics-persistence.test.js`; preserve the older-pending and failed-write tests.

---

### Task 8: Recheck the Add-to-instructions limit when settings shrink

**Files:**
- Modify: `src/client.ts` — config-changed event constant/helper near other module constants; the rule-proposal effect at 1604-1626; announce after successful settings save around 2524-2570 (and only on success).
- Test: `test/client-ui.test.js` — window mock at 249-302, returned env helper around 371-390, existing over-limit Add test at 2984-3002.

**Interfaces:**
- Produces: a window event named `dsh-double-take:config-changed` dispatched after a successful settings save, and a listener in the mounted-dock rule limit effect that re-runs the same `appendRuleSentence(...).length > MAX_ADDITIONAL_INSTRUCTIONS_CHARS` check using a fresh `fetchConfig()`. Event dispatch is guarded when `window`/`Event` is absent. The check remains bound to the same session, proposal key, cancellation flag, and stale-result guard.
- Test harness: window mock gains `dispatchEvent(event)` that invokes `windowListeners[event.type]`; sandbox supplies an `Event` class; expose `fireConfigChanged()` (and remove the listener on unmount). No polling or new dependency.

**Implementation rules:**
- When the effective additional instructions shrink below the limit after the proposal was already marked `overLimit`, the event recheck sets `checked` true and `overLimit` false so the Add button enables without remounting the dock. If they grow, it sets `overLimit` true so Add disables. The Add click continues to re-fetch and recheck before posting; never trust a stale enabled button to bypass the 2000-character bound.
- The event is an in-process UI refresh only; it does not write config. Settings save dispatches only after the posted save succeeds; a failed save does not change the limit check. Existing initial over-limit behavior and proposal-key guards stay unchanged.

- [ ] **Step 1: Write the failing regression** `Add becomes enabled when settings shrink instructions while the dock stays mounted`. Mount the dock with a proposal and a config at exactly 2000 characters, await the initial check and assert Add is disabled and the over-limit explanation is shown. Change the backend config to a shorter value without remounting, call the event helper, flush, and assert Add is enabled and the warning disappears; shorten further, click Add, and assert the posted narrow payload uses the fresh shorter instructions plus the sentence. Add the inverse grow case if it fits the same fixture.
- [ ] **Step 2: Run** `node --test test/client-ui.test.js` and see no recheck without the new event subscription.
- [ ] **Step 3: Implement** the event dispatch on successful save, listener/recheck in the effect, cleanup, and test harness event plumbing.
- [ ] **Step 4: Build and verify.** `npm run build` then `node --test test/client-ui.test.js test/client-hooks.test.js`; confirm Add still refuses past 2000 and Toggle/Save conflict behavior from Task 1 works.

---

### Task 9: Record the historical EOF failure without rewriting the rename plan

**Files:**
- Create: `docs/harness-reports/ysk-review-fixes-0.9.1-20261226/historical-rename-plan-eof-addendum-20261226.md`.
- Read only: `docs/superpowers/plans/2026-12-25-dsh-double-take-rename.md:656`. Do not edit it, delete its blank line, or reformat the historical plan.

**Interfaces:**
- Consumes: `AGENTS.md` `Historical artifacts and corrections` and the review's Minor 3.
- Produces: an English dated addendum that names the original artifact and date, states the facts, records the process deviation, and links to `AGENTS.md`. No source or behavior change.

**Implementation rules:**
- State the exact baseline result: `git diff --check 73b715d..6444ca8` exits `2` and reports only `docs/superpowers/plans/2026-12-25-dsh-double-take-rename.md:656: new blank line at EOF`. Plain `git diff --check` on the clean baseline exits `0` but does not inspect that commit range; it is not evidence the range passed.
- Record that `AGENTS.md` forbids silently rewriting the historical artifact, so this corrective change does not touch it; only the owner could explicitly authorize an in-place EOF change. The new work must pass `git diff --check 6444ca8 --` (tracked worktree diff against baseline) and no newly created file may carry trailing whitespace or miss its final newline. The full old range stays honestly failing until the owner decides. The addendum itself is the permitted correction, not an edit of history.
- The final report and gate record must repeat the actual `git diff --check 73b715d..6444ca8` exit code `2` and the one finding; never substitute a clean plain `git diff --check` for the range result.

- [ ] **Step 1: Read** the original EOF lines and `AGENTS.md` historical-artifact rule; do not change the original.
- [ ] **Step 2: Write** the dated English addendum with the addendum label, original artifact name/date, facts, deviation, and link to `../../../AGENTS.md`. State that no in-place edit is authorized.
- [ ] **Step 3: Check the new artifact and old range.** Run the two commands and record actual exit codes/output; confirm `git diff --check 6444ca8 --` covers tracked edits and that the new untracked addendum/plan have no trailing spaces and end with a newline.

---

### Task 10: Align live reference, READMEs, and translations with the corrected contracts

**Files:**
- Modify: `docs/reference.md` — line 34 dedupe wording; 109, 355, 367 provenance wording; 314-317 and 504 topic-memory privacy; the row-writer concurrency paragraph around 496; add the config revision/patch contract next to the config field/route documentation; add the schema reset wording for `topicMemory` near its field row.
- Modify: `README.md`, `README.ru.md`, `README.zh-CN.md`, `README.es.md` — `Local metrics and privacy`.
- No historical specs/plans. No source behavior edit beyond comments already in Tasks 1-8.

**Interfaces:**
- Produces documentation matching Tasks 1-6: revision-aware full writes; `409 stale-config`; narrow `additionalInstructions`/`criticalOnly` patch through `settings.update` preserving one-sided pins; ownership-tied queue with in-flight completion and skipped stale queued writes; Unicode NFKC letter/mark/number dedupe and legacy entries left inert/unmigrated; prompt-time provenance flags carried unchanged through delivery; forgiving `topicMemory` schema; truthful topic-token reconstruction.
- Preserves all unaffected contracts: local metrics/telemetry privacy, no full note storage promise only for metrics, accepted Explain finish reasons, exact-only long-note matching, review gates, token caps, 0.9.0 historical notes not touched (the version bump task handles current live version literals).

**Implementation rules:**
- `docs/reference.md:34`: say normalization is NFKC + lowercase, keeps Unicode letters, marks and numbers, collapses other runs; ASCII keys are unchanged; older stored hashes/topics remain and are not migrated; old collapsed non-English hashes are inert exact-only legacy entries. Do not claim all old keys map to new ones.
- Provenance paragraphs (109, 355, 367): replace "delivery-time" with "prompt-time" and explain the flags are snapshotted from the config used to build that prompt and carried to the note at delivery; config changes between request send and delivery or after delivery do not alter them. Keep finish-reason prose unchanged.
- Privacy lines 314-317 and 504: remove every "no full note text or excerpt" promise for `topicMemory`. Say normalized tokens may reproduce the acknowledged note body, including the whole normalized body for short notes or CJK text; `localMetrics` remains aggregate counters only and no telemetry exists. Update `README.md` and all three translations with the same sentence; keep the README structure/anchors/fences valid and translate accurately rather than copying English.
- Add the client/server protocol contract succinctly near the config reference: GET may include `revision` from host `describe`; full POST accepts `expectedRevision`; Add/Toggle use `{ patch: { additionalInstructions? | criticalOnly? }, expectedRevision? }`; settings `update` merges target field and preserves pins; conflict returns 409 `stale-config` and leaves the engine unchanged; settings Save retries manually, Add/Toggle once. Mention serialized ownership queue and stale-token behavior near `496`. Add `topicMemory` wrong-type/oversized reset at the schema boundary near `314`.
- Do not edit historical wording in specs or `docs/harness-reports` (except the new Task 9 addendum). Tests for docs remain structural; no fabricated test claims.

- [ ] **Step 1: Update English live docs** in `docs/reference.md` and `README.md` with all contract changes from Tasks 1-6. Remove only the false topic-memory promises, not the true metrics/telemetry promises.
- [ ] **Step 2: Update the three translations** with equivalent privacy and contract details; verify headings, code fences, links, and version/install lines stay structurally consistent.
- [ ] **Step 3: Verify** with `node --test test/readme-localization.test.js test/repository-language.test.js test/release-consistency.test.js` (before/after version bump is expected until Task 11), plus targeted grep for `no full note text or excerpt` / `full note text` / `delivery-time` in live docs. Do not edit historical hits. Record any temporary Task 11 version expectation plainly; do not weaken tests.

---

### Task 11: Set the 0.9.1 version mirrors and rebuild generated lib

**Files:**
- Modify: `package.json:3`; `src/index.ts:143` `PLUGIN_VERSION`.
- Modify live docs: `README.md:9,28`; `README.ru.md:11,30`; `README.zh-CN.md:11,30`; `README.es.md:11,30`; `docs/reference.md:225-227,243,500,528`.
- Modify tests: `test/release-consistency.test.js:40` (`CURRENT = '0.9.1'`, `PREVIOUS = '0.9.0'`); `test/rename-acceptance.test.js:111-119` (title and version pins); `test/plugin.test.js:417-419` (self-check version fields); `test/update-route.test.js:257`; `test/invariant.test.js:192`.
- Generated: `lib/index.js` via `npm run build` only; any other `lib/*.js` emitted by the build. Do not hand-edit generated files.

**Interfaces:**
- Consumes: existing release-consistency contract that checks one minor/patch step, package/`PLUGIN_VERSION`, README status/pinned address, all translation add addresses, reference sample fields, and forbids `PREVIOUS` literals in `package.json`, all four READMEs, `docs/reference.md`, and `lib/index.js`.
- Produces: `0.9.1` in every current live version address/sample; `PREVIOUS = '0.9.0'` stays only in the test constant/comments as the contract expects, not in checked live files.

**Implementation rules:**
- This is a stable patch release, not a prerelease or a minor bump: `CURRENT = '0.9.1'` with `PREVIOUS = '0.9.0'` satisfies the existing release-consistency gate because `parseStableTag('0.9.1') > parseStableTag('0.9.0')`. Keep `PREVIOUS = '0.9.0'`; `0.9.0` remains only in historical artifacts, the permitted `PREVIOUS` test contract, and no checked live file.
- Update every current literal listed above: README `Version 0.9.1` and `github:PipaGs/dsh-double-take#v0.9.1` in all four languages; reference samples `pluginVersion/runtimeVersion/installedVersion/currentVersion` and prose at 500/528; package and `PLUGIN_VERSION`; all test version pins. Leave `0.9.0` occurrences in historical specs/plans and harness reports untouched. Do not add release notes, `CHANGELOG`, or a lockfile. No commit, tag, push, or publish.
- After changing `src/index.ts` run `npm run build` so `lib/index.js` carries `0.9.1` and drift passes. Then inspect live grep hits; only permitted historical or test-contract occurrences may remain.

- [ ] **Step 1: Update source, package, live version references, and version-pinned tests.** Do not run a release tool and do not change any behavior beyond the version string.
- [ ] **Step 2: Build and run affected tests.** `npm run build`, then `node --test test/release-consistency.test.js test/rename-acceptance.test.js test/plugin.test.js test/update-route.test.js test/invariant.test.js`. Also run `npm run check:drift` and confirm it passes.
- [ ] **Step 3: Audit remaining `0.9.0` hits** in `package.json`, `src`, `lib`, READMEs, `docs/reference.md`, and live test pins. Update every unintended live hit; leave historical material untouched. Confirm `0.9.1` addresses are exact in all translations and the reference.

---

### Task 12: Final gates, coverage audit, and handoff

**Files:** none new beyond Task 9 addendum. Do not add another report file unless the owner asks; pass evidence in the execution report.

**Interfaces:**
- Consumes: all tasks 1-11. Produces verification evidence only.

- [ ] **Step 1: Run all final gates from the worktree in order, recording exact exit codes and concise output.**
  1. `npm run typecheck` — exit 0, zero diagnostics.
  2. `npm run build` — exit 0; refreshed `lib` for the `PLUGIN_VERSION` change.
  3. `npm run check:drift` — exit 0.
  4. `npm test` — exit 0; includes all regression tests named above.
  5. `npm run check:js` — exit 0.
  6. `npm run smoke:local` — exit 0.
  7. `npm run check` — exit 0 (typecheck + drift + check:js).
  8. `git diff --check` — exit 0 for tracked working-tree changes; verify the new Task 9 addendum and this plan have no trailing spaces and end with a newline.
  9. `git diff --check 6444ca8 --` — exit 0 for the tracked worktree diff against baseline. If any new untracked file is inspected, do not imply git range checks cover it.
  10. `git diff --check 73b715d..6444ca8` — expected real exit 2, one `new blank line at EOF` finding at `docs/superpowers/plans/2026-12-25-dsh-double-take-rename.md:656`. Report it verbatim; Task 9 addendum explains it. Do not claim this range passed or edit the old plan.

- [ ] **Step 2: Confirm all nine findings have a passing named test or documented gate evidence.** Important 1 -> Task 1 tests (pins both one-sided forms, stale 409 no engine update, Add/Toggle retry both orders, Save uses form-snapshot revision); Important 2 -> Task 2 schema/apply test; Important 3 -> Task 3 two-real-apply tests; Important 4 -> Task 4 key and restart/legacy tests; Important 5 -> Task 5 CJK token test and live docs/translations; Important 6 -> Task 6 in-flight config-change test; Minor 1 -> Task 7 save-ack transition; Minor 2 -> Task 8 dock-stays-mounted shrink test; Minor 3 -> Task 9 addendum plus honest range evidence. No finding is closed by a test that was weakened or removed.

- [ ] **Step 3: Verify invariants unchanged.** No new dependency or network path; local metrics aggregate privacy still says no note text and no telemetry; Explain finish reasons untouched; exact-only matching for notes over 64 tokens untouched; fuzzy token threshold/caps untouched; review gate semantics untouched; no historical artifact edited (except new Task 9 addendum); no commit/push/tag/release, `CHANGELOG`, or lockfile. Check `git status --short` and `git diff --stat` show only the intended source, generated `lib`, tests, live docs/README translations, version files, this plan, and the Task 9 addendum.

- [ ] **Step 4: Report the outcome to the owner/lead** with the exact written plan path, tasks completed, test names/results, gate exit codes including the unavoidable old-range `2`, and any residual risk or owner question. If anything failed, stop and report the real failure; do not claim completion.

---

## Acceptance Summary (verify, do not assume)

| Area | Must hold | Pinned by |
|---|---|---|
| Important 1 | One-sided provider/model pin survives toggle; Add/Toggle do not overwrite one another; stale full write conflicts without engine mutation; no-describe hosts still work | Task 1 server/client tests |
| Important 2 | Bad `topicMemory` becomes empty at Config schema boundary; apply still registers routes; other settings intact | Task 2 `test/plugin.test.js` |
| Important 3 | New apply owner waits for old in-flight write; old queued stale write never reaches settings; final row belongs to new owner; released token is an inactive carrier and a stale disposer cannot clear a newer owner | Task 3 two-instance, retained-token, and stale-disposer tests |
| Important 4 | Distinct non-English notes with same digit differ; identical dedupe after restart; old collapsed hashes do not suppress; ASCII compatibility | Task 4 `test/core.test.js` + `test/engine.test.js` |
| Important 5 | Live docs/translations say topicMemory tokens may reproduce note body incl. short/CJK; localMetrics remains text-free; behavior and fuzzy matching unchanged | Task 5 test + docs |
| Important 6 | Provenance flags captured at prompt build and carried to delivery across in-flight config changes both directions | Task 6 `test/engine.test.js` |
| Minor 1 | Successful full save persisting queued blob clears false unsaved state without duplicate write; different pending still protected | Task 7 `test/config.test.js` |
| Minor 2 | Add enables/disables after in-place instructions shrink/grow while dock stays mounted; click still rechecks 2000 cap | Task 8 `test/client-ui.test.js` |
| Minor 3 | Old rename plan untouched; dated English addendum records exact range failure `2`; final evidence repeats truth | Task 9 |
| Release | 0.9.1 in package/source/lib and all current live docs/pins; previous 0.9.0 references historical only; drift green | Task 11 |
| Gates | typecheck, build, drift, test, check:js, smoke:local, check, diff checks | Task 12 actual outputs |
