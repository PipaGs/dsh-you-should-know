import test from 'node:test'
import assert from 'node:assert/strict'
import { createConfigHandlers, createEngine, createFetchHandlers, normalizeConfig } from '../lib/core.js'
import { Config, createSerializedRowWriter } from '../lib/index.js'
import { createMetricsAccumulator, parseMetrics } from '../lib/metrics.js'

const ROW_ID = 'double-take'

/** An LLM double with a two-provider registry and metadata validation. */
function catalogLlm(overrides = {}) {
  const resolveCalls = []
  const llm = {
    resolveCalls,
    listProviders() {
      return [
        { id: 'zeta', name: 'Zeta' },
        { id: 'alpha', name: 'Alpha' },
        { id: 'deepseek-official', name: 'DeepSeek' },
      ]
    },
    async listModels(provider) {
      if (provider === 'alpha') return [{ id: 'b-model' }, { id: 'a-model' }]
      if (provider === 'zeta') return [{ id: 'z2' }, { id: 'z1' }]
      return [{ id: 'deepseek-flash' }]
    },
    resolveModelInfo(provider, model) {
      resolveCalls.push([provider, model])
      if (provider === 'bad' || model === 'bad-model') return Promise.reject(new Error('NOT_FOUND'))
      return Promise.resolve({ provider, id: model, name: model })
    },
    ...overrides,
  }
  return llm
}

/** A settings service double that records settings.update and settings.replace calls. */
function settingsDouble(options = {}) {
  const updates = []
  const replaces = []
  const settings = {
    updates,
    replaces,
    update(key, patch) {
      if (options.fail === true) return Promise.reject(new Error('settings are read-only'))
      updates.push({ key, patch })
      return Promise.resolve()
    },
    replace(key, section) {
      if (options.fail === true) return Promise.reject(new Error('settings are read-only'))
      replaces.push({ key, section })
      return Promise.resolve()
    },
  }
  return settings
}

function engineWith(rawConfig = { minDeltaChars: 0, cooldownTurns: 1 }) {
  const llm = catalogLlm()
  const engine = createEngine({ config: normalizeConfig(rawConfig).config, getLlm: () => llm })
  return { engine, llm }
}

function handlersFor(engine, options = {}) {
  return createConfigHandlers(engine, {
    getLlm: options.getLlm || (() => catalogLlm()),
    settings: options.settings,
    validationDeadlineMs: options.validationDeadlineMs,
    preserveFields: options.preserveFields,
    serializedWrite: options.serializedWrite,
  })
}

function get(handlers, method = 'GET') {
  return handlers.config(new Request('http://127.0.0.1/api/dsh-double-take/config', { method }))
}

function post(handlers, body) {
  return handlers.config(new Request('http://127.0.0.1/api/dsh-double-take/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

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

function reviewedSession(id) {
  const end = { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } }
  return {
    id,
    header: { id },
    events: [
      { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, data: { turn: 1, step: 0, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'work' }], source: { kind: 'model' } }, stream: [] } },
      end,
    ],
    lastEvent: end,
  }
}

test('GET config returns the live config, a sorted deduped catalog, and writability', async () => {
  const { engine } = engineWith({ provider: 'alpha', model: 'a-model', minDeltaChars: 5, cooldownTurns: 2 })
  const handlers = handlersFor(engine, { settings: settingsDouble() })
  const response = await get(handlers)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.writable, true)
  assert.deepEqual(body.config, {
    mode: 'pinned',
    provider: 'alpha',
    model: 'a-model',
    reviewerMode: 'balanced',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 5,
    cooldownTurns: 2,
    maxContextMessages: 12,
    maxTokens: 768,
    maxReviewerCallsPerHour: 8,
    recentCheckDiagnostics: false,
    criticalOnly: false,
  })
  assert.deepEqual(body.catalog, {
    providers: [
      { id: 'alpha', models: ['a-model', 'b-model'] },
      { id: 'deepseek-official', models: ['deepseek-flash'] },
      { id: 'zeta', models: ['z1', 'z2'] },
    ],
  })
})

test('GET config never dumps credentials, names, or entry metadata', async () => {
  const secret = 'PRIVATE-CREDENTIAL-77'
  const llm = catalogLlm({
    name: secret,
    apiKey: secret,
    listProviders: () => [{ id: 'alpha', name: secret, apiKey: secret, metadata: { token: secret } }],
    listModels: async () => [{ id: 'a-model', name: secret, apiKey: secret, raw: { secret } }],
  })
  const engine = createEngine({ config: normalizeConfig({ provider: 'alpha', model: 'a-model' }).config, getLlm: () => llm })
  const handlers = handlersFor(engine, { getLlm: () => llm, settings: settingsDouble() })
  const text = await (await get(handlers)).text()
  assert.equal(text.includes(secret), false)
  assert.deepEqual(JSON.parse(text).catalog.providers, [{ id: 'alpha', models: ['a-model'] }])
})

test('GET config reports writable false and an empty catalog without any llm service', async () => {
  const { engine } = engineWith()
  const handlers = handlersFor(engine, { getLlm: () => undefined, settings: undefined })
  const body = await (await get(handlers)).json()
  assert.equal(body.writable, false)
  assert.deepEqual(body.catalog, { providers: [] })
  assert.equal(body.config.mode, 'automatic')
  assert.equal(body.config.provider, undefined, 'automatic mode omits provider/model')
  assert.equal(body.config.model, undefined)
})

test('HEAD config is bodyless and an unsupported method is 405 with allow', async () => {
  const { engine } = engineWith()
  const handlers = handlersFor(engine, { settings: settingsDouble() })
  const head = await get(handlers, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  const put = await handlers.config(new Request('http://127.0.0.1/api/dsh-double-take/config', { method: 'PUT' }))
  assert.equal(put.status, 405)
  assert.equal(put.headers.get('allow'), 'GET, HEAD, POST')
})

test('POST automatic clears the pinned route, persists the row patch, and updates the live engine', async () => {
  const { engine } = engineWith({ provider: 'alpha', model: 'a-model', minDeltaChars: 0, cooldownTurns: 1 })
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const response = await post(handlers, { mode: 'automatic', minDeltaChars: 3, cooldownTurns: 4, maxContextMessages: 6, maxTokens: 256 })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.config.mode, 'automatic')
  assert.equal(body.config.provider, undefined)
  assert.deepEqual(settings.updates, [], 'automatic mode must not merge a stale pin back in')
  assert.deepEqual(settings.replaces, [{
    key: ROW_ID,
    section: { minDeltaChars: 3, cooldownTurns: 4, maxContextMessages: 6, maxTokens: 256 },
  }])
  assert.deepEqual(engine.config(), {
    provider: '',
    model: '',
    disabled: false,
    reviewerMode: 'balanced',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 3,
    cooldownTurns: 4,
    maxContextMessages: 6,
    maxTokens: 256,
    maxReviewerCallsPerHour: 8,
    recentCheckDiagnostics: false,
    criticalOnly: false,
  })
})

test('POST pinned validates through resolveModelInfo before persistence and updates the live engine', async () => {
  const { engine, llm } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { getLlm: () => llm, settings })
  const response = await post(handlers, { mode: 'pinned', provider: 'alpha', model: 'a-model', maxTokens: 300 })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.config.mode, 'pinned')
  assert.deepEqual([body.config.provider, body.config.model], ['alpha', 'a-model'])
  assert.deepEqual(llm.resolveCalls, [['alpha', 'a-model']])
  assert.deepEqual(settings.updates[0].patch.provider, 'alpha')
  assert.deepEqual(settings.updates[0].patch.model, 'a-model')
  assert.deepEqual(engine.config(), {
    provider: 'alpha',
    model: 'a-model',
    disabled: false,
    reviewerMode: 'balanced',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 1200,
    cooldownTurns: 5,
    maxContextMessages: 12,
    maxTokens: 300,
    maxReviewerCallsPerHour: 8,
    recentCheckDiagnostics: false,
    criticalOnly: false,
  })
})

test('POST rejects an out-of-range field, a malformed body, and unknown modes without touching the engine', async () => {
  const { engine, llm } = engineWith({ provider: 'alpha', model: 'a-model' })
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { getLlm: () => llm, settings })

  const huge = await post(handlers, { mode: 'automatic', maxTokens: 999999 })
  assert.equal(huge.status, 400)
  assert.deepEqual(await huge.json(), { ok: false, error: 'invalid-config' })

  const mode = await post(handlers, { mode: 'sometimes' })
  assert.equal(mode.status, 400)
  assert.deepEqual(await mode.json(), { ok: false, error: 'invalid-config' })

  const body = await post(handlers, 'not json')
  assert.equal(body.status, 400)
  assert.deepEqual(await body.json(), { ok: false, error: 'invalid-body' })

  assert.deepEqual(settings.updates, [], 'no invalid request is ever persisted')
  assert.deepEqual(settings.replaces, [], 'no invalid request is ever replaced')
  assert.deepEqual(engine.config(), normalizeConfig({ provider: 'alpha', model: 'a-model' }).config)
})

test('POST pinned requires both route halves nonblank', async () => {
  const { engine, llm } = engineWith()
  const handlers = handlersFor(engine, { getLlm: () => llm, settings: settingsDouble() })
  for (const payload of [
    { mode: 'pinned', provider: 'alpha' },
    { mode: 'pinned', model: 'a-model' },
    { mode: 'pinned', provider: '  ', model: 'a-model' },
    { mode: 'pinned', provider: 'alpha', model: '   ' },
  ]) {
    const response = await post(handlers, payload)
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-route' })
  }
  assert.equal(engine.config().provider, '')
})

test('POST pinned rejects an unresolvable route without persisting or changing the engine', async () => {
  const { engine, llm } = engineWith({ provider: 'alpha', model: 'a-model' })
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { getLlm: () => llm, settings })
  const response = await post(handlers, { mode: 'pinned', provider: 'alpha', model: 'bad-model' })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'unresolvable' })
  assert.deepEqual(settings.updates, [])
  assert.deepEqual(engine.config(), normalizeConfig({ provider: 'alpha', model: 'a-model' }).config)
})

test('POST pinned bounds a route lookup that exceeds its deadline', async () => {
  const llm = catalogLlm({ resolveModelInfo: () => new Promise(() => {}) })
  const engine = createEngine({ config: normalizeConfig({ provider: 'alpha', model: 'a-model' }).config, getLlm: () => llm })
  const handlers = handlersFor(engine, { getLlm: () => llm, settings: settingsDouble(), validationDeadlineMs: 10 })
  const response = await post(handlers, { mode: 'pinned', provider: 'slow', model: 'model-slow' })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'timeout' })
})

test('GET reports writable false when no settings service is mounted, and POST does not mutate the engine', async () => {
  const { engine, llm } = engineWith({ provider: 'alpha', model: 'a-model' })
  const handlers = handlersFor(engine, { getLlm: () => llm, settings: undefined })
  assert.equal((await (await get(handlers)).json()).writable, false)
  const response = await post(handlers, { mode: 'pinned', provider: 'alpha', model: 'a-model' })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ok: false, error: 'settings-unavailable' })
  assert.deepEqual(engine.config(), normalizeConfig({ provider: 'alpha', model: 'a-model' }).config)
})

test('a settings read-only failure becomes a bounded error and leaves the live config unchanged', async () => {
  const { engine, llm } = engineWith({ provider: 'alpha', model: 'a-model' })
  const settings = settingsDouble({ fail: true })
  const handlers = handlersFor(engine, { getLlm: () => llm, settings })
  const response = await post(handlers, { mode: 'automatic' })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { ok: false, error: 'read-only' })
  assert.deepEqual(settings.updates, [])
  assert.deepEqual(settings.replaces, [])
  assert.deepEqual(engine.config(), normalizeConfig({ provider: 'alpha', model: 'a-model' }).config)
})

test('a live config change reaches running sessions without a restart', async () => {
  const { engine, llm } = engineWith()
  const handlers = handlersFor(engine, { getLlm: () => llm, settings: settingsDouble() })
  assert.equal(engine.sessionConfig('s1').effectiveRouteSource, 'automatic')
  const response = await post(handlers, { mode: 'pinned', provider: 'alpha', model: 'a-model' })
  assert.equal(response.status, 200)
  const view = engine.sessionConfig('s1')
  assert.equal(view.effectiveRouteSource, 'global')
  assert.deepEqual(view.effectiveRoute, { provider: 'alpha', model: 'a-model' })
})

test('the plugin mounts the conditional settings integration only when ctx.settings exists', () => {
  const { engine } = engineWith()
  const withSettings = createConfigHandlers(engine, {
    getLlm: () => undefined,
    settings: settingsDouble(),
  })
  assert.equal(withSettings.writable(), true)
  const withoutSettings = createConfigHandlers(engine, { getLlm: () => undefined })
  assert.equal(withoutSettings.writable(), false)
  const withoutUpdate = createConfigHandlers(engine, { getLlm: () => undefined, settings: {} })
  assert.equal(withoutUpdate.writable(), false)
})

test('the config route turns an unexpected engine failure into a bounded 500', async () => {
  const engine = {
    config() {
      throw new Error('boom')
    },
  }
  const handlers = createConfigHandlers(engine, { getLlm: () => undefined, settings: settingsDouble() })
  const response = await get(handlers)
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { ok: false, error: 'internal' })
})

// --- Reviewer strictness mode config ------------------------------------------

test('POST persists the reviewer mode and additional instructions, and GET returns them', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const text = '  Watch for partial writes.\nKeep exact.  '
  const response = await post(handlers, { mode: 'automatic', reviewerMode: 'paranoid', additionalInstructions: text })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.config.reviewerMode, 'paranoid')
  assert.equal(body.config.additionalInstructions, text)
  assert.equal(engine.config().reviewerMode, 'paranoid')
  assert.equal(engine.config().additionalInstructions, text)
  assert.deepEqual(settings.replaces[0].section, { reviewerMode: 'paranoid', additionalInstructions: text })
})

test('POST rejects an unknown reviewer mode without persisting or changing the engine', async () => {
  const { engine } = engineWith({ provider: 'alpha', model: 'a-model' })
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { getLlm: () => catalogLlm(), settings })
  const response = await post(handlers, { mode: 'automatic', reviewerMode: 'loose' })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid-config' })
  assert.deepEqual(settings.replaces, [])
  assert.equal(engine.config().reviewerMode, 'balanced')
})

test('POST rejects an oversized additional-instructions string without persisting', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const response = await post(handlers, { mode: 'automatic', additionalInstructions: 'x'.repeat(2001) })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid-config' })
  assert.deepEqual(settings.replaces, [])
})

test('the settings read carries the instructions while the status diagnostics never do', async () => {
  const secret = 'PRIVATE-INSTRUCTION-77'
  const { engine } = engineWith({ reviewerMode: 'custom', additionalInstructions: secret })
  const handlers = handlersFor(engine, { settings: settingsDouble() })
  const configText = await (await get(handlers)).text()
  assert.ok(configText.includes(secret), 'the settings form can render the editable text')
  const statusHandlers = createFetchHandlers(engine)
  const statusResponse = await statusHandlers.status(new Request('http://127.0.0.1/api/dsh-double-take/status?sessionId=s1', { method: 'GET' }))
  const statusText = await statusResponse.text()
  assert.equal(statusText.includes(secret), false, 'status stays diagnostic only')
  assert.equal(JSON.parse(statusText).reviewerMode, 'custom')
})

// --- Custom reviewer prompt config --------------------------------------------

test('POST persists the custom reviewer prompt and GET returns it for the settings form', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const text = '  Custom strictness profile text.  '
  const response = await post(handlers, {
    mode: 'automatic',
    minDeltaChars: 0,
    cooldownTurns: 1,
    reviewerMode: 'custom',
    customReviewerPrompt: text,
    additionalInstructions: 'overlay',
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.config.customReviewerPrompt, text)
  assert.equal(body.config.additionalInstructions, 'overlay')
  assert.equal(engine.config().customReviewerPrompt, text)
  assert.equal(settings.replaces[0].section.customReviewerPrompt, text)
})

test('POST rejects an invalid or oversized custom reviewer prompt without persisting', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const wrongType = await post(handlers, { mode: 'automatic', customReviewerPrompt: 42 })
  assert.equal(wrongType.status, 400)
  assert.deepEqual(await wrongType.json(), { ok: false, error: 'invalid-config' })
  const oversized = await post(handlers, { mode: 'automatic', customReviewerPrompt: 'x'.repeat(4001) })
  assert.equal(oversized.status, 400)
  assert.deepEqual(await oversized.json(), { ok: false, error: 'invalid-config' })
  assert.deepEqual(settings.replaces, [])
  assert.deepEqual(settings.updates, [])
})

test('a persisted custom reviewer prompt survives a reload through the host row', async () => {
  const settings = settingsDouble()
  const text = 'RELOAD-MARKER custom strictness profile'
  const first = engineWith()
  const handlers = handlersFor(first.engine, { getLlm: () => catalogLlm(), settings })
  await post(handlers, { mode: 'automatic', minDeltaChars: 0, cooldownTurns: 1, reviewerMode: 'custom', customReviewerPrompt: text })
  const persisted = settings.replaces[0].section
  // A fresh engine built from the persisted row is the restart equivalent.
  const reloaded = createEngine({ config: normalizeConfig(persisted).config, getLlm: () => catalogLlm() })
  assert.equal(reloaded.config().customReviewerPrompt, text)
  assert.equal(reloaded.sessionConfig('s1').effectiveMode, 'custom')
  assert.equal('customReviewerPrompt' in reloaded.status('s1'), false, 'status stays diagnostic only')
})

test('the status and session routes never leak the custom reviewer prompt', async () => {
  const secret = 'PRIVATE-CUSTOM-ROUTE-77'
  const { engine } = engineWith({ reviewerMode: 'custom', customReviewerPrompt: secret })
  const handlers = createFetchHandlers(engine)
  const statusText = await (await handlers.status(new Request('http://127.0.0.1/api/dsh-double-take/status?sessionId=s1', { method: 'GET' }))).text()
  const sessionText = await (await handlers.session(new Request('http://127.0.0.1/api/dsh-double-take/session?sessionId=s1', { method: 'GET' }))).text()
  assert.equal(statusText.includes(secret), false)
  assert.equal(sessionText.includes(secret), false)
  assert.equal('customReviewerPrompt' in JSON.parse(statusText), false)
})

test('a full-config POST with criticalOnly round-trips through GET and preserves every other volatile field', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const payload = {
    mode: 'automatic',
    reviewerMode: 'paranoid',
    additionalInstructions: 'Prefer small, plain changes.',
    customReviewerPrompt: 'Custom reviewer profile.',
    minDeltaChars: 640,
    cooldownTurns: 9,
    maxContextMessages: 15,
    maxTokens: 512,
    maxReviewerCallsPerHour: 17,
    recentCheckDiagnostics: true,
    criticalOnly: true,
  }
  const response = await post(handlers, payload)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.config, {
    mode: 'automatic',
    reviewerMode: 'paranoid',
    additionalInstructions: 'Prefer small, plain changes.',
    customReviewerPrompt: 'Custom reviewer profile.',
    minDeltaChars: 640,
    cooldownTurns: 9,
    maxContextMessages: 15,
    maxTokens: 512,
    maxReviewerCallsPerHour: 17,
    recentCheckDiagnostics: true,
    criticalOnly: true,
  })
  assert.deepEqual(settings.replaces[0].section, {
    reviewerMode: 'paranoid',
    additionalInstructions: 'Prefer small, plain changes.',
    customReviewerPrompt: 'Custom reviewer profile.',
    minDeltaChars: 640,
    cooldownTurns: 9,
    maxContextMessages: 15,
    maxTokens: 512,
    maxReviewerCallsPerHour: 17,
    recentCheckDiagnostics: true,
    criticalOnly: true,
  })
  const read = await (await get(handlers)).json()
  assert.deepEqual(read.config, body.config)
  assert.deepEqual(engine.config(), normalizeConfig(payload).config)
})

test('POST rejects a non-boolean criticalOnly without persisting or changing the engine', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const handlers = handlersFor(engine, { settings })
  const response = await post(handlers, { mode: 'automatic', criticalOnly: 'yes' })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid-config' })
  assert.deepEqual(settings.replaces, [])
  assert.deepEqual(settings.updates, [])
  assert.equal(engine.config().criticalOnly, false)
})

test('the Config schema declares criticalOnly as a volatile boolean defaulting to false', () => {
  assert.equal(Config({}).criticalOnly.get(), false)
  assert.equal(Config({ criticalOnly: true }).criticalOnly.get(), true)
  assert.throws(() => Config({ criticalOnly: 'yes' }))
})

test('the Config schema normalizes oversized localMetrics to empty and bounds valid strings', () => {
  assert.equal(Config({}).localMetrics.get(), '')
  assert.equal(Config({ localMetrics: 'abc' }).localMetrics.get(), 'abc')
  assert.equal(Config({ localMetrics: 'x'.repeat(4096) }).localMetrics.get().length, 4096)
  assert.equal(Config({ localMetrics: 'x'.repeat(4097) }).localMetrics.get(), '')
  assert.throws(() => Config({ localMetrics: 7 }))
  assert.ok(Object.getOwnPropertySymbols(Config({}).localMetrics).some((symbol) => String(symbol).includes('volatile')))
  assert.equal(Config({}).topicMemory.get(), '')
  assert.equal(Config({ topicMemory: 'x'.repeat(8192) }).topicMemory.get().length, 8192)
  assert.throws(() => Config({ topicMemory: 'x'.repeat(8193) }))
  assert.ok(Object.getOwnPropertySymbols(Config({}).topicMemory).some((symbol) => String(symbol).includes('volatile')))
})

test('automatic replace and pinned update patches preserve latest localMetrics and topicMemory', async () => {
  const seedAccumulator = createMetricsAccumulator('', { now: () => 1000 })
  seedAccumulator.recordReviewJob()
  const seed = seedAccumulator.serialized()
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => catalogLlm(),
    now: () => 2000,
    topicMemory: '{"version":1,"topics":[],"seen":[{"h":"f3e9554e","at":1000}]}',
    localMetrics: seed,
  })
  const topicBlob = engine.durableTopicMemory()
  assert.ok(topicBlob.includes('f3e9554e'))
  const metricsBlob = engine.localMetricsSnapshot()
  const preserveFields = () => ({ topicMemory: engine.durableTopicMemory(), localMetrics: engine.localMetricsSnapshot() })

  const automaticSettings = settingsDouble()
  const automaticHandlers = createConfigHandlers(engine, { getLlm: () => catalogLlm(), settings: automaticSettings, preserveFields })
  const automatic = await post(automaticHandlers, { mode: 'automatic', maxTokens: 300 })
  assert.equal(automatic.status, 200)
  assert.deepEqual(automaticSettings.replaces, [{
    key: ROW_ID,
    section: { topicMemory: topicBlob, localMetrics: metricsBlob, maxTokens: 300 },
  }])
  assert.equal(engine.localMetricsSnapshot(), metricsBlob)

  const pinnedSettings = settingsDouble()
  const pinnedHandlers = createConfigHandlers(engine, { getLlm: () => catalogLlm(), settings: pinnedSettings, preserveFields })
  const pinned = await post(pinnedHandlers, { mode: 'pinned', provider: 'alpha', model: 'a-model', maxTokens: 400 })
  assert.equal(pinned.status, 200)
  assert.deepEqual(pinnedSettings.updates, [{
    key: ROW_ID,
    patch: { topicMemory: topicBlob, localMetrics: metricsBlob, provider: 'alpha', model: 'a-model', maxTokens: 400 },
  }])
  assert.equal(engine.localMetricsSnapshot(), metricsBlob)
  engine.dispose()
})

test('a successful settings save acknowledges the preserved metrics blob after a failed metrics write', async () => {
  const store = {
    writable: () => true,
    write() { throw new Error('disk full') },
  }
  let reviewed = 0
  const noteLlm = catalogLlm({
    stream() {
      return (async function* stream() {
        const note = reviewed++ === 0 ? 'Check the cache.' : 'Check the settings.'
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ note, importance: 'high' }) }
      })()
    },
  })
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => noteLlm,
    now: () => 1700000000000,
    localMetricsStore: store,
  })
  const session = reviewedSession('s1')
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) await outcome.promise
  assert.equal(engine.notes('s1').length, 1)
  assert.equal(engine.localMetricsStorageState(), 'unsaved')
  const metricsRoute = createFetchHandlers(engine).metrics
  const metricsRequest = () => new Request('http://127.0.0.1/api/dsh-double-take/metrics')
  const before = await (await metricsRoute(metricsRequest())).json()
  assert.equal(before.storage.state, 'unsaved')

  const settings = settingsDouble()
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings,
    preserveFields: () => ({ localMetrics: engine.localMetricsSnapshot() }),
  })
  const saved = await post(handlers, { mode: 'automatic', maxTokens: 321 })
  assert.equal(saved.status, 200)
  assert.equal(settings.replaces.length, 1)
  const persisted = settings.replaces[0].section.localMetrics
  assert.equal(persisted, engine.localMetricsSnapshot())
  assert.equal(engine.localMetricsStorageState(), 'saved')
  const body = await (await metricsRoute(metricsRequest())).json()
  assert.equal(body.storage.state, 'saved')
  assert.equal(body.metrics.notes.shown, 1)
  engine.dispose()
})

test('acknowledging an old persisted blob leaves a newer pending metrics write pending until it succeeds', async () => {
  const writes = []
  const gates = []
  let holdWrites = false
  const store = {
    writable: () => true,
    write(blob) {
      writes.push(blob)
      if (!holdWrites) return 'saved'
      let release
      const promise = new Promise((resolve) => { release = resolve })
      gates.push({ blob, release })
      return promise
    },
  }
  let reviewed = 0
  const noteLlm = catalogLlm({
    stream() {
      return (async function* stream() {
        const note = reviewed++ === 0 ? 'Check the cache.' : 'Check the settings.'
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ note, importance: 'high' }) }
      })()
    },
  })
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1 }).config,
    getLlm: () => noteLlm,
    now: () => 1700000000000,
    localMetricsStore: store,
  })
  const session = reviewedSession('s1')
  let outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) await outcome.promise
  const seq = session.lastEvent.seq + 1
  const end = { type: 'turn/end', seq: seq + 2, data: { turn: 2, reason: { kind: 'completed' } } }
  session.events.push(
    { type: 'user/message', seq, data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'question 2' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: seq + 1, data: { turn: 2, step: 0, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'work 2' }], source: { kind: 'model' } }, stream: [] } },
    end,
  )
  session.lastEvent = end
  outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) await outcome.promise
  assert.equal(engine.notes('s1').length, 2)
  const oldBlob = engine.localMetricsSnapshot()
  assert.equal(engine.localMetricsStorageState(), 'saved')
  assert.equal(parseMetrics(oldBlob).notes.shown, 2)

  const settings = settingsDouble()
  let releaseReplace
  settings.replace = (key, section) => {
    settings.replaces.push({ key, section })
    return new Promise((resolve) => { releaseReplace = resolve })
  }
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings,
    preserveFields: () => ({ localMetrics: engine.localMetricsSnapshot() }),
  })
  const pending = post(handlers, { mode: 'automatic', maxTokens: 321 })
  await waitFor(() => settings.replaces.length === 1, 'the config replace did not start')
  assert.equal(settings.replaces[0].section.localMetrics, oldBlob)

  holdWrites = true
  const [firstNote, secondNote] = engine.notes('s1')
  assert.equal(engine.resolve('s1', firstNote.id, 'thanks'), true)
  const firstNewBlob = engine.localMetricsSnapshot()
  assert.notEqual(firstNewBlob, oldBlob)
  assert.equal(gates.length, 1)
  assert.equal(gates[0].blob, firstNewBlob)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(engine.resolve('s1', secondNote.id, 'knew_it'), true)
  const secondNewBlob = engine.localMetricsSnapshot()
  assert.notEqual(secondNewBlob, firstNewBlob)
  assert.equal(gates.length, 1, 'the newer change waits for the in-flight write')
  assert.equal(engine.localMetricsStorageState(), 'pending')

  releaseReplace()
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(parseMetrics(settings.replaces[0].section.localMetrics).notes.thanks, 0)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  assert.equal(gates.length, 1, 'acknowledging the old blob must not start or clear the newer write')

  gates[0].release('saved')
  await waitFor(() => gates.length === 2, 'the newer pending write did not run')
  assert.equal(gates[1].blob, secondNewBlob)
  assert.equal(engine.localMetricsStorageState(), 'pending')
  gates[1].release('saved')
  await waitFor(() => engine.localMetricsStorageState() === 'saved', 'the newer write never became saved')
  const latest = parseMetrics(engine.localMetricsSnapshot())
  assert.equal(latest.notes.thanks, 1)
  assert.equal(latest.notes.knew_it, 1)
  assert.equal(writes.at(-1), secondNewBlob)
  engine.dispose()
})
test('serializedWrite takes the slot before preserveFields reads the latest blob', async () => {
  const { engine } = engineWith()
  const settings = settingsDouble()
  const events = []
  let latest = 'first'
  let releaseSlot
  let releaseSettings
  const slotGate = new Promise((resolve) => { releaseSlot = resolve })
  const settingsGate = new Promise((resolve) => { releaseSettings = resolve })
  settings.replace = (key, section) => {
    events.push('write')
    settings.replaces.push({ key, section })
    return settingsGate
  }
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings,
    preserveFields: () => {
      events.push('preserve')
      return { localMetrics: latest }
    },
    serializedWrite: async (work) => {
      events.push('slot')
      await slotGate
      events.push('work')
      return await work()
    },
  })
  const responsePromise = post(handlers, { mode: 'automatic', maxTokens: 321 })
  await waitFor(() => events.includes('slot'), 'the config write never entered the serialized slot')
  assert.deepEqual(events, ['slot'])
  assert.deepEqual(settings.replaces, [])
  latest = 'second'
  releaseSlot()
  await waitFor(() => settings.replaces.length === 1, 'the preserved patch never reached settings.replace')
  assert.deepEqual(events, ['slot', 'work', 'preserve', 'write'])
  assert.equal(settings.replaces.length, 1)
  assert.equal(settings.replaces[0].section.localMetrics, 'second')
  let settled = false
  responsePromise.then(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(settled, false)
  releaseSettings()
  const response = await responsePromise
  assert.equal(response.status, 200)
  assert.equal((await response.json()).config.maxTokens, 321)
  engine.dispose()
})

test('an invalid config request never enters serializedWrite or preserves fields', async () => {
  const { engine } = engineWith()
  let hookCalls = 0
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings: settingsDouble(),
    preserveFields: () => {
      hookCalls += 1
      return {}
    },
    serializedWrite: async (work) => {
      hookCalls += 1
      return await work()
    },
  })
  const response = await post(handlers, { mode: 'sometimes' })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid-config' })
  assert.equal(hookCalls, 0)
  engine.dispose()
})

test('a rejected serialized config write keeps the old read-only error, leaves config untouched, and the queue continues', async () => {
  const { engine } = engineWith({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, maxTokens: 256 })
  const settings = settingsDouble()
  settings.replace = () => Promise.reject(new Error('settings are read-only'))
  const serializedWrite = createSerializedRowWriter()
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings,
    preserveFields: () => ({ localMetrics: engine.localMetricsSnapshot() }),
    serializedWrite,
  })
  const failed = await post(handlers, { mode: 'automatic', maxTokens: 999 })
  assert.equal(failed.status, 409)
  assert.deepEqual(await failed.json(), { ok: false, error: 'read-only' })
  assert.equal(engine.config().maxTokens, 256)

  let ran = false
  const next = await serializedWrite(async () => {
    ran = true
    return 'ran'
  })
  assert.equal(next, 'ran')
  assert.equal(ran, true)

  settings.replace = async (key, section) => {
    settings.replaces.push({ key, section })
  }
  const retried = await post(handlers, { mode: 'automatic', maxTokens: 222 })
  assert.equal(retried.status, 200)
  assert.equal(engine.config().maxTokens, 222)
  assert.deepEqual(settings.replaces, [{
    key: ROW_ID,
    section: { localMetrics: engine.localMetricsSnapshot(), maxTokens: 222 },
  }])
  engine.dispose()
})

test('a metric mutation during an in-flight replace survives updateConfig in the engine snapshot', async () => {
  let reviewed = 0
  const noteLlm = catalogLlm({
    stream() {
      return (async function* stream() {
        const note = reviewed++ === 0 ? 'Check the cache.' : 'Check the settings.'
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ note, importance: 'high' }) }
      })()
    },
  })
  const engine = createEngine({
    config: normalizeConfig({ provider: 'p', model: 'm', minDeltaChars: 0, cooldownTurns: 1, maxTokens: 256 }).config,
    getLlm: () => noteLlm,
    now: () => 1700000000000,
  })
  const session = reviewedSession('s1')
  const outcome = engine.observe(session, session.lastEvent)
  if (outcome.promise) await outcome.promise
  assert.equal(engine.notes('s1').length, 1)

  const settings = settingsDouble()
  let releaseReplace
  settings.replace = (key, section) => {
    settings.replaces.push({ key, section })
    return new Promise((resolve) => { releaseReplace = resolve })
  }
  const handlers = createConfigHandlers(engine, {
    getLlm: () => catalogLlm(),
    settings,
    preserveFields: () => ({ topicMemory: engine.durableTopicMemory(), localMetrics: engine.localMetricsSnapshot() }),
    serializedWrite: (work) => work(),
  })
  const pending = post(handlers, { mode: 'automatic', maxTokens: 321 })
  await waitFor(() => settings.replaces.length === 1, 'the config replace did not start')
  const captured = settings.replaces[0].section
  assert.equal(parseMetrics(captured.localMetrics).notes.shown, 1)
  assert.equal(parseMetrics(captured.localMetrics).notes.thanks, 0)

  const id = engine.notes('s1')[0].id
  assert.equal(engine.resolve('s1', id, 'thanks'), true)
  assert.equal(parseMetrics(engine.localMetricsSnapshot()).notes.thanks, 1)
  let settled = false
  pending.then(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(settled, false)
  releaseReplace()
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(engine.config().maxTokens, 321)
  const latest = parseMetrics(engine.localMetricsSnapshot())
  assert.equal(latest.reviews.jobs, 1)
  assert.equal(latest.notes.shown, 1)
  assert.equal(latest.notes.thanks, 1)
  assert.equal(parseMetrics(captured.localMetrics).notes.thanks, 0)
  engine.dispose()
})
