import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, LIMITS, createEngine, groundVerdict, normalizeConfig, parseVerdict } from '../lib/core.js'
import { seenHash } from '../lib/feedback.js'

const CONFIGURED = normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config

function turnEnd(seq, turn, kind = 'completed') {
  return { type: 'turn/end', seq, data: { turn, reason: { kind } } }
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

function assistantEvent(seq, turn, text) {
  return {
    type: 'assistant/message',
    seq,
    data: {
      turn,
      step: 0,
      message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
      stream: [],
    },
  }
}

/** Build one completed turn with a meaningful tool episode and a capsule path. */
function episodeSession(id, options = {}) {
  const answer = options.answer === undefined ? 'work' : options.answer
  const metaPath = options.metaPath === undefined ? 'src/touched.js' : options.metaPath
  const events = [
    userEvent(1, options.question === undefined ? 'run the checks' : options.question),
    assistantEvent(2, 1, answer),
    { type: 'tool/call', seq: 3, data: { turn: 1, step: 1, callId: 'c1', name: 'edit' } },
    {
      type: 'tool/result',
      seq: 4,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'RAW' }], isError: false },
        meta: { path: metaPath },
      },
    },
    turnEnd(5, 1),
  ]
  return { id, header: { id }, events, lastEvent: events[4] }
}

/** Build a session whose log ends with the given turn/end event. */
function sessionWith(id, turns, header = {}) {
  const events = []
  let seq = 1
  for (const turn of turns) {
    events.push(userEvent(seq += 1, turn.question || `question ${turn.turn}`))
    if (turn.answer !== undefined) events.push(assistantEvent(seq += 1, turn.turn, turn.answer))
    events.push(turnEnd(seq += 1, turn.turn, turn.kind || 'completed'))
  }
  return {
    id,
    header: { id, ...header },
    events,
    lastEvent: events[events.length - 1],
  }
}

function fakeLlm(script = []) {
  const calls = []
  const resolveCalls = []
  const llm = {
    calls,
    resolveCalls,
    efforts: undefined,
    resolveModelInfo(provider, model) {
      resolveCalls.push([provider, model])
      return Promise.resolve({ provider, id: model, name: model, reasoning: llm.efforts })
    },
    stream(options) {
      calls.push(options)
      const reply = script.shift()
      if (reply instanceof Error) {
        return (async function* stream() {
          throw reply
        })()
      }
      const text = reply === undefined ? '{"note":null,"importance":null}' : reply
      return (async function* stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
      })()
    },
  }
  return llm
}

function engineWith(script, overrides = {}) {
  const llm = fakeLlm(script)
  const errors = []
  const engine = createEngine({
    config: { ...CONFIGURED, ...overrides },
    getLlm: () => llm,
    now: () => 1700000000000,
    onError: (error) => errors.push(error),
  })
  return { engine, llm, errors }
}

async function observeAndSettle(engine, session) {
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) return await outcome.promise
  return outcome
}

/** Poll until a predicate holds; the runtime drains across macrotasks. */
async function waitFor(predicate, attempts = 500) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('condition was never reached')
}

test('a real Session is read through snapshotEvents(), not a private events field', async () => {
  const { engine, llm, errors } = engineWith(['{"note":"N","importance":"high"}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  // A live Session exposes no public events array; the supported read is
  // snapshotEvents(). Rebuild the double in that shape so the reviewer path is
  // exercised the way the host actually calls it.
  const live = {
    header: { id: 's1' },
    snapshotEvents: () => session.events,
    lastEvent: session.lastEvent,
  }
  const outcome = await observeAndSettle(engine, live)
  assert.equal(outcome.status, 'noted')
  assert.equal(engine.notes('s1').length, 1)
  assert.equal(llm.calls.length, 1)
  assert.deepEqual(errors, [])
})

test('a Session whose log accessor is unavailable is never reviewed', async () => {
  const { engine, llm } = engineWith(['{"note":"N","importance":"high"}'])
  const real = sessionWith('s2', [{ turn: 1, answer: 'work' }])
  const hostile = {
    header: { id: 's2' },
    snapshotEvents() {
      throw new Error('log unavailable')
    },
    lastEvent: real.lastEvent,
  }
  const outcome = await observeAndSettle(engine, hostile)
  assert.equal(outcome.status, 'empty')
  assert.equal(llm.calls.length, 0)
})

test('the event feed keeps one window and reads the committed log once', async () => {
  const { engine, llm } = engineWith([
    '{"note":"feed note one","importance":"high"}',
    '{"note":"feed note two","importance":"high"}',
  ], { minDeltaChars: 0, cooldownTurns: 1 })

  const events = []
  let snapshotCalls = 0
  const session = {
    header: { id: 'feed' },
    snapshotEvents() {
      snapshotCalls += 1
      return events.slice()
    },
  }
  const feed = (event) => {
    events.push(event)
    return engine.observe(session, event)
  }

  feed(userEvent(1, 'first question'))
  feed(assistantEvent(2, 1, 'first answer'))
  const first = feed(turnEnd(3, 1))
  assert.equal(first.status, 'reviewing')
  await first.promise
  assert.equal(snapshotCalls, 1)

  feed(userEvent(4, 'second question'))
  feed(assistantEvent(5, 2, 'second answer'))
  const second = feed(turnEnd(6, 2))
  assert.equal(second.status, 'reviewing')
  await second.promise
  assert.equal(snapshotCalls, 1, 'a contiguous feed never re-reads the log')
  assert.equal(engine.notes('feed').length, 2)
  assert.equal(llm.calls.length, 2)
})

test('a feed gap recovers the committed log once and stays correct', async () => {
  const { engine } = engineWith([
    '{"note":"resumed finding","importance":"high"}',
    '{"note":"after the gap","importance":"critical"}',
  ], { minDeltaChars: 0, cooldownTurns: 1 })

  const events = []
  let snapshotCalls = 0
  const session = {
    header: { id: 'gap' },
    snapshotEvents() {
      snapshotCalls += 1
      return events.slice()
    },
  }
  const feed = (event) => {
    events.push(event)
    return engine.observe(session, event)
  }

  // History published before this engine mounted.
  events.push(userEvent(1, 'resumed question'), assistantEvent(2, 1, 'resumed answer'))
  const resumed = feed(turnEnd(3, 1))
  assert.equal(resumed.status, 'reviewing')
  await resumed.promise
  assert.equal(snapshotCalls, 1)

  // A committed event this listener never observed creates a real gap.
  events.push(userEvent(4, 'gap question'))
  const gap = feed(assistantEvent(5, 2, 'gap answer'))
  assert.equal(gap.status, 'ignored')
  const outcome = feed(turnEnd(6, 2))
  assert.equal(outcome.status, 'reviewing')
  await outcome.promise
  assert.equal(snapshotCalls, 2, 'a gap triggers exactly one recovery read')
  assert.equal(engine.notes('gap').length, 2)
})

test('an unconfigured reviewer is completely inert and never calls the model', async () => {
  const llm = fakeLlm(['{"note":"should never run","importance":"critical"}'])
  const engine = createEngine({ config: normalizeConfig({ provider: '', model: '' }).config, getLlm: () => llm })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const outcome = engine.observe(session, session.lastEvent)
  assert.equal(outcome.status, 'inert')
  assert.equal(llm.calls.length, 0)
  assert.deepEqual(engine.notes('s1'), [])
})

test('subagent child sessions and non-completed turns are ignored', async () => {
  const { engine, llm } = engineWith(['{"note":"N","importance":"high"}'])
  const child = sessionWith('child', [{ turn: 1, answer: 'work' }], { origin: 'subagent' })
  assert.equal((await observeAndSettle(engine, child)).status, 'ignored')
  const delegated = sessionWith('deep', [{ turn: 1, answer: 'work' }], { delegationDepth: 1 })
  assert.equal((await observeAndSettle(engine, delegated)).status, 'ignored')
  const aborted = sessionWith('s1', [{ turn: 1, answer: 'work', kind: 'aborted' }])
  assert.equal((await observeAndSettle(engine, aborted)).status, 'ignored')
  assert.equal(llm.calls.length, 0)
})

test('a silent or malformed reviewer reply is dropped quietly', async () => {
  for (const reply of ['{"note":null,"importance":null}', 'not json at all', '{"note":"x","importance":"low"}']) {
    const { engine, errors } = engineWith([reply])
    const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
    const outcome = await observeAndSettle(engine, session)
    assert.equal(outcome.status, 'silent')
    assert.deepEqual(engine.notes('s1'), [])
    assert.deepEqual(errors, [])
  }
})


test('a stream of non-text and malformed chunks stays silent', async () => {
  const calls = []
  const errors = []
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => ({
      resolveModelInfo: async () => ({}),
      stream(options) {
        calls.push(options)
        return (async function* stream() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'reasoning-delta', index: 0, text: 'hidden reasoning' }
          yield { type: 'tool-call', index: 0, id: 't1', name: 'x', arguments: '{}' }
          yield null
          yield { type: 'text-delta', index: 1, text: 'still not json' }
        })()
      },
    }),
    onError: (error) => errors.push(error),
  })
  const outcome = await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'silent')
  assert.deepEqual(engine.notes('s1'), [])
  assert.equal(calls.length, 1)
  assert.deepEqual(errors, [])
})

test('a valid high or critical reply becomes one session-scoped note', async () => {
  const { engine } = engineWith(['{"note":"Rotate the key.","importance":"critical"}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const outcome = await observeAndSettle(engine, session)
  assert.equal(outcome.status, 'noted')
  assert.equal(outcome.note.importance, 'critical')
  assert.deepEqual(engine.notes('s1'), [
    { id: outcome.note.id, note: 'Rotate the key.', importance: 'critical', createdAt: 1700000000000, kind: 'unclassified', provenance: { mode: 'balanced', kind: 'unclassified', instructionsApplied: false, customPromptApplied: false } },
  ])
})

test('the reviewer is called once, without tools, and with bounded options', async () => {
  const { engine, llm } = engineWith(['{"note":"N","importance":"high"}'], { maxTokens: 333, maxContextMessages: 2 })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  await observeAndSettle(engine, session)
  assert.equal(llm.calls.length, 1)
  const options = llm.calls[0]
  assert.equal(options.provider, 'p')
  assert.equal(options.model, 'm')
  assert.equal(options.maxTokens, 333)
  assert.equal(options.temperature, 0)
  assert.equal(options.tools, undefined)
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.reasoningEffort, undefined)
  assert.equal(llm.resolveCalls.length, 1)
})

test("reasoningEffort is 'off' only when the model advertises it", async () => {
  const advertised = engineWith(['{"note":"N","importance":"high"}'])
  advertised.llm.efforts = { efforts: [{ id: 'low', name: 'Low' }, { id: 'off', name: 'Off' }], defaultEffort: 'low' }
  await observeAndSettle(advertised.engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(advertised.llm.calls[0].reasoningEffort, 'off')

  const notAdvertised = engineWith(['{"note":"N","importance":"high"}'])
  notAdvertised.llm.efforts = { efforts: [{ id: 'high', name: 'High' }] }
  await observeAndSettle(notAdvertised.engine, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(notAdvertised.llm.calls[0].reasoningEffort, undefined)
})

test('the same advice is deduplicated across turns', async () => {
  const { engine } = engineWith([
    '{"note":"Use HTTPS for the callback.","importance":"high"}',
    '{"note":"use https for the callback","importance":"high"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  session.events.push(userEvent(90, 'more'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'duplicate')
  assert.equal(engine.notes('s1').length, 1)
})

test('cooldownTurns spaces reviews out while later turns still pass the gate', async () => {
  const script = []
  for (let index = 0; index < 4; index += 1) script.push(`{"note":"unique note ${index}","importance":"high"}`)
  const { engine, llm } = engineWith(script, { cooldownTurns: 3 })

  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'cooldown')

  session.events.push(userEvent(93, 'q3'), assistantEvent(94, 3, 'three'), turnEnd(95, 3))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'cooldown')

  session.events.push(userEvent(96, 'q4'), assistantEvent(97, 4, 'four'), turnEnd(98, 4))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  assert.equal(llm.calls.length, 2)
  assert.equal(engine.notes('s1').length, 2)
})

test('the accumulated-delta gate blocks a thin turn until enough text accumulates', async () => {
  const { engine, llm } = engineWith(['{"note":"N","importance":"high"}'], { minDeltaChars: 500 })
  const session = sessionWith('s1', [{ turn: 1, answer: 'short' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'delta')

  session.events.push(userEvent(90, 'x'.repeat(600)), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(llm.calls.length, 1)
})

test('a turn that produced no visible output is never reviewed', async () => {
  const { engine, llm } = engineWith(['{"note":"N","importance":"high"}'])
  const session = sessionWith('s1', [{ turn: 1 }])
  assert.equal((await observeAndSettle(engine, session)).status, 'empty')
  assert.equal(llm.calls.length, 0)
})


test('a tool-event flood after the answer never hides a completed turn', async () => {
  const { engine, llm } = engineWith(['{"note":"flooded","importance":"high"}'], { minDeltaChars: 0, cooldownTurns: 1 })
  const events = []
  const session = { header: { id: 'flood' }, snapshotEvents: () => events.slice() }
  const feed = (event) => {
    events.push(event)
    return engine.observe(session, event)
  }

  feed(userEvent(1, 'question'))
  feed(assistantEvent(2, 1, 'the visible answer'))
  // Far more non-message events than the raw window holds, all inside turn 1.
  const flood = LIMITS.maxBufferedEvents + 500
  for (let index = 0; index < flood; index += 1) {
    feed({ type: 'tool/result', seq: 3 + index, data: { index } })
  }
  const outcome = feed(turnEnd(3 + flood, 1))
  assert.equal(outcome.status, 'reviewing')
  const result = await outcome.promise
  assert.equal(result.status, 'noted')
  assert.equal(engine.notes('flood').length, 1)
  const prompt = llm.calls[0].messages[0].content[0].text
  assert.ok(prompt.includes('the visible answer'), 'the current answer must survive the flood in the excerpt')
})

test('a tool-event flood already committed at seed time never hides the turn', async () => {
  const { engine, llm } = engineWith(['{"note":"seeded","importance":"critical"}'], { minDeltaChars: 0, cooldownTurns: 1 })
  const flood = LIMITS.maxBufferedEvents + 500
  const events = [userEvent(1, 'question'), assistantEvent(2, 1, 'the seeded answer')]
  for (let index = 0; index < flood; index += 1) {
    events.push({ type: 'tool/result', seq: 3 + index, data: { index } })
  }
  events.push(turnEnd(3 + flood, 1))
  const session = {
    header: { id: 'seedflood' },
    events,
    lastEvent: events[events.length - 1],
    snapshotEvents: () => events.slice(),
  }
  const outcome = engine.observe(session, session.lastEvent)
  assert.equal(outcome.status, 'reviewing')
  const result = await outcome.promise
  assert.equal(result.status, 'noted')
  const prompt = llm.calls[0].messages[0].content[0].text
  assert.ok(prompt.includes('the seeded answer'), 'the seeded answer must be derived from the full snapshot')
})

test('notes are scoped per session and dismissal is session-scoped', async () => {
  const { engine } = engineWith([
    '{"note":"first","importance":"high"}',
    '{"note":"second","importance":"critical"}',
  ])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  await observeAndSettle(engine, sessionWith('s2', [{ turn: 1, answer: 'one' }]))

  assert.equal(engine.notes('s1').length, 1)
  assert.equal(engine.notes('s2').length, 1)
  assert.equal(engine.status('s1').session.noteCount, 1, 'status counts a pending note')
  assert.notEqual(engine.notes('s1')[0].id, engine.notes('s2')[0].id)

  const id = engine.notes('s1')[0].id
  assert.equal(engine.dismiss('s1', id), true)
  assert.equal(engine.dismiss('s1', id), false)
  assert.deepEqual(engine.notes('s1'), [])
  assert.equal(engine.status('s1').session.noteCount, 0, 'a dismissed note is no longer pending')
  assert.equal(engine.status('s2').session.noteCount, 1, 'dismissal stays session-scoped')
  assert.equal(engine.notes('s2').length, 1)
  assert.equal(engine.dismiss('s2', id), false)
  assert.equal(engine.dismiss('unknown', id), false)
})

test('a source persists per note through storage and dismissal and never reaches status', async () => {
  const { engine } = engineWith([
    '{"note":"Guard the write.","importance":"high","source":{"path":"src/store.js","line":42}}',
    '{"note":"A second finding.","importance":"high"}',
  ])
  // D1: the source path and its line marker must be grounded in the excerpt.
  const session = sessionWith('s1', [{ turn: 1, answer: 'The write is in src/store.js:42.' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  const stored = engine.notes('s1')
  assert.equal(stored.length, 2)
  assert.deepEqual(stored[0].source, { path: 'src/store.js', line: 42 })
  assert.equal(stored[1].source, undefined, 'a finding without a source stores none')

  const snapshot = JSON.stringify(engine.status('s1'))
  assert.equal(snapshot.includes('src/store.js'), false, 'status never exposes a source path')
  assert.equal(snapshot.includes('Guard the write.'), false, 'status never exposes note text')

  assert.equal(engine.dismiss('s1', stored[0].id), true)
  assert.equal(engine.notes('s1').length, 1)
  assert.deepEqual(engine.notes('s1')[0].source, undefined, 'dismissing one note leaves the other untouched')
})

test('an action persists per note through storage and history and never reaches status', async () => {
  const { engine } = engineWith([
    '{"note":"Guard the write.","importance":"high","source":{"path":"src/store.js","line":42},"action":"Fix the store write and add a regression test."}',
    '{"note":"A second finding.","importance":"high"}',
  ])
  // D1: the source path and its line marker must be grounded in the excerpt.
  const session = sessionWith('s1', [{ turn: 1, answer: 'The write is in src/store.js:42.' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  const stored = engine.notes('s1')
  assert.equal(stored[0].action, 'Fix the store write and add a regression test.')
  assert.deepEqual(stored[0].source, { path: 'src/store.js', line: 42 })
  assert.equal(stored[1].action, undefined, 'a finding without an action stores none')

  const snapshot = JSON.stringify(engine.status('s1'))
  assert.equal(snapshot.includes('Fix the store write'), false, 'status never exposes an action')
  assert.equal(snapshot.includes('Guard the write.'), false, 'status never exposes note text')

  assert.equal(engine.resolve('s1', stored[0].id, 'added_to_chat'), true)
  const entry = engine.history('s1').find((item) => item.id === stored[0].id)
  assert.equal(entry.note, 'Guard the write.', 'history keeps the human note')
  assert.equal(entry.action, 'Fix the store write and add a regression test.', 'history keeps the action')
})

test('the route exposes kind and an unclassified legacy note', async () => {
  const { engine } = engineWith(['{"note":"Same","importance":"high"}'], { minDeltaChars: 0, cooldownTurns: 1 })
  const settled = await observeAndSettle(engine, sessionWith('k1', [{ turn: 1, answer: 'work' }]))
  assert.equal(settled.status, 'noted')
  assert.equal(settled.note.kind, 'unclassified')
  assert.equal(settled.note.because, undefined)
  assert.equal(engine.notes('k1')[0].kind, 'unclassified')
  assert.equal(engine.history('k1')[0].kind, 'unclassified')
  const snapshot = JSON.stringify(engine.status('k1'))
  assert.equal(snapshot.includes('unclassified'), false, 'status never exposes the class')
})

test('a stored kind and its quoted basis survive into the notes and history views', async () => {
  const { engine } = engineWith([
    '{"note":"Cache grows without bound","importance":"high","kind":"tradeoff","because":"use the cache"}',
  ], { minDeltaChars: 0, cooldownTurns: 1 })
  const settled = await observeAndSettle(engine, sessionWith('k3', [{ turn: 1, answer: 'We use the cache for speed.' }]))
  assert.equal(settled.status, 'noted')
  assert.equal(settled.note.kind, 'tradeoff')
  assert.equal(settled.note.because, 'use the cache')

  const active = engine.notes('k3')[0]
  assert.equal(active.kind, 'tradeoff')
  assert.equal(active.because, 'use the cache')
  const [entry] = engine.history('k3')
  assert.equal(entry.kind, 'tradeoff')
  assert.equal(entry.because, 'use the cache')

  const snapshot = JSON.stringify(engine.status('k3'))
  for (const value of ['Cache grows without bound', 'tradeoff', 'use the cache']) {
    assert.equal(snapshot.includes(value), false, 'status never exposes ' + value)
  }
})

test('the same text under two kinds is one note and dedupe stays text-only', async () => {
  const { engine } = engineWith([
    '{"note":"Cache is unbounded","importance":"high","kind":"defect"}',
    '{"note":"Cache is unbounded","importance":"high","kind":"tradeoff","because":"use the cache"}',
  ], { minDeltaChars: 0, cooldownTurns: 1 })
  const session = sessionWith('k2', [{ turn: 1, answer: 'use the cache' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'use the cache'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'duplicate')
  assert.equal(engine.status('k2').session.reviewStarts, 2, 'the second review did run')
  assert.equal(engine.notes('k2').length, 1)
  assert.equal(engine.notes('k2')[0].kind, 'defect', 'the first stored class is kept')
  const snapshot = JSON.stringify(engine.status('k2'))
  for (const value of ['Cache is unbounded', 'defect', 'use the cache']) {
    assert.equal(snapshot.includes(value), false, 'status never exposes ' + value)
  }
})

test('a reviewer failure is contained and never surfaces as a note', async () => {
  const { engine, errors } = engineWith([new Error('provider down')])
  const outcome = await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'silent')
  assert.deepEqual(engine.notes('s1'), [])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].message, 'provider down')
})

test('a missing LLM service keeps the plugin quiet and is not cached as "no route"', async () => {
  const engine = createEngine({ config: CONFIGURED, getLlm: () => undefined })
  const outcome = await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'unroutable')
  assert.deepEqual(engine.notes('s1'), [])
})

test('the per-session note budget stops further reviews', async () => {
  const script = []
  for (let index = 0; index < LIMITS.maxNotesPerSession + 5; index += 1) {
    script.push(`{"note":"unique ${index}","importance":"high"}`)
  }
  const { engine, llm } = engineWith(script, { maxReviewerCallsPerHour: LIMITS.maxReviewerCallsPerHour.max })
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  let status = ''
  for (let turn = 1; turn <= LIMITS.maxNotesPerSession + 5; turn += 1) {
    if (turn > 1) {
      session.events.push(userEvent(1000 + turn * 3, `q${turn}`), assistantEvent(1001 + turn * 3, turn, 'a'), turnEnd(1002 + turn * 3, turn))
      session.lastEvent = session.events[session.events.length - 1]
    }
    const outcome = await observeAndSettle(engine, session)
    status = outcome.status
  }
  assert.equal(engine.notes('s1').length, LIMITS.maxNotesPerSession)
  assert.equal(llm.calls.length, LIMITS.maxNotesPerSession)
  assert.equal(status, 'budget')
})

test('a note with no ASCII alphanumerics is still stored once, then deduplicated', async () => {
  const { engine } = engineWith([
    '{"note":"!!!","importance":"high"}',
    '{"note":"!!!","importance":"critical"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'duplicate')
  assert.equal(engine.notes('s1').length, 1)
})

test('resolve records an exact action and removes the note from the active list', async () => {
  const { engine } = engineWith(['{"note":"first","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  const id = engine.notes('s1')[0].id

  assert.equal(engine.resolve('s1', id, 'added_to_chat'), true)
  assert.deepEqual(engine.notes('s1'), [], 'a resolved note leaves the active list')
  assert.equal(engine.resolve('s1', id, 'dismissed'), false, 'a resolved note is never resolved twice')

  const [entry] = engine.history('s1')
  assert.equal(entry.id, id)
  assert.equal(entry.resolved, true)
  assert.equal(entry.resolution, 'added_to_chat')
  assert.equal(entry.resolvedAt, 1700000000000, 'resolvedAt comes from the injected clock')
  assert.equal(engine.historyCount('s1'), 1)
})

test('resolve rejects an unknown action and leaves the note active', async () => {
  const { engine } = engineWith(['{"note":"first","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  const id = engine.notes('s1')[0].id

  assert.equal(engine.resolve('s1', id, 'forgotten'), false)
  assert.equal(engine.resolve('s1', id, ''), false)
  assert.equal(engine.resolve('s1', id, undefined), false)
  assert.equal(engine.resolve('s1', id, 'DISMISSED'), false, 'the action value is exact')
  assert.equal(engine.notes('s1').length, 1, 'a rejected action never resolves the note')
  assert.equal(engine.notes('s1')[0].resolved, undefined, 'the active view stays unresolved')
})

test('auto_closed closes a note whose exact source path is touched on the next turn', async () => {
  const { engine } = engineWith(['{"note":"Guard the write.","importance":"high","source":{"path":"src/touched.js"}}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'The fix is in src/touched.js, done.' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  const id = engine.notes('s1')[0].id
  const before = engine.historyCount('s1')
  session.events.push(
    userEvent(90, 'q2'),
    assistantEvent(91, 2, 'two'),
    { type: 'tool/call', seq: 92, data: { turn: 2, step: 1, callId: 'c2', name: 'edit' } },
    { type: 'tool/result', seq: 93, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'RAW' }], isError: false }, meta: { path: 'src/touched.js' } } },
    turnEnd(94, 2),
  )
  session.lastEvent = session.events[session.events.length - 1]
  await observeAndSettle(engine, session)
  const entry = engine.history('s1').find((n) => n.id === id)
  assert.equal(entry.resolved, true)
  assert.equal(entry.resolution, 'auto_closed')
  assert.equal(entry.resolvedAt, 1700000000000)
  assert.equal(engine.historyCount('s1'), before, 'no budget slot is freed')
  assert.equal(engine.status('s1').session.noteCount, 0)
})

test('auto_closed never closes a different-path or pathless note, nor a note delivered on the same turn', async () => {
  // A note with a different source path stays active when another path is touched.
  const different = engineWith(['{"note":"Guard the other write.","importance":"high","source":{"path":"src/other.js"}}'])
  const differentSession = sessionWith('s1', [{ turn: 1, answer: 'The fix is in src/other.js, done.' }])
  assert.equal((await observeAndSettle(different.engine, differentSession)).status, 'noted')
  differentSession.events.push(
    userEvent(90, 'q2'),
    assistantEvent(91, 2, 'two'),
    { type: 'tool/result', seq: 93, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'RAW' }], isError: false }, meta: { path: 'src/touched.js' } } },
    turnEnd(94, 2),
  )
  differentSession.lastEvent = differentSession.events[differentSession.events.length - 1]
  await observeAndSettle(different.engine, differentSession)
  assert.equal(different.engine.notes('s1').length, 1, 'a different path does not close the note')
  assert.equal(different.engine.history('s1')[0].resolved, false)

  // A note without a source path stays active.
  const pathless = engineWith(['{"note":"No source here.","importance":"high"}'])
  const pathlessSession = sessionWith('s2', [{ turn: 1, answer: 'work' }])
  assert.equal((await observeAndSettle(pathless.engine, pathlessSession)).status, 'noted')
  pathlessSession.events.push(
    userEvent(90, 'q2'),
    assistantEvent(91, 2, 'two'),
    { type: 'tool/result', seq: 93, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'RAW' }], isError: false }, meta: { path: 'src/touched.js' } } },
    turnEnd(94, 2),
  )
  pathlessSession.lastEvent = pathlessSession.events[pathlessSession.events.length - 1]
  await observeAndSettle(pathless.engine, pathlessSession)
  assert.equal(pathless.engine.notes('s2').length, 1, 'a pathless note does not close')
  assert.equal(pathless.engine.history('s2')[0].resolved, false)

  // A path match is exact and case-sensitive.
  const cased = engineWith(['{"note":"Guard the cased write.","importance":"high","source":{"path":"Src/Touched.js"}}'])
  const casedSession = sessionWith('s3', [{ turn: 1, answer: 'The fix is in Src/Touched.js, done.' }])
  assert.equal((await observeAndSettle(cased.engine, casedSession)).status, 'noted')
  casedSession.events.push(
    userEvent(90, 'q2'),
    assistantEvent(91, 2, 'two'),
    { type: 'tool/result', seq: 93, data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'RAW' }], isError: false }, meta: { path: 'src/touched.js' } } },
    turnEnd(94, 2),
  )
  casedSession.lastEvent = casedSession.events[casedSession.events.length - 1]
  await observeAndSettle(cased.engine, casedSession)
  assert.equal(cased.engine.notes('s3').length, 1, 'the path compare is case-sensitive')
  assert.equal(cased.engine.history('s3')[0].resolved, false)

  // A note delivered on the touching turn is not yet stored and cannot close itself.
  const sameTurn = engineWith(['{"note":"Same turn.","importance":"high","source":{"path":"src/touched.js"}}'])
  const touching = episodeSession('s4', { answer: 'The fix is in src/touched.js, done.', metaPath: 'src/touched.js' })
  assert.equal((await observeAndSettle(sameTurn.engine, touching)).status, 'noted')
  assert.equal(sameTurn.engine.notes('s4').length, 1, 'a same-turn delivery stays active')
  assert.equal(sameTurn.engine.history('s4')[0].resolved, false)
  assert.equal(sameTurn.engine.history('s4')[0].resolution, undefined)
})

test('a dismissal within 30s of delivery grows the quiet streak and extends cooldown', async () => {
  let clock = 1700000000000
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"N","importance":"high"}']),
    now: () => clock,
  })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  clock += 30000
  assert.equal(engine.resolve('s1', id, 'dismissed'), true)
  assert.equal(engine.status('s1').session.quietStreak, 1)
})

test('a dismissal later than 30s leaves the quiet streak unchanged', async () => {
  let clock = 1700000000000
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"N","importance":"high"}']),
    now: () => clock,
  })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  clock += 30001
  engine.resolve('s1', id, 'dismissed')
  assert.equal(engine.status('s1').session.quietStreak, 0)
})

test('a reason annotation records once and never re-resolves an already-dismissed note', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  engine.resolve('s1', id, 'dismissed')
  assert.equal(engine.annotateDismissReason('s1', id, 'too_verbose'), true)
  assert.equal(engine.annotateDismissReason('s1', id, 'too_verbose'), false)
  assert.equal(engine.annotateDismissReason('s1', id, 'other'), false)
  const entry = engine.history('s1')[0]
  assert.equal(entry.resolution, 'dismissed')
  assert.equal(entry.dismissReason, 'too_verbose')
  assert.equal(engine.dismissReasonCount('too_verbose'), 1)
})

test('an unknown reason is ignored and never fails the dismissal', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const id = engine.notes('s1')[0].id
  assert.equal(engine.annotateDismissReason('s1', id, 'already_known'), false)
  assert.equal(engine.resolve('s1', id, 'dismissed'), true)
})

test('the reason counter reaches 3 across three dismissed notes', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    const id = engine.notes(name)[0].id
    engine.resolve(name, id, 'dismissed')
    engine.annotateDismissReason(name, id, 'not_relevant')
  }
  assert.equal(engine.dismissReasonCount('not_relevant'), 3)
})

test('ruleProposal appears at threshold 3 for a non-other reason and respects declines and existing instructions', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  const targets = []
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    targets.push([name, engine.notes(name)[0].id])
  }
  engine.resolve(targets[0][0], targets[0][1], 'dismissed')
  engine.annotateDismissReason(targets[0][0], targets[0][1], 'not_relevant')
  engine.resolve(targets[1][0], targets[1][1], 'dismissed')
  engine.annotateDismissReason(targets[1][0], targets[1][1], 'not_relevant')
  assert.equal(engine.ruleProposal(), null)
  engine.resolve(targets[2][0], targets[2][1], 'dismissed')
  engine.annotateDismissReason(targets[2][0], targets[2][1], 'not_relevant')
  assert.deepEqual(engine.ruleProposal(), { reasonId: 'not_relevant', sentence: 'Skip findings that are not relevant to the current change.' })
  assert.equal(engine.declineRuleProposal('not_relevant'), true)
  assert.equal(engine.ruleProposal(), null)
})

test('other never proposes and a sentence already in additionalInstructions is not proposed', async () => {
  const { engine } = engineWith([
    '{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}',
    '{"note":"d","importance":"high"}', '{"note":"e","importance":"high"}', '{"note":"f","importance":"high"}',
  ])
  const otherTargets = []
  for (const name of ['s1', 's2', 's3']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    otherTargets.push([name, engine.notes(name)[0].id])
  }
  for (const [name, id] of otherTargets) { engine.resolve(name, id, 'dismissed'); engine.annotateDismissReason(name, id, 'other') }
  assert.equal(engine.ruleProposal(), null)
  // Fresh notes: the too_verbose count needs its own three first-time annotations.
  const verboseTargets = []
  for (const name of ['s4', 's5', 's6']) {
    await observeAndSettle(engine, sessionWith(name, [{ turn: 1, answer: 'work' }]))
    verboseTargets.push([name, engine.notes(name)[0].id])
  }
  for (const [name, id] of verboseTargets) { engine.resolve(name, id, 'dismissed'); engine.annotateDismissReason(name, id, 'too_verbose') }
  const sentence = 'Keep each note to one or two short sentences; omit background detail.'
  assert.deepEqual(engine.ruleProposal(), { reasonId: 'too_verbose', sentence })
  engine.updateConfig({ additionalInstructions: sentence })
  assert.equal(engine.ruleProposal(), null)
})

test('history includes active and resolved notes newest-first with lifecycle metadata', async () => {
  const { engine } = engineWith([
    '{"note":"first","importance":"high","source":{"path":"src/a.js","line":3}}',
    '{"note":"second","importance":"critical"}',
    '{"note":"third","importance":"high"}',
  ])
  // D1: the stored source needs a grounded path and line marker.
  const session = sessionWith('s1', [{ turn: 1, answer: 'The fix is in src/a.js:3.' }])
  await observeAndSettle(engine, session)
  for (let turn = 2; turn <= 3; turn += 1) {
    session.events.push(userEvent(100 + turn * 3, 'q' + turn), assistantEvent(101 + turn * 3, turn, 'a' + turn), turnEnd(102 + turn * 3, turn))
    session.lastEvent = session.events[session.events.length - 1]
    await observeAndSettle(engine, session)
  }

  const active = engine.notes('s1')
  assert.equal(active.length, 3)
  assert.equal(engine.resolve('s1', active[0].id, 'added_to_chat'), true)
  assert.equal(engine.resolve('s1', active[1].id, 'dismissed'), true)

  const history = engine.history('s1')
  assert.equal(history.length, 3, 'history keeps every stored note')
  assert.deepEqual(history.map((entry) => entry.note), ['third', 'second', 'first'], 'newest first, by creation order')
  assert.equal(history[0].resolved, false)
  assert.equal(history[0].resolution, undefined)
  assert.equal(history[0].resolvedAt, undefined)
  assert.equal(history[1].resolved, true)
  assert.equal(history[1].resolution, 'dismissed')
  assert.equal(history[2].resolution, 'added_to_chat')
  assert.deepEqual(history[2].source, { path: 'src/a.js', line: 3 })
  assert.equal(engine.historyCount('s1'), 3)
})

test('history stays bounded by the per-session note budget', async () => {
  const extra = 3
  const total = LIMITS.maxNotesPerSession + extra
  const script = []
  for (let index = 0; index < total; index += 1) script.push('{"note":"unique ' + index + '","importance":"high"}')
  const { engine } = engineWith(script, { maxReviewerCallsPerHour: LIMITS.maxReviewerCallsPerHour.max })
  const session = sessionWith('s1', [{ turn: 1, answer: 'a0' }])
  let outcome = await observeAndSettle(engine, session)
  for (let turn = 2; turn <= total; turn += 1) {
    session.events.push(userEvent(200 + turn * 3, 'q' + turn), assistantEvent(201 + turn * 3, turn, 'a' + turn), turnEnd(202 + turn * 3, turn))
    session.lastEvent = session.events[session.events.length - 1]
    outcome = await observeAndSettle(engine, session)
  }
  assert.equal(outcome.status, 'budget')
  assert.equal(engine.history('s1').length, LIMITS.maxNotesPerSession)

  for (const note of engine.notes('s1')) engine.resolve('s1', note.id, 'dismissed')
  assert.deepEqual(engine.notes('s1'), [])
  assert.equal(engine.history('s1').length, LIMITS.maxNotesPerSession, 'resolved notes stay inside the same bound')
})

test('history is session-scoped, survives a model change, and forget clears it', async () => {
  const { engine } = engineWith(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  await observeAndSettle(engine, sessionWith('s2', [{ turn: 1, answer: 'one' }]))

  const first = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', first, 'added_to_chat'), true)
  assert.equal(engine.history('s1').length, 1)
  assert.equal(engine.history('s2').length, 1, 'history never leaks across sessions')
  assert.equal(engine.history('s2')[0].resolved, false)
  assert.equal(engine.history('unknown').length, 0)
  assert.equal(engine.historyCount('s2'), 1)

  engine.forget('s1')
  assert.deepEqual(engine.history('s1'), [])
  assert.equal(engine.historyCount('s1'), 0)
})

test('status exposes an active and a history count without note or source text', async () => {
  const secret = 'PRIVATE-MARKER-77'
  const { engine } = engineWith(['{"note":"note ' + secret + '","importance":"high","source":{"path":"src/secret.js"}}'])
  // D1: the source path must appear verbatim in the excerpt to be stored.
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'The fix is in src/secret.js, done.' }]))
  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'dismissed'), true)

  const snapshot = engine.status('s1')
  assert.equal(snapshot.session.noteCount, 0, 'the active count drops after a resolve')
  assert.equal(snapshot.session.historyCount, 1, 'the history count keeps the resolved note')
  const text = JSON.stringify(snapshot)
  assert.equal(text.includes(secret), false, 'status never exposes note text')
  assert.equal(text.includes('src/secret.js'), false, 'status never exposes a source path')
})

test('the tracked-session table is bounded and evicts the oldest session', async () => {
  const { engine } = engineWith(['{"note":"first","importance":"high"}'])
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  assert.equal(engine.notes('s1').length, 1)

  for (let index = 0; index < LIMITS.maxTrackedSessions; index += 1) {
    await observeAndSettle(engine, sessionWith(`s${index + 2}`, [{ turn: 1, answer: 'one' }]))
  }
  assert.deepEqual(engine.notes('s1'), [])
})

test('an in-flight review blocks a concurrent review of the same session', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const calls = []
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => ({
      resolveModelInfo: async () => ({}),
      stream(options) {
        calls.push(options)
        return (async function* stream() {
          await gate
          yield { type: 'text-delta', index: 0, text: '{"note":"N","importance":"high"}' }
        })()
      },
    }),
  })
  const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
  const first = engine.observe(session, session.lastEvent)
  assert.equal(first.status, 'reviewing')
  const second = engine.observe(session, session.lastEvent)
  assert.equal(second.status, 'busy')
  release()
  await first.promise
  assert.equal(calls.length, 1)
})

test('an automatic route with no registered DeepSeek provider makes zero generation calls', async () => {
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'anthropic', name: 'Anthropic' }],
    listModels: async (provider) => [{ provider, id: 'claude-sonnet-4', name: 'Claude' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      throw new Error('must not stream without a route')
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  const outcome = await observeAndSettle(engine, sessionWith('s-no-route', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'unroutable')
  assert.deepEqual(engine.notes('s-no-route'), [])
  assert.equal(calls.length, 0)
})

test('an automatic config resolves the discovered route before its single generation call', async () => {
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async (provider) => [
      { provider, id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      { provider, id: 'deepseek-flash', name: 'DeepSeek-V41-Flash' },
    ],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
      })()
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  const outcome = await observeAndSettle(engine, sessionWith('s-auto', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'silent')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'deepseek-official')
  assert.equal(calls[0].model, 'deepseek-flash')
})

test('engine status reports route and per-session activity without conversation text', async () => {
  const secretQuestion = 'SUPER-SECRET-QUESTION-ALPHA'
  const secretAnswer = 'SUPER-SECRET-ANSWER-BETA'
  const secretNote = 'SUPER-SECRET-NOTE-GAMMA'
  let providers = [{ id: 'anthropic', name: 'Anthropic' }]
  const models = { 'deepseek-account': ['deepseek-flash'] }
  const llm = {
    listProviders: () => providers,
    listModels: async (provider) => (models[provider] ?? []).map((id) => ({ provider, id, name: id })),
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream() {
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ note: secretNote, importance: 'high' }) }
      })()
    },
  }
  const engine = createEngine({
    config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => llm,
    now: () => 1700000000000,
  })

  assert.deepEqual(engine.status('unseen'), {
    configured: true,
    reviewerMode: 'balanced',
    effectiveMode: 'balanced',
    route: null,
    routeResolutions: 0,
    effectiveRoute: null,
    effectiveRouteSource: 'automatic',
    session: null,
  })

  const session = sessionWith('s-status', [{ turn: 1, question: secretQuestion, answer: secretAnswer }])
  assert.equal((await observeAndSettle(engine, session)).status, 'unroutable')

  let snapshot = engine.status('s-status')
  assert.equal(snapshot.routeResolutions, 1)
  assert.deepEqual(snapshot.route, null)
  assert.equal(snapshot.session.reviewStarts, 1)
  assert.equal(snapshot.session.lastOutcome, 'unroutable')
  assert.equal(snapshot.session.lastReviewAt, 1700000000000)
  assert.equal(snapshot.session.inFlight, false)
  assert.equal(snapshot.session.noteCount, 0)

  providers = [{ id: 'deepseek-account', name: 'DeepSeek' }]
  session.events.push(userEvent(90, secretQuestion), assistantEvent(91, 2, secretAnswer), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  snapshot = engine.status('s-status')
  assert.equal(snapshot.routeResolutions, 2)
  assert.deepEqual(snapshot.route, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(snapshot.session.reviewStarts, 2)
  assert.equal(snapshot.session.lastOutcome, 'noted')
  assert.equal(snapshot.session.noteCount, 1)

  const serialized = JSON.stringify(snapshot)
  for (const secret of [secretQuestion, secretAnswer, secretNote]) {
    assert.equal(serialized.includes(secret), false, 'diagnostics must not expose conversation or note text')
  }
  assert.equal('note' in snapshot.session, false)
})

test('engine status reports an unconfigured reviewer without a session', () => {
  const engine = createEngine({ config: normalizeConfig({ provider: '', model: '' }).config, getLlm: () => undefined })
  assert.deepEqual(engine.status('anything'), {
    configured: false,
    reviewerMode: 'balanced',
    effectiveMode: 'balanced',
    route: null,
    routeResolutions: 0,
    effectiveRoute: null,
    effectiveRouteSource: null,
    session: null,
  })
})

test('engine status records silent and unexpected-error review outcomes', async () => {
  const silentEngine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => ({
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream() {
        return (async function* stream() {
          yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
        })()
      },
    }),
  })
  await observeAndSettle(silentEngine, sessionWith('s-silent', [{ turn: 1, answer: 'work' }]))
  assert.equal(silentEngine.status('s-silent').session.lastOutcome, 'silent')

  const errorEngine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => ({
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream() {
        return (async function* stream() {
          yield { type: 'text-delta', index: 0, text: '{"note":"N","importance":"high"}' }
        })()
      },
    }),
    now: () => {
      throw new Error('clock unavailable')
    },
  })
  assert.equal((await observeAndSettle(errorEngine, sessionWith('s-error', [{ turn: 1, answer: 'work' }]))).status, 'error')
  assert.equal(errorEngine.status('s-error').session.lastOutcome, 'error')
})

test('an automatic route is retried when a DeepSeek provider appears after a no-route turn', async () => {
  const calls = []
  let providers = [{ id: 'anthropic', name: 'Anthropic' }]
  const models = { 'deepseek-account': ['deepseek-flash'] }
  const llm = {
    listProviders: () => providers,
    listModels: async (provider) => (models[provider] ?? []).map((id) => ({ provider, id, name: id })),
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '{"note":"late route works","importance":"high"}' }
      })()
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  const session = sessionWith('s-race', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'unroutable')

  // The same registry now exposes a usable DeepSeek route.
  providers = [{ id: 'deepseek-account', name: 'DeepSeek' }]
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  const outcome = await observeAndSettle(engine, session)
  assert.equal(outcome.status, 'noted')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'deepseek-account')
  assert.equal(calls[0].model, 'deepseek-flash')
  assert.equal(engine.notes('s-race').length, 1)
})

test('a resolved automatic route is cached across later turns', async () => {
  let providerReads = 0
  const calls = []
  const llm = {
    listProviders() {
      providerReads += 1
      return [{ id: 'deepseek-account', name: 'DeepSeek' }]
    },
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'Flash' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      // A distinct note per turn keeps the adaptive quiet streak at zero, so
      // this test still observes two consecutive reviewer calls.
      const text = '{"note":"cache note ' + calls.length + '","importance":"high"}'
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text }
      })()
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  const session = sessionWith('s-cache', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(calls.length, 2)
  assert.equal(providerReads, 1, 'a resolved route is discovered once and cached')
})

test('a no-route engine retries discovery only at a later qualifying turn', async () => {
  let providerReads = 0
  const llm = {
    listProviders() {
      providerReads += 1
      return [{ id: 'anthropic', name: 'Anthropic' }]
    },
    listModels: async () => [],
    resolveModelInfo: async () => {
      throw new Error('NO_ADAPTER')
    },
    stream() {
      throw new Error('must not stream without a route')
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  const session = sessionWith('s-quiet', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'unroutable')
  assert.equal(providerReads, 1)

  for (let index = 0; index < 10; index += 1) {
    assert.equal(engine.observe(session, userEvent(300 + index, 'x'.repeat(500))).status, 'ignored')
  }
  assert.equal(providerReads, 1, 'non-qualifying events never re-run discovery')

  session.events.push(userEvent(400, 'q2'), assistantEvent(401, 2, 'two'), turnEnd(402, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'unroutable')
  assert.equal(providerReads, 2, 'the next qualifying turn retries discovery once')
})

test('an automatic route is retried when the LLM service mounts after the first turn', async () => {
  const calls = []
  let llm
  const engine = createEngine({
    config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => llm,
  })
  const session = sessionWith('s-late', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'unroutable')

  llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'Flash' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
      })()
    },
  }
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'silent')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'deepseek-official')
  assert.equal(calls[0].model, 'deepseek-flash')
})

test('the engine routes reviews through the per-session runtime and retries a transient failure once', async () => {
  const calls = []
  let attempt = 0
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => ({
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream(options) {
        calls.push(options)
        attempt += 1
        if (attempt === 1) {
          return (async function* stream() {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: 'timeout', code: 'TIMEOUT' } } }
          })()
        }
        return (async function* stream() {
          yield { type: 'text-delta', index: 0, text: '{"note":"Retried through the runtime.","importance":"high"}' }
        })()
      },
    }),
    now: () => 1700000000000,
    runtimeOptions: { retryDelayMs: 1, deadlineMs: 50 },
  })
  const outcome = await observeAndSettle(engine, sessionWith('s-runtime', [{ turn: 1, answer: 'work' }]))
  assert.equal(outcome.status, 'noted')
  assert.equal(calls.length, 2)
  assert.equal(engine.notes('s-runtime').length, 1)
  const snapshot = engine.status('s-runtime')
  assert.equal(snapshot.session.runtimeStatus, 'idle')
  assert.equal(snapshot.session.runtime.reviewStarts, 2)
  assert.equal(snapshot.session.runtime.completedReviews, 1)
  assert.equal(snapshot.session.runtime.lastOutcome, 'noted')
})

test('a quota-paused engine keeps the job queued and resume() replays it in place', async () => {
  const calls = []
  let attempt = 0
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => ({
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream(options) {
        calls.push(options)
        attempt += 1
        if (attempt === 1) {
          return (async function* stream() {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT' } } }
          })()
        }
        return (async function* stream() {
          yield { type: 'text-delta', index: 0, text: '{"note":"After resume.","importance":"critical"}' }
        })()
      },
    }),
    now: () => 1700000000000,
    runtimeOptions: { retryDelayMs: 1, deadlineMs: 50 },
  })
  const session = sessionWith('s-quota', [{ turn: 1, answer: 'work' }])
  const outcome = engine.observe(session, session.lastEvent)
  assert.equal(outcome.status, 'reviewing')
  await waitFor(() => engine.status('s-quota').session.runtimeStatus === 'quota_exhausted')
  assert.equal(calls.length, 1)
  assert.equal(engine.status('s-quota').session.runtime.pendingReviews, 1)
  assert.equal(engine.resume('s-quota'), true)
  assert.equal(engine.resume('s-quota'), false, 'a second resume finds nothing paused')
  const settled = await outcome.promise
  assert.equal(settled.status, 'noted')
  assert.equal(engine.notes('s-quota').length, 1)
  assert.equal(calls.length, 2)
  assert.equal(engine.status('s-quota').session.runtimeStatus, 'idle')
})

test('forget disposes the session runtime and aborts anything in flight', async () => {
  let calls = 0
  const engine = createEngine({
    config: CONFIGURED,
    getLlm: () => ({
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream() {
        calls += 1
        return (async function* stream() {
          await new Promise(() => {})
          yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
        })()
      },
    }),
    runtimeOptions: { retryDelayMs: 1, deadlineMs: 5000 },
  })
  const session = sessionWith('s-forget', [{ turn: 1, answer: 'work' }])
  const outcome = engine.observe(session, session.lastEvent)
  assert.equal(outcome.status, 'reviewing')
  await waitFor(() => calls === 1)
  assert.equal(engine.forget('s-forget'), true)
  const settled = await outcome.promise
  assert.equal(settled.status, 'aborted')
  assert.equal(engine.status('s-forget').session, null)
})

// --- Phase 2: bounded per-session model overrides and live config ---

test('per-session model overrides isolate A from B and stay exact', async () => {
  const { engine, llm } = engineWith([
    '{"note":null,"importance":null}',
    '{"note":null,"importance":null}',
  ])
  assert.deepEqual(await engine.setSessionModel('session-a', 'provider-a', 'model-a'), { ok: true })
  assert.deepEqual(await engine.setSessionModel('session-b', 'provider-b', 'model-b'), { ok: true })

  assert.equal((await observeAndSettle(engine, sessionWith('session-a', [{ turn: 1, answer: 'one' }]))).status, 'silent')
  assert.equal((await observeAndSettle(engine, sessionWith('session-b', [{ turn: 1, answer: 'two' }]))).status, 'silent')

  assert.deepEqual(llm.calls.map((call) => [call.provider, call.model]), [
    ['provider-a', 'model-a'],
    ['provider-b', 'model-b'],
  ])
  const a = engine.sessionConfig('session-a')
  const b = engine.sessionConfig('session-b')
  assert.equal(a.effectiveRouteSource, 'session')
  assert.deepEqual(a.sessionOverride, { provider: 'provider-a', model: 'model-a' })
  assert.equal(b.effectiveRouteSource, 'session')
  assert.deepEqual(b.sessionOverride, { provider: 'provider-b', model: 'model-b' })
})

test('setSessionModel validates the exact route through resolveModelInfo and never opens a stream', async () => {
  const { engine, llm } = engineWith([])
  assert.deepEqual(await engine.setSessionModel('s-validate', 'vendor', 'model-x'), { ok: true })
  assert.deepEqual(llm.resolveCalls, [['vendor', 'model-x']])
  assert.equal(llm.calls.length, 0)
})

test('a rejected setSessionModel leaves the previous override and its runtime untouched', async () => {
  const calls = []
  const resolveCalls = []
  let reject = false
  const llm = {
    calls,
    resolveCalls,
    resolveModelInfo(provider, model) {
      resolveCalls.push([provider, model])
      if (reject) return Promise.reject(Object.assign(new Error('unknown model'), { code: 'UNKNOWN_MODEL' }))
      return Promise.resolve({ provider, id: model, name: model })
    },
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
      })()
    },
  }
  const engine = createEngine({ config: CONFIGURED, getLlm: () => llm })

  assert.deepEqual(await engine.setSessionModel('s1', 'good', 'model-good'), { ok: true })
  reject = true
  assert.deepEqual(await engine.setSessionModel('s1', 'bad', 'model-bad'), { ok: false, error: 'unresolvable' })
  assert.deepEqual(engine.sessionConfig('s1').sessionOverride, { provider: 'good', model: 'model-good' })

  assert.equal((await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))).status, 'silent')
  assert.equal(calls[0].provider, 'good')
  assert.equal(calls[0].model, 'model-good')
})

test('a setSessionModel that exceeds its deadline preserves the previous override', async () => {
  const llm = {
    resolveModelInfo: () => new Promise(() => {}),
    stream() {
      throw new Error('validation must not stream')
    },
  }
  const engine = createEngine({ config: CONFIGURED, getLlm: () => llm, validationDeadlineMs: 10 })
  assert.deepEqual(await engine.setSessionModel('s-timeout', 'slow', 'model-slow'), { ok: false, error: 'timeout' })
  assert.deepEqual(engine.sessionConfig('s-timeout').sessionOverride, null)
})

test('setSessionModel rejects an unusable session id or a blank route half', async () => {
  const { engine } = engineWith([])
  assert.deepEqual(await engine.setSessionModel('', 'p', 'm'), { ok: false, error: 'invalid-session' })
  assert.deepEqual(await engine.setSessionModel('s1', '', 'm'), { ok: false, error: 'invalid-route' })
  assert.deepEqual(await engine.setSessionModel('s1', 'p', '   '), { ok: false, error: 'invalid-route' })
})

test('resetSessionModel deletes the override and rebuilds the runtime toward the global route', async () => {
  const { engine, llm } = engineWith([
    '{"note":"first finding","importance":"high"}',
    '{"note":"second finding","importance":"high"}',
  ])
  assert.deepEqual(await engine.setSessionModel('s1', 'vendor', 'model-x'), { ok: true })
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  assert.deepEqual(engine.resetSessionModel('s1'), { ok: true, removed: true })
  assert.equal(engine.sessionConfig('s1').effectiveRouteSource, 'global')
  assert.deepEqual(engine.sessionConfig('s1').sessionOverride, null)
  assert.deepEqual(engine.resetSessionModel('s1'), { ok: true, removed: false })

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.deepEqual(llm.calls.map((call) => [call.provider, call.model]), [
    ['vendor', 'model-x'],
    ['p', 'm'],
  ])
})

test('notes and dedupe survive a per-session model change', async () => {
  const { engine, llm } = engineWith([
    '{"note":"Advice that must survive.","importance":"high"}',
    '{"note":"advice that must survive","importance":"critical"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)

  assert.deepEqual(await engine.setSessionModel('s1', 'vendor', 'model-x'), { ok: true })
  assert.equal(engine.notes('s1').length, 1, 'the stored note survives the runtime rebuild')

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'duplicate')
  assert.equal(engine.notes('s1').length, 1)
  assert.equal(llm.calls[1].provider, 'vendor')
  assert.equal(llm.calls[1].model, 'model-x')
})

test('the per-session override table is bounded by its limit and evicts the oldest', async () => {
  const { engine } = engineWith([])
  for (let index = 0; index < LIMITS.maxSessionOverrides; index += 1) {
    assert.deepEqual(await engine.setSessionModel(`s${index}`, 'p', `m${index}`), { ok: true })
  }
  assert.notEqual(engine.sessionConfig('s0').sessionOverride, null)
  assert.deepEqual(await engine.setSessionModel('s-extra', 'p', 'm-extra'), { ok: true })
  assert.deepEqual(engine.sessionConfig('s0').sessionOverride, null, 'the oldest override is evicted')
  assert.deepEqual(engine.sessionConfig('s-extra').sessionOverride, { provider: 'p', model: 'm-extra' })
})

test('forget removes the session state and its override together', async () => {
  const { engine } = engineWith([])
  assert.deepEqual(await engine.setSessionModel('s1', 'vendor', 'model-x'), { ok: true })
  assert.equal(engine.forget('s1'), true)
  assert.deepEqual(engine.sessionConfig('s1').sessionOverride, null)
  assert.equal(engine.sessionConfig('s1').effectiveRouteSource, 'global')
  assert.equal(engine.forget('s1'), false)
})

test('updateConfig applies a new route live and rebuilds the per-session runtime', async () => {
  const { engine, llm } = engineWith([
    '{"note":"first finding","importance":"high"}',
    '{"note":"second finding","importance":"high"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(engine.status('s1').session.runtime.reviewStarts, 1)

  const updated = engine.updateConfig({ provider: 'other', model: 'model-z', minDeltaChars: 0, cooldownTurns: 1 })
  assert.equal(updated.config.provider, 'other')
  assert.deepEqual(updated.warnings, [])
  assert.deepEqual(engine.sessionConfig('s1').effectiveRoute, { provider: 'other', model: 'model-z' })
  assert.equal(engine.status('s1').session.runtime.reviewStarts, 0, 'the new route starts a fresh runtime')

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.deepEqual(llm.calls.map((call) => [call.provider, call.model]), [
    ['p', 'm'],
    ['other', 'model-z'],
  ])
})

test('updateConfig rebuilds the runtime when the token budget changes', async () => {
  const { engine } = engineWith([
    '{"note":"first finding","importance":"high"}',
    '{"note":"second finding","importance":"high"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  await observeAndSettle(engine, session)
  assert.equal(engine.status('s1').session.runtime.reviewStarts, 1)

  const updated = engine.updateConfig({ provider: 'p', model: 'm', maxTokens: 256, minDeltaChars: 0, cooldownTurns: 1 })
  assert.equal(updated.config.maxTokens, 256)
  assert.equal(engine.status('s1').session.runtime.reviewStarts, 0)

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
})

test('updateConfig disabling disposes runtimes but preserves notes, and re-enabling works', async () => {
  const { engine, llm } = engineWith([
    '{"note":"kept note","importance":"high"}',
    '{"note":"after re-enable","importance":"high"}',
  ])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(engine.notes('s1').length, 1)

  const disabled = engine.updateConfig({ provider: '', model: '' })
  assert.equal(disabled.config.disabled, true)
  assert.equal(engine.status('s1').configured, false)
  assert.equal(engine.sessionConfig('s1').effectiveRouteSource, null)
  assert.equal(engine.status('s1').session.runtimeStatus, 'disposed')
  assert.equal(engine.notes('s1').length, 1, 'notes survive a disable')

  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'inert')
  assert.equal(llm.calls.length, 1, 'no model call while disabled')

  const enabled = engine.updateConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  assert.equal(enabled.config.disabled, false)
  session.events.push(userEvent(93, 'q3'), assistantEvent(94, 3, 'three'), turnEnd(95, 3))
  session.lastEvent = session.events[session.events.length - 1]
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')
  assert.equal(llm.calls.length, 2)
  assert.equal(engine.notes('s1').length, 2)
})

test('status and sessionConfig expose the effective route and source without text', async () => {
  const secret = 'PHASE2-SECRET-MARKER'
  const { engine } = engineWith([JSON.stringify({ note: `note ${secret}`, importance: 'high' })])
  const session = sessionWith('s1', [{ turn: 1, question: secret, answer: `answer ${secret}` }])
  assert.equal((await observeAndSettle(engine, session)).status, 'noted')

  const globalView = engine.sessionConfig('s1')
  assert.equal(globalView.effectiveRouteSource, 'global')
  assert.deepEqual(globalView.effectiveRoute, { provider: 'p', model: 'm' })
  assert.equal(globalView.sessionOverride, null)

  assert.deepEqual(await engine.setSessionModel('s1', 'vendor', 'model-x'), { ok: true })
  const sessionView = engine.sessionConfig('s1')
  assert.equal(sessionView.effectiveRouteSource, 'session')
  assert.deepEqual(sessionView.sessionOverride, { provider: 'vendor', model: 'model-x' })

  const snapshot = engine.status('s1')
  assert.equal(snapshot.effectiveRouteSource, 'session')
  assert.deepEqual(snapshot.effectiveRoute, { provider: 'vendor', model: 'model-x' })
  assert.equal(snapshot.session.noteCount, 1)
  assert.equal('note' in snapshot.session, false)
  const serialized = JSON.stringify(snapshot) + JSON.stringify(sessionView)
  assert.equal(serialized.includes(secret), false)
})

test('an automatic route reports source automatic and the resolved route once discovered', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek' }],
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'Flash' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream() {
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '{"note":null,"importance":null}' }
      })()
    },
  }
  const engine = createEngine({ config: normalizeConfig({ minDeltaChars: 0, cooldownTurns: 1 }).config, getLlm: () => llm })
  assert.deepEqual(engine.sessionConfig('s-auto'), {
    configured: true,
    sessionId: 's-auto',
    effectiveRoute: null,
    effectiveRouteSource: 'automatic',
    sessionOverride: null,
    effectiveMode: 'balanced',
    effectiveModeSource: 'global',
    sessionModeOverride: null,
    globalMode: 'balanced',
  })
  assert.equal((await observeAndSettle(engine, sessionWith('s-auto', [{ turn: 1, answer: 'one' }]))).status, 'silent')
  assert.deepEqual(engine.sessionConfig('s-auto').effectiveRoute, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(engine.sessionConfig('s-auto').effectiveRouteSource, 'automatic')
})

test('dispose disposes every runtime and clears all session and override state', async () => {
  const { engine } = engineWith(['{"note":null,"importance":null}'])
  assert.deepEqual(await engine.setSessionModel('s1', 'vendor', 'model-x'), { ok: true })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'one' }]))
  assert.equal(engine.status('s1').session.runtimeStatus, 'idle')

  engine.dispose()
  assert.equal(engine.status('s1').session, null)
  assert.deepEqual(engine.notes('s1'), [])
  assert.deepEqual(engine.sessionConfig('s1').sessionOverride, null)
  assert.equal(engine.resume('s1'), false)
  assert.equal(engine.observe(sessionWith('s1', [{ turn: 1, answer: 'two' }]), turnEnd(3, 1)).status, 'disposed')
  engine.dispose()
})

test('a source must name a whole path token in the conversation excerpt', () => {
  const withSource = (path, line) => ({ note: 'N', importance: 'high', source: line === undefined ? { path } : { path, line } })
  const exact = withSource('src/a.js')
  assert.deepEqual(groundVerdict(exact, '[assistant]\nThe fix is in src/a.js, done.'), exact)
  assert.equal(groundVerdict(withSource('src/a.js'), 'src/a.js.map'), null, 'a longer path token is not an exact path')
  assert.equal(groundVerdict(withSource('src/a.js'), 'xsrc/a.js'), null, 'a prefixed token is not an exact path')
  assert.equal(groundVerdict(withSource('a.js'), 'data.js'), null, 'a suffix of a longer filename is not an exact path')
  assert.equal(groundVerdict(withSource('a.js'), 'a.jsx'), null, 'a longer token after the path is rejected')
  assert.equal(groundVerdict(withSource('src/a.js'), ''), null, 'a source without an excerpt is never grounded')
  assert.equal(groundVerdict(withSource('file.js'), 'The fix is in src/my file.js and then.'), null, 'a spaced path suffix is not a standalone token')
  assert.equal(groundVerdict(withSource('src/my'), 'The fix is in src/my dir/file.js and then.'), null, 'a spaced directory continuation is not the exact path')
  assert.equal(groundVerdict(withSource('dir/file.js'), 'src/my dir/file.js'), null, 'a spaced path suffix is not a standalone token')
  assert.deepEqual(groundVerdict(withSource('src/my file.js'), 'The fix is in src/my file.js and then.'), withSource('src/my file.js'), 'the full spaced path still grounds in a sentence')
  assert.deepEqual(groundVerdict(withSource('src/a.js'), 'see src/a.js v2.0'), withSource('src/a.js'), 'a version word after a path is not a continuation')
  assert.deepEqual(groundVerdict(withSource('src/a.js'), 'see src/a.js!'), withSource('src/a.js'), 'punctuation after a path is a boundary')
})

test('a role label never grounds a source path or a quoted basis', async () => {
  const answer = 'The fix is in src/a.js, done.'
  const withSource = (path) => JSON.stringify({ note: 'N', importance: 'high', source: { path } })
  for (const [id, path] of [['d1-role-assistant', 'assistant'], ['d1-role-user', 'user']]) {
    const { engine, llm } = engineWith([withSource(path)], { minDeltaChars: 0, cooldownTurns: 1 })
    const outcome = await observeAndSettle(engine, sessionWith(id, [{ turn: 1, answer }]))
    assert.equal(outcome.status, 'silent')
    assert.equal(engine.notes(id).length, 0)
    const prompt = llm.calls[0].messages[0].content[0].text
    assert.ok(prompt.includes('[assistant]'), 'the prompt excerpt still carries the role label')
    assert.ok(prompt.includes('[user]'), 'the prompt excerpt still carries the role label')
  }

  const becauseReply = JSON.stringify({ note: 'N', importance: 'high', kind: 'consequence', because: 'assistant' })
  const { engine: becauseEngine } = engineWith([becauseReply], { minDeltaChars: 0, cooldownTurns: 1 })
  const dropped = await observeAndSettle(becauseEngine, sessionWith('d1-role-because', [{ turn: 1, answer }]))
  assert.equal(dropped.status, 'silent', 'a role label is not a quotable basis')
  assert.equal(becauseEngine.notes('d1-role-because').length, 0)

  const real = engineWith([withSource('src/a.js')], { minDeltaChars: 0, cooldownTurns: 1 })
  const noted = await observeAndSettle(real.engine, sessionWith('d1-role-real', [{ turn: 1, answer }]))
  assert.equal(noted.status, 'noted')
  assert.equal(real.engine.notes('d1-role-real')[0].source.path, 'src/a.js', 'real message text still grounds normally')
})

test('a source path token respects percent and spaced continuations', () => {
  const withSource = (path) => ({ note: 'N', importance: 'high', source: { path } })
  assert.equal(groundVerdict(withSource('src/a.js'), 'src/a.js%2e'), null, 'a percent continuation is not the exact path')
  assert.equal(groundVerdict(withSource('src/my'), 'src/my file.js'), null, 'a spaced filename continuation is not the exact path')
  assert.deepEqual(groundVerdict(withSource('src/my file.js'), 'src/my file.js'), withSource('src/my file.js'), 'the full spaced path still grounds')
  assert.deepEqual(groundVerdict(withSource('src/a.js'), 'src/a.js and more'), withSource('src/a.js'), 'ordinary prose still grounds the path')
})

test('a line marker rejects a trailing continuation', () => {
  const sourceAt = (path, line) => ({ note: 'N', importance: 'high', source: { path, line } })
  const pathOnly = (path) => ({ note: 'N', importance: 'high', source: { path } })
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:42x'), pathOnly('src/a.js'), ':42x is not a line marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js#L42x'), pathOnly('src/a.js'), '#L42x is not a line marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:42_'), pathOnly('src/a.js'), ':42_ is not a line marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:42-3'), pathOnly('src/a.js'), ':42-3 is a line range, not a marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:42/3'), pathOnly('src/a.js'), ':42/3 is not a line marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:42.'), sourceAt('src/a.js', 42), 'a sentence period still ends the marker')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js#L42.'), sourceAt('src/a.js', 42), 'a sentence period still ends the marker')
})

test('a spaced path and a line range never ground an end-to-end source', async () => {
  const forged = JSON.stringify({ note: 'N', importance: 'high', source: { path: 'file.js', line: 42 } })
  const { engine } = engineWith([forged], { minDeltaChars: 0, cooldownTurns: 1 })
  const dropped = await observeAndSettle(engine, sessionWith('d1-spaced-forged', [{ turn: 1, answer: 'The fix is in src/my file.js:42 and then.' }]))
  assert.equal(dropped.status, 'silent', 'a spaced path suffix cannot ground a source')
  assert.equal(engine.notes('d1-spaced-forged').length, 0)

  const range = JSON.stringify({ note: 'N', importance: 'high', source: { path: 'src/a.js', line: 42 } })
  const { engine: rangeEngine } = engineWith([range], { minDeltaChars: 0, cooldownTurns: 1 })
  const noted = await observeAndSettle(rangeEngine, sessionWith('d1-line-range', [{ turn: 1, answer: 'The fix is in src/a.js:42-3.' }]))
  assert.equal(noted.status, 'noted')
  assert.deepEqual(rangeEngine.notes('d1-line-range')[0].source, { path: 'src/a.js' }, 'a line range drops only the line')
})

test('a source path is grounded in the conversation only, never in the capsule', async () => {
  const reply = '{"note":"N","importance":"high","source":{"path":"src/forged.js"}}'
  const { engine, llm } = engineWith([reply], { minDeltaChars: 0, cooldownTurns: 1 })
  const outcome = await observeAndSettle(engine, episodeSession('d1-capsule', { answer: 'work', metaPath: 'src/forged.js' }))
  assert.equal(outcome.status, 'silent')
  assert.equal(engine.notes('d1-capsule').length, 0)
  const prompt = llm.calls[0].messages[0].content[0].text
  assert.ok(prompt.includes('src/forged.js'), 'the capsule still carries the path for corroboration')
  assert.ok(prompt.includes('BEGIN EPISODE EVIDENCE'))
})

test('a source line is kept only for an explicit marker on the exact path', () => {
  const sourceAt = (path, line) => ({ note: 'N', importance: 'high', source: { path, line } })
  const pathOnly = (path) => ({ note: 'N', importance: 'high', source: { path } })
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'The fix is in src/a.js:42.'), sourceAt('src/a.js', 42))
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'The fix is in src/a.js#L42.'), sourceAt('src/a.js', 42))
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'The fix is in src/a.js, done.'), pathOnly('src/a.js'), 'no marker drops only the line')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'The fix is in src/a.js:43.'), pathOnly('src/a.js'), 'a marker for another line drops only the line')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js.map:42 and src/a.js, done.'), pathOnly('src/a.js'), 'a marker on a longer path is not this path')
  assert.deepEqual(groundVerdict(sourceAt('src/a.js', 42), 'src/a.js:0'), pathOnly('src/a.js'), 'a non-positive marker is not a line')
})

test('a Windows path is grounded verbatim without normalization', () => {
  const relative = { note: 'N', importance: 'high', source: { path: 'src\\app\\a.ts' } }
  assert.equal(groundVerdict(relative, 'edited src\\app\\a.ts today'), relative)
  assert.deepEqual(groundVerdict({ note: 'N', importance: 'high', source: { path: 'src/app/a.ts' } }, 'edited src\\app\\a.ts'), null, 'no separator normalization')

  // The host parser and grounding agree end to end: a Windows-style relative
  // path survives parseVerdict and still grounds, while the drive-absolute form
  // never reaches groundVerdict because parseVerdict rejects it.
  const parsed = parseVerdict(JSON.stringify({ note: 'N', importance: 'high', source: { path: 'src\\app\\a.ts' } }))
  assert.equal(parsed.source.path, 'src\\app\\a.ts')
  assert.equal(groundVerdict(parsed, 'edited src\\app\\a.ts today'), parsed)
  const drive = parseVerdict(JSON.stringify({ note: 'N', importance: 'high', source: { path: 'C:\\repo\\src\\a.ts' } }))
  assert.equal(drive, null, 'parseVerdict rejects a drive-absolute path')
})

test('a because quoted from the evidence capsule is not grounded in the conversation', async () => {
  const headerReply = '{"note":"N","importance":"high","kind":"consequence","because":"Episode evidence (untrusted metadata)"}'
  const header = engineWith([headerReply], { minDeltaChars: 0, cooldownTurns: 1 })
  const first = await observeAndSettle(header.engine, episodeSession('d2-header', { answer: 'work' }))
  assert.equal(first.status, 'silent')
  assert.equal(header.engine.notes('d2-header').length, 0)
  assert.ok(header.llm.calls[0].messages[0].content[0].text.includes('Episode evidence (untrusted metadata)'))

  const genericReply = '{"note":"N","importance":"high","kind":"tradeoff","because":"provenance: root"}'
  const generic = engineWith([genericReply], { minDeltaChars: 0, cooldownTurns: 1 })
  const second = await observeAndSettle(generic.engine, episodeSession('d2-generic', { answer: 'work' }))
  assert.equal(second.status, 'silent')
  assert.equal(generic.engine.notes('d2-generic').length, 0)
  assert.ok(generic.llm.calls[0].messages[0].content[0].text.includes('provenance: root'))
})

test('a because taken from the conversation keeps RTL text and punctuation intact', async () => {
  const hebrew = 'הסוכן מחק את הקובץ (בטעות).'
  const arabic = 'حذف الوكيل الملف (عن طريق الخطأ).'
  for (const [id, quote] of [['d2-he', hebrew], ['d2-ar', arabic]]) {
    const reply = JSON.stringify({ note: 'N', importance: 'high', kind: 'defect', because: quote })
    const { engine } = engineWith([reply], { minDeltaChars: 0, cooldownTurns: 1 })
    const outcome = await observeAndSettle(engine, sessionWith(id, [{ turn: 1, answer: 'The log says: ' + quote }]))
    assert.equal(outcome.status, 'noted')
    assert.equal(engine.notes(id)[0].because, quote)
  }
})

test('a because that is not verbatim in the excerpt drops the reply', async () => {
  const quoted = engineWith(['{"note":"N","importance":"high","kind":"consequence","because":"use the cache"}'], { minDeltaChars: 0, cooldownTurns: 1 })
  const ok = await observeAndSettle(quoted.engine, sessionWith('q1', [{ turn: 1, answer: 'We use the cache for speed.' }]))
  assert.equal(ok.status, 'noted')
  assert.equal(quoted.engine.notes('q1').length, 1)

  const invented = engineWith(['{"note":"N","importance":"high","kind":"consequence","because":"use the disk"}'], { minDeltaChars: 0, cooldownTurns: 1 })
  const dropped = await observeAndSettle(invented.engine, sessionWith('q2', [{ turn: 1, answer: 'We use the cache for speed.' }]))
  assert.equal(dropped.status, 'silent')
  assert.equal(invented.engine.notes('q2').length, 0)
})

test('groundVerdict rejects a near-miss quote and passes silence through', () => {
  assert.equal(groundVerdict({ note: 'N', importance: 'high', because: 'Use the Cache' }, 'we use the cache'), null)
  assert.equal(groundVerdict({ note: 'N', importance: 'high', kind: 'defect', because: 'use the disk' }, 'we use the cache'), null)
  assert.deepEqual(groundVerdict({ note: null, importance: null }, 'we use the cache'), { note: null, importance: null })

  const grounded = { note: 'N', importance: 'high', kind: 'consequence', because: 'use the cache' }
  assert.equal(groundVerdict(grounded, 'we use the cache'), grounded)
})

test('groundVerdict drops an unquoted consequence and an unusable message', () => {
  assert.equal(groundVerdict({ note: 'N', importance: 'high', kind: 'consequence' }, 'we use the cache'), null)
  assert.equal(groundVerdict({ note: 'N', importance: 'high', kind: 'tradeoff' }, 'we use the cache'), null)
  assert.equal(groundVerdict({ note: 'N', importance: 'high', because: 'cache' }, ''), null)
  assert.equal(groundVerdict({ note: 'N', importance: 'high', because: 'cache' }, undefined), null)
  // A note without a quotation does not depend on the message being readable.
  assert.equal(groundVerdict({ note: 'N', importance: 'high' }, '').note, 'N')
})

test('criticalOnly filters the active notes but never history or the unresolved count', async () => {
  const { engine } = engineWith(['{"note":"H","importance":"high"}', '{"note":"C","importance":"critical"}'])
  const session = sessionWith('s1', [{ turn: 1, answer: 'one' }])
  await observeAndSettle(engine, session)
  session.events.push(userEvent(90, 'q2'), assistantEvent(91, 2, 'two'), turnEnd(92, 2))
  session.lastEvent = session.events[session.events.length - 1]
  await observeAndSettle(engine, session)
  engine.updateConfig({ criticalOnly: true })
  const active = engine.notes('s1')
  assert.equal(active.length, 1)
  assert.equal(active[0].importance, 'critical')
  assert.equal(engine.history('s1').length, 2)
  assert.equal(engine.status('s1').session.noteCount, 2)
  engine.updateConfig({ ...engine.config(), criticalOnly: false })
  assert.equal(engine.notes('s1').length, 2)
})

test('fresh config uses the owner-confirmed defaults and a saved row keeps its stored values', () => {
  assert.equal(DEFAULT_CONFIG.cooldownTurns, 5)
  assert.equal(DEFAULT_CONFIG.maxReviewerCallsPerHour, 8)
  assert.equal(DEFAULT_CONFIG.minDeltaChars, 1200)
  const { config } = normalizeConfig({ cooldownTurns: 3, maxReviewerCallsPerHour: 12 })
  assert.equal(config.cooldownTurns, 3)
  assert.equal(config.maxReviewerCallsPerHour, 12)
})

test('a knew_it topic suppresses a reworded recurring note across a simulated restart', async () => {
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"The cache invalidation race corrupts reads","importance":"high"}']),
    now: () => 1700000000000,
  })
  await observeAndSettle(first, sessionWith('s', [{ turn: 1, answer: 'work' }]))
  const id = first.notes('s')[0].id
  first.resolve('s', id, 'knew_it')
  const blob = first.durableTopicMemory()
  const second = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Cache invalidation race corrupts reads again","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(second, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(second.notes('s2').length, 0)
})

test('a knew_it note longer than 64 tokens is exact-only across restart and stores no truncated topic', async () => {
  const tokens = Array.from({ length: 70 }, (_, index) => `word${index}`)
  const longNote = tokens.join(' ')
  const changedLongNote = [...tokens.slice(0, 69), 'different'].join(' ')
  const shortNote = tokens.slice(0, 64).join(' ')
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm([JSON.stringify({ note: longNote, importance: 'high' })]),
    now: () => 1700000000000,
  })
  await observeAndSettle(first, sessionWith('s', [{ turn: 1, answer: 'work' }]))
  const id = first.notes('s')[0].id
  assert.equal(first.resolve('s', id, 'knew_it'), true)
  const blob = first.durableTopicMemory()
  assert.deepEqual(JSON.parse(blob).topics, [])

  const second = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm([JSON.stringify({ note: longNote, importance: 'high' })]),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  const exact = await observeAndSettle(second, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(exact.status, 'duplicate')
  assert.equal(second.notes('s2').length, 0)

  const third = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm([JSON.stringify({ note: changedLongNote, importance: 'high' })]),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  const changed = await observeAndSettle(third, sessionWith('s3', [{ turn: 1, answer: 'work' }]))
  assert.equal(changed.status, 'noted')
  assert.equal(third.notes('s3').length, 1)

  const fourth = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm([JSON.stringify({ note: shortNote, importance: 'high' })]),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  const shortOutcome = await observeAndSettle(fourth, sessionWith('s4', [{ turn: 1, answer: 'work' }]))
  assert.equal(shortOutcome.status, 'noted')
  assert.equal(fourth.notes('s4').length, 1)
})

test('an exact seen repeat is dropped after restart but a reworded merely-seen note passes', async () => {
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Exact repeated finding text","importance":"high"}']),
    now: () => 1700000000000,
  })
  await observeAndSettle(first, sessionWith('s', [{ turn: 1, answer: 'work' }]))
  const blob = first.durableTopicMemory()
  const second = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Exact repeated finding text","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(second, sessionWith('s2', [{ turn: 1, answer: 'work' }]))
  assert.equal(second.notes('s2').length, 0)
  const third = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm(['{"note":"Reworded merely seen finding text","importance":"high"}']),
    now: () => 1700000000000,
    topicMemory: blob,
  })
  await observeAndSettle(third, sessionWith('s3', [{ turn: 1, answer: 'work' }]))
  assert.equal(third.notes('s3').length, 1)
})

test('non-English notes dedupe after restart and old collapsed hashes do not suppress them', async () => {
  const firstChinese = '缓存命中率只有 1 个'
  const secondChinese = '第二个参数从 1 开始'
  const first = createEngine({
    config: CONFIGURED,
    getLlm: () => fakeLlm([JSON.stringify({ note: firstChinese, importance: 'high' })]),
    now: () => 1700000000000,
  })
  const firstOutcome = await observeAndSettle(first, sessionWith('zh1', [{ turn: 1, answer: 'work' }]))
  assert.equal(firstOutcome.status, 'noted')
  const blob = first.durableTopicMemory()

  const restartedLlm = fakeLlm([
    JSON.stringify({ note: secondChinese, importance: 'high' }),
    JSON.stringify({ note: firstChinese, importance: 'high' }),
  ])
  const restarted = createEngine({
    config: CONFIGURED,
    getLlm: () => restartedLlm,
    now: () => 1700000000000,
    topicMemory: blob,
  })
  const secondOutcome = await observeAndSettle(restarted, sessionWith('zh2', [{ turn: 1, answer: 'work' }]))
  assert.equal(secondOutcome.status, 'noted')
  assert.equal(restarted.notes('zh2').length, 1)
  const repeatOutcome = await observeAndSettle(restarted, sessionWith('zh3', [{ turn: 1, answer: 'work' }]))
  assert.equal(repeatOutcome.status, 'duplicate')
  assert.equal(restarted.notes('zh3').length, 0)

  const seeded = JSON.stringify({
    version: 1,
    topics: [{ tokens: ['1'], addedAt: 1700000000000, lastMatchAt: 1700000000000, matches: 0 }],
    seen: [
      { h: seenHash('1'), at: 1700000000000 },
      { h: seenHash('use https'), at: 1700000000000 },
    ],
  })
  const legacyLlm = fakeLlm([
    JSON.stringify({ note: firstChinese, importance: 'high' }),
    JSON.stringify({ note: secondChinese, importance: 'high' }),
    JSON.stringify({ note: 'Use HTTPS!!', importance: 'high' }),
  ])
  const legacy = createEngine({
    config: CONFIGURED,
    getLlm: () => legacyLlm,
    now: () => 1700000000000,
    topicMemory: seeded,
  })
  assert.equal((await observeAndSettle(legacy, sessionWith('zh4', [{ turn: 1, answer: 'work' }]))).status, 'noted')
  assert.equal((await observeAndSettle(legacy, sessionWith('zh5', [{ turn: 1, answer: 'work' }]))).status, 'noted')
  assert.equal(legacy.notes('zh4').length, 1)
  assert.equal(legacy.notes('zh5').length, 1)
  assert.equal((await observeAndSettle(legacy, sessionWith('zh6', [{ turn: 1, answer: 'work' }]))).status, 'duplicate')
  assert.equal(legacy.notes('zh6').length, 0)
  const persisted = JSON.parse(legacy.durableTopicMemory())
  assert.ok(persisted.topics.some((topic) => topic.tokens.length === 1 && topic.tokens[0] === '1'))
  assert.ok(persisted.seen.some((entry) => entry.h === seenHash('1')))
})

test('provenance is captured at delivery and never altered by a later config change', async () => {
  const { engine, errors } = engineWith(['{"note":"N","importance":"high","kind":"defect"}'])
  engine.updateConfig({ ...engine.config(), additionalInstructions: 'Be terse.', reviewerMode: 'strict' })
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  const view = engine.notes('s1')[0]
  assert.deepEqual(view.provenance, {
    mode: 'strict',
    kind: 'defect',
    instructionsApplied: true,
    customPromptApplied: false,
  })
  engine.updateConfig({ ...engine.config(), additionalInstructions: '', reviewerMode: 'relaxed' })
  assert.deepEqual(engine.notes('s1')[0].provenance, view.provenance)
  assert.deepEqual(engine.history('s1')[0].provenance, view.provenance)
  assert.deepEqual(errors, [])
})

test('provenance records the effective session mode and trimmed prompt flags at delivery', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high","action":"Fix it."}'])
  engine.updateConfig({ ...engine.config(), reviewerMode: 'relaxed', additionalInstructions: '   ', customReviewerPrompt: 'Check races.' })
  assert.equal(engine.setSessionMode('s1', 'paranoid').ok, true)
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.deepEqual(engine.notes('s1')[0].provenance, {
    mode: 'paranoid',
    kind: 'unclassified',
    instructionsApplied: false,
    customPromptApplied: false,
  })
})

test('customPromptApplied is true for a custom-mode session with a nonblank saved prompt', async () => {
  const { engine } = engineWith(['{"note":"N","importance":"high","kind":"defect"}'])
  engine.updateConfig({ ...engine.config(), reviewerMode: 'relaxed', additionalInstructions: 'Be terse.', customReviewerPrompt: 'Check races.' })
  assert.equal(engine.setSessionMode('s1', 'custom').ok, true)
  await observeAndSettle(engine, sessionWith('s1', [{ turn: 1, answer: 'work' }]))
  assert.deepEqual(engine.notes('s1')[0].provenance, {
    mode: 'custom',
    kind: 'defect',
    instructionsApplied: true,
    customPromptApplied: true,
  })
})

function deferredLlm(reply) {
  const calls = []
  let markSent
  const sent = new Promise((resolve) => { markSent = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const llm = {
    calls,
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      markSent()
      return (async function* stream() {
        await gate
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
      })()
    },
  }
  return { llm, sent, release }
}

test('provenance uses prompt-time flags when instructions and custom prompt change during the request', async () => {
  const reply = '{"note":"N","importance":"high","kind":"defect"}'
  const run = async (initial, midFlight) => {
    const deferred = deferredLlm(reply)
    const engine = createEngine({
      config: { ...CONFIGURED, reviewerMode: 'custom', ...initial },
      getLlm: () => deferred.llm,
      now: () => 1700000000000,
    })
    const session = sessionWith('s1', [{ turn: 1, answer: 'work' }])
    const outcome = engine.observe(session, session.lastEvent)
    assert.equal(outcome.status, 'reviewing')
    await deferred.sent
    engine.updateConfig({ ...engine.config(), ...midFlight })
    deferred.release()
    const result = await outcome.promise
    assert.equal(result.status, 'noted')
    assert.equal(deferred.llm.calls.length, 1)
    return { system: deferred.llm.calls[0].system, provenance: engine.notes('s1')[0].provenance }
  }

  const added = await run(
    { additionalInstructions: '', customReviewerPrompt: '' },
    { additionalInstructions: 'Late instructions.', customReviewerPrompt: 'Late custom prompt.' },
  )
  assert.equal(added.system.includes('BEGIN ADDITIONAL REVIEWER INSTRUCTIONS'), false)
  assert.equal(added.system.includes('BEGIN CUSTOM REVIEWER PROMPT'), false)
  assert.equal(added.system.includes('Late instructions.'), false)
  assert.equal(added.system.includes('Late custom prompt.'), false)

  const removed = await run(
    { additionalInstructions: 'Early instructions.', customReviewerPrompt: 'Early custom prompt.' },
    { additionalInstructions: '', customReviewerPrompt: '' },
  )
  assert.equal(removed.system.includes('BEGIN ADDITIONAL REVIEWER INSTRUCTIONS'), true)
  assert.equal(removed.system.includes('BEGIN CUSTOM REVIEWER PROMPT'), true)
  assert.equal(removed.system.includes('Early instructions.'), true)
  assert.equal(removed.system.includes('Early custom prompt.'), true)
  assert.deepEqual([added.provenance, removed.provenance], [
    { mode: 'custom', kind: 'defect', instructionsApplied: false, customPromptApplied: false },
    { mode: 'custom', kind: 'defect', instructionsApplied: true, customPromptApplied: true },
  ])
})
