import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, normalizeConfig } from '../lib/core.js'
import { createMetricsAccumulator, emptyMetrics, parseMetrics } from '../lib/metrics.js'

const NOW = 1700000000000
const activeEngines = new Set()

after(() => {
  for (const engine of activeEngines) engine.dispose()
})

function normalizedConfig(overrides = {}) {
  return normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, ...overrides }).config
}

function fakeLlm(script = []) {
  const pending = [...script]
  return {
    calls: [],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      this.calls.push(options)
      const reply = pending.shift()
      const text = reply === undefined ? '{"note":null,"importance":null}' : reply
      return (async function* stream() { yield { type: 'text-delta', index: 0, text } })()
    },
  }
}

function engineWith(script = [], overrides = {}, extra = {}) {
  const llm = extra.llm !== undefined ? extra.llm : fakeLlm(script)
  const errors = []
  const { llm: ignored, ...rest } = extra
  const engine = createEngine({
    config: normalizedConfig(overrides),
    getLlm: () => llm,
    now: () => NOW,
    onError: (error) => errors.push(error),
    ...rest,
  })
  activeEngines.add(engine)
  return { engine, llm, errors }
}

function turnEnd(seq, turn) {
  return { type: 'turn/end', seq, data: { turn, reason: { kind: 'completed' } } }
}

function userEvent(seq, text) {
  return { type: 'user/message', seq, data: { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }
}

function assistantEvent(seq, turn, text) {
  return {
    type: 'assistant/message',
    seq,
    data: {
      turn,
      step: 0,
      message: { id: 'a' + seq, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
      stream: [],
    },
  }
}

function sessionWith(id, turn, answer) {
  return {
    id,
    header: { id },
    events: [userEvent(1, 'question ' + turn), assistantEvent(2, turn, answer), turnEnd(3, turn)],
    lastEvent: turnEnd(3, turn),
  }
}

async function observeTurn(engine, session) {
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) return await outcome.promise
  return outcome
}

function snapshot(engine) {
  return parseMetrics(engine.localMetricsSnapshot())
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function waitFor(predicate, message, timeoutMs = 1000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error(message))
      setTimeout(check, 1)
    }
    check()
  })
}

function controllableStore(options = {}) {
  let writable = options.writable ?? true
  let mode = options.mode ?? 'deferred'
  let writeThrows = options.writeThrows ?? false
  const writes = []
  const pending = []
  const store = {
    writes,
    pending,
    persisted: undefined,
    writableCalls: 0,
    writable() {
      store.writableCalls += 1
      if (options.writableThrows) throw new Error('writable failed')
      return writable
    },
    write(blob) {
      writes.push(blob)
      if (writeThrows) throw new Error('write threw')
      if (mode === 'saved') {
        store.persisted = blob
        return 'saved'
      }
      if (mode === 'unavailable') return 'unavailable'
      if (mode === 'reject') return Promise.reject(new Error('write rejected'))
      let resolve
      let reject
      const promise = new Promise((res, rej) => {
        resolve = (value) => {
          if (value === 'saved') store.persisted = blob
          res(value)
        }
        reject = rej
      })
      pending.push({ blob, resolve, reject, promise })
      return promise
    },
    setWritable(value) { writable = value },
    setMode(value) { mode = value },
    setWriteThrows(value) { writeThrows = value },
  }
  return store
}

const NOTE = '{"note":"Check the cache.","importance":"high"}'
const EXPLAIN = JSON.stringify({ explanation: 'The cache never clears.' })
const NOTE_SCRIPT = [
  NOTE,
  '{"note":"Check the cache invalidation race.","importance":"high"}',
  '{"note":"Check the metrics write queue.","importance":"high"}',
]

test('constructor exposes a valid seed without writing and turns an invalid seed into zero v1', () => {
  const seedAccumulator = createMetricsAccumulator('', { now: () => 1000 })
  seedAccumulator.recordReviewJob()
  const seed = seedAccumulator.serialized()
  assert.equal(parseMetrics(seed).reviews.jobs, 1)
  const store = controllableStore()
  const { engine } = engineWith([], {}, { localMetrics: seed, localMetricsStore: store })
  assert.equal(engine.localMetricsSnapshot(), seed)
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(store.writes.length, 0)
  assert.equal(store.pending.length, 0)

  const invalidStore = controllableStore()
  const invalid = engineWith([], {}, { localMetrics: '{"version":99}', localMetricsStore: invalidStore }).engine
  assert.equal(invalid.localMetricsSnapshot(), JSON.stringify(emptyMetrics()))
  assert.equal(invalid.localMetricsStorageState(), 'saved')
  assert.equal(invalidStore.writes.length, 0)
})

test('a missing or non-writable store is unavailable; mutations keep counting and a later mutation retries', async () => {
  const { engine: missing } = engineWith([NOTE])
  assert.equal(missing.localMetricsStorageState(), 'unavailable')
  const missingSession = sessionWith('s1', 1, 'work')
  assert.equal((await observeTurn(missing, missingSession)).status, 'noted')
  assert.equal(missing.localMetricsStorageState(), 'unavailable')
  assert.equal(snapshot(missing).reviews.jobs, 1)
  assert.equal(snapshot(missing).notes.shown, 1)

  const store = controllableStore({ writable: false, mode: 'saved' })
  const { engine } = engineWith([NOTE], {}, { localMetricsStore: store })
  assert.equal(engine.localMetricsStorageState(), 'unavailable')
  const session = sessionWith('s1', 1, 'work')
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  assert.equal(engine.localMetricsStorageState(), 'unavailable')
  assert.equal(store.writes.length, 0)
  assert.equal(snapshot(engine).reviews.jobs, 1)
  assert.equal(snapshot(engine).notes.shown, 1)

  store.setWritable(true)
  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'thanks'), true)
  await waitFor(() => store.writes.length === 1, 'a later mutation did not retry after the store became writable')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(snapshot(engine).notes.thanks, 1)
  assert.equal(engine.localMetricsSnapshot(), store.persisted)
})

test('an initial writable store is saved; after a mutation it stays pending until its single write resolves', async () => {
  const store = controllableStore({ mode: 'saved' })
  const { engine } = engineWith([NOTE], {}, { localMetricsStore: store })
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(store.writes.length, 0)

  const session = sessionWith('s1', 1, 'work')
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.ok(store.writes.length > 0)

  store.writes.length = 0
  store.pending.length = 0
  const persisted = store.persisted
  store.setMode('deferred')
  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'thanks'), true)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(store.writes.length, 1)
  assert.equal(store.pending.length, 1)
  assert.equal(store.persisted, persisted)

  store.pending[0].resolve('saved')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(store.writes.length, 1)
  assert.equal(store.pending.length, 1)
  assert.equal(engine.localMetricsSnapshot(), store.persisted)
})

test('coalescing writes only the newest pending blob after the in-flight write resolves and starts no timer retries', async () => {
  const store = controllableStore({ mode: 'deferred' })
  const { engine } = engineWith(NOTE_SCRIPT, {}, { localMetricsStore: store })
  const s1 = sessionWith('s1', 1, 'first')
  assert.equal((await observeTurn(engine, s1)).status, 'noted')
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(store.writes.length, 1)
  assert.equal(store.pending.length, 1)
  const intermediateOne = engine.localMetricsSnapshot()
  const id1 = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id1, 'thanks'), true)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(store.writes.length, 1)
  const intermediateTwo = engine.localMetricsSnapshot()
  assert.notEqual(intermediateTwo, intermediateOne)

  const s2 = sessionWith('s2', 1, 'second')
  assert.equal((await observeTurn(engine, s2)).status, 'noted')
  assert.equal(store.writes.length, 1)
  assert.equal(store.pending.length, 1)
  const intermediateThree = engine.localMetricsSnapshot()
  const id2 = engine.notes('s2')[0].id
  assert.equal(engine.resolve('s2', id2, 'dismissed'), true)
  assert.equal(store.writes.length, 1)
  assert.equal(store.pending.length, 1)

  const newest = engine.localMetricsSnapshot()
  assert.notEqual(newest, intermediateOne)
  assert.notEqual(newest, intermediateTwo)
  assert.notEqual(newest, intermediateThree)

  store.pending[0].resolve('saved')
  await waitFor(() => store.pending.length === 2, 'the newest coalesced blob was not written')
  assert.equal(store.writes.length, 2)
  assert.equal(store.writes[1], newest)
  assert.equal(store.pending[1].blob, newest)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  const coalesced = snapshot(engine)
  assert.equal(coalesced.reviews.jobs, 2)
  assert.equal(coalesced.notes.shown, 2)
  assert.equal(coalesced.notes.thanks, 1)
  assert.equal(coalesced.notes.dismissed, 1)

  store.pending[1].resolve('saved')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(store.writes.length, 2)
  assert.equal(store.persisted, newest)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(store.writes.length, 2)
  assert.equal(store.pending.length, 2)
  assert.equal(engine.localMetricsStorageState(), 'saved')
})

test('a synchronous write throw sets unsaved, keeps counts and the prior persisted blob, and retries on the next mutation', async () => {
  const store = controllableStore({ mode: 'saved' })
  const { engine } = engineWith(NOTE_SCRIPT.slice(0, 2), {}, { localMetricsStore: store })
  assert.equal((await observeTurn(engine, sessionWith('s1', 1, 'first'))).status, 'noted')
  assert.equal((await observeTurn(engine, sessionWith('s2', 1, 'second'))).status, 'noted')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  const persisted = engine.localMetricsSnapshot()
  assert.equal(store.persisted, persisted)
  const writesBeforeFailure = store.writes.length

  store.setWriteThrows(true)
  const id1 = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id1, 'thanks'), true)
  assert.equal(engine.localMetricsStorageState(), 'unsaved')
  assert.equal(store.writes.length, writesBeforeFailure + 1)
  assert.equal(store.persisted, persisted)
  assert.equal(snapshot(engine).notes.thanks, 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(engine.localMetricsStorageState(), 'unsaved')
  assert.equal(store.writes.length, writesBeforeFailure + 1)

  store.setWriteThrows(false)
  store.setMode('deferred')
  const id2 = engine.notes('s2')[0].id
  assert.equal(engine.resolve('s2', id2, 'dismissed'), true)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(store.pending.length, 1)
  assert.equal(store.writes.length, writesBeforeFailure + 2)
  store.pending[0].resolve('saved')
  await tick()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(store.persisted, engine.localMetricsSnapshot())
  const latest = snapshot(engine)
  assert.equal(latest.notes.thanks, 1)
  assert.equal(latest.notes.dismissed, 1)
})

test('a rejected write sets unsaved without an unhandled rejection; an unavailable result waits for a later mutation', async () => {
  const store = controllableStore({ mode: 'saved' })
  const { engine } = engineWith(
    [...NOTE_SCRIPT, '{"note":"Check the unavailable retry path.","importance":"high"}'],
    {},
    { localMetricsStore: store },
  )
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    assert.equal((await observeTurn(engine, sessionWith('s1', 1, 'first'))).status, 'noted')
    assert.equal((await observeTurn(engine, sessionWith('s2', 1, 'second'))).status, 'noted')
    await tick()
    const persistedBefore = store.persisted
    const writesBefore = store.writes.length
    store.setMode('reject')
    const id1 = engine.notes('s1')[0].id
    assert.equal(engine.resolve('s1', id1, 'thanks'), true)
    await tick()
    await tick()
    assert.equal(engine.localMetricsStorageState(), 'unsaved')
    assert.equal(store.persisted, persistedBefore)
    assert.equal(snapshot(engine).notes.thanks, 1)
    assert.equal(store.writes.length, writesBefore + 1)
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(engine.localMetricsStorageState(), 'unsaved')
    assert.equal(store.writes.length, writesBefore + 1)
    assert.deepEqual(unhandled, [])

    store.setMode('deferred')
    const id2 = engine.notes('s2')[0].id
    assert.equal(engine.resolve('s2', id2, 'dismissed'), true)
    assert.equal(engine.localMetricsStorageState(), 'pending')
    assert.equal(store.pending.length, 1)
    store.pending[0].resolve('saved')
    await tick()
    assert.equal(engine.localMetricsStorageState(), 'saved')
    assert.equal(store.persisted, engine.localMetricsSnapshot())
    assert.equal(snapshot(engine).notes.dismissed, 1)

    store.setMode('saved')
    assert.equal((await observeTurn(engine, sessionWith('s3', 1, 'third'))).status, 'noted')
    await tick()
    store.setMode('unavailable')
    const writesBeforeUnavailable = store.writes.length
    const id3 = engine.notes('s3')[0].id
    assert.equal(engine.resolve('s3', id3, 'added_to_chat'), true)
    await tick()
    assert.equal(engine.localMetricsStorageState(), 'unavailable')
    assert.equal(store.writes.length, writesBeforeUnavailable + 1)
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(store.writes.length, writesBeforeUnavailable + 1)
    assert.equal(engine.localMetricsStorageState(), 'unavailable')

    store.setMode('saved')
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(store.writes.length, writesBeforeUnavailable + 1)
    assert.equal(engine.localMetricsStorageState(), 'unavailable')

    assert.equal((await observeTurn(engine, sessionWith('s4', 1, 'fourth'))).status, 'noted')
    await tick()
    assert.ok(store.writes.length > writesBeforeUnavailable + 1)
    assert.equal(engine.localMetricsStorageState(), 'saved')
    const latest = snapshot(engine)
    assert.equal(latest.notes.added_to_chat, 1)
    assert.equal(store.persisted, engine.localMetricsSnapshot())
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('a store whose writable probe throws is unavailable and a throwing write never breaks review or Explain', async () => {
  const probeStore = { writeCalls: 0, writable() { throw new Error('probe failed') }, write() { this.writeCalls += 1; return 'saved' } }
  const probed = engineWith([NOTE, EXPLAIN], {}, { localMetricsStore: probeStore }).engine
  assert.equal(probed.localMetricsStorageState(), 'unavailable')
  assert.equal((await observeTurn(probed, sessionWith('s1', 1, 'work'))).status, 'noted')
  const probedId = probed.notes('s1')[0].id
  const probedExplain = await probed.explain('s1', probedId)
  assert.equal(probedExplain.ok, true)
  assert.equal(probeStore.writeCalls, 0)
  assert.equal(snapshot(probed).reviews.outcomes.noted, 1)
  assert.equal(snapshot(probed).explain.outcomes.ok, 1)

  const throwingStore = { writable() { return true }, write() { throw new Error('store failed') } }
  const throwing = engineWith([NOTE, EXPLAIN], {}, { localMetricsStore: throwingStore }).engine
  assert.equal((await observeTurn(throwing, sessionWith('s1', 1, 'work'))).status, 'noted')
  assert.equal(throwing.notes('s1').length, 1)
  assert.equal(throwing.localMetricsStorageState(), 'unsaved')
  const throwingExplain = await throwing.explain('s1', throwing.notes('s1')[0].id)
  assert.equal(throwingExplain.ok, true)
  const throwingSnapshot = snapshot(throwing)
  assert.equal(throwingSnapshot.reviews.jobs, 1)
  assert.equal(throwingSnapshot.reviews.calls, 1)
  assert.equal(throwingSnapshot.reviews.outcomes.noted, 1)
  assert.equal(throwingSnapshot.notes.shown, 1)
  assert.equal(throwingSnapshot.explain.calls, 1)
  assert.equal(throwingSnapshot.explain.outcomes.ok, 1)
})

test('a throwing metrics clock with a store never breaks a review or Explain call', async () => {
  const store = controllableStore({ mode: 'deferred' })
  const { engine } = engineWith([NOTE, EXPLAIN], {}, {
    localMetricsStore: store,
    monotonicNow: () => { throw new Error('monotonic clock unavailable') },
  })
  assert.equal((await observeTurn(engine, sessionWith('s1', 1, 'work'))).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)
  const explained = await engine.explain('s1', engine.notes('s1')[0].id)
  assert.equal(explained.ok, true)
  const latest = snapshot(engine)
  assert.equal(latest.reviews.jobs, 1)
  assert.equal(latest.reviews.calls, 1)
  assert.equal(latest.reviews.outcomes.noted, 1)
  assert.equal(latest.notes.shown, 1)
  assert.equal(latest.explain.calls, 1)
  assert.equal(latest.explain.outcomes.ok, 1)
  assert.equal(latest.timeMs.reviews.totalMs, 0)
  assert.equal(latest.timeMs.explain.totalMs, 0)
  assert.equal(engine.localMetricsStorageState(), 'pending')
})
