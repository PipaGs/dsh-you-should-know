import test from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, normalizeConfig } from '../lib/core.js'
import { TOKEN_FIELDS, parseMetrics } from '../lib/metrics.js'

const REVIEW = '{"note":"The cache never clears.","importance":"high","source":{"path":"src/cache.ts","line":12}}'
const EXPLAIN_TEXT = 'The cache is populated but never invalidated, so stale data is served after a write.'
const EXPLAIN = JSON.stringify({ explanation: EXPLAIN_TEXT })

function delta(text) {
  return { type: 'text-delta', index: 0, text }
}

function usage(fields) {
  return { type: 'usage', usage: fields }
}

function finishChunk() {
  return { type: 'finish', reason: { kind: 'stop' } }
}

function waitFor(predicate, message, timeoutMs = 1000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(message))
        return
      }
      setTimeout(check, 1)
    }
    check()
  })
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A deterministic timer table: nothing fires until the test asks. */
function fakeTimers() {
  let nextId = 0
  const pending = new Map()
  return {
    setTimer(fn, ms) {
      const id = (nextId += 1)
      pending.set(id, { fn, ms })
      return id
    },
    clearTimer(handle) {
      pending.delete(handle)
    },
    pendingDelays() {
      return [...pending.values()].map((timer) => timer.ms)
    },
    fireMs(ms) {
      let fired = 0
      for (const [id, timer] of [...pending.entries()]) {
        if (timer.ms !== ms) continue
        pending.delete(id)
        timer.fn()
        fired += 1
      }
      return fired
    },
  }
}

function harness(script, options = {}) {
  const clock = options.clock ?? { now: 0 }
  const calls = []
  const errors = []
  const replies = [...script]
  const deliver = (reply) => {
    if (reply instanceof Error) {
      return (async function* stream() {
        throw reply
      })()
    }
    if (typeof reply === 'string') {
      return (async function* stream() {
        yield delta(reply)
      })()
    }
    if (typeof reply === 'function') return reply({ clock })
    if (reply !== null && typeof reply === 'object' && Array.isArray(reply.chunks)) {
      return (async function* stream() {
        for (const chunk of reply.chunks) {
          if (reply.endAt !== undefined && chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') {
            clock.now = reply.endAt
          }
          yield chunk
        }
        if (reply.endAt !== undefined) clock.now = reply.endAt
        if (reply.error !== undefined) throw reply.error
      })()
    }
    return reply
  }
  const llm = {
    resolveModelInfo: (provider, model) => Promise.resolve({ provider, id: model, name: model }),
    stream(request) {
      calls.push(request)
      if (replies.length === 0) throw new Error('unexpected model call')
      return deliver(replies.shift())
    },
  }
  let activeLlm = llm
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, ...(options.config ?? {}) }).config,
    getLlm: () => activeLlm,
    now: options.now ?? (() => 1700000000000),
    monotonicNow: options.monotonicNow ?? (() => clock.now),
    onError: (error) => errors.push(error),
    ...(options.explainDeadlineMs !== undefined ? { explainDeadlineMs: options.explainDeadlineMs } : {}),
    ...(options.runtimeOptions !== undefined ? { runtimeOptions: options.runtimeOptions } : {}),
  })
  return {
    engine,
    clock,
    calls,
    errors,
    llm,
    setLlm(next) {
      activeLlm = next
    },
  }
}

function feedSession(id) {
  const events = []
  let seq = 0
  let turns = 0
  const session = { id, header: { id }, events, lastEvent: null }
  return {
    session,
    turn(question, answer) {
      turns += 1
      const turn = turns
      events.push({ type: 'user/message', seq: ++seq, data: { id: 'u' + turn, role: 'user', content: [{ type: 'text', text: question }], source: { kind: 'user' } } })
      events.push({ type: 'assistant/message', seq: ++seq, data: { turn, step: 0, message: { id: 'a' + turn, role: 'assistant', content: [{ type: 'text', text: answer }], source: { kind: 'model' } }, stream: [] } })
      const end = { type: 'turn/end', seq: ++seq, data: { turn, reason: { kind: 'completed' } } }
      events.push(end)
      session.lastEvent = end
      return end
    },
  }
}

async function observe(engine, session, event) {
  const outcome = engine.observe(session, event)
  if (outcome.promise) return await outcome.promise
  return outcome
}

async function prepare(h) {
  const feed = feedSession('s1')
  await observe(h.engine, feed.session, feed.turn('q1', 'The cache lives in src/cache.ts:12.'))
  const note = h.engine.notes('s1')[0]
  assert.ok(note, 'the review must produce a finding before Explain runs')
  return note
}

function snapshot(h) {
  return parseMetrics(h.engine.localMetricsSnapshot())
}

function assertExplainAtRest(metrics) {
  const { explain, timeMs } = metrics
  const outcomes = explain.outcomes.ok + explain.outcomes.timeout + explain.outcomes.unparsable + explain.outcomes.failed
  assert.equal(outcomes, explain.calls, 'every Explain call has exactly one outcome at rest')
  assert.equal(timeMs.explain.measuredCalls, explain.calls, 'every Explain call has one time sample at rest')
}

test('a successful Explain records one measured call and its usage; a cached repeat only increments cached', async () => {
  const clock = { now: 0 }
  const fields = {
    inputTokens: 120,
    outputTokens: 45,
    totalTokens: 165,
    cacheReadTokens: 30,
    cacheWriteTokens: 12,
    reasoningTokens: 8,
  }
  const h = harness([REVIEW, { chunks: [usage(fields), delta(EXPLAIN), finishChunk()], endAt: 42.6 }], { clock })
  const note = await prepare(h)
  const first = await h.engine.explain('s1', note.id)
  assert.equal(first.ok, true)
  assert.equal(first.cached, false)
  assert.equal(first.explanation, EXPLAIN_TEXT)
  assert.equal(h.calls.length, 2)
  const afterFirst = snapshot(h)
  assert.deepEqual(afterFirst.explain, { cached: 0, calls: 1, outcomes: { ok: 1, timeout: 0, unparsable: 0, failed: 0 } })
  assert.deepEqual(afterFirst.timeMs.explain, { totalMs: 43, measuredCalls: 1 })
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(afterFirst.tokens.explain[field], { sum: fields[field], reported: 1 }, field)
  }
  assertExplainAtRest(afterFirst)
  const cached = await h.engine.explain('s1', note.id)
  assert.deepEqual(cached, { ok: true, cached: true, explanation: EXPLAIN_TEXT })
  assert.equal(h.calls.length, 2)
  const afterCached = snapshot(h)
  assert.equal(afterCached.explain.cached, 1)
  assert.equal(afterCached.explain.calls, 1)
  assert.deepEqual(afterCached.explain.outcomes, afterFirst.explain.outcomes)
  assert.deepEqual(afterCached.timeMs.explain, afterFirst.timeMs.explain)
  assert.deepEqual(afterCached.tokens.explain, afterFirst.tokens.explain)
  assertExplainAtRest(afterCached)
  h.engine.dispose()
})

test('a joined concurrent Explain call adds no call, outcome, usage, or cached count', async () => {
  const clock = { now: 0 }
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const reply = ({ clock: fakeClock }) => (async function* stream() {
    await gate
    yield usage({ inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: 2 })
    yield delta(EXPLAIN)
    fakeClock.now = 18.4
    yield finishChunk()
  })()
  const h = harness([REVIEW, reply], { clock })
  const note = await prepare(h)
  const first = h.engine.explain('s1', note.id)
  const second = h.engine.explain('s1', note.id)
  await waitFor(() => h.calls.length === 2, 'the Explain stream was not invoked')
  const during = snapshot(h)
  assert.equal(during.explain.calls, 1)
  assert.equal(during.explain.outcomes.ok, 0)
  assert.equal(during.explain.cached, 0)
  assert.equal(during.timeMs.explain.measuredCalls, 0)
  assert.equal(during.tokens.explain.inputTokens.reported, 0)
  release()
  const [a, b] = await Promise.all([first, second])
  for (const result of [a, b]) {
    assert.equal(result.ok, true)
    assert.equal(result.cached, false)
    assert.equal(result.explanation, EXPLAIN_TEXT)
  }
  assert.equal(h.calls.length, 2)
  const after = snapshot(h)
  assert.deepEqual(after.explain, { cached: 0, calls: 1, outcomes: { ok: 1, timeout: 0, unparsable: 0, failed: 0 } })
  assert.deepEqual(after.timeMs.explain, { totalMs: 18, measuredCalls: 1 })
  assert.deepEqual(after.tokens.explain.inputTokens, { sum: 7, reported: 1 })
  assert.deepEqual(after.tokens.explain.cacheReadTokens, { sum: 2, reported: 1 })
  assertExplainAtRest(after)
  h.engine.dispose()
})

test('a stream that never ends times out once, keeps one sample, and ignores late chunks', async () => {
  const clock = { now: 0 }
  const timers = fakeTimers()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let step = 0
  let exhausted = false
  const hanging = () => ({
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      if (step === 0) {
        step = 1
        return { done: false, value: usage({ inputTokens: 5, outputTokens: 2, totalTokens: 7 }) }
      }
      if (step === 1) {
        step = 2
        await gate
        return { done: false, value: usage({ inputTokens: 999, outputTokens: 999, totalTokens: 1998, cacheReadTokens: 999 }) }
      }
      if (step === 2) {
        step = 3
        return { done: false, value: delta('late reply') }
      }
      exhausted = true
      return { done: true, value: undefined }
    },
  })
  const h = harness([REVIEW, hanging], {
    clock,
    explainDeadlineMs: 25,
    runtimeOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer, deadlineMs: 5000 },
  })
  const note = await prepare(h)
  const pending = h.engine.explain('s1', note.id)
  await waitFor(() => h.calls.length === 2 && timers.pendingDelays().includes(25), 'Explain did not start its deadline timer')
  const beforeTimeout = snapshot(h)
  assert.equal(beforeTimeout.explain.calls, 1)
  assert.equal(beforeTimeout.explain.outcomes.timeout, 0)
  assert.deepEqual(beforeTimeout.timeMs.explain, { totalMs: 0, measuredCalls: 0 })
  clock.now = 25
  assert.equal(timers.fireMs(25), 1)
  const result = await pending
  assert.deepEqual(result, { ok: false, error: 'timeout' })
  const timed = snapshot(h)
  assert.deepEqual(timed.explain, { cached: 0, calls: 1, outcomes: { ok: 0, timeout: 1, unparsable: 0, failed: 0 } })
  assert.deepEqual(timed.timeMs.explain, { totalMs: 25, measuredCalls: 1 })
  const expectedTokens = {
    inputTokens: { sum: 5, reported: 1 },
    outputTokens: { sum: 2, reported: 1 },
    totalTokens: { sum: 7, reported: 1 },
    cacheReadTokens: { sum: 0, reported: 0 },
    cacheWriteTokens: { sum: 0, reported: 0 },
    reasoningTokens: { sum: 0, reported: 0 },
  }
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(timed.tokens.explain[field], expectedTokens[field], field)
  }
  assertExplainAtRest(timed)
  assert.equal(h.calls.length, 2)
  clock.now = 500
  release()
  await waitFor(() => exhausted, 'the late iterator continuation did not finish')
  await settle()
  assert.deepEqual(snapshot(h), timed)
  assert.equal(h.calls.length, 2)
  h.engine.dispose()
})

test('an Explain reply that fails parsing records exactly one unparsable outcome', async () => {
  const clock = { now: 0 }
  const h = harness([REVIEW, { chunks: [delta('not json at all')], endAt: 7.4 }], { clock })
  const note = await prepare(h)
  const result = await h.engine.explain('s1', note.id)
  assert.deepEqual(result, { ok: false, error: 'unparsable' })
  assert.equal(h.calls.length, 2)
  const metrics = snapshot(h)
  assert.deepEqual(metrics.explain, { cached: 0, calls: 1, outcomes: { ok: 0, timeout: 0, unparsable: 1, failed: 0 } })
  assert.deepEqual(metrics.timeMs.explain, { totalMs: 7, measuredCalls: 1 })
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(metrics.tokens.explain[field], { sum: 0, reported: 0 }, field)
  }
  assertExplainAtRest(metrics)
  h.engine.dispose()
})

test('a synchronous throw from llm.stream records one failed call and one measured sample', async () => {
  const clock = { now: 0 }
  const reply = ({ clock: fakeClock }) => {
    fakeClock.now = 42.6
    throw new Error('provider down')
  }
  const h = harness([REVIEW, reply], { clock })
  const note = await prepare(h)
  const result = await h.engine.explain('s1', note.id)
  assert.deepEqual(result, { ok: false, error: 'failed' })
  assert.equal(h.calls.length, 2)
  assert.equal(h.errors.length, 1)
  const metrics = snapshot(h)
  assert.deepEqual(metrics.explain, { cached: 0, calls: 1, outcomes: { ok: 0, timeout: 0, unparsable: 0, failed: 1 } })
  assert.deepEqual(metrics.timeMs.explain, { totalMs: 43, measuredCalls: 1 })
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(metrics.tokens.explain[field], { sum: 0, reported: 0 }, field)
  }
  assertExplainAtRest(metrics)
  h.engine.dispose()
})

test('invalid stream sources and iterator failures each end as one failed call', async () => {
  const cases = [
    {
      name: 'non-iterable source',
      reply: ({ clock }) => {
        clock.now = 5.4
        return 42
      },
      totalMs: 5,
      reportsError: false,
    },
    {
      name: 'throwing asyncIterator',
      reply: ({ clock }) => {
        clock.now = 7.4
        return {
          [Symbol.asyncIterator]() {
            throw new Error('bad iterator')
          },
        }
      },
      totalMs: 7,
      reportsError: true,
    },
    {
      name: 'throwing asyncIterator getter',
      reply: ({ clock }) => {
        clock.now = 9.4
        return {
          get [Symbol.asyncIterator]() {
            throw new Error('bad asyncIterator getter')
          },
        }
      },
      totalMs: 9,
      reportsError: true,
      explainDeadlineMs: 25,
    },
    {
      name: 'throwing iterator getter',
      reply: ({ clock }) => {
        clock.now = 10.6
        return {
          get [Symbol.iterator]() {
            throw new Error('bad iterator getter')
          },
        }
      },
      totalMs: 11,
      reportsError: true,
      explainDeadlineMs: 25,
    },
    {
      name: 'async generator throw after usage',
      reply: ({ clock }) => (async function* stream() {
        yield usage({ inputTokens: 3 })
        yield delta('partial')
        clock.now = 11.6
        throw new Error('stream broke')
      })(),
      totalMs: 12,
      reportsError: true,
      inputTokens: 3,
    },
  ]
  for (const testCase of cases) {
    const clock = { now: 0 }
    const timers = testCase.explainDeadlineMs === undefined ? undefined : fakeTimers()
    const h = harness([REVIEW, testCase.reply], {
      clock,
      ...(testCase.explainDeadlineMs === undefined ? {} : {
        explainDeadlineMs: testCase.explainDeadlineMs,
        runtimeOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer, deadlineMs: 5000 },
      }),
    })
    const note = await prepare(h)
    const result = await h.engine.explain('s1', note.id)
    assert.deepEqual(result, { ok: false, error: 'failed' }, testCase.name)
    assert.equal(h.calls.length, 2, testCase.name)
    const metrics = snapshot(h)
    assert.deepEqual(metrics.explain, { cached: 0, calls: 1, outcomes: { ok: 0, timeout: 0, unparsable: 0, failed: 1 } }, testCase.name)
    assert.deepEqual(metrics.timeMs.explain, { totalMs: testCase.totalMs, measuredCalls: 1 }, testCase.name)
    for (const field of TOKEN_FIELDS) {
      const expected = field === 'inputTokens' && testCase.inputTokens !== undefined
        ? { sum: testCase.inputTokens, reported: 1 }
        : { sum: 0, reported: 0 }
      assert.deepEqual(metrics.tokens.explain[field], expected, `${testCase.name} ${field}`)
    }
    assert.equal(h.errors.length, testCase.reportsError ? 1 : 0, testCase.name)
    assertExplainAtRest(metrics)
    if (testCase.explainDeadlineMs !== undefined) {
      clock.now = 500
      assert.equal(timers.fireMs(testCase.explainDeadlineMs), 0, `${testCase.name}: deadline timer stayed pending`)
      await settle()
      assert.deepEqual(snapshot(h), metrics, `${testCase.name}: snapshot changed after the deadline`)
    }
    h.engine.dispose()
  }
})

test('an unexpected throw inside parseExplanation records exactly one failed outcome', async () => {
  const clock = { now: 0 }
  const reply = ({ clock: fakeClock }) => (async function* stream() {
    yield usage({ inputTokens: 10 })
    yield delta(EXPLAIN)
    fakeClock.now = 20.4
    yield finishChunk()
  })()
  const h = harness([REVIEW, reply], { clock })
  const note = await prepare(h)
  const originalTrim = String.prototype.trim
  let result
  try {
    // Fault injection at the parser's first operation, without a new seam.
    String.prototype.trim = function () {
      if (new Error().stack.includes('parseExplanation')) throw new Error('parse failed')
      return originalTrim.call(this)
    }
    result = await h.engine.explain('s1', note.id)
  } finally {
    String.prototype.trim = originalTrim
  }
  assert.deepEqual(result, { ok: false, error: 'failed' })
  assert.equal(h.calls.length, 2)
  assert.equal(h.errors.length, 1)
  assert.match(h.errors[0].stack, /parseExplanation/)
  const metrics = snapshot(h)
  assert.deepEqual(metrics.explain, { cached: 0, calls: 1, outcomes: { ok: 0, timeout: 0, unparsable: 0, failed: 1 } })
  assert.deepEqual(metrics.timeMs.explain, { totalMs: 20, measuredCalls: 1 })
  assert.deepEqual(metrics.tokens.explain.inputTokens, { sum: 10, reported: 1 })
  assertExplainAtRest(metrics)
  h.engine.dispose()
})

test('a throwing monotonic clock does not block an Explain call from being metered', async () => {
  const h = harness([REVIEW, { chunks: [delta(EXPLAIN)] }], {
    monotonicNow: () => {
      throw new Error('monotonic clock failed')
    },
  })
  const note = await prepare(h)
  const result = await h.engine.explain('s1', note.id)
  assert.equal(result.ok, true)
  assert.equal(result.cached, false)
  const metrics = snapshot(h)
  assert.deepEqual(metrics.explain, { cached: 0, calls: 1, outcomes: { ok: 1, timeout: 0, unparsable: 0, failed: 0 } })
  assert.deepEqual(metrics.timeMs.explain, { totalMs: 0, measuredCalls: 1 })
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(metrics.tokens.explain[field], { sum: 0, reported: 0 }, field)
  }
  assertExplainAtRest(metrics)
  h.engine.dispose()
})

test('early Explain rejections add no call, outcome, cached count, time, or usage', async () => {
  {
    const h = harness([REVIEW, EXPLAIN])
    const note = await prepare(h)
    const before = snapshot(h)
    h.engine.dispose()
    assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'disposed' })
    assert.equal(h.calls.length, 1)
    assert.deepEqual(snapshot(h), before)
  }
  {
    const h = harness([REVIEW, EXPLAIN])
    const note = await prepare(h)
    const before = snapshot(h)
    assert.deepEqual(await h.engine.explain('', note.id), { ok: false, error: 'invalid' })
    assert.deepEqual(await h.engine.explain('s1', ''), { ok: false, error: 'invalid' })
    assert.equal(h.calls.length, 1)
    assert.deepEqual(snapshot(h), before)
    h.engine.dispose()
  }
  {
    const h = harness([REVIEW, EXPLAIN])
    const note = await prepare(h)
    const before = snapshot(h)
    assert.deepEqual(await h.engine.explain('missing', note.id), { ok: false, error: 'unknown-note' })
    assert.deepEqual(await h.engine.explain('s1', 'missing'), { ok: false, error: 'unknown-note' })
    assert.equal(h.calls.length, 1)
    assert.deepEqual(snapshot(h), before)
    h.engine.dispose()
  }
  {
    const h = harness([REVIEW, EXPLAIN])
    const note = await prepare(h)
    const before = snapshot(h)
    h.setLlm(null)
    h.engine.updateConfig({ ...h.engine.config(), model: 'm2' })
    assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'unroutable' })
    assert.equal(h.calls.length, 1)
    assert.deepEqual(snapshot(h), before)
    h.engine.dispose()
  }
  {
    const h = harness([REVIEW, EXPLAIN])
    const note = await prepare(h)
    const before = snapshot(h)
    h.setLlm(null)
    assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'unavailable' })
    assert.equal(h.calls.length, 1)
    assert.deepEqual(snapshot(h), before)
    h.engine.dispose()
  }
  {
    const h = harness([REVIEW, new Error('provider down')], { config: { maxReviewerCallsPerHour: 1 } })
    const note = await prepare(h)
    assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'failed' })
    const before = snapshot(h)
    assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'rate_limited' })
    assert.equal(h.calls.length, 2)
    assert.deepEqual(snapshot(h), before)
    h.engine.dispose()
  }
})

test('mixed Explain outcomes equal calls, cached stays separate, and samples stay in the explain scope', async () => {
  const clock = { now: 0 }
  const timers = fakeTimers()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const hanging = () => ({
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      await gate
      return { done: true, value: undefined }
    },
  })
  const okUsage = {
    inputTokens: 30,
    outputTokens: 7,
    totalTokens: 37,
    cacheReadTokens: 5,
    cacheWriteTokens: 3,
    reasoningTokens: 2,
  }
  const h = harness([
    REVIEW,
    {
      chunks: [usage({ inputTokens: 10, outputTokens: 4, totalTokens: 14 }), delta('partial')],
      endAt: 11,
      error: new Error('stream broke'),
    },
    { chunks: [delta('not json at all'), finishChunk()], endAt: 24 },
    hanging,
    { chunks: [usage(okUsage), delta(EXPLAIN), finishChunk()], endAt: 60 },
  ], {
    clock,
    explainDeadlineMs: 25,
    runtimeOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer, deadlineMs: 5000 },
  })
  const note = await prepare(h)
  const baseline = snapshot(h)
  assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'failed' })
  assert.deepEqual(await h.engine.explain('s1', note.id), { ok: false, error: 'unparsable' })
  const pending = h.engine.explain('s1', note.id)
  await waitFor(() => h.calls.length === 4 && timers.pendingDelays().includes(25), 'timeout Explain did not start')
  clock.now = 44
  assert.equal(timers.fireMs(25), 1)
  assert.deepEqual(await pending, { ok: false, error: 'timeout' })
  release()
  await settle()
  const ok = await h.engine.explain('s1', note.id)
  assert.equal(ok.ok, true)
  assert.equal(ok.cached, false)
  assert.equal(ok.explanation, EXPLAIN_TEXT)
  const beforeCached = snapshot(h)
  assert.deepEqual(await h.engine.explain('s1', note.id), { ok: true, cached: true, explanation: EXPLAIN_TEXT })
  assert.equal(h.calls.length, 5)
  const final = snapshot(h)
  assert.deepEqual(final.explain, { cached: 1, calls: 4, outcomes: { ok: 1, timeout: 1, unparsable: 1, failed: 1 } })
  assertExplainAtRest(final)
  assert.deepEqual(final.timeMs.explain, { totalMs: 60, measuredCalls: 4 })
  const expectedTokens = {
    inputTokens: { sum: 40, reported: 2 },
    outputTokens: { sum: 11, reported: 2 },
    totalTokens: { sum: 51, reported: 2 },
    cacheReadTokens: { sum: 5, reported: 1 },
    cacheWriteTokens: { sum: 3, reported: 1 },
    reasoningTokens: { sum: 2, reported: 1 },
  }
  for (const field of TOKEN_FIELDS) {
    assert.deepEqual(final.tokens.explain[field], expectedTokens[field], field)
  }
  assert.equal(final.explain.calls, beforeCached.explain.calls)
  assert.deepEqual(final.explain.outcomes, beforeCached.explain.outcomes)
  assert.equal(beforeCached.explain.cached, 0)
  assert.deepEqual(final.timeMs.explain, beforeCached.timeMs.explain)
  assert.deepEqual(final.tokens.explain, beforeCached.tokens.explain)
  assert.deepEqual(final.reviews, baseline.reviews)
  assert.deepEqual(final.tokens.reviews, baseline.tokens.reviews)
  assert.deepEqual(final.timeMs.reviews, baseline.timeMs.reviews)
  h.engine.dispose()
})
