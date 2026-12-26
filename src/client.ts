// Browser half of dsh-double-take.
//
// Registered as a lazy CommonJS factory in the Web client's module table. It
// renders three human-only surfaces and never writes to the conversation
// transcript: the compact "Double Take" note card above the composer, a
// fetch-backed settings card in the Plugins settings page, and a compact
// reviewer action in the conversation session header. It polls only the note
// route, and only while the page is visible.

window.__ModuleLoader__.load({
  id: 'dsh-double-take',
  factory(require) {
    // The host module table injects its own CommonJS `require`, which
    // `ModuleLoaderEntry` types as returning `unknown`. The DSH Web runtime
    // always resolves 'react' to its bundled React, so this one assertion at the
    // injection seam records the documented host contract; every client-side
    // React call is then checked against the narrow interface below.
    const React = require('react') as ReactInterface
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    /**
     * The React members this bundle reads. Keep it to those members: a wider
     * interface would start asserting component contracts the client never sets.
     */
    interface ReactInterface {
      createElement(type: unknown, props?: unknown, ...children: unknown[]): unknown
      useEffect(effect: () => (() => void) | undefined, deps?: readonly unknown[]): void
      useRef<T>(initial: T): { current: T }
      useState<S>(initial: S | (() => S)): [S, (next: S | ((previous: S) => S)) => void]
    }

    const POLL_MS = 7000
    // The Desktop loads the app from the dsh-app://app/ origin and proxies
    // /api to the host. Document-relative URLs resolve against that origin
    // (dsh-app://app/api/...); an origin-root absolute path would not.
    const NOTES_URL = 'api/dsh-double-take/notes'
    const HISTORY_URL = 'api/dsh-double-take/history'
    const DISMISS_URL = 'api/dsh-double-take/dismiss'
    const CONFIG_URL = 'api/dsh-double-take/config'
    const SESSION_URL = 'api/dsh-double-take/session'
    const UPDATE_URL = 'api/dsh-double-take/update'
    const EXPLAIN_URL = 'api/dsh-double-take/explain'
    const SELF_CHECK_URL = 'api/dsh-double-take/self-check'
    const METRICS_URL = 'api/dsh-double-take/metrics'
    // A successful settings save announces this in-process event so mounted
    // surfaces re-read the saved config without polling.
    const CONFIG_CHANGED_EVENT = 'dsh-double-take:config-changed'
    // Matches the host's maxTrackedSessions so the page-lifetime memory cannot
    // outgrow the host table it mirrors.
    const MAX_RESOLVED_SESSIONS = 200
    // The rendered stack mirrors the host's hard per-session note budget, so the
    // page can never render more notes than one session is allowed to hold.
    const MAX_RENDERED_NOTES = 12
    // Mirrors the host parser's source bounds: a hostile or stale payload must
    // not become a link.
    const MAX_SOURCE_PATH_CHARS = 400
    const MAX_SOURCE_LINE = 1000000
    // Mirrors the host parser's action bound: a hostile or stale payload must
    // not paste an unbounded instruction into the composer.
    const MAX_ACTION_CHARS = 600

    const AUTOMATIC_DESCRIPTION = 'Picks the cheapest registered DeepSeek route when a turn qualifies; stays quiet when this build mounts none.'

    // The three update behaviors, in display order. Current DSH exposes no
    // approved plugin update API, so on this build only Notify only is fully
    // effective: Ask before update degrades to the same notice, and Automatic
    // stores the preference but never mutates an installation.
    const UPDATE_BEHAVIOR_OPTIONS = Object.freeze([
      { id: 'notify-only', label: 'Notify only', description: 'Shows a notice when a newer release exists. Nothing is installed automatically.' },
      { id: 'ask-before-update', label: 'Ask before update', description: 'This DSH version has no approved plugin update API, so this behaves like Notify only: you approve and install from the Plugins settings.' },
      { id: 'automatic', label: 'Automatic', description: 'Automatic installation is not supported by this DSH version.' },
    ])
    const DEFAULT_UPDATE_BEHAVIOR = 'ask-before-update'
    const DEFAULT_UPDATE_STATUS: UpdateStatusView = Object.freeze({
      currentVersion: '',
      latestVersion: '',
      latestTag: '',
      installSpec: '',
      source: 'git-tags',
      updateAvailable: false,
      dismissed: false,
      dismissedVersion: '',
      autoCheckUpdates: true,
      updateBehavior: DEFAULT_UPDATE_BEHAVIOR,
      automaticSupported: false,
      lastAutoCheckDate: '',
      lastCheckedAt: null,
      lastResult: null,
    })

    /** One row of a frozen option table the two settings selects render. */
    interface ReviewerOption {
      readonly id: string
      readonly label: string
      readonly description: string
    }

    /** The option for one update-behavior id; an unknown id falls back to Ask. */
    function updateBehaviorOption(id: unknown): ReviewerOption {
      for (const option of UPDATE_BEHAVIOR_OPTIONS) {
        if (option.id === id) return option
      }
      return UPDATE_BEHAVIOR_OPTIONS[1]
    }

    // The five stable reviewer modes, in display order: the settings select and
    // the session override select both read this table, and each mode carries
    // the one-line helper the settings card shows below the select.
    const REVIEW_MODE_OPTIONS = Object.freeze([
      { id: 'relaxed', label: 'Relaxed', description: 'Only obvious, material problems: real bugs, violated requirements, security or data-loss risks.' },
      { id: 'balanced', label: 'Balanced', description: 'Material overlooked problems, including bugs, invalid states, API contract errors, and important test gaps.' },
      { id: 'strict', label: 'Strict', description: 'Balanced plus edge cases, stale state, races, exception paths, and missing tests.' },
      { id: 'paranoid', label: 'Paranoid', description: 'Aggressively searches hidden failure modes and regressions across concurrency, lifecycle, and boundaries.' },
      { id: 'custom', label: 'Custom', description: 'Shaped by your saved Custom reviewer prompt, which replaces the strictness profile; blank falls back to Balanced.' },
    ])
    const DEFAULT_REVIEW_MODE = 'balanced'

    // Local mirror of the host's mode display labels for the provenance line.
    const REVIEW_MODE_LABELS: Readonly<Record<string, string>> = Object.freeze({
      relaxed: 'Relaxed',
      balanced: 'Balanced',
      strict: 'Strict',
      paranoid: 'Paranoid',
      custom: 'Custom',
    })

    // Mirrors the host default so a stale payload that omits the field still
    // renders and posts a valid, conservative budget.
    const DEFAULT_MAX_REVIEWER_CALLS_PER_HOUR = 8

    /** The option for one mode id; an unknown id falls back to Balanced. */
    function reviewModeOption(id: unknown): ReviewerOption {
      for (const option of REVIEW_MODE_OPTIONS) {
        if (option.id === id) return option
      }
      return REVIEW_MODE_OPTIONS[1]
    }

    // The narrow reactive store behind the connection/reset flag. Every
    // host-backed surface refreshes on a reconnect, and a component that is not
    // mounted participates in nothing.
    function createChannelStore() {
      const listeners = new Set<() => void>()
      let snapshot = false
      return {
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        read() {
          return snapshot
        },
        toggle() {
          snapshot = snapshot !== true
          for (const listener of [...listeners]) listener()
        },
      }
    }

    const connectionReset = createChannelStore()

    // Page-lifetime, per-session resolution memory: the host keeps serving a
    // note until the resolve reaches it, and this set stops a just-resolved note
    // reappearing on the next poll. Both resolutions share it: a manual dismiss
    // and a successful Add to chat. The table is bounded: the oldest session is
    // evicted when a new one would exceed the cap, which preserves recent-session
    // behavior without growing for the life of the page.
    const resolvedBySession = new Map<string, Set<string>>()

    function resolvedSet(sessionId: string): Set<string> {
      let set = resolvedBySession.get(sessionId)
      if (set === undefined) {
        set = new Set()
        resolvedBySession.set(sessionId, set)
        if (resolvedBySession.size > MAX_RESOLVED_SESSIONS) {
          // The size check above proves the map is nonempty; the guard only
          // satisfies the iterator result type.
          const oldest = resolvedBySession.keys().next().value
          if (oldest !== undefined) resolvedBySession.delete(oldest)
        }
      }
      return set
    }

    /**
     * One untrusted notes or history row after the id and text checks. The
     * remaining members stay optional and narrowly typed: the cards only compare
     * them and never trust them to exist.
     */
    interface ClientNote {
      readonly id: string
      readonly note: string
      readonly importance?: string
      readonly createdAt?: number
      readonly source?: NoteSource
      readonly action?: string
      readonly explanation?: string
      readonly kind?: string
      readonly because?: string
      readonly provenance?: ClientProvenance
      readonly resolved?: boolean
      readonly resolution?: string
    }

    /** The bounded delivery-time provenance snapshot a note may carry. */
    interface ClientProvenance {
      readonly mode?: string
      readonly kind?: string
      readonly instructionsApplied?: boolean
      readonly customPromptApplied?: boolean
    }

    /** One note source; `line` is present only when the host reported it. */
    interface NoteSource {
      readonly path: string
      readonly line?: number
    }

    /** The bounded active-note view the notes route returns. */
    interface NotesResult {
      readonly notes: readonly unknown[]
      readonly historyCount: number
      readonly noteCount: number
      readonly criticalOnly: boolean
      readonly ruleProposal: RuleProposal | null
    }

    /** The notes route envelope; `notes` rows are validated by `isClientNote`. */
    interface NotesPayload {
      readonly ok: true
      readonly notes: readonly unknown[]
      readonly historyCount: unknown
      readonly noteCount?: unknown
      readonly criticalOnly?: unknown
      readonly ruleProposal?: unknown
    }

    /** The history route envelope; rows are validated by `isClientNote`. */
    interface HistoryPayload {
      readonly ok: true
      readonly history: readonly unknown[]
    }

    /** Whether one untrusted value is the notes route envelope. */
    function isNotesPayload(value: unknown): value is NotesPayload {
      if (value === null || typeof value !== 'object') return false
      if (!('ok' in value) || value.ok !== true) return false
      return 'notes' in value && Array.isArray(value.notes)
    }

    /** Whether one untrusted value is the history route envelope. */
    function isHistoryPayload(value: unknown): value is HistoryPayload {
      if (value === null || typeof value !== 'object') return false
      if (!('ok' in value) || value.ok !== true) return false
      return 'history' in value && Array.isArray(value.history)
    }

    /** Whether one untrusted value is one active or history note row. */
    function isClientNote(value: unknown): value is ClientNote {
      if (value === null || typeof value !== 'object') return false
      if (!('id' in value) || typeof value.id !== 'string') return false
      return 'note' in value && typeof value.note === 'string'
    }

    /** Whether one untrusted value is a non-negative integer. */
    function isNonNegativeInteger(value: unknown): value is number {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0
    }

    /** The active notes plus the bounded history count, or null when unavailable. */
    async function fetchNotes(sessionId: string): Promise<NotesResult | null> {
      try {
        const response = await fetch(`${NOTES_URL}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload = await response.json()
        if (!isNotesPayload(payload)) return null
        const count = isNonNegativeInteger(payload.historyCount) ? payload.historyCount : 0
        const noteCount = isNonNegativeInteger(payload.noteCount) ? payload.noteCount : payload.notes.length
        const criticalOnly = payload.criticalOnly === true
        return { notes: payload.notes, historyCount: count, noteCount, criticalOnly, ruleProposal: parseRuleProposal(payload.ruleProposal) }
      } catch (error) {
        return null
      }
    }

    /** Read one session's bounded notification history, or null when unavailable. */
    async function fetchHistory(sessionId: string): Promise<ClientNote[] | null> {
      try {
        const response = await fetch(`${HISTORY_URL}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload = await response.json()
        if (!isHistoryPayload(payload)) return null
        return payload.history.filter(isClientNote)
      } catch (error) {
        return null
      }
    }

    /** The four resolution tags the client posts to the dismiss route. */
    type ResolutionAction = 'added_to_chat' | 'dismissed' | 'knew_it' | 'thanks'

    // The browser bundle cannot import the host feedback module, so the closed
    // dismiss-reason vocabulary and its deterministic chip sampling mirror
    // src/feedback.ts exactly.
    const DISMISS_REASONS = Object.freeze(['not_relevant', 'too_verbose', 'too_minor', 'incorrect', 'other'] as const)

    /** One exact dismiss reason from the closed set. */
    type DismissReason = (typeof DISMISS_REASONS)[number]

    /** Human-readable label for each dismiss reason, shown on the chip row. */
    const DISMISS_REASON_LABELS: Readonly<Record<DismissReason, string>> = Object.freeze({
      not_relevant: 'Not relevant to this change',
      too_verbose: 'Too long / too much detail',
      too_minor: 'Too minor to act on',
      incorrect: 'Points at the wrong place',
      other: 'Something else',
    })

    /** Whether one value is exactly one of the closed dismiss reasons. */
    function isDismissReason(value: unknown): value is DismissReason {
      return typeof value === 'string' && DISMISS_REASONS.some((reason) => reason === value)
    }

    // The browser bundle cannot import the host feedback module, so the closed
    // rule-proposal sentence vocabulary mirrors src/feedback.ts exactly.
    const RULE_SENTENCES = Object.freeze({
      not_relevant: 'Skip findings that are not relevant to the current change.',
      too_verbose: 'Keep each note to one or two short sentences; omit background detail.',
      too_minor: 'Raise only findings that clear a strict importance bar; skip nitpicks and minor style issues.',
      incorrect: 'Verify each finding points at the correct source before raising it.',
    } as const)

    /** One closed dismiss reason that can carry a reviewer-instruction sentence. */
    type RuleReasonId = keyof typeof RULE_SENTENCES

    /** One validated proposal: a closed reason and its exact sentence. */
    interface RuleProposal {
      readonly reasonId: RuleReasonId
      readonly sentence: string
    }

    const MAX_ADDITIONAL_INSTRUCTIONS_CHARS = 2000

    /** Whether one untrusted value is a closed, exact rule proposal. */
    function parseRuleProposal(value: unknown): RuleProposal | null {
      if (value === null || typeof value !== 'object') return null
      const record = value as { readonly reasonId?: unknown; readonly sentence?: unknown }
      if (!Object.prototype.hasOwnProperty.call(value, 'reasonId')) return null
      if (!Object.prototype.hasOwnProperty.call(value, 'sentence')) return null
      const reasonId = record.reasonId
      if (typeof reasonId !== 'string' || !Object.prototype.hasOwnProperty.call(RULE_SENTENCES, reasonId)) return null
      const sentence = RULE_SENTENCES[reasonId as RuleReasonId]
      return record.sentence === sentence ? { reasonId: reasonId as RuleReasonId, sentence } : null
    }

    /**
     * Deterministic unsigned 32-bit FNV-1a hash of a note id. The same id always
     * hashes to the same value, so chip sampling is stable across reloads and
     * never uses randomness or a counter.
     */
    function hashNoteId(id: string): number {
      let hash = 2166136261
      for (let i = 0; i < id.length; i += 1) {
        hash ^= id.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
      }
      return hash >>> 0
    }

    /** Whether the reason chips are sampled for this note: about one in five. */
    function shouldSampleChips(id: string): boolean {
      return hashNoteId(id) % 5 === 0
    }

    /** Post exactly one resolution transition. Best effort: local state already moved. */
    function resolveOnHost(sessionId: string, noteId: string, action: ResolutionAction, reason?: DismissReason): void {
      try {
        const body: Record<string, string> = { sessionId, noteId, action }
        if (isDismissReason(reason)) body.reason = reason
        fetch(DISMISS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store',
          keepalive: true,
        }).catch(() => {})
      } catch (error) {
        // Best effort: the local resolution above already hid the note.
      }
    }

    /** One explanation response; `ok`, `explanation`, and `error` are untrusted. */
    interface ExplainPayload {
      readonly ok?: unknown
      readonly explanation?: unknown
      readonly error?: unknown
    }

    /** The explain route result: one bounded text or one bounded failure. */
    type ExplainResult = { readonly ok: true; readonly explanation: string } | { readonly ok: false; readonly error: string }

    /** Whether one untrusted value is the explain route envelope (arrays included). */
    function isExplainPayload(value: unknown): value is ExplainPayload {
      return value !== null && typeof value === 'object'
    }

    /**
     * Request one bounded explanation for a stored finding. Returns
     * { ok, explanation }, { ok: false, error }, or null on transport failure;
     * the caller renders loading, error, and retry without blocking anything.
     */
    async function fetchExplain(sessionId: string, noteId: string): Promise<ExplainResult | null> {
      try {
        const response = await fetch(EXPLAIN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, noteId }),
          cache: 'no-store',
        })
        const payload = await response.json().catch(() => null)
        if (!isExplainPayload(payload)) return null
        if (payload.ok === true && typeof payload.explanation === 'string' && payload.explanation !== '') {
          return { ok: true, explanation: payload.explanation }
        }
        return { ok: false, error: typeof payload.error === 'string' ? payload.error : 'failed' }
      } catch (error) {
        return null
      }
    }

    /** The config view the form reads; every member is checked before use. */
    interface ConfigView {
      readonly mode?: unknown
      readonly provider?: unknown
      readonly model?: unknown
      readonly reviewerMode?: unknown
      readonly additionalInstructions?: unknown
      readonly customReviewerPrompt?: unknown
      readonly minDeltaChars?: unknown
      readonly cooldownTurns?: unknown
      readonly maxContextMessages?: unknown
      readonly maxTokens?: unknown
      readonly maxReviewerCallsPerHour?: unknown
      readonly criticalOnly?: unknown
    }

    /** The config read envelope; the catalog and update members stay optional. */
    interface ConfigPayload {
      readonly ok: true
      readonly config: ConfigView
      readonly catalog?: ProviderCatalog | null
      readonly writable?: unknown
      readonly update?: UpdateStatusView | null
      readonly revision?: number
    }

    /** Read a validated non-negative integer revision from an untrusted payload. */
    function configRevision(value: unknown): number | undefined {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
    }

    /** Whether one untrusted value is the config read envelope. */
    function isConfigPayload(value: unknown): value is ConfigPayload {
      if (value === null || typeof value !== 'object') return false
      if (!('ok' in value) || value.ok !== true) return false
      return 'config' in value && value.config !== null && typeof value.config === 'object'
    }

    /** Read the bounded config payload, or null when it is unavailable. */
    async function fetchConfig(): Promise<ConfigPayload | null> {
      try {
        const response = await fetch(CONFIG_URL, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload = await response.json()
        if (!isConfigPayload(payload)) return null
        return payload
      } catch (error) {
        return null
      }
    }

    /** One session's reviewer route as the view reports it; both members are strings. */
    interface ReviewerRouteView {
      readonly provider: string
      readonly model: string
    }

    /** The session counters the header reads; each member is checked before use. */
    interface SessionStateView {
      readonly runtimeStatus?: unknown
      readonly noteCount?: unknown
    }

    /** The session route envelope; every member stays optional and guarded. */
    interface SessionPayload {
      readonly ok: true
      readonly sessionId?: unknown
      readonly session?: SessionStateView | null
      readonly effectiveRoute?: ReviewerRouteView | null
      readonly effectiveRouteSource?: unknown
      readonly sessionModeOverride?: unknown
      readonly effectiveMode?: unknown
      readonly effectiveModeSource?: unknown
    }

    /** Whether one untrusted value is the session route envelope. */
    function isSessionPayload(value: unknown): value is SessionPayload {
      if (value === null || typeof value !== 'object') return false
      return 'ok' in value && value.ok === true
    }

    /** Read one session's bounded reviewer view, or null when unavailable. */
    async function fetchSession(sessionId: string): Promise<SessionPayload | null> {
      try {
        const response = await fetch(`${SESSION_URL}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload = await response.json()
        if (!isSessionPayload(payload)) return null
        return payload
      } catch (error) {
        return null
      }
    }

    /** The bounded session actions the header action posts. */
    type SessionAction =
      | { readonly action: 'reset-mode'; readonly sessionId: string }
      | { readonly action: 'set-mode'; readonly sessionId: string; readonly mode: FieldValue }
      | { readonly action: 'set-model'; readonly sessionId: string; readonly provider: FieldValue; readonly model: FieldValue }
      | { readonly action: 'reset-model'; readonly sessionId: string }
      | { readonly action: 'resume'; readonly sessionId: string }
      | { readonly action: 'decline-rule-proposal'; readonly sessionId: string; readonly reasonId: RuleReasonId }

    /** Post exactly one bounded session action. */
    async function postSession(body: SessionAction): Promise<unknown> {
      try {
        const response = await fetch(SESSION_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store',
        })
        if (response.ok !== true) return null
        return await response.json()
      } catch (error) {
        return null
      }
    }

    /** The bounded config write body; `config` and `catalog` carry the host's view. */
    interface ConfigWriteBody {
      readonly ok?: unknown
      readonly config?: ConfigView
      readonly catalog?: ProviderCatalog
      readonly error?: unknown
      readonly revision?: unknown
    }

    /** Whether one untrusted value is the config write body (arrays included). */
    function isConfigWriteBody(value: unknown): value is ConfigWriteBody {
      return value !== null && typeof value === 'object'
    }

    /** The bounded config the form posts for one reviewer route. */
    interface ConfigWritePayload {
      mode: FieldValue
      reviewerMode: FieldValue
      additionalInstructions: FieldValue
      customReviewerPrompt: FieldValue
      minDeltaChars: number
      cooldownTurns: number
      maxContextMessages: number
      maxTokens: number
      maxReviewerCallsPerHour: number
      criticalOnly: boolean
      provider?: FieldValue
      model?: FieldValue
      expectedRevision?: number
    }

    /** The narrow config patch one dock action sends against its fresh revision. */
    interface ConfigPatchPayload {
      patch: {
        additionalInstructions?: string
        criticalOnly?: boolean
      }
      expectedRevision?: number
    }

    /** Post the bounded config for one reviewer route. */
    async function postConfig(payload: ConfigWritePayload | ConfigPatchPayload): Promise<{ readonly ok: boolean; readonly body: ConfigWriteBody | null }> {
      try {
        const response = await fetch(CONFIG_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        })
        const body = await response.json().catch(() => null)
        return { ok: response.ok === true, body: isConfigWriteBody(body) ? body : null }
      } catch (error) {
        return { ok: false, body: null }
      }
    }

    /** Append one sentence while keeping the existing instructions verbatim. */
    function appendRuleSentence(existing: string, sentence: string): string {
      return existing === '' ? sentence : existing + ' ' + sentence
    }

    /** Build a narrow config patch, attaching only a validated expected revision. */
    function configPatchPayload(patch: ConfigPatchPayload['patch'], revision: unknown): ConfigPatchPayload {
      const expectedRevision = configRevision(revision)
      return expectedRevision === undefined ? { patch } : { patch, expectedRevision }
    }

    /** Announce one successful settings save to mounted surfaces in this page. */
    function announceConfigChanged(): void {
      if (typeof window === 'undefined' || typeof Event !== 'function' || typeof window.dispatchEvent !== 'function') return
      window.dispatchEvent(new Event(CONFIG_CHANGED_EVENT))
    }

    /** The self-check route envelope; every reported member is guarded by its reader. */
    interface SelfCheckPayload {
      readonly ok: true
      readonly healthy?: unknown
      readonly configured?: unknown
      readonly routes?: readonly unknown[]
      readonly runtimeStatus?: unknown
      readonly runtimeVersion?: unknown
      readonly installedVersion?: unknown
      readonly pluginVersion?: unknown
      readonly reviewerMode?: unknown
      readonly authTransport?: unknown
      readonly capabilities?: Record<string, unknown>
    }

    /** Whether one untrusted value is the self-check route envelope. */
    function isSelfCheckPayload(value: unknown): value is SelfCheckPayload {
      if (value === null || typeof value !== 'object') return false
      return 'ok' in value && value.ok === true
    }

    /**
     * Read the authenticated self-check payload, or null when it is
     * unavailable. The request is a document-relative same-origin GET, so the
     * browser attaches the DSH session the same way it does for every other
     * plugin route; this code never touches a cookie, token, or header.
     */
    async function fetchSelfCheck(): Promise<SelfCheckPayload | null> {
      try {
        const response = await fetch(SELF_CHECK_URL, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload = await response.json()
        if (!isSelfCheckPayload(payload)) return null
        return payload
      } catch (error) {
        return null
      }
    }

    /** The restart comparison the settings card shows. */
    type RestartState = 'current' | 'restart-required' | 'unavailable'

    /**
     * Compare the running module version with the installed package version.
     * Returns 'current', 'restart-required', or 'unavailable'; it never guesses
     * when either side is missing.
     */
    function restartState(runningVersion: unknown, installedVersion: unknown): RestartState {
      const running = typeof runningVersion === 'string' && runningVersion !== '' ? runningVersion : null
      const installed = typeof installedVersion === 'string' && installedVersion !== '' ? installedVersion : null
      if (running === null || installed === null) return 'unavailable'
      return running === installed ? 'current' : 'restart-required'
    }

    /** The enabled capability names in one bounded line, or a neutral fallback. */
    function enabledCapabilities(payload: SelfCheckPayload): string {
      const capabilities: Record<string, unknown> = payload !== null && typeof payload.capabilities === 'object' && payload.capabilities !== null ? payload.capabilities : {}
      const names = []
      for (const name of Object.keys(capabilities)) {
        if (capabilities[name] === true) names.push(name)
      }
      return names.length === 0 ? 'none reported' : names.join(', ')
    }

    /** Whether one untrusted route row reports an unregistered named route. */
    function isUnregisteredRoute(value: unknown): value is { readonly name: string } {
      if (value === null || typeof value !== 'object') return false
      if (!('registered' in value) || value.registered !== false) return false
      return 'name' in value && typeof value.name === 'string'
    }

    /**
     * Explain a not-healthy self-check from the bounded fields the route
     * returns: whether the reviewer is configured, which routes lack a handler,
     * and the aggregate runtime status. It never invents a reason.
     */
    function selfCheckReason(payload: SelfCheckPayload): string {
      const reasons: string[] = []
      if (payload.configured !== true) reasons.push('the reviewer route is not configured')
      const routes: readonly unknown[] = Array.isArray(payload.routes) ? payload.routes : []
      const unregistered = routes.filter(isUnregisteredRoute).map((route) => route.name)
      if (unregistered.length > 0) reasons.push(`unregistered routes: ${unregistered.join(', ')}`)
      if (typeof payload.runtimeStatus === 'string' && payload.runtimeStatus !== 'idle' && payload.runtimeStatus !== 'reviewing') reasons.push(`runtime status is ${payload.runtimeStatus}`)
      return reasons.length === 0 ? 'No specific reason was reported.' : reasons.join('; ') + '.'
    }

    /** One provider row of the bounded catalog; its model list stays untrusted. */
    interface ProviderCatalogEntry {
      readonly id: string
      readonly models: readonly unknown[]
    }

    /** The catalog the config route reads; provider rows are validated below. */
    interface ProviderCatalog {
      readonly providers: readonly unknown[]
    }

    /** Whether one untrusted value is a provider catalog. */
    function isProviderCatalog(value: unknown): value is ProviderCatalog {
      if (value === null || typeof value !== 'object') return false
      return 'providers' in value && Array.isArray(value.providers)
    }

    /** Whether one untrusted value is a catalog provider row. */
    function isProviderEntry(value: unknown): value is ProviderCatalogEntry {
      if (value === null || typeof value !== 'object') return false
      return 'id' in value && typeof value.id === 'string' && value.id !== ''
    }

    /** Whether one untrusted value is a non-empty string. */
    function isNonEmptyString(value: unknown): value is string {
      return typeof value === 'string' && value !== ''
    }

    /** Providers advertised by the bounded catalog. */
    function catalogProviders(catalog: unknown): ProviderCatalogEntry[] {
      if (!isProviderCatalog(catalog)) return []
      return catalog.providers.filter(isProviderEntry)
    }

    function catalogModels(catalog: unknown, provider: unknown): string[] {
      const found = catalogProviders(catalog).find((entry) => entry.id === provider)
      return found && Array.isArray(found.models) ? found.models.filter(isNonEmptyString) : []
    }

    /** The `target` members the client reads from a React change event. */
    interface ReactChangeEvent {
      readonly target: { readonly value: string; readonly checked: boolean }
    }

    /** Whether one untrusted value is a React change event with a target. */
    function isChangeEvent(value: unknown): value is ReactChangeEvent {
      if (value === null || typeof value !== 'object') return false
      return 'target' in value && Boolean(value.target)
    }

    /** The value one change event carries; a targetless fallback returns the event. */
    type FieldValue = string | boolean | ReactChangeEvent

    function fieldValue(event: ReactChangeEvent | string): FieldValue {
      return isChangeEvent(event) ? event.target.value : event
    }

    function checkedValue(event: ReactChangeEvent | string | boolean): boolean {
      return isChangeEvent(event) ? event.target.checked === true : event === true
    }

    /** The label for the effective route source in the session header action. */
    function routeSourceLabel(source: unknown): string {
      if (source === 'session') return 'This session'
      if (source === 'global') return 'Global'
      return 'Automatic'
    }

    /** Whether one untrusted value is a reviewer route view with both names. */
    function isReviewerRoute(value: unknown): value is ReviewerRouteView {
      if (value === null || typeof value !== 'object') return false
      return 'provider' in value && typeof value.provider === 'string' && 'model' in value && typeof value.model === 'string'
    }

    function routeSummary(route: unknown): string {
      if (!isReviewerRoute(route)) return 'Automatic'
      return `${route.provider}/${route.model}`
    }

    /**
     * Whether one reviewer path is an exact filesystem path. A Windows drive
     * path is a path; any other `scheme:`-prefixed string is a URL and is never
     * opened. This mirrors the host parser, because the card must not trust a
     * stale or unexpected payload.
     */
    function isFilesystemPath(value: string): boolean {
      if (/^[A-Za-z]:[\\/]/.test(value)) return true
      return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
    }

    // Controls can reorder or contaminate displayed text. The card strips them
    // from every human-visible field, while ordinary Hebrew and Arabic letters
    // stay untouched. Address and draft seams fail closed on the raw value
    // before trimming, because stripping first could turn a hostile path or
    // instruction into a plausible one.
    const UNSAFE_TEXT_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
    // The non-global twin must stay non-global: .test on a /g regex is stateful.
    const UNSAFE_TEXT_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

    /** Whether one raw value carries a C0, DEL, C1, or bidi formatting control. */
    function hasUnsafeControls(value: unknown): boolean {
      return typeof value === 'string' && UNSAFE_TEXT_CONTROL.test(value)
    }

    /** Remove C0, DEL, C1, and bidi formatting controls from one display value. */
    function stripControls(value: unknown): string {
      return typeof value === 'string' ? value.replace(UNSAFE_TEXT_CONTROLS, '') : ''
    }

    /**
     * The deterministic host-data provenance line for one note, or ''. Only the
     * bounded snapshot is read; a missing or malformed snapshot renders nothing.
     */
    function provenanceText(note: ClientNote): string {
      const provenance = note && note.provenance
      if (provenance === null || typeof provenance !== 'object' || Array.isArray(provenance)) return ''
      const mode = provenance.mode
      const label = typeof mode === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_MODE_LABELS, mode)
        ? REVIEW_MODE_LABELS[mode]
        : ''
      const kind = typeof provenance.kind === 'string' ? stripControls(provenance.kind).trim() : ''
      if (label === '' || kind === '') return ''
      const parts = [label, kind]
      if (provenance.instructionsApplied === true) parts.push('custom instructions applied')
      if (provenance.customPromptApplied === true) parts.push('custom prompt applied')
      return parts.join(' · ')
    }

    /**
     * Whether one reviewer path is unsafe to address as a session-relative
     * resource. This mirrors the host parser: a `..` segment, an absolute path,
     * or a percent sign can never become a resource URL.
     */
    function isUnsafeSourcePath(path: string): boolean {
      if (/^[\\/]/.test(path)) return true
      if (/^[A-Za-z]:[\\/]/.test(path)) return true
      if (path.includes('%')) return true
      return path.split(/[\\/]/).includes('..')
    }

    /** The validated `{ path, line? }` a card may link, or null. */
    function noteSourceOf(note: ClientNote): NoteSource | null {
      const source = note && note.source
      if (source === null || typeof source !== 'object' || Array.isArray(source)) return null
      if (typeof source.path !== 'string') return null
      if (hasUnsafeControls(source.path)) return null
      const path = source.path.trim()
      if (path === '' || path.length > MAX_SOURCE_PATH_CHARS) return null
      if (!isFilesystemPath(path) || isUnsafeSourcePath(path)) return null
      const line = source.line
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > MAX_SOURCE_LINE) return { path }
      return { path, line }
    }

    /** The plain-text source path a card may show without a link, or ''. */
    function noteSourceText(note: ClientNote): string {
      const source = note && note.source
      if (source === null || typeof source !== 'object' || Array.isArray(source)) return ''
      if (typeof source.path !== 'string') return ''
      const path = stripControls(source.path).trim()
      if (path === '' || path.length > MAX_SOURCE_PATH_CHARS) return ''
      return path
    }

    /** `path` or `path:line`; the line suffix appears only when it is known. */
    function sourceLabel(source: NoteSource): string {
      const path = stripControls(source.path)
      return source.line === undefined ? path : `${path}:${source.line}`
    }

    /**
     * The `dsh-resource://file/session/<id>/<path>` address of one note source.
     * The grammar is public and owned by @deepseek-ai/dsh-util-workspace-path;
     * this browser bundle has no build step, so it mirrors `sessionFileAddress`
     * rather than importing it. The path is data: it is encoded segment by
     * segment and never becomes a URL of another kind.
     */
    function sessionFileAddress(sessionId: unknown, path: unknown): string | null {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      if (typeof path !== 'string') return null
      if (hasUnsafeControls(path)) return null
      const safePath = path.trim()
      if (safePath === '' || safePath.length > MAX_SOURCE_PATH_CHARS) return null
      if (!isFilesystemPath(safePath) || isUnsafeSourcePath(safePath)) return null
      const encode = (segment: string): string => encodeURIComponent(segment).replace(/%3A/gi, ':')
      const normalized = safePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      return `dsh-resource://file/session/${encode(sessionId)}/${normalized.split('/').map(encode).join('/')}`
    }

    /**
     * The bounded, host-validated agent-facing repair instruction one note may
     * carry, or the empty string. The client re-checks the host's bound because
     * the card must not trust a stale or hostile payload.
     */
    function noteActionOf(note: ClientNote): string {
      const action = note && note.action
      if (typeof action !== 'string') return ''
      if (hasUnsafeControls(action)) return ''
      const trimmed = action.trim()
      if (trimmed === '' || trimmed.length > MAX_ACTION_CHARS) return ''
      return trimmed
    }

    // A character that can continue a path token. If one touches a match of the
    // source path, the action is naming a longer token (for example
    // `src/a.js.map`), not this exact path.
    const PATH_EDGE = /[A-Za-z0-9_./\\~@+#-]/

    /** Whether the action names the exact source path as a whole token. */
    function namesSourcePath(action: string, path: string): boolean {
      let index = action.indexOf(path)
      while (index !== -1) {
        const before = index === 0 ? '' : action[index - 1]
        const after = index + path.length >= action.length ? '' : action[index + path.length]
        if (!PATH_EDGE.test(before) && !PATH_EDGE.test(after)) return true
        index = action.indexOf(path, index + 1)
      }
      return false
    }

    /**
     * The exact composer text one note contributes. When the finding carries an
     * agent-facing action, that instruction is the draft and the human note
     * stays on the card. The source is appended as a separate line only when the
     * action does not already name the exact path. A finding without an action
     * falls back to an imperative wrapper around the human note, so an old note
     * still yields a repair request instead of the notification prose alone.
     * A draft-relevant raw field that carries a control makes the whole draft
     * null, so no control ever reaches the composer.
     */
    function noteDraft(note: ClientNote): string | null {
      if (note === null || typeof note !== 'object' || Array.isArray(note)) return null
      if (typeof note.note === 'string' && hasUnsafeControls(note.note)) return null
      const rawSource = note.source
      if (rawSource !== null && typeof rawSource === 'object' && !Array.isArray(rawSource) &&
        typeof rawSource.path === 'string' && hasUnsafeControls(rawSource.path)) return null
      if (typeof note.action === 'string' && hasUnsafeControls(note.action)) return null
      const source = noteSourceOf(note)
      const action = noteActionOf(note)
      if (action !== '') {
        return source !== null && !namesSourcePath(action, source.path)
          ? action + '\n' + `File: ${sourceLabel(source)}`
          : action
      }
      const noteText = typeof note.note === 'string' ? note.note : ''
      const lines = [`Fix this reviewer finding: ${noteText}`]
      if (source !== null) lines.push(`File: ${sourceLabel(source)}`)
      return lines.join('\n')
    }

    /** The composer draft face a note action may write; a missing face is real. */
    interface InputActionsFace {
      readonly setDraft?: (text: string) => void
    }

    /** The composer snapshot a note action reads; a missing snapshot is real. */
    interface ComposerInput {
      readonly draft?: string
    }

    /**
     * Append one note to the composer draft without ever sending it. The
     * canonical public seam for a programmatic draft write is
     * `InputActions.setDraft(text)`: it replaces the whole draft atomically and
     * carries no capture/insert revision, so a later Enter submits the draft
     * instead of replaying this edit. `captureInsertion()`/`insertText()` is the
     * deferred-insertion seam for asynchronous consumers (voice input), not a
     * direct draft write.
     *
     * @returns whether the draft accepted the edit.
     */
    function addNoteToDraft(note: ClientNote, inputActions: InputActionsFace | null | undefined, input: ComposerInput | null | undefined): boolean {
      if (!inputActions || typeof inputActions.setDraft !== 'function') return false
      const text = noteDraft(note)
      if (typeof text !== 'string' || text === '') return false
      const draft = input && typeof input.draft === 'string' ? input.draft : ''
      try {
        inputActions.setDraft(draft.trim() === '' ? text : `${draft}\n\n${text}`)
        return true
      } catch (error) {
        return false
      }
    }

    /** The members the client reads from a React mouse event. */
    interface ReactMouseEvent {
      preventDefault?: () => void
    }

    /**
     * Keep the composer's focus when a card control is pressed. The DSH composer
     * does the same for its own toolbar buttons; without it the pressed button
     * keeps DOM focus and a following Enter re-activates the button (replaying
     * Add to chat) instead of reaching the draft's submit keymap.
     */
    function keepComposerFocus(event: ReactMouseEvent): void {
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
    }

    /**
     * The notes one card renders: oldest first, so the newest finding sits
     * nearest the composer, bounded like the host per-session budget.
     */
    function orderNoteCards(notes: readonly ClientNote[]): ClientNote[] {
      const ordered = [...notes].sort((left, right) => {
        const a = typeof left.createdAt === 'number' ? left.createdAt : 0
        const b = typeof right.createdAt === 'number' ? right.createdAt : 0
        return a - b
      })
      return ordered.slice(-MAX_RENDERED_NOTES)
    }

    /**
     * The source path a visible note groups by, or null when it has no safe
     * source. noteSourceOf trims the path but preserves its exact case.
     */
    function noteDigestPath(note: ClientNote): string | null {
      const source = noteSourceOf(note)
      return source === null ? null : source.path
    }

    /** One visible-stack group: same-path notes together, ungrouped notes alone. */
    interface NoteGroup {
      readonly path: string | null
      readonly notes: readonly ClientNote[]
    }

    /**
     * Group the ordered visible stack by exact, case-sensitive source path.
     * Notes without a safe source path stay on their own. A group takes the
     * position of its first member, so a fixed note set renders stably.
     */
    function groupNoteCards(notes: readonly ClientNote[]): NoteGroup[] {
      const groups: NoteGroup[] = []
      const byPath = new Map<string, { path: string; notes: ClientNote[] }>()
      for (const note of notes) {
        const path = noteDigestPath(note)
        if (path === null) {
          groups.push({ path: null, notes: [note] })
          continue
        }
        const existing = byPath.get(path)
        if (existing !== undefined) {
          existing.notes.push(note)
          continue
        }
        const group = { path, notes: [note] }
        byPath.set(path, group)
        groups.push(group)
      }
      return groups
    }

    /** The six display tags a history row can carry. */
    type ResolutionTag = 'active' | 'added_to_chat' | 'knew_it' | 'thanks' | 'dismissed' | 'auto_closed'

    /** One history entry's exact resolution tag; unresolved is Active. */
    function resolutionTag(entry: ClientNote): ResolutionTag {
      if (!entry || entry.resolved !== true) return 'active'
      if (entry.resolution === 'added_to_chat') return 'added_to_chat'
      if (entry.resolution === 'knew_it') return 'knew_it'
      if (entry.resolution === 'thanks') return 'thanks'
      if (entry.resolution === 'auto_closed') return 'auto_closed'
      return 'dismissed'
    }

    /** One history entry's human state label; a resolved entry never says Active. */
    function resolutionState(entry: ClientNote): string {
      const tag = resolutionTag(entry)
      if (tag === 'added_to_chat') return 'Added to chat'
      if (tag === 'knew_it') return 'Knew it'
      if (tag === 'thanks') return 'Thanks'
      if (tag === 'dismissed') return 'Dismissed'
      if (tag === 'auto_closed') return 'Closed (source touched)'
      return 'Active'
    }

    /** A deterministic UTC timestamp for one note; empty when the value is absent. */
    function formatTimestamp(value: unknown): string {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      try {
        return new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
      } catch (error) {
        return ''
      }
    }

    // The compact inline control shared by the feedback row and Explain states.
    const CARD_BUTTON_STYLE = {
      border: 'none',
      background: 'none',
      color: 'inherit',
      opacity: 0.75,
      cursor: 'pointer',
      fontSize: 12,
      padding: '0 2px',
      whiteSpace: 'nowrap',
    }

    /** The active-note card face the dock mounts. */
    interface NoteCardProps {
      readonly note: ClientNote
      readonly onOpenFile?: (source: NoteSource) => void
      readonly onKnewIt: () => void
      readonly onThanks: () => void
      readonly onExplain: () => void
      readonly onRetryExplain: () => void
      readonly onAddToChat: () => void
      readonly onDismiss: () => void
      readonly explainOpen?: unknown
      readonly explainStatus?: unknown
      readonly explanation?: unknown
      readonly embedded?: boolean
    }

    function NoteCard(props: NoteCardProps) {
      const note = props.note
      const embedded = props.embedded === true
      const critical = note.importance === 'critical'
      const accent = critical ? 'rgba(239, 68, 68, 0.95)' : 'rgba(245, 158, 11, 0.95)'
      const source = noteSourceOf(note)
      const sourceText = source === null ? noteSourceText(note) : sourceLabel(source)
      const provenance = provenanceText(note)
      const onOpenFile = props.onOpenFile
      const canOpen = source !== null && typeof onOpenFile === 'function'
      return h(
        embedded ? 'div' : 'section',
        {
          role: embedded ? 'group' : 'note',
          'aria-label': embedded ? 'Related note' : 'Double Take',
          style: embedded
            ? {
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10,
                padding: '6px 0 0',
                marginTop: 6,
                borderTop: '1px solid rgba(127, 127, 127, 0.2)',
                color: 'inherit',
                fontSize: 13,
                lineHeight: 1.45,
              }
            : {
                boxSizing: 'border-box',
                width: '100%',
                // The composer caps its card at the same variable, so the note card
                // ends where the composer ends at every window width.
                maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10,
                padding: '9px 12px',
                borderRadius: 10,
                border: '1px solid rgba(127, 127, 127, 0.25)',
                borderLeft: `3px solid ${accent}`,
                background: 'rgba(127, 127, 127, 0.08)',
                color: 'inherit',
                fontSize: 13,
                lineHeight: 1.45,
              },
        },
        h('div', { style: { flex: 1, minWidth: 0 } },
          embedded ? null : h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontWeight: 600,
              color: accent,
              marginBottom: 2,
            },
          }, critical ? 'Double Take · critical' : 'Double Take'),
          h('div', { dir: 'auto', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, stripControls(note.note)),
          provenance === '' ? null : h('div', {
            'aria-label': 'Provenance',
            style: { marginTop: 3, fontSize: 11, opacity: 0.75 },
          }, provenance),
          h('div', { style: { display: 'flex', gap: 10, marginTop: 5, flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              onMouseDown: keepComposerFocus,
              onClick: () => props.onKnewIt(),
              title: 'Knew it',
              'aria-label': 'Knew it',
              style: CARD_BUTTON_STYLE,
            }, 'Knew it'),
            h('button', {
              type: 'button',
              onMouseDown: keepComposerFocus,
              onClick: () => props.onThanks(),
              title: 'Thanks',
              'aria-label': 'Thanks',
              style: CARD_BUTTON_STYLE,
            }, 'Thanks'),
            h('button', {
              type: 'button',
              onMouseDown: keepComposerFocus,
              onClick: () => props.onExplain(),
              title: 'Explain',
              'aria-label': props.explainOpen === true ? 'Hide explanation' : 'Explain',
              'aria-expanded': props.explainOpen === true,
              style: CARD_BUTTON_STYLE,
            }, props.explainOpen === true ? 'Hide explanation' : 'Explain')),
          props.explainOpen === true
            ? h('div', {
              role: 'note',
              'aria-label': 'Explanation',
              dir: 'auto',
              style: {
                marginTop: 5,
                padding: '5px 8px',
                borderLeft: '2px solid rgba(127, 127, 127, 0.45)',
                background: 'rgba(127, 127, 127, 0.05)',
                fontSize: 12,
                lineHeight: 1.4,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              },
            },
              props.explainStatus === 'loading'
                ? 'Loading explanation…'
                : props.explainStatus === 'error'
                  ? h('span', null, 'Could not load an explanation. ', h('button', {
                    type: 'button',
                    onClick: () => props.onRetryExplain(),
                    title: 'Retry explanation',
                    'aria-label': 'Retry explanation',
                    style: CARD_BUTTON_STYLE,
                  }, 'Retry'))
                  : stripControls(props.explanation))
            : null,
          sourceText === '' ? null : h('div', {
            style: {
              display: 'flex',
              alignItems: 'baseline',
              flexWrap: 'wrap',
              gap: 6,
              marginTop: 4,
              fontSize: 12,
            },
          }, // The path is always copyable text. A link appears only when the
            // public file-navigation service is mounted; otherwise there is no
            // fake action, only the exact path the reviewer saw.
            canOpen
              ? h('button', {
                type: 'button',
                onClick: () => onOpenFile(source),
                title: 'Open file',
                'aria-label': 'Open file',
                style: {
                  border: 'none',
                  background: 'none',
                  color: 'inherit',
                  opacity: 0.8,
                  cursor: 'pointer',
                  padding: 0,
                  fontSize: 12,
                  textDecoration: 'underline',
                },
              }, 'Open file')
              : null,
            h('code', {
              style: { opacity: 0.8, wordBreak: 'break-all', userSelect: 'text' },
            }, sourceText))),
        h('div', {
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 4,
            flex: '0 0 auto',
          },
        },
          h('button', {
            type: 'button',
            onMouseDown: keepComposerFocus,
            onClick: props.onAddToChat,
            title: 'Add to chat',
            'aria-label': 'Add to chat',
            style: {
              border: 'none',
              background: 'none',
              color: 'inherit',
              opacity: 0.7,
              cursor: 'pointer',
              fontSize: 12,
              padding: '0 2px',
              lineHeight: 1.2,
              whiteSpace: 'nowrap',
            },
          }, 'Add to chat'),
          h('button', {
            type: 'button',
            onClick: props.onDismiss,
            title: 'Dismiss',
            'aria-label': 'Dismiss',
            style: {
              border: 'none',
              background: 'none',
              color: 'inherit',
              opacity: 0.6,
              cursor: 'pointer',
              fontSize: 12,
              padding: '0 2px',
              lineHeight: 1.2,
            },
          }, 'Dismiss')),
      )
    }

    /** The history row face the dock mounts. */
    interface HistoryEntryProps {
      readonly entry: ClientNote
      readonly onOpenFile?: (source: NoteSource) => void
      readonly onAddToChat: (entry: ClientNote) => void
      readonly onDismiss: (entry: ClientNote) => void
    }

    /** One bounded history row: state, finding, timestamp, and optional source. */
    function HistoryEntry(props: HistoryEntryProps) {
      const entry = props.entry
      const resolved = entry.resolved === true
      const critical = entry.importance === 'critical'
      const accent = critical ? 'rgba(239, 68, 68, 0.95)' : 'rgba(245, 158, 11, 0.95)'
      const source = noteSourceOf(entry)
      const sourceText = source === null ? noteSourceText(entry) : sourceLabel(source)
      const provenance = provenanceText(entry)
      const onOpenFile = props.onOpenFile
      const canOpen = source !== null && typeof onOpenFile === 'function'
      const timestamp = formatTimestamp(entry.createdAt)
      return h('section', {
        role: 'history-entry',
        'data-state': resolutionTag(entry),
        style: {
          boxSizing: 'border-box',
          width: '100%',
          display: 'flex',
          alignItems: 'flex-start',
          gap: 10,
          padding: '7px 10px',
          borderRadius: 8,
          border: '1px solid rgba(127, 127, 127, 0.2)',
          borderLeft: `3px solid ${accent}`,
          background: 'rgba(127, 127, 127, 0.06)',
          color: 'inherit',
          fontSize: 12,
          lineHeight: 1.4,
        },
      },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, fontWeight: 600, color: accent } },
            h('span', null, `State: ${resolutionState(entry)}`),
            h('span', { style: { fontWeight: 400, opacity: 0.8 } }, critical ? 'critical' : 'high'),
            timestamp === '' ? null : h('span', { style: { fontWeight: 400, opacity: 0.8 } }, timestamp)),
          h('div', { dir: 'auto', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, stripControls(entry.note)),
          provenance === '' ? null : h('div', {
            'aria-label': 'Provenance',
            style: { marginTop: 3, fontSize: 11, opacity: 0.75 },
          }, provenance),
          sourceText === '' ? null : h('div', { style: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 6, marginTop: 3, fontSize: 11 } },
            canOpen
              ? h('button', {
                type: 'button',
                onClick: () => onOpenFile(source),
                title: 'Open file',
                'aria-label': 'Open file',
                style: { border: 'none', background: 'none', color: 'inherit', opacity: 0.8, cursor: 'pointer', padding: 0, fontSize: 11, textDecoration: 'underline' },
              }, 'Open file')
              : null,
            h('code', { style: { opacity: 0.8, wordBreak: 'break-all', userSelect: 'text' } }, sourceText)),
          typeof entry.explanation === 'string' && entry.explanation !== ''
            ? h('div', {
              role: 'note',
              'aria-label': 'Explanation',
              dir: 'auto',
              style: {
                marginTop: 4,
                padding: '4px 6px',
                borderLeft: '2px solid rgba(127, 127, 127, 0.45)',
                fontSize: 11,
                lineHeight: 1.4,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              },
            }, stripControls(entry.explanation))
            : null),
        resolved
          ? null
          : h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3, flex: '0 0 auto' } },
            h('button', {
              type: 'button',
              onMouseDown: keepComposerFocus,
              onClick: () => props.onAddToChat(entry),
              title: 'Add to chat',
              'aria-label': 'Add to chat',
              style: { border: 'none', background: 'none', color: 'inherit', opacity: 0.75, cursor: 'pointer', fontSize: 11, padding: '0 2px', whiteSpace: 'nowrap' },
            }, 'Add to chat'),
            h('button', {
              type: 'button',
              onClick: () => props.onDismiss(entry),
              title: 'Dismiss',
              'aria-label': 'Dismiss',
              style: { border: 'none', background: 'none', color: 'inherit', opacity: 0.65, cursor: 'pointer', fontSize: 11, padding: '0 2px' },
            }, 'Dismiss')))
    }

    // The dock's outer column mirrors the composer root: the card sits inside the
    // same side clearance and caps at the same composer card width.
    const DOCK_COLUMN_STYLE = {
      boxSizing: 'border-box',
      width: '100%',
      paddingInline: 'var(--dsh-composer-side-clearance, 16px)',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: 6,
    }

    // The dock is the first child of the host's composer seat, and that seat is
    // a bottom-sticky footer inside the scrolling conversation body. A sticky
    // element taller than the scrollport loses its top edge for good: the scroll
    // range ends at the seat's bottom, so the seat's first rows can never enter
    // the viewport. An unbounded history list therefore made its own "Hide
    // history" toggle unreachable — the panel grew past the window, the toggle
    // sat above the visible area, and no scroll position brought it back. The
    // open list is capped to a fraction of the viewport and scrolls inside that
    // box, so the toggle above it stays reachable at any entry count.
    const HISTORY_GROUP_STYLE = {
      boxSizing: 'border-box',
      width: '100%',
      maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
      maxHeight: 'min(45vh, 420px)',
      overflowY: 'auto',
      overscrollBehavior: 'contain',
      scrollbarGutter: 'stable',
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
    }

    /** One rendered note set, bound to the session it was fetched for. */
    interface DockView {
      readonly sessionId: string
      readonly notes: ClientNote[]
      readonly historyCount: number
      readonly noteCount: number
      readonly criticalOnly: boolean
    }

    /** One rendered history set, bound to the session it was fetched for. */
    interface DockHistoryView {
      readonly sessionId: string
      readonly entries: ClientNote[]
    }

    /** The Explain phase vocabulary the card renders. */
    type ExplainPhase = 'idle' | 'loading' | 'ok' | 'error'

    /** One note's inline Explain state: closed, loading, loaded, or failed. */
    interface ExplainEntry {
      readonly open?: boolean
      readonly status?: ExplainPhase
      readonly text?: string
    }

    /** The per-session Explain table, bound to the session it belongs to. */
    interface DockExplainView {
      readonly sessionId: string
      readonly byNote: Record<string, ExplainEntry>
    }

    /** The sampled dismiss-reason row, bound to the session that owned the note. */
    interface DockChipView {
      readonly sessionId: string
      readonly noteId: string
    }

    /** The pending rule-proposal card state, bound to the session it came from. */
    interface DockRuleView {
      readonly sessionId: string
      readonly proposal: RuleProposal | null
      readonly checked: boolean
      readonly overLimit: boolean
      readonly busy: boolean
      readonly error: string
      readonly suppressedKey: string
    }

    function ruleKey(proposal: RuleProposal): string {
      return proposal.reasonId + '\n' + proposal.sentence
    }

    const EMPTY_RULE_VIEW: DockRuleView = {
      sessionId: '',
      proposal: null,
      checked: false,
      overLimit: false,
      busy: false,
      error: '',
      suppressedKey: '',
    }

    /** The dock's owner props: one session id and the composer faces it may use. */
    interface YouShouldKnowDockProps {
      readonly sessionId?: unknown
      readonly inputActions?: InputActionsFace | null
      readonly input?: ComposerInput | null
      readonly onOpenFile?: (source: NoteSource) => void
    }

    function YouShouldKnowDock(props: YouShouldKnowDockProps) {
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      // The rendered note set carries the session it was fetched for. Deriving
      // the visible notes from that binding means a session switch stops
      // rendering the old notes in the same render, before the new poll
      // resolves, instead of waiting for the next async update.
      const [view, setView] = useState<DockView>({ sessionId: '', notes: [], historyCount: 0, noteCount: 0, criticalOnly: false })
      const [historyOpen, setHistoryOpen] = useState(false)
      const [historyView, setHistoryView] = useState<DockHistoryView>({ sessionId: '', entries: [] })
      const [historyRevision, setHistoryRevision] = useState(0)
      // Per-note Explain view (open/loading/error/text), bound to the session.
      const [explainView, setExplainView] = useState<DockExplainView>({ sessionId: '', byNote: {} })
      // The sampled dismiss-reason row is page state; a session switch drops it.
      const [chipView, setChipView] = useState<DockChipView>({ sessionId: '', noteId: '' })
      const [ruleView, setRuleView] = useState<DockRuleView>(EMPTY_RULE_VIEW)
      // The critical-only state comes from each notes payload; busy and error
      // stay page state around the full-config write.
      const [criticalBusy, setCriticalBusy] = useState(false)
      const [criticalError, setCriticalError] = useState('')
      const notes = view.sessionId === sessionId ? view.notes : []
      const historyCount = view.sessionId === sessionId ? view.historyCount : 0
      const noteCount = view.sessionId === sessionId ? view.noteCount : 0
      const criticalOnly = view.sessionId === sessionId ? view.criticalOnly : false
      const entries = historyView.sessionId === sessionId ? historyView.entries : []
      const explainByNote: Record<string, ExplainEntry> = explainView.sessionId === sessionId ? explainView.byNote : {}
      const chipNoteId = chipView.sessionId === sessionId ? chipView.noteId : ''
      const activeRuleView = ruleView.sessionId === sessionId ? ruleView : null
      const ruleProposal = activeRuleView === null ? null : activeRuleView.proposal
      const ruleOverLimit = activeRuleView === null ? false : activeRuleView.overLimit
      const ruleBusy = activeRuleView === null ? false : activeRuleView.busy
      const ruleError = activeRuleView === null ? '' : activeRuleView.error

      useEffect(() => {
        // Clear the previous session's chip row so returning to that session
        // never resurrects it.
        setChipView((current) => (current.sessionId === '' || current.sessionId === sessionId ? current : { sessionId: '', noteId: '' }))
        setRuleView((current) => (current.sessionId === sessionId ? current : EMPTY_RULE_VIEW))
        if (sessionId === '') {
          setView({ sessionId: '', notes: [], historyCount: 0, noteCount: 0, criticalOnly: false })
          return undefined
        }
        const resolved = resolvedSet(sessionId)
        let cancelled = false
        let timer: NodeJS.Timeout | null = null

        const poll = async () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          const next = await fetchNotes(sessionId)
          if (cancelled || next === null) return
          setView({
            sessionId,
            notes: next.notes.filter((note): note is ClientNote => isClientNote(note) && !resolved.has(note.id)),
            historyCount: next.historyCount,
            noteCount: next.noteCount,
            criticalOnly: next.criticalOnly,
          })
          setRuleView((current) => {
            const base = current.sessionId === sessionId ? current : EMPTY_RULE_VIEW
            const nextProposal = next.ruleProposal
            if (nextProposal === null) {
              if (base.proposal === null && base.suppressedKey === '') return base
              return { ...base, proposal: null, checked: false, overLimit: false, error: '', suppressedKey: '' }
            }
            const key = ruleKey(nextProposal)
            if (base.suppressedKey === key) return base.proposal === null ? base : { ...base, proposal: null }
            if (base.proposal !== null && ruleKey(base.proposal) === key) return base
            return { ...base, sessionId, proposal: nextProposal, checked: false, overLimit: false, busy: false, error: '', suppressedKey: '' }
          })
        }

        // Drop any other session's notes synchronously, then start polling.
        setView((current) => (current.sessionId === sessionId ? current : { sessionId, notes: [], historyCount: 0, noteCount: 0, criticalOnly: false }))
        poll()
        timer = setInterval(poll, POLL_MS)
        const onVisibility = () => {
          if (document.visibilityState === 'visible') poll()
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          cancelled = true
          if (timer !== null) clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [sessionId])

      // Check the fetched instructions when a proposal appears so an already
      // full instruction field explains and disables Add before any click.
      const ruleProposalId = ruleProposal === null ? '' : ruleProposal.reasonId
      const ruleProposalSentence = ruleProposal === null ? '' : ruleProposal.sentence
      useEffect(() => {
        if (sessionId === '' || ruleProposalId === '' || ruleProposalSentence === '') return undefined
        const owner = sessionId
        const key = ruleProposalId + '\n' + ruleProposalSentence
        let cancelled = false
        let checkSequence = 0
        const check = async () => {
          const sequence = checkSequence + 1
          checkSequence = sequence
          const payload = await fetchConfig()
          if (cancelled || sequence !== checkSequence || payload === null) return
          setRuleView((current) => {
            if (current.sessionId !== owner || current.proposal === null || ruleKey(current.proposal) !== key) return current
            const existing = typeof payload.config.additionalInstructions === 'string' ? payload.config.additionalInstructions : ''
            const overLimit = appendRuleSentence(existing, current.proposal.sentence).length > MAX_ADDITIONAL_INSTRUCTIONS_CHARS
            if (current.checked && current.overLimit === overLimit) return current
            return { ...current, checked: true, overLimit }
          })
        }
        check()
        const onConfigChanged = () => { check() }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
        }
        return () => {
          cancelled = true
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
          }
        }
      }, [sessionId, ruleProposalId, ruleProposalSentence])

      // History is read only while its panel is open: opening it fetches once,
      // and a resolve bumps the revision for exactly one more read. A stale
      // response is fenced by the cleanup below and by the session binding.
      useEffect(() => {
        if (!historyOpen || sessionId === '') {
          setHistoryView((current) => (current.sessionId === '' && current.entries.length === 0
            ? current
            : { sessionId: '', entries: [] }))
          return undefined
        }
        // React runs this cleanup before any re-run and on unmount, so the
        // cancelled flag alone fences a stale response from an older session.
        let cancelled = false
        const load = async () => {
          const next = await fetchHistory(sessionId)
          if (cancelled || next === null) return
          setHistoryView({ sessionId, entries: next })
        }
        load()
        return () => {
          cancelled = true
        }
      }, [historyOpen, sessionId, historyRevision])

      /** Mark one note locally resolved and drop it from the active stack. */
      function markResolved(noteId: string) {
        const owner = sessionId
        if (owner === '') return
        resolvedSet(owner).add(noteId)
        setExplainView((current) => {
          if (current.sessionId !== owner || current.byNote[noteId] === undefined) return current
          const byNote = { ...current.byNote }
          delete byNote[noteId]
          return { sessionId: owner, byNote }
        })
        setView((current) => (current.sessionId === owner
          ? {
            sessionId: owner,
            notes: current.notes.filter((item) => item.id !== noteId),
            historyCount: Math.max(current.historyCount, current.notes.length),
            noteCount: Math.max(0, current.noteCount - 1),
            criticalOnly: current.criticalOnly,
          }
          : current))
      }

      function addToChat(note: ClientNote) {
        const owner = sessionId
        // The draft write must succeed before the note is resolved, so a missing
        // or throwing composer face leaves the card exactly as it was.
        if (addNoteToDraft(note, props.inputActions, props.input) !== true) return
        markResolved(note.id)
        resolveOnHost(owner, note.id, 'added_to_chat')
        setHistoryRevision((revision) => revision + 1)
      }

      function dismissNote(note: ClientNote) {
        const owner = sessionId
        markResolved(note.id)
        resolveOnHost(owner, note.id, 'dismissed')
        if (owner !== '' && shouldSampleChips(note.id)) {
          setChipView({ sessionId: owner, noteId: note.id })
        }
        setHistoryRevision((revision) => revision + 1)
      }

      /** Post one closed reason for the sampled dismissal, fenced to its owner. */
      function annotateDismissReason(reason: DismissReason) {
        const owner = chipView.sessionId
        if (owner === '' || owner !== sessionId) return
        const noteId = chipView.noteId
        if (noteId === '') return
        resolveOnHost(owner, noteId, 'dismissed', reason)
        setChipView((current) => (current.sessionId === owner && current.noteId === noteId
          ? { sessionId: '', noteId: '' }
          : current))
      }

      /** Apply one feedback resolution locally, then best-effort to the host. */
      function resolveFeedback(note: ClientNote, action: ResolutionAction) {
        const owner = sessionId
        markResolved(note.id)
        resolveOnHost(owner, note.id, action)
        setHistoryRevision((revision) => revision + 1)
      }

      /**
       * Toggle the inline explanation for one note. A cached explanation (from
       * the note payload or a previous call) is shown immediately; otherwise
       * one bounded request runs with loading, error, and retry states that
       * never block the other card actions.
       */
      async function explainNote(note: ClientNote, force?: boolean) {
        const owner = sessionId
        if (owner === '') return
        const current = explainByNote[note.id] || {}
        const withNote = (entry: ExplainEntry) => (view: DockExplainView): DockExplainView => ({
          sessionId: owner,
          byNote: { ...(view.sessionId === owner ? view.byNote : {}), [note.id]: entry },
        })
        if (current.open === true && force !== true) {
          setExplainView(withNote({ ...current, open: false }))
          return
        }
        const known = typeof note.explanation === 'string' && note.explanation !== ''
          ? note.explanation
          : (typeof current.text === 'string' ? current.text : '')
        if (known !== '' && force !== true) {
          setExplainView(withNote({ open: true, status: 'ok', text: known }))
          return
        }
        setExplainView(withNote({ open: true, status: 'loading', text: '' }))
        const result = await fetchExplain(owner, note.id)
        setExplainView((view) => {
          const base: Record<string, ExplainEntry> = view.sessionId === owner ? view.byNote : {}
          const entry = base[note.id] || {}
          const next: ExplainEntry = result !== null && result.ok === true
            ? { ...entry, open: true, status: 'ok', text: result.explanation }
            : { ...entry, open: true, status: 'error', text: '' }
          return { sessionId: owner, byNote: { ...base, [note.id]: next } }
        })
      }

      /** Add the pending rule sentence through a fresh, targeted config patch. */
      async function addRuleProposal() {
        const owner = sessionId
        const current = activeRuleView
        const proposal = current === null ? null : current.proposal
        if (owner === '' || current === null || proposal === null) return
        if (current.busy || (current.checked && current.overLimit)) return
        const key = ruleKey(proposal)
        const owns = (state: DockRuleView) => state.sessionId === owner && state.proposal !== null && ruleKey(state.proposal) === key
        setRuleView((state) => (owns(state) ? { ...state, busy: true, error: '' } : state))
        let error = 'request-failed'
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const payload = await fetchConfig()
          if (payload === null) {
            setRuleView((state) => (owns(state) ? { ...state, busy: false, error: 'Could not read the current instructions.' } : state))
            return
          }
          const existing = typeof payload.config.additionalInstructions === 'string' ? payload.config.additionalInstructions : ''
          const instructions = appendRuleSentence(existing, proposal.sentence)
          if (instructions.length > MAX_ADDITIONAL_INSTRUCTIONS_CHARS) {
            setRuleView((state) => (owns(state) ? { ...state, busy: false, checked: true, overLimit: true } : state))
            return
          }
          const result = await postConfig(configPatchPayload({ additionalInstructions: instructions }, payload.revision))
          if (result.ok && result.body !== null && result.body.ok === true) {
            setRuleView((state) => (owns(state)
              ? { ...state, proposal: null, busy: false, checked: false, overLimit: false, error: '', suppressedKey: key }
              : state))
            return
          }
          error = result.body !== null && typeof result.body.error === 'string' ? result.body.error : 'request-failed'
          if (error !== 'stale-config') break
        }
        setRuleView((state) => (owns(state) ? { ...state, busy: false, error: 'Add failed: ' + error } : state))
      }

      /** Decline the pending rule proposal on the session route. */
      async function declineRuleProposal() {
        const owner = sessionId
        const current = activeRuleView
        const proposal = current === null ? null : current.proposal
        if (owner === '' || current === null || proposal === null || current.busy) return
        const key = ruleKey(proposal)
        const owns = (state: DockRuleView) => state.sessionId === owner && state.proposal !== null && ruleKey(state.proposal) === key
        setRuleView((state) => (owns(state) ? { ...state, busy: true, error: '' } : state))
        const result = await postSession({ action: 'decline-rule-proposal', sessionId: owner, reasonId: proposal.reasonId })
        if (result !== null && typeof result === 'object' && 'ok' in result && result.ok === true) {
          setRuleView((state) => (owns(state)
            ? { ...state, proposal: null, busy: false, checked: false, overLimit: false, error: '', suppressedKey: key }
            : state))
          return
        }
        const error = result !== null && typeof result === 'object' && 'error' in result && typeof result.error === 'string' ? result.error : 'request-failed'
        setRuleView((state) => (owns(state) ? { ...state, busy: false, error: 'Decline failed: ' + error } : state))
      }

      /** Flip critical-only through a narrow patch so concurrent instructions survive. */
      async function toggleCriticalOnly() {
        if (criticalBusy) return
        const owner = sessionId
        const next = !criticalOnly
        setCriticalBusy(true)
        setCriticalError('')
        let error = 'request-failed'
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const payload = await fetchConfig()
          if (payload === null) {
            setCriticalBusy(false)
            setCriticalError('Could not read the current config.')
            return
          }
          const result = await postConfig(configPatchPayload({ criticalOnly: next }, payload.revision))
          if (result.ok && result.body !== null && result.body.ok === true) {
            setView((current) => (current.sessionId === owner ? { ...current, criticalOnly: next } : current))
            setCriticalBusy(false)
            return
          }
          error = result.body !== null && typeof result.body.error === 'string' ? result.body.error : 'request-failed'
          if (error !== 'stale-config') break
        }
        setCriticalBusy(false)
        setCriticalError('Critical only failed: ' + error)
      }

      const visible = orderNoteCards(criticalOnly ? notes.filter((note) => note.importance === 'critical') : notes)
      const hidden = noteCount - visible.length
      if (sessionId === '') return null

      // No note and no history is a real state, and it must leave no trace: an
      // empty banner above the composer would add a label, a border and a gap
      // with nothing to report. The dock renders nothing until a note or a
      // history entry exists, then the full stack below returns.
      if (visible.length === 0 && hidden === 0 && !historyOpen && historyCount === 0 && ruleProposal === null) return null

      const noteCardProps = (note: ClientNote, embedded: boolean) => ({
        note,
        embedded,
        onOpenFile: props.onOpenFile,
        onAddToChat: () => {
          // The rendered note set carries its owning session, so a stale card
          // never writes into a newer session's draft. The composer action
          // face and its draft snapshot arrive as standard/owner props; a
          // missing face simply does nothing.
          const owner = view.sessionId
          if (owner !== sessionId) return
          addToChat(note)
        },
        onDismiss: () => {
          // Resolve the session that owns the rendered note set, never a newer
          // session that might have arrived with the props.
          const owner = view.sessionId
          if (owner !== sessionId) return
          dismissNote(note)
        },
        onKnewIt: () => {
          if (view.sessionId !== sessionId) return
          resolveFeedback(note, 'knew_it')
        },
        onThanks: () => {
          if (view.sessionId !== sessionId) return
          resolveFeedback(note, 'thanks')
        },
        onExplain: () => {
          if (view.sessionId !== sessionId) return
          explainNote(note)
        },
        onRetryExplain: () => {
          if (view.sessionId !== sessionId) return
          explainNote(note, true)
        },
        explainOpen: (explainByNote[note.id] || {}).open === true,
        explainStatus: (explainByNote[note.id] || {}).status || 'idle',
        explanation: (() => {
          const local = explainByNote[note.id] || {}
          if (typeof local.text === 'string' && local.text !== '') return local.text
          return typeof note.explanation === 'string' ? note.explanation : ''
        })(),
      })

      // The wrapper mirrors the composer's own root: the note column sits inside
      // the same side clearance and caps at the same composer card width, so it
      // tracks the composer at every window width instead of capping at a fixed
      // column. These are the conversation shell's own custom properties,
      // inherited by the dock from the body that owns the composer.
      return h('div', { style: DOCK_COLUMN_STYLE },
        h('div', {
          style: {
            boxSizing: 'border-box',
            width: '100%',
            maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: 8,
          },
        },
        h('button', {
          type: 'button',
          onClick: () => toggleCriticalOnly(),
          'aria-pressed': criticalOnly,
          'aria-label': 'Critical only',
          title: 'Show only critical notes',
          disabled: criticalBusy,
          style: { border: 'none', background: 'none', color: 'inherit', opacity: criticalBusy ? 0.4 : 0.65, cursor: 'pointer', fontSize: 11, padding: '0 2px' },
        }, 'Critical only'),
        h('button', {
          type: 'button',
          onClick: () => setHistoryOpen((current) => !current),
          'aria-expanded': historyOpen,
          'aria-label': historyOpen ? 'Hide notification history' : 'Show notification history',
          title: 'Notification history',
          style: { border: 'none', background: 'none', color: 'inherit', opacity: 0.65, cursor: 'pointer', fontSize: 11, padding: '0 2px' },
        }, historyOpen ? 'Hide history' : 'History')),
        criticalOnly && hidden > 0
          ? h('div', {
            role: 'status',
            style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 4, fontSize: 11, opacity: 0.75 },
          },
          h('span', null, `${hidden} non-critical notes hidden`),
          h('button', {
            type: 'button',
            onClick: () => toggleCriticalOnly(),
            'aria-label': 'Show all notes',
            disabled: criticalBusy,
            style: { border: 'none', background: 'none', color: 'inherit', opacity: criticalBusy ? 0.4 : 0.65, cursor: 'pointer', fontSize: 11, padding: '0 2px' },
          }, 'Show all'))
          : null,
        criticalError !== ''
          ? h('div', { role: 'alert', style: { fontSize: 11, opacity: 0.8 } }, criticalError)
          : null,
        historyOpen
          ? h('div', {
            role: 'group',
            'aria-label': 'Notification history',
            style: HISTORY_GROUP_STYLE,
          }, entries.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.7 } }, 'No notifications yet.')
            : entries.map((entry) => h(HistoryEntry, {
              key: entry.id,
              entry,
              onOpenFile: props.onOpenFile,
              onAddToChat: addToChat,
              onDismiss: dismissNote,
            })))
          : null,
        groupNoteCards(visible).map((group) => {
          if (group.path === null || group.notes.length === 1) {
            const note = group.notes[0]
            return h(NoteCard, { key: 'note:' + note.id, ...noteCardProps(note, false) })
          }
          // A digest shares one frame and one accent: any critical member makes
          // the whole card critical, while every member keeps its own actions.
          const critical = group.notes.some((member) => member.importance === 'critical')
          const accent = critical ? 'rgba(239, 68, 68, 0.95)' : 'rgba(245, 158, 11, 0.95)'
          return h('section', {
            key: 'digest:' + group.path,
            role: 'note',
            'aria-label': 'Double Take',
            style: {
              boxSizing: 'border-box',
              width: '100%',
              maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
              display: 'flex',
              flexDirection: 'column',
              padding: '9px 12px',
              borderRadius: 10,
              border: '1px solid rgba(127, 127, 127, 0.25)',
              borderLeft: `3px solid ${accent}`,
              background: 'rgba(127, 127, 127, 0.08)',
              color: 'inherit',
              fontSize: 13,
              lineHeight: 1.45,
            },
          },
            h('div', {
              style: { fontWeight: 600, color: accent, marginBottom: 2 },
            }, `Double Take · ${group.notes.length} notes on ${group.path}`),
            h('div', { style: { display: 'flex', flexDirection: 'column' } },
              group.notes.map((note) => h(NoteCard, { key: note.id, ...noteCardProps(note, true) }))))
        }),
        ruleProposal === null
          ? null
          : h('section', {
            role: 'region',
            'aria-label': 'Rule proposal',
            style: {
              boxSizing: 'border-box',
              width: '100%',
              maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '9px 12px',
              borderRadius: 10,
              border: '1px solid rgba(127, 127, 127, 0.25)',
              background: 'rgba(127, 127, 127, 0.08)',
              color: 'inherit',
              fontSize: 13,
              lineHeight: 1.45,
            },
          },
            h('div', { style: { fontWeight: 600 } }, 'Add this rule to your reviewer instructions?'),
            h('div', { dir: 'auto', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, ruleProposal.sentence),
            ruleOverLimit
              ? h('div', { role: 'alert', style: { fontSize: 12 } },
                `Adding this rule would exceed the ${MAX_ADDITIONAL_INSTRUCTIONS_CHARS}-character instruction limit.`)
              : ruleError === ''
                ? null
                : h('div', { role: 'alert', style: { fontSize: 12 } }, ruleError),
            h('div', { style: { display: 'flex', gap: 10, marginTop: 2, flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                onMouseDown: keepComposerFocus,
                disabled: ruleBusy || ruleOverLimit,
                onClick: () => addRuleProposal(),
                style: { ...CARD_BUTTON_STYLE, opacity: ruleBusy || ruleOverLimit ? 0.4 : 0.9 },
              }, 'Add to instructions'),
              h('button', {
                type: 'button',
                onMouseDown: keepComposerFocus,
                disabled: ruleBusy,
                onClick: () => declineRuleProposal(),
                style: CARD_BUTTON_STYLE,
              }, 'Not now'))),
        chipNoteId === ''
          ? null
          : h('div', {
            role: 'group',
            'aria-label': 'Dismiss reason',
            style: {
              boxSizing: 'border-box',
              width: '100%',
              maxWidth: 'var(--dsh-composer-card-max-width, 952px)',
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'flex-end',
              gap: 4,
            },
          }, DISMISS_REASONS.map((reason) => h('button', {
            key: reason,
            type: 'button',
            onClick: () => annotateDismissReason(reason),
            title: DISMISS_REASON_LABELS[reason],
            'aria-label': DISMISS_REASON_LABELS[reason],
            style: {
              border: '1px solid rgba(127, 127, 127, 0.35)',
              borderRadius: 999,
              background: 'none',
              color: 'inherit',
              opacity: 0.8,
              cursor: 'pointer',
              fontSize: 11,
              padding: '2px 8px',
            },
          }, DISMISS_REASON_LABELS[reason]))))
    }

    const FIELD_STYLE = { display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 2, padding: '4px 6px' }
    const LABEL_STYLE = { display: 'block', fontSize: 12, opacity: 0.8, marginTop: 8 }
    const BUTTON_STYLE = { marginTop: 10, padding: '4px 10px', cursor: 'pointer' }

    /** The update-status view; the card compares these members instead of trusting them. */
    interface UpdateStatusView {
      readonly currentVersion?: string
      readonly latestVersion?: string
      readonly latestTag?: string
      readonly installSpec: string
      readonly source?: string
      readonly updateAvailable?: boolean
      readonly dismissed?: boolean
      readonly dismissedVersion?: string
      readonly autoCheckUpdates?: boolean
      readonly updateBehavior?: string
      readonly automaticSupported?: boolean
      readonly lastAutoCheckDate?: string
      readonly lastCheckedAt?: number | null
      readonly lastResult?: unknown
    }

    /** The settings form fields; each holds what the input delivered. */
    interface SettingsForm {
      mode: FieldValue
      provider: FieldValue
      model: FieldValue
      reviewerMode: FieldValue
      additionalInstructions: FieldValue
      customReviewerPrompt: FieldValue
      minDeltaChars: FieldValue
      cooldownTurns: FieldValue
      maxContextMessages: FieldValue
      maxTokens: FieldValue
      maxReviewerCallsPerHour: FieldValue
      criticalOnly: FieldValue
    }

    /** The Plugins page face this card mounts under; the card reads no member yet. */
    interface SettingsProps {
      readonly actions?: unknown
    }

    /** The bounded update preference patch the checkbox and select post. */
    interface UpdatePreferencesPatch {
      readonly autoCheckUpdates?: boolean
      readonly updateBehavior?: FieldValue
    }

    /** The bounded update actions the settings card posts. */
    type UpdateAction =
      | { readonly action: 'set-preferences'; readonly autoCheckUpdates?: boolean; readonly updateBehavior?: FieldValue }
      | { readonly action: 'check' }
      | { readonly action: 'dismiss'; readonly version: unknown }

    /** The update route response; every member is read through a guard. */
    interface UpdateResponse {
      readonly ok?: unknown
      readonly update?: UpdateStatusView
      readonly result?: unknown
      readonly error?: unknown
    }

    /** Whether one untrusted value is the update route envelope (arrays included). */
    function isUpdateResponse(value: unknown): value is UpdateResponse {
      return value !== null && typeof value === 'object'
    }

    type LocalMetricsStorageState = 'saved' | 'pending' | 'unsaved' | 'unavailable'

    interface LocalMetricsOutcomeCounts {
      readonly [key: string]: number
    }

    interface LocalMetricsTokenValue {
      readonly sum: number
      readonly reported: number
    }

    interface LocalMetricsTokenScope {
      readonly [key: string]: LocalMetricsTokenValue
    }

    interface LocalMetricsTimeScope {
      readonly totalMs: number
      readonly measuredCalls: number
    }

    interface LocalMetricsData {
      readonly version: 1
      readonly since: number
      readonly updatedAt: number
      readonly reviews: { readonly jobs: number; readonly calls: number; readonly outcomes: LocalMetricsOutcomeCounts }
      readonly explain: { readonly cached: number; readonly calls: number; readonly outcomes: LocalMetricsOutcomeCounts }
      readonly notes: LocalMetricsOutcomeCounts
      readonly tokens: { readonly reviews: LocalMetricsTokenScope; readonly explain: LocalMetricsTokenScope }
      readonly timeMs: { readonly reviews: LocalMetricsTimeScope; readonly explain: LocalMetricsTimeScope }
    }

    interface LocalMetricsPayload {
      readonly metrics: LocalMetricsData
      readonly storage: { readonly state: LocalMetricsStorageState }
    }

    const METRICS_REGION_ID = 'double-take-local-metrics'
    const METRICS_MAX_VALUE = 999999999999999
    const METRICS_LOAD_ERROR = 'Could not load local metrics.'
    const METRICS_LOADING_TEXT = 'Loading metrics…'
    const METRICS_REVIEW_OUTCOMES: readonly string[] = ['noted', 'silent', 'empty', 'unparsed', 'filtered', 'duplicate', 'suppressed', 'budget', 'unroutable', 'error', 'aborted', 'halted', 'queue_full', 'disposed', 'dropped', 'other']
    const METRICS_EXPLAIN_OUTCOMES: readonly string[] = ['ok', 'timeout', 'unparsable', 'failed']
    const METRICS_NOTE_KEYS: readonly string[] = ['shown', 'thanks', 'added_to_chat', 'knew_it', 'dismissed', 'auto_closed']
    const METRICS_TOKEN_CATEGORIES: readonly { readonly field: string; readonly label: string }[] = [
      { field: 'inputTokens', label: 'Input tokens' },
      { field: 'outputTokens', label: 'Output tokens' },
      { field: 'totalTokens', label: 'Total tokens' },
      { field: 'cacheReadTokens', label: 'Cache read tokens' },
      { field: 'cacheWriteTokens', label: 'Cache write tokens' },
      { field: 'reasoningTokens', label: 'Reasoning tokens' },
    ]
    const METRICS_SAVING_LINES: Readonly<Record<LocalMetricsStorageState, readonly string[]>> = {
      saved: ['Saved in this profile on this device.'],
      pending: ['Saving in this profile on this device…'],
      unsaved: [
        'Not saved in this profile on this device yet.',
        'The host did not accept the last write. New metrics are kept in memory and retried on the next change.',
      ],
      unavailable: [
        'Not saved: host settings are unavailable.',
        'New metrics are kept in memory.',
      ],
    }
    const LOCAL_METRICS_NUMBER_FORMAT = new Intl.NumberFormat('en-US')
    const LOCAL_METRICS_PERCENT_FORMAT = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
    const LOCAL_METRICS_SECTION_STYLE = { marginTop: 8, fontSize: 12 }
    const LOCAL_METRICS_HEADING_STYLE = { margin: 0, fontSize: 12 }
    const LOCAL_METRICS_SUBHEADING_STYLE = { margin: '6px 0 0', fontSize: 12, fontWeight: 600 }
    const LOCAL_METRICS_LINE_STYLE = { margin: '2px 0 0', fontSize: 12 }
    const LOCAL_METRICS_MUTED_STYLE = { margin: '2px 0 0', fontSize: 12, opacity: 0.8 }
    const LOCAL_METRICS_LIST_STYLE = { margin: '2px 0 0', paddingLeft: 18, fontSize: 12 }

    function localMetricsRecord(value: unknown): Record<string, unknown> | null {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
      return value as Record<string, unknown>
    }

    function localMetricsInteger(value: unknown): number | null {
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= METRICS_MAX_VALUE ? value : null
    }

    function localMetricsCounts(value: unknown, keys: readonly string[]): LocalMetricsOutcomeCounts | null {
      const source = localMetricsRecord(value)
      if (source === null) return null
      const counts: Record<string, number> = {}
      for (const key of keys) {
        const count = localMetricsInteger(source[key])
        if (count === null) return null
        counts[key] = count
      }
      return counts
    }

    function localMetricsTokenScope(value: unknown): LocalMetricsTokenScope | null {
      const source = localMetricsRecord(value)
      if (source === null) return null
      const scope: Record<string, LocalMetricsTokenValue> = {}
      for (const category of METRICS_TOKEN_CATEGORIES) {
        const entry = localMetricsRecord(source[category.field])
        if (entry === null) return null
        const sum = localMetricsInteger(entry.sum)
        const reported = localMetricsInteger(entry.reported)
        if (sum === null || reported === null) return null
        scope[category.field] = { sum, reported }
      }
      return scope
    }

    function localMetricsTimeScope(value: unknown): LocalMetricsTimeScope | null {
      const source = localMetricsRecord(value)
      if (source === null) return null
      const totalMs = localMetricsInteger(source.totalMs)
      const measuredCalls = localMetricsInteger(source.measuredCalls)
      if (totalMs === null || measuredCalls === null) return null
      return { totalMs, measuredCalls }
    }

    /** Validate the read-only metrics route response without importing host code. */
    function readLocalMetricsPayload(value: unknown): LocalMetricsPayload | null {
      const envelope = localMetricsRecord(value)
      if (envelope === null || envelope.ok !== true) return null
      const metrics = localMetricsRecord(envelope.metrics)
      const storage = localMetricsRecord(envelope.storage)
      if (metrics === null || storage === null || metrics.version !== 1) return null
      const since = localMetricsInteger(metrics.since)
      const updatedAt = localMetricsInteger(metrics.updatedAt)
      if (since === null || updatedAt === null) return null
      if (since === 0 ? updatedAt !== 0 : updatedAt < since) return null
      const reviews = localMetricsRecord(metrics.reviews)
      const explain = localMetricsRecord(metrics.explain)
      const tokens = localMetricsRecord(metrics.tokens)
      const timeMs = localMetricsRecord(metrics.timeMs)
      if (reviews === null || explain === null || tokens === null || timeMs === null) return null
      const reviewJobs = localMetricsInteger(reviews.jobs)
      const reviewCalls = localMetricsInteger(reviews.calls)
      const explainCached = localMetricsInteger(explain.cached)
      const explainCalls = localMetricsInteger(explain.calls)
      if (reviewJobs === null || reviewCalls === null || explainCached === null || explainCalls === null) return null
      const reviewOutcomes = localMetricsCounts(reviews.outcomes, METRICS_REVIEW_OUTCOMES)
      const explainOutcomes = localMetricsCounts(explain.outcomes, METRICS_EXPLAIN_OUTCOMES)
      const notes = localMetricsCounts(metrics.notes, METRICS_NOTE_KEYS)
      if (reviewOutcomes === null || explainOutcomes === null || notes === null) return null
      const reviewTokens = localMetricsTokenScope(tokens.reviews)
      const explainTokens = localMetricsTokenScope(tokens.explain)
      if (reviewTokens === null || explainTokens === null) return null
      const reviewTime = localMetricsTimeScope(timeMs.reviews)
      const explainTime = localMetricsTimeScope(timeMs.explain)
      if (reviewTime === null || explainTime === null) return null
      const state = storage.state
      if (state !== 'saved' && state !== 'pending' && state !== 'unsaved' && state !== 'unavailable') return null
      return {
        metrics: {
          version: 1,
          since,
          updatedAt,
          reviews: { jobs: reviewJobs, calls: reviewCalls, outcomes: reviewOutcomes },
          explain: { cached: explainCached, calls: explainCalls, outcomes: explainOutcomes },
          notes,
          tokens: { reviews: reviewTokens, explain: explainTokens },
          timeMs: { reviews: reviewTime, explain: explainTime },
        },
        storage: { state },
      }
    }

    async function fetchLocalMetrics(): Promise<LocalMetricsPayload | null> {
      try {
        const response = await fetch(METRICS_URL, { cache: 'no-store' })
        if (response.ok !== true) return null
        const payload: unknown = await response.json()
        return readLocalMetricsPayload(payload)
      } catch (error) {
        return null
      }
    }

    function formatLocalMetricsCount(value: number): string {
      const formatted = LOCAL_METRICS_NUMBER_FORMAT.format(value)
      return value >= METRICS_MAX_VALUE ? formatted + '+' : formatted
    }

    function formatLocalMetricsAverage(value: number): string {
      return formatLocalMetricsCount(Math.round(value))
    }

    function formatLocalMetricsRate(actedOn: number, shown: number): string {
      if (shown === 0 || shown >= METRICS_MAX_VALUE || actedOn >= METRICS_MAX_VALUE) return 'Not available'
      return LOCAL_METRICS_PERCENT_FORMAT.format(actedOn / shown)
    }

    function renderLocalMetricsOutcomes(outcomes: LocalMetricsOutcomeCounts, keys: readonly string[]): unknown {
      const visible = keys.filter((key) => (outcomes[key] || 0) > 0)
      if (visible.length === 0) return h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'No outcomes yet.')
      return h('ul', { style: LOCAL_METRICS_LIST_STYLE },
        visible.map((key) => h('li', { key, 'data-outcome': key }, key + ': ' + formatLocalMetricsCount(outcomes[key] || 0))))
    }

    function renderLocalMetricsReviews(metrics: LocalMetricsData): unknown {
      const outcomes = metrics.reviews.outcomes
      const outcomeTotal = METRICS_REVIEW_OUTCOMES.reduce((total, key) => Math.min(METRICS_MAX_VALUE, total + (outcomes[key] || 0)), 0)
      const notSettled = metrics.reviews.jobs > outcomeTotal ? metrics.reviews.jobs - outcomeTotal : 0
      return h('section', { 'data-metrics-group': 'reviews', style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Reviews'),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Jobs: ' + formatLocalMetricsCount(metrics.reviews.jobs)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Calls: ' + formatLocalMetricsCount(metrics.reviews.calls)),
        renderLocalMetricsOutcomes(outcomes, METRICS_REVIEW_OUTCOMES),
        notSettled > 0 ? h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Not settled: ' + formatLocalMetricsCount(notSettled)) : null,
        notSettled > 0 ? h('p', { style: LOCAL_METRICS_MUTED_STYLE }, 'This is in-flight, quota-paused, or forgotten work, not a failure.') : null)
    }

    function renderLocalMetricsExplain(metrics: LocalMetricsData): unknown {
      return h('section', { 'data-metrics-group': 'explain', style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Explain'),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Calls: ' + formatLocalMetricsCount(metrics.explain.calls)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Cached: ' + formatLocalMetricsCount(metrics.explain.cached)),
        renderLocalMetricsOutcomes(metrics.explain.outcomes, METRICS_EXPLAIN_OUTCOMES))
    }

    function renderLocalMetricsNotes(metrics: LocalMetricsData): unknown {
      const notes = metrics.notes
      const shown = notes.shown || 0
      const thanks = notes.thanks || 0
      const addedToChat = notes.added_to_chat || 0
      const actedOn = Math.min(METRICS_MAX_VALUE, thanks + addedToChat)
      return h('section', { 'data-metrics-group': 'notes', style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Notes and reactions'),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'shown: ' + formatLocalMetricsCount(shown)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Thanks: ' + formatLocalMetricsCount(thanks)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Added to chat: ' + formatLocalMetricsCount(addedToChat)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Knew it: ' + formatLocalMetricsCount(notes.knew_it || 0)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Dismissed: ' + formatLocalMetricsCount(notes.dismissed || 0)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'auto-closed: ' + formatLocalMetricsCount(notes.auto_closed || 0)),
        h('h5', { style: LOCAL_METRICS_SUBHEADING_STYLE }, 'Acted on (Thanks + Added to chat)'),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Acted on count: ' + formatLocalMetricsCount(actedOn)),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Acted on rate: ' + formatLocalMetricsRate(actedOn, shown) + ' (' + formatLocalMetricsCount(actedOn) + ' of ' + formatLocalMetricsCount(shown) + ' shown)'),
        h('p', { style: LOCAL_METRICS_MUTED_STYLE }, 'A reaction proxy, not a measured saving.'))
    }

    function renderLocalMetricsTokenScope(scope: string, label: string, tokens: LocalMetricsTokenScope, calls: number): unknown {
      const items = METRICS_TOKEN_CATEGORIES.map((category) => {
        const entry = tokens[category.field] || { sum: 0, reported: 0 }
        const reportedText = formatLocalMetricsCount(entry.reported)
        const callsText = formatLocalMetricsCount(calls)
        let line = category.label + ': not reported by the provider; reported in ' + reportedText + ' of ' + callsText + ' calls'
        if (entry.reported > 0) {
          line = category.label + ': ' + formatLocalMetricsCount(entry.sum) + ' total; reported in ' + reportedText + ' of ' + callsText + ' calls'
          if (entry.sum < METRICS_MAX_VALUE) {
            line += '; average ' + formatLocalMetricsAverage(entry.sum / entry.reported) + ' per reported call'
          }
        }
        return h('li', { key: category.field, 'data-token': category.field }, line)
      })
      return h('div', { 'data-token-scope': scope, style: { marginTop: 8 } },
        h('h5', { style: LOCAL_METRICS_SUBHEADING_STYLE }, label),
        h('ul', { style: LOCAL_METRICS_LIST_STYLE }, items))
    }

    function renderLocalMetricsTokens(metrics: LocalMetricsData): unknown {
      return h('section', { 'data-metrics-group': 'tokens', style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Tokens'),
        renderLocalMetricsTokenScope('reviews', 'Reviews', metrics.tokens.reviews, metrics.reviews.calls),
        renderLocalMetricsTokenScope('explain', 'Explain', metrics.tokens.explain, metrics.explain.calls))
    }

    function renderLocalMetricsTimeScope(scope: string, label: string, time: LocalMetricsTimeScope): unknown {
      let line = label + ': total ' + formatLocalMetricsCount(time.totalMs) + ' ms; measured calls: ' + formatLocalMetricsCount(time.measuredCalls)
      if (time.measuredCalls > 0 && time.totalMs < METRICS_MAX_VALUE) {
        line += '; mean ' + formatLocalMetricsAverage(time.totalMs / time.measuredCalls) + ' ms per measured call'
      }
      return h('p', { 'data-time-scope': scope, style: LOCAL_METRICS_LINE_STYLE }, line)
    }

    function renderLocalMetricsTime(metrics: LocalMetricsData): unknown {
      return h('section', { 'data-metrics-group': 'stream-time', style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Provider stream time'),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Provider stream time is time spent in model streams, not time saved.'),
        renderLocalMetricsTimeScope('reviews', 'Reviews', metrics.timeMs.reviews),
        renderLocalMetricsTimeScope('explain', 'Explain', metrics.timeMs.explain))
    }

    function renderLocalMetricsSaving(state: LocalMetricsStorageState): unknown {
      return h('section', { 'data-metrics-group': 'saving', 'data-storage-state': state, style: LOCAL_METRICS_SECTION_STYLE },
        h('h4', { style: LOCAL_METRICS_HEADING_STYLE }, 'Saving'),
        ...METRICS_SAVING_LINES[state].map((line, index) => h('p', { key: index, style: LOCAL_METRICS_LINE_STYLE }, line)))
    }

    function renderLocalMetrics(payload: LocalMetricsPayload): unknown {
      const metrics = payload.metrics
      if (metrics.since === 0) {
        return h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'No metrics recorded yet.')
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Recorded since ' + new Date(metrics.since).toISOString()),
        h('p', { style: LOCAL_METRICS_LINE_STYLE }, 'Last change ' + new Date(metrics.updatedAt).toISOString()),
        renderLocalMetricsReviews(metrics),
        renderLocalMetricsExplain(metrics),
        renderLocalMetricsNotes(metrics),
        renderLocalMetricsTokens(metrics),
        renderLocalMetricsTime(metrics),
        renderLocalMetricsSaving(payload.storage.state))
    }

    /**
     * The Plugins settings card. It is registered under the bundle's key and is
     * entirely host-backed: the form reads the live config and catalog and
     * writes through the same plugin row, so there is no second config store.
     *
     * @param props.actions - the Plugins page face for this bundle.
     */
    function YouShouldKnowSettings(props: SettingsProps) {
      const [form, setForm] = useState<SettingsForm>({ mode: 'automatic', provider: '', model: '', reviewerMode: DEFAULT_REVIEW_MODE, additionalInstructions: '', customReviewerPrompt: '', minDeltaChars: '', cooldownTurns: '', maxContextMessages: '', maxTokens: '', maxReviewerCallsPerHour: '', criticalOnly: false })
      const [config, setConfig] = useState<ConfigView | null>(null)
      const [catalog, setCatalog] = useState<ProviderCatalog>({ providers: [] })
      const [writable, setWritable] = useState(false)
      const [status, setStatus] = useState('')
      const [saving, setSaving] = useState(false)
      const [revision, setRevision] = useState<number | undefined>(undefined)
      const [updateInfo, setUpdateInfo] = useState<UpdateStatusView | null>(null)
      const [updateBusy, setUpdateBusy] = useState(false)
      const [updateMessage, setUpdateMessage] = useState('')
      const [selfCheck, setSelfCheck] = useState<SelfCheckPayload | null>(null)
      const [selfCheckBusy, setSelfCheckBusy] = useState(false)
      const [selfCheckError, setSelfCheckError] = useState('')
      const [metricsOpen, setMetricsOpen] = useState(false)
      const [metricsLoading, setMetricsLoading] = useState(false)
      const [metricsData, setMetricsData] = useState<LocalMetricsPayload | null>(null)
      const [metricsError, setMetricsError] = useState('')
      const [reconnectCheck, setReconnectCheck] = useState(0)
      const [staleConflict, setStaleConflict] = useState(false)
      const [reloadRequest, setReloadRequest] = useState(0)
      const generation = useRef(0)
      const metricsGeneration = useRef(0)
      const mounted = useRef(true)
      const stalePending = useRef(false)
      const forceReload = useRef(false)

      useEffect(() => () => {
        mounted.current = false
      }, [])

      // A connection reset invalidates this surface and refreshes it once.
      useEffect(() => connectionReset.subscribe(() => setReconnectCheck((value) => value + 1)), [])

      useEffect(() => {
        const refresh = async (force: boolean) => {
          if (stalePending.current && !force) return
          const id = generation.current + 1
          generation.current = id
          const payload = await fetchConfig()
          if (!mounted.current || id !== generation.current || payload === null) return
          setRevision(configRevision(payload.revision))
          setConfig(payload.config)
          setCatalog(payload.catalog || { providers: [] })
          setWritable(payload.writable === true)
          setUpdateInfo(payload.update !== null && typeof payload.update === 'object' ? payload.update : null)
          setForm({
            mode: payload.config.mode === 'pinned' ? 'pinned' : 'automatic',
            provider: typeof payload.config.provider === 'string' ? payload.config.provider : '',
            model: typeof payload.config.model === 'string' ? payload.config.model : '',
            reviewerMode: reviewModeOption(payload.config.reviewerMode).id,
            additionalInstructions: typeof payload.config.additionalInstructions === 'string' ? payload.config.additionalInstructions : '',
            customReviewerPrompt: typeof payload.config.customReviewerPrompt === 'string' ? payload.config.customReviewerPrompt : '',
            minDeltaChars: String(payload.config.minDeltaChars),
            cooldownTurns: String(payload.config.cooldownTurns),
            maxContextMessages: String(payload.config.maxContextMessages),
            maxTokens: String(payload.config.maxTokens),
            maxReviewerCallsPerHour: typeof payload.config.maxReviewerCallsPerHour === 'number'
              ? String(payload.config.maxReviewerCallsPerHour)
              : String(DEFAULT_MAX_REVIEWER_CALLS_PER_HOUR),
            criticalOnly: payload.config.criticalOnly === true,
          })
          if (force) {
            stalePending.current = false
            setStaleConflict(false)
            setStatus('')
          }
        }
        const force = forceReload.current
        forceReload.current = false
        refresh(force)
        const onFocus = () => { refresh(false) }
        const onVisibility = () => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') refresh(false)
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', onFocus)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onFocus)
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }
      }, [reconnectCheck, reloadRequest])

      const providers = catalogProviders(catalog)
      const models = catalogModels(catalog, form.provider)
      const pinnedValid = form.mode !== 'pinned' || (form.provider !== '' && form.model !== '')
      const disabled = writable !== true

      function update(field: keyof SettingsForm, value: unknown) {
        setForm((current) => ({ ...current, [field]: value }))
        setStatus('')
      }

      function reload() {
        if (saving) return
        forceReload.current = true
        setReloadRequest((value) => value + 1)
      }

      async function save() {
        if (disabled || saving) return
        if (!pinnedValid) {
          setStatus('Choose both a provider and a model for a pinned route.')
          return
        }
        const payload: ConfigWritePayload = {
          mode: form.mode,
          reviewerMode: form.reviewerMode,
          additionalInstructions: form.additionalInstructions,
          customReviewerPrompt: form.customReviewerPrompt,
          minDeltaChars: Number(form.minDeltaChars),
          cooldownTurns: Number(form.cooldownTurns),
          maxContextMessages: Number(form.maxContextMessages),
          maxTokens: Number(form.maxTokens),
          maxReviewerCallsPerHour: Number(form.maxReviewerCallsPerHour),
          criticalOnly: checkedValue(form.criticalOnly),
        }
        if (form.mode === 'pinned') {
          payload.provider = form.provider
          payload.model = form.model
        }
        if (revision !== undefined) payload.expectedRevision = revision
        setSaving(true)
        setStatus('Saving…')
        const id = generation.current + 1
        generation.current = id
        const result = await postConfig(payload)
        if (!mounted.current || id !== generation.current) return
        setSaving(false)
        if (result.ok && result.body && result.body.ok === true) {
          stalePending.current = false
          setStaleConflict(false)
          setStatus('Saved')
          setRevision(configRevision(result.body.revision))
          if (result.body.config) {
            const saved = result.body.config
            setConfig(saved)
            setForm((current) => ({
              ...current,
              mode: saved.mode === 'pinned' ? 'pinned' : 'automatic',
              provider: typeof saved.provider === 'string' ? saved.provider : current.provider,
              model: typeof saved.model === 'string' ? saved.model : current.model,
            }))
          }
          if (result.body.catalog) setCatalog(result.body.catalog)
          announceConfigChanged()
          return
        }
        const error = result.body && typeof result.body.error === 'string' ? result.body.error : 'request-failed'
        if (error === 'stale-config') {
          stalePending.current = true
          setStaleConflict(true)
        }
        setStatus(`Save failed: ${error}`)
      }

      /**
       * POST one bounded action to the update route. It returns null on any
       * transport or payload failure, so the caller shows honest feedback.
       */
      async function postUpdate(body: UpdateAction): Promise<UpdateResponse | null> {
        try {
          const response = await fetch(UPDATE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
          })
          if (response.ok !== true) return null
          const payload = await response.json()
          return isUpdateResponse(payload) ? payload : null
        } catch (error) {
          return null
        }
      }

      /**
       * Claim a response generation for an update write. It invalidates any
       * config read already in flight, so an older response cannot overwrite
       * the state this write is about to apply.
       */
      function beginUpdateWrite() {
        const id = generation.current + 1
        generation.current = id
        setUpdateBusy(true)
        return id
      }

      /** Apply one update response only if this component still owns it. */
      function settleUpdateWrite(id: number) {
        if (mounted.current) setUpdateBusy(false)
        return mounted.current && id === generation.current
      }

      async function applyUpdatePreferences(patch: UpdatePreferencesPatch) {
        if (disabled || updateBusy) return
        const id = beginUpdateWrite()
        const payload = await postUpdate({ action: 'set-preferences', ...patch })
        if (!settleUpdateWrite(id)) return
        if (payload !== null && payload.ok === true && payload.update) {
          setUpdateInfo(payload.update)
          setUpdateMessage('Update settings saved.')
          return
        }
        setUpdateMessage('Could not save update settings.')
      }

      async function runUpdateCheck() {
        if (disabled || updateBusy) return
        const id = beginUpdateWrite()
        setUpdateMessage('Checking for updates…')
        const payload = await postUpdate({ action: 'check' })
        if (!settleUpdateWrite(id)) return
        if (payload !== null && payload.update) setUpdateInfo(payload.update)
        if (payload === null || payload.ok !== true) {
          setUpdateMessage('Update check failed.')
          return
        }
        setUpdateMessage(payload.result === 'update-available' ? 'Update available.' : 'You are up to date.')
      }

      async function dismissUpdate(version: unknown) {
        if (disabled || updateBusy) return
        const id = beginUpdateWrite()
        const payload = await postUpdate({ action: 'dismiss', version })
        if (!settleUpdateWrite(id)) return
        if (payload !== null && payload.ok === true && payload.update) setUpdateInfo(payload.update)
      }

      /**
       * Run the authenticated in-product self-check on demand. The route is a
       * GET on the connection Fetch carrier, so the host applies the same
       * Host/Origin fence and browser-session authentication as every other
       * plugin route; the browser half handles no token.
       */
      async function runSelfCheck() {
        if (selfCheckBusy) return
        setSelfCheckBusy(true)
        setSelfCheckError('')
        setSelfCheck(null)
        const payload = await fetchSelfCheck()
        if (!mounted.current) return
        setSelfCheckBusy(false)
        if (payload === null) {
          setSelfCheckError('Self-check failed: the authenticated self-check route did not answer.')
          return
        }
        setSelfCheck(payload)
      }

      /** Toggle the read-only Local metrics view; every open fetches fresh counters. */
      async function toggleMetrics() {
        if (metricsOpen) {
          metricsGeneration.current += 1
          setMetricsOpen(false)
          setMetricsLoading(false)
          setMetricsData(null)
          setMetricsError('')
          return
        }
        const id = metricsGeneration.current + 1
        metricsGeneration.current = id
        setMetricsOpen(true)
        setMetricsLoading(true)
        setMetricsData(null)
        setMetricsError('')
        const payload = await fetchLocalMetrics()
        if (!mounted.current || id !== metricsGeneration.current) return
        setMetricsLoading(false)
        if (payload === null) {
          setMetricsError(METRICS_LOAD_ERROR)
          return
        }
        setMetricsData(payload)
      }

      /**
       * Copy the exact pinned install spec when the page grants a clipboard
       * write. The spec is always visible as selectable text, so this is a
       * convenience and never the only path.
       */
      function copyInstallSpec(spec: string) {
        try {
          const clipboard = typeof navigator !== 'undefined' && navigator !== null ? navigator.clipboard : undefined
          if (clipboard && typeof clipboard.writeText === 'function') {
            const written = clipboard.writeText(spec)
            // A denied clipboard permission must fall back to the visible text
            // instead of surfacing an unhandled rejection.
            if (written !== null && written !== undefined && typeof written.catch === 'function') {
              written.catch(() => setUpdateMessage('Select and copy the install spec below.'))
            }
            setUpdateMessage('Install spec copied.')
            return
          }
        } catch (error) {
          // Fall through to the always-visible copyable text.
        }
        setUpdateMessage('Select and copy the install spec below.')
      }

      const description = config !== null && config.mode === 'automatic'
        ? AUTOMATIC_DESCRIPTION
        : 'Use a separately configured model for the second-opinion reviewer.'
      const updateView = updateInfo !== null && typeof updateInfo === 'object' ? updateInfo : DEFAULT_UPDATE_STATUS
      const updateBehavior = updateBehaviorOption(updateView.updateBehavior)
      // The discovery source is a build property; the target is only known once
      // a stable tag has been seen. Both are shown as exact, selectable text.
      const updateSource = updateView.source === 'git-tags' ? 'Git tags' : 'unknown'
      const targetSpec = typeof updateView.installSpec === 'string' && updateView.installSpec !== '' ? updateView.installSpec : ''
      const selfCheckRestart = selfCheck !== null ? restartState(selfCheck.runtimeVersion, selfCheck.installedVersion) : 'unavailable'
      const selfCheckHealthy = selfCheck !== null && selfCheck.healthy === true
      const metricsState = !metricsOpen ? 'closed' : metricsLoading ? 'loading' : metricsError !== '' ? 'error' : metricsData !== null ? 'ready' : 'loading'
      const metricsContent = metricsState === 'error'
        ? h('p', { style: { margin: 0, fontSize: 12 } }, metricsError)
        : metricsState === 'loading'
          ? h('p', { style: { margin: 0, fontSize: 12 } }, METRICS_LOADING_TEXT)
          : metricsState === 'ready' && metricsData !== null
            ? renderLocalMetrics(metricsData)
            : null

      return h('section', { style: { padding: '4px 0', display: 'flex', flexDirection: 'column', gap: 2 } },
        h('h3', { style: { margin: 0, fontSize: 14 } }, 'Double Take'),
        h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, description),
        h('fieldset', { disabled, style: { border: 'none', margin: '10px 0 0', padding: 0 } },
          h('legend', { style: { fontSize: 12, opacity: 0.8, padding: 0 } }, 'Reviewer route'),
          h('label', { style: { display: 'block', fontSize: 12 } },
            h('input', {
              type: 'radio',
              name: 'double-take-mode',
              checked: form.mode === 'automatic',
              disabled,
              'aria-label': 'Automatic DeepSeek',
              onChange: (event: ReactChangeEvent) => update('mode', checkedValue(event) ? 'automatic' : 'pinned'),
            }),
            ' Automatic DeepSeek'),
          h('label', { style: { display: 'block', fontSize: 12 } },
            h('input', {
              type: 'radio',
              name: 'double-take-mode',
              checked: form.mode === 'pinned',
              disabled,
              'aria-label': 'Pinned model',
              onChange: (event: ReactChangeEvent) => update('mode', checkedValue(event) ? 'pinned' : 'automatic'),
            }),
            ' Pinned model'),
          form.mode === 'pinned'
            ? h('div', null,
              h('label', { style: LABEL_STYLE }, 'Provider',
                h('select', {
                  style: FIELD_STYLE,
                  value: form.provider,
                  disabled,
                  'aria-label': 'Provider',
                  onChange: (event: ReactChangeEvent) => {
                    const value = fieldValue(event)
                    setForm((current) => ({ ...current, provider: value, model: '' }))
                    setStatus('')
                  },
                }, providers.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.id)))),
              h('label', { style: LABEL_STYLE }, 'Model',
                h('select', {
                  style: FIELD_STYLE,
                  value: form.model,
                  disabled,
                  'aria-label': 'Model',
                  onChange: (event: ReactChangeEvent) => update('model', fieldValue(event)),
                }, models.map((model) => h('option', { key: model, value: model }, model)))))
            : h('p', { style: { margin: '6px 0 0', fontSize: 12, opacity: 0.8 } }, AUTOMATIC_DESCRIPTION)),
        h('label', { style: LABEL_STYLE }, 'Reviewer mode',
          h('select', {
            style: FIELD_STYLE,
            value: form.reviewerMode,
            disabled,
            'aria-label': 'Reviewer mode',
            onChange: (event: ReactChangeEvent) => update('reviewerMode', fieldValue(event)),
          }, REVIEW_MODE_OPTIONS.map((option) => h('option', { key: option.id, value: option.id }, option.label)))),
        h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, reviewModeOption(form.reviewerMode).description),
        form.reviewerMode === 'custom'
          ? h('div', null,
            h('label', { style: LABEL_STYLE }, 'Custom reviewer prompt',
              h('textarea', {
                style: { ...FIELD_STYLE, minHeight: 72, resize: 'vertical' },
                value: form.customReviewerPrompt,
                disabled,
                rows: 4,
                'aria-label': 'Custom reviewer prompt',
                onChange: (event: ReactChangeEvent) => update('customReviewerPrompt', fieldValue(event)),
              })),
            h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, 'Replaces the strictness profile in Custom mode; the base safety and output rules always apply. A blank prompt uses Balanced.'))
          : null,
        h('label', { style: LABEL_STYLE }, 'Additional reviewer instructions',
          h('textarea', {
            style: { ...FIELD_STYLE, minHeight: 54, resize: 'vertical' },
            value: form.additionalInstructions,
            disabled,
            rows: 3,
            'aria-label': 'Additional reviewer instructions',
            onChange: (event: ReactChangeEvent) => update('additionalInstructions', fieldValue(event)),
          })),
        h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, 'Optional. Shapes what the reviewer looks for; the safety and output rules always win.'),
        h('label', { style: LABEL_STYLE }, 'Minimum turn delta',
          h('input', {
            type: 'number',
            style: FIELD_STYLE,
            value: form.minDeltaChars,
            disabled,
            'aria-label': 'Minimum turn delta',
            onChange: (event: ReactChangeEvent) => update('minDeltaChars', fieldValue(event)),
          })),
        h('label', { style: LABEL_STYLE }, 'Cooldown turns',
          h('input', {
            type: 'number',
            style: FIELD_STYLE,
            value: form.cooldownTurns,
            disabled,
            'aria-label': 'Cooldown turns',
            onChange: (event: ReactChangeEvent) => update('cooldownTurns', fieldValue(event)),
          })),
        h('label', { style: LABEL_STYLE }, 'Context messages',
          h('input', {
            type: 'number',
            style: FIELD_STYLE,
            value: form.maxContextMessages,
            disabled,
            'aria-label': 'Context messages',
            onChange: (event: ReactChangeEvent) => update('maxContextMessages', fieldValue(event)),
          })),
        h('label', { style: LABEL_STYLE }, 'Max reviewer tokens',
          h('input', {
            type: 'number',
            style: FIELD_STYLE,
            value: form.maxTokens,
            disabled,
            'aria-label': 'Max reviewer tokens',
            onChange: (event: ReactChangeEvent) => update('maxTokens', fieldValue(event)),
          })),
        h('label', { style: LABEL_STYLE }, 'Max reviewer calls per hour',
          h('input', {
            type: 'number',
            style: FIELD_STYLE,
            value: form.maxReviewerCallsPerHour,
            disabled,
            'aria-label': 'Max reviewer calls per hour',
            onChange: (event: ReactChangeEvent) => update('maxReviewerCallsPerHour', fieldValue(event)),
          })),
        h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, 'Sliding one-hour cap per session, from 1 to 60. A skipped review makes no model call.'),
        h('label', { style: { display: 'block', fontSize: 12, marginTop: 8 } },
          h('input', {
            type: 'checkbox',
            checked: checkedValue(form.criticalOnly),
            disabled,
            'aria-label': 'Critical only',
            onChange: (event: ReactChangeEvent) => update('criticalOnly', checkedValue(event)),
          }),
          ' Critical only'),
        h('button', { type: 'button', style: BUTTON_STYLE, disabled: disabled || saving, onClick: save }, 'Save'),
        status !== '' ? h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } }, status) : null,
        staleConflict ? h('div', { style: { margin: '4px 0 0' } },
          h('p', { style: { margin: 0, fontSize: 12, opacity: 0.8 } }, 'Settings changed elsewhere. Reload is required. Your edits stay in the form; Reload fetches the current settings and replaces them only when you click it.'),
          h('button', { type: 'button', style: BUTTON_STYLE, disabled: saving, onClick: reload }, 'Reload')) : null,
        disabled ? h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } }, 'Host settings are read-only, so this form cannot save.') : null,
        h('fieldset', { disabled, style: { border: 'none', margin: '14px 0 0', padding: 0 } },
          h('legend', { style: { fontSize: 12, opacity: 0.8, padding: 0 } }, 'Updates'),
          h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } },
            `Current version: ${updateView.currentVersion === '' ? 'unknown' : updateView.currentVersion}` +
            (typeof updateView.latestTag === 'string' && updateView.latestTag !== '' ? ` - Latest: ${updateView.latestTag}` : '')),
          h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } },
            `Update source: ${updateSource}` +
            (targetSpec !== '' ? ` - target: ${targetSpec}` : '')),
          h('label', { style: { display: 'block', fontSize: 12, marginTop: 6 } },
            h('input', {
              type: 'checkbox',
              checked: updateView.autoCheckUpdates === true,
              disabled,
              'aria-label': 'Check for updates automatically',
              onChange: (event: ReactChangeEvent) => applyUpdatePreferences({ autoCheckUpdates: checkedValue(event) }),
            }),
            ' Check for updates automatically'),
          h('label', { style: LABEL_STYLE }, 'Update behavior',
            h('select', {
              style: FIELD_STYLE,
              value: updateBehavior.id,
              disabled,
              'aria-label': 'Update behavior',
              onChange: (event: ReactChangeEvent) => applyUpdatePreferences({ updateBehavior: fieldValue(event) }),
            }, UPDATE_BEHAVIOR_OPTIONS.map((option) => h('option', { key: option.id, value: option.id }, option.label)))),
          h('p', { style: { margin: '2px 0 0', fontSize: 12, opacity: 0.8 } }, updateBehavior.description),
          h('button', {
            type: 'button',
            style: BUTTON_STYLE,
            disabled: disabled || updateBusy,
            'aria-label': 'Check for updates',
            onClick: runUpdateCheck,
          }, 'Check for updates'),
          updateMessage !== '' ? h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } }, updateMessage) : null,
          updateView.updateAvailable === true && updateView.dismissed !== true
            ? h('div', { style: { marginTop: 8, padding: '8px 10px', border: '1px solid var(--dsh-border, #8884)', borderRadius: 6 } },
              h('p', { style: { margin: 0, fontSize: 12 } },
                `Update available: ${updateView.currentVersion} -> ${updateView.latestTag}`),
              h('code', { style: { display: 'block', margin: '4px 0 0', fontSize: 12, wordBreak: 'break-all' } }, updateView.installSpec),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
                h('button', {
                  type: 'button',
                  disabled,
                  'aria-label': 'Copy install spec',
                  onClick: () => copyInstallSpec(updateView.installSpec),
                }, 'Copy install spec'),
                h('button', {
                  type: 'button',
                  disabled,
                  'aria-label': 'Dismiss update',
                  onClick: () => dismissUpdate(updateView.latestTag),
                }, 'Dismiss')),
              h('p', { style: { margin: '6px 0 0', fontSize: 12, opacity: 0.8 } }, 'This build never installs updates itself. Install the exact pinned spec above through the Plugins settings. Restart DSH Desktop after installing to load the new build.'))
            : null),
        h('fieldset', { style: { border: 'none', margin: '14px 0 0', padding: 0 } },
          h('legend', { style: { fontSize: 12, opacity: 0.8, padding: 0 } }, 'Diagnostics'),
          h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } }, 'Runs an authenticated in-product check of the live plugin from this page. It reads no conversation text and handles no token.'),
          h('button', {
            type: 'button',
            style: BUTTON_STYLE,
            disabled: selfCheckBusy,
            'aria-label': 'Run self-check',
            onClick: runSelfCheck,
          }, 'Run self-check'),
          selfCheckBusy ? h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 }, 'data-state': 'checking' }, 'Checking…') : null,
          selfCheckError !== '' ? h('p', { style: { margin: '4px 0 0', fontSize: 12 }, 'data-state': 'failed' }, selfCheckError) : null,
          selfCheck !== null
            ? h('div', { 'data-state': selfCheckHealthy ? 'healthy' : 'unhealthy', style: { marginTop: 6, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 } },
              h('p', { style: { margin: 0 } }, selfCheckHealthy
                ? `Healthy - running plugin ${typeof selfCheck.pluginVersion === 'string' && selfCheck.pluginVersion !== '' ? selfCheck.pluginVersion : 'unknown'}.`
                : `Not healthy - running plugin ${typeof selfCheck.pluginVersion === 'string' && selfCheck.pluginVersion !== '' ? selfCheck.pluginVersion : 'unknown'}. ${selfCheckReason(selfCheck)}`),
              h('p', { style: { margin: 0, opacity: 0.8 } }, `Runtime: ${typeof selfCheck.runtimeStatus === 'string' ? selfCheck.runtimeStatus : 'unknown'}; reviewer mode: ${typeof selfCheck.reviewerMode === 'string' && selfCheck.reviewerMode !== '' ? selfCheck.reviewerMode : 'unknown'}.`),
              h('p', { style: { margin: 0, opacity: 0.8 } }, `Auth transport: ${typeof selfCheck.authTransport === 'string' ? selfCheck.authTransport : 'unknown'}.`),
              h('p', { style: { margin: 0, opacity: 0.8 } }, `Capabilities: ${enabledCapabilities(selfCheck)}.`),
              selfCheckRestart === 'restart-required'
                ? h('p', { style: { margin: 0 }, 'data-state': 'restart-required' }, `Restart required - the installed package is ${selfCheck.installedVersion}, but the running plugin is ${selfCheck.runtimeVersion}. Restart DSH Desktop to load the installed build.`)
                : null,
              selfCheckRestart === 'unavailable'
                ? h('p', { style: { margin: 0, opacity: 0.8 } }, 'The installed or running package version is unavailable, so a restart comparison is not shown.')
                : null)
            : null),
        h('fieldset', { style: { border: 'none', margin: '14px 0 0', padding: 0 } },
          h('legend', { style: { fontSize: 12, opacity: 0.8, padding: 0 } }, 'Local metrics'),
          h('p', { style: { margin: '4px 0 0', fontSize: 12, opacity: 0.8 } }, 'Shows local counters recorded by this plugin in this DSH profile.'),
          h('button', {
            type: 'button',
            style: BUTTON_STYLE,
            'aria-expanded': metricsOpen,
            'aria-controls': METRICS_REGION_ID,
            onClick: toggleMetrics,
          }, metricsOpen ? 'Hide metrics' : 'Show metrics'),
          h('div', {
            id: METRICS_REGION_ID,
            'data-metrics-state': metricsState,
            'aria-live': 'polite',
            style: { marginTop: 6, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 },
          }, metricsContent)))
    }

    /** The session-header action's owner props; one session id. */
    interface ReviewerSessionActionProps {
      readonly sessionId?: unknown
    }

    /** The provider list and readiness the header select renders. */
    interface SessionDetail {
      readonly providers: ProviderCatalogEntry[]
      readonly configured: boolean
    }

    /** The header select's current provider and model choice. */
    interface SessionSelection {
      readonly routeKey: string
      readonly provider: FieldValue
      readonly model: FieldValue
    }

    /**
     * The conversation session header action. It shows the effective reviewer
     * route for this session, pins or resets a session-only override, and can
     * resume a runtime that paused on an exhausted quota. It never reads or
     * writes transcript content and never posts to the primary agent.
     *
     * @param props.sessionId - the session this action belongs to.
     */
    function ReviewerSessionAction(props: ReviewerSessionActionProps) {
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const [open, setOpen] = useState(false)
      const [session, setSession] = useState<SessionPayload | null>(null)
      const [detail, setDetail] = useState<SessionDetail>({ providers: [], configured: false })
      const [selection, setSelection] = useState<SessionSelection>({ routeKey: '', provider: '', model: '' })
      const [status, setStatus] = useState('')
      const [reconnectCheck, setReconnectCheck] = useState(0)
      const generation = useRef(0)
      const mounted = useRef(true)

      useEffect(() => () => {
        mounted.current = false
      }, [])

      // A connection reset invalidates this surface and refreshes it once.
      useEffect(() => connectionReset.subscribe(() => setReconnectCheck((value) => value + 1)), [])

      useEffect(() => {
        if (!open || sessionId === '') {
          setSession(null)
          return undefined
        }
        const refresh = async () => {
          const id = generation.current + 1
          generation.current = id
          const next = await fetchSession(sessionId)
          const live = await fetchConfig()
          if (!mounted.current || id !== generation.current || next === null || next.sessionId !== sessionId) return
          setSession(next)
          setDetail({
            providers: catalogProviders(live && live.catalog),
            /** The host reads the effective route from the live engine, so the
             *  action does not need a second session-specific config read. */
            configured: true,
          })
        }
        refresh()
        const onFocus = () => refresh()
        const onVisibility = () => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') refresh()
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', onFocus)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onFocus)
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }
      }, [open, sessionId, reconnectCheck])

      const effective = session && session.effectiveRoute ? session.effectiveRoute : null
      const routeKey = effective ? `${effective.provider}/${effective.model}` : ''
      if (selection.routeKey !== routeKey) {
        setSelection({
          routeKey,
          provider: effective ? effective.provider : '',
          model: effective ? effective.model : '',
        })
      }

      const providerIds = detail.providers.map((entry) => entry.id)
      if (effective && effective.provider !== '' && !providerIds.includes(effective.provider)) {
        providerIds.unshift(effective.provider)
      }
      // A fresh copy: the catalog helper may return the state array itself.
      const modelIds = [...catalogModels({ providers: detail.providers }, selection.provider)]
      if (effective && effective.provider === selection.provider && !modelIds.includes(effective.model)) {
        modelIds.unshift(effective.model)
      }
      const runtime = session && session.session ? session.session.runtimeStatus : undefined
      const pending = session && session.session && Number.isInteger(session.session.noteCount) ? session.session.noteCount : 0
      const quota = runtime === 'quota_exhausted'
      // The select is controlled by the session's own override: an absent
      // override is the "Default" option, which clears it on change.
      const modeOverride = session && typeof session.sessionModeOverride === 'string' ? session.sessionModeOverride : ''
      const effectiveModeLabel = reviewModeOption(
        session && typeof session.effectiveMode === 'string' ? session.effectiveMode : DEFAULT_REVIEW_MODE,
      ).label

      async function act(body: SessionAction) {
        const result = await postSession(body)
        if (!mounted.current) return
        if (result === null) {
          setStatus('Request failed')
          return
        }
        const next = await fetchSession(sessionId)
        if (!mounted.current) return
        if (next !== null && next.sessionId === sessionId) setSession(next)
        setStatus(body.action === 'resume' ? 'Resuming reviewer' : 'Saved')
      }

      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        h('button', {
          type: 'button',
          onClick: () => setOpen((current) => !current),
          title: 'Reviewer route for this session',
        }, 'Reviewer'),
        open
          ? h('div', { role: 'group', 'aria-label': 'Reviewer session route', style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 } },
            session === null
              ? h('span', null, 'Loading…')
              : h('div', null,
                h('div', null, `Effective: ${routeSummary(effective)} · ${routeSourceLabel(session.effectiveRouteSource)}`),
                h('div', null, `Mode: ${effectiveModeLabel} · ${session.effectiveModeSource === 'session' ? 'This session' : 'Global'}`),
                h('div', null, `Status: ${runtime === undefined ? 'idle' : runtime}`),
                h('div', null, `Pending notes: ${pending}`),
                h('label', null, 'Provider',
                  h('select', {
                    value: selection.provider,
                    'aria-label': 'Session provider',
                    onChange: (event: ReactChangeEvent) => {
                      const value = fieldValue(event)
                      setSelection((current) => ({ ...current, routeKey, provider: value, model: '' }))
                    },
                  }, providerIds.map((id) => h('option', { key: id, value: id }, id)))),
                h('label', null, 'Model',
                  h('select', {
                    value: selection.model,
                    'aria-label': 'Session model',
                    onChange: (event: ReactChangeEvent) => setSelection((current) => ({ ...current, routeKey, model: fieldValue(event) })),
                  }, modelIds.map((model) => h('option', { key: model, value: model }, model)))),
                h('label', null, 'Mode',
                  h('select', {
                    value: modeOverride,
                    'aria-label': 'Session reviewer mode',
                    onChange: (event: ReactChangeEvent) => {
                      const value = fieldValue(event)
                      act(value === '' ? { action: 'reset-mode', sessionId } : { action: 'set-mode', sessionId, mode: value })
                    },
                  }, [
                    h('option', { key: 'default', value: '' }, 'Default'),
                    ...REVIEW_MODE_OPTIONS.map((option) => h('option', { key: option.id, value: option.id }, option.label)),
                  ])),
                effectiveModeLabel === 'Custom'
                  ? h('span', null, 'Custom uses the global custom reviewer prompt.')
                  : null,
                h('button', {
                  type: 'button',
                  onClick: () => act({ action: 'set-model', sessionId, provider: selection.provider, model: selection.model }),
                }, 'Pin for this session'),
                h('button', {
                  type: 'button',
                  onClick: () => act({ action: 'reset-model', sessionId }),
                }, 'Use global default')),
            quota
              ? h('button', { type: 'button', onClick: () => act({ action: 'resume', sessionId }) }, 'Resume reviewer')
              : null,
            status !== '' ? h('span', null, status) : null)
          : null)
    }

    /** The connection service face the bundle subscribes to. */
    interface ConnectionService {
      on(event: string, listener: () => void): void
    }

    /** One slot registration face the host accepts. */
    interface SlotRegistration {
      name: string
      key?: string
      id?: string
      order?: number
      inject?: (sessionId: unknown) => unknown
    }

    /** The slots service face the bundle registers its three surfaces on. */
    interface SlotsService {
      register(registration: SlotRegistration, component: unknown): unknown
      inject(name: string, factory: () => unknown): void
    }

    /** The public file-navigation service the right Sidebar exposes. */
    interface FileNavigationService {
      openResource(address: string, options?: { readonly params: { readonly line: number } }): void
    }

    /** Whether one untrusted value is the file-navigation service. */
    function isFileNavigationService(value: unknown): value is FileNavigationService {
      if (value === null || typeof value !== 'object') return false
      return 'openResource' in value && typeof value.openResource === 'function'
    }

    /** The plugin context the host applies the bundle with; every seam is optional. */
    interface HostContext {
      readonly connection?: ConnectionService | null
      readonly slots: SlotsService
      readonly get?: (name: string) => unknown
      readonly sidebarRight?: unknown
    }

    return {
      name: 'dsh-double-take',
      // The connection service carries the reconnect signal every host-backed
      // surface refreshes on, so the host injects it alongside slots.
      inject: ['slots', 'connection'],
      apply(ctx: HostContext) {
        if (ctx.connection && typeof ctx.connection.on === 'function') {
          ctx.connection.on('connection/reset', () => connectionReset.toggle())
        }
        // The dock's owner props are { session, input }; the framework calls this
        // inject face with the scope binding's key, which is the session id.
        // The right-Sidebar face is the public file-navigation seam
        // (openResource). It is resolved when the dock injects, so a later
        // mount is not cached away; when it is absent the card renders the
        // source as copyable text instead of a dead link.
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'double-take',
          order: 15,
          inject: (sessionId) => {
            const id = typeof sessionId === 'string' ? sessionId : ''
            const sidebar = typeof ctx.get === 'function' ? ctx.get('sidebarRight') : ctx.sidebarRight
            const onOpenFile = isFileNavigationService(sidebar)
              ? (source: NoteSource) => {
                try {
                  const address = sessionFileAddress(id, source.path)
                  if (address === null) return
                  if (source.line === undefined) sidebar.openResource(address)
                  else sidebar.openResource(address, { params: { line: source.line } })
                } catch (error) {
                  // Fail quiet: navigation must never disturb the card or page.
                }
              }
              : undefined
            return { sessionId: id, onOpenFile }
          },
        }, YouShouldKnowDock))

        // The Plugins settings card for this bundle. Its config is entirely
        // host-backed, so the actions face carries the connection service used
        // to refresh when the browser reconnects.
        ctx.slots.inject('plugins.bundle.config', function* () {
          yield ctx.slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-double-take',
            inject: () => ({}),
          }, YouShouldKnowSettings)
        })

        // The compact reviewer action in the conversation session header. The
        // owner props are session-scoped, so the inject face receives the
        // scope binding's key, which is the session id.
        ctx.slots.inject('conversation.session.header.actions', function* () {
          yield ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'dsh-double-take',
            inject: (sessionId) => ({ sessionId: typeof sessionId === 'string' ? sessionId : '' }),
          }, ReviewerSessionAction)
        })
      },
    }
  },
})
