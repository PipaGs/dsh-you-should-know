# Design: YSK feedback, visibility, memory, and Explain (0.6.0 + 0.7.0)

**Status: approved. The owner approved the design and all three formerly pending choices on 2026-12-19: cooldownTurns 5, maxReviewerCallsPerHour 8, and topicMemory in the plugin settings row.** This document specifies exactly the scope the owner approved on 2026-12-19 ("давай 2"): release 0.6.0 ships feedback and visibility; release 0.7.0 ships memory and Explain. It adds no feature, refactor, or threshold beyond that scope. Repository-facing prose is English per AGENTS.md.

Observation baseline: repository PipaGs/dsh-you-should-know, branch main at 73b715d8fe838a541e51c5c630744021e8e57e8b (version 0.5.3), read on 2026-12-19.

## 0. Provenance

Tags mark who owns each decision:

| Tag | Meaning |
|---|---|
| [OWNER] | Decided by the owner; binding. |
| [ENGINEER] | Concrete default chosen by the engineer inside the approved scope; the builder may refine wording/placement but not the contract. |
| [UNVERIFIED] | Reported by research or code-scout, not independently re-verified in this session; never treated as a repo fact. |

| Decision | Status |
|---|---|
| Two releases: 0.6.0 = feedback + visibility; 0.7.0 = memory + Explain | [OWNER] |
| Human-only invariant unchanged; no transcript, no steering, no new model calls | [OWNER] |
| Dismiss reason chips: closed reason set, deterministic ~1-in-5 sampling, dismiss stays immediate | [ENGINEER] |
| Quick dismissal = within 30 s of delivery; reuses the quiet-streak cooldown multiplier | [ENGINEER] |
| Repeated reasons (>=3) propose a fixed instruction; human adds it through the existing config path | [ENGINEER] |
| Critical-only is a visibility filter on active cards only; gating and cost unchanged | [ENGINEER] |
| Related-note digest groups by exact same source path; per-note actions preserved | [ENGINEER] |
| Default cooldownTurns 3 -> 5 | [OWNER] |
| Default maxReviewerCallsPerHour 12 -> 8 | [OWNER] |
| minDeltaChars stays 1200 | [OWNER] |
| Durable topic memory lives in the plugin settings row, not ctx.storageDomain (substitution for "DSH storage") | [OWNER] |
| Topic records hold up to 64 normalized lowercase word tokens from a note acknowledged with knew_it (the non-ASCII fallback may retain punctuation) and bounded deterministic FNV-1a exact-repeat seen hashes; words are reconstructable, but no full note text or excerpt is stored | [ENGINEER] |
| Note closes (auto_closed) when the next completed turn touches its exact source path | [ENGINEER] |
| Explain shows a delivery-time provenance snapshot (mode, kind, instructions trigger); capsule stays server-only | [ENGINEER] |

## 1. Intent

Make the reviewer quieter and more accountable without changing what it is: a human-only second opinion. 0.6.0 lets the human say why a note was dismissed, backs off when dismissals are quick, turns repeated reasons into an optional reviewer instruction, hides non-critical cards on request, and folds related cards into one digest. 0.7.0 remembers acknowledged topics across restarts, closes a note when the work touches its source, and shows which signal produced a note. Every change keeps the note out of the transcript and out of the primary agent's context unless the human presses Add to chat.

## 2. Goals

- G1. Optional, closed-set dismissal reasons sampled deterministically (~20%), never blocking the immediate dismiss.
- G2. A quick dismissal extends the effective cooldown through the existing quiet-streak machinery.
- G3. Repeated reasons propose one fixed, safe reviewer instruction that only the human can add via the existing config path.
- G4. A critical-only toggle hides non-critical active cards while keeping them in history; reviewer gating and cost are untouched.
- G5. Active notes sharing one source path render as one digest with per-note actions intact.
- G6. Stricter default frequency (owner-confirmed: cooldownTurns 5, maxReviewerCallsPerHour 8).
- G7. A bounded, durable topic memory (knew_it topic tokens plus deterministic FNV-1a exact-repeat seen hashes) that survives restart in the settings row, suppresses recurring acknowledged topics across sessions, and still drops exact repeats after restart.
- G8. A note auto-closes when the next completed turn touches its exact source path.
- G9. Explain reveals a delivery-time provenance snapshot without exposing the evidence capsule.

## 3. Non-goals and anti-goals

- No new reviewer/explain model calls, no new runtime dependency, no new route family beyond the existing /api/dsh-you-should-know/* surface.
- No change to reviewer gating, admission, the verdict contract, the hourly-budget mechanics, or the 12-note / 200-session safety caps.
- No auto-writing of additionalInstructions or any config field without an explicit human action.
- No free-text reason input; reasons are a closed enum only.
- No full note text or excerpt, source path, conversation excerpt, or evidence capsule in the durable topic blob.
- No persistence of full notes across restart; notes stay in-memory. Only bounded knew_it topic tokens (reconstructable words from acknowledged notes; no full note text or excerpt) and deterministic FNV-1a exact-repeat seen hashes persist.
- No mounting of ctx.storageDomain, no session-log writes, no browser storage, no file writes, no child processes.
- No refactor of unrelated code, no new thresholds beyond those named here, no telemetry.
- Anti-goal: a digest that merges resolutions, or a critical-only filter that stops the reviewer running or drops notes from history.

## 4. Invariants and constraints

- I1. Human-only: no agent.steer/inject/followup, no inbox/wake, no transcript or session-log append, no model-context change. test/invariant.test.js FORBIDDEN shapes stay absent from shipped lib/*.js.
- I2. Durable state uses only the host settings service seam (settings.update / settings.replace on row 'you-should-know'). No writeFile, localStorage, sessionStorage, child_process, or process.env in shipped sources (test/invariant.test.js).
- I3. Unknown fields and old settings never crash: every new field has a safe default; the durable blob is version-gated and validated; corrupt or future-version data resets to empty.
- I4. TypeScript sources typecheck with zero diagnostics; committed lib/*.js is the current npm run build output (npm run check:drift); a src/**/*.ts change carries rebuilt lib/**/*.js in the same change; no hand-edited lib.
- I5. The evidence capsule remains server-only (NoteView at src/core.ts:217-227 already omits it); provenance sent to the client is a tiny bounded subset, never the capsule.
- I6. No new runtime dependency; no new model calls beyond the existing reviewer and explain calls.

## 5. Release 0.6.0 contract — feedback and visibility

### 5.1 Dismiss reason chips

Behavior. Dismiss resolves the note immediately exactly as today (src/client.ts dismissNote -> resolveOnHost 'dismissed' -> markResolved; host resolve at src/core.ts:2410-2428). After the note is resolved and removed from the active stack, the client MAY show an optional row of reason chips. Chips never delay, block, or undo the dismiss; ignoring them leaves a plain dismissal. [ENGINEER]

Deterministic sampling. Show chips when a deterministic 32-bit hash of the note id satisfies hash(note.id) % 5 === 0 (~20% of notes, stable across polls and re-renders, no Math.random, no new counter). The hash is a pure string hash (e.g. FNV-1a) over the stable note id `${sessionId}:${sequence}`. [ENGINEER]

Closed reason set (wire ids and labels). [ENGINEER]

| id | Label |
|---|---|
| not_relevant | Not relevant to this change |
| too_verbose | Too long / too much detail |
| too_minor | Too minor to act on |
| incorrect | Points at the wrong place |
| other | Something else |

already_known is intentionally absent: the existing 'Knew it' resolution already covers acknowledged topics and feeds durable memory (6.1), so a separate chip would be redundant. Five chips maximum. [ENGINEER]

Wire/state. The dismiss route (src/core.ts readResolution :2925-2929, applyResolution :2932, resolutionPayload :2941) accepts an optional `reason` alongside `action`. A chip click posts {sessionId, noteId, action:'dismissed', reason} for the already-dismissed note. The host annotates the note (StoredNote.dismissReason) rather than re-resolving it; resolve() still returns false for an already-resolved note, so the annotation is a separate bounded branch that only sets dismissReason on a note whose resolution is 'dismissed'. An unknown/absent reason is ignored and never fails the dismiss. The reason is recorded once per note (first valid reason wins; re-clicks do not double-count). [ENGINEER]

Reason counting. An engine-wide in-memory bounded map reasonId -> count increments on the first reason recorded for a note. It is reset on restart (durability is 0.7.0, not here). 'other' is counted but never proposes a rule (5.3). [ENGINEER]

Edge cases. Session switch fences the chip post to the owning session (same guard as src/client.ts:1474-1479). A note resolved by knew_it/thanks/add_to_chat never shows dismiss chips. The chip row is page state; it disappears on session switch and is not persisted. Privacy: reasons are closed enum ids, no note text, no free text.

### 5.2 Quick dismissal extends cooldown

Definition. A dismissal is 'quick' when it lands within QUICK_DISMISS_WINDOW_MS = 30000 ms of the note's delivery (now() - note.createdAt <= 30000 at the moment resolve() sets resolution 'dismissed'). 30 s is the engineer default for the owner's ~30 s proposal. [ENGINEER]

Mechanism. Reuse the existing quiet-streak machinery (src/adaptive.ts): on a quick dismissal, resolve() calls noteQuietOutcome(state.adaptive), incrementing quietStreak (cap 64). effectiveCooldownTurns = cooldownTurns * min(quietStreak + 1, 4) then grows exactly as it does for silent/duplicate/suppressed outcomes. No new multiplier, cap, or state field. A normal (non-quick) dismissal leaves quietStreak unchanged, as today. thanks/add_to_chat still resetQuiet. [ENGINEER]

Edge cases. Only the first dismissal resolution counts; the later reason-chip annotation (5.1) never touches adaptive. createdAt is delivery time, so a note dismissed long after delivery is not quick even if the human clicks fast. The extension is bounded by the existing 4x multiplier. Privacy: no new data; cooldown is already a status counter.

### 5.3 Repeated reasons propose a reviewer instruction

Trigger. When one non-'other' reason id reaches REPEAT_RULE_THRESHOLD = 3 recorded dismissals in the current host process, the engine derives one rule proposal for that reason. 'other' never proposes. [ENGINEER]

Fixed safe wording (closed map; no note text, no source, no conversation). [ENGINEER]

| reason | Proposed additionalInstructions sentence |
|---|---|
| not_relevant | Skip findings that are not relevant to the current change. |
| too_verbose | Keep each note to one or two short sentences; omit background detail. |
| too_minor | Raise only findings that clear a strict importance bar; skip nitpicks and minor style issues. |
| incorrect | Verify each finding points at the correct source before raising it. |
| other | (no rule proposed) |

too_verbose maps to shorter notes; too_minor maps to a stricter importance gate. Both sentences are fixed host wording. [ENGINEER]

Wire (no new route, no new route capability). The existing GET /api/dsh-you-should-know/notes response gains a top-level optional member ruleProposal: { reasonId, sentence } | null. The engine derives it on each notes() call from its in-memory reason counts, the closed sentence map above, the in-process declined set, and the current config.additionalInstructions: it returns the first non-'other' reason whose count >= 3, whose sentence is not already contained in additionalInstructions, and whose id is not in the declined set; otherwise null. There is no separate delivered/proposed flag — every notes poll while a proposal is pending carries it, and the existing 7 s notes poll (src/client.ts POLL_MS :33, poll :1283-1307) drives the UI. [ENGINEER]

Add path (full-config round-trip). The client validates the ruleProposal payload (closed reasonId, exact sentence from the map) and shows the exact sentence with Add to instructions and Not now. Nothing is written until the human clicks Add. On Add the client reads the current config (GET /api/dsh-you-should-know/config), appends the sentence to additionalInstructions, and POSTs the FULL config payload — every field, exactly as the settings card save() does (src/client.ts:1662-1707) — through the existing config route (postConfig). The full round-trip is required because an automatic config POST uses settings.replace, which resets every volatile field it is not handed (src/core.ts:3253-3255); posting one field would silently clear the rest. The host persists via the settings service and engine.updateConfig applies it; once additionalInstructions contains the sentence, the engine stops returning that ruleProposal. If the append would exceed MAX_ADDITIONAL_INSTRUCTIONS_CHARS = 2000 (src/review-strictness.ts:53), the client shows the limit and does not Add; the human edits instructions manually in settings. The engine never writes additionalInstructions itself. [ENGINEER]

Not now path. Not now POSTs a new bounded action on the EXISTING session POST route (src/core.ts session() :3206-3243, registered in ROUTE_CAPABILITIES src/index.ts:441-454): { action: 'decline-rule-proposal', sessionId, reasonId }. The engine validates reasonId against the closed set and adds it to a bounded in-process declined set; an unknown id is a bounded 400, never a crash. No new route and no new route capability are added. [ENGINEER]

Edge cases. Reason counts and the declined set are both in-process and reset on restart (0.6.0 memory is not durable); a decline therefore suppresses the proposal only for the current host process and does not persist across restart. A reason whose sentence is already present in additionalInstructions is not proposed. 'other' never proposes. Privacy: the proposed sentence is fixed host wording, not derived from note text or conversation; the human sees the exact text before approving.

### 5.4 Critical-only visibility toggle

Behavior. A new config field `criticalOnly: boolean`, default false, filters the ACTIVE card stack only. When true, notes with importance !== 'critical' do not render as cards; they remain in history and remain counted in the host's unresolved noteCount. The reviewer still runs, still admits high and critical findings, and still spends the same budget. This is a view filter, not a gating or cost change. [ENGINEER]

Wire/state. New boolean config field criticalOnly, default false, added to the config schema (src/index.ts:145-164), DEFAULT_CONFIG (src/core.ts:539-554), configView (:3308-3325), and readConfigFields (:3291-3302). It is a volatile config field like the others; it is NOT part of the durable topic blob. The filter is applied in notes() (src/core.ts:2372-2377) by filtering pendingNotes before activeView — NOT inside activeView, because history() reuses activeView (src/core.ts:2389) and history must stay unfiltered. The host's unresolved noteCount (status, src/core.ts:2694 via pendingNotes :2350-2352) still counts every unresolved note regardless of the filter; the client derives hidden = noteCount - visible.length for the indicator. [ENGINEER]

UI. A small Critical only toggle in the dock header (near the History toggle, src/client.ts:1438-1445) and a matching checkbox in the settings card. Toggling writes criticalOnly through the existing config route using the SAME full-config round-trip as the settings card save() (GET config, merge the one field, POST every field; src/client.ts:1662-1707), because an automatic POST uses settings.replace and would reset volatile fields it is not handed (src/core.ts:3253-3255). When on and some notes are hidden, the dock shows a bounded indicator such as 'N non-critical notes hidden' with a way to turn the filter off. The toggle is page/config state, not a note resolution. [ENGINEER]

Edge cases. Toggling off re-shows existing non-critical notes on the next poll. The filter applies before digest grouping (5.5). noteCount/status stay honest (unresolved total, not visible total). Privacy: no new data exposed; the toggle is a boolean preference in the settings row.

### 5.5 Related-note digest

Relation. Group active notes by exact, case-sensitive equality of source.path (the grounded path string). Two or more active notes sharing one path render as one digest card. Notes without a source path are never grouped. Different paths never group. This is the conservative, explainable relation. [ENGINEER]

Rendering. Client-side only, in the visible stack (src/client.ts orderNoteCards / visible.map :1415-1504). The host notes route still returns individual notes; note identity and resolutions are unchanged. A digest card shows the shared path, a count header ('You should know · N notes on <path>'), and each note as a sub-row with its own text and its own Knew it / Thanks / Explain / Add to chat / Dismiss actions. The digest accent is critical if any member is critical. The critical-only filter (5.4) applies before grouping. [ENGINEER]

Edge cases. Each member resolves individually through the dismiss route; resolving one member leaves the others. A digest with one remaining member renders as a normal card. Grouping is recomputed each poll and is stable for a fixed note set. Privacy: the digest shows only what individual cards already show (note text, source path); no new data.

### 5.6 Stricter default frequency

Confirmed defaults. cooldownTurns 3 -> 5 and maxReviewerCallsPerHour 12 -> 8, approved by the owner on 2026-12-19. minDeltaChars stays 1200. No upstream number was published; these are owner-confirmed choices. [OWNER]

Where. DEFAULT_CONFIG (src/core.ts:539-554), the schema defaults (src/index.ts:145-164), and the README/reference default tables. LIMITS ranges are unchanged (cooldownTurns 1-100, maxReviewerCallsPerHour 1-60). [ENGINEER]

Migration. Defaults apply to fresh or missing config only. An existing saved row keeps its stored cooldownTurns/maxReviewerCallsPerHour; the build does not force-overwrite a human's saved values. Document this in the release notes. [ENGINEER]

## 6. Release 0.7.0 contract — memory and Explain

### 6.1 Durable topic memory (settings-row substitution)

Substitution confirmed by the owner. The earlier phrase "DSH storage" is replaced by the plugin's existing settings row. ctx.storageDomain is installed as a package but is NOT mounted in this Desktop assembly [UNVERIFIED in this session; reported by code-scout]. The settings row 'you-should-know' (src/index.ts:172) is the only wired durable persistence. The build must NOT assume storageDomain can be mounted. The owner confirmed this substitution on 2026-12-19. [OWNER]

Policy. Two kinds of record persist in one engine-wide durable store, both derived from the existing dedupeKey/fingerprint abstraction (src/feedback.ts): (a) knew_it topic tokens — up to 64 normalized lowercase word tokens from the acknowledged note (the non-ASCII fallback may retain punctuation; the words are reconstructable from the blob, and no full note text or excerpt is stored) — recorded only when the human presses Knew it (SUPPRESSING_RESOLUTION; resolve() src/core.ts:2410-2428); and (b) exact seen hashes — an 8-character deterministic FNV-1a hash of the normalized dedupeKey output for every delivered note. Today knownFingerprints and seen are per-session, in-memory, lost on restart (knownFingerprints cap 32). 0.7.0 makes both engine-wide and durable. Ordinary delivered notes still do not persist as text; only their seen hash persists. [ENGINEER]

Matching. knew_it topics keep the existing fingerprintsMatch (src/feedback.ts: exact, or >=3 shared distinct tokens and >=80% containment of the smaller set, >64 raw tokens exact-only), so a topic acknowledged in an earlier session can resurface in different words and still be suppressed ('suppressed' in deliverNote, src/core.ts:1774-1810). Exact seen keys use EXACT hash equality only — never fingerprintsMatch — so an exact repeat after restart is still dropped ('duplicate'), while a reworded topic that was merely seen (not knew_it) is allowed through. This preserves today's behavior: a merely-seen note never suppressed reworded repeats. [ENGINEER]

Storage schema. One new settings field `topicMemory`, a bounded JSON string (z.string().max(8192).volatile().default('')). Decoded shape, version 1: [ENGINEER]

```
{ "version": 1,
  "topics": [
    { "tokens": ["..."],   // <=64 normalized lowercase word tokens from the acknowledged note; reconstructable, no full note text or excerpt
      "addedAt": 0,          // epoch ms
      "lastMatchAt": 0,      // epoch ms, refreshed on match
      "matches": 0 }         // bounded count
  ],                         // <=64 topics (MAX_DURABLE_TOPICS)
  "seen": [
    { "h": "1a2b3c4d",       // 8-char lowercase hex of a 32-bit hash of dedupeKey(note)
      "at": 0 }              // epoch ms of delivery
  ] }                        // <=128 entries (MAX_DURABLE_SEEN)
```

Bounds and size accounting. MAX_TOPIC_MEMORY_CHARS = 8192 for the whole serialized blob; MAX_DURABLE_TOPICS = 64; MAX_TOPIC_TOKENS = 64 per topic; MAX_DURABLE_SEEN = 128. Each seen entry serializes to roughly 30 chars, so 128 entries cost about 3.9K chars; topics take the remaining budget. On every write the engine serializes topics + seen and, if the result exceeds 8192 chars, evicts LRU until it fits: oldest seen (by at) first, then oldest topics (by lastMatchAt). [ENGINEER]

Privacy. The blob holds up to 64 knew_it topic records, each with up to 64 normalized lowercase word tokens from the acknowledged note (the non-ASCII fallback may retain punctuation), plus up to 128 exact-repeat seen hashes. The stored words are reconstructable from the blob and can reveal the acknowledged note body; no full note text or excerpt is stored. A seen hash is an 8-character deterministic FNV-1a hash of the normalized dedupeKey, not the note. Hash collisions are possible but can only cause a rare false 'duplicate' (a dropped note), never a leak. The blob holds no source path, conversation excerpt, or evidence capsule. The blob never enters the transcript or model context; the primary agent never sees it. Only the human's settings row stores it. [ENGINEER]

Validation and versioning. On load (loader/volatile-update, src/index.ts:394-406) the engine parses topicMemory; a non-string, empty, non-JSON, wrong-version (version != 1), oversize (>8192), or malformed value resets the WHOLE blob to an empty store {version:1,topics:[],seen:[]} and never crashes. Each topic is validated (tokens array of strings <=64, numeric timestamps) and each seen entry (8-char hex h, numeric at); invalid entries are dropped. A future version written by a newer build is ignored/reset by an older build. [ENGINEER]

Eviction. Topics: LRU by lastMatchAt; adding beyond MAX_DURABLE_TOPICS evicts the oldest; a match refreshes recency (mirrors createFingerprintSet.add). Seen: LRU by at; adding beyond MAX_DURABLE_SEEN evicts the oldest. The 8192-char cap is enforced after both, evicting oldest seen then oldest topics as above. [ENGINEER]

Read path. On engine start the blob loads into an engine-wide durable known-topic set AND an engine-wide durable seen-hash set. In deliverNote (src/core.ts:1774-1810) the candidate's dedupeKey is checked: durable known topics via fingerprintsMatch -> 'suppressed'; the durable seen hash via exact equality alongside the per-session state.seen.has check (:1782) -> 'duplicate'. A reworded merely-seen note passes (exact only). [ENGINEER]

Write path and preserveFields. The engine gains an optional onDurableChange(blob) callback; src/index.ts wires it to settings.update(rowId, { topicMemory: blob }) (merge, not replace, so live config fields are not reset), fail-quiet when settings are unavailable/read-only (degrade to in-memory, as today). The callback fires on a knew_it that changes the durable topic set AND on every successful delivery that adds a seen hash (alongside state.seen.add, src/core.ts:1784); writes are bounded by the reviewer hourly budget. preserveFields (src/index.ts:430) MUST include the current topicMemory blob alongside update.state and recentCheckDiagnostics, because automatic config POST uses settings.replace (src/core.ts:3535-3570) which would otherwise erase it. [ENGINEER]

Reset implications. Clearing or replacing the settings row without preserveFields forgets durable topics and seen hashes; this is expected. No new reset UI is added (out of scope). Session/disposed (src/index.ts:380-387) still forgets per-session notes/dedupe/runtime; the durable engine-wide store is independent of any one session and survives session disposal. [ENGINEER]

Edge cases. Restart loads the blob before the first review; a recurring acknowledged topic in a new session is suppressed and an exact repeat is dropped. Two sessions acknowledging near-duplicate topics share one engine-wide store. A corrupt blob degrades to empty (no suppression) rather than crashing. Privacy: a corrupt blob is discarded; the reset blob holds no full note text or excerpt.

### 6.2 Note closure on next-turn source touch

State name. A host-set resolution `auto_closed`. StoredNote.resolved = true, resolution = 'auto_closed', resolvedAt = now(). It is host-initiated, not a client-posted action; the client resolution enum (FEEDBACK_RESOLUTIONS) is unchanged. History shows it with the label 'Closed (source touched)'. The client ResolutionTag union (src/client.ts:860) gains 'auto_closed'. [ENGINEER]

Evidence seam. collectEpisodeEvidence (src/evidence.ts:185) already gathers EpisodeEvidence.resources (:80) — the distinct touched paths from tool/result presentation meta (resourcePathsOf :142 reads meta.path and meta.diffs[].path). In observe() (src/core.ts:2206-2347), after the turn is buffered and turnIndex increments, compute the turn's evidence and close any active note whose source.path exactly equals a touched resource path. Run this closure BEFORE the review gates so it happens even when cooldown/budget skip the review; reuse the same evidence object for the review to avoid double work. [ENGINEER]

Match rule. Exact, case-sensitive string equality between note.source.path and a touched resource path (consistent with grounding). Only notes WITH a source.path can auto-close; notes without a source never auto-close. [ENGINEER]

Edge cases. Closure runs before deliverNote in the same observe(), so a note delivered on this turn is not yet in state.notes and cannot close itself; only pre-existing notes close. auto_closed does not touch adaptive (it is not human feedback) and frees NO slot in the 12-note budget: resolve keeps the note in state.notes (src/core.ts:2410-2428), and the budget gate counts state.notes.length including resolved notes (deliverNote :1783; observe gate :2238). The note stays in history (historyCount :2398-2403). Like any resolution it leaves the unresolved pendingNotes/noteCount (:2350-2352, :2694), but that is ordinary resolution accounting, not a freed budget slot; the 12-note cap is a non-goal and stays unchanged. Touched paths are only partly available (docs/reference.md:333: paths exist only for tools that define presentation meta), so closure is best-effort and must be documented as such. Privacy: closure reuses already-collected touched paths; it is a host state change and never enters the transcript.

### 6.3 Explain provenance snapshot

Snapshot at delivery. deliverNote (src/core.ts:1774-1810) captures an immutable provenance snapshot on the note: { mode: state.reviewMode (the effective mode used for that review, set at :2269-2270), kind: note.kind, instructionsApplied: boolean (config.additionalInstructions non-blank at delivery), customPromptApplied: boolean (config.customReviewerPrompt non-blank at delivery) }. Later config changes never alter a stored snapshot. [ENGINEER]

Wire. NoteView (src/core.ts:217-227) and activeView (:2355-2370) gain a bounded `provenance` member. ClientNote (src/client.ts:178-188) gains `kind`, `because`, and `provenance` (it lacks kind and because today). The evidence capsule is NOT added to any client view (I5). [ENGINEER]

Display. The client renders a small deterministic provenance line from the snapshot (mode label via REVIEW_MODE_LABELS src/review-strictness.ts:44, kind, and 'custom instructions applied' / 'custom prompt applied' when true), shown with the note/explanation regardless of whether a model call runs. This is host data, not model output. [ENGINEER]

Explain prompt. buildExplanationPrompt (src/explain.ts:94) includes the provenance snapshot in the FINDING section so the explanation can reference the signal; EXPLAIN_INSTRUCTIONS (src/explain.ts:19-29) is updated to mention provenance. The explanation stays bounded (<=1200 chars, parseExplanation src/explain.ts:126), cached per note, fail-quiet, and never resolves or injects. No new model call is added; this reuses the existing explain call. [ENGINEER]

Edge cases. A note delivered before 0.7.0 has no provenance snapshot; the client renders nothing for it (optional member) and never crashes. The provenance line exposes only mode/kind/booleans — no capsule, no conversation, no note text beyond what the card already shows. Privacy: provenance is a tiny bounded subset, explicitly not the whole evidence capsule.

## 7. Privacy and documentation impact

- The durable topic blob holds bounded knew_it topic tokens (reconstructable words from acknowledged notes; no full note text or excerpt) and bounded deterministic FNV-1a exact-repeat seen hashes only (6.1); notes themselves stay in-memory and are still lost on restart.
- README.md:163 and README.md:174 and docs/reference.md:318-319 currently state notes/dismissals are lost on exit. The build MUST update these truthfully: notes are still in-memory and lost on restart; bounded knew_it topic tokens (reconstructable words from acknowledged notes; no full note text or excerpt) plus bounded deterministic FNV-1a exact-repeat seen hashes survive restarts in the plugin settings row. Do not claim full notes persist or that the blob contains no note text.
- docs/reference.md:333 limitation (partial touched-path availability) must be extended to state that auto-close is best-effort.
- README/reference default tables and the config-field list must reflect criticalOnly, topicMemory, and the new owner-confirmed frequency defaults.
- The evidence capsule stays server-only; provenance sent to the client is mode/kind/booleans only.
- No note, reason, provenance, or topic data enters the transcript or the primary agent's context unless the human presses Add to chat (which adds note text, never the blob).

## 8. Compatibility and migration

- New config fields criticalOnly (false) and topicMemory ('') default safely; old rows without them load defaults. Unknown fields are ignored, never crash (I3).
- topicMemory is version-gated (version 1); corrupt/future/oversize data resets the whole blob (topics and seen) to empty.
- preserveFields (src/index.ts:430) carries update.state + recentCheckDiagnostics + topicMemory across automatic settings.replace; pinned mode uses settings.update (merge).
- Frequency default changes apply to fresh/missing config only; saved human values are respected (5.6).
- auto_closed and dismissReason are additive note states; old history rows without them render normally.
- ClientNote gains optional kind/because/provenance; the client treats them as optional and never trusts them to exist (existing isClientNote guard, src/client.ts:230).
- No schema field is removed; no route is removed; the dismiss route stays backward compatible (absent action => legacy dismissed, absent reason => plain dismissal).

## 9. Release gates and objective acceptance checks

Gates (AGENTS.md): npm run typecheck (zero diagnostics); npm run build then npm run check:drift (committed lib/*.js matches); npm test (includes test/invariant.test.js); npm run check:js; git diff --check. A src/**/*.ts change carries rebuilt lib/**/*.js in the same change. Packaging/install-surface changes pass npm run smoke:local.

Objective acceptance checks (design tests using existing patterns):

- test/engine.test.js (helpers turnEnd/userEvent/assistantEvent/episodeSession/sessionWith/fakeLlm/engineWith/observeAndSettle): quick dismissal within 30 s increments quietStreak and extends effective cooldown; a late dismissal does not; reason annotation records once and never re-resolves; repeated-reason counter reaches 3; ruleProposal is derived at threshold 3 for a non-'other' reason, is null below threshold, is null for 'other', disappears once additionalInstructions contains the sentence, and is suppressed for a declined reason; criticalOnly filters notes() but not history(); auto_closed fires on a next turn whose evidence.resources contains the exact source path and not otherwise, and frees no 12-note budget slot (state.notes.length unchanged); a durable knew_it topic match suppresses a reworded recurring note across a simulated restart; an exact seen-hash repeat is dropped after restart while a reworded merely-seen note passes; provenance snapshot is captured at delivery and immutable.
- test/plugin.test.js (settings.update/replace harness, makeCtx): automatic settings.replace preserves topicMemory via preserveFields; a knew_it and a delivery write topicMemory through settings.update merge; the config route round-trips criticalOnly and the rule Add through a FULL-config POST (every field preserved, no volatile field reset); the session POST action 'decline-rule-proposal' validates the closed reasonId and suppresses the proposal, and rejects an unknown id with a bounded 400; read-only/unavailable settings degrade fail-quiet.
- test/feedback.test.js: reason enum validation (closed set not_relevant/too_verbose/too_minor/incorrect/other; already_known absent); auto_closed is host-only and not a client resolution; fingerprintsMatch unchanged for knew_it topics; seen keys use exact equality only.
- test/adaptive.test.js: quick-dismiss quiet increment respects the 4x multiplier and 64 cap.
- test/client-ui.test.js (vm React shim, render/re-render): digest groups same-path notes and keeps per-note actions; critical-only toggle and hidden indicator (hidden = noteCount - visible); reason chips appear only for sampled ids and never block dismiss; the rule-proposal card shows the exact sentence with Add to instructions / Not now, validates the payload, and blocks Add on a 2000-char overflow; provenance line renders from the snapshot; settings checkbox writes criticalOnly via the full-config round-trip.
- test/client-hooks.test.js (dismissCalls/dismissUrls harness): dismiss posts immediately; a chip posts a second reason annotation fenced to the owning session; Add posts the FULL config (not one field) and Not now posts {action:'decline-rule-proposal',sessionId,reasonId} on the session route; auto_closed history tag renders.
- test/invariant.test.js: no new FORBIDDEN shape; durable memory uses only the settings seam; no new route capability beyond the existing session action; client still has no localStorage; no writeFile/child_process/process.env in shipped lib.

## 10. Confirmed owner decisions

- W1. Default cooldownTurns 3 -> 5. [OWNER] Confirmed by the owner on 2026-12-19.
- W2. Default maxReviewerCallsPerHour 12 -> 8. [OWNER] Confirmed by the owner on 2026-12-19.
- W3. Durable topic memory in the plugin settings row instead of ctx.storageDomain ("DSH storage" substitution), because storageDomain is not mounted in this Desktop assembly. [OWNER] Confirmed by the owner on 2026-12-19; the build must not assume storageDomain can be mounted.

## 11. Left to the builder

- Exact pure 32-bit string hash (FNV-1a suggested) used for both chip sampling and the durable seen-key hash.
- Exact zod schema text, default wiring, and configView/readConfigFields additions for criticalOnly and topicMemory.
- Exact onDurableChange wiring in src/index.ts and the engine option signature.
- Exact UI placement/styling for chips, the rule-proposal card, the critical-only toggle, the digest card, and the provenance line.
- Exact doc edit locations and wording for README.md:163/174 and docs/reference.md:318-319/333 and the default tables.
- Exact provenance-line wording and the EXPLAIN_INSTRUCTIONS provenance sentence.
- Rebuilding committed lib/*.js and passing all gates in the same change.

## 12. Not verified

- ctx.storageDomain mount status in this Desktop assembly is taken from code-scout, not re-inspected here. [UNVERIFIED]
- Upstream product/changelog claims in the origins table are research-supplied and were not fetched or confirmed in this session; the design does not depend on their exact content. [UNVERIFIED]
- The 30 s quick-dismiss window and the >=3 repeat threshold are engineer defaults inside the approved scope, not owner-published numbers.
- Partial touched-path availability (docs/reference.md:333) means auto-close coverage depends on which tools define presentation meta; not exhaustively enumerated here.

## 13. Origins (research-supplied, unverified)

These references motivated the scope. They are not repo facts and were not independently verified in this session; version strings are as supplied by research. [UNVERIFIED]

| Idea | Source | Version / locator |
|---|---|---|
| Dismiss feedback / reason chips; review frequency | https://code.claude.com/docs/en/changelog | Claude Code changelog |
| Interactive dismiss/feedback flow | https://code.claude.com/docs/en/interactive-mode | Claude Code interactive mode |
| Feedback / review changes | https://github.com/anthropics/claude-code/releases/tag/v2.1.340 | Claude Code 2.1.340 |
| Feedback / review changes | https://github.com/anthropics/claude-code/releases/tag/v2.1.333 | Claude Code 2.1.333 |
| Feedback / review changes | https://github.com/anthropics/claude-code/releases/tag/v2.1.341 | Claude Code 2.1.341 |
| Review noise reduction / overview | https://blog.github.com/changelog/2026-11-06-copilot-code-review-api-management-and-review-overview-updates/ | Copilot code review, 2026-11-06 |
| Review verbosity control | https://docs.qodo.ai/code-review/review-verbosity | Qodo review verbosity |
| Review feedback / memory | https://www.greptile.com/changelog | Greptile changelog |
| Review memory / rules | https://cursor.com/changelog/05-11-26 | Cursor changelog 05-11-26 |
| Custom review rules | https://developers.openai.com/blog/custom-code-review-rules-for-codex | OpenAI Codex custom review rules |
| Human feedback / explanation CHI note | https://dl.acm.org/doi/abs/10.1145/3772318.3791176 | ACM 10.1145/3772318.3791176 |
| Explanation / provenance research | https://arxiv.org/abs/2605.08316 | arXiv 2605.08316 |
