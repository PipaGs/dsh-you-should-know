import test from 'node:test'
import assert from 'node:assert/strict'
import { parseVerdict } from '../lib/core.js'
import { createRuntime } from '../lib/runtime.js'
import { createMetricsAccumulator } from '../lib/metrics.js'

function delta(text) {
  return { type: 'text-delta', index: 0, text }
}

function usage(fields) {
  return { type: 'usage', usage: fields }
}

function job(overrides = {}) {
  return { provider: 'p', model: 'm', system: 'reviewer system', message: 'excerpt', maxTokens: 768, ...overrides }
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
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

function setup(overrides = {}) {
  const clock = overrides.clock ?? { now: 0 }
  const accumulator = createMetricsAccumulator('', {
    now: () => 1000,
    monotonicNow: () => clock.now,
  })
  let begins = 0
  const runtime = createRuntime({
    getStream: overrides.getStream,
    resolveModelInfo: overrides.resolveModelInfo ?? (async (provider, model) => ({ provider, id: model })),
    parseReply: parseVerdict,
    onNote: () => 'noted',
    onError: () => {},
    now: () => 1000,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle),
    retryDelayMs: overrides.retryDelayMs ?? 2,
    deadlineMs: overrides.deadlineMs ?? 100,
    ...(overrides.maxReplyChars !== undefined ? { maxReplyChars: overrides.maxReplyChars } : {}),
    beginCall: overrides.beginCall ?? (() => {
      begins += 1
      return accumulator.beginReviewCall()
    }),
  })
  return { runtime, accumulator, clock, begins: () => begins }
}

test('a normal stream invokes beginCall once and records rounded time and valid usage', async () => {
  const clock = { now: 0 }
  const order = []
  let begins = 0
  let h
  h = setup({
    clock,
    getStream: () => () => {
      order.push('stream')
      return (async function* stream() {
        clock.now = 12.6
        yield usage({ inputTokens: 120, outputTokens: 45, totalTokens: 165 })
        yield delta('{"note":"Rotate the key.","importance":"high"}')
        clock.now = 250.4
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
    beginCall: () => {
      begins += 1
      order.push('begin')
      return h.accumulator.beginReviewCall()
    },
  })
  assert.equal(begins, 0)
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'noted')
  assert.deepEqual(order, ['begin', 'stream'])
  assert.equal(begins, 1)
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 250, measuredCalls: 1 })
  assert.deepEqual(snapshot.tokens.reviews.inputTokens, { sum: 120, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.outputTokens, { sum: 45, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.totalTokens, { sum: 165, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.cacheReadTokens, { sum: 0, reported: 0 })
})

test('a synchronous throw from streamFn records one call and one measured sample', async () => {
  const clock = { now: 0 }
  const h = setup({
    clock,
    getStream: () => () => {
      clock.now = 42.6
      throw new Error('provider down')
    },
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'dropped')
  assert.equal(h.begins(), 1)
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 43, measuredCalls: 1 })
  assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
})

test('a hostile job option getter fails the attempt without a call, tokens, or time', async () => {
  const clock = { now: 0 }
  let streamCalls = 0
  const h = setup({
    clock,
    getStream: () => () => {
      streamCalls += 1
      throw new Error('stream must not be reached')
    },
  })
  const hostileJob = {
    ...job(),
    get provider() {
      throw new Error('hostile job option')
    },
  }
  const result = await Promise.race([
    h.runtime.enqueue(hostileJob),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 100)),
  ])
  h.runtime.dispose()
  assert.notEqual(result, 'timeout', 'the hostile job must settle instead of stranding the queue')
  assert.equal(result.status, 'dropped')
  assert.equal(h.begins(), 0)
  assert.equal(streamCalls, 0)
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 0)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
  assert.equal(snapshot.tokens.reviews.totalTokens.reported, 0)
})

test('a non-iterable return and a throwing iterator constructor each record one measured call', async () => {
  {
    const clock = { now: 0 }
    const h = setup({
      clock,
      getStream: () => () => {
        clock.now = 30
        return 42
      },
    })
    const result = await h.runtime.enqueue(job())
    assert.equal(result.status, 'dropped')
    assert.equal(h.begins(), 1)
    const snapshot = h.accumulator.snapshot()
    assert.equal(snapshot.reviews.calls, 1)
    assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 30, measuredCalls: 1 })
    assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
  }
  {
    const clock = { now: 0 }
    const h = setup({
      clock,
      getStream: () => () => ({
        [Symbol.asyncIterator]() {
          clock.now = 20.2
          throw new Error('bad iterator')
        },
      }),
    })
    const result = await h.runtime.enqueue(job())
    assert.equal(result.status, 'dropped')
    assert.equal(h.begins(), 1)
    const snapshot = h.accumulator.snapshot()
    assert.equal(snapshot.reviews.calls, 1)
    assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 20, measuredCalls: 1 })
    assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
  }
})

test('a stream that throws after a valid usage chunk keeps that usage and one call', async () => {
  const clock = { now: 0 }
  const h = setup({
    clock,
    getStream: () => () => (async function* stream() {
      clock.now = 5
      yield usage({ inputTokens: 10, outputTokens: 4 })
      clock.now = 15
      throw new Error('stream failed after usage')
    })(),
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'dropped')
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 15, measuredCalls: 1 })
  assert.deepEqual(snapshot.tokens.reviews.inputTokens, { sum: 10, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.outputTokens, { sum: 4, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.totalTokens, { sum: 0, reported: 0 })
})

test('a failing finish after a valid usage chunk keeps that usage and counts one call', async () => {
  const clock = { now: 0 }
  const h = setup({
    clock,
    getStream: () => () => (async function* stream() {
      clock.now = 6
      yield usage({ inputTokens: 8, cacheReadTokens: 2 })
      clock.now = 18
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider failed', code: '' } } }
    })(),
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'dropped')
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 18, measuredCalls: 1 })
  assert.deepEqual(snapshot.tokens.reviews.inputTokens, { sum: 8, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.cacheReadTokens, { sum: 2, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.outputTokens, { sum: 0, reported: 0 })
})

test('a deadline timeout finalizes once and ignores late usage and late continuation', async (t) => {
  const clock = { now: 0 }
  let finishes = 0
  let releaseGate
  const gate = new Promise((resolve) => {
    releaseGate = resolve
  })
  let continued = false
  let nextCalls = 0
  let h
  h = setup({
    clock,
    deadlineMs: 10,
    retryDelayMs: 60000,
    getStream: () => () => ({
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        nextCalls += 1
        if (nextCalls === 1) {
          clock.now = 25
          await gate
          return { value: usage({ inputTokens: 999, outputTokens: 99 }), done: false }
        }
        continued = true
        return { value: undefined, done: true }
      },
    }),
    beginCall: () => {
      const meter = h.accumulator.beginReviewCall()
      return {
        observe(chunk) {
          meter.observe(chunk)
        },
        finish() {
          finishes += 1
          return meter.finish()
        },
      }
    },
  })
  t.after(() => h.runtime.dispose())
  const pending = h.runtime.enqueue(job())
  await waitFor(() => nextCalls === 1, 'stream did not start')
  await waitFor(() => h.accumulator.snapshot().timeMs.reviews.measuredCalls === 1, 'deadline did not finalize the call')
  const atDeadline = h.accumulator.snapshot()
  assert.equal(atDeadline.reviews.calls, 1)
  assert.equal(finishes, 1)
  assert.deepEqual(atDeadline.timeMs.reviews, { totalMs: 25, measuredCalls: 1 })
  assert.equal(atDeadline.tokens.reviews.inputTokens.reported, 0)
  assert.equal(atDeadline.tokens.reviews.outputTokens.reported, 0)

  clock.now = 500
  releaseGate()
  await waitFor(() => continued, 'the abandoned stream did not continue')
  assert.deepEqual(h.accumulator.snapshot(), atDeadline)
  assert.equal(finishes, 1)

  h.runtime.dispose()
  const result = await pending
  assert.equal(result.status, 'aborted')
  assert.deepEqual(h.accumulator.snapshot(), atDeadline)
  assert.equal(finishes, 1)
})

test('a dispose during a stream finalizes at settlement and ignores late continuation', async (t) => {
  const clock = { now: 0 }
  let finishes = 0
  let releaseGate
  const gate = new Promise((resolve) => {
    releaseGate = resolve
  })
  let nextCalls = 0
  let continued = false
  let h
  h = setup({
    clock,
    deadlineMs: 1000,
    getStream: () => () => ({
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        nextCalls += 1
        if (nextCalls === 1) {
          clock.now = 14.6
          await gate
          return { value: usage({ inputTokens: 999 }), done: false }
        }
        continued = true
        return { value: undefined, done: true }
      },
    }),
    beginCall: () => {
      const meter = h.accumulator.beginReviewCall()
      return {
        observe(chunk) {
          meter.observe(chunk)
        },
        finish() {
          finishes += 1
          return meter.finish()
        },
      }
    },
  })
  t.after(() => h.runtime.dispose())
  const pending = h.runtime.enqueue(job())
  await waitFor(() => nextCalls === 1, 'stream did not start')
  h.runtime.dispose()
  await waitFor(() => h.accumulator.snapshot().timeMs.reviews.measuredCalls === 1, 'dispose did not finalize the call')
  const atDispose = h.accumulator.snapshot()
  assert.equal(atDispose.reviews.calls, 1)
  assert.equal(finishes, 1)
  assert.deepEqual(atDispose.timeMs.reviews, { totalMs: 15, measuredCalls: 1 })
  const result = await pending
  assert.equal(result.status, 'aborted')
  assert.deepEqual(h.accumulator.snapshot(), atDispose)
  assert.equal(finishes, 1)

  clock.now = 500
  releaseGate()
  await waitFor(() => continued, 'the abandoned stream did not continue')
  assert.deepEqual(h.accumulator.snapshot(), atDispose)
  assert.equal(finishes, 1)
})

test('a reply cut at the reply cap closes as before and does not read a following usage chunk', async () => {
  const clock = { now: 0 }
  let pulled = 0
  let closed = false
  let afterCapRead = false
  const h = setup({
    clock,
    maxReplyChars: 10,
    getStream: () => () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            pulled += 1
            if (pulled === 1) {
              clock.now = 20
              return Promise.resolve({ value: delta('x'.repeat(20)), done: false })
            }
            afterCapRead = true
            return Promise.resolve({ value: usage({ outputTokens: 777 }), done: false })
          },
          return() {
            closed = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }),
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'unparsed')
  assert.equal(pulled, 1)
  assert.equal(closed, true)
  assert.equal(afterCapRead, false)
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 20, measuredCalls: 1 })
  assert.equal(snapshot.tokens.reviews.outputTokens.reported, 0)
})

test('a transient failure followed by a retry records two calls and two time samples', async () => {
  const clock = { now: 0 }
  let attempt = 0
  const h = setup({
    clock,
    retryDelayMs: 2,
    getStream: () => () => {
      attempt += 1
      if (attempt === 1) {
        return (async function* stream() {
          clock.now = 10
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'timeout', code: 'TIMEOUT' } } }
        })()
      }
      return (async function* stream() {
        clock.now = 45
        yield usage({ inputTokens: 7, outputTokens: 3 })
        yield delta('{"note":"Recovered.","importance":"high"}')
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  })
  h.accumulator.recordReviewJob()
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'noted')
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 2)
  assert.ok(snapshot.reviews.calls > snapshot.reviews.jobs)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 45, measuredCalls: 2 })
  assert.deepEqual(snapshot.tokens.reviews.inputTokens, { sum: 7, reported: 1 })
  assert.deepEqual(snapshot.tokens.reviews.outputTokens, { sum: 3, reported: 1 })
})

test('no-invocation paths call beginCall zero times and record no time', async () => {
  {
    const h = setup({ getStream: () => undefined })
    const result = await h.runtime.enqueue(job())
    assert.equal(result.status, 'unroutable')
    assert.equal(h.begins(), 0)
    const snapshot = h.accumulator.snapshot()
    assert.equal(snapshot.reviews.calls, 0)
    assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  }
  {
    const h = setup({ getStream: () => null })
    const result = await h.runtime.enqueue(job())
    assert.equal(result.status, 'unroutable')
    assert.equal(h.begins(), 0)
    const snapshot = h.accumulator.snapshot()
    assert.equal(snapshot.reviews.calls, 0)
    assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  }
  {
    let releaseCapability
    const capability = new Promise((resolve) => {
      releaseCapability = resolve
    })
    let streamInvocations = 0
    const h = setup({
      getStream: () => () => {
        streamInvocations += 1
        return (async function* stream() {
          yield delta('{"note":null,"importance":null}')
        })()
      },
      resolveModelInfo: () => capability,
    })
    const pending = h.runtime.enqueue(job())
    await tick()
    h.runtime.dispose()
    const result = await pending
    releaseCapability({ provider: 'p', id: 'm' })
    assert.equal(result.status, 'aborted')
    assert.equal(streamInvocations, 0)
    assert.equal(h.begins(), 0)
    const snapshot = h.accumulator.snapshot()
    assert.equal(snapshot.reviews.calls, 0)
    assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  }
})

test('a beginCall that throws leaves the stream unmetered and completes normally', async () => {
  const clock = { now: 0 }
  let begins = 0
  const h = setup({
    clock,
    getStream: () => () => (async function* stream() {
      clock.now = 30
      yield usage({ inputTokens: 5 })
      yield delta('{"note":"Still works.","importance":"high"}')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
    beginCall: () => {
      begins += 1
      throw new Error('meter down')
    },
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'noted')
  assert.equal(begins, 1)
  const snapshot = h.accumulator.snapshot()
  assert.equal(snapshot.reviews.calls, 0)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
})

test('a meter whose observe and finish throw does not change the stream outcome', async () => {
  const clock = { now: 0 }
  let observes = 0
  let finishes = 0
  const h = setup({
    clock,
    getStream: () => () => (async function* stream() {
      clock.now = 10
      yield usage({ inputTokens: 3 })
      yield delta('{"note":"Meter failure.","importance":"high"}')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
    beginCall: () => ({
      observe() {
        observes += 1
        throw new Error('observe failed')
      },
      finish() {
        finishes += 1
        throw new Error('finish failed')
      },
    }),
  })
  const result = await h.runtime.enqueue(job())
  assert.equal(result.status, 'noted')
  assert.equal(observes, 3)
  assert.equal(finishes, 1)
})
