import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { Config, apply, name } from '../lib/index.js'
import { createFetchHandlers, createRequestHandlers } from '../lib/core.js'
import { createMetricsAccumulator, emptyMetrics, parseMetrics } from '../lib/metrics.js'
import { TAG_DISCOVERY_COMMAND } from '../lib/update.js'

/** One realistic git ls-remote --tags --refs stdout body. */
function updateTagListing(...tags) {
  return tags.map((tag, index) => String(index + 1).padStart(40, '0') + '\trefs/tags/' + tag).join('\n') + '\n'
}

function makeLlm(script) {
  const calls = []
  return {
    calls,
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
    stream(options) {
      calls.push(options)
      const text = script.shift() ?? '{"note":null,"importance":null}'
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text }
      })()
    },
  }
}

function makeCtx(services = {}) {
  const listeners = []
  const injected = []
  const disposers = []
  const fetchRoutes = []
  const ctx = {
    on(eventName, listener) {
      listeners.push({ eventName, listener })
    },
    effect(callback, label) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push({ disposer, label })
    },
    inject(dependencies, callback) {
      injected.push({ dependencies, callback })
    },
    get(key) {
      return services[key]
    },
  }
  // The Desktop delivers app-owned browser routes over the connection Fetch
  // carrier; the raw web server is deliberately not part of the delivery path.
  const connection = {
    fetch: {
      register(route) {
        fetchRoutes.push(route)
        return () => {}
      },
    },
  }
  return {
    ctx,
    listeners,
    injected,
    fetchRoutes,
    effectDisposer(label) {
      const entry = disposers.find((candidate) => candidate.label === label)
      return entry === undefined ? undefined : entry.disposer
    },
    disposeAll() {
      for (const { disposer } of disposers) disposer()
      disposers.length = 0
    },
    runInjections() {
      for (const { callback } of injected) callback({ effect: ctx.effect, connection, get: ctx.get })
    },
  }
}

function sessionWith(id, turn, answer) {
  const events = [
    {
      type: 'user/message',
      seq: 1,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } },
    },
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        turn,
        step: 0,
        message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: answer }], source: { kind: 'model' } },
        stream: [],
      },
    },
    { type: 'turn/end', seq: 3, data: { turn, reason: { kind: 'completed' } } },
  ]
  return { id, header: { id }, events, lastEvent: events[events.length - 1] }
}

/**
 * Append one more completed turn to an existing session log with strictly
 * increasing sequence numbers, so the engine's contiguous-feed/gap recovery
 * path sees it the way the real session/event feed would.
 */
function appendTurn(session, turn, answer) {
  const next = session.events[session.events.length - 1].seq + 1
  session.events.push(
    { type: 'user/message', seq: next, data: { id: `u${turn}`, role: 'user', content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: next + 1, data: { turn, step: 0, message: { id: `a${turn}`, role: 'assistant', content: [{ type: 'text', text: answer }], source: { kind: 'model' } }, stream: [] } },
    { type: 'turn/end', seq: next + 2, data: { turn, reason: { kind: 'completed' } } },
  )
  session.lastEvent = session.events[session.events.length - 1]
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, message, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(message)
    await settle()
  }
}

test('the plugin exports the package name', () => {
  assert.equal(name, 'dsh-double-take')
})

test('an explicitly blank provider or model registers nothing at all', () => {
  const inert = [
    { provider: '', model: '' },
    { provider: '  ', model: '  ' },
    { provider: '', model: 'deepseek-chat' },
    { provider: 'deepseek', model: '' },
  ]
  for (const config of inert) {
    const harness = makeCtx()
    apply(harness.ctx, config)
    assert.equal(harness.listeners.length, 0)
    assert.equal(harness.injected.length, 0)
    harness.disposeAll()
  }
})

/** An LLM double that reports the registry a current DSH 0.2.0-rc.2 mounts. */
function installedDeepSeekLlm(script) {
  const llm = makeLlm(script)
  llm.listProviders = () => [{ id: 'deepseek-official', name: 'DeepSeek' }]
  llm.listModels = async (provider) => [
    { provider, id: 'deepseek-flash', name: 'DeepSeek-V41-Flash' },
    { provider, id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
  ]
  return llm
}

test('the built-in default discovers the DeepSeek route a current DSH build registers', async () => {
  const llm = installedDeepSeekLlm(['{"note":null,"importance":null}'])
  const harness = makeCtx({ llm })
  // The route keys are left out entirely; the gates are lowered so one short
  // turn actually reaches the reviewer channel.
  apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  assert.equal(harness.listeners.length, 3)
  assert.equal(harness.injected.length, 1)

  const listener = harness.listeners[0].listener
  const session = sessionWith('s-default', 1, 'done')
  listener(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'deepseek-official')
  assert.equal(llm.calls[0].model, 'deepseek-flash')
  harness.disposeAll()
})

test('an automatic row with no DeepSeek provider stays quiet and never calls the model', async () => {
  const llm = makeLlm([])
  llm.listProviders = () => [{ id: 'anthropic', name: 'Anthropic' }]
  llm.listModels = async (provider) => [{ provider, id: 'claude-sonnet-4', name: 'Claude' }]
  const harness = makeCtx({ llm })
  apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  const listener = harness.listeners[0].listener
  const session = sessionWith('s-none', 1, 'done')
  listener(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 0)
  harness.disposeAll()
})

test('a provider and model override reaches the reviewer channel', async () => {
  const llm = makeLlm(['{"note":null,"importance":null}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'anthropic', model: 'claude-sonnet', minDeltaChars: 0, cooldownTurns: 1 })
  const listener = harness.listeners[0].listener
  const session = sessionWith('s-override', 1, 'done')
  listener(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls[0].provider, 'anthropic')
  assert.equal(llm.calls[0].model, 'claude-sonnet')
  harness.disposeAll()
})

test('a live config change moves from the automatic route to an explicit override', async () => {
  const firstLlm = installedDeepSeekLlm(['{"note":null,"importance":null}'])
  const first = makeCtx({ llm: firstLlm })
  apply(first.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  const firstListener = first.listeners[0].listener
  const firstSession = sessionWith('s-live-a', 1, 'done')
  firstListener(firstSession, firstSession.lastEvent)
  await settle()
  assert.equal(firstLlm.calls[0].provider, 'deepseek-official')
  assert.equal(firstLlm.calls[0].model, 'deepseek-flash')
  first.disposeAll()

  const secondLlm = makeLlm(['{"note":null,"importance":null}'])
  const second = makeCtx({ llm: secondLlm })
  apply(second.ctx, { provider: 'anthropic', model: 'claude-sonnet', minDeltaChars: 0, cooldownTurns: 1 })
  const secondListener = second.listeners[0].listener
  const secondSession = sessionWith('s-live-b', 1, 'done')
  secondListener(secondSession, secondSession.lastEvent)
  await settle()
  assert.equal(secondLlm.calls[0].provider, 'anthropic')
  assert.equal(secondLlm.calls[0].model, 'claude-sonnet')
  second.disposeAll()
})

test('a changed volatile provider/model ref updates the live reviewer route', async () => {
  const llm = makeLlm(['{"note":"first finding","importance":"high"}', '{"note":"second finding","importance":"high"}'])
  const harness = makeCtx({ llm })
  let route = { provider: 'vendor-one', model: 'model-one' }
  // DSH commits volatile row values into their running references in place, so
  // each field arrives as a { get() } ref rather than a plain value.
  apply(harness.ctx, {
    provider: { get: () => route.provider },
    model: { get: () => route.model },
    minDeltaChars: 0,
    cooldownTurns: 1,
  })

  const sessionEvent = harness.listeners.find((entry) => entry.eventName === 'session/event').listener
  const volatileUpdate = harness.listeners.find((entry) => entry.eventName === 'loader/volatile-update')
  assert.notEqual(volatileUpdate, undefined, 'the owning fiber subscribes to loader/volatile-update')

  const first = sessionWith('s-volatile-route', 1, 'first answer')
  sessionEvent(first, first.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'vendor-one')
  assert.equal(llm.calls[0].model, 'model-one')

  route = { provider: 'vendor-two', model: 'model-two' }
  volatileUpdate.listener()

  appendTurn(first, 2, 'second answer')
  sessionEvent(first, first.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 2, 'the changed route must reach the next review')
  assert.equal(llm.calls[1].provider, 'vendor-two')
  assert.equal(llm.calls[1].model, 'model-two')
  harness.disposeAll()
})

test('a changed volatile gate ref is applied to the live turn gates', async () => {
  const llm = makeLlm(['{"note":null,"importance":null}'])
  const harness = makeCtx({ llm })
  let minDeltaChars = 10000
  apply(harness.ctx, {
    provider: 'p',
    model: 'm',
    minDeltaChars: { get: () => minDeltaChars },
    cooldownTurns: { get: () => 1 },
  })

  const sessionEvent = harness.listeners.find((entry) => entry.eventName === 'session/event').listener
  const volatileUpdate = harness.listeners.find((entry) => entry.eventName === 'loader/volatile-update')

  const blocked = sessionWith('s-volatile-gate', 1, 'short answer')
  sessionEvent(blocked, blocked.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 0, 'the live delta gate keeps a short turn out')

  minDeltaChars = 0
  volatileUpdate.listener()

  appendTurn(blocked, 2, 'short answer')
  sessionEvent(blocked, blocked.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 1, 'the changed gate admits the next turn')
  harness.disposeAll()
})

test('a throwing volatile ref keeps the prior live config and never escapes the listener', async () => {
  const llm = makeLlm(['{"note":null,"importance":null}'])
  const harness = makeCtx({ llm })
  let route = { provider: 'stable-provider', model: 'stable-model' }
  apply(harness.ctx, {
    provider: { get: () => route.provider },
    model: { get: () => route.model },
    minDeltaChars: 0,
    cooldownTurns: 1,
  })

  const sessionEvent = harness.listeners.find((entry) => entry.eventName === 'session/event').listener
  const volatileUpdate = harness.listeners.find((entry) => entry.eventName === 'loader/volatile-update')

  route = null
  assert.doesNotThrow(() => volatileUpdate.listener(), 'a broken ref must fail quiet')

  const session = sessionWith('s-volatile-quiet', 1, 'answer')
  sessionEvent(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'stable-provider')
  assert.equal(llm.calls[0].model, 'stable-model')
  harness.disposeAll()
})

test('an inert row does not consume the single-reviewer slot', () => {
  const inert = makeCtx()
  apply(inert.ctx, { provider: '', model: '' })
  inert.disposeAll()

  const configured = makeCtx({ llm: makeLlm([]) })
  apply(configured.ctx, { provider: 'p', model: 'm' })
  assert.equal(configured.listeners.length, 3)
  assert.equal(configured.listeners[0].eventName, 'session/event')
  assert.equal(configured.injected.length, 1)
  configured.disposeAll()
})

test('composing the plugin twice keeps exactly one reviewer, until the first is disposed', () => {
  const first = makeCtx({ llm: makeLlm([]) })
  apply(first.ctx, { provider: 'p', model: 'm' })
  const second = makeCtx({ llm: makeLlm([]) })
  apply(second.ctx, { provider: 'p', model: 'm' })
  assert.equal(second.listeners.length, 0)
  assert.equal(second.injected.length, 0)

  first.disposeAll()
  const third = makeCtx({ llm: makeLlm([]) })
  apply(third.ctx, { provider: 'p', model: 'm' })
  assert.equal(third.listeners.length, 3)
  third.disposeAll()
  second.disposeAll()
})

test('the plugin registers its browser routes on the connection Fetch carrier', () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  assert.equal(harness.injected.length, 1)
  assert.deepEqual(harness.injected[0].dependencies, ['connection'])
  harness.runInjections()

  assert.deepEqual(harness.fetchRoutes.map((route) => route.path).sort(), [
    '/api/dsh-double-take/config',
    '/api/dsh-double-take/dismiss',
    '/api/dsh-double-take/explain',
    '/api/dsh-double-take/history',
    '/api/dsh-double-take/metrics',
    '/api/dsh-double-take/notes',
    '/api/dsh-double-take/self-check',
    '/api/dsh-double-take/session',
    '/api/dsh-double-take/status',
    '/api/dsh-double-take/update',
  ])

  const notes = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
  assert.deepEqual(notes.methods, ['GET', 'HEAD'])
  assert.equal(notes.requestBody, 'buffered')
  assert.equal(typeof notes.fetch, 'function')

  const history = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/history')
  assert.deepEqual(history.methods, ['GET', 'HEAD'])
  assert.equal(history.requestBody, 'buffered')
  assert.equal(typeof history.fetch, 'function')

  const dismiss = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
  assert.deepEqual(dismiss.methods, ['POST'])
  assert.equal(dismiss.requestBody, 'streaming', 'the handler enforces the plugin body bound itself')

  const status = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/status')
  assert.deepEqual(status.methods, ['GET', 'HEAD'])
  assert.equal(status.requestBody, 'buffered')

  const explain = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/explain')
  assert.deepEqual(explain.methods, ['POST'])
  assert.equal(explain.requestBody, 'buffered')
  assert.equal(typeof explain.fetch, 'function')

  const selfCheck = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/self-check')
  assert.deepEqual(selfCheck.methods, ['GET', 'HEAD'])
  assert.equal(selfCheck.requestBody, 'buffered')
  assert.equal(typeof selfCheck.fetch, 'function')

  const metrics = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/metrics')
  assert.notEqual(metrics, undefined)
  assert.deepEqual(metrics.methods, ['GET', 'HEAD'])
  assert.equal(metrics.requestBody, 'buffered')
  assert.equal(typeof metrics.fetch, 'function')
  harness.disposeAll()
})

test('the authenticated self-check route reports only the bounded running plugin state', async () => {
  const llm = installedDeepSeekLlm([])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()

  const route = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/self-check')
  assert.notEqual(route, undefined)

  const response = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/self-check', { method: 'GET' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.authTransport, 'host-authenticated-connection')
  assert.equal(body.pluginVersion, '0.9.1')
  assert.equal(body.runtimeVersion, '0.9.1')
  assert.equal(body.installedVersion, '0.9.1')
  assert.equal(body.runtimeStatus, 'idle')
  assert.equal(body.reviewerMode, 'balanced')
  assert.equal(body.healthy, true)
  assert.deepEqual(body.routes.map((entry) => entry.name), ['notes', 'history', 'dismiss', 'status', 'session', 'explain', 'config', 'update', 'self-check', 'metrics'])
  assert.equal(body.routes.every((entry) => entry.registered === true), true)
  assert.deepEqual(Object.keys(body.capabilities).sort(), ['adaptiveBudget', 'episodeTrigger', 'evidence', 'explain', 'feedback', 'localMetrics', 'recentCheckDiagnostics', 'updateChecker'])
  assert.equal(body.capabilities.recentCheckDiagnostics, false)
  assert.equal(body.capabilities.feedback, true)
  assert.equal(body.capabilities.explain, true)
  assert.equal(body.capabilities.updateChecker, true)
  assert.equal(body.capabilities.localMetrics, true)
  assert.equal(typeof body.update.currentVersion, 'string')

  // No route may leak conversation-derived or prompt-derived fields.
  const keys = []
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (value === null || typeof value !== 'object') return
    for (const [key, entry] of Object.entries(value)) {
      keys.push(key)
      walk(entry)
    }
  }
  walk(body)
  // The bounded update source is a compile-time constant label, not a note
  // source; it is asserted separately below. Every other field name stays
  // banned.
  for (const banned of ['note', 'notes', 'action', 'explanation', 'customReviewerPrompt', 'additionalInstructions', 'provider', 'model', 'session', 'transcript']) {
    assert.equal(keys.includes(banned), false, 'the self-check must not carry ' + banned)
  }
  assert.equal(body.update.source, 'git-tags')
  assert.equal(body.update.automaticSupported, false)
  assert.equal(typeof body.update.installSpec, 'string')
  if (body.update.installSpec !== '') {
    assert.match(body.update.installSpec, /^github:PipaGs\/dsh-double-take#v\d+\.\d+\.\d+$/)
  }

  const head = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/self-check', { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  const post = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/self-check', { method: 'POST', body: '{}' }))
  assert.equal(post.status, 405)
  harness.disposeAll()
})

test('every declared Fetch route crosses the connection bridge for each of its methods', async () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()

  // Mirrors HostConnectionService.createSharedFetchHandler + bridge(): one
  // requestBody mode is declared per path, and the streaming path hands
  // node:http's body stream to Request. Request rejects a body on GET/HEAD, so
  // a combined GET/HEAD/POST route that declares streaming breaks its reads.
  const bridgeRequest = (route, method, body) => {
    const mode = route.methods.includes(method) ? route.requestBody : 'buffered'
    const url = new URL(route.path, 'http://127.0.0.1')
    if (mode !== 'streaming') {
      return new Request(url, { method, ...(body === undefined ? {} : { body }) })
    }
    return new Request(url, {
      method,
      body: Readable.toWeb(Readable.from(body === undefined ? [] : [body])),
      duplex: 'half',
    })
  }

  for (const route of harness.fetchRoutes) {
    for (const method of route.methods) {
      assert.doesNotThrow(
        () => bridgeRequest(route, method, method === 'POST' ? '{}' : undefined),
        method + ' ' + route.path + ' must cross the connection bridge',
      )
    }
  }

  // A buffered POST keeps its body readable by the plugin's stream reader.
  const session = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/session')
  const buffered = bridgeRequest(session, 'POST', JSON.stringify({ action: 'status' }))
  assert.equal(await buffered.text(), JSON.stringify({ action: 'status' }))
  const response = await session.fetch(bridgeRequest(session, 'POST', JSON.stringify({ action: 'resume', sessionId: 's-bridge' })))
  assert.deepEqual(await response.json(), { ok: true, action: 'resume', resumed: false }, 'a buffered POST body still reaches the handler')
  harness.disposeAll()
})

test('a configured plugin observes a turn, serves the note, and dismisses it over Fetch', async () => {
  const llm = makeLlm(['{"note":"The retry path double-charges.","importance":"critical"}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = harness.listeners[0].listener
  const session = sessionWith('s1', 1, 'done')
  listener(session, session.lastEvent)
  await settle()

  const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
  const listResponse = await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))
  assert.equal(listResponse.headers.get('cache-control'), 'no-store')
  const listed = await listResponse.json()
  assert.equal(listed.ok, true)
  assert.equal(listed.notes.length, 1)
  assert.equal(listed.notes[0].importance, 'critical')
  assert.equal(listed.notes[0].kind, 'unclassified', 'a reply without a class exposes unclassified')
  assert.equal(listed.historyCount, 1, 'the notes payload also carries the bounded history count')

  const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
  const dismissResponse = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', noteId: listed.notes[0].id }),
  }))
  assert.deepEqual(await dismissResponse.json(), { ok: true, dismissed: true })

  const afterResponse = await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))
  assert.deepEqual((await afterResponse.json()).notes, [])
  harness.disposeAll()
})

test('the notes and history routes expose the stored kind and quoted basis', async () => {
  const llm = makeLlm(['{"note":"Cache grows without bound","importance":"high","kind":"tradeoff","because":"use the cache"}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = listenerOf(harness, 'session/event')
  const session = sessionWith('s1', 1, 'We use the cache for speed.')
  listener(session, session.lastEvent)
  await settle()

  const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
  const historyRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/history')
  const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))).json()
  assert.equal(listed.notes[0].kind, 'tradeoff')
  assert.equal(listed.notes[0].because, 'use the cache')

  const history = await (await historyRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/history?sessionId=s1', { method: 'GET' }))).json()
  assert.equal(history.history[0].kind, 'tradeoff')
  assert.equal(history.history[0].because, 'use the cache')
  harness.disposeAll()
})

test('the Fetch resolve route records an exact action and history keeps the note', async () => {
  const llm = makeLlm(['{"note":"Added to the draft.","importance":"high","source":{"path":"src/a.js","line":4}}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = listenerOf(harness, 'session/event')
  // D1: the source path and line marker must be grounded in the excerpt.
  const session = sessionWith('s1', 1, 'The fix is in src/a.js:4.')
  listener(session, session.lastEvent)
  await settle()

  const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
  const historyRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/history')
  const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))).json()
  assert.equal(listed.historyCount, 1)
  const noteId = listed.notes[0].id

  const resolveRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
  const resolved = await resolveRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', noteId, action: 'added_to_chat' }),
  }))
  assert.deepEqual(await resolved.json(), { ok: true, resolved: true, resolution: 'added_to_chat' })

  const after = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))).json()
  assert.deepEqual(after.notes, [], 'a resolved note leaves the active list')
  assert.equal(after.historyCount, 1)

  const history = await (await historyRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/history?sessionId=s1', { method: 'GET' }))).json()
  assert.equal(history.history.length, 1)
  assert.equal(history.history[0].id, noteId)
  assert.equal(history.history[0].resolved, true)
  assert.equal(history.history[0].resolution, 'added_to_chat')
  assert.deepEqual(history.history[0].source, { path: 'src/a.js', line: 4 })
  assert.equal(history.history[0].kind, 'unclassified')
  assert.equal(typeof history.history[0].resolvedAt, 'number')

  const invalid = await resolveRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', noteId, action: 'forgotten' }),
  }))
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { ok: false, error: 'invalid-action' })
  harness.disposeAll()
})

test('the dismiss route annotates an already-dismissed note with a reason', async () => {
  const llm = makeLlm(['{"note":"The retry path double-charges.","importance":"high"}'])
  const harness = makeCtx({ llm })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()

    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('s1', 1, 'done')
    listener(session, session.lastEvent)
    await settle()

    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const historyRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/history')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))).json()
    const noteId = listed.notes[0].id

    const first = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', noteId, action: 'dismissed' }),
    }))
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { ok: true, resolved: true, resolution: 'dismissed' })

    const second = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', noteId, action: 'dismissed', reason: 'too_verbose' }),
    }))
    assert.equal(second.status, 200)
    assert.deepEqual(await second.json(), { ok: true, resolved: false, resolution: 'dismissed' }, 'the payload stays backward compatible')

    const history = await (await historyRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/history?sessionId=s1', { method: 'GET' }))).json()
    assert.equal(history.history.length, 1)
    assert.equal(history.history[0].resolution, 'dismissed')
    assert.equal(history.history[0].dismissReason, 'too_verbose')
  } finally {
    // Release the process-global ownership token even when an assertion fails,
    // so a RED run never leaks ownership into the later plugin tests.
    harness.disposeAll()
  }
})

function nodeBodyRequest(body) {
  const listeners = new Map()
  return {
    method: 'POST',
    on(name, listener) {
      listeners.set(name, listener)
      return this
    },
    async emitBody() {
      if (listeners.has('data')) listeners.get('data')(body)
      if (listeners.has('end')) listeners.get('end')()
    },
  }
}

function nodeFakeResponse() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      if (typeof body === 'string') this.body = body
    },
  }
}

test('the Node-style dismiss handler forwards an optional reason after the resolution', async () => {
  const seen = []
  const engine = {
    notes: () => [],
    historyCount: () => 0,
    dismiss: () => true,
    resolve(sessionId, noteId, resolution) {
      seen.push(['resolve', sessionId, noteId, resolution])
      return true
    },
    annotateDismissReason(sessionId, noteId, reason) {
      seen.push(['reason', sessionId, noteId, reason])
      return true
    },
  }
  const handlers = createRequestHandlers(engine)

  const request = nodeBodyRequest(JSON.stringify({ sessionId: 's1', noteId: 's1:2', action: 'dismissed', reason: 'too_verbose' }))
  const response = nodeFakeResponse()
  const pending = handlers.dismiss(request, response)
  await request.emitBody()
  await pending
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body), { ok: true, resolved: true, resolution: 'dismissed' })
  assert.deepEqual(seen, [
    ['resolve', 's1', 's1:2', 'dismissed'],
    ['reason', 's1', 's1:2', 'too_verbose'],
  ])

  // An absent reason never reaches the annotation seam and never fails the dismiss.
  const plain = nodeBodyRequest(JSON.stringify({ sessionId: 's1', noteId: 's1:3', action: 'dismissed' }))
  const plainResponse = nodeFakeResponse()
  const plainPending = handlers.dismiss(plain, plainResponse)
  await plain.emitBody()
  await plainPending
  assert.equal(plainResponse.status, 200)
  assert.deepEqual(seen.at(-1), ['resolve', 's1', 's1:3', 'dismissed'])
})

test('the Node-style notes handler carries a pending rule proposal', async () => {
  const proposal = { reasonId: 'not_relevant', sentence: 'Skip findings that are not relevant to the current change.' }
  const engine = {
    notes: () => [],
    historyCount: () => 0,
    ruleProposal: () => proposal,
    status: () => ({ session: { noteCount: 0 } }),
    config: () => ({ criticalOnly: false }),
  }
  const handlers = createRequestHandlers(engine)
  const response = nodeFakeResponse()
  await handlers.notes({ method: 'GET', url: '/dsh-double-take/notes?sessionId=s1' }, response)
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body).ruleProposal, proposal)
})

test('the status route reports activity without exposing conversation or note text', async () => {
  const secret = 'PRIVATE-MARKER-42'
  const llm = installedDeepSeekLlm([JSON.stringify({ note: `note ${secret}`, importance: 'high' })])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = harness.listeners[0].listener
  const session = sessionWith('s-status', 1, `answer ${secret}`)
  listener(session, session.lastEvent)
  await settle()

  const statusRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/status')
  assert.equal(typeof statusRoute?.fetch, 'function')

  const response = await statusRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/status?sessionId=s-status', { method: 'GET' }))
  const text = await response.text()
  const snapshot = JSON.parse(text)
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.configured, true)
  assert.deepEqual(snapshot.route, { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(snapshot.routeResolutions, 1)
  assert.equal(snapshot.session.reviewStarts, 1)
  assert.equal(snapshot.session.lastOutcome, 'noted')
  assert.equal(snapshot.session.noteCount, 1)
  assert.equal(text.includes(secret), false, 'diagnostics must not leak conversation or note text')

  const head = await statusRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/status?sessionId=s-status', { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  const wrongMethod = await statusRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/status', { method: 'POST' }))
  assert.equal(wrongMethod.status, 405)
  harness.disposeAll()
})

test('a listener failure is contained instead of escaping into the host', async () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  const listener = harness.listeners[0].listener
  assert.doesNotThrow(() => listener({ get header() { throw new Error('hostile session') } }, { type: 'turn/end', data: {} }))
  await settle()
  harness.disposeAll()
})

// --- Phase 2: the session route, session/disposed, and process-global ownership ---

function sessionRouteOf(harness) {
  return harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/session')
}

function listenerOf(harness, eventName) {
  const found = harness.listeners.find((entry) => entry.eventName === eventName)
  return found === undefined ? undefined : found.listener
}

function sessionUrl(id) {
  return `http://127.0.0.1/api/dsh-double-take/session?sessionId=${id}`
}

function postSession(action, body = {}) {
  return new Request('http://127.0.0.1/api/dsh-double-take/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  })
}

test('the session route is registered with GET, HEAD, and POST on the Fetch carrier', () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()

  const route = sessionRouteOf(harness)
  assert.notEqual(route, undefined)
  assert.deepEqual(route.methods, ['GET', 'HEAD', 'POST'])
  assert.equal(route.requestBody, 'buffered', 'GET/HEAD share the path, so the carrier must buffer')
  assert.equal(typeof route.fetch, 'function')
  harness.disposeAll()
})

test('the session route serves the effective route and its source without leaking text', async () => {
  const secret = 'SESSION-ROUTE-SECRET-91'
  const llm = makeLlm([JSON.stringify({ note: `note ${secret}`, importance: 'high' })])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = listenerOf(harness, 'session/event')
  const session = sessionWith('s1', 1, `answer ${secret}`)
  listener(session, session.lastEvent)
  await settle()

  const route = sessionRouteOf(harness)
  const response = await route.fetch(new Request(sessionUrl('s1'), { method: 'GET' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const text = await response.text()
  assert.equal(text.includes(secret), false, 'the session view must not leak conversation or note text')
  const view = JSON.parse(text)
  assert.equal(view.ok, true)
  assert.equal(view.sessionId, 's1')
  assert.equal(view.configured, true)
  assert.equal(view.effectiveRouteSource, 'global')
  assert.deepEqual(view.effectiveRoute, { provider: 'p', model: 'm' })
  assert.equal(view.sessionOverride, null)

  const head = await route.fetch(new Request(sessionUrl('s1'), { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  const wrongMethod = await route.fetch(new Request(sessionUrl('s1'), { method: 'PUT' }))
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD, POST')
  harness.disposeAll()
})

test('the session route POST set-model and reset-model change the reviewer route', async () => {
  const llm = makeLlm(['{"note":"first finding","importance":"high"}', '{"note":"second finding","importance":"high"}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()
  const route = sessionRouteOf(harness)

  const set = await route.fetch(postSession('set-model', { sessionId: 's1', provider: 'vendor', model: 'model-x' }))
  assert.equal(set.status, 200)
  const setBody = await set.json()
  assert.equal(setBody.ok, true)
  assert.equal(setBody.action, 'set-model')
  assert.equal(setBody.effectiveRouteSource, 'session')
  assert.deepEqual(setBody.sessionOverride, { provider: 'vendor', model: 'model-x' })
  assert.deepEqual(setBody.effectiveRoute, { provider: 'vendor', model: 'model-x' })

  const listener = listenerOf(harness, 'session/event')
  const session = sessionWith('s1', 1, 'done')
  listener(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls[0].provider, 'vendor')
  assert.equal(llm.calls[0].model, 'model-x')
  assert.equal(llm.calls[0].maxTokens, 768)

  const reset = await route.fetch(postSession('reset-model', { sessionId: 's1' }))
  assert.equal(reset.status, 200)
  const resetBody = await reset.json()
  assert.equal(resetBody.ok, true)
  assert.equal(resetBody.action, 'reset-model')
  assert.equal(resetBody.removed, true)
  assert.equal(resetBody.effectiveRouteSource, 'global')
  assert.deepEqual(resetBody.sessionOverride, null)

  session.events.push(
    { type: 'user/message', seq: 90, data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'q2' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 91, data: { turn: 2, step: 0, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'two' }], source: { kind: 'model' } }, stream: [] } },
    { type: 'turn/end', seq: 92, data: { turn: 2, reason: { kind: 'completed' } } },
  )
  session.lastEvent = session.events[session.events.length - 1]
  listener(session, session.lastEvent)
  await settle()
  assert.equal(llm.calls[1].provider, 'p')
  assert.equal(llm.calls[1].model, 'm')
  harness.disposeAll()
})

test('the session route POST resume reports whether a paused runtime resumed', async () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()
  const response = await sessionRouteOf(harness).fetch(postSession('resume', { sessionId: 's1' }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, action: 'resume', resumed: false })
  harness.disposeAll()
})

test('the session route bounds and rejects invalid POSTs without throwing', async () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()
  const route = sessionRouteOf(harness)

  const unsupported = await route.fetch(postSession('delete-everything', { sessionId: 's1' }))
  assert.equal(unsupported.status, 400)
  assert.deepEqual(await unsupported.json(), { ok: false, error: 'unsupported-action' })

  const missingSession = await route.fetch(postSession('set-model', { provider: 'p', model: 'm' }))
  assert.equal(missingSession.status, 400)
  assert.deepEqual(await missingSession.json(), { ok: false, error: 'invalid-session' })

  const blankRoute = await route.fetch(postSession('set-model', { sessionId: 's1', provider: '  ', model: 'm' }))
  assert.equal(blankRoute.status, 400)
  assert.deepEqual(await blankRoute.json(), { ok: false, error: 'invalid-route' })

  const oversized = await route.fetch(postSession('set-model', { sessionId: 's1', provider: 'p', model: 'x'.repeat(9000) }))
  assert.equal(oversized.status, 400)
  assert.deepEqual(await oversized.json(), { ok: false, error: 'invalid-body' })

  const noBody = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/session', { method: 'POST' }))
  assert.equal(noBody.status, 400)
  assert.deepEqual(await noBody.json(), { ok: false, error: 'invalid-body' })
  harness.disposeAll()
})

test('the session route POST decline-rule-proposal suppresses a pending proposal and bounds unknown reasons', async () => {
  const llm = makeLlm(['{"note":"a","importance":"high"}', '{"note":"b","importance":"high"}', '{"note":"c","importance":"high"}'])
  const harness = makeCtx({ llm })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const sessionRoute = sessionRouteOf(harness)
    const notesUrl = 'http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1'
    const sentence = 'Skip findings that are not relevant to the current change.'
    for (const name of ['s1', 's2', 's3']) {
      const session = sessionWith(name, 1, 'done')
      listener(session, session.lastEvent)
      await settle()
      const listed = await (await notesRoute.fetch(new Request(`http://127.0.0.1/api/dsh-double-take/notes?sessionId=${name}`, { method: 'GET' }))).json()
      const noteId = listed.notes[0].id
      const dismissed = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: name, noteId, action: 'dismissed', reason: 'not_relevant' }),
      }))
      assert.equal(dismissed.status, 200)
    }

    // The notes envelope carries the proposal while it is pending.
    const pending = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
    assert.deepEqual(pending.ruleProposal, { reasonId: 'not_relevant', sentence })

    const unknown = await sessionRoute.fetch(postSession('decline-rule-proposal', { sessionId: 's1', reasonId: 'already_known' }))
    assert.equal(unknown.status, 400)
    assert.deepEqual(await unknown.json(), { ok: false, error: 'invalid-reason' })
    const missing = await sessionRoute.fetch(postSession('decline-rule-proposal', { sessionId: 's1' }))
    assert.equal(missing.status, 400)
    assert.deepEqual(await missing.json(), { ok: false, error: 'invalid-reason' })
    const stillPending = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
    assert.deepEqual(stillPending.ruleProposal, { reasonId: 'not_relevant', sentence }, 'a bounded 400 declines nothing')

    const declined = await sessionRoute.fetch(postSession('decline-rule-proposal', { sessionId: 's1', reasonId: 'not_relevant' }))
    assert.equal(declined.status, 200)
    assert.deepEqual(await declined.json(), { ok: true, action: 'decline-rule-proposal', declined: true })
    const after = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
    assert.equal(after.ruleProposal ?? null, null, 'the decline suppresses the proposal')
  } finally {
    harness.disposeAll()
  }
})

test('session/disposed forgets the session notes and its override', async () => {
  const llm = makeLlm(['{"note":"dispose me","importance":"high"}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const listener = listenerOf(harness, 'session/event')
  const session = sessionWith('s1', 1, 'done')
  listener(session, session.lastEvent)
  await settle()

  const notesUrl = 'http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1'
  const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
  assert.equal((await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()).notes.length, 1)

  const historyUrl = 'http://127.0.0.1/api/dsh-double-take/history?sessionId=s1'
  const historyRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/history')
  assert.equal((await (await historyRoute.fetch(new Request(historyUrl, { method: 'GET' }))).json()).history.length, 1)

  const disposedListener = listenerOf(harness, 'session/disposed')
  assert.equal(typeof disposedListener, 'function')
  disposedListener({ header: { id: 's1' } })

  const after = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
  assert.deepEqual(after.notes, [])
  assert.deepEqual((await (await historyRoute.fetch(new Request(historyUrl, { method: 'GET' }))).json()).history, [], 'disposal clears history too')

  assert.doesNotThrow(() => disposedListener({ get header() { throw new Error('hostile session') } }))
  assert.doesNotThrow(() => disposedListener('s1'))
  harness.disposeAll()
})

test('the session route turns an unexpected engine failure into a bounded 500', async () => {
  const engine = {
    sessionConfig() {
      throw new Error('boom')
    },
    setSessionModel() {
      throw new Error('boom')
    },
    resetSessionModel() {
      throw new Error('boom')
    },
    resume() {
      throw new Error('boom')
    },
  }
  const handlers = createFetchHandlers(engine)

  const getResponse = await handlers.session(new Request('http://127.0.0.1/api/dsh-double-take/session?sessionId=s1', { method: 'GET' }))
  assert.equal(getResponse.status, 500)
  assert.deepEqual(await getResponse.json(), { ok: false, error: 'internal' })

  const postResponse = await handlers.session(new Request('http://127.0.0.1/api/dsh-double-take/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resume', sessionId: 's1' }),
  }))
  assert.equal(postResponse.status, 500)
  assert.deepEqual(await postResponse.json(), { ok: false, error: 'internal' })
})

test('ownership is a process-global token across fresh module imports and releases its active claim on disposal', async () => {
  const base = new URL('../lib/index.js', import.meta.url).href
  const firstModule = await import(`${base}?phase2=a`)
  const secondModule = await import(`${base}?phase2=b`)

  const first = makeCtx({ llm: makeLlm([]) })
  firstModule.apply(first.ctx, { provider: 'p', model: 'm' })
  assert.equal(first.listeners.length, 3, 'the first fresh module owns the process-global slot')
  assert.notEqual(globalThis[Symbol.for('dsh-double-take.reviewer-owner')], undefined, 'the new ownership symbol is claimed')
  assert.equal(globalThis[Symbol.for('dsh-you-should-know.reviewer-owner')], undefined, 'the old ownership symbol is unused')

  const second = makeCtx({ llm: makeLlm([]) })
  secondModule.apply(second.ctx, { provider: 'p', model: 'm' })
  assert.equal(second.listeners.length, 0, 'a second fresh module instance stays inert')
  assert.equal(second.injected.length, 0)

  first.disposeAll()
  first.disposeAll()
  const released = globalThis[Symbol.for('dsh-double-take.reviewer-owner')]
  assert.notEqual(released, undefined, 'the inactive released token stays as the queue carrier')
  assert.equal(released.active, false, 'the released token is inactive')
  const third = makeCtx({ llm: makeLlm([]) })
  secondModule.apply(third.ctx, { provider: 'p', model: 'm' })
  assert.equal(third.listeners.length, 3, 'the released token can be claimed again')
  const fresh = globalThis[Symbol.for('dsh-double-take.reviewer-owner')]
  assert.notEqual(fresh, released, 'the third apply claims a fresh ownership token')
  assert.equal(fresh.active, true, 'the fresh ownership token is active')

  third.disposeAll()
  second.disposeAll()
})

test('a stale disposer cannot deactivate a newer ownership token', async () => {
  const { releaseOwnership } = await import('../lib/index.js')
  assert.equal(typeof releaseOwnership, 'function', 'the release ownership seam is exported')
  const registryKey = Symbol.for('dsh-double-take.reviewer-owner')
  const first = makeCtx({ llm: makeLlm([]) })
  const third = makeCtx({ llm: makeLlm([]) })
  let thirdToken
  try {
    apply(first.ctx, { provider: 'p', model: 'm' })
    const firstTeardown = first.effectDisposer('dsh-double-take: teardown')
    assert.equal(typeof firstTeardown, 'function', 'the first owner has a teardown closure')
    const firstToken = globalThis[registryKey]
    assert.notEqual(firstToken, undefined)
    assert.equal(firstToken.active, true)

    // Hand the slot over without consuming the first teardown closure, so the
    // captured closure is still live when the third owner claims its token.
    releaseOwnership(firstToken)
    assert.equal(firstToken.active, false)
    assert.equal(globalThis[registryKey], firstToken, 'release leaves the inactive token as the queue carrier')

    apply(third.ctx, { provider: 'p', model: 'm' })
    assert.equal(third.listeners.length, 3)
    thirdToken = globalThis[registryKey]
    assert.notEqual(thirdToken, firstToken, 'the third apply claims a fresh ownership token')
    assert.equal(thirdToken.active, true)

    firstTeardown()
    assert.equal(globalThis[registryKey], thirdToken, 'the stale disposer cannot clear the newer token')
    assert.equal(thirdToken.active, true, 'the stale disposer cannot deactivate the newer token')
    assert.equal(third.listeners.length, 3, 'the newer owner keeps its listeners')

    const foreign = { active: true, queue: Promise.resolve() }
    releaseOwnership(foreign)
    assert.equal(foreign.active, true, 'release ignores a token the registry does not own')
  } finally {
    third.disposeAll()
    first.disposeAll()
  }
  assert.equal(globalThis[registryKey], thirdToken, 'disposal leaves the inactive carrier in the registry')
  assert.equal(thirdToken.active, false)
})

// --- Phase 3: the live config route and the settings integration ---

test('the plugin registers the config route on the connection Fetch carrier', () => {
  const harness = makeCtx({ llm: makeLlm([]) })
  apply(harness.ctx, { provider: 'p', model: 'm' })
  harness.runInjections()

  const config = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/config')
  assert.notEqual(config, undefined)
  assert.deepEqual(config.methods, ['GET', 'HEAD', 'POST'])
  assert.equal(config.requestBody, 'buffered', 'GET/HEAD share the path, so the carrier must buffer')
  assert.equal(typeof config.fetch, 'function')
  harness.disposeAll()
})

test('the config route is writable and persists the row through the settings service', async () => {
  const updates = []
  const llm = installedDeepSeekLlm([])
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      updates.push({ key, section, replaced: true })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({ llm, settings })
  apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()

  const route = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/config')
  const read = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', { method: 'GET' }))
  const body = await read.json()
  assert.equal(body.writable, true)
  assert.equal(body.config.mode, 'automatic')
  assert.deepEqual(body.catalog.providers.map((entry) => entry.id), ['deepseek-official'])

  const saved = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'pinned', provider: 'deepseek-official', model: 'deepseek-flash' }),
  }))
  assert.equal(saved.status, 200)
  const savedBody = await saved.json()
  assert.equal(savedBody.config.mode, 'pinned')
  assert.equal(savedBody.config.provider, 'deepseek-official')
  assert.deepEqual(updates, [{
    key: 'double-take',
    patch: {
      autoCheckUpdates: true,
      updateBehavior: 'ask-before-update',
      lastAutoCheckDate: '',
      lastSeenLatestVersion: '',
      dismissedUpdateVersion: '',
      recentCheckDiagnostics: false,
      topicMemory: '{"version":1,"topics":[],"seen":[]}',
      localMetrics: JSON.stringify(emptyMetrics()),
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    },
  }])
  harness.disposeAll()
})

test('the config route reports read-only and refuses to persist without a settings service', async () => {
  const harness = makeCtx({ llm: installedDeepSeekLlm([]) })
  apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1 })
  harness.runInjections()
  const route = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/config')

  const read = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', { method: 'GET' }))
  assert.equal((await read.json()).writable, false)

  const saved = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'automatic' }),
  }))
  assert.equal(saved.status, 503)
  assert.deepEqual(await saved.json(), { ok: false, error: 'settings-unavailable' })
  harness.disposeAll()
})

test('the session route POST set-mode and reset-mode isolate the strictness mode', async () => {
  const llm = makeLlm(['{"note":"hi","importance":"high"}', '{"note":"hi","importance":"high"}'])
  const harness = makeCtx({ llm })
  apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, reviewerMode: 'relaxed' })
  harness.runInjections()
  const route = sessionRouteOf(harness)

  const set = await route.fetch(postSession('set-mode', { sessionId: 's1', mode: 'strict' }))
  assert.equal(set.status, 200)
  const setBody = await set.json()
  assert.equal(setBody.ok, true)
  assert.equal(setBody.action, 'set-mode')
  assert.equal(setBody.effectiveMode, 'strict')
  assert.equal(setBody.effectiveModeSource, 'session')
  assert.equal(setBody.sessionModeOverride, 'strict')
  assert.equal(setBody.globalMode, 'relaxed', 'a session override never mutates the global mode')

  const other = await (await route.fetch(new Request(sessionUrl('s2'), { method: 'GET' }))).json()
  assert.equal(other.effectiveMode, 'relaxed')
  assert.equal(other.sessionModeOverride, null)

  const reset = await route.fetch(postSession('reset-mode', { sessionId: 's1' }))
  assert.equal(reset.status, 200)
  const resetBody = await reset.json()
  assert.equal(resetBody.effectiveMode, 'relaxed')
  assert.equal(resetBody.sessionModeOverride, null)
  assert.equal(resetBody.removed, true)

  const invalid = await route.fetch(postSession('set-mode', { sessionId: 's1', mode: 'loose' }))
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { ok: false, error: 'invalid-mode' })

  const oversized = await route.fetch(postSession('set-mode', { sessionId: 's1', mode: 'x'.repeat(9000) }))
  assert.equal(oversized.status, 400)
  assert.deepEqual(await oversized.json(), { ok: false, error: 'invalid-body' })
  harness.disposeAll()
})

test('the plugin runs the day-first automatic update check through the shell and settings seams', async () => {
  const shellCalls = []
  const updates = []
  const shell = {
    resolve(request) {
      shellCalls.push(request)
      return { ...request, onExpiry: 'kill' }
    },
    async execute() {
      return { result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000, stdout: { text: updateTagListing('v0.4.0'), truncated: false }, stderr: { text: '', truncated: false } }) }
    },
  }
  const settings = {
    async update(key, patch) {
      updates.push({ key, patch })
    },
    async replace() {},
  }
  const harness = makeCtx({ llm: makeLlm([]), shell, settings })
  apply(harness.ctx, { provider: 'p', model: 'm' })

  const deadline = Date.now() + 2000
  while (updates.length === 0 && Date.now() < deadline) await settle()

  assert.equal(shellCalls.length, 1, 'one automatic check runs on the first activation of the day')
  assert.equal(shellCalls[0].command, TAG_DISCOVERY_COMMAND, 'the request is the one fixed discovery command')
  assert.equal(Object.hasOwn(shellCalls[0], 'url'), false, 'the request carries no release URL')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].key, 'double-take')
  assert.equal(updates[0].patch.lastSeenLatestVersion, 'v0.4.0')
  const now = new Date()
  const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
  assert.equal(updates[0].patch.lastAutoCheckDate, today, 'only a successful automatic check stamps the local date')
  harness.disposeAll()

  // A restart in the same local day, with the stamped date persisted, must not
  // make a second automatic request.
  const again = makeCtx({ llm: makeLlm([]), shell, settings })
  apply(again.ctx, { provider: 'p', model: 'm', lastAutoCheckDate: today, lastSeenLatestVersion: 'v0.4.0' })
  await settle()
  await settle()
  assert.equal(shellCalls.length, 1, 'a same-day restart does not repeat the check')
  again.disposeAll()
})

test('a volatile config edit reaches the update state without a remount', async () => {
  const today = new Date()
  const dateKey = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0')
  const settingsUpdates = []
  const shell = {
    resolve(request) {
      return { ...request, onExpiry: 'kill' }
    },
    async execute() {
      return { result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000, stdout: { text: updateTagListing('v0.4.0'), truncated: false }, stderr: { text: '', truncated: false } }) }
    },
  }
  const settings = {
    async update(key, patch) {
      settingsUpdates.push({ key, patch })
    },
    async replace() {},
  }
  const harness = makeCtx({ llm: makeLlm([]), shell, settings })
  const rawConfig = { provider: 'p', model: 'm', autoCheckUpdates: true, updateBehavior: 'ask-before-update', lastAutoCheckDate: dateKey, lastSeenLatestVersion: 'v0.4.0' }
  apply(harness.ctx, rawConfig)
  harness.runInjections()
  assert.equal(settingsUpdates.length, 0, 'a day already checked makes no automatic request')

  const listener = harness.listeners.find((entry) => entry.eventName === 'loader/volatile-update').listener
  rawConfig.autoCheckUpdates = false
  rawConfig.updateBehavior = 'notify-only'
  listener()
  await settle()

  const route = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/update')
  const body = await (await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/update', { method: 'GET' }))).json()
  assert.equal(body.update.autoCheckUpdates, false)
  assert.equal(body.update.updateBehavior, 'notify-only')
  assert.equal(body.update.lastAutoCheckDate, dateKey, 'the persisted date survives the volatile edit')
  assert.equal(body.update.latestTag, 'v0.4.0')
  harness.disposeAll()
})

test('metrics-only volatile updates do not re-arm update discovery while a preference change does', async () => {
  const shellAttempts = []
  const shell = {
    resolve(request) {
      return { ...request, onExpiry: 'kill' }
    },
    async execute(request) {
      shellAttempts.push(request)
      return {
        result: async () => ({
          exitCode: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 1000,
          stdout: { text: '', truncated: false },
          stderr: { text: 'discovery failed', truncated: false },
        }),
      }
    },
  }
  const updates = []
  const rawConfig = { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }
  let harness
  const settings = {
    async update(key, patch) {
      updates.push({ key, patch })
      Object.assign(rawConfig, patch)
      for (const entry of harness.listeners) {
        if (entry.eventName === 'loader/volatile-update') entry.listener()
      }
    },
    async replace() {},
  }
  harness = makeCtx({ llm: makeLlm(['{"note":null,"importance":null}']), shell, settings })
  try {
    apply(harness.ctx, rawConfig)
    harness.runInjections()
    const updateRoute = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/update')
    assert.notEqual(updateRoute, undefined)
    const updateStatus = async () => {
      const response = await updateRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/update', { method: 'GET' }))
      return (await response.json()).update
    }
    await waitFor(() => shellAttempts.length === 1, 'the startup discovery did not run')
    await waitFor(async () => (await updateStatus()).lastResult === 'failed', 'the startup discovery failure did not settle')

    const sessionListener = listenerOf(harness, 'session/event')
    const session = sessionWith('metrics-update-loop', 1, 'done')
    sessionListener(session, session.lastEvent)
    const metricsWrites = () => updates.filter((update) => update.patch.localMetrics !== undefined)
    await waitFor(() => metricsWrites().some((update) => {
      const snapshot = parseMetrics(update.patch.localMetrics)
      return snapshot.reviews.jobs === 1 && snapshot.reviews.outcomes.silent === 1
    }), 'the silent review did not persist its metrics')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(metricsWrites().length >= 1, 'the silent review issued metrics updates')
    assert.equal(shellAttempts.length, 1, 'metrics-only notifications must not start another discovery attempt')

    await settings.update('double-take', { updateBehavior: 'notify-only' })
    await waitFor(() => shellAttempts.length === 2, 'a real update preference change must re-arm immediate discovery')
    await waitFor(async () => (await updateStatus()).lastResult === 'failed', 'the re-armed discovery failure did not settle')
  } finally {
    harness.disposeAll()
  }
})

test('the full-config rule Add round-trips through the config route without resetting volatile fields', async () => {
  const updates = []
  const llm = installedDeepSeekLlm([
    '{"note":"a","importance":"critical"}',
    '{"note":"b","importance":"critical"}',
    '{"note":"c","importance":"critical"}',
  ])
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      updates.push({ key, section, replaced: true })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({ llm, settings })
  try {
    apply(harness.ctx, {
      minDeltaChars: 0,
      cooldownTurns: 1,
      reviewerMode: 'strict',
      additionalInstructions: 'Existing instruction.',
      customReviewerPrompt: 'Custom prompt.',
      maxContextMessages: 12,
      maxTokens: 768,
      maxReviewerCallsPerHour: 9,
      criticalOnly: true,
      recentCheckDiagnostics: true,
    })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const configRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/config')
    assert.ok(listener && notesRoute && dismissRoute && configRoute)
    const notesUrl = (name) => `http://127.0.0.1/api/dsh-double-take/notes?sessionId=${name}`
    const configUrl = 'http://127.0.0.1/api/dsh-double-take/config'
    const readConfig = async () => {
      const response = await configRoute.fetch(new Request(configUrl, { method: 'GET' }))
      assert.equal(response.status, 200)
      return (await response.json()).config
    }
    for (const name of ['s1', 's2', 's3']) {
      const session = sessionWith(name, 1, 'done')
      listener(session, session.lastEvent)
      await settle()
      const listed = await (await notesRoute.fetch(new Request(notesUrl(name), { method: 'GET' }))).json()
      assert.equal(listed.notes.length, 1, 'the critical finding stays visible under criticalOnly')
      const dismissed = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: name, noteId: listed.notes[0].id, action: 'dismissed', reason: 'not_relevant' }),
      }))
      assert.equal(dismissed.status, 200)
    }
    await settle()
    const topicUpdates = updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.topicMemory !== undefined)
    const metricsUpdates = updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined)
    assert.equal(topicUpdates.length, 3, 'each delivered note records one durable update')
    for (const update of topicUpdates) {
      assert.equal(update.key, 'double-take')
      assert.deepEqual(Object.keys(update.patch), ['topicMemory'])
    }
    assert.ok(metricsUpdates.length > 0, 'delivering notes also writes metrics through merge-only updates')
    for (const update of metricsUpdates) {
      assert.equal(update.key, 'double-take')
      assert.deepEqual(Object.keys(update.patch), ['localMetrics'])
      assert.equal(JSON.parse(update.patch.localMetrics).version, 1)
    }
    assert.equal(updates.length, topicUpdates.length + metricsUpdates.length, 'no other update shape was written before the config save')
    for (const update of updates) assert.equal('replaced' in update, false)
    const durableBlob = topicUpdates[topicUpdates.length - 1].patch.topicMemory
    const latestMetricsBlob = metricsUpdates[metricsUpdates.length - 1].patch.localMetrics
    const latestMetrics = parseMetrics(latestMetricsBlob)
    assert.equal(latestMetrics.reviews.jobs, 3)
    assert.equal(latestMetrics.notes.shown, 3)
    assert.equal(latestMetrics.notes.dismissed, 3)
    updates.length = 0
    const sentence = 'Skip findings that are not relevant to the current change.'
    const pending = await (await notesRoute.fetch(new Request(notesUrl('s1'), { method: 'GET' }))).json()
    assert.deepEqual(pending.ruleProposal, { reasonId: 'not_relevant', sentence })

    const baseline = await readConfig()
    assert.equal(baseline.mode, 'automatic')
    assert.equal(baseline.criticalOnly, true)
    assert.equal(baseline.recentCheckDiagnostics, true)
    assert.equal(baseline.additionalInstructions, 'Existing instruction.')
    const instructions = baseline.additionalInstructions + ' ' + sentence
    const payload = {
      mode: baseline.mode,
      reviewerMode: baseline.reviewerMode,
      additionalInstructions: instructions,
      customReviewerPrompt: baseline.customReviewerPrompt,
      minDeltaChars: baseline.minDeltaChars,
      cooldownTurns: baseline.cooldownTurns,
      maxContextMessages: baseline.maxContextMessages,
      maxTokens: baseline.maxTokens,
      maxReviewerCallsPerHour: baseline.maxReviewerCallsPerHour,
      criticalOnly: baseline.criticalOnly,
    }
    const saved = await configRoute.fetch(new Request(configUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))
    assert.equal(saved.status, 200)
    const savedBody = await saved.json()
    assert.equal(savedBody.ok, true)
    const expectedConfig = { ...baseline, additionalInstructions: instructions }
    assert.deepEqual(savedBody.config, expectedConfig)
    const { mode: _mode, ...fields } = payload
    assert.deepEqual(updates, [{
      key: 'double-take',
      replaced: true,
      section: {
        autoCheckUpdates: true,
        updateBehavior: 'ask-before-update',
        lastAutoCheckDate: '',
        lastSeenLatestVersion: '',
        dismissedUpdateVersion: '',
        recentCheckDiagnostics: true,
        topicMemory: durableBlob,
        localMetrics: latestMetricsBlob,
        ...fields,
      },
    }], 'the automatic config write preserves every volatile field and sends criticalOnly')
    assert.deepEqual(await readConfig(), expectedConfig, 'a fresh GET returns every saved field unchanged')
    const afterAdd = await (await notesRoute.fetch(new Request(notesUrl('s1'), { method: 'GET' }))).json()
    assert.equal(afterAdd.ruleProposal ?? null, null, 'the engine stops proposing the saved sentence')
  } finally {
    harness.disposeAll()
  }
})

test('an automatic settings.replace preserves topicMemory through preserveFields', async () => {
  const updates = []
  const seeded = JSON.stringify({
    version: 1,
    topics: [{ tokens: ['cache', 'invalidation', 'race'], addedAt: 1700000000000, lastMatchAt: 1700000000000, matches: 0 }],
    seen: [],
  })
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      updates.push({ key, section, replaced: true })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({ llm: makeLlm([]), settings })
  try {
    apply(harness.ctx, { minDeltaChars: 0, cooldownTurns: 1, topicMemory: seeded })
    harness.runInjections()
    const route = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/config')
    assert.ok(route, 'the config route is registered')
    const saved = await route.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'automatic' }),
    }))
    assert.equal(saved.status, 200)
    assert.equal(updates.length, 1)
    assert.equal(updates[0].replaced, true)
    assert.equal(updates[0].key, 'double-take')
    assert.equal(updates[0].section.topicMemory, seeded, 'the automatic replace carries the current durable blob')
    assert.equal(updates[0].section.localMetrics, JSON.stringify(emptyMetrics()), 'the replace also carries the current metrics blob')
  } finally {
    harness.disposeAll()
  }
})

test('knew_it and delivery write topicMemory through settings.update merge and fail quiet when read-only', async () => {
  const writes = []
  const settings = {
    update(key, patch) {
      writes.push({ key, patch })
      return Promise.resolve()
    },
    replace() {
      return Promise.resolve()
    },
  }
  const harness = makeCtx({ llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']), settings })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('s1', 1, 'done')
    listener(session, session.lastEvent)
    await settle()

    const topicWrites = () => writes.filter((write) => write.patch && Object.keys(write.patch).length === 1 && write.patch.topicMemory !== undefined)
    const assertMergeOnlyWrites = () => {
      for (const write of writes) {
        assert.equal(write.key, 'double-take')
        assert.equal(Object.keys(write.patch).length, 1)
        assert.ok(Object.hasOwn(write.patch, 'topicMemory') || Object.hasOwn(write.patch, 'localMetrics'), 'settings.update only merges one persisted field')
      }
    }
    const deliveredTopic = topicWrites()
    assert.equal(deliveredTopic.length, 1, 'delivery records one durable topic write')
    assertMergeOnlyWrites()
    assert.equal(deliveredTopic[0].key, 'double-take')
    assert.deepEqual(Object.keys(deliveredTopic[0].patch), ['topicMemory'], 'delivery merges only the durable blob')
    const delivered = JSON.parse(deliveredTopic[0].patch.topicMemory)
    assert.equal(delivered.version, 1)
    assert.equal(delivered.seen.length, 1)
    assert.deepEqual(delivered.topics, [])

    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=s1', { method: 'GET' }))).json()
    assert.equal(listed.notes.length, 1)
    const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', noteId: listed.notes[0].id, action: 'knew_it' }),
    }))
    assert.deepEqual(await resolved.json(), { ok: true, resolved: true, resolution: 'knew_it' })

    const afterKnew = topicWrites()
    assert.equal(afterKnew.length, 2, 'knew_it records one durable topic write')
    assertMergeOnlyWrites()
    const acknowledgedWrite = afterKnew[1]
    assert.equal(acknowledgedWrite.key, 'double-take')
    assert.deepEqual(Object.keys(acknowledgedWrite.patch), ['topicMemory'])
    const acknowledged = JSON.parse(acknowledgedWrite.patch.topicMemory)
    assert.equal(acknowledged.version, 1)
    assert.equal(acknowledged.topics.length, 1)
    const acknowledgedTokens = acknowledged.topics[0].tokens
    assert.ok(acknowledgedTokens.includes('cache'))
    assert.equal(acknowledgedTokens.join(' '), 'the cache invalidation race corrupts reads', 'durable topic tokens reconstruct the normalized acknowledged note body')
  } finally {
    harness.disposeAll()
  }

  // A settings service that rejects the durable write must not disturb the reviewer.
  const rejecting = makeCtx({
    llm: makeLlm(['{"note":"A read-only finding still reaches the card.","importance":"high"}']),
    settings: {
      update() { return Promise.reject(new Error('read-only')) },
      replace() { return Promise.resolve() },
    },
  })
  try {
    apply(rejecting.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    rejecting.runInjections()
    const listener = listenerOf(rejecting, 'session/event')
    const session = sessionWith('r1', 1, 'done')
    listener(session, session.lastEvent)
    await settle()
    const notesRoute = rejecting.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = rejecting.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=r1', { method: 'GET' }))).json()
    assert.equal(listed.notes.length, 1, 'a rejected settings write leaves delivery working')
    const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'r1', noteId: listed.notes[0].id, action: 'knew_it' }),
    }))
    assert.deepEqual(await resolved.json(), { ok: true, resolved: true, resolution: 'knew_it' })
  } finally {
    rejecting.disposeAll()
  }
})

test('short CJK note tokens can reproduce the acknowledged note body while local metrics stay text-free', async () => {
  const noteText = '请先备份数据库。'
  const normalizedNote = '请先备份数据库'
  const writes = []
  const settings = {
    update(key, patch) {
      writes.push({ key, patch })
      return Promise.resolve()
    },
    replace() {
      return Promise.resolve()
    },
  }
  const harness = makeCtx({ llm: makeLlm([JSON.stringify({ note: noteText, importance: 'high' })]), settings })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('c1', 1, 'done')
    listener(session, session.lastEvent)
    await settle()

    const fieldWrites = (field) => writes.filter((write) => write.key === 'double-take' && write.patch && Object.keys(write.patch).length === 1 && write.patch[field] !== undefined)
    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=c1', { method: 'GET' }))).json()
    assert.equal(listed.notes.length, 1)
    assert.equal(listed.notes[0].note, noteText)
    const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'c1', noteId: listed.notes[0].id, action: 'knew_it' }),
    }))
    assert.deepEqual(await resolved.json(), { ok: true, resolved: true, resolution: 'knew_it' })

    const acknowledgedWrite = await waitFor(() => {
      const topicWrites = fieldWrites('topicMemory')
      const last = topicWrites[topicWrites.length - 1]
      return last && JSON.parse(last.patch.topicMemory).topics.length === 1 ? last : undefined
    }, 'knew_it must persist the acknowledged topic tokens')
    const acknowledged = JSON.parse(acknowledgedWrite.patch.topicMemory)
    assert.equal(acknowledged.version, 1)
    assert.equal(acknowledged.topics.length, 1)
    const tokens = acknowledged.topics[0].tokens
    assert.deepEqual(tokens, [normalizedNote], 'the short CJK note becomes one token equal to its normalized body')
    assert.equal(tokens.join(' '), normalizedNote)
    assert.ok(acknowledgedWrite.patch.topicMemory.includes(normalizedNote), 'the stored topic tokens contain the whole normalized note body')

    const metricsBlob = await waitFor(() => {
      const localWrites = fieldWrites('localMetrics')
      const last = localWrites[localWrites.length - 1]
      return last && parseMetrics(last.patch.localMetrics).notes.knew_it === 1 ? last.patch.localMetrics : undefined
    }, 'knew_it must persist the local metrics reaction')
    assert.equal(parseMetrics(metricsBlob).notes.shown, 1)
    assert.equal(parseMetrics(metricsBlob).notes.knew_it, 1)
    for (const write of fieldWrites('localMetrics')) {
      assert.equal(write.patch.localMetrics.includes(noteText), false, 'local metrics never store the CJK note text')
      assert.equal(write.patch.localMetrics.includes(normalizedNote), false, 'local metrics never store the normalized CJK note body')
    }
    assert.equal(metricsBlob.includes(noteText), false, 'the persisted local metrics blob stays text-free')
    assert.equal(metricsBlob.includes(normalizedNote), false, 'the persisted local metrics blob stays text-free after normalization')
    for (const write of writes) {
      assert.equal(write.key, 'double-take')
      assert.equal(Object.keys(write.patch).length, 1)
      assert.ok(Object.hasOwn(write.patch, 'topicMemory') || Object.hasOwn(write.patch, 'localMetrics'), 'settings.update merges exactly one persisted field')
    }
  } finally {
    harness.disposeAll()
  }
})

test('apply seeds localMetrics from the raw stored value and writes merge-only updates after the first review', async () => {
  const seed = createMetricsAccumulator('', { now: () => 1000 })
  seed.recordReviewJob()
  const seededBlob = seed.serialized()
  const seeded = parseMetrics(seededBlob)
  assert.equal(seeded.reviews.jobs, 1)
  const updates = []
  const replaces = []
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      replaces.push({ key, section })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({
    llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']),
    settings,
  })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, localMetrics: seededBlob })
    harness.runInjections()
    assert.equal(updates.length, 0, 'construction seeds metrics without writing')
    assert.equal(replaces.length, 0)
    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('seed1', 1, 'done')
    listener(session, session.lastEvent)
    const latest = await waitFor(() => {
      const metricsWrites = updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined)
      if (metricsWrites.length === 0) return undefined
      const parsed = parseMetrics(metricsWrites[metricsWrites.length - 1].patch.localMetrics)
      return parsed.notes.shown === 1 ? parsed : undefined
    }, 'the first review must eventually write the accumulated metrics')
    await settle()
    assert.equal(replaces.length, 0, 'metric writes never replace the row')
    assert.equal(latest.reviews.jobs, seeded.reviews.jobs + 1, 'the raw stored job count seeds the engine accumulator')
    assert.equal(latest.notes.shown, 1)
    assert.equal(latest.since, seeded.since)
    assert.ok(latest.updatedAt > seeded.updatedAt, 'the new write uses the engine time, not the seed timestamp')
    for (const update of updates) {
      assert.equal(update.key, 'double-take')
      const keys = Object.keys(update.patch)
      assert.equal(keys.length, 1)
      assert.ok(keys[0] === 'localMetrics' || keys[0] === 'topicMemory', 'settings.update merges exactly one field')
    }
  } finally {
    harness.disposeAll()
  }
})

test('apply ignores an invalid stored localMetrics value and writes a fresh valid blob after the next review', async () => {
  const updates = []
  const replaces = []
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      replaces.push({ key, section })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({
    llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']),
    settings,
  })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, localMetrics: '{not-json' })
    harness.runInjections()
    assert.equal(updates.length, 0, 'invalid stored text is not rewritten at construction')
    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('seed2', 1, 'done')
    listener(session, session.lastEvent)
    const blob = await waitFor(() => {
      const metricsWrites = updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined)
      if (metricsWrites.length === 0) return undefined
      const candidate = metricsWrites[metricsWrites.length - 1].patch.localMetrics
      return parseMetrics(candidate).notes.shown === 1 ? candidate : undefined
    }, 'the review must overwrite invalid stored metrics with a valid blob')
    await settle()
    assert.equal(replaces.length, 0)
    assert.equal(JSON.parse(blob).version, 1)
    const parsed = parseMetrics(blob)
    assert.equal(parsed.reviews.jobs, 1)
    assert.equal(parsed.reviews.calls, 1)
    assert.equal(parsed.notes.shown, 1)
    assert.equal(parsed.reviews.outcomes.noted, 1)
    for (const update of updates) {
      assert.equal(update.key, 'double-take')
      const keys = Object.keys(update.patch)
      assert.equal(keys.length, 1)
      assert.ok(keys[0] === 'localMetrics' || keys[0] === 'topicMemory')
    }
  } finally {
    harness.disposeAll()
  }
})

test('Config normalizes an oversized stored localMetrics value and apply activates with zero metrics', async () => {
  const updates = []
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace() {
      return Promise.resolve()
    },
  }
  const validated = Config({
    provider: 'p',
    model: 'm',
    minDeltaChars: 0,
    cooldownTurns: 1,
    autoCheckUpdates: false,
    localMetrics: 'x'.repeat(4097),
  })
  assert.equal(validated.localMetrics.get(), '')
  const harness = makeCtx({ llm: makeLlm([]), settings })
  try {
    apply(harness.ctx, validated)
    harness.runInjections()
    const metricsRoute = harness.fetchRoutes.find((candidate) => candidate.path === '/api/dsh-double-take/metrics')
    assert.notEqual(metricsRoute, undefined, 'plugin activation registers the metrics route')
    const response = await metricsRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/metrics', { method: 'GET' }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.metrics, emptyMetrics())
    assert.equal(updates.length, 0)
  } finally {
    harness.disposeAll()
  }
})

test('Config resets corrupt and oversized topicMemory so apply still registers routes', async () => {
  const seeded = JSON.stringify({
    version: 1,
    topics: [{ tokens: ['cache', 'invalidation', 'race'], addedAt: 1700000000000, lastMatchAt: 1700000000000, matches: 0 }],
    seen: [],
  })
  const base = {
    provider: 'p',
    model: 'm',
    minDeltaChars: 3,
    cooldownTurns: 2,
    autoCheckUpdates: false,
  }
  const valid = Config({ ...base, topicMemory: seeded })
  assert.equal(valid.topicMemory.get(), seeded, 'a valid stored blob is unchanged')
  assert.equal(Config({ ...base, topicMemory: 'y'.repeat(8192) }).topicMemory.get(), 'y'.repeat(8192), 'a string at the limit is unchanged')

  for (const corrupt of ['x'.repeat(8193), 7, { topics: [] }, [], null]) {
    const validated = Config({ ...base, topicMemory: corrupt })
    assert.equal(validated.topicMemory.get(), '', `corrupt topicMemory ${JSON.stringify(corrupt)} normalizes to empty`)
  }

  for (const corrupt of ['x'.repeat(8193), 7, { topics: [] }, [], null]) {
    const updates = []
    const settings = {
      update(key, patch) {
        updates.push({ key, patch })
        return Promise.resolve()
      },
      replace() {
        return Promise.resolve()
      },
    }
    const validated = Config({ ...base, topicMemory: corrupt })
    const harness = makeCtx({ llm: makeLlm([]), settings })
    try {
      apply(harness.ctx, validated)
      harness.runInjections()
      const routes = new Map(harness.fetchRoutes.map((route) => [route.path, route]))
      for (const path of ['/api/dsh-double-take/notes', '/api/dsh-double-take/config', '/api/dsh-double-take/metrics']) {
        assert.notEqual(routes.get(path), undefined, `plugin activation registers ${path} for corrupt topicMemory ${JSON.stringify(corrupt)}`)
      }
      const response = await routes.get('/api/dsh-double-take/config').fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', { method: 'GET' }))
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.config.provider, 'p')
      assert.equal(body.config.model, 'm')
      assert.equal(body.config.minDeltaChars, 3)
      assert.equal(body.config.cooldownTurns, 2)
      assert.equal(updates.length, 0, 'normalization alone does not write settings')
    } finally {
      harness.disposeAll()
    }
  }
})

test('apply serializes metrics, topicMemory, and config writes in submission order and drains a coalesced metrics blob after the config replace', async () => {
  const calls = []
  const settings = {
    update(key, patch) {
      calls.push({ kind: 'update', key, patch })
      return new Promise((resolve) => { calls[calls.length - 1].resolve = resolve })
    },
    replace(key, section) {
      calls.push({ kind: 'replace', key, section })
      return new Promise((resolve) => { calls[calls.length - 1].resolve = resolve })
    },
  }
  const harness = makeCtx({
    llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']),
    settings,
  })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const configRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/config')
    const notesUrl = 'http://127.0.0.1/api/dsh-double-take/notes?sessionId=q1'
    const session = sessionWith('q1', 1, 'done')
    listener(session, session.lastEvent)
    await waitFor(() => calls.length === 1, 'the first metric mutation starts one settings.update')
    assert.equal(calls[0].kind, 'update')
    assert.equal(calls[0].key, 'double-take')
    assert.deepEqual(Object.keys(calls[0].patch), ['localMetrics'])
    await waitFor(async () => {
      const listed = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
      return listed.notes.length === 1
    }, 'the review delivers its note while the first metrics write is pending')
    await settle()
    await settle()
    assert.equal(calls.length, 1, 'later metric mutations coalesce behind the in-flight write')

    const configPromise = configRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'automatic', maxTokens: 300 }),
    }))
    let configSettled = false
    configPromise.then(() => { configSettled = true })
    await settle()
    await settle()
    assert.equal(calls.length, 1, 'the config replace queues behind the pending metrics and topic writes')

    calls[0].resolve()
    await waitFor(() => calls.length >= 2, 'the queued topic write starts after the metrics write succeeds')
    assert.equal(calls[1].kind, 'update')
    assert.equal(calls[1].key, 'double-take')
    assert.deepEqual(Object.keys(calls[1].patch), ['topicMemory'])
    assert.equal(calls.length, 2, 'the config replace waits while the topic write is in flight')
    calls[1].resolve()

    await waitFor(() => calls.length >= 3, 'the queued config replace starts after topicMemory succeeds')
    assert.equal(calls[2].kind, 'replace')
    assert.equal(calls[2].key, 'double-take')
    const section = calls[2].section
    assert.equal(section.maxTokens, 300)
    assert.equal(section.topicMemory, calls[1].patch.topicMemory, 'preserveFields reads the latest durable topic memory inside the slot')
    const configMetricsBlob = section.localMetrics
    const configMetrics = parseMetrics(configMetricsBlob)
    assert.equal(configMetrics.reviews.jobs, 1)
    assert.equal(configMetrics.notes.shown, 1)
    await settle()
    assert.equal(configSettled, false, 'the config response waits for its settings.replace')

    calls[2].resolve()
    const configResponse = await configPromise
    assert.equal(configResponse.status, 200)
    const configBody = await configResponse.json()
    assert.equal(configBody.ok, true)
    assert.equal(configBody.config.maxTokens, 300)
    await waitFor(() => calls.length >= 4, 'the metrics blob coalesced during the replace is written after it')
    assert.equal(calls[3].kind, 'update')
    assert.equal(calls[3].key, 'double-take')
    assert.deepEqual(Object.keys(calls[3].patch), ['localMetrics'])
    assert.equal(calls[3].patch.localMetrics, configMetricsBlob)
    calls[3].resolve()
    await settle()
    assert.equal(calls.length, 4)
  } finally {
    harness.disposeAll()
  }
})

test("a new apply instance waits for the previous owner's in-flight row write before writing its newer metrics", async () => {
  const row = { localMetrics: '' }
  const updates = []
  let releaseFirst
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      const commit = () => Object.assign(row, patch)
      if (patch.localMetrics !== undefined && releaseFirst === undefined) {
        return new Promise((resolve) => {
          releaseFirst = () => {
            commit()
            resolve()
          }
        })
      }
      commit()
      return Promise.resolve()
    },
    replace() {
      throw new Error('the review path must not replace the row')
    },
  }
  const seed = createMetricsAccumulator('', { now: () => 1000 })
  seed.recordReviewJob()
  const seededBlob = seed.serialized()
  const oldLlm = makeLlm([])
  const newLlm = makeLlm([])
  const first = makeCtx({ llm: oldLlm, settings })
  const second = makeCtx({ llm: newLlm, settings })
  try {
    apply(first.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    const firstListener = listenerOf(first, 'session/event')
    const firstSession = sessionWith('old-owner-a', 1, 'done')
    firstListener(firstSession, firstSession.lastEvent)
    await waitFor(() => releaseFirst !== undefined, 'the old owner metrics write is in flight')
    assert.equal(updates.length, 1)
    assert.equal(updates[0].key, 'double-take')
    assert.deepEqual(Object.keys(updates[0].patch), ['localMetrics'])
    assert.equal(parseMetrics(updates[0].patch.localMetrics).reviews.jobs, 1)
    await waitFor(() => oldLlm.calls.length === 1, 'the old owner review started')
    await settle()
    await settle()
    first.disposeAll()

    apply(second.ctx, {
      provider: 'p',
      model: 'm',
      minDeltaChars: 0,
      cooldownTurns: 1,
      localMetrics: seededBlob,
    })
    const secondListener = listenerOf(second, 'session/event')
    const secondSession = sessionWith('new-owner-a', 1, 'done')
    secondListener(secondSession, secondSession.lastEvent)
    await waitFor(() => newLlm.calls.length === 1, 'the new owner review started while the old write is pending')
    await settle()
    await settle()
    assert.equal(updates.length, 1, 'the new owner metrics write waits behind the old owner in-flight write')

    releaseFirst()
    await waitFor(() => {
      const snapshot = parseMetrics(row.localMetrics)
      return snapshot.reviews.jobs === 2 && snapshot.reviews.outcomes.silent === 1
    }, 'the new owner metrics write lands after the old write settles')
    assert.equal(parseMetrics(updates[0].patch.localMetrics).reviews.jobs, 1)
    for (const update of updates.slice(1)) {
      assert.equal(update.key, 'double-take')
      assert.deepEqual(Object.keys(update.patch), ['localMetrics'])
      assert.equal(parseMetrics(update.patch.localMetrics).reviews.jobs, 2)
    }
    assert.equal(parseMetrics(row.localMetrics).reviews.jobs, 2)
    assert.equal(parseMetrics(row.localMetrics).reviews.outcomes.silent, 1)
  } finally {
    if (releaseFirst !== undefined) releaseFirst()
    first.disposeAll()
    second.disposeAll()
  }
})

test('a stale queued write from a disposed apply instance never reaches settings and the new owner remains last', async () => {
  const row = { localMetrics: '', topicMemory: '' }
  const updates = []
  let releaseFirst
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      const commit = () => Object.assign(row, patch)
      if (patch.localMetrics !== undefined && releaseFirst === undefined) {
        return new Promise((resolve) => {
          releaseFirst = () => {
            commit()
            resolve()
          }
        })
      }
      commit()
      return Promise.resolve()
    },
    replace() {
      throw new Error('the review path must not replace the row')
    },
  }
  const seed = createMetricsAccumulator('', { now: () => 1000 })
  seed.recordReviewJob()
  const seededBlob = seed.serialized()
  const oldLlm = makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}'])
  const newLlm = makeLlm([])
  const first = makeCtx({ llm: oldLlm, settings })
  const second = makeCtx({ llm: newLlm, settings })
  try {
    apply(first.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    first.runInjections()
    const notesRoute = first.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    assert.notEqual(notesRoute, undefined)
    const notesUrl = 'http://127.0.0.1/api/dsh-double-take/notes?sessionId=old-owner-b'
    const firstListener = listenerOf(first, 'session/event')
    const firstSession = sessionWith('old-owner-b', 1, 'done')
    firstListener(firstSession, firstSession.lastEvent)
    await waitFor(() => releaseFirst !== undefined, 'the old owner metrics write is in flight')
    await waitFor(async () => {
      const listed = await (await notesRoute.fetch(new Request(notesUrl, { method: 'GET' }))).json()
      return listed.notes.length === 1
    }, 'the old owner note is delivered while its metrics write is pending')
    await settle()
    await settle()
    assert.equal(updates.length, 1, 'the old owner topic memory write is queued behind the held metrics write')
    assert.deepEqual(Object.keys(updates[0].patch), ['localMetrics'])
    assert.equal(parseMetrics(updates[0].patch.localMetrics).reviews.jobs, 1)
    first.disposeAll()

    apply(second.ctx, {
      provider: 'p',
      model: 'm',
      minDeltaChars: 0,
      cooldownTurns: 1,
      localMetrics: seededBlob,
    })
    const secondListener = listenerOf(second, 'session/event')
    const secondSession = sessionWith('new-owner-b', 1, 'done')
    secondListener(secondSession, secondSession.lastEvent)
    await waitFor(() => newLlm.calls.length === 1, 'the new owner review started while the old write is pending')
    await settle()
    await settle()
    assert.equal(updates.length, 1, 'the new owner write waits behind the old owner queue')
    assert.equal(row.topicMemory, '')

    releaseFirst()
    await waitFor(() => {
      const snapshot = parseMetrics(row.localMetrics)
      return snapshot.reviews.jobs === 2 && snapshot.reviews.outcomes.silent === 1
    }, 'the new owner metrics write becomes the final row state')
    for (const update of updates) {
      assert.equal(update.key, 'double-take')
      assert.deepEqual(Object.keys(update.patch), ['localMetrics'], 'a stale topicMemory write never reaches settings')
    }
    assert.equal(parseMetrics(updates[0].patch.localMetrics).reviews.jobs, 1)
    for (const update of updates.slice(1)) {
      assert.equal(parseMetrics(update.patch.localMetrics).reviews.jobs, 2)
    }
    await settle()
    await settle()
    assert.equal(row.topicMemory, '')
    assert.equal(parseMetrics(row.localMetrics).reviews.jobs, 2)
    assert.equal(parseMetrics(row.localMetrics).reviews.outcomes.silent, 1)
  } finally {
    if (releaseFirst !== undefined) releaseFirst()
    first.disposeAll()
    second.disposeAll()
  }
})

test('apply persists a metric mutation made during an in-flight config replace and keeps it in the engine snapshot after updateConfig', async () => {
  let blockReplace = false
  let releaseReplace
  const updates = []
  const replaces = []
  const settings = {
    update(key, patch) {
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      replaces.push({ key, section })
      if (blockReplace) return new Promise((resolve) => { releaseReplace = resolve })
      return Promise.resolve()
    },
  }
  const harness = makeCtx({
    llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']),
    settings,
  })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
    const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
    const configRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/config')
    const session = sessionWith('m1', 1, 'done')
    listener(session, session.lastEvent)
    const metricsUpdates = () => updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined)
    await waitFor(() => metricsUpdates().some((update) => parseMetrics(update.patch.localMetrics).notes.shown === 1), 'review metrics are persisted before the config replace')
    await settle()
    await settle()
    for (const update of updates) {
      assert.equal(update.key, 'double-take')
      const keys = Object.keys(update.patch)
      assert.equal(keys.length, 1)
      assert.ok(keys[0] === 'localMetrics' || keys[0] === 'topicMemory')
    }

    const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=m1', { method: 'GET' }))).json()
    assert.equal(listed.notes.length, 1)
    const beforeReplace = metricsUpdates()[metricsUpdates().length - 1].patch.localMetrics
    assert.equal(parseMetrics(beforeReplace).notes.shown, 1)
    assert.equal(parseMetrics(beforeReplace).notes.thanks, 0)

    blockReplace = true
    const configPromise = configRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'automatic', maxTokens: 300 }),
    }))
    let configSettled = false
    configPromise.then(() => { configSettled = true })
    await waitFor(() => replaces.length === 1, 'the config replace starts')
    assert.equal(parseMetrics(replaces[0].section.localMetrics).notes.shown, 1)
    assert.equal(parseMetrics(replaces[0].section.localMetrics).notes.thanks, 0)
    const updatesBeforeMutation = updates.length

    const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'm1', noteId: listed.notes[0].id, action: 'thanks' }),
    }))
    assert.equal(resolved.status, 200)
    assert.equal((await resolved.json()).resolution, 'thanks')
    await settle()
    await settle()
    assert.equal(replaces.length, 1, 'the config write is still in flight')
    assert.equal(updates.length, updatesBeforeMutation, 'metric persistence waits behind the in-flight config write')
    assert.equal(configSettled, false)

    releaseReplace()
    const configResponse = await configPromise
    assert.equal(configResponse.status, 200)
    assert.equal((await configResponse.json()).config.maxTokens, 300)
    await waitFor(() => metricsUpdates().some((update) => parseMetrics(update.patch.localMetrics).notes.thanks === 1), 'the queued metrics update writes the mutation made during the replace')
    const afterMutation = metricsUpdates().find((update) => parseMetrics(update.patch.localMetrics).notes.thanks === 1)
    assert.equal(afterMutation.key, 'double-take')
    assert.deepEqual(Object.keys(afterMutation.patch), ['localMetrics'])
    const mutated = parseMetrics(afterMutation.patch.localMetrics)
    assert.equal(mutated.notes.shown, 1)
    assert.equal(mutated.notes.thanks, 1)
    assert.equal(mutated.reviews.jobs, 1)
    await settle()
    await settle()

    blockReplace = false
    const second = await configRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'automatic', maxTokens: 301 }),
    }))
    assert.equal(second.status, 200)
    assert.equal(replaces.length, 2)
    const secondMetrics = parseMetrics(replaces[1].section.localMetrics)
    assert.equal(secondMetrics.notes.shown, 1)
    assert.equal(secondMetrics.notes.thanks, 1, 'the engine snapshot retains the mutation after updateConfig')
    assert.equal((await second.json()).config.maxTokens, 301)
  } finally {
    harness.disposeAll()
  }
})

test('apply recovers metrics persistence after a read-only settings.update rejects or throws, without unhandled rejections', async () => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    for (const mode of ['reject', 'throw']) {
      let failWrites = true
      const updates = []
      const settings = {
        update(key, patch) {
          if (failWrites) {
            if (mode === 'throw') throw new Error('read-only')
            return Promise.reject(new Error('read-only'))
          }
          updates.push({ key, patch })
          return Promise.resolve()
        },
        replace() { return Promise.resolve() },
      }
      const harness = makeCtx({
        llm: makeLlm(['{"note":"A read-only finding still reaches the card.","importance":"high"}']),
        settings,
      })
      try {
        apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
        harness.runInjections()
        const listener = listenerOf(harness, 'session/event')
        const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
        const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
        const session = sessionWith('readonly-' + mode, 1, 'done')
        listener(session, session.lastEvent)
        await settle()
        await settle()
        await settle()
        const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=' + session.id, { method: 'GET' }))).json()
        assert.equal(listed.notes.length, 1, 'the review still delivers a note when settings.update ' + (mode === 'throw' ? 'throws' : 'rejects'))
        assert.equal(updates.length, 0)
        failWrites = false
        const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, noteId: listed.notes[0].id, action: 'thanks' }),
        }))
        assert.equal(resolved.status, 200)
        assert.deepEqual(await resolved.json(), { ok: true, resolved: true, resolution: 'thanks' })
        await waitFor(() => updates.some((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined && parseMetrics(update.patch.localMetrics).notes.thanks === 1), 'the next metric mutation retries after ' + (mode === 'throw' ? 'a thrown' : 'a rejected') + ' read-only write')
        const metricWrites = updates.filter((update) => update.patch && Object.keys(update.patch).length === 1 && update.patch.localMetrics !== undefined)
        const retried = metricWrites[metricWrites.length - 1]
        assert.equal(retried.key, 'double-take')
        const parsed = parseMetrics(retried.patch.localMetrics)
        assert.equal(parsed.notes.shown, 1)
        assert.equal(parsed.notes.thanks, 1)
        assert.equal(parsed.reviews.jobs, 1)
        await settle()
        assert.deepEqual(unhandled, [], 'a read-only settings.update must not leave an unhandled rejection')
      } finally {
        harness.disposeAll()
      }
    }
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('apply leaves metrics persistence unavailable when settings cannot update and reviews still work', async () => {
  for (const mode of ['missing', 'no-update']) {
    const llm = makeLlm(['{"note":"A finding still reaches the card without settings.","importance":"high"}'])
    const services = { llm }
    if (mode === 'no-update') services.settings = { replace() { throw new Error('metrics must never call replace') } }
    const harness = makeCtx(services)
    try {
      apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 })
      harness.runInjections()
      const listener = listenerOf(harness, 'session/event')
      const notesRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/notes')
      const dismissRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/dismiss')
      const configRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/config')
      const session = sessionWith('unavailable-' + mode, 1, 'done')
      listener(session, session.lastEvent)
      await settle()
      await settle()
      const listed = await (await notesRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/notes?sessionId=' + session.id, { method: 'GET' }))).json()
      assert.equal(listed.notes.length, 1)
      const resolved = await dismissRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: session.id, noteId: listed.notes[0].id, action: 'thanks' }),
      }))
      assert.equal(resolved.status, 200)
      assert.equal((await resolved.json()).resolution, 'thanks')
      const configRead = await configRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/config', { method: 'GET' }))
      assert.equal(configRead.status, 200)
      assert.equal((await configRead.json()).writable, false)
    } finally {
      harness.disposeAll()
    }
  }
})

test('update-checker persistence stays outside the serialized row writer', async () => {
  const calls = []
  let releaseMetrics
  const settings = {
    update(key, patch) {
      calls.push({ key, patch })
      if (patch && Object.keys(patch).length === 1 && patch.localMetrics !== undefined && releaseMetrics === undefined) {
        return new Promise((resolve) => { releaseMetrics = resolve })
      }
      return Promise.resolve()
    },
    replace(key, section) {
      calls.push({ key, section, replaced: true })
      return Promise.resolve()
    },
  }
  const shell = {
    resolve(request) {
      return { ...request, onExpiry: 'kill' }
    },
    async execute() {
      return {
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 1000,
          stdout: { text: updateTagListing('v9.9.9'), truncated: false },
          stderr: { text: '', truncated: false },
        }),
      }
    },
  }
  const harness = makeCtx({
    llm: makeLlm(['{"note":"The cache invalidation race corrupts reads.","importance":"high"}']),
    shell,
    settings,
  })
  try {
    apply(harness.ctx, { provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, autoCheckUpdates: false })
    harness.runInjections()
    const listener = listenerOf(harness, 'session/event')
    const session = sessionWith('update1', 1, 'done')
    listener(session, session.lastEvent)
    await waitFor(() => releaseMetrics !== undefined, 'the first localMetrics write is in flight')
    const updateRoute = harness.fetchRoutes.find((route) => route.path === '/api/dsh-double-take/update')
    const response = await updateRoute.fetch(new Request('http://127.0.0.1/api/dsh-double-take/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check' }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.result, 'update-available')
    const checkerWrite = calls.find((call) => call.patch && call.patch.lastSeenLatestVersion === 'v9.9.9')
    assert.ok(checkerWrite, 'the update check persists its version while the metrics write is still pending')
    assert.equal(checkerWrite.key, 'double-take')
    assert.deepEqual(Object.keys(checkerWrite.patch), ['lastSeenLatestVersion'])
    await settle()
    assert.ok(releaseMetrics !== undefined, 'the metrics write stayed pending while the update check finished')
    releaseMetrics()
    await settle()
    await settle()
    await settle()
  } finally {
    harness.disposeAll()
  }
})
