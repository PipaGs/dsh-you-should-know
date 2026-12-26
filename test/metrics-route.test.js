import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, createFetchHandlers, normalizeConfig } from '../lib/core.js'
import { createMetricsAccumulator, emptyMetrics, MAX_LOCAL_METRICS_CHARS, parseMetrics } from '../lib/metrics.js'

const NOW = 1700000000000
const NOTE = '{"note":"Check the cache.","importance":"high"}'
const METRICS_URL = 'http://127.0.0.1/api/dsh-double-take/metrics'
const activeEngines = new Set()

after(() => {
  for (const engine of activeEngines) engine.dispose()
})

function fakeLlm(script = []) {
  const pending = [...script]
  return {
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream() {
      const text = pending.shift() ?? '{"note":null,"importance":null}'
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text }
      })()
    },
  }
}

function makeEngine(options = {}) {
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => fakeLlm(options.script),
    now: () => NOW,
    onError: () => {},
    localMetrics: options.seed,
    localMetricsStore: options.store,
  })
  activeEngines.add(engine)
  return engine
}

function populatedSeed() {
  const accumulator = createMetricsAccumulator('', { now: () => NOW })
  accumulator.recordReviewJob()
  accumulator.recordNoteShown()
  return accumulator.serialized()
}

function sessionWith(id) {
  const turnEnd = { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } }
  return {
    id,
    header: { id },
    events: [
      { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, data: { turn: 1, step: 0, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'work' }], source: { kind: 'model' } }, stream: [] } },
      turnEnd,
    ],
    lastEvent: turnEnd,
  }
}

async function observeTurn(engine, session) {
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) return await outcome.promise
  return outcome
}

function get(handler, query = '') {
  return handler(new Request(METRICS_URL + query, { method: 'GET' }))
}

test('GET returns the complete v1 snapshot and HEAD returns the same headers without a body', async () => {
  const writes = []
  const store = { writable: () => true, write(blob) { writes.push(blob); return 'saved' } }
  const engine = makeEngine({ seed: populatedSeed(), store })
  const handlers = createFetchHandlers(engine)
  assert.equal(typeof handlers.metrics, 'function')

  const response = await get(handlers.metrics)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const getHeaders = Object.fromEntries(response.headers.entries())
  const body = await response.json()
  assert.deepEqual(Object.keys(body).sort(), ['metrics', 'ok', 'storage'])
  assert.equal(body.ok, true)
  assert.deepEqual(body.storage, { state: 'saved' })
  assert.equal(body.metrics.version, 1)
  assert.deepEqual(Object.keys(body.metrics).sort(), Object.keys(emptyMetrics()).sort())
  assert.deepEqual(body.metrics, parseMetrics(engine.localMetricsSnapshot()))
  assert.ok(body.metrics.reviews.jobs > 0)
  assert.ok(body.metrics.notes.shown > 0)

  const withUnusedSession = await (await get(handlers.metrics, '?sessionId=not-a-session')).json()
  assert.deepEqual(withUnusedSession, body, 'the route neither requires nor reads a session id')

  const head = await handlers.metrics(new Request(METRICS_URL, { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.deepEqual(Object.fromEntries(head.headers.entries()), getHeaders)
  assert.equal(await head.text(), '')
  assert.equal(writes.length, 0, 'reads never schedule a write')
})

test('POST, PUT, and DELETE return the existing 405 with Allow: GET, HEAD and an empty body', async () => {
  const engine = makeEngine({ seed: populatedSeed() })
  const handlers = createFetchHandlers(engine)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const hasBody = method !== 'DELETE'
    const response = await handlers.metrics(new Request(METRICS_URL, {
      method,
      headers: hasBody ? { 'content-type': 'application/json' } : undefined,
      body: hasBody ? '{}' : undefined,
    }))
    assert.equal(response.status, 405, method + ' must be rejected')
    assert.equal(response.headers.get('allow'), 'GET, HEAD')
    assert.equal(await response.text(), '')
  }
})

test('the route returns in-memory metrics in all four storage states and repeat reads change nothing', async () => {
  const seed = populatedSeed()
  const savedWrites = []
  const savedStore = { writable: () => true, write(blob) { savedWrites.push(blob); return 'saved' } }
  const savedEngine = makeEngine({ seed, store: savedStore })

  const pendingWrites = []
  const pendingStore = { writable: () => true, write(blob) { pendingWrites.push(blob); return new Promise(() => {}) } }
  const pendingEngine = makeEngine({ seed, store: pendingStore, script: [NOTE] })
  assert.equal((await observeTurn(pendingEngine, sessionWith('pending'))).status, 'noted')
  assert.equal(pendingEngine.localMetricsStorageState(), 'pending')

  const unsavedWrites = []
  const unsavedStore = { writable: () => true, write(blob) { unsavedWrites.push(blob); throw new Error('disk full') } }
  const unsavedEngine = makeEngine({ seed, store: unsavedStore, script: [NOTE] })
  assert.equal((await observeTurn(unsavedEngine, sessionWith('unsaved'))).status, 'noted')
  assert.equal(unsavedEngine.localMetricsStorageState(), 'unsaved')

  const unavailableWrites = []
  const unavailableStore = { writable: () => false, write(blob) { unavailableWrites.push(blob); return 'saved' } }
  const unavailableEngine = makeEngine({ seed, store: unavailableStore })

  const cases = [
    ['saved', savedEngine, savedWrites],
    ['pending', pendingEngine, pendingWrites],
    ['unsaved', unsavedEngine, unsavedWrites],
    ['unavailable', unavailableEngine, unavailableWrites],
  ]
  for (const [state, engine, writes] of cases) {
    assert.equal(engine.localMetricsStorageState(), state)
    const beforeSnapshot = engine.localMetricsSnapshot()
    const beforeCounts = parseMetrics(beforeSnapshot)
    const writesBeforeReads = writes.length
    const handlers = createFetchHandlers(engine)
    for (let read = 0; read < 2; read += 1) {
      const response = await get(handlers.metrics)
      assert.equal(response.status, 200, state + ' must still return 200')
      const body = await response.json()
      assert.equal(body.ok, true)
      assert.equal(body.storage.state, state)
      assert.deepEqual(body.metrics, beforeCounts)
    }
    const head = await handlers.metrics(new Request(METRICS_URL, { method: 'HEAD' }))
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    assert.equal(engine.localMetricsSnapshot(), beforeSnapshot, state + ' counts changed on read')
    assert.equal(engine.localMetricsStorageState(), state)
    assert.equal(writes.length, writesBeforeReads, state + ' writes changed on read')
  }
})

test('malformed, oversized, future, and inconsistent stored values return zero v1 with 200', async () => {
  const values = [
    ['malformed', '{'],
    ['non-object', '[]'],
    ['future version', '{"version":99}'],
    ['partially shaped', '{"version":1,"since":5,"updatedAt":0}'],
    ['oversized', 'x'.repeat(MAX_LOCAL_METRICS_CHARS + 1)],
  ]
  for (const [label, seed] of values) {
    const writes = []
    const store = { writable: () => true, write(blob) { writes.push(blob); return 'saved' } }
    const engine = makeEngine({ seed, store })
    const response = await get(createFetchHandlers(engine).metrics)
    assert.equal(response.status, 200, label + ' must not error')
    assert.deepEqual(await response.json(), { ok: true, metrics: emptyMetrics(), storage: { state: 'saved' } }, label)
    assert.equal(writes.length, 0, label + ' must not write on read')
  }
})

test('an unexpected snapshot failure returns the bounded internal error response', async () => {
  const engine = makeEngine()
  engine.localMetricsSnapshot = () => { throw new Error('secret detail') }
  const response = await get(createFetchHandlers(engine).metrics)
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { ok: false, error: 'internal' })
})
