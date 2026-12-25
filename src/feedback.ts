// Human feedback semantics for the reviewer card.
//
// This module is deliberately dependency-free and pure. It owns the one exact
// resolution vocabulary a human may apply to a stored finding, and the bounded
// per-session set of known finding fingerprints. A known fingerprint means the
// human already knew this class of finding, so the same or a similar finding is
// suppressed for the rest of that session instead of being shown again.

const FEEDBACK_RESOLUTION_VALUES = Object.freeze(['dismissed', 'added_to_chat', 'knew_it', 'thanks'] as const)

/** The closed vocabulary of resolution actions a human may apply. */
export type FeedbackResolution = (typeof FEEDBACK_RESOLUTION_VALUES)[number]

const USEFUL_RESOLUTION_VALUES = Object.freeze(['added_to_chat', 'thanks'] as const)

/** The resolutions that mean the finding was a useful new discovery. */
export type UsefulResolution = (typeof USEFUL_RESOLUTION_VALUES)[number]

/**
 * The exact resolution actions a human may apply. 'dismissed' and
 * 'added_to_chat' are the v0.3.x values; 'knew_it' and 'thanks' are the
 * v0.4.0 feedback values and are stored distinctly.
 */
export const FEEDBACK_RESOLUTIONS: readonly string[] = FEEDBACK_RESOLUTION_VALUES

/** Resolutions that mean the finding was a useful new discovery. */
export const USEFUL_RESOLUTIONS: readonly string[] = USEFUL_RESOLUTION_VALUES

/** The resolution that strengthens fingerprint suppression. */
export const SUPPRESSING_RESOLUTION = 'knew_it'

/** Small, documented cap on one session's known-fingerprint set. */
export const MAX_KNOWN_FINGERPRINTS = 32

/** Largest token set derived from one fingerprint before it is truncated. */
export const MAX_FINGERPRINT_TOKENS = 64

/** Minimum shared distinctive tokens before two fingerprints can be similar. */
export const MIN_SHARED_FINGERPRINT_TOKENS = 3

/** Share of the smaller token set that must overlap for a near-duplicate match. */
export const FINGERPRINT_CONTAINMENT = 0.8

/** Every token of one already-normalized fingerprint, before any cap. */
function rawTokens(key: unknown): string[] {
  if (typeof key !== 'string' || key === '') return []
  return key.split(' ').filter((token) => token !== '')
}

/** The bounded token set of one already-normalized fingerprint. */
export function fingerprintTokens(key: unknown): string[] {
  return rawTokens(key).slice(0, MAX_FINGERPRINT_TOKENS)
}

/**
 * Whether two fingerprints describe the same finding. An exact match always
 * counts. A near-duplicate counts when it keeps the distinctive terms of the
 * other one: at least the minimum number of shared DISTINCT tokens and a high
 * enough share of the smaller distinct-token set. Repeated words never inflate
 * the overlap, and an over-cap fingerprint is compared by exact text only, so a
 * difference past the token cap can never be treated as a match. A pure
 * paraphrase with different terms is deliberately not a match, so an unrelated
 * finding is never suppressed.
 */
export function fingerprintsMatch(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (left === '') return false
  if (left === right) return true
  const a = rawTokens(left)
  const b = rawTokens(right)
  // Two over-cap fingerprints match only on exact equality above, so a
  // difference beyond the cap is never hidden by truncation.
  if (a.length > MAX_FINGERPRINT_TOKENS || b.length > MAX_FINGERPRINT_TOKENS) return false
  const setA = new Set(a)
  const setB = new Set(b)
  const smaller = Math.min(setA.size, setB.size)
  if (smaller < MIN_SHARED_FINGERPRINT_TOKENS) return false
  let shared = 0
  for (const token of setA) if (setB.has(token)) shared += 1
  return shared / smaller >= FINGERPRINT_CONTAINMENT
}

/** Whether one value is exactly one of the four resolution actions. */
export function isFeedbackResolution(value: unknown): value is FeedbackResolution {
  return typeof value === 'string' && FEEDBACK_RESOLUTIONS.some((resolution) => resolution === value)
}

/** The bounded per-session fingerprint set returned by createFingerprintSet. */
export interface FingerprintSet {
  add(key: unknown): boolean
  has(key: unknown): boolean
  matches(key: unknown): boolean
  clear(): void
  readonly size: number
}

/**
 * Create a bounded, insertion-order fingerprint set. Re-adding an existing key
 * refreshes its recency; adding past the cap evicts the oldest key, so the set
 * can never grow without bound for a long session.
 *
 * @param limit - the cap; a missing or invalid value falls back to the default.
 * @returns an object with add, has, clear, and size.
 */
export function createFingerprintSet(limit: number = MAX_KNOWN_FINGERPRINTS): FingerprintSet {
  const cap = Number.isInteger(limit) && limit > 0 ? limit : MAX_KNOWN_FINGERPRINTS
  const keys = new Set<string>()
  return {
    add(key) {
      if (typeof key !== 'string' || key === '') return false
      if (keys.has(key)) keys.delete(key)
      keys.add(key)
      while (keys.size > cap) {
        const oldest = keys.keys().next().value
        if (oldest !== undefined) keys.delete(oldest)
      }
      return true
    },
    has(key) {
      return typeof key === 'string' && key !== '' && keys.has(key)
    },
    matches(key) {
      if (typeof key !== 'string' || key === '') return false
      for (const known of keys) {
        if (fingerprintsMatch(known, key)) return true
      }
      return false
    },
    clear() {
      keys.clear()
    },
    get size() {
      return keys.size
    },
  }
}

/** The closed vocabulary of dismiss reasons a human may attach to a card. */
export const DISMISS_REASONS = Object.freeze(['not_relevant', 'too_verbose', 'too_minor', 'incorrect', 'other'] as const)

/** One exact dismiss reason from the closed set. */
export type DismissReason = (typeof DISMISS_REASONS)[number]

/** Human-readable label for each dismiss reason, shown on the chip row. */
export const DISMISS_REASON_LABELS: Readonly<Record<DismissReason, string>> = Object.freeze({
  not_relevant: 'Not relevant to this change',
  too_verbose: 'Too long / too much detail',
  too_minor: 'Too minor to act on',
  incorrect: 'Points at the wrong place',
  other: 'Something else',
})

/** Whether one value is exactly one of the closed dismiss reasons. */
export function isDismissReason(value: unknown): value is DismissReason {
  return typeof value === 'string' && DISMISS_REASONS.some((reason) => reason === value)
}

/**
 * Deterministic unsigned 32-bit FNV-1a hash of a note id. The same id always
 * hashes to the same value, so chip sampling is stable across reloads and
 * never uses randomness or a counter.
 */
export function hashNoteId(id: string): number {
  let hash = 2166136261
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Whether the reason chips are sampled for this note: about one in five. */
export function shouldSampleChips(id: string): boolean {
  return hashNoteId(id) % 5 === 0
}

/** Dismissals of one reason needed before the engine proposes its rule. */
export const REPEAT_RULE_THRESHOLD = 3

/**
 * The exact rule sentence proposed for each repeatable dismiss reason. The
 * human may add the sentence to additionalInstructions or decline it; the
 * engine never writes config on its own. 'other' has no sentence, so a
 * free-form reason can never become a rule.
 */
export const RULE_SENTENCES: Readonly<Record<Exclude<DismissReason, 'other'>, string>> = Object.freeze({
  not_relevant: 'Skip findings that are not relevant to the current change.',
  too_verbose: 'Keep each note to one or two short sentences; omit background detail.',
  too_minor: 'Raise only findings that clear a strict importance bar; skip nitpicks and minor style issues.',
  incorrect: 'Verify each finding points at the correct source before raising it.',
})

/** Largest serialized durable topic-memory blob allowed in the settings row. */
export const MAX_TOPIC_MEMORY_CHARS = 8192

/** Largest number of durable acknowledged topics kept across sessions. */
export const MAX_DURABLE_TOPICS = 64

/** Largest token set stored for one durable acknowledged topic. */
export const MAX_TOPIC_TOKENS = 64

/** Largest number of durable exact-repeat seen hashes kept across sessions. */
export const MAX_DURABLE_SEEN = 128

/** One acknowledged topic fingerprint with its recency and match count. */
export interface TopicRecord {
  tokens: string[]
  addedAt: number
  lastMatchAt: number
  matches: number
}

/** One deterministic 8-character FNV-1a exact-repeat seen hash with its delivery time. */
export interface SeenRecord {
  h: string
  at: number
}

/** The versioned durable topic-memory blob stored in the settings row. */
export interface TopicMemoryBlob {
  version: 1
  topics: TopicRecord[]
  seen: SeenRecord[]
}

/** The public face of one durable topic-memory store. */
interface DurableTopicMemory {
  addTopic(key: string, now: number): void
  recordSeen(key: string, now: number): void
  matchesTopic(key: string, now: number): boolean
  hasSeen(key: string): boolean
  serialize(): string
  reset(): void
  readonly topicCount: number
  readonly seenCount: number
}

/** An empty version-1 durable topic-memory blob. */
export function emptyTopicMemory(): TopicMemoryBlob {
  return { version: 1, topics: [], seen: [] }
}

/** The 8-character lowercase hex deterministic FNV-1a seen hash of one normalized key. */
export function seenHash(key: string): string {
  return hashNoteId(key).toString(16).padStart(8, '0')
}

const SEEN_HASH_PATTERN = /^[0-9a-f]{8}$/

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** One validated topic entry, or null when the entry is malformed. */
function validTopic(value: unknown): TopicRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.tokens) || record.tokens.length > MAX_TOPIC_TOKENS) return null
  if (!record.tokens.every((token): token is string => typeof token === 'string')) return null
  if (!finiteNumber(record.addedAt) || !finiteNumber(record.lastMatchAt)) return null
  const matches = finiteNumber(record.matches) && record.matches > 0
    ? Math.min(Math.floor(record.matches), Number.MAX_SAFE_INTEGER)
    : 0
  return { tokens: [...record.tokens], addedAt: record.addedAt, lastMatchAt: record.lastMatchAt, matches }
}

/** One validated seen entry, or null when the entry is malformed. */
function validSeen(value: unknown): SeenRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.h !== 'string' || !SEEN_HASH_PATTERN.test(record.h)) return null
  if (!finiteNumber(record.at)) return null
  return { h: record.h, at: record.at }
}

/** The index of the least-recent entry; the earliest position wins on a tie. */
function oldestIndex<T>(items: readonly T[], time: (item: T) => number): number {
  let oldest = 0
  for (let i = 1; i < items.length; i += 1) {
    if (time(items[i]) < time(items[oldest])) oldest = i
  }
  return oldest
}

/** Keep at most `limit` entries, preferring the newest time and original order. */
function newest<T>(items: readonly T[], time: (item: T) => number, limit: number): T[] {
  if (items.length <= limit) return items.slice()
  const ranked = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => time(b.item) - time(a.item) || b.index - a.index)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
  return ranked.map((entry) => entry.item)
}

/**
 * Bound a blob by the entry caps and the serialized character cap. Entry caps
 * keep the newest topics by lastMatchAt and the newest seen hashes by at.
 * Over the character cap, the oldest seen entry is evicted first and the
 * oldest topic second, until the serialized text fits in 8192 characters.
 */
function fitTopicMemory(blob: TopicMemoryBlob): TopicMemoryBlob {
  const rawTopics = Array.isArray(blob.topics) ? blob.topics : []
  const rawSeen = Array.isArray(blob.seen) ? blob.seen : []
  const topics: TopicRecord[] = []
  for (const entry of rawTopics) {
    const topic = validTopic(entry)
    if (topic !== null) topics.push(topic)
  }
  const seen: SeenRecord[] = []
  for (const entry of rawSeen) {
    const record = validSeen(entry)
    if (record !== null) seen.push(record)
  }
  const keptTopics = newest(topics, (topic) => topic.lastMatchAt, MAX_DURABLE_TOPICS)
  const keptSeen = newest(seen, (record) => record.at, MAX_DURABLE_SEEN)
  let text = JSON.stringify({ version: 1, topics: keptTopics, seen: keptSeen })
  while (text.length > MAX_TOPIC_MEMORY_CHARS) {
    if (keptSeen.length > 0) {
      keptSeen.splice(oldestIndex(keptSeen, (record) => record.at), 1)
    } else if (keptTopics.length > 0) {
      keptTopics.splice(oldestIndex(keptTopics, (topic) => topic.lastMatchAt), 1)
    } else {
      break
    }
    text = JSON.stringify({ version: 1, topics: keptTopics, seen: keptSeen })
  }
  return { version: 1, topics: keptTopics, seen: keptSeen }
}

/**
 * Parse one raw settings-row topic-memory string. A missing, empty, non-JSON,
 * wrong-version, oversize, or wrongly shaped value resets the WHOLE blob to
 * empty. Within a valid version-1 blob, malformed entries are dropped and
 * valid entries are kept.
 */
export function parseTopicMemory(raw: unknown): TopicMemoryBlob {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_TOPIC_MEMORY_CHARS) return emptyTopicMemory()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyTopicMemory()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyTopicMemory()
  const record = parsed as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.topics) || !Array.isArray(record.seen)) {
    return emptyTopicMemory()
  }
  const topics: TopicRecord[] = []
  for (const entry of record.topics) {
    const topic = validTopic(entry)
    if (topic !== null) topics.push(topic)
  }
  const seen: SeenRecord[] = []
  for (const entry of record.seen) {
    const entryRecord = validSeen(entry)
    if (entryRecord !== null) seen.push(entryRecord)
  }
  return fitTopicMemory({ version: 1, topics, seen })
}

/** Serialize one blob after enforcing the entry caps and the 8192-character cap. */
export function serializeTopicMemory(blob: TopicMemoryBlob): string {
  return JSON.stringify(fitTopicMemory(blob))
}

function sameTokens(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/**
 * Create one engine-wide durable topic-memory store from a raw settings-row
 * blob. Topics match with fingerprintsMatch over stored tokens; seen keys
 * match by exact hash equality only.
 */
export function createDurableTopicMemory(raw: unknown): DurableTopicMemory {
  const blob = parseTopicMemory(raw)
  return {
    addTopic(key, now) {
      const tokens = fingerprintTokens(key)
      if (tokens.length === 0 || rawTokens(key).length > MAX_TOPIC_TOKENS) return
      const existing = blob.topics.find((topic) => sameTokens(topic.tokens, tokens))
      if (existing !== undefined) {
        existing.lastMatchAt = now
        return
      }
      blob.topics.push({ tokens, addedAt: now, lastMatchAt: now, matches: 0 })
      while (blob.topics.length > MAX_DURABLE_TOPICS) {
        blob.topics.splice(oldestIndex(blob.topics, (topic) => topic.lastMatchAt), 1)
      }
    },
    recordSeen(key, now) {
      if (typeof key !== 'string' || key === '') return
      const h = seenHash(key)
      const existing = blob.seen.find((entry) => entry.h === h)
      if (existing !== undefined) {
        existing.at = now
        return
      }
      blob.seen.push({ h, at: now })
      while (blob.seen.length > MAX_DURABLE_SEEN) {
        blob.seen.splice(oldestIndex(blob.seen, (entry) => entry.at), 1)
      }
    },
    matchesTopic(key, now) {
      if (typeof key !== 'string' || key === '') return false
      for (const topic of blob.topics) {
        if (!fingerprintsMatch(topic.tokens.join(' '), key)) continue
        topic.lastMatchAt = now
        topic.matches = Math.min(topic.matches + 1, Number.MAX_SAFE_INTEGER)
        return true
      }
      return false
    },
    hasSeen(key) {
      if (typeof key !== 'string' || key === '') return false
      const h = seenHash(key)
      return blob.seen.some((entry) => entry.h === h)
    },
    serialize() {
      const fitted = fitTopicMemory(blob)
      blob.topics = fitted.topics
      blob.seen = fitted.seen
      return JSON.stringify(fitted)
    },
    reset() {
      const fresh = emptyTopicMemory()
      blob.topics = fresh.topics
      blob.seen = fresh.seen
    },
    get topicCount() {
      return blob.topics.length
    },
    get seenCount() {
      return blob.seen.length
    },
  }
}
