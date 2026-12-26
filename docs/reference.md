# Reference

Deep contracts behind [dsh-double-take](../README.md). The README covers purpose, install, and everyday use; this file covers the exact reviewer contract, route schemas, runtime behavior, update checker internals, limitations, and test coverage.

## Gates

The host half observes committed session events and reviews a turn only when **all** of these hold:

1. The reviewer route is usable. Both route keys default to automatic adaptive DeepSeek discovery; setting either to an empty string registers nothing and keeps the plugin completely inert, and an automatic row whose build mounts no DeepSeek route resolves to no route and stays quiet.
2. The event is a `turn/end` whose reason is `completed`. Aborted, blocked, errored, max-tokens, and forked turns are ignored.
3. The session is a **root** agent session. Sessions with `header.origin === 'subagent'` or a positive `delegationDepth` are ignored.
4. The turn is a **meaningful episode** or passes the text-delta gate. An episode is meaningful when its public events carry tool activity (`tool/call`/`tool/result`), a `subagent/catalog` occurrence, a subagent result relay, or a workflow event inside the turn's sequence range. A meaningful episode is review-eligible even when the assistant prose is short; a turn with no such activity still needs visible assistant text and at least `minDeltaChars` accumulated visible characters, so a short ordinary Q&A stays ineligible.
5. The turn is outside the **effective cooldown**: `cooldownTurns` multiplied by the bounded quiet streak (see adaptive cadence below).
6. The session is within its sliding one-hour reviewer-call budget (`maxReviewerCallsPerHour`). A skipped review makes no model call.
7. The session has not already used its internal note budget (12 notes per session).

## Request composition

When the gates pass, the host sends one request to the configured reviewer route through `ctx.llm.stream`:

- one system instruction composed in a fixed order: the base reviewer policy, then the strictness profile for the effective mode, then the human's additional reviewer instructions when present, then the adaptive profile section below. The base policy always outranks the profile and the custom text. Alongside it goes one user message containing a **bounded** excerpt of the most recent conversation: at most `maxContextMessages` visible text messages, each truncated, with a total character cap. Only human `user/message` text and assistant reply text enter the excerpt. When the completed turn is a meaningful episode, one bounded evidence capsule is appended to that same untrusted user message with explicit markers; the trusted system instruction is unchanged. The capsule can corroborate a finding, but it never grounds a `because` quotation or a `source` path: both are matched against the conversation excerpt only;
- **no tools**;
- `temperature: 0` and `maxTokens`;
- `reasoningEffort: 'off'` **only** when the model's own metadata advertises an `off` effort; otherwise the field is omitted entirely.

## Verdict contract

The reply must be a single JSON object:

```json
{"note": "one or two sentences addressed to the human", "importance": "high", "source": {"path": "src/store.js", "line": 42}, "action": "concrete repair instruction for the coding agent"}
```

`importance` is `"high"` or `"critical"`, and a nonempty `note` requires one of those two values. `source` is optional: when the finding is tied to a concrete file whose exact relative path appears verbatim in the untrusted conversation excerpt, it carries that path and, only when the excerpt marks it, a positive 1-based `line`. Grounding is an exact, case-sensitive whole-token lookup: a path that is only a prefix or a suffix of a longer token (for example `src/a.js` inside `src/a.js.map`, or `a.js` inside `data.js`) does not count. Separators are never normalized, so a Windows-style relative path is matched exactly as written. A `line` survives only when the excerpt carries an explicit positive marker for that exact path, written as `path:42` or `path#L42`; otherwise only the `line` field is removed and the grounded path stays. The path must stay relative: a segment that is exactly `..`, an absolute POSIX path, a Windows drive-absolute path, or a UNC share is rejected. A percent sign is rejected too, so no single decode can turn literal path text into traversal. The reviewer is told never to synthesize, normalize, or guess a path, to use no absolute path and no path that appears only in the evidence capsule, and to omit the source entirely when no exact relative path appears. A present but malformed or unsafe source — a non-object, a missing, blank, or oversized path, a path that carries a C0 control (U+0000..U+001F), DEL (U+007F), a C1 control (U+0080..U+009F), or a bidi formatting control on its raw value before trimming, a URL such as `http:`, `javascript:`, or `data:`, a traversing or absolute path, a percent-encoded path, or a non-positive or non-integer line — drops the whole reply quietly. A source whose path is well formed but absent from the conversation excerpt, or present only in the episode evidence capsule, drops the whole reply quietly, so the card never links a fabricated file. `action` is optional: when the finding has a concrete repair, it carries one bounded instruction written for the coding agent that says what to change, while `note` remains the human-facing explanation. A present but non-string, blank, or oversized action, or one that carries a C0 control (U+0000..U+001F), DEL (U+007F), a C1 control (U+0080..U+009F), or a bidi formatting control on its raw value before trimming, drops the whole reply quietly, exactly like a malformed source, and a valid finding without an action stays fully supported. Silence is exactly one shape and never carries a source or an action: `{"note": null, "importance": null}`. Both keys must be present and must agree, so a missing field, a `null` note paired with a real importance, an empty or whitespace note, an unknown importance, prose, a fenced object, a non-object, or a truncated object is dropped quietly. `note` is a nonempty single-line text. The note is deliberately single-line: LF, CR, and TAB are C0 controls and are rejected by design. It rejects C0 controls (U+0000..U+001F, including LF, CR, and TAB), DEL (U+007F), C1 controls (U+0080..U+009F), and bidi formatting controls on its raw value before trimming, so a leading or trailing control is never trimmed away. Ordinary space padding still trims, and natural Hebrew and Arabic letters stay valid. Harmless extra keys are ignored. Accepted notes are normalized and deduplicated by their text, so the same advice is never shown twice in one session. Dedupe normalization trims, applies Unicode NFKC, lowercases, keeps Unicode letters, marks, and numbers, and collapses every other run to one space; a note with none of those characters falls back to its trimmed lowercase text, cut to 200 characters. ASCII keys are unchanged. Older stored hashes and topics remain and are not migrated; old collapsed non-English hashes are inert exact-only legacy entries and do not suppress the new Unicode keys.

Two optional reply fields describe a finding's class and the decision it rests on. `kind` names one of `defect`, `requirement_violation`, `consequence`, or `tradeoff`. An unknown or malformed value — a non-string, an unrecognized name, or a blank string — degrades to `unclassified` and the note survives, so a bad class value never costs a valid finding; a legacy reply that carries no class is stored as `unclassified`, and a note object without a class is stored and shown the same way. `because` is optional for a general finding but required for `consequence` and `tradeoff`: a reply that declares either class without a `because` is dropped quietly. A present `because` is a nonempty quotation of at most 240 characters. It rejects C0 controls (U+0000..U+001F), DEL (U+007F), C1 controls (U+0080..U+009F), and bidi formatting controls, checked on the raw value before trimming, and it must appear verbatim, after its own surrounding whitespace is trimmed, in the conversation excerpt. The episode evidence capsule never grounds a quotation: a `because` quoted from its header, body, or a generic capsule line is dropped even when the capsule is in the prompt. A present but malformed `because` — a non-string, a blank or whitespace-only string, a value longer than 240 characters, or one that carries any of those controls on its raw value before trimming — drops the whole reply quietly, exactly like an unmatched quotation. Natural Hebrew and Arabic text and ordinary punctuation are not controls and remain valid quotations. The comparison is plain `String.prototype.includes`, so case, whitespace, and punctuation are never normalized and a paraphrase cannot pass as a quotation; an unmatched quotation drops the whole reply quietly, including on a class that does not require one. Silence is exactly the two-key shape and never carries either field: a silent reply that adds `kind` or `because` is dropped quietly. The class is metadata only: it never changes admission beyond this evidence gate, and dedupe is computed from the note text alone, so the same advice under two classes is still one note. The notes and history routes expose `kind` and `because` as data; the browser renders neither.

## Note voice and review profile

The **note voice** follows who was responsible for a decision, using only what the excerpt itself supports: `we` when the human and the agent decided together, `the main agent` when the action or choice is the agent's, and `you` when the decision or the consequence is the human's or when the note addresses the human directly. When the excerpt does not show who was responsible, the note states only what happened and stays neutral. The rule is instruction text only and never invents blame; it adds no field to the JSON contract.

Qualifying information is deliberately narrow: a contradiction with an explicit user requirement, an overlooked material constraint, a serious correctness/security/safety/data-loss/reliability problem, an important implication that changes the user's next decision, or a material consequence or tradeoff of the agent's own decision even when the task is complete and its checks pass. The reviewer is told to stay silent otherwise and not to summarize, praise, or give style advice.

**Reviewer instruction change after eval-2 (2026-10-23).** The reviewer instruction now admits a material consequence or tradeoff of the agent's own decision even when the task is complete and its checks pass, and it asks the reviewer to classify such a finding with `kind` and to ground it with a verbatim `because` quotation. The historical `note-voice-eval-2` run remains a historical artifact under the prompt hash it ran with, `5c1fae1bef435a32416e5e85f7b3c58b2fbc3ee3138020ca3a029f3e781feac3`; the source/because grounding contract changed again on 2026-10-30 (excerpt-only grounding, relative whole-token paths, explicit line markers, and bidi-control rejection), and the current instruction hashes to `9bf76d199ef8047a6b8b1a1a8586ee628ce9f53c1023646ade4218cd61b71034`. Because `scripts/note-voice-eval.mjs` derives `promptVersion` from the instruction text, comparability between eval-2 and any later run is not claimed.

A review adapts to the conversation through the plugin's review profile. The note is written in the same natural language as the most recent genuine human user message, falling back to the nearest earlier human message when that message is code-only or its language is unclear, and to English when nothing is clear. When the visible conversation reliably shows a programming language through a fenced code tag or a file extension, the instruction also gains a small, bounded set of language-specific correctness skills — at most three, chosen deterministically and never inferred from bare keywords. Each skill is a short plugin-owned checklist of defects that can materially matter: async and promise error flow, listener and resource lifetime, concurrency and races, nullability and type-versus-runtime mismatch, transaction and query semantics, quoting and failure propagation in shell, and similar. They are instruction text only: the reviewer runs no external skill or tool, and the JSON reply contract is unchanged.

## Offline note voice baseline

`npm run eval:note-voice:baseline` scores the hand-authored fixtures in `scripts/fixtures/note-voice-baseline/cases.json` with the same parse, mode gate, and verbatim grounding checks the runtime applies. It is offline and deterministic: it never calls a model, opens a network connection, or reads an environment variable. The CLI prints a per-class count table, the `gated`, `invalid`, and `runtime errors` totals, and a NOT VERIFIED statement about semantic quality. `summarize` also returns the `semantics.notVerified` count for programmatic use.

Each case receives exactly one status:

| Status | Meaning |
|---|---|
| `SPEAK_OK` | A note was admitted for a case that expects one. |
| `SPEAK_UNWARRANTED` | A note was admitted for a case that expects silence. |
| `SILENT_OK` | No admitted note for a case that expects silence, whether the reply was absent, silent, or dropped by grounding. |
| `SILENT_MISSED` | No note was admitted for a case that expects one. |
| `RUNTIME_ERROR` | The reviewer call failed. A `runtimeError` with a null reply scores this, never `SILENT_OK` or `SILENT_MISSED`. |
| `INVALID` | A structurally broken case. A `runtimeError` next to a real reply is contradictory and also `INVALID`. |
| `NOT_RUN` | Reserved for a future live runner. |

The baseline measures structural admission, not reviewer quality. Semantic quality (entailment, voice attribution) is NOT VERIFIED: every admitted note, `SPEAK_OK` and `SPEAK_UNWARRANTED` alike, carries `semantics: 'NOT_VERIFIED'`, a voice-attribution case carries `attributionVerified: false`, and an authored `entail` label carries `entailVerified: false` because it is the fixture author's label, not adjudication. No accuracy or precision is computed. The baseline stays unvalidated until the owner sets a threshold.

## Modes and prompts

Each review runs under exactly one mode. The five modes are `Relaxed`, `Balanced`, `Strict`, `Paranoid`, and `Custom`; the default is `Balanced`. The mode changes both the areas of scrutiny in the reviewer instruction and the notification threshold — the minimum `importance` the engine will actually store as a note:

| Mode | Areas of scrutiny | Notification threshold |
|---|---|---|
| `Relaxed` | Only obvious, material problems: real bugs, violated explicit requirements, security or data-loss risks, clearly wrong behavior. | Stores only `critical`; a `high` finding is dropped. |
| `Balanced` | Material overlooked problems: bugs, requirement violations, invalid states, API contract errors, race conditions, security issues, and important error-handling or test gaps. | Stores `high` and `critical`. |
| `Strict` | `Balanced` plus edge cases, stale state, race conditions, API contracts, exception paths, incorrect or redundant network behavior, material performance problems, and meaningful missing tests. | Stores `high` and `critical`. |
| `Paranoid` | Aggressively searches hidden failure modes and regressions: assumptions, concurrency, stale or unknown state, partial failures, retries, cleanup, lifecycle, boundaries, security, data loss, side effects, and API incompatibility. | Stores `high` and `critical`; a lower-confidence `high` note is stored only when it carries a concrete `action` — the engine drops a `high` note without one. |
| `Custom` | Shaped by the saved Custom reviewer prompt, which replaces the strictness profile, with the additional instructions as an overlay and the `Balanced` materiality floor. | Stores `high` and `critical`. |

No mode ever admits a style, formatting, lint, naming, or preference finding, and no mode can relax the base policy: the exact JSON reply contract, the verbatim-path rule for `source`, the untrusted-excerpt rule, and the no-fabrication rule always win. The threshold is deterministic — the reviewer's own `importance` value is what the engine gates on — so a malformed or non-text reply is dropped exactly as before. The deterministic ladder has two explicit floors: `Relaxed` admits only `critical`, and `Paranoid` requires a concrete `action` on a `high` finding. `Balanced`, `Strict`, and `Custom` share the `high`/`critical` floor because the fixed reply contract has no lower tier; `Strict` and `Paranoid` widen scrutiny through the instruction fragment, and `Custom` replaces that fragment with the saved prompt below.

Every mode now names the consequence class. The base policy always admits a material consequence or tradeoff of the agent's own decision, even when the task itself is complete and its checks pass, and every built-in profile repeats that area of scrutiny; a saved `Custom` prompt replaces only the profile fragment, never the base policy. The instruction asks the reviewer to classify every finding with `kind` and, for a consequence or tradeoff, to ground it with a verbatim `because` under the verdict contract above, and the class never raises a threshold. `Relaxed` still stores only `critical`, so a `high` consequence stays out, and `Paranoid` still requires a non-blank `action` before it admits a `high` finding, whatever its class.

**Additional reviewer instructions** are an optional bounded string (up to 2000 characters) that the human sets in the settings card or the plugin row. The text is preserved verbatim, never translated or rewritten, and is appended after the strictness profile only when it is non-blank. Blank instructions are allowed in every mode; for `Custom` they keep the `Balanced` materiality floor. A session in `Custom` mode reuses the global additional instructions: there is no separate per-session instruction field, which keeps the session header small.

**The Custom reviewer prompt** is a second bounded string (up to 4000 characters), edited in a `Custom reviewer prompt` textarea that appears only when the mode is `Custom`. It replaces only the strictness-profile portion of the composition: `BASE REVIEWER PROMPT + SAVED CUSTOM REVIEWER PROMPT + OPTIONAL ADDITIONAL REVIEWER INSTRUCTIONS`. The base policy, the JSON and silence contract, the verbatim-path rule, the no-fabrication rule, and human-only isolation always come first and can never be replaced or exposed. The saved prompt is preserved verbatim, and a blank one falls back to the `Balanced` profile and threshold rather than disabling review. A session in `Custom` mode reuses the persisted global prompt; there is no per-session prompt field. The settings read returns the prompt so the textarea can render it, while the read-only status diagnostics and logs never carry it.

The reviewer's **response language** is still inferred from the latest genuine human message, independently of the mode, and the mode names are always rendered in English.

## Episode evidence

The completed turn is the episode boundary. The plugin reads only the allowlisted public event metadata of that turn: `tool/call` turn/step/callId/name, `tool/result` turn/step/toolCallId/isError and structured `error.code`, `turn/end` reason kind and error code, `subagent/catalog` child id and mode, a subagent result relay's sender session id, and the documented `path` and `diffs[].path` members of a tool's presentation meta. It never reads raw `arguments`, message `content`, `meta.oldText`/`meta.newText`, `error.message`, or a rendered shell exit code. The rendered capsule is short (at most 1200 characters, 8 tools, 8 paths, and 4 subagent entries) and is placed inside the untrusted user message behind explicit BEGIN/END markers with a line stating that it can only corroborate a finding already grounded in the conversation. The capsule never grounds a `because` quotation or a `source` path. A capsule never appears in the system instruction, the status route, or any diagnostics.

## Adaptive cadence

**Feedback resolutions.** The resolve route accepts exactly `dismissed`, `added_to_chat`, `knew_it`, and `thanks`; an absent action is still the legacy manual dismissal. Each is stored on the note and rendered distinctly in the History panel. `knew_it` and `thanks` close the finding exactly like the other resolutions, but they also drive the adaptive state:

- `knew_it` adds the note's normalized fingerprint to a bounded, per-session known set (32 entries, oldest evicted). A later finding whose fingerprint is the same, or a near-duplicate that keeps its distinctive terms (bounded token containment: at least three shared distinct tokens and at least 80% of the smaller distinct-token set), is suppressed for that session before the ordinary delivery dedupe, so it is never stored and never rendered. A paraphrase with different terms is not matched, so an unrelated finding stays eligible. It does not reset the quiet streak.
- `thanks` and a successful **Add to chat** mark a useful discovery and reset the quiet streak to zero so the reviewer returns to normal cadence.
- `auto_closed` is host-set only and is never accepted from the client. Before the review gates run, a completed turn whose evidence paths (the documented presentation-meta `path` and `diffs[].path`) equal an unresolved note's exact `source.path` closes that note as **Closed (source touched)**. A note delivered in the same turn is never closed by that turn, and a note without a source never auto-closes. Auto-close leaves adaptive cadence untouched and keeps the note in the 12-note budget as a resolved entry.

**Dismissal reasons and rule proposals.** Optional dismissal reasons are the closed set `not_relevant`, `too_verbose`, `too_minor`, `incorrect`, and `other`. The client samples about one in five dismissals for reason chips after the dismissal; a chip never blocks or delays it. `dismissReason` is an additive, bounded annotation on an already dismissed note: the host records the first valid reason at most once, ignores an unknown or repeated reason without failing the request, and leaves the resolution and adaptive cadence unchanged. Reason counts are engine-wide and in-memory only.

When one repeatable reason (`other` never proposes) reaches three recorded dismissals in the current process, the notes responses add `ruleProposal: { reasonId, sentence }` with the fixed sentence for that reason. The human may use **Add to instructions** to append that sentence to `additionalInstructions` through the narrow config patch (blocked above the 2000-character limit) or **Not now** to decline it through the session route; declines are in-process only and reset on restart. The engine never writes instructions on its own.

**Adaptive budget and backoff.** Each session owns two bounded, in-memory adaptive counters, disposed with the session:

- a sliding one-hour budget of at most `maxReviewerCallsPerHour` reviewer calls (default `8`, range 1-60). The budget is checked before any provider work, so a skipped review makes no model call, and the status snapshot reports the used and remaining counts;
- a quiet streak that grows by one for every consecutive null or suppressed verdict (`silent`, `duplicate`, `suppressed`). The effective cooldown is `cooldownTurns` multiplied by `min(quietStreak + 1, 4)`, so a run of unhelpful reviews spaces the reviewer out deterministically while the cap bounds it. A useful emitted finding, **Thanks**, or a successful **Add to chat** resets the streak; **Knew it** does not. A first manual dismissal within 30 seconds of the note's creation also increments the streak; a later dismissal leaves it unchanged, and a reason annotation never affects it.

**Explain.** The `POST /api/dsh-double-take/explain` route performs one separate bounded call on the session's effective reviewer route, using the same session/global route resolution and the same effective language. It receives the stored finding, the already-approved visible excerpt, the note's bounded evidence capsule, and its prompt-time provenance snapshot (`mode`, `kind`, `instructionsApplied` true when trimmed additional instructions were nonblank, and `customPromptApplied` true only when the effective mode was `custom` and the trimmed `customReviewerPrompt` was nonblank). The flags are snapshotted from the config used to build that prompt and carried to the note at delivery; config changes between request send and delivery or after delivery do not alter them. It returns one JSON object `{"explanation": "..."}` capped at 1200 characters. A success is cached on the note (and therefore in History); a repeated request returns the cache; a concurrent request shares the in-flight call; and any provider, timeout, or parser failure is fail-quiet and retryable, leaving the finding active. Explain never resolves the note, never appends to the session, and never injects, steers, follows up, or sends anything to the primary agent. Explain attempts are charged against a separate sliding one-hour counter with the same `maxReviewerCallsPerHour` cap, so a never-succeeding explanation cannot be retried without bound; a rate-limited attempt makes no provider call and is reported fail-quiet.

**Output language.** The effective human-facing language follows this priority:

1. the explicit host user-language setting, when one is stored. DSH has no host-side locale service; the locale plugin persists the choice as the `preference` field of its `locale` settings namespace, and the plugin reads it through the public `settings.describe()` form projection. The value is validated as a bounded BCP-47-like tag before use, so a hostile value falls through;
2. the latest genuine human user message in the visible excerpt, which the reviewer resolves itself (the existing behavior);
3. English.

Internal trusted prompts, JSON keys, and importance values are always English regardless.

The note card and history set `dir="auto"` on human note and explanation text, so a note that starts in a right-to-left script reads from its correct edge; text that starts with a Latin token stays left-to-right, and the English labels, actions, source paths, and the plain-text composer draft are unchanged. The card strips C0, DEL, C1, and bidi formatting controls from the note, the source label, and the explanation; the action is never rendered, and a control-carrying action fails closed. The composer draft carries none of them because Add to chat writes no draft at all when the note, the action, or the source path carries one. A stale or hostile payload therefore cannot spoof display order; normal Hebrew and Arabic letters stay intact.

## Status and self-check routes

### Status route

The plugin also exposes a read-only `GET`/`HEAD /api/dsh-double-take/status?sessionId=<id>` route on the connection transport so you can prove the reviewer is working without reading any conversation text. Read it from the page the GUI already authenticated, for example from the browser console:

```js
await (await fetch('api/dsh-double-take/status?sessionId=<session-id>')).json()
```

It returns bounded JSON:

```json
{
  "ok": true,
  "configured": true,
  "reviewerMode": "balanced",
  "effectiveMode": "balanced",
  "route": { "provider": "deepseek-account", "model": "deepseek-flash" },
  "routeResolutions": 1,
  "effectiveRoute": { "provider": "deepseek-account", "model": "deepseek-flash" },
  "effectiveRouteSource": "automatic",
  "session": {
    "reviewStarts": 2,
    "lastReviewAt": 1700000000000,
    "lastOutcome": "noted",
    "inFlight": false,
    "noteCount": 1,
    "runtimeStatus": "idle",
    "runtime": {
      "pendingReviews": 0,
      "completedReviews": 2,
      "emptyReplies": 0,
      "unparsedReplies": 0,
      "transportDrops": 0,
      "queueDrops": 0,
      "backlogFlushes": 0,
      "lastReviewAt": 1700000000000,
      "lastOutcome": "noted",
      "runtimeStatus": "idle"
    }
  }
}
```

How to read each value:

| Field | Meaning |
|---|---|
| `configured` | `false` only when an explicit blank `provider`/`model` disabled the reviewer; that row registers no routes at all. |
| `reviewerMode` | The global strictness mode id. |
| `effectiveMode` | The mode the given session would use right now: its session override, else the global mode. |
| `route` | The resolved reviewer route, or `null` when none has resolved yet or the profile mounts no DeepSeek route. |
| `routeResolutions` | How many times the engine attempted route discovery. It exceeds `1` only when an earlier attempt resolved to no route (or failed transiently) and a later qualifying turn retried. A steady `1` next to a non-null `route` means discovery succeeded once and is cached. |
| `effectiveRoute` | The route the given session would actually use right now: its per-session override, else the global pin, else the cached automatic discovery. `null` until discovery has run. |
| `effectiveRouteSource` | `session`, `global`, `automatic`, or `null` when the reviewer is disabled. |
| `session.reviewStarts` | Qualifying turns that entered the review pipeline, including attempts that ended `unroutable`. |
| `session.lastReviewAt` | Host timestamp in milliseconds when the last review attempt started, or `null`. |
| `session.lastOutcome` | Terminal outcome of the last review: `unroutable` (no route), `silent` (reviewer said nothing, or the call failed quietly), `noted` (a note was stored), `duplicate` (the same advice was already stored), `suppressed` (the fingerprint was marked **Knew it**), `budget` (the per-session note ceiling was reached), `rate_limited` (the hourly budget was exhausted, so no model call was made), or `error` (the pipeline threw unexpectedly). |
| `session.inFlight` | `true` while one reviewer call is in progress for that session. |
| `session.noteCount` | Unresolved notes the human can still act on for the session. |
| `session.historyCount` | Notes stored for the session, resolved or not; bounded by the same 12-note per-session cap. |
| `session.runtimeStatus` | The per-session scheduler state: `idle`, `reviewing`, `quota_exhausted`, `halted`, `degraded`, or `disposed`. |
| `session.quietStreak` | Consecutive null/suppressed verdicts; it multiplies the effective cooldown up to a fixed cap. |
| `session.reviewerCallsLastHour` | Reviewer calls attempted in the sliding one-hour window. |
| `session.reviewerBudgetRemaining` | Calls still allowed in the window under `maxReviewerCallsPerHour`. |
| `session.explainCallsLastHour` | Explain attempts in the same sliding window; bounded by the same cap on its own counter. |
| `session.knownFingerprintCount` | Findings the human marked **Knew it** for this session; bounded to 32. |
| `session.recentChecks` | Present only when `recentCheckDiagnostics` is enabled: a newest-first array of at most 12 terminal checks. Each record has exactly `at`, `turn`, and `outcome`. |
| `session.runtime` | The runtime's bounded counters: pending queue, completed reviews, empty and unparsed replies, transport drops, queue drops, backlog flushes, and the last outcome/timestamp. No conversation, prompt, note, credential, or tool text is ever included. |

An unknown or missing `sessionId` returns `"session": null` with the global route state only. `HEAD` returns the same status line with no body, and a non-`GET`/`HEAD` request is rejected with `405`. The route is read-only, applies the same session-id bound as `/notes` and `/dismiss`, relies on the connection's Host/Origin fence and browser authentication, and never includes conversation text, prompt text, note text, source paths, credentials, or tool data.

Typical readings:

- `configured: false`, or a missing `status` route: an explicit blank route half disabled the reviewer.
- `route: null` with a growing `routeResolutions`: the first qualifying turn ran before the profile mounted a usable DeepSeek route. Since `0.2.2` the engine retries discovery at each later qualifying turn, so the route can appear without a host restart; the next noted review shows the resolved pair.
- `route` present but `session.reviewStarts: 0`: no turn has passed the output, cooldown, and delta gates for that session yet.
- `lastOutcome: "noted"` with `noteCount >= 1`: the reviewer produced at least one note for this session.

### Recent-check diagnostics

`recentCheckDiagnostics` is an opt-in boolean that adds a small recent-check history to the status route. It defaults to `false`.

| Key | Default | Validation | Meaning |
|---|---|---|---|
| `recentCheckDiagnostics` | `false` | boolean | Keep a bounded in-memory recent-check history on the status route. |

When it is off, `session.recentChecks` is absent; the key is never an empty array. When it is on, every review that reaches a terminal outcome while the opt-in is on when it settles adds one record, and the array keeps at most 12, newest first. Turning it off clears the retained history, and re-enabling starts empty. Disabling the reviewer also clears it and suppresses the field while disabled, so a re-enable starts empty even if a review settles during the transition. Each record has exactly `at` (host timestamp in milliseconds, or `null` when the clock is unusable), `turn` (the reviewed turn's engine ordinal, captured when that review started and never a value from event data), and `outcome` (one of `noted`, `silent`, `duplicate`, `suppressed`, `budget`, `unroutable`, `error`, `aborted`, `quota_exhausted`, `halted`, `queue_full`, `disposed`, or `other`). Gate skips that never start a review add no record. The history is per-session and in-memory only: forgetting, disposing, or evicting a session drops it, a restart drops it, and nothing is persisted. Records never carry note, prompt, event, or conversation text.

### Self-check route

The supported way to verify the live plugin is the **Run self-check** control in **Settings -> Plugins -> Double Take -> Diagnostics**. It calls the read-only `GET`/`HEAD /api/dsh-double-take/self-check` route through the same connection Fetch carrier and browser session as every other plugin route, and it reports the running plugin version, the installed package version, the aggregate runtime status, the effective reviewer mode, the registered route names, the feature flags, and the bounded update state. It reads no conversation text and handles no token itself.

A healthy result shows the running plugin version and the enabled capabilities. When the route reports `healthy: false`, the card shows **Not healthy** with the reason it can state from the bounded payload: the reviewer is not configured, a named route has no handler, or the aggregate runtime status is not `idle`/`reviewing`. When the installed package version differs from the running module version, the card shows **Restart required**. When either version cannot be read, it says the comparison is unavailable instead of guessing.

The self-check route answers only from in-process state and returns bounded JSON. It never calls a network endpoint, so it cannot recurse into the routes it describes, and it carries no note, action, source, explanation, evidence, custom prompt, additional instruction, provider secret, or session transcript text:

```json
{
  "ok": true,
  "authTransport": "host-authenticated-connection",
  "healthy": true,
  "configured": true,
  "pluginVersion": "0.9.1",
  "runtimeVersion": "0.9.1",
  "installedVersion": "0.9.1",
  "runtimeStatus": "idle",
  "reviewerMode": "balanced",
  "routes": [
    { "name": "notes", "methods": ["GET", "HEAD"], "registered": true },
    { "name": "history", "methods": ["GET", "HEAD"], "registered": true },
    { "name": "dismiss", "methods": ["POST"], "registered": true },
    { "name": "status", "methods": ["GET", "HEAD"], "registered": true },
    { "name": "session", "methods": ["GET", "HEAD", "POST"], "registered": true },
    { "name": "explain", "methods": ["POST"], "registered": true },
    { "name": "config", "methods": ["GET", "HEAD", "POST"], "registered": true },
    { "name": "update", "methods": ["GET", "HEAD", "POST"], "registered": true },
    { "name": "self-check", "methods": ["GET", "HEAD"], "registered": true },
    { "name": "metrics", "methods": ["GET", "HEAD"], "registered": true },
  ],
  "capabilities": { "feedback": true, "explain": true, "evidence": true, "episodeTrigger": true, "adaptiveBudget": true, "updateChecker": true, "recentCheckDiagnostics": false, "localMetrics": true },
  "update": { "currentVersion": "0.9.1", "latestVersion": "", "latestTag": "", "installSpec": "", "source": "git-tags", "updateAvailable": false, "dismissed": false, "autoCheckUpdates": true, "updateBehavior": "ask-before-update", "automaticSupported": false, "lastAutoCheckDate": "", "lastCheckedAt": null, "lastResult": null }
}
```

| Field | Meaning |
|---|---|
| `authTransport` | Always `host-authenticated-connection`: the route is served by the same authenticated connection carrier as every other plugin route. |
| `healthy` | `true` only when the reviewer is configured, every route has a handler, and `runtimeStatus` is `idle` or `reviewing`. The Settings card shows **Not healthy** with the reported reason otherwise. |
| `configured` | Whether the loaded config keeps the reviewer enabled. A blank `provider`/`model` sets `disabled`, so the row registers no routes and this is `false`. |
| `pluginVersion` / `runtimeVersion` | The running module's version constant, or `null` when it is unusable. |
| `installedVersion` | The version in the plugin's own installed `package.json`, or `null` when the manifest cannot be read. A value that differs from the running version is the honest restart signal. |
| `runtimeStatus` | The aggregate scheduler state across live sessions: `idle`, `reviewing`, `degraded`, `quota_exhausted`, `halted`, or `disposed`, most severe first, or `unknown`. |
| `reviewerMode` | The effective global strictness mode id, or `null`. |
| `routes` | One entry per registered route with its name, HTTP methods, and whether a handler is actually present. The list is the same compile-time table the host registers from, so it cannot drift. |
| `capabilities` | The feature flags `feedback`, `explain`, `evidence`, `episodeTrigger`, `adaptiveBudget`, `updateChecker`, `recentCheckDiagnostics` (the live opt-in value), and `localMetrics` (true when a metrics handler is present). |
| `update` | The bounded update-checker state: version tags, the Git discovery source, the exact pinned target address, the install capability, the behavior enum, the local check date, and the last result. An `installSpec` that is not the exact pinned Git shape, and every unknown field, are dropped. |

### No public CLI path for external verification

This DSH build exposes no documented public CLI command or authenticated local client that can call a plugin route without handling the raw session secret. The `dsh` CLI boots a profile and forwards `plugin` arguments to pnpm; the plugin's routes are otherwise reachable only through the browser-authenticated connection. No wrapper, script, or no-auth endpoint is invented here to work around that: `Run self-check` in the GUI is the supported path, and the `401` from a bare `curl` stays the expected answer. Do not disable, relax, or bypass DSH authentication to work around the `401`, and never paste a session cookie or process token into a `curl` command. The plugin deliberately exposes no unauthenticated health endpoint, and adding one would move the plugin's diagnostics outside the host's access boundary.

## Runtime and failures

The plugin fails quiet by construction:

- a blank `provider`/`model` means zero reviewer calls, and the automatic DeepSeek route makes no visible change when the profile mounts no such route: discovery resolves to "no route" before any model call is attempted, and a later qualifying turn retries discovery, so a route that appears after a transient startup race is picked up without a restart;
- one reviewer-route discovery is bounded by a five-second deadline. A registry call that never settles makes that review settle as `unroutable`, clears the in-flight state, and leaves no cached route, so the next qualifying turn retries discovery and a later result cannot fill the cache. The model-capability lookup that runs before a stream is bounded by the same whole-call deadline and by dispose/abort; a hung lookup simply omits the reasoning-effort field and the stream still starts;
- a reviewer/model/parser/RPC/browser failure is contained and logged at most as a host warning;
- a malformed or empty reply is dropped without a note;
- each session owns a bounded FIFO reviewer queue drained one call at a time: at most 32 reviews wait (the newest overflow is dropped), a transient transport/server/timeout failure is retried once after a short delay, and a whole-call deadline also aborts an iterator that ignores its `AbortSignal`;
- a quota or rate-limit failure pauses the runtime with the current turn retained at the front of the queue, so `resume` from the session header action or the session route replays it in place; a permanent credential, adapter, or unknown-model failure halts further calls for that session; three consecutive transport drops flush the queued backlog so a dead provider cannot build an unbounded retry wall;
- a live config change that alters the route or the token budget rebuilds every tracked runtime, and disabling disposes them while preserving notes, dedupe, and context, so re-enabling works;
- if no web server is present (headless profiles) the plugin still evaluates turns but has no delivery path: the connection mounts its `/api` transport only when a web server exists, and the served browser bundle lives there too, so nothing is shown;
- if the package is composed twice, the second row is inert, so there is never more than one reviewer fiber;
- an **Explain** failure (provider, timeout, or unparsable reply) is fail-quiet: the finding stays active and unchanged, the card shows a bounded retryable error, and a failure never poisons the cache;
- the `session/event`, `session/disposed`, and `loader/volatile-update` listeners each wrap their own work in a try/catch so a reviewer bug — including a throwing volatile config reference — cannot disturb primary work or escape into the host.

## Update checker

The plugin can tell you when a newer release exists. It **checks**; it does not install. Current DSH has no native background plugin auto-update and no public update method, so every behavior ends at a notice plus a pinned install address you approve through the normal Plugins flow.

**Cadence.** Checking is host-side and read-only, and runs at most once per local calendar day:

1. On plugin startup, if today has no successful automatic check yet, exactly one automatic check runs.
2. If the host stays up past local midnight, one timer fires at the next local midnight and runs that day's check; the following midnight is armed again from the local calendar, so a DST day is 23 or 25 hours rather than a hardcoded 24.
3. A failed automatic check (a nonzero `git` exit, a signal or timeout, a truncated or oversized listing, malformed output, or a listing with no stable tag) does **not** stamp the day, so the next startup retries that same day. It never retries in a tight loop.
4. A manual **Check for updates** bypasses the once-per-day guard and can run at any time.

Only a successful automatic check records the local date. The preference and the tiny state (the last successful local date, the last seen release tag, a dismissal, and the update behavior) persist in the same `double-take` plugin row through the host settings service. Nothing is kept in browser storage.

**Release source.** The check discovers tags from the public Git repository with one fixed-shape, read-only command, `git ls-remote --tags --refs https://github.com/PipaGs/dsh-double-take.git`, run through the host's documented public `ctx.shell` seam. The command is a compile-time literal: no user input, version, branch, or repository value is ever interpolated into it, it lists tag refs only, and a direct seam caller receives the deployment sandbox policy. The repository URL is a trusted constant, the process environment disables the interactive credential prompt, and the command carries no cookie, token, or Authorization header. Only a stable `vMAJOR.MINOR.PATCH` tag is accepted; a prerelease, build suffix, branch name, or malformed tag is ignored, and an equal or older version is not an update. The listing is bounded in bytes and lines and parsed strictly: a malformed line rejects the whole listing instead of guessing, the command has a 10-second timeout, and truncated output is refused. Any bad result fails quietly. This path deliberately does not use the public GitHub Releases API, because the web fetch seam can be unreachable where `git ls-remote` still works.

**Privacy.** The command carries no user data: no conversation text, note, custom reviewer prompt, session id, provider or model id, or other plugin state. It is a single anonymous read of a public repository's tags, and the process is spawned under the deployment sandbox policy.

**Update behavior.** The preference is stored even when it cannot take effect on the running DSH:

| Behavior | What happens on current DSH |
|---|---|
| **Notify only** | Fully supported. When a newer release exists, the settings card shows `current -> latest` and the exact pinned address. Nothing is installed. |
| **Ask before update** | Supported as a notice. This DSH version exposes no approved plugin update API that a plugin may call without bypassing human approval, so it degrades to **Notify only** and asks you to install through the Plugins flow. |
| **Automatic** | Not available. Automatic installation is not supported by this DSH version, so the preference is stored for a future compatible DSH but nothing is installed; no package manager, profile file, or internal install service is ever used, and the only command the plugin ever runs is the fixed read-only tag listing. |

**Installing a found release.** The plugin never installs, upgrades, or mutates an installation. The exact address is `github:PipaGs/dsh-double-take#vX.Y.Z`. Install it through the Plugins settings (the **Add plugin** dialog or the profile dependency), then **restart DSH Desktop** so the new generation of the committed, generated `lib/**/*.js` loads. Dismissing a version hides its notice for that version only; a newer release surfaces again.

| Key | Default | Validation | Meaning |
|---|---|---|---|
| `autoCheckUpdates` | `true` | boolean | Whether the once-per-day automatic check runs. |
| `updateBehavior` | `ask-before-update` | one of `notify-only`, `ask-before-update`, `automatic` | Stored preference; see the table above. |
| `lastAutoCheckDate` | empty | `YYYY-MM-DD` local date | The last successful automatic check; never stamped by a failure or a manual check. |
| `lastSeenLatestVersion` | empty | stable `vX.Y.Z` tag | The last release the check read; non-stable values are discarded. |
| `dismissedUpdateVersion` | empty | stable `vX.Y.Z` tag | The version whose notice the human dismissed. |
| `topicMemory` | empty | JSON string, at most 8192 characters | Durable settings-row field, not a reviewer config key: format version 1 with up to 64 `knew_it` topic records and up to 128 exact-repeat seen hashes. Each topic record stores up to 64 normalized lowercase word tokens from a note the user acknowledged with `knew_it` (a note with no letters, marks, or numbers falls back to its trimmed lowercase text, truncated to 200 characters, and may retain punctuation). These tokens are reconstructable from the blob and can reveal the acknowledged note body: joining them can reproduce the normalized body, and when a short note or CJK text normalizes to a single token, that token alone is the whole normalized body. Each seen hash is an 8-character deterministic FNV-1a hash of an exact dedupe key. It survives restarts and is preserved across automatic settings saves; a corrupt, unknown-version, or oversized value resets to empty, and clearing or replacing the row without it forgets it. At the Config schema boundary, any stored non-string value, or a string longer than 8192 characters, normalizes to the empty string so startup and route registration survive; a string within the cap is kept unchanged by the schema, other config fields are preserved, and this normalization writes no settings. |
| `localMetrics` | empty | JSON string, at most 4096 characters | Durable settings-row field, not a reviewer config key: the version-1 aggregate metrics blob documented under [Local metrics](#local-metrics). It lives in the same `double-take` row, survives restarts, and is preserved across automatic settings saves. It stores only aggregate counts, token sums, and stream timings: no note text, source path, excerpt, prompt, conversation, or session id. A corrupt, unknown-version, or oversized value reads as the empty blob and becomes empty on the next write. |

`topicMemory` and `localMetrics` are the durable feedback state. Both live in the plugin's `double-take` settings row, are independent of session disposal, and are preserved across automatic settings saves. `topicMemory` holds the normalized topic tokens and exact-repeat seen hashes described above; its tokens can reveal the acknowledged note body; when a short note or CJK text normalizes to a single token, that token alone is the whole normalized body. It stores no source path, capsule, or conversation text. `localMetrics` stores aggregate counters only and holds no note text. Notes themselves remain in-memory only.

## Install attribution and route discovery

Because the `lib/**/*.js` emitted from the TypeScript sources under `src/` is committed, installation needs no source build and runs no `prepare` or `install` hook. A bare `github:PipaGs/dsh-double-take` address is resolved by pnpm and saved as that same value every time. The Desktop plugin manager learns which package an install produced by diffing the profile's dependencies before and after pnpm runs, and falls back to matching the typed address against a package name. A bare default-branch address changes nothing on the second run, and that fallback does not understand a Git address, so the manager reports that the installed package could not be told from the dependency change. A ref-pinned address is saved verbatim, so each install and upgrade is attributed to `dsh-double-take`.

The bundle contributes one row, `double-take`, with the reviewer route left automatic. Both `provider` and `model` are optional and default to **automatic**. The plugin resolves the automatic route from the live registry without making a model call:

1. It lists the registered provider routes and keeps the DeepSeek family (`deepseek`, `deepseek-official`, `deepseek-account`, then any other `deepseek*` route).
2. It reads each route's own model catalog and ranks the candidates by cost: the exact `deepseek`/`deepseek-chat` pair wins where it resolves, otherwise the cheapest stable chat/flash model any DeepSeek route advertises (`deepseek-chat`, then `deepseek-flash`, avoiding reasoning/pro models), with the provider order above only breaking ties.
3. If a route's catalog is unavailable it falls back to the conventional pair for a known DeepSeek route (`deepseek`/`deepseek-chat`, `deepseek-official`/`deepseek-flash`, `deepseek-account`/`deepseek-flash`) resolved through model metadata.
4. If no DeepSeek route resolves, the reviewer stays silent and makes zero model calls.

Setting **both** `provider` and `model` to nonblank strings is an exact override: the pair is used verbatim for any registered route, with no allowlist and no fallback. Setting **only one** of the two pins that half and resolves the other automatically. Setting **either** to an empty string disables the reviewer entirely.

The bundled row pins no route, so any example config is only a template. A patch replaces the **whole** config of the row it matches, so restate every key you want to keep. Place one `- id: double-take` entry in `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (or a `--patch` overlay); do **not** add a second `insert` for the same id, or the row would be composed twice.

Only the model's *availability in the profile* is required: if the route is missing or the credential is not configured, the reviewer call fails quietly and no note is shown. Declaring a model here does not make it available; it only selects it.

## Reviewer config fields

All fields below are volatile: a patch edit or a settings save applies to the running fiber immediately. Invalid values fall back to their conservative defaults with one host warning.

| Key | Default | Validation | Meaning |
|---|---|---|---|
| `provider` | automatic | string, trimmed | Reviewer provider route; empty means inert. |
| `model` | automatic | string, trimmed | Reviewer model id; empty means inert. |
| `minDeltaChars` | `1200` | integer, 0-200000 | Minimum visible characters since the last review. |
| `cooldownTurns` | `5` | integer, 1-100 | Minimum completed root turns between reviews. |
| `maxContextMessages` | `12` | integer, 1-100 | Maximum recent text messages sent to the reviewer. |
| `maxTokens` | `768` | integer, 128-16384 | Output cap for the reviewer call. |
| `maxReviewerCallsPerHour` | `8` | integer, 1-60 | Sliding hourly cap per session; a skipped review makes no model call. |
| `reviewerMode` | `balanced` | `relaxed`, `balanced`, `strict`, `paranoid`, `custom` | Strictness mode and notification threshold. |
| `additionalInstructions` | empty | string, at most 2000 characters | Extra reviewer instructions for every mode, appended after the strictness profile. |
| `customReviewerPrompt` | empty | string, at most 4000 characters | Custom-mode profile; blank falls back to Balanced. |
| `recentCheckDiagnostics` | `false` | boolean | Opt-in bounded in-memory recent-check history on the status route. |
| `criticalOnly` | `false` | boolean | Show only critical findings in the active note-card stack; history, unresolved counts, and review cadence are unchanged. |

The prompt-time provenance snapshot on each note has no config key: it records `mode` (the effective review mode), `kind` (the finding kind), `instructionsApplied` (true when trimmed `additionalInstructions` were nonblank), and `customPromptApplied` (true only when the effective mode was `custom` and the trimmed `customReviewerPrompt` was nonblank, not merely when a custom prompt is saved). The flags are snapshotted from the config used to build that prompt and carried unchanged to the note at delivery; config changes between request send and delivery or after delivery never rewrite the snapshot. `topicMemory` and `localMetrics` are raw settings-row fields only, documented with the row fields above.

### Revision-aware config writes

`GET` and `HEAD /api/dsh-double-take/config` include `revision` when the host's synchronous `settings.describe()` descriptor for the row (`ns` equals the row id) has a non-negative integer revision; otherwise the field is omitted. `POST` accepts an optional `expectedRevision` non-negative integer on a full config write; a malformed value is rejected with `400 invalid-config`. A full save passes `expectedRevision` to `settings.replace` in automatic mode or to `settings.update` in pinned mode.

A request with a `patch` key is a narrow write. The body may contain only `patch` and `expectedRevision`. `patch` must be a non-empty plain object containing only `additionalInstructions` (string, at most 2000 characters) and/or `criticalOnly` (a strict boolean); anything else is rejected with `400 invalid-config` before any write. The server calls only `settings.update`, which merges only the named fields with the optional `expectedRevision`; it never replaces the row or composes `preserveFields`, and it does not acknowledge `localMetrics`. Provider and model pins and all other row fields stay as they are. After a successful write, the running engine merges the patch over its current config and drops empty provider/model placeholders so automatic and one-sided routes stay enabled; after a full write it uses the full config as before. A failed write leaves the running engine unchanged.

A settings conflict (`error.code === 'SETTINGS_CONFLICT'`) returns `409` with `{ "ok": false, "error": "stale-config" }`; any other write failure returns `409` with `error: "read-only"`. The settings form sends the `revision` captured when its values loaded. On `stale-config` it keeps the edits and shows `Save failed: stale-config`, states that settings changed elsewhere and a reload is required, and surfaces an enabled **Reload** button. The edits stay until the user clicks **Reload**, which fetches the current config and revision, repopulates the form and clears the stale state; a manual Save still sends the loaded revision and the form does not auto-retry or fetch a fresh revision by itself. While that stale state is pending, window focus, visibility and connection refresh do not overwrite the edits. **Add to instructions** and the **Critical only** toggle each read a fresh config and send a narrow patch with that response's `revision`. On `stale-config` each retries once: the retry reads a fresh config, recomputes the instructions and rechecks the 2000-character bound for **Add to instructions**, or keeps the same intended boolean for **Critical only**. A second conflict surfaces `stale-config` as an error. A successful settings save broadcasts a `dsh-double-take:config-changed` event. The dock's rule-proposal limit check is its only listener; the settings form does not listen and refreshes only on mount, window focus, visibility change, or connection reset. Successful **Add to instructions** and **Critical only** patches do not broadcast the event.

## Web UI details

The browser bundle (`lib/client.js`) renders the human-facing surfaces below; none of them writes to the agent context.

- **Note card.** It mounts at `conversation.input.dock` above the composer. With no active note and no history it renders nothing: no label, border, or empty gap. Unresolved notes form a bounded, oldest-first stack of at most 12 per session, with the newest nearest the composer. The title is `Double Take`, or `Double Take · critical` for a critical note.
- **Add to chat.** The control calls the composer's `inputActions.setDraft` with the finding's `action` when present, otherwise `Fix this reviewer finding: <note>`, plus `File: path:line` when the note has a source. It never sends, steers, or appends to the transcript. It writes no draft when the note, action, or source path contains a control character. The note resolves only after the draft write succeeds. **Dismiss** resolves it.
- **Feedback.** **Knew it** suppresses the note's fingerprint and near-duplicates for the session. **Thanks** and a successful **Add to chat** reset the adaptive backoff. **Explain** fetches a cached, bounded explanation inline. About one in five dismissals offers optional reason chips after the dismissal: **Not relevant to this change**, **Too long / too much detail**, **Too minor to act on**, **Points at the wrong place**, or **Something else**. A chip never blocks or delays the dismissal; the host records at most one reason per note and never changes adaptive cadence.
- **History.** It lists every stored note, newest first, with importance, text, timestamp, source, state (including `Closed (source touched)` for a host-set `auto_closed`), its explanation, and the provenance line. It reads once when opened and does not poll while closed.
- **Critical only.** This control sits in the dock header next to **History** and filters the active stack to critical findings. When notes are hidden, the dock reports `N non-critical notes hidden` and offers **Show all**. History and unresolved counts still include every note. The choice is saved through a narrow `criticalOnly` config patch and is a checkbox in the settings card.
- **Digest cards.** Notes that share the same exact `source.path` render in one digest card headed `Double Take · N notes on <path>`. Each note keeps its own text and actions and resolves on its own; a digest with one remaining note becomes a normal card. Notes without a source never group.
- **Provenance.** The line is built from a prompt-time snapshot: the effective review mode, the finding kind, `instructionsApplied` (renders `custom instructions applied` when trimmed `additionalInstructions` were nonblank), and `customPromptApplied` (renders `custom prompt applied` only when the effective mode was `custom` and trimmed `customReviewerPrompt` was nonblank). The flags are snapshotted from the config used to build that prompt and carried unchanged to the note at delivery; config changes between request send and delivery or after delivery never rewrite the snapshot. The exact source path is copyable; with the right-Sidebar navigation service mounted, **Open file** opens it at the stated line.
- **Settings card.** Mounted at `plugins.bundle.config`: provider and model selects from the live registry (**Automatic** or a pinned pair), the reviewer mode with a one-line description, a `Custom reviewer prompt` textarea shown only in `Custom` mode, **Additional reviewer instructions**, the `Critical only` checkbox, the numeric gates, an **Updates** group (current and latest version, pinned address, automatic-check and update-behavior controls), **Save** disabled with an explanation when no writable settings service is available, and the **Diagnostics** and **Local metrics** fieldsets.
- **Session header.** The action at `conversation.session.header.actions` shows the effective route and its source (session, global pin, or discovery), the runtime status, and the pending-note count. It also carries the session-only model override, the session-only mode, and **resume** after a quota pause.
- **Refresh.** Delivery polls every 7 seconds (`POLL_MS = 7000`) while the page is visible, stops while it is hidden, and refreshes on return. Settings surfaces refresh on mount, focus, and connection reset. There is no push channel.

The reviewer receives only the bounded excerpt and, for a meaningful episode, one bounded evidence capsule. Tool definitions, the system prompt, project instructions, attachments, and the rest of the session log are never sent. Notes are never persisted to the session log and never enter model context. The routes expose note text, an optional source path and action, a minimal provenance snapshot, and bounded counters; they never expose credentials, prompt text, conversation text, or the transcript. Cross-origin requests are rejected, and the excerpt is untrusted data.

## Local metrics

Double Take keeps always-on, local-only aggregate metrics for its own settings row (`double-take`) in the current profile on this device. Another profile has separate counters, this is not device-wide, and there is no per-session breakdown. The counters survive forgetting and disposing a session and survive restarts through the settings row. The existing per-session `status` snapshot and the opt-in `recentChecks` diagnostics remain separate and unchanged.

### Version-1 schema

The `localMetrics` row field stores compact JSON with this shape:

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

- `version` is always `1`. `since` is set to the wall-clock time of the first recorded event and kept; `updatedAt` is the later of the previous value and the current wall-clock time at each event. A pristine blob has both at 0. A valid non-empty blob has `since > 0` and `updatedAt >= since`.
- `tokens.<scope>.<category>.sum` adds the last valid value reported for that category on each call that reported it. `.reported` is the number of calls that reported the category at least once, not the number of stream calls. `totalTokens` is never derived from input plus output. The six categories are exactly the DSH `TokenUsage` fields.
- `timeMs.<scope>.totalMs` sums rounded whole milliseconds for measured provider stream calls; `.measuredCalls` counts them. No average is stored.
- There is no per-call record, session id, note id, outcome text, error message, or install count.

### What counts

- **Reviews.** `reviews.jobs` increments once when a review job is admitted after all seven gates (the gates above return before this point, adding nothing). `reviews.calls` increments once per actual provider stream invocation in `attemptOnce`, including a synchronous throw from the invocation; a retry is another call, and returns before invocation add none. A route-unavailable job adds an `unroutable` outcome but no call. Each settled job adds exactly one raw outcome key: the full vocabulary is listed in the schema. These are the raw terminal statuses, not the diagnostic `silent` folding of `empty`, `unparsed`, `dropped`, and `filtered`. An unknown status goes to `other`; a route-time `unroutable` and an `observe` catch each count once. `quota_exhausted` is not an outcome: a quota pause keeps the job unsettled until a later resume or dispose. `sum(reviews.outcomes)` can be below `reviews.jobs` because of in-flight, quota-paused, or forgotten work; the UI calls this **Not settled** and not an error.
- **Explain.** `explain.cached` increments on the existing cache branch, with no provider call and no outcome. A caller that joins a pending call adds nothing; only the caller that started the call counts. `explain.calls` increments when `llm.stream` is actually invoked, including a synchronous throw. Each such call ends in exactly one outcome: `ok`, `timeout`, `unparsable`, or `failed`. A request rejected before the model call (disposed, invalid, unknown note, unroutable, unavailable, or rate-limited) adds no call or outcome. At rest, `sum(explain.outcomes) == explain.calls`.
- **Notes and reactions.** `notes.shown` increments when `deliverNote` returns a new note. `thanks`, `added_to_chat`, `knew_it`, and `dismissed` increment once for the first valid resolution of an unresolved note; repeats are ignored and `annotateDismissReason` adds no reaction. `auto_closed` increments once when a later completed turn auto-closes a note. The `notes.shown` and `reviews.outcomes.noted` counts of the same delivery are two sides of one event.
- **Call meter.** Both provider stream paths share one meter. It starts a monotonic timer (`performance.now`, never the wall clock) immediately before the actual stream invocation (`streamFn` in `attemptOnce`, `llm.stream` in `consumeExplanation`) and finalizes exactly once at the settlement boundary: normal finish or stream end, a synchronous throw, an invalid iterable or iterator, a deadline timeout, abort, or closing the iterator at the reply cap. It always records a whole rounded millisecond sample, even when there is no usage or the usage is invalid. It measures the actual provider stream call, including time to first chunk and any wait before timeout; it excludes queue wait, routing and adaptive work, parsing, note delivery, and settings writes. Late usage, continuation, or errors after finalization are ignored.
- **Usage.** A usage chunk has `chunk.type === "usage"` and `chunk.usage`. The meter keeps the last valid value for each of the six fields seen on one call and never adds two usage chunks. At finalization it adds each field once and increments `reported` only if at least one valid value was seen. A field is valid only when it is a finite non-negative integer; missing, null, NaN, Infinity, negative, fractional, or wrongly typed values are ignored individually and never treated as zero. A supplied zero is valid and counts as reported. Usage accepted before a later error, abort, or timeout stays counted. Because the review loop stops at the reply cap before later chunks, that call may have no usage; it does not read further chunks for it. Missing fields remain unknown.

### Bounds and corrupt input

`MAX_LOCAL_METRICS_CHARS = 4096` and `MAX_METRIC_VALUE = 999_999_999_999_999`. All counts, sums, and totals saturate at the cap; no addition overflows. A saturated value is displayed with a `+` and its derived average is omitted. A serialized document over 4096 characters is an error: the serializer keeps the previous stored blob and never writes the over-cap string.

The parser accepts version `1` only. The root must be a plain object. Recognized fields that are present must have the exact named shapes and valid integer ranges; missing recognized fields default to zero, and unknown extra keys are ignored on read and dropped at the next serialization. Any wrong type, negative, fractional, non-finite, or out-of-range value, an invalid timestamp pair, a malformed required section, malformed JSON, a non-object root, an over-cap string, or any other version invalidates the whole blob; there is no partial salvage. An invalid blob reads as the all-zero version-1 blob with `since = updatedAt = 0`, and reads never throw. The corrupt stored text stays in place until the next metric change; the next change writes a fresh valid blob. A future-version blob is therefore not preserved on a downgrade. Reads are pure: they never write or count as usage.

### Honest display

- **Acted-on proxy.** `actedOn` is `notes.thanks + notes.added_to_chat`; its rate is `actedOn / notes.shown` when `shown > 0`, otherwise no rate (`null`, shown as **Not available**). The heading is exactly **Acted on (Thanks + Added to chat)** and the line is exactly "A reaction proxy, not a measured saving." `knew_it` and `dismissed` stay visible beside it. No label calls this saved tokens, saved time, saved money, or avoided reviews.
- **Tokens.** For each scope and category, the average is `sum / reported` when `reported > 0`. Every token display carries `reported in R of C calls`, where C is `reviews.calls` or `explain.calls` for that scope. If R is 0, the display says `not reported by the provider`, never zero tokens. There is no combined cross-category sum.
- **Time.** The time average is `totalMs / measuredCalls` when `measuredCalls > 0`. The label calls it provider stream time, not time saved. Tokens and time are never converted to currency; there is no price table, dollar estimate, or saved-token formula.
- **Outcomes.** The UI shows the nonzero outcome counts and can show their sum. It shows `Not settled: N` only when `jobs > sum(outcomes)`, as in-flight, quota-paused, or forgotten work, never as a failure; it does not compute a success rate.
- **Timestamps and empty state.** Timestamps are shown as ISO UTC; the empty blob shows `No metrics recorded yet` instead of the groups. Number formatting stays English (`Intl.NumberFormat("en-US")`).

### Settings UI

The **Local metrics** fieldset sits in the existing settings card next to **Diagnostics**. Its only entry point is **Show metrics**, which toggles to **Hide metrics** and controls an `aria-expanded` result region. It fetches only when opened, never on mount, shows a loading text, and fetches again on a later open; closing hides content. A request guard ignores a stale late response. A network or HTTP error shows `Could not load local metrics.` and leaves the control usable. The fieldset works with a read-only or disabled config, after a failed settings Save, and when the settings config is missing: it reads the local route, not the settings form, and it depends on neither `writable` nor `storage.state`. There is no polling, JSON view, export, clearing control, or refresh timer.

The fieldset renders, in English and with English number formatting: `Recorded since <ISO UTC>` and `Last change <ISO UTC>` when non-empty, otherwise `No metrics recorded yet.`. It shows:

1. **Reviews** — jobs, calls, every nonzero outcome (`No outcomes yet.` when there are none), and `Not settled: N` only when `jobs > sum(outcomes)` (in-flight, quota-paused, or forgotten work, not a failure).
2. **Explain** — calls, cached, and every nonzero outcome (`No outcomes yet.` when there are none).
3. **Notes and reactions** — shown, Thanks, Added to chat, Knew it, Dismissed, and auto-closed, plus the **Acted on (Thanks + Added to chat)** proxy, count, rate, and the exact line "A reaction proxy, not a measured saving." A zero `shown` gives **Not available**, never `NaN`, `Infinity`, or a fake `0%`.
4. **Tokens** — Reviews and Explain separately, all six categories, each with its sum; `reported in R of C calls`; its average when R > 0; and `not reported by the provider` when R = 0. A saturated sum gets `+` and no average. No combined cross-category sum.
5. **Provider stream time** — Reviews and Explain separately, the total milliseconds or a readable ms/s value, `measuredCalls`, and the mean when `measuredCalls > 0`. It says this is time in model streams, not time saved.
6. **Saving** — the exact storage line: saved: `Saved in this profile on this device.`; pending: `Saving in this profile on this device…`; unsaved: `Not saved in this profile on this device yet.` plus `The host did not accept the last write. New metrics are kept in memory and retried on the next change.`; unavailable: `Not saved: host settings are unavailable.` plus `New metrics are kept in memory.`.

No raw error text, note text, or source path is shown, and there is no dollar sign. No review success rate is computed.

### Persistence, state, and the route

Every metric mutation updates the timestamps and serializes the latest blob. Persistence is a host settings merge update containing only `{ "localMetrics": "<blob>" }` for the `double-take` row; metrics never use replace. Writes are asynchronous and coalesced: at most one is in flight, newer changes mark the latest snapshot pending, and after a success the newest blob is written once. There is no polling timer and no background retry timer. A failed write stays in memory and is retried on the next metric change, while the previous persisted blob stays safe. If the host stops while a write is pending, the latest change is lost; there is no shutdown flush.

`storage.state` is runtime-only (never stored in the schema) and is one of:

| State | Meaning |
|---|---|
| `saved` | There are no unsaved in-memory changes. This is the initial state and does not imply that a write happened. |
| `pending` | A write is scheduled or in flight, or newer changes await it. |
| `unsaved` | The latest write threw or rejected. The previous persisted blob stays. |
| `unavailable` | The host settings service or its `update` method is missing. |

A read-only host is discovered only when a write fails; it reports `unsaved`, not `unavailable`. The route returns `200` with the in-memory metrics in every state and never includes a raw error message.

The read-only `GET`/`HEAD /api/dsh-double-take/metrics` route takes no `sessionId` or query input and uses the same Host/Origin fence and browser-session authentication as the other plugin routes. `GET` returns `200` and exactly this response shape (sample abbreviated; the real `metrics` is the full version-1 schema):

```json
{ "ok": true, "metrics": { "version": 1, "since": 0, "updatedAt": 0, "reviews": {}, "explain": {}, "notes": {}, "tokens": {}, "timeMs": {} }, "storage": { "state": "saved" } }
```

`HEAD` returns the same status with no body, and other methods get `405`. A corrupt stored blob returns the empty schema, never an error. The route never writes, counts, or resets anything; there is no reset, export, clear, or install-count field or control.

The schema field is `z.transform(z.string(), (value) => value.length > MAX_LOCAL_METRICS_CHARS ? '' : value).volatile().default('')`, where `MAX_LOCAL_METRICS_CHARS` is `4096`. The raw initial value is read before `normalizeConfig()`, including malformed or oversized text; the parser then returns the empty blob without throwing. Later `updateConfig` and live config changes never reset or reload the accumulator. Settings saves preserve both `topicMemory` and `localMetrics`: a row writer serializes only the existing `topicMemory` callback, the `localMetrics` callback, and config-handler `settings.update`/`settings.replace` calls. The queue belongs to the row ownership token, not one `apply` call: accepted work extends the current owner's tail, and a new owner inherits the previous tail, so it waits behind an in-flight write from the previous owner. Work queued by an owner that has since been disposed (its token is no longer active) is rejected before it runs and never reaches settings; the check applies both when the work is enqueued and again at the queue head. Releasing ownership deactivates the token but leaves it in place as the queue carrier. `preserveFields()` is evaluated inside that slot, so a config replace includes the newest values of both fields; any metric mutation during a replace is persisted by the next queued write. The queue continues after a rejection. The update checker's `persist` stays outside this queue and is unchanged.

### Install counts

A local plugin cannot know installations: there is no device identifier, telemetry upload, or registration, and no field in the schema, route, or UI reports an install count. For 0.9.1 this is docs-only. A maintainer may consult the public npm download point for package `dsh-double-take` only if that package is actually published there and the endpoint returns data, and the public GitHub repository counters for `PipaGs/dsh-double-take` when available. Availability and exact URLs are [UNVERIFIED], and the plugin makes no network request for them. A recorded snapshot must name its source and retrieval date, and must state that npm downloads count package fetches, not distinct users or successful installs (CI, mirrors, and repeated installs inflate them), and that GitHub stars, forks, and release-asset downloads do not count git clones and are not installs. Omit the snapshot when data is unavailable, and never present these numbers as Double Take installs. There is no collector script and no dynamic network call in 0.9.1.

## Limitations

- Notes themselves are in-memory only; a host restart forgets them. The bounded `knew_it` topic tokens and 8-character deterministic FNV-1a exact-repeat seen hashes live in the settings row's `topicMemory` field and survive restarts. The stored tokens are reconstructable and can reveal the acknowledged note body: joining them can reproduce the normalized body, and when a short note or CJK text normalizes to a single token, that token alone is the whole normalized body. The aggregate `localMetrics` counters also survive restarts through the same row; they hold no note text either.
- Dismissal is durable for the page and the host process, not across restarts; dismissal reason counts, rule-proposal declines, and cached explanations are also in-memory only.
- Polling is not a push channel: a note can take up to one poll interval to appear.
- There is no CLI or headless delivery: the note card, the Plugins settings card, and the session header action are the only surfaces, and all three need the GUI's web server.
- A route saved through the settings card or the session action is validated against live model metadata before it is persisted; a route written directly into a profile patch is not, and an unknown route simply fails quietly on the first review. The automatic route always consults the live registry and model catalog before it calls anything.
- The routes require the connection's browser session: they reject cross-origin browser traffic and unauthenticated requests, but any client that holds the GUI's session cookie and knows a session id can read that session's notes and status counters. Keep the DSH web server on loopback and treat the browser session as the access boundary.
- While no route resolves, the engine re-reads the live registry at each qualifying turn until discovery succeeds. Discovery never opens a generation stream, and the cooldown and delta gates bound how often it runs.
- The reviewer reads the full committed log once per session through the synchronous `snapshotEvents()` accessor, which DSH marks deprecated. After that seed the plugin follows the `session/event` feed and keeps a bounded recent-event window, so steady-state review never re-reads the log; a future DSH that removes the accessor degrades resumed-session context to feed-only instead of breaking the reviewer. Alongside the raw window it keeps a bounded side buffer of the most recent visible messages and per-turn assistant text, so a long noisy turn — a visible answer followed by thousands of tool events — cannot erase the current answer from the reviewer excerpt or the output gate.
- Notes accumulate per session up to an internal budget of 12; the budget is a safety constant, not a config key. Resolved notes stay inside it, so the active stack and the history are both bounded and the history never grows without bound.
- At most 200 sessions are tracked at once; the oldest session gives up its slot, its notes, and its model override when the table is full.
- At most 200 per-session model and mode overrides are retained, and a `session/disposed` event forgets the session's notes, dedupe, overrides, and runtime together.
- A session in `Custom` mode reuses the global additional reviewer instructions; there is no per-session instruction field in the session header.
- The reviewer is a language model. Treat its note as a prompt to check something, not as a verified fact.
- Current DSH has no native plugin auto-update and no public update API a plugin may call, so the plugin only checks and notifies; installing a found release, and the Desktop restart it needs, stay manual.
- The explicit host language seam is the `locale` settings namespace's `preference` field, read through the public `settings.describe()` form projection; DSH exposes no host-side locale service, and with no stored preference the host has no language signal at all. The message branch of the priority is model-side language inference, so it is not deterministic the way the host-tag branch is.
- Structured shell exit codes and touched file paths are only partly available from public event metadata: `tool/result` carries paths only for tools that define a presentation meta, and a shell exit code appears only inside rendered output text, which the capsule deliberately excludes. Both are reported as unavailable rather than read from raw arguments or output. Because those paths exist only for tools that define a presentation meta, source-touch `auto_closed` is best-effort and never triggers from raw arguments or rendered output.
- UI strings and all shipped or public text are English-only by design, except the three owner-approved translated README files (`README.ru.md`, `README.zh-CN.md`, `README.es.md`), which are the only allowed non-English repository prose. A source-level test rejects CJK, Cyrillic, Greek, and Hangul ranges in addition to unrelated project references.

## Test coverage

The suite covers adaptive DeepSeek route discovery, the documented and installed-style route variants, arbitrary exact overrides, partial pins, the blank-config gate, no-route fail-quiet and route recovery, live reconfiguration, the strict verdict shape, silent/malformed/non-text verdicts, deduplication, cooldown, the delta gate, the bounded event window and gap recovery, tool-event flood retention, session scoping and dismissal, the optional note source schema and its exact-path-only prompt invariant, the per-note source storage and dismissal, the bounded multi-note stack and its deliberate order, the copyable-source and Open file navigation seams, the Add to chat draft write with its one-click-one-insertion and Enter-submits-only lifecycle and its never-send guarantee, the connection bridge route shape for the combined GET/HEAD/POST routes, the status pending-note count after dismissal, the bounded client resolution memory, the resolve API with its exact `dismissed` and `added_to_chat` actions, the bounded and session-isolated notification history and its UI, the read-only status diagnostics, connection Fetch route registration with Request/Response semantics and bodyless HEAD responses, the document-relative browser URLs, bounded context, the adaptive response-language directive, deterministic language-skill detection with a three-skill cap and no keyword guessing, the single-reviewer guard, the browser bundle envelope, and the human-only source invariant. It also covers the per-session runtime queue and counters, transient retry and permanent/quota classification, the whole-call deadline, backlog flushing, and resume; the volatile config live-update path; the settings persistence split (reset for automatic, merge for pinned); the config and session routes; the settings card and session-header model override; the adaptive review profile, the reviewer strictness modes with their deterministic threshold gating, verbatim additional-instruction composition, diagnostics non-leak, and per-session mode override isolation, and the editable Custom reviewer prompt with its verbatim replacement composition and host-row persistence. The package declares no runtime dependencies of its own: its only non-relative import is the host-provided `@deepseek-ai/schemastery` Config schema, and installation ships the committed build instead of compiling it. Development enforces the generated-output contract with two gates: `npm run typecheck` compiles `src/**/*.ts` with TypeScript 7.0.2 and requires zero diagnostics, and `npm run check:drift` rebuilds the sources into an ignored scratch directory and requires the committed `lib/*.js` to match byte for byte.

The suite also covers the update checker: the stable-tag parser and comparator, the latest-release payload (drafts and prereleases ignored), the exact pinned install-spec string, the once-per-day scheduler (startup due/not-due, the failed check that does not stamp, the manual check that bypasses the guard, crossing midnight, disabling, and re-enabling), local-midnight calendar math across a DST transition, bounded and malformed responses, the request payload (only the release URL and a cancellation signal), the update route and its persistence, the update fields in the row schema, the preservation of the update state across an automatic reviewer save, and the settings card's update controls, notice, dismissal, and no-install guarantee.

Local metrics and the 0.9.1 documentation gates have their own coverage. `test/metrics.test.js` covers the version-1 schema, parser rejection, serializer, saturation, and call meter. `test/metrics-runtime.test.js` and `test/metrics-explain.test.js` cover stream invocation, usage, timing, settlement, and late data. `test/metrics-capture.test.js` covers review jobs and raw outcomes, notes, and reactions. `test/metrics-persistence.test.js` covers merge-only coalesced writes, failed retry, read-only and unavailable states, and serialized row writers. `test/metrics-route.test.js` covers the GET/HEAD route, a corrupt stored value, and the storage state. Local metrics cases in `test/client-ui.test.js` cover the on-open fetch, loading, error, read-only form, proxy wording, and storage states. The documentation gates cover release consistency, rename acceptance, repository language, install discovery, and the invariant; the release tests also pin the 0.9.1 mirrors, the version-neutral migration, and the shortened English docs. `npm run check:js` covers `lib/metrics.js`.

## Development and gates

`src/*.ts` is the source of truth and `lib/*.js` is its committed output. Both change together: run `npm run build` after any source edit, because an install ships the committed files and never compiles them. The source is authored in TypeScript `7.0.2`, which is pinned and was verified against the npm `latest` dist-tag at the same version.

`npm run typecheck` runs `tsc -p tsconfig.json --noEmit` and requires zero diagnostics; `npm run build` writes `lib/*.js`. `npm run check` runs typecheck, build drift, and `node --check` on every shipped file; `npm test` runs `check:js` plus the full `node --test` suite. `npm run check:drift` rebuilds `src/` into an ignored scratch directory and requires `lib/*.js` to match byte for byte, so a stale or hand-edited build fails the gate.

`npm run smoke:local` packs the tree, installs that tarball into a scratch directory under `node_modules/`, and checks the install: the tarball file list, the absent install hooks, the main and subpath exports, the `Config` schema, and the browser bundle envelope. It uses the workspace npm cache and reaches the network only when npm cannot resolve the `@deepseek-ai/schemastery` peer from that cache; passing a `github:` spec as its argument always installs from the network. The tests and the dev-only scripts stay JavaScript on purpose: the tests read the exact committed `lib/*.js` an install loads, and the scripts run directly under Node without a build.

The versioned upstream baseline and read-only adoption workflow live in [docs/upstream/](./upstream/README.md). Its [workflow.md](./upstream/workflow.md) describes a reproducible, read-only triage process: it records facts and dispositions, and every real gap becomes its own separately scoped task before any code, prompt, or config changes.
