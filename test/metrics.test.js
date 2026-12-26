import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_LOCAL_METRICS_CHARS,
  MAX_METRIC_VALUE,
  REVIEW_OUTCOMES,
  EXPLAIN_OUTCOMES,
  TOKEN_FIELDS,
  emptyMetrics,
  parseMetrics,
  serializeMetrics,
  createMetricsAccumulator,
} from '../lib/metrics.js'

const REVIEW_OUTCOME_NAMES = [
  'noted', 'silent', 'empty', 'unparsed', 'filtered', 'duplicate',
  'suppressed', 'budget', 'unroutable', 'error', 'aborted', 'halted',
  'queue_full', 'disposed', 'dropped', 'other',
]
const EXPLAIN_OUTCOME_NAMES = ['ok', 'timeout', 'unparsable', 'failed']
const TOKEN_FIELD_NAMES = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens',
  'cacheWriteTokens', 'reasoningTokens',
]

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function sampleDocument() {
  const doc = emptyMetrics()
  doc.since = 1700000000000
  doc.updatedAt = 1700000009000
  doc.reviews.jobs = 7
  doc.reviews.calls = 9
  for (const [index, key] of REVIEW_OUTCOMES.entries()) doc.reviews.outcomes[key] = index + 1
  doc.explain.cached = 4
  doc.explain.calls = 6
  for (const [index, key] of EXPLAIN_OUTCOMES.entries()) doc.explain.outcomes[key] = index + 2
  doc.notes.shown = 11
  doc.notes.thanks = 2
  doc.notes.added_to_chat = 1
  doc.notes.knew_it = 3
  doc.notes.dismissed = 4
  doc.notes.auto_closed = 5
  for (const [scopeIndex, scope] of ['reviews', 'explain'].entries()) {
    for (const [fieldIndex, field] of TOKEN_FIELDS.entries()) {
      doc.tokens[scope][field] = { sum: (scopeIndex + 1) * 100 + fieldIndex, reported: scopeIndex + fieldIndex + 1 }
    }
    doc.timeMs[scope] = { totalMs: 1234 * (scopeIndex + 1), measuredCalls: 3 + scopeIndex }
  }
  return doc
}

function saturatedDocument() {
  const doc = emptyMetrics()
  doc.since = MAX_METRIC_VALUE
  doc.updatedAt = MAX_METRIC_VALUE
  doc.reviews.jobs = MAX_METRIC_VALUE
  doc.reviews.calls = MAX_METRIC_VALUE
  for (const key of REVIEW_OUTCOMES) doc.reviews.outcomes[key] = MAX_METRIC_VALUE
  doc.explain.cached = MAX_METRIC_VALUE
  doc.explain.calls = MAX_METRIC_VALUE
  for (const key of EXPLAIN_OUTCOMES) doc.explain.outcomes[key] = MAX_METRIC_VALUE
  for (const key of Object.keys(doc.notes)) doc.notes[key] = MAX_METRIC_VALUE
  for (const scope of ['reviews', 'explain']) {
    for (const field of TOKEN_FIELDS) doc.tokens[scope][field] = { sum: MAX_METRIC_VALUE, reported: MAX_METRIC_VALUE }
    doc.timeMs[scope] = { totalMs: MAX_METRIC_VALUE, measuredCalls: MAX_METRIC_VALUE }
  }
  return doc
}

function assertInvalid(input, label) {
  let result
  assert.doesNotThrow(() => { result = parseMetrics(input) }, label)
  assert.deepEqual(result, emptyMetrics(), label)
}

test('emptyMetrics has the complete version-1 schema with every counter at zero', () => {
  assert.equal(MAX_LOCAL_METRICS_CHARS, 4096)
  assert.equal(MAX_METRIC_VALUE, 999999999999999)
  assert.deepEqual([...REVIEW_OUTCOMES], REVIEW_OUTCOME_NAMES)
  assert.equal(REVIEW_OUTCOMES.length, 16)
  assert.deepEqual([...EXPLAIN_OUTCOMES], EXPLAIN_OUTCOME_NAMES)
  assert.deepEqual([...TOKEN_FIELDS], TOKEN_FIELD_NAMES)

  const doc = emptyMetrics()
  assert.equal(doc.version, 1)
  assert.equal(doc.since, 0)
  assert.equal(doc.updatedAt, 0)
  assert.deepEqual(Object.keys(doc), ['version', 'since', 'updatedAt', 'reviews', 'explain', 'notes', 'tokens', 'timeMs'])
  assert.deepEqual(Object.keys(doc.reviews), ['jobs', 'calls', 'outcomes'])
  assert.deepEqual(Object.keys(doc.reviews.outcomes), REVIEW_OUTCOME_NAMES)
  assert.equal(doc.reviews.jobs, 0)
  assert.equal(doc.reviews.calls, 0)
  for (const value of Object.values(doc.reviews.outcomes)) assert.equal(value, 0)
  assert.deepEqual(Object.keys(doc.explain), ['cached', 'calls', 'outcomes'])
  assert.deepEqual(Object.keys(doc.explain.outcomes), EXPLAIN_OUTCOME_NAMES)
  assert.equal(doc.explain.cached, 0)
  assert.equal(doc.explain.calls, 0)
  for (const value of Object.values(doc.explain.outcomes)) assert.equal(value, 0)
  assert.deepEqual(doc.notes, { shown: 0, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 })
  assert.deepEqual(Object.keys(doc.tokens), ['reviews', 'explain'])
  for (const scope of ['reviews', 'explain']) {
    assert.deepEqual(Object.keys(doc.tokens[scope]), TOKEN_FIELD_NAMES)
    for (const field of TOKEN_FIELDS) assert.deepEqual(doc.tokens[scope][field], { sum: 0, reported: 0 })
    assert.deepEqual(doc.timeMs[scope], { totalMs: 0, measuredCalls: 0 })
  }
  assert.deepEqual(Object.keys(doc.timeMs), ['reviews', 'explain'])
  assert.notEqual(emptyMetrics(), emptyMetrics())
  assert.notEqual(emptyMetrics().reviews.outcomes, emptyMetrics().reviews.outcomes)
})

test('a complete document round-trips and missing or unknown fields are normalized', () => {
  const doc = sampleDocument()
  const json = JSON.stringify(doc)
  const parsed = parseMetrics(json)
  assert.deepEqual(parsed, doc)
  assert.equal(serializeMetrics(parsed), json)
  assert.deepEqual(parseMetrics(serializeMetrics(parsed)), doc)

  assert.deepEqual(parseMetrics('{"version":1}'), emptyMetrics())

  const partial = parseMetrics('{"version":1,"reviews":{"jobs":2},"notes":{"shown":1},"tokens":{"reviews":{"inputTokens":{"sum":5}}}}')
  const expectedPartial = emptyMetrics()
  expectedPartial.reviews.jobs = 2
  expectedPartial.notes.shown = 1
  expectedPartial.tokens.reviews.inputTokens.sum = 5
  assert.deepEqual(partial, expectedPartial)

  const withExtras = JSON.stringify({
    version: 1,
    since: 0,
    updatedAt: 0,
    extraRoot: 'ignored',
    reviews: {
      jobs: 2,
      calls: 1,
      mystery: 9,
      outcomes: { noted: 1, futureOutcome: 4 },
    },
    explain: { cached: 1, futureExplain: 2, outcomes: { ok: 1, unknownOutcome: 2 } },
    notes: { shown: 1, futureNote: 3 },
    tokens: {
      reviews: { inputTokens: { sum: 5, reported: 1, extraTokenKey: true } },
      explain: {},
      extraScope: {},
    },
    timeMs: { reviews: { totalMs: 10, measuredCalls: 1, extraTimeKey: 1 } },
    futureSection: { anything: true },
  })
  const stripped = parseMetrics(withExtras)
  const expectedStripped = emptyMetrics()
  expectedStripped.reviews.jobs = 2
  expectedStripped.reviews.calls = 1
  expectedStripped.reviews.outcomes.noted = 1
  expectedStripped.explain.cached = 1
  expectedStripped.explain.outcomes.ok = 1
  expectedStripped.notes.shown = 1
  expectedStripped.tokens.reviews.inputTokens = { sum: 5, reported: 1 }
  expectedStripped.timeMs.reviews = { totalMs: 10, measuredCalls: 1 }
  assert.deepEqual(stripped, expectedStripped)
  const cleanBlob = serializeMetrics(stripped)
  for (const unknown of ['extraRoot', 'mystery', 'futureOutcome', 'futureExplain', 'unknownOutcome', 'futureNote', 'extraTokenKey', 'extraScope', 'extraTimeKey', 'futureSection']) {
    assert.equal(cleanBlob.includes(unknown), false, 'unknown key survives: ' + unknown)
  }
  assert.deepEqual(JSON.parse(cleanBlob), expectedStripped)

  const worst = saturatedDocument()
  const worstJson = JSON.stringify(worst)
  const worstParsed = parseMetrics(worstJson)
  assert.deepEqual(worstParsed, worst)
  const worstBlob = serializeMetrics(worstParsed)
  assert.equal(typeof worstBlob, 'string')
  assert.ok(worstBlob.length <= 4096, 'worst-case blob is ' + worstBlob.length + ' chars')
  assert.deepEqual(parseMetrics(worstBlob), worst)
})

test('every invalid input class returns the empty version-1 document without throwing', () => {
  const empty = emptyMetrics()
  const doc = sampleDocument()

  const wrongVersion = clone(doc)
  wrongVersion.version = 2
  assertInvalid(JSON.stringify(wrongVersion), 'version 2')
  const missingVersion = clone(doc)
  delete missingVersion.version
  assertInvalid(JSON.stringify(missingVersion), 'missing version')

  assertInvalid('{"version":1', 'malformed json')
  assertInvalid('', 'empty string')
  assertInvalid(' '.repeat(MAX_LOCAL_METRICS_CHARS + 1) + '{"version":1}', 'over-cap whitespace string')
  const padded = clone(doc)
  padded.pad = 'x'.repeat(MAX_LOCAL_METRICS_CHARS)
  assertInvalid(JSON.stringify(padded), 'over-cap total string')

  assertInvalid(null, 'null raw input')
  assertInvalid(undefined, 'undefined raw input')
  assertInvalid(42, 'number raw input')
  assertInvalid([], 'array raw input')
  assertInvalid({ version: 1 }, 'object raw input')
  assertInvalid('null', 'null root')
  assertInvalid('[]', 'array root')
  assertInvalid('42', 'number root')
  assertInvalid('"text"', 'string root')

  const wrongType = clone(doc)
  wrongType.reviews.jobs = '3'
  assertInvalid(JSON.stringify(wrongType), 'string counter')
  const boolCounter = clone(doc)
  boolCounter.notes.shown = true
  assertInvalid(JSON.stringify(boolCounter), 'boolean counter')
  const nullCounter = clone(doc)
  nullCounter.explain.cached = null
  assertInvalid(JSON.stringify(nullCounter), 'null counter')
  const stringSince = clone(doc)
  stringSince.since = '0'
  assertInvalid(JSON.stringify(stringSince), 'string timestamp')
  const objectUpdatedAt = clone(doc)
  objectUpdatedAt.updatedAt = {}
  assertInvalid(JSON.stringify(objectUpdatedAt), 'object timestamp')

  const negativeJobs = clone(doc)
  negativeJobs.reviews.jobs = -1
  assertInvalid(JSON.stringify(negativeJobs), 'negative job counter')
  const negativeNotes = clone(doc)
  negativeNotes.notes.thanks = -1
  assertInvalid(JSON.stringify(negativeNotes), 'negative note counter')
  const negativeToken = clone(doc)
  negativeToken.tokens.reviews.inputTokens.sum = -1
  assertInvalid(JSON.stringify(negativeToken), 'negative token sum')
  const negativeMs = clone(doc)
  negativeMs.timeMs.explain.totalMs = -1
  assertInvalid(JSON.stringify(negativeMs), 'negative milliseconds')

  const fractionalCalls = clone(doc)
  fractionalCalls.reviews.calls = 1.5
  assertInvalid(JSON.stringify(fractionalCalls), 'fractional call counter')
  const fractionalReported = clone(doc)
  fractionalReported.tokens.reviews.outputTokens.reported = 0.5
  assertInvalid(JSON.stringify(fractionalReported), 'fractional reported counter')
  const fractionalSince = clone(doc)
  fractionalSince.since = 10.5
  assertInvalid(JSON.stringify(fractionalSince), 'fractional timestamp')

  const nanSince = clone(doc)
  nanSince.since = NaN
  assertInvalid(JSON.stringify(nanSince), 'NaN timestamp becomes null')
  const infinitySince = clone(doc)
  infinitySince.since = Infinity
  assertInvalid(JSON.stringify(infinitySince), 'Infinity timestamp becomes null')
  assertInvalid('{"version":1,"notes":{"shown":1e400}}', 'JSON Infinity literal')
  assertInvalid('{"version":1,"since":NaN}', 'JSON NaN literal')

  const overCapJobs = clone(doc)
  overCapJobs.reviews.jobs = MAX_METRIC_VALUE + 1
  assertInvalid(JSON.stringify(overCapJobs), 'over-cap job counter')
  const overCapToken = clone(doc)
  overCapToken.tokens.reviews.totalTokens.sum = MAX_METRIC_VALUE + 1
  assertInvalid(JSON.stringify(overCapToken), 'over-cap token sum')
  const overCapMs = clone(doc)
  overCapMs.timeMs.reviews.totalMs = MAX_METRIC_VALUE + 1
  assertInvalid(JSON.stringify(overCapMs), 'over-cap milliseconds')
  const overCapSince = clone(doc)
  overCapSince.since = MAX_METRIC_VALUE + 1
  overCapSince.updatedAt = MAX_METRIC_VALUE + 1
  assertInvalid(JSON.stringify(overCapSince), 'over-cap timestamp')

  const sinceZero = clone(doc)
  sinceZero.since = 0
  sinceZero.updatedAt = 5
  assertInvalid(JSON.stringify(sinceZero), 'since 0 with updatedAt > 0')
  const beforeSince = clone(doc)
  beforeSince.since = 10
  beforeSince.updatedAt = 5
  assertInvalid(JSON.stringify(beforeSince), 'updatedAt before since')
  const zeroUpdatedAt = clone(doc)
  zeroUpdatedAt.since = 10
  zeroUpdatedAt.updatedAt = 0
  assertInvalid(JSON.stringify(zeroUpdatedAt), 'updatedAt 0 with since > 0')

  const arrayReviews = clone(doc)
  arrayReviews.reviews = []
  assertInvalid(JSON.stringify(arrayReviews), 'array reviews section')
  const nullReviews = clone(doc)
  nullReviews.reviews = null
  assertInvalid(JSON.stringify(nullReviews), 'null reviews section')
  const stringReviews = clone(doc)
  stringReviews.reviews = 'x'
  assertInvalid(JSON.stringify(stringReviews), 'string reviews section')
  const arrayOutcomes = clone(doc)
  arrayOutcomes.reviews.outcomes = []
  assertInvalid(JSON.stringify(arrayOutcomes), 'array review outcomes')
  const nullOutcomes = clone(doc)
  nullOutcomes.reviews.outcomes = null
  assertInvalid(JSON.stringify(nullOutcomes), 'null review outcomes')
  const stringOutcome = clone(doc)
  stringOutcome.reviews.outcomes.noted = '1'
  assertInvalid(JSON.stringify(stringOutcome), 'string review outcome')
  const numberExplain = clone(doc)
  numberExplain.explain = 1
  assertInvalid(JSON.stringify(numberExplain), 'number explain section')
  const numberExplainOutcomes = clone(doc)
  numberExplainOutcomes.explain.outcomes = 0
  assertInvalid(JSON.stringify(numberExplainOutcomes), 'number explain outcomes')
  const nullNotes = clone(doc)
  nullNotes.notes = null
  assertInvalid(JSON.stringify(nullNotes), 'null notes section')
  const arrayNotes = clone(doc)
  arrayNotes.notes = []
  assertInvalid(JSON.stringify(arrayNotes), 'array notes section')

  const arrayTokens = clone(doc)
  arrayTokens.tokens = []
  assertInvalid(JSON.stringify(arrayTokens), 'array tokens section')
  const nullTokens = clone(doc)
  nullTokens.tokens = null
  assertInvalid(JSON.stringify(nullTokens), 'null tokens section')
  const stringTokenScope = clone(doc)
  stringTokenScope.tokens.reviews = 'x'
  assertInvalid(JSON.stringify(stringTokenScope), 'string token scope')
  const numberTokenField = clone(doc)
  numberTokenField.tokens.reviews.inputTokens = 9
  assertInvalid(JSON.stringify(numberTokenField), 'number token field')
  const nullTokenField = clone(doc)
  nullTokenField.tokens.reviews.inputTokens = null
  assertInvalid(JSON.stringify(nullTokenField), 'null token field')
  const stringTokenCount = clone(doc)
  stringTokenCount.tokens.reviews.inputTokens = { sum: 1, reported: '1' }
  assertInvalid(JSON.stringify(stringTokenCount), 'string token reported count')
  const arrayTokensScope = clone(doc)
  arrayTokensScope.tokens.explain = []
  assertInvalid(JSON.stringify(arrayTokensScope), 'array explain token scope')

  const nullTimeMs = clone(doc)
  nullTimeMs.timeMs = null
  assertInvalid(JSON.stringify(nullTimeMs), 'null timeMs section')
  const arrayTimeMsScope = clone(doc)
  arrayTimeMsScope.timeMs.reviews = []
  assertInvalid(JSON.stringify(arrayTimeMsScope), 'array timeMs scope')
  const stringMeasured = clone(doc)
  stringMeasured.timeMs.reviews = { totalMs: 1, measuredCalls: '1' }
  assertInvalid(JSON.stringify(stringMeasured), 'string measuredCalls')

  const validReviewsInvalidNotes = sampleDocument()
  validReviewsInvalidNotes.notes.shown = -5
  assertInvalid(JSON.stringify(validReviewsInvalidNotes), 'valid section next to invalid notes is not salvaged')
  const validTokensInvalidTime = sampleDocument()
  validTokensInvalidTime.timeMs.explain = []
  assertInvalid(JSON.stringify(validTokensInvalidTime), 'valid tokens next to invalid timeMs is not salvaged')
  const validExplainInvalidReviews = sampleDocument()
  validExplainInvalidReviews.reviews.outcomes.noted = -2
  assertInvalid(JSON.stringify(validExplainInvalidReviews), 'valid explain next to invalid reviews is not salvaged')
})

test('addition saturates at the cap for counts, token sums and milliseconds', () => {
  const seed = emptyMetrics()
  seed.since = 10
  seed.updatedAt = 10
  seed.reviews.jobs = MAX_METRIC_VALUE - 1
  seed.reviews.calls = MAX_METRIC_VALUE
  seed.reviews.outcomes.noted = MAX_METRIC_VALUE
  seed.notes.shown = MAX_METRIC_VALUE
  seed.notes.thanks = MAX_METRIC_VALUE
  seed.explain.calls = MAX_METRIC_VALUE
  seed.tokens.reviews.inputTokens = { sum: MAX_METRIC_VALUE - 3, reported: MAX_METRIC_VALUE }
  seed.timeMs.reviews = { totalMs: MAX_METRIC_VALUE - 4, measuredCalls: MAX_METRIC_VALUE }
  seed.timeMs.explain = { totalMs: MAX_METRIC_VALUE - 6, measuredCalls: MAX_METRIC_VALUE }
  let mono = 1000
  const acc = createMetricsAccumulator(JSON.stringify(seed), { now: () => 50, monotonicNow: () => mono })

  acc.recordReviewJob()
  acc.recordReviewJob()
  acc.recordReviewOutcome('noted')
  acc.recordNoteShown()
  acc.recordReaction('thanks')

  const reviewMeter = acc.beginReviewCall()
  reviewMeter.observe({ type: 'usage', usage: { inputTokens: MAX_METRIC_VALUE } })
  mono = 1100
  reviewMeter.finish()

  const explainMeter = acc.beginExplainCall()
  mono = 1150
  explainMeter.finish()

  const snap = acc.snapshot()
  assert.equal(snap.reviews.jobs, MAX_METRIC_VALUE)
  assert.equal(snap.reviews.calls, MAX_METRIC_VALUE)
  assert.equal(snap.reviews.outcomes.noted, MAX_METRIC_VALUE)
  assert.equal(snap.notes.shown, MAX_METRIC_VALUE)
  assert.equal(snap.notes.thanks, MAX_METRIC_VALUE)
  assert.equal(snap.explain.calls, MAX_METRIC_VALUE)
  assert.deepEqual(snap.tokens.reviews.inputTokens, { sum: MAX_METRIC_VALUE, reported: MAX_METRIC_VALUE })
  assert.deepEqual(snap.timeMs.reviews, { totalMs: MAX_METRIC_VALUE, measuredCalls: MAX_METRIC_VALUE })
  assert.deepEqual(snap.timeMs.explain, { totalMs: MAX_METRIC_VALUE, measuredCalls: MAX_METRIC_VALUE })
  assert.ok(snap.reviews.jobs <= MAX_METRIC_VALUE)
  assert.ok(snap.tokens.reviews.inputTokens.sum <= MAX_METRIC_VALUE)
  assert.equal(acc.serialized().includes('1000000000000000'), false)
})

test('serializeMetrics returns null over the character cap or on stringify failure', () => {
  const worst = saturatedDocument()
  const worstBlob = serializeMetrics(worst)
  assert.equal(typeof worstBlob, 'string')
  assert.ok(worstBlob.length <= MAX_LOCAL_METRICS_CHARS)
  assert.equal(worstBlob, JSON.stringify(worst))

  const oversized = parseMetrics(JSON.stringify(emptyMetrics()))
  oversized.notes.thanks = 'x'.repeat(MAX_LOCAL_METRICS_CHARS + 100)
  assert.equal(serializeMetrics(oversized), null)

  const bigintDoc = parseMetrics(JSON.stringify(emptyMetrics()))
  bigintDoc.since = 1n
  assert.equal(serializeMetrics(bigintDoc), null)

  const cyclic = emptyMetrics()
  cyclic.self = cyclic
  assert.equal(serializeMetrics(cyclic), null)
})

test('call starts increment only their own call counter and set timestamps', () => {
  let wall = 1700000000000
  const blobs = []
  const acc = createMetricsAccumulator('', {
    now: () => wall,
    monotonicNow: () => 0,
    onChange: (blob) => blobs.push(blob),
  })

  const pristine = emptyMetrics()
  assert.deepEqual(acc.snapshot(), pristine)
  assert.equal(acc.serialized(), JSON.stringify(pristine))
  assert.equal(blobs.length, 0)

  const reviewMeter = acc.beginReviewCall()
  const afterReview = emptyMetrics()
  afterReview.since = wall
  afterReview.updatedAt = wall
  afterReview.reviews.calls = 1
  assert.deepEqual(acc.snapshot(), afterReview)
  assert.equal(blobs.length, 1)
  assert.equal(blobs[0], JSON.stringify(afterReview))
  assert.equal(acc.serialized(), blobs[0])
  assert.equal(blobs.length, 1)

  wall = 1700000005000
  const explainMeter = acc.beginExplainCall()
  const afterExplain = clone(afterReview)
  afterExplain.updatedAt = wall
  afterExplain.explain.calls = 1
  assert.deepEqual(acc.snapshot(), afterExplain)
  assert.equal(blobs.length, 2)
  assert.equal(blobs[1], JSON.stringify(afterExplain))

  wall = 1700000010000
  acc.recordNoteShown()
  const afterNote = clone(afterExplain)
  afterNote.updatedAt = wall
  afterNote.notes.shown = 1
  assert.deepEqual(acc.snapshot(), afterNote)
  assert.equal(blobs.length, 3)
  assert.equal(blobs[2], JSON.stringify(afterNote))

  wall = 1700000007000
  acc.recordReaction('thanks')
  const afterReaction = clone(afterNote)
  afterReaction.notes.thanks = 1
  assert.deepEqual(acc.snapshot(), afterReaction)
  assert.equal(blobs.length, 4)
  assert.equal(acc.snapshot().since, 1700000000000)
  assert.equal(acc.snapshot().updatedAt, 1700000010000)

  reviewMeter.finish()
  explainMeter.finish()
  const finished = acc.snapshot()
  assert.equal(finished.reviews.calls, 1)
  assert.equal(finished.explain.calls, 1)
  assert.equal(finished.timeMs.reviews.measuredCalls, 1)
  assert.equal(finished.timeMs.explain.measuredCalls, 1)
  assert.equal(blobs.length, 6)
})

test('one call keeps the last valid usage value per field and ignores invalid fields', () => {
  let mono = 1000
  const acc = createMetricsAccumulator('', { now: () => 5000, monotonicNow: () => mono })
  const meter = acc.beginReviewCall()
  meter.observe({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 20, cacheReadTokens: 0, cacheWriteTokens: null, reasoningTokens: undefined } })
  meter.observe({ type: 'usage', usage: { inputTokens: 15, outputTokens: 3, cacheWriteTokens: 7 } })
  mono = 1250
  const sample = meter.finish()
  assert.deepEqual(sample, {
    durationMs: 250,
    usage: { inputTokens: 15, outputTokens: 3, totalTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 7 },
  })
  assert.equal('reasoningTokens' in sample.usage, false)
  const snap = acc.snapshot()
  assert.deepEqual(snap.tokens.reviews.inputTokens, { sum: 15, reported: 1 })
  assert.deepEqual(snap.tokens.reviews.outputTokens, { sum: 3, reported: 1 })
  assert.deepEqual(snap.tokens.reviews.totalTokens, { sum: 20, reported: 1 })
  assert.deepEqual(snap.tokens.reviews.cacheReadTokens, { sum: 0, reported: 1 })
  assert.deepEqual(snap.tokens.reviews.cacheWriteTokens, { sum: 7, reported: 1 })
  assert.deepEqual(snap.tokens.reviews.reasoningTokens, { sum: 0, reported: 0 })
  assert.deepEqual(snap.timeMs.reviews, { totalMs: 250, measuredCalls: 1 })
  assert.deepEqual(snap.tokens.explain.inputTokens, { sum: 0, reported: 0 })

  let explainMono = 0
  const explainAcc = createMetricsAccumulator('', { now: () => 1, monotonicNow: () => explainMono })
  const explainMeter = explainAcc.beginExplainCall()
  explainMono = 10
  explainMeter.observe({ type: 'usage', usage: { outputTokens: 2 } })
  explainMeter.finish()
  assert.deepEqual(explainAcc.snapshot().tokens.explain.outputTokens, { sum: 2, reported: 1 })
  assert.deepEqual(explainAcc.snapshot().tokens.reviews.outputTokens, { sum: 0, reported: 0 })
  assert.deepEqual(explainAcc.snapshot().timeMs.explain, { totalMs: 10, measuredCalls: 1 })
  assert.deepEqual(explainAcc.snapshot().timeMs.reviews, { totalMs: 0, measuredCalls: 0 })

  let invalidMono = 0
  const invalidAcc = createMetricsAccumulator('', { now: () => 100, monotonicNow: () => invalidMono })
  const invalidMeter = invalidAcc.beginReviewCall()
  invalidMeter.observe({ type: 'usage', usage: { inputTokens: 5, outputTokens: 4 } })
  invalidMeter.observe({ type: 'usage', usage: { inputTokens: null, outputTokens: undefined, totalTokens: -1, cacheReadTokens: 1.5, cacheWriteTokens: NaN, reasoningTokens: Infinity } })
  invalidMeter.observe({ type: 'usage', usage: { inputTokens: '7', outputTokens: MAX_METRIC_VALUE + 1 } })
  invalidMeter.observe({ type: 'usage', usage: { totalTokens: 0 } })
  invalidMono = 20
  const invalidSample = invalidMeter.finish()
  assert.deepEqual(invalidSample.usage, { inputTokens: 5, outputTokens: 4, totalTokens: 0 })
  const invalidSnap = invalidAcc.snapshot()
  assert.deepEqual(invalidSnap.tokens.reviews.inputTokens, { sum: 5, reported: 1 })
  assert.deepEqual(invalidSnap.tokens.reviews.outputTokens, { sum: 4, reported: 1 })
  assert.deepEqual(invalidSnap.tokens.reviews.totalTokens, { sum: 0, reported: 1 })
  assert.deepEqual(invalidSnap.tokens.reviews.cacheReadTokens, { sum: 0, reported: 0 })
  assert.deepEqual(invalidSnap.tokens.reviews.cacheWriteTokens, { sum: 0, reported: 0 })
  assert.deepEqual(invalidSnap.tokens.reviews.reasoningTokens, { sum: 0, reported: 0 })
  assert.deepEqual(invalidSnap.timeMs.reviews, { totalMs: 20, measuredCalls: 1 })

  let bareMono = 0
  const bareAcc = createMetricsAccumulator('', { now: () => 200, monotonicNow: () => bareMono })
  const bareMeter = bareAcc.beginReviewCall()
  const hostile = { get type() { throw new Error('hostile chunk') } }
  for (const chunk of [null, undefined, 'usage', 42, [], { type: 'text-delta', text: 'hi' }, { type: 'usage' }, { type: 'usage', usage: null }, { type: 'usage', usage: 'nope' }, { type: 'usage', usage: [] }, { type: 'usage', usage: { inputTokens: -1, outputTokens: 2.5, totalTokens: NaN } }, hostile]) {
    assert.doesNotThrow(() => bareMeter.observe(chunk))
  }
  bareMono = 30
  bareMeter.finish()
  const bareSnap = bareAcc.snapshot()
  assert.equal(bareSnap.reviews.calls, 1)
  assert.deepEqual(bareSnap.timeMs.reviews, { totalMs: 30, measuredCalls: 1 })
  for (const field of TOKEN_FIELDS) assert.deepEqual(bareSnap.tokens.reviews[field], { sum: 0, reported: 0 }, field)
})

test('finish is idempotent and late observations add no time or tokens', () => {
  let mono = 1000
  let wall = 5000
  const blobs = []
  const acc = createMetricsAccumulator('', {
    now: () => wall,
    monotonicNow: () => mono,
    onChange: (blob) => blobs.push(blob),
  })
  const meter = acc.beginReviewCall()
  meter.observe({ type: 'usage', usage: { inputTokens: 4 } })
  mono = 1250.6
  const first = meter.finish()
  assert.equal(first.durationMs, 251)
  assert.deepEqual(first.usage, { inputTokens: 4 })
  const settled = acc.snapshot()
  const settledBlob = acc.serialized()
  const settledBlobCount = blobs.length
  assert.deepEqual(settled.timeMs.reviews, { totalMs: 251, measuredCalls: 1 })
  assert.deepEqual(settled.tokens.reviews.inputTokens, { sum: 4, reported: 1 })

  wall = 9000
  mono = 8000
  meter.observe({ type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } })
  const second = meter.finish()
  assert.equal(second, first)
  assert.deepEqual(second, first)
  assert.deepEqual(acc.snapshot(), settled)
  assert.equal(acc.serialized(), settledBlob)
  assert.equal(blobs.length, settledBlobCount)

  const negativeMeter = acc.beginReviewCall()
  mono = 7000
  const negativeSample = negativeMeter.finish()
  assert.equal(negativeSample.durationMs, 0)
  const afterNegative = acc.snapshot()
  assert.deepEqual(afterNegative.timeMs.reviews, { totalMs: 251, measuredCalls: 2 })
  assert.deepEqual(afterNegative.tokens.reviews.outputTokens, { sum: 0, reported: 0 })
})

test('snapshot is detached, serialized matches it, and onChange sees every mutation', () => {
  const wall = 1000
  let mono = 0
  const blobs = []
  const acc = createMetricsAccumulator('', {
    now: () => wall,
    monotonicNow: () => mono,
    onChange: (blob) => blobs.push(blob),
  })

  assert.deepEqual(acc.snapshot(), emptyMetrics())
  assert.equal(acc.serialized(), serializeMetrics(emptyMetrics()))
  assert.equal(blobs.length, 0)

  function expectMutation(run) {
    const before = blobs.length
    run()
    assert.equal(blobs.length, before + 1)
    assert.equal(blobs.at(-1), serializeMetrics(acc.snapshot()))
    assert.equal(blobs.at(-1), acc.serialized())
  }

  expectMutation(() => acc.recordReviewJob())
  expectMutation(() => acc.recordReviewOutcome('noted'))
  expectMutation(() => acc.recordReviewOutcome('unknown-status'))
  expectMutation(() => acc.recordExplainCached())
  expectMutation(() => acc.recordExplainOutcome('ok'))
  expectMutation(() => acc.recordNoteShown())
  expectMutation(() => acc.recordReaction('thanks'))
  expectMutation(() => acc.recordReaction('added_to_chat'))
  expectMutation(() => acc.recordReaction('knew_it'))
  expectMutation(() => acc.recordReaction('dismissed'))
  expectMutation(() => acc.recordAutoClosed())
  let reviewMeter
  expectMutation(() => { reviewMeter = acc.beginReviewCall() })
  expectMutation(() => { mono = 7; reviewMeter.observe({ type: 'usage', usage: { inputTokens: 2 } }); reviewMeter.finish() })
  let explainMeter
  expectMutation(() => { explainMeter = acc.beginExplainCall() })
  expectMutation(() => { mono = 13; explainMeter.finish() })

  const snap = acc.snapshot()
  assert.equal(snap.reviews.outcomes.other, 1)
  assert.equal(snap.reviews.outcomes.noted, 1)
  assert.equal(Object.keys(snap.reviews.outcomes).length, REVIEW_OUTCOME_NAMES.length)
  assert.equal(serializeMetrics(snap).includes('unknown-status'), false)

  const countBeforeBadOutcome = blobs.length
  const snapBeforeBadOutcome = clone(snap)
  assert.doesNotThrow(() => acc.recordExplainOutcome('bogus'))
  assert.deepEqual(acc.snapshot(), snapBeforeBadOutcome)
  assert.equal(blobs.length, countBeforeBadOutcome)

  const stable = acc.snapshot()
  const blobCount = blobs.length
  const detached = acc.snapshot()
  detached.since = 1
  detached.reviews.jobs = 12345
  detached.reviews.outcomes.noted = 456
  detached.notes.shown = 789
  detached.tokens.reviews.inputTokens.sum = 42
  detached.timeMs.reviews.totalMs = 99
  assert.deepEqual(acc.snapshot(), stable)
  assert.equal(acc.serialized(), serializeMetrics(stable))
  assert.equal(blobs.length, blobCount)
  assert.equal(parseMetrics(acc.serialized()).version, 1)
  assert.deepEqual(parseMetrics(acc.serialized()), stable)
})

test('a throwing clock or listener never escapes and keeps a valid v1 snapshot', () => {
  const acc = createMetricsAccumulator('', {
    now: () => { throw new Error('wall clock failed') },
    monotonicNow: () => { throw new Error('monotonic clock failed') },
    onChange: () => { throw new Error('listener failed') },
  })
  assert.doesNotThrow(() => {
    acc.recordReviewJob()
    const reviewMeter = acc.beginReviewCall()
    reviewMeter.observe({ type: 'usage', usage: { inputTokens: 3 } })
    reviewMeter.finish()
    acc.recordReviewOutcome('noted')
    acc.recordExplainCached()
    const explainMeter = acc.beginExplainCall()
    explainMeter.finish()
    acc.recordExplainOutcome('ok')
    acc.recordNoteShown()
    acc.recordReaction('thanks')
    acc.recordAutoClosed()
  })
  const snap = acc.snapshot()
  assert.equal(snap.version, 1)
  assert.equal(snap.reviews.jobs, 1)
  assert.equal(snap.reviews.calls, 1)
  assert.equal(snap.reviews.outcomes.noted, 1)
  assert.equal(snap.explain.calls, 1)
  assert.equal(snap.notes.thanks, 1)
  assert.deepEqual(snap.tokens.reviews.inputTokens, { sum: 3, reported: 1 })
  assert.deepEqual(parseMetrics(acc.serialized()), snap)
  assert.doesNotThrow(() => acc.snapshot())
  assert.doesNotThrow(() => acc.serialized())

  const badValues = createMetricsAccumulator('', {
    now: () => NaN,
    monotonicNow: () => Infinity,
  })
  assert.doesNotThrow(() => {
    badValues.recordNoteShown()
    const meter = badValues.beginReviewCall()
    meter.finish()
  })
  const badSnap = badValues.snapshot()
  assert.equal(badSnap.version, 1)
  assert.equal(parseMetrics(badValues.serialized()).version, 1)
  assert.deepEqual(parseMetrics(badValues.serialized()), badSnap)
})

test('serialized falls back to the last good blob when a new serialization fails', () => {
  const acc = createMetricsAccumulator('', { now: () => 1000, monotonicNow: () => 0 })
  acc.recordReviewJob()
  const good = acc.serialized()
  const original = JSON.stringify
  let fallback
  let afterFailure
  try {
    JSON.stringify = () => { throw new Error('stringify failed') }
    fallback = acc.serialized()
    acc.recordNoteShown()
    afterFailure = acc.serialized()
  } finally {
    JSON.stringify = original
  }
  assert.equal(fallback, good)
  assert.equal(afterFailure, good)
  assert.equal(acc.snapshot().notes.shown, 0)
  assert.equal(acc.snapshot().reviews.jobs, 1)
  assert.deepEqual(parseMetrics(good), acc.snapshot())
})
