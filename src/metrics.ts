// Pure local metrics codec, accumulator, and call meter for Double Take.
//
// This module has no filesystem, process, network, or host imports. It owns
// the version-1 metrics document: the bounded parser and serializer, the
// saturating accumulator, and the shared meter for provider stream calls.

export const MAX_LOCAL_METRICS_CHARS = 4096
export const MAX_METRIC_VALUE = 999_999_999_999_999

/** Every terminal review outcome the metrics vocabulary can store. */
export const REVIEW_OUTCOMES = Object.freeze([
  'noted', 'silent', 'empty', 'unparsed', 'filtered', 'duplicate',
  'suppressed', 'budget', 'unroutable', 'error', 'aborted', 'halted',
  'queue_full', 'disposed', 'dropped', 'other',
] as const)

export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number]

/** Every terminal Explain outcome the metrics vocabulary can store. */
export const EXPLAIN_OUTCOMES = Object.freeze(['ok', 'timeout', 'unparsable', 'failed'] as const)

export type ExplainOutcome = (typeof EXPLAIN_OUTCOMES)[number]

/** The six provider token categories, matching the host TokenUsage fields. */
export const TOKEN_FIELDS = Object.freeze([
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens',
  'cacheWriteTokens', 'reasoningTokens',
] as const)

export type TokenField = (typeof TOKEN_FIELDS)[number]

/** Storage state reported beside a metrics snapshot by the later route. */
export type StorageState = 'saved' | 'pending' | 'unsaved' | 'unavailable'

/** Durable host sink for the serialized local-metrics blob. */
export interface LocalMetricsStore {
  writable(): boolean
  write(blob: string): Promise<'saved' | 'unavailable'> | 'saved' | 'unavailable'
}

export interface Metrics {
  version: 1
  since: number
  updatedAt: number
  reviews: { jobs: number; calls: number; outcomes: Record<ReviewOutcome, number> }
  explain: { cached: number; calls: number; outcomes: Record<ExplainOutcome, number> }
  notes: { shown: number; thanks: number; added_to_chat: number; knew_it: number; dismissed: number; auto_closed: number }
  tokens: {
    reviews: Record<TokenField, { sum: number; reported: number }>
    explain: Record<TokenField, { sum: number; reported: number }>
  }
  timeMs: {
    reviews: { totalMs: number; measuredCalls: number }
    explain: { totalMs: number; measuredCalls: number }
  }
}

export interface CallSample {
  durationMs: number
  usage: Partial<Record<TokenField, number>>
}

export interface CallMeter {
  observe(chunk: unknown): void
  finish(): CallSample
}

export interface MetricsAccumulator {
  snapshot(): Metrics
  recordReviewJob(): void
  beginReviewCall(): CallMeter
  recordReviewOutcome(status: string): void
  recordExplainCached(): void
  beginExplainCall(): CallMeter
  recordExplainOutcome(outcome: ExplainOutcome): void
  recordNoteShown(): void
  recordReaction(resolution: 'thanks' | 'added_to_chat' | 'knew_it' | 'dismissed'): void
  recordAutoClosed(): void
  serialized(): string
}

export interface MetricsAccumulatorOptions {
  now?: () => number
  monotonicNow?: () => number
  onChange?: (blob: string) => void
}

type TokenScope = Record<TokenField, { sum: number; reported: number }>
type CountedScope = 'reviews' | 'explain'

const NOTE_KEYS = ['shown', 'thanks', 'added_to_chat', 'knew_it', 'dismissed', 'auto_closed'] as const
type NoteKey = (typeof NOTE_KEYS)[number]
const NOTE_REACTION_KEYS = ['thanks', 'added_to_chat', 'knew_it', 'dismissed'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isMetricInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= MAX_METRIC_VALUE
}

function zeroOutcomes<K extends string>(keys: readonly K[]): Record<K, number> {
  const outcomes = {} as Record<K, number>
  for (const key of keys) outcomes[key] = 0
  return outcomes
}

function zeroTokenScope(): TokenScope {
  const scope = {} as TokenScope
  for (const field of TOKEN_FIELDS) scope[field] = { sum: 0, reported: 0 }
  return scope
}

/** Read one recognized integer field; a missing field defaults to zero. */
function readCount(record: Record<string, unknown>, key: string): number | null {
  const value = record[key]
  if (value === undefined) return 0
  if (!isMetricInteger(value)) return null
  return value
}

function readOutcomes<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> | null {
  if (value === undefined) return zeroOutcomes(keys)
  if (!isRecord(value)) return null
  const outcomes = {} as Record<K, number>
  for (const key of keys) {
    const count = readCount(value, key)
    if (count === null) return null
    outcomes[key] = count
  }
  return outcomes
}

function parseReviews(value: unknown): Metrics['reviews'] | null {
  if (value === undefined) return { jobs: 0, calls: 0, outcomes: zeroOutcomes(REVIEW_OUTCOMES) }
  if (!isRecord(value)) return null
  const jobs = readCount(value, 'jobs')
  if (jobs === null) return null
  const calls = readCount(value, 'calls')
  if (calls === null) return null
  const outcomes = readOutcomes(value.outcomes, REVIEW_OUTCOMES)
  if (outcomes === null) return null
  return { jobs, calls, outcomes }
}

function parseExplain(value: unknown): Metrics['explain'] | null {
  if (value === undefined) return { cached: 0, calls: 0, outcomes: zeroOutcomes(EXPLAIN_OUTCOMES) }
  if (!isRecord(value)) return null
  const cached = readCount(value, 'cached')
  if (cached === null) return null
  const calls = readCount(value, 'calls')
  if (calls === null) return null
  const outcomes = readOutcomes(value.outcomes, EXPLAIN_OUTCOMES)
  if (outcomes === null) return null
  return { cached, calls, outcomes }
}

function parseNotes(value: unknown): Metrics['notes'] | null {
  const notes: Record<NoteKey, number> = { shown: 0, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 }
  if (value === undefined) return notes
  if (!isRecord(value)) return null
  for (const key of NOTE_KEYS) {
    const count = readCount(value, key)
    if (count === null) return null
    notes[key] = count
  }
  return notes
}

function parseTokenScope(value: unknown): TokenScope | null {
  if (value === undefined) return zeroTokenScope()
  if (!isRecord(value)) return null
  const scope = {} as TokenScope
  for (const field of TOKEN_FIELDS) {
    const raw = value[field]
    if (raw === undefined) {
      scope[field] = { sum: 0, reported: 0 }
      continue
    }
    if (!isRecord(raw)) return null
    const sum = readCount(raw, 'sum')
    if (sum === null) return null
    const reported = readCount(raw, 'reported')
    if (reported === null) return null
    scope[field] = { sum, reported }
  }
  return scope
}

function parseTokens(value: unknown): Metrics['tokens'] | null {
  if (value === undefined) return { reviews: zeroTokenScope(), explain: zeroTokenScope() }
  if (!isRecord(value)) return null
  const reviews = parseTokenScope(value.reviews)
  if (reviews === null) return null
  const explain = parseTokenScope(value.explain)
  if (explain === null) return null
  return { reviews, explain }
}

function parseTimeScope(value: unknown): { totalMs: number; measuredCalls: number } | null {
  if (value === undefined) return { totalMs: 0, measuredCalls: 0 }
  if (!isRecord(value)) return null
  const totalMs = readCount(value, 'totalMs')
  if (totalMs === null) return null
  const measuredCalls = readCount(value, 'measuredCalls')
  if (measuredCalls === null) return null
  return { totalMs, measuredCalls }
}

function parseTimeMs(value: unknown): Metrics['timeMs'] | null {
  if (value === undefined) {
    return { reviews: { totalMs: 0, measuredCalls: 0 }, explain: { totalMs: 0, measuredCalls: 0 } }
  }
  if (!isRecord(value)) return null
  const reviews = parseTimeScope(value.reviews)
  if (reviews === null) return null
  const explain = parseTimeScope(value.explain)
  if (explain === null) return null
  return { reviews, explain }
}

/** Build the all-zero version-1 document. */
export function emptyMetrics(): Metrics {
  return {
    version: 1,
    since: 0,
    updatedAt: 0,
    reviews: { jobs: 0, calls: 0, outcomes: zeroOutcomes(REVIEW_OUTCOMES) },
    explain: { cached: 0, calls: 0, outcomes: zeroOutcomes(EXPLAIN_OUTCOMES) },
    notes: { shown: 0, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 },
    tokens: { reviews: zeroTokenScope(), explain: zeroTokenScope() },
    timeMs: { reviews: { totalMs: 0, measuredCalls: 0 }, explain: { totalMs: 0, measuredCalls: 0 } },
  }
}

/**
 * Parse a stored metrics string. Every recognized present field must have the
 * exact shape and a non-negative integer value within the cap. Missing
 * recognized fields default to zero and unknown keys are ignored. Any invalid
 * input returns the empty version-1 document; this never throws.
 */
export function parseMetrics(raw: unknown): Metrics {
  if (typeof raw !== 'string' || raw.length > MAX_LOCAL_METRICS_CHARS) return emptyMetrics()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyMetrics()
  }
  if (!isRecord(parsed)) return emptyMetrics()
  if (parsed.version !== 1) return emptyMetrics()
  const since = readCount(parsed, 'since')
  if (since === null) return emptyMetrics()
  const updatedAt = readCount(parsed, 'updatedAt')
  if (updatedAt === null) return emptyMetrics()
  if (since === 0 ? updatedAt > 0 : updatedAt < since) return emptyMetrics()
  const reviews = parseReviews(parsed.reviews)
  if (reviews === null) return emptyMetrics()
  const explain = parseExplain(parsed.explain)
  if (explain === null) return emptyMetrics()
  const notes = parseNotes(parsed.notes)
  if (notes === null) return emptyMetrics()
  const tokens = parseTokens(parsed.tokens)
  if (tokens === null) return emptyMetrics()
  const timeMs = parseTimeMs(parsed.timeMs)
  if (timeMs === null) return emptyMetrics()
  return { version: 1, since, updatedAt, reviews, explain, notes, tokens, timeMs }
}

/**
 * Serialize a metrics document as compact JSON. Returns null when
 * stringification fails or the result exceeds the character cap.
 */
export function serializeMetrics(metrics: Metrics): string | null {
  let text: string
  try {
    const json = JSON.stringify(metrics)
    if (typeof json !== 'string') return null
    text = json
  } catch {
    return null
  }
  if (text.length > MAX_LOCAL_METRICS_CHARS) return null
  return text
}

function addCapped(value: number, increment: number): number {
  const sum = value + increment
  return sum >= MAX_METRIC_VALUE ? MAX_METRIC_VALUE : sum
}

function cloneTokenScope(scope: TokenScope): TokenScope {
  const copy = {} as TokenScope
  for (const field of TOKEN_FIELDS) copy[field] = { sum: scope[field].sum, reported: scope[field].reported }
  return copy
}

function cloneMetrics(metrics: Metrics): Metrics {
  return {
    version: 1,
    since: metrics.since,
    updatedAt: metrics.updatedAt,
    reviews: { jobs: metrics.reviews.jobs, calls: metrics.reviews.calls, outcomes: { ...metrics.reviews.outcomes } },
    explain: { cached: metrics.explain.cached, calls: metrics.explain.calls, outcomes: { ...metrics.explain.outcomes } },
    notes: { ...metrics.notes },
    tokens: { reviews: cloneTokenScope(metrics.tokens.reviews), explain: cloneTokenScope(metrics.tokens.explain) },
    timeMs: {
      reviews: { totalMs: metrics.timeMs.reviews.totalMs, measuredCalls: metrics.timeMs.reviews.measuredCalls },
      explain: { totalMs: metrics.timeMs.explain.totalMs, measuredCalls: metrics.timeMs.explain.measuredCalls },
    },
  }
}

function safeSerialize(metrics: Metrics): string | null {
  try {
    return serializeMetrics(metrics)
  } catch {
    return null
  }
}

function readWallClock(now: () => number): number | null {
  try {
    const value = now()
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_METRIC_VALUE) return null
    return Math.floor(value)
  } catch {
    return null
  }
}

function readMonotonic(monotonicNow: () => number): number | null {
  try {
    const value = monotonicNow()
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    return value
  } catch {
    return null
  }
}

const EMPTY_METRICS_BLOB = JSON.stringify(emptyMetrics())

/**
 * Create one accumulator over a stored metrics seed. All state comes from
 * parseMetrics(seed). Reads are pure; every recorded event updates timestamps
 * and reports the latest compact blob to onChange.
 */
export function createMetricsAccumulator(seed: string, options: MetricsAccumulatorOptions = {}): MetricsAccumulator {
  const now = options.now ?? Date.now
  const monotonicNow = options.monotonicNow ?? (() => performance.now())
  const onChange = options.onChange
  let state = parseMetrics(seed)
  let lastGoodBlob = safeSerialize(state) ?? EMPTY_METRICS_BLOB

  function commit(mutate: (draft: Metrics) => void): void {
    let draft: Metrics
    try {
      draft = cloneMetrics(state)
      mutate(draft)
    } catch {
      return
    }
    const reading = readWallClock(now)
    if (reading !== null) {
      if (draft.since === 0) draft.since = reading
      if (reading > draft.updatedAt) draft.updatedAt = reading
      if (draft.updatedAt < draft.since) draft.updatedAt = draft.since
    }
    const blob = safeSerialize(draft)
    if (blob === null) return
    state = draft
    lastGoodBlob = blob
    if (onChange !== undefined) {
      try {
        onChange(blob)
      } catch {
        // A listener failure never escapes the accumulator.
      }
    }
  }

  function createMeter(scope: CountedScope, startMs: number | null): CallMeter {
    let finished = false
    let sample: CallSample = { durationMs: 0, usage: {} }
    const lastValid: Partial<Record<TokenField, number>> = {}

    return {
      observe(chunk: unknown): void {
        if (finished) return
        try {
          if (chunk === null || typeof chunk !== 'object') return
          const record = chunk as Record<string, unknown>
          if (record.type !== 'usage') return
          const usage = record.usage
          if (usage === null || typeof usage !== 'object') return
          const usageRecord = usage as Record<string, unknown>
          for (const field of TOKEN_FIELDS) {
            const value = usageRecord[field]
            if (isMetricInteger(value)) {
              lastValid[field] = value
            }
          }
        } catch {
          // Any chunk value is accepted; a hostile getter never escapes.
        }
      },
      finish(): CallSample {
        if (finished) return sample
        finished = true
        let durationMs = 0
        const endMs = readMonotonic(monotonicNow)
        if (startMs !== null && endMs !== null) {
          const elapsed = endMs - startMs
          if (Number.isFinite(elapsed) && elapsed > 0) durationMs = Math.round(elapsed)
        }
        if (!Number.isFinite(durationMs) || durationMs < 0) durationMs = 0
        const usage: Partial<Record<TokenField, number>> = {}
        for (const field of TOKEN_FIELDS) {
          const value = lastValid[field]
          if (value !== undefined) usage[field] = value
        }
        sample = { durationMs, usage }
        commit((draft) => {
          const time = draft.timeMs[scope]
          time.totalMs = addCapped(time.totalMs, durationMs)
          time.measuredCalls = addCapped(time.measuredCalls, 1)
          for (const field of TOKEN_FIELDS) {
            const value = usage[field]
            if (value === undefined) continue
            const token = draft.tokens[scope][field]
            token.sum = addCapped(token.sum, value)
            token.reported = addCapped(token.reported, 1)
          }
        })
        return sample
      },
    }
  }

  return {
    snapshot(): Metrics {
      return cloneMetrics(state)
    },
    serialized(): string {
      const blob = safeSerialize(state)
      if (blob !== null) {
        lastGoodBlob = blob
        return blob
      }
      return lastGoodBlob
    },
    recordReviewJob(): void {
      commit((draft) => { draft.reviews.jobs = addCapped(draft.reviews.jobs, 1) })
    },
    beginReviewCall(): CallMeter {
      const startMs = readMonotonic(monotonicNow)
      commit((draft) => { draft.reviews.calls = addCapped(draft.reviews.calls, 1) })
      return createMeter('reviews', startMs)
    },
    recordReviewOutcome(status: string): void {
      const key: ReviewOutcome = typeof status === 'string' && (REVIEW_OUTCOMES as readonly string[]).includes(status)
        ? (status as ReviewOutcome)
        : 'other'
      commit((draft) => { draft.reviews.outcomes[key] = addCapped(draft.reviews.outcomes[key], 1) })
    },
    recordExplainCached(): void {
      commit((draft) => { draft.explain.cached = addCapped(draft.explain.cached, 1) })
    },
    beginExplainCall(): CallMeter {
      const startMs = readMonotonic(monotonicNow)
      commit((draft) => { draft.explain.calls = addCapped(draft.explain.calls, 1) })
      return createMeter('explain', startMs)
    },
    recordExplainOutcome(outcome: ExplainOutcome): void {
      if (typeof outcome !== 'string' || !(EXPLAIN_OUTCOMES as readonly string[]).includes(outcome)) return
      const key = outcome as ExplainOutcome
      commit((draft) => { draft.explain.outcomes[key] = addCapped(draft.explain.outcomes[key], 1) })
    },
    recordNoteShown(): void {
      commit((draft) => { draft.notes.shown = addCapped(draft.notes.shown, 1) })
    },
    recordReaction(resolution: 'thanks' | 'added_to_chat' | 'knew_it' | 'dismissed'): void {
      if (typeof resolution !== 'string' || !(NOTE_REACTION_KEYS as readonly string[]).includes(resolution)) return
      const key = resolution as (typeof NOTE_REACTION_KEYS)[number]
      commit((draft) => { draft.notes[key] = addCapped(draft.notes[key], 1) })
    },
    recordAutoClosed(): void {
      commit((draft) => { draft.notes.auto_closed = addCapped(draft.notes.auto_closed, 1) })
    },
  }
}
