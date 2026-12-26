import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, normalizeConfig } from '../lib/core.js'
import { createMetricsAccumulator, parseMetrics } from '../lib/metrics.js'

const NOW = 1700000000000
const activeEngines = new Set()

after(() => {
  for (const engine of activeEngines) engine.dispose()
})

function normalizedConfig(overrides = {}) {
  return normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, ...overrides }).config
}

function failureChunk(code) {
  return { type: 'finish', reason: { kind: 'error', failure: { message: 'failure ' + code, code } } }
}

function fakeLlm(script = []) {
  const calls = []
  return {
    calls,
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      const reply = script.shift()
      if (reply instanceof Error) {
        return (async function* stream() { throw reply })()
      }
      if (Array.isArray(reply)) {
        return (async function* stream() { for (const chunk of reply) yield chunk })()
      }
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

function freshSession(id) {
  return { id, header: { id }, events: [], lastEvent: undefined }
}

function appendTurn(session, turn, answer) {
  const last = session.events[session.events.length - 1]
  const next = last === undefined ? 1 : last.seq + 1
  session.events.push(userEvent(next, 'question ' + turn), assistantEvent(next + 1, turn, answer), turnEnd(next + 2, turn))
  session.lastEvent = session.events[session.events.length - 1]
}

function sessionWith(id, turns) {
  const session = freshSession(id)
  for (const turn of turns) appendTurn(session, turn.turn, turn.answer)
  return session
}

function appendToolTouch(session, turn, path) {
  const last = session.events[session.events.length - 1]
  const next = last.seq + 1
  session.events.push(
    userEvent(next, 'question ' + turn),
    assistantEvent(next + 1, turn, 'work ' + turn),
    { type: 'tool/call', seq: next + 2, data: { turn, step: 1, callId: 'c' + turn, name: 'edit' } },
    {
      type: 'tool/result',
      seq: next + 3,
      data: {
        turn,
        step: 1,
        message: { role: 'tool', toolCallId: 'c' + turn, content: [{ type: 'text', text: 'RAW' }], isError: false },
        meta: { path },
      },
    },
    turnEnd(next + 4, turn),
  )
  session.lastEvent = session.events[session.events.length - 1]
}

async function observeTurn(engine, session) {
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) return await outcome.promise
  return outcome
}

function metrics(engine) {
  return parseMetrics(engine.localMetricsSnapshot())
}

function outcomeTotal(snapshot) {
  return Object.values(snapshot.reviews.outcomes).reduce((sum, value) => sum + value, 0)
}

async function waitFor(predicate, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function withTimeout(promise, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 1000)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

test('a noted review counts one job, one call, one noted outcome and one shown note; gated turns count nothing', async () => {
  const { engine } = engineWith([
    '{"note":"First finding.","importance":"high"}',
    '{"note":"Second finding.","importance":"high"}',
  ], { cooldownTurns: 2 })
  const session = sessionWith('s1', [{ turn: 1, answer: 'first answer' }])
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 1)
  assert.equal(snapshot.timeMs.reviews.measuredCalls, 1)
  const afterFirst = engine.localMetricsSnapshot()

  appendTurn(session, 2, 'second answer')
  assert.equal((await observeTurn(engine, session)).status, 'cooldown')
  assert.equal(engine.localMetricsSnapshot(), afterFirst)

  appendTurn(session, 3, '')
  assert.equal((await observeTurn(engine, session)).status, 'empty')
  assert.equal(engine.localMetricsSnapshot(), afterFirst)

  appendTurn(session, 4, 'fourth answer')
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 2)
  assert.equal(snapshot.reviews.calls, 2)
  assert.equal(snapshot.reviews.outcomes.noted, 2)
  assert.equal(outcomeTotal(snapshot), 2)
  assert.equal(snapshot.notes.shown, 2)
  assert.equal(snapshot.timeMs.reviews.measuredCalls, 2)
})

test('quiet runtime outcomes keep their raw names in metrics while the engine reports silent', async () => {
  const cases = [
    { name: 'silent', reply: '{"note":null,"importance":null}' },
    { name: 'empty', reply: '' },
    { name: 'unparsed', reply: 'not json at all' },
    { name: 'filtered', reply: '{"note":"N","importance":"high","source":{"path":"src/missing.js"}}' },
  ]
  for (const item of cases) {
    const { engine } = engineWith([item.reply])
    const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
    assert.equal(outcome.status, 'silent', item.name + ' is silent to the engine')
    const snapshot = metrics(engine)
    assert.equal(snapshot.reviews.jobs, 1, item.name)
    assert.equal(snapshot.reviews.calls, 1, item.name)
    assert.equal(snapshot.reviews.outcomes[item.name], 1, item.name)
    for (const other of ['noted', 'silent', 'empty', 'unparsed', 'filtered', 'duplicate', 'suppressed', 'error']) {
      if (other !== item.name) assert.equal(snapshot.reviews.outcomes[other], 0, item.name + ' must not count ' + other)
    }
    assert.equal(snapshot.notes.shown, 0)
    assert.equal(outcomeTotal(snapshot), 1)
  }
})

test('duplicate and suppressed deliveries are recorded under their raw runtime outcomes', async () => {
  const duplicate = '{"note":"Repeat me.","importance":"high"}'
  const { engine, llm } = engineWith([duplicate, duplicate, duplicate])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  appendTurn(session, 2, 'two')
  assert.equal((await observeTurn(engine, session)).status, 'duplicate')
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 2)
  assert.equal(snapshot.reviews.calls, 2)
  assert.equal(snapshot.reviews.outcomes.duplicate, 1)
  assert.equal(snapshot.notes.shown, 1)
  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'knew_it'), true)
  const afterResolve = engine.localMetricsSnapshot()
  appendTurn(session, 3, 'three')
  // The duplicate grew the quiet streak, so this turn is gated and must not count.
  assert.equal((await observeTurn(engine, session)).status, 'cooldown')
  assert.equal(engine.localMetricsSnapshot(), afterResolve)
  appendTurn(session, 4, 'four')
  assert.equal((await observeTurn(engine, session)).status, 'suppressed')
  snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 3)
  assert.equal(snapshot.reviews.calls, 3)
  assert.equal(snapshot.reviews.outcomes.suppressed, 1)
  assert.equal(snapshot.notes.shown, 1)
  assert.equal(snapshot.notes.knew_it, 1)
  assert.equal(outcomeTotal(snapshot), 3)
  assert.equal(llm.calls.length, 3)
})

test('a full note budget skips the review gate without a job, call, outcome, or shown note', async () => {
  const replies = Array.from({ length: 12 }, (_, index) => JSON.stringify({
    note: 'Finding ' + (index + 1) + '.',
    importance: 'high',
  }))
  const { engine, llm } = engineWith(replies, { maxReviewerCallsPerHour: 60 })
  const session = freshSession('s1')
  for (let turn = 1; turn <= 12; turn += 1) {
    appendTurn(session, turn, 'answer ' + turn)
    assert.equal((await observeTurn(engine, session)).status, 'noted')
  }
  assert.equal(engine.notes('s1').length, 12)
  const before = metrics(engine)
  assert.equal(before.reviews.jobs, 12)
  assert.equal(before.reviews.calls, 12)
  assert.equal(before.notes.shown, 12)
  assert.equal(outcomeTotal(before), 12)
  assert.equal(llm.calls.length, 12)

  appendTurn(session, 13, 'answer 13')
  assert.equal((await observeTurn(engine, session)).status, 'budget')
  const after = metrics(engine)
  assert.equal(after.reviews.jobs, before.reviews.jobs)
  assert.equal(after.reviews.calls, before.reviews.calls)
  assert.deepEqual(after.reviews.outcomes, before.reviews.outcomes)
  assert.equal(after.reviews.outcomes.budget, 0)
  assert.equal(after.notes.shown, 12)
  assert.equal(outcomeTotal(after), 12)
  assert.equal(llm.calls.length, 12)
})

test('an unknown runtime delivery status maps to other without widening the schema', async () => {
  const { engine } = engineWith(['{"note":"Unstored.","importance":"high"}'], {}, {
    runtimeOptions: { onNote: () => 'future_status' },
  })
  const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'future_status')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.notes.shown, 0)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.reviews.outcomes.other, 1)
  assert.equal(snapshot.reviews.outcomes.budget, 0)
  assert.equal(snapshot.reviews.outcomes.queue_full, 0)
  assert.equal(engine.localMetricsSnapshot().includes('future_status'), false)
})

test('a permanent stream failure records halted', async () => {
  const { engine } = engineWith([[failureChunk('INVALID_CREDENTIAL')]])
  const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'halted')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.halted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 0)
})

test('dispose during an in-flight stream settles the job once as aborted and keeps the call', async () => {
  let started = false
  let release
  const llm = {
    calls: [],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      this.calls.push(options)
      return (async function* stream() {
        started = true
        await new Promise((resolve) => { release = resolve })
        yield { type: 'text-delta', index: 0, text: '{"note":"late","importance":"high"}' }
      })()
    },
  }
  const { engine } = engineWith([], {}, { llm })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const pending = observeTurn(engine, session)
  await waitFor(() => started && metrics(engine).reviews.calls === 1, 'stream did not start')
  let settled = false
  const tracked = pending.then((value) => { settled = true; return value })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(settled, false)
  engine.dispose()
  const outcome = await tracked
  if (release) release()
  assert.equal(outcome.status, 'aborted')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.aborted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 0)
})

test('a route that arrives after dispose settles the job once as disposed', async () => {
  const gate = deferred()
  const { engine, llm } = engineWith([], {}, { resolveRoute: () => gate.promise })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const pending = observeTurn(engine, session)
  await waitFor(() => metrics(engine).reviews.jobs === 1, 'job did not start')
  assert.equal(metrics(engine).reviews.calls, 0)
  engine.dispose()
  gate.resolve({ provider: 'p', model: 'm' })
  const outcome = await pending
  assert.equal(outcome.status, 'disposed')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.disposed, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 0)
  assert.equal(llm.calls.length, 0)
})

test('route timeout and a null route count a job and unroutable with no call', async () => {
  const timed = engineWith([], {}, { resolveRoute: () => new Promise(() => {}), routeDeadlineMs: 10 })
  assert.equal((await observeTurn(timed.engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))).status, 'unroutable')
  let snapshot = metrics(timed.engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.unroutable, 1)
  assert.equal(outcomeTotal(snapshot), 1)

  const nullRoute = engineWith([], {}, { resolveRoute: () => Promise.resolve(null) })
  assert.equal((await observeTurn(nullRoute.engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))).status, 'unroutable')
  snapshot = metrics(nullRoute.engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.unroutable, 1)
  assert.equal(outcomeTotal(snapshot), 1)
})

test('a route without a stream function counts a job and unroutable with no call', async () => {
  const llmWithoutStream = {
    calls: [],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
  }
  const { engine } = engineWith([], {}, {
    llm: llmWithoutStream,
    resolveRoute: () => Promise.resolve({ provider: 'p', model: 'm' }),
  })
  assert.equal((await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))).status, 'unroutable')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.unroutable, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(llmWithoutStream.calls.length, 0)
})

test('a review-level exception records one error outcome and never two', async () => {
  const { engine, errors } = engineWith(['{"note":"Never reached.","importance":"high"}'], {}, {
    now: () => { throw new Error('clock unavailable') },
  })
  assert.equal((await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))).status, 'error')
  assert.equal(errors.length, 1)
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.error, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 0)
})

test('a transient failure that succeeds on retry counts two calls and one noted outcome', async () => {
  const { engine, llm } = engineWith(
    [[failureChunk('TIMEOUT')], '{"note":"Recovered.","importance":"high"}'],
    {},
    { runtimeOptions: { retryDelayMs: 1 } },
  )
  const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'noted')
  assert.equal(llm.calls.length, 2)
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 2)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 1)
})

test('a retryable failure repeated settles one dropped outcome after two calls', async () => {
  const { engine, llm } = engineWith(
    [[failureChunk('TIMEOUT')], [failureChunk('TIMEOUT')]],
    {},
    { runtimeOptions: { retryDelayMs: 1 } },
  )
  const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'silent')
  assert.equal(llm.calls.length, 2)
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 2)
  assert.equal(snapshot.reviews.outcomes.dropped, 1)
  assert.equal(snapshot.reviews.outcomes.silent, 0)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 0)
})

test('a throwing iterator property getter settles one dropped outcome and admits the next review', async () => {
  const cases = [
    {
      name: 'async iterator getter',
      source() {
        return { get [Symbol.asyncIterator]() { throw new Error('async iterator getter failed') } }
      },
    },
    {
      name: 'sync iterator getter',
      source() {
        return { [Symbol.asyncIterator]: undefined, get [Symbol.iterator]() { throw new Error('iterator getter failed') } }
      },
    },
  ]
  for (const entry of cases) {
    let calls = 0
    const llm = {
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream() {
        calls += 1
        if (calls === 1) return entry.source()
        return (async function* stream() {
          yield { type: 'text-delta', index: 0, text: '{"note":"Recovered after the getter threw.","importance":"high"}' }
        })()
      },
    }
    const { engine } = engineWith([], {}, { llm })
    const session = sessionWith('getter-' + calls + '-' + entry.name, [{ turn: 1, answer: 'first' }])
    const first = await withTimeout(observeTurn(engine, session), entry.name + ': the first review stayed busy')
    assert.equal(first.status, 'silent', entry.name + ': the dropped outcome maps to silent')
    assert.equal(calls, 1, entry.name + ': the getter failure consumed one call')
    let snapshot = metrics(engine)
    assert.equal(snapshot.reviews.jobs, 1, entry.name + ': one job was counted')
    assert.equal(snapshot.reviews.calls, 1, entry.name + ': one call was counted')
    assert.equal(snapshot.reviews.outcomes.dropped, 1, entry.name + ': one dropped outcome was recorded')
    assert.equal(outcomeTotal(snapshot), 1, entry.name + ': exactly one terminal outcome was recorded')

    appendTurn(session, 2, 'second')
    const duringCooldown = await withTimeout(observeTurn(engine, session), entry.name + ': the review after the failure stayed busy')
    assert.equal(duringCooldown.status, 'cooldown', entry.name + ': the dropped outcome keeps its normal adaptive cooldown')
    assert.equal(calls, 1, entry.name + ': a cooldown turn makes no model call')
    appendTurn(session, 3, 'third')
    const next = await withTimeout(observeTurn(engine, session), entry.name + ': the next review stayed busy')
    assert.equal(next.status, 'noted', entry.name + ': the next review was admitted')
    assert.equal(calls, 2, entry.name + ': the next review made its call')
    snapshot = metrics(engine)
    assert.equal(snapshot.reviews.jobs, 2, entry.name + ': two jobs were counted')
    assert.equal(snapshot.reviews.calls, 2, entry.name + ': two calls were counted')
    assert.equal(snapshot.reviews.outcomes.dropped, 1, entry.name + ': the dropped outcome stayed singular')
    assert.equal(snapshot.reviews.outcomes.noted, 1, entry.name + ': the next outcome was recorded')
    assert.equal(outcomeTotal(snapshot), 2, entry.name + ': the next review recorded its terminal outcome')
    assert.equal(snapshot.notes.shown, 1, entry.name + ': the next review showed its note')
  }
})

test('a quota-paused review stays unsettled and resume settles it once', async () => {
  const { engine, llm } = engineWith(
    [[failureChunk('RATE_LIMIT')], '{"note":"After resume.","importance":"high"}'],
    {},
    { runtimeOptions: { retryDelayMs: 1 } },
  )
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const pending = observeTurn(engine, session)
  await waitFor(() => metrics(engine).reviews.calls === 1, 'quota call was not counted')
  let settled = false
  const tracked = pending.then((value) => { settled = true; return value })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(settled, false, 'the quota-paused job promise stays pending')
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(outcomeTotal(snapshot), 0)
  assert.equal(snapshot.notes.shown, 0)
  assert.equal(engine.resume('s1'), true)
  const outcome = await tracked
  assert.equal(outcome.status, 'noted')
  assert.equal(llm.calls.length, 2)
  snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 2)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(snapshot.notes.shown, 1)
})

test('disposing a quota-paused review settles it once as aborted and keeps the paid call', async () => {
  const { engine, llm } = engineWith([[failureChunk('RATE_LIMIT')]])
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const pending = observeTurn(engine, session)
  await waitFor(() => metrics(engine).reviews.calls === 1, 'quota call was not counted')
  let settled = false
  const tracked = pending.then((value) => { settled = true; return value })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(settled, false, 'the quota-paused job promise stays pending')
  engine.dispose()
  const outcome = await tracked
  assert.equal(outcome.status, 'aborted')
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.aborted, 1)
  assert.equal(outcomeTotal(snapshot), 1)
  assert.equal(llm.calls.length, 1)
})

test('notes.shown counts delivered notes and each accepted resolution counts once', async () => {
  const texts = ['Alpha finding.', 'Beta finding.', 'Gamma finding.', 'Delta finding.']
  const script = texts.map((note) => JSON.stringify({ note, importance: 'high' }))
  const { engine } = engineWith(script)
  const session = freshSession('s1')
  for (let index = 0; index < 4; index += 1) {
    appendTurn(session, index + 1, 'answer ' + (index + 1))
    assert.equal((await observeTurn(engine, session)).status, 'noted')
  }
  assert.equal(metrics(engine).notes.shown, 4)
  const active = engine.notes('s1')
  assert.equal(active.length, 4)
  const [alpha, beta, gamma, delta] = active
  assert.equal(engine.resolve('s1', alpha.id, 'forgotten'), false)
  assert.equal(engine.resolve('s1', alpha.id, 'DISMISSED'), false)
  assert.equal(engine.resolve('s1', 'missing-note', 'thanks'), false)
  assert.equal(engine.resolve('missing-session', alpha.id, 'thanks'), false)
  assert.equal(engine.resolve('s1', undefined, 'thanks'), false)
  assert.deepEqual(metrics(engine).notes, { shown: 4, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 })
  assert.equal(engine.resolve('s1', alpha.id, 'thanks'), true)
  assert.equal(engine.resolve('s1', alpha.id, 'thanks'), false)
  assert.equal(engine.resolve('s1', alpha.id, 'dismissed'), false)
  assert.equal(engine.resolve('s1', beta.id, 'added_to_chat'), true)
  assert.equal(engine.resolve('s1', gamma.id, 'knew_it'), true)
  assert.equal(engine.resolve('s1', delta.id, 'dismissed'), true)
  assert.equal(engine.resolve('s1', delta.id, 'dismissed'), false)
  assert.deepEqual(metrics(engine).notes, { shown: 4, thanks: 1, added_to_chat: 1, knew_it: 1, dismissed: 1, auto_closed: 0 })
  const before = engine.localMetricsSnapshot()
  assert.equal(engine.annotateDismissReason('s1', delta.id, 'not_relevant'), true)
  assert.equal(engine.localMetricsSnapshot(), before)
  assert.equal(engine.dismissReasonCount('not_relevant'), 1)
})

test('auto-closing a note counts once and never again for an already resolved note', async () => {
  const { engine } = engineWith(['{"note":"Guard the write.","importance":"high","source":{"path":"src/touched.js"}}'])
  const session = freshSession('s1')
  appendTurn(session, 1, 'The fix is in src/touched.js, done.')
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  const id = engine.history('s1')[0].id
  assert.equal(metrics(engine).notes.auto_closed, 0)
  appendToolTouch(session, 2, 'src/touched.js')
  await observeTurn(engine, session)
  const entry = engine.history('s1').find((note) => note.id === id)
  assert.equal(entry.resolved, true)
  assert.equal(entry.resolution, 'auto_closed')
  let snapshot = metrics(engine)
  assert.equal(snapshot.notes.auto_closed, 1)
  assert.equal(snapshot.notes.shown, 1)
  appendToolTouch(session, 3, 'src/touched.js')
  await observeTurn(engine, session)
  snapshot = metrics(engine)
  assert.equal(snapshot.notes.auto_closed, 1)
  assert.equal(snapshot.notes.shown, 1)
})

test('forget, updateConfig, and dispose keep the accumulator; valid seeds survive and invalid seeds zero', async () => {
  const seedAccumulator = createMetricsAccumulator('', { now: () => NOW, monotonicNow: () => 10 })
  seedAccumulator.recordReviewJob()
  const seedMeter = seedAccumulator.beginReviewCall()
  seedMeter.finish()
  seedAccumulator.recordReviewOutcome('silent')
  seedAccumulator.recordNoteShown()
  const seed = seedAccumulator.serialized()
  const seedDoc = parseMetrics(seed)
  assert.equal(seedDoc.reviews.jobs, 1)

  const { engine } = engineWith(['{"note":"New finding.","importance":"high"}'], {}, { localMetrics: seed })
  assert.deepEqual(parseMetrics(engine.localMetricsSnapshot()), seedDoc)
  assert.equal(engine.localMetricsSnapshot(), seed)
  const outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'noted')
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, seedDoc.reviews.jobs + 1)
  assert.equal(snapshot.reviews.calls, seedDoc.reviews.calls + 1)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.equal(snapshot.reviews.outcomes.silent, seedDoc.reviews.outcomes.silent)
  assert.equal(snapshot.notes.shown, seedDoc.notes.shown + 1)
  const beforeForget = engine.localMetricsSnapshot()
  assert.equal(engine.forget('s1'), true)
  assert.equal(engine.localMetricsSnapshot(), beforeForget)
  engine.updateConfig({ ...engine.config(), additionalInstructions: 'Be terse.' })
  assert.equal(engine.localMetricsSnapshot(), beforeForget)
  engine.dispose()
  assert.equal(engine.localMetricsSnapshot(), beforeForget)

  const invalid = engineWith([], {}, { localMetrics: '{"version":99}' }).engine
  const invalidDoc = parseMetrics(invalid.localMetricsSnapshot())
  assert.deepEqual(invalidDoc, parseMetrics(''))
  assert.equal(invalidDoc.since, 0)
  assert.equal(invalidDoc.updatedAt, 0)
  assert.equal(outcomeTotal(invalidDoc), 0)
})

test('a throwing metrics monotonic clock does not break review or resolution', async () => {
  const { engine } = engineWith(['{"note":"Still shown.","importance":"high"}'], {}, {
    monotonicNow: () => { throw new Error('monotonic clock unavailable') },
  })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.equal(snapshot.notes.shown, 1)
  assert.equal(snapshot.timeMs.reviews.measuredCalls, 1)
  assert.equal(snapshot.timeMs.reviews.totalMs, 0)
  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'thanks'), true)
  snapshot = metrics(engine)
  assert.equal(snapshot.notes.thanks, 1)
  assert.equal(engine.notes('s1').length, 0)
})

test('a throwing metrics beginReviewCall falls back to an unmetered review', async () => {
  const { engine } = engineWith(['{"note":"Still noted.","importance":"high"}'], {}, {
    metricsFactory: (seed, options) => ({
      ...createMetricsAccumulator(seed, options),
      beginReviewCall() {
        throw new Error('beginReviewCall failed')
      },
    }),
  })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)
  const snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 0)
  assert.equal(snapshot.reviews.outcomes.noted, 1)
  assert.deepEqual(snapshot.timeMs.reviews, { totalMs: 0, measuredCalls: 0 })
  assert.equal(snapshot.tokens.reviews.inputTokens.reported, 0)
})

test('a metrics recordMetric throw does not break review, Explain, or resolution', async () => {
  const { engine, errors } = engineWith(
    ['{"note":"Keep working.","importance":"high"}', '{"explanation":"The cache stays useful."}'],
    {},
    {
      metricsFactory: (seed, options) => ({
        ...createMetricsAccumulator(seed, options),
        recordReviewOutcome() {
          throw new Error('recordReviewOutcome failed')
        },
        recordReaction() {
          throw new Error('recordReaction failed')
        },
        recordExplainOutcome() {
          throw new Error('recordExplainOutcome failed')
        },
      }),
    },
  )
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  assert.equal((await observeTurn(engine, session)).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)
  let snapshot = metrics(engine)
  assert.equal(snapshot.reviews.jobs, 1)
  assert.equal(snapshot.reviews.calls, 1)
  assert.equal(snapshot.reviews.outcomes.noted, 0)
  assert.equal(snapshot.notes.shown, 1)

  const noteId = engine.notes('s1')[0].id
  const explained = await engine.explain('s1', noteId)
  assert.deepEqual(explained, { ok: true, cached: false, explanation: 'The cache stays useful.' })
  snapshot = metrics(engine)
  assert.equal(snapshot.explain.calls, 1)
  assert.equal(snapshot.explain.outcomes.ok, 0)
  assert.equal(snapshot.timeMs.explain.measuredCalls, 1)

  assert.equal(engine.resolve('s1', noteId, 'thanks'), true)
  assert.equal(engine.notes('s1').length, 0)
  snapshot = metrics(engine)
  assert.equal(snapshot.notes.shown, 1)
  assert.equal(Object.values(snapshot.notes).reduce((sum, value) => sum + value, 0), 1)
  assert.deepEqual(errors, [])
})

test('a metrics serialization failure does not break review or resolution', async () => {
  const { engine } = engineWith(['{"note":"Still noted.","importance":"high"}'])
  const original = JSON.stringify
  let outcome
  let resolved
  try {
    JSON.stringify = () => { throw new Error('stringify failed') }
    outcome = await observeTurn(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
    resolved = engine.resolve('s1', engine.notes('s1')[0].id, 'thanks')
  } finally {
    JSON.stringify = original
  }
  assert.equal(outcome.status, 'noted')
  assert.equal(resolved, true)
  const snapshot = metrics(engine)
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.notes.shown, 0)
  assert.equal(engine.notes('s1').length, 0)
})
