import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { DISMISS_REASONS, DISMISS_REASON_LABELS, RULE_SENTENCES, hashNoteId, shouldSampleChips } from '../lib/feedback.js'

const SOURCE_URL = new URL('../lib/client.js', import.meta.url)

const CARD_SLOT = 'plugins.bundle.config'
const CARD_KEY = 'dsh-double-take'
const ACTION_SLOT = 'conversation.session.header.actions'
const CARD_SLOT_DOCK = 'conversation.input.dock'
const CONFIG_CHANGED_EVENT = 'dsh-double-take:config-changed'

// --- Deterministic React-hook runtime -----------------------------------------
// Enough to mount the settings card and the header action, flush effects, drive
// state updates, and re-render without a DOM or the React package.

function createHookRuntime() {
  let instance = null
  let rendering = false
  let scheduled = false

  function sameDeps(left, right) {
    if (left === undefined || right === undefined) return false
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => Object.is(value, right[index]))
  }

  const React = {
    createElement(type, props, ...children) {
      const resolved = children.length === 1 ? children[0] : children
      return { type, props: { ...(props || {}), children: resolved }, children }
    },
    useState(initial) {
      const inst = instance
      assert.ok(inst, 'useState must run during a render')
      const index = inst.hookCursor
      inst.hookCursor += 1
      if (!(index in inst.states)) inst.states[index] = typeof initial === 'function' ? initial() : initial
      const setState = (update) => {
        const previous = inst.states[index]
        const next = typeof update === 'function' ? update(previous) : update
        inst.states[index] = next
        if (rendering) {
          // React queues a state update issued during a render and flushes it
          // after that render; it never recurses synchronously.
          // Leave the consumed initial value in place and re-run the component
          // once, which is enough for the render-time route binding.
          scheduled = true
          return
        }
        scheduleRender()
      }
      return [inst.states[index], setState]
    },
    useEffect(fn, deps) {
      const inst = instance
      assert.ok(inst, 'useEffect must run during a render')
      inst.pendingEffects.push({ cursor: inst.hookCursor, fn, deps })
      inst.hookCursor += 1
    },
    useRef(value) {
      const inst = instance
      assert.ok(inst, 'useRef must run during a render')
      const index = inst.hookCursor
      inst.hookCursor += 1
      if (!(index in inst.refs)) inst.refs[index] = { current: value }
      return inst.refs[index]
    },
  }

  function scheduleRender() {
    if (rendering) {
      scheduled = true
      return
    }
    render()
  }

  function render() {
    if (instance === null) return
    const inst = instance
    let passes = 0
    for (;;) {
      passes += 1
      assert.ok(passes <= 25, 'the component must settle instead of re-rendering forever')
      rendering = true
      inst.hookCursor = 0
      inst.pendingEffects = []
      const output = inst.component(inst.props)
      const nextEffects = []
      for (const effect of inst.pendingEffects) {
        const previous = inst.effects[effect.cursor]
        if (previous !== undefined && sameDeps(previous.deps, effect.deps)) {
          nextEffects[effect.cursor] = previous
          continue
        }
        if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
        nextEffects[effect.cursor] = { deps: effect.deps, cleanup: effect.fn() }
      }
      for (let index = 0; index < inst.effects.length; index += 1) {
        const previous = inst.effects[index]
        if (previous !== undefined && nextEffects[index] === undefined && typeof previous.cleanup === 'function') previous.cleanup()
      }
      inst.effects = nextEffects
      inst.output = output
      rendering = false
      if (!scheduled) break
      scheduled = false
    }
  }

  function mount(component, props) {
    instance = { component, props, states: {}, refs: {}, hookCursor: 0, pendingEffects: [], effects: [], output: null }
    render()
    return {
      get output() {
        return instance.output
      },
      render(nextProps) {
        instance.props = nextProps
        render()
      },
      setStateAt(index, value) {
        instance.states[index] = value
        scheduleRender()
      },
      unmount() {
        for (const effect of instance.effects) {
          if (effect !== undefined && typeof effect.cleanup === 'function') effect.cleanup()
        }
        instance = null
      },
    }
  }

  return { React, mount }
}

function walk(node, visit) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') {
    visit(node)
    return
  }
  if (typeof node.type === 'function') {
    walk(node.type(node.props), visit)
    return
  }
  visit(node)
  walk(node.children || [], visit)
}

function textOf(node) {
  const parts = []
  walk(node, (entry) => {
    if (typeof entry === 'string') parts.push(entry)
  })
  return parts.join(' ')
}

function findAll(node, type) {
  const found = []
  walk(node, (entry) => {
    if (typeof entry === 'object' && entry.type === type) found.push(entry)
  })
  return found
}

function controlByLabel(node, label) {
  return findAll(node, '*').length === -1 ? null : findByAria(node, label)
}

function findByAria(node, label) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    const aria = entry.props && entry.props['aria-label']
    if (aria === label) found = entry
  })
  return found
}

function findByField(node, field) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    const value = entry.props && entry.props['data-field']
    if (value === field) found = entry
  })
  return found
}

function findByType(node, type) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    if (entry.type === type) found = entry
  })
  return found
}

function buttonByText(node, text) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    if (entry.type !== 'button') return
    const inner = []
    walk(entry, (child) => {
      if (typeof child === 'string') inner.push(child)
    })
    if (inner.join(' ').includes(text)) found = entry
  })
  return found
}

async function flushAsync(times = 3) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

// --- Environment ---------------------------------------------------------------

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    },
  }
}

/**
 * Load the browser bundle with an injectable config/session backend.
 *
 * @param options.backend - (url, init) => response payload for non-notes routes.
 */
async function loadBundle(options = {}) {
  const source = await readFile(SOURCE_URL, 'utf8')
  const registrations = []
  const calls = []
  const windowListeners = { focus: new Set() }
  const documentListeners = { visibilitychange: new Set() }
  const resets = []

  const windowMock = {
    __ModuleLoader__: { load: (registration) => registrations.push(registration) },
    addEventListener(type, listener) {
      if (!windowListeners[type]) windowListeners[type] = new Set()
      windowListeners[type].add(listener)
    },
    removeEventListener(type, listener) {
      if (windowListeners[type]) windowListeners[type].delete(listener)
    },
    dispatchEvent(event) {
      for (const listener of [...(windowListeners[event.type] || [])]) listener(event)
      return true
    },
  }
  const documentMock = {
    visibilityState: 'visible',
    addEventListener(type, listener) {
      if (!documentListeners[type]) documentListeners[type] = new Set()
      documentListeners[type].add(listener)
    },
    removeEventListener(type, listener) {
      if (documentListeners[type]) documentListeners[type].delete(listener)
    },
  }

  const fetchMock = async (url, init = {}) => {
    calls.push({ url, init })
    const responder = options.backend
    if (typeof responder === 'function') {
      const result = await responder(url, init)
      if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
        return jsonResponse(result.status, result.body)
      }
      return jsonResponse(200, result)
    }
    return jsonResponse(200, { ok: true })
  }

  const intervals = []
  class Event {
    constructor(type) {
      this.type = type
    }
  }
  const sandbox = {
    window: windowMock,
    document: documentMock,
    Event,
    fetch: fetchMock,
    setInterval: options.allowIntervals === true ? (fn) => { intervals.push(fn); return intervals.length } : () => {
      throw new Error('the settings and session surfaces must not poll')
    },
    clearInterval: (id) => { if (id) intervals[id - 1] = null },
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    URL,
    console,
    JSON,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })

  const runtime = createHookRuntime()
  const mod = registrations[0].factory((specifier) => {
    assert.equal(specifier, 'react')
    return runtime.React
  })
  const seen = []
  // The live client connection face the card observes through its inject.
  const connection = {
    on(event, listener) {
      resets.push({ event, listener })
    },
  }
  const ctx = {
    slots: {
      inject(slot, callback) {
        seen.push(slot)
        const result = callback()
        // The current host slot API accepts a generator whose yields are owned
        // by the injection scope, so run it to completion like the host does.
        if (result && typeof result[Symbol.iterator] === 'function' && typeof result.next === 'function') {
          for (const _ of result) { /* the registration happened during iteration */ }
        }
      },
      register(spec, component) {
        seen.push({ name: spec.name, key: spec.key, id: spec.id, spec, component })
      },
    },
    connection,
    // The cross-plugin right-Sidebar navigation face the client opens files
    // through. Undefined by default, so the fallback copyable path is exercised.
    get(name) {
      return name === 'sidebarRight' ? options.sidebarRight : undefined
    },
    sidebarRight: options.sidebarRight,
  }
  mod.apply(ctx)

  function cardComponent() {
    const entry = seen.find((item) => typeof item === 'object' && item.spec && item.spec.name === CARD_SLOT)
    assert.ok(entry, 'the settings card must be registered')
    return entry
  }
  function actionComponent() {
    const entry = seen.find((item) => typeof item === 'object' && item.spec && item.spec.name === ACTION_SLOT)
    assert.ok(entry, 'the session header action must be registered')
    return entry
  }
  function dockComponent() {
    const entry = seen.find((item) => typeof item === 'object' && item.spec && item.spec.name === CARD_SLOT_DOCK)
    assert.ok(entry, 'the note card dock must be registered')
    return entry
  }

  return {
    runtime,
    calls,
    intervals,
    seen,
    module: mod,
    window: windowMock,
    cardComponent,
    actionComponent,
    dockComponent,
    connection,
    resets,
    runIntervals() {
      for (const fn of intervals) if (fn) fn()
    },
    fireFocus() {
      // Snapshot: a refresh may subscribe a new listener while we iterate.
      for (const listener of [...windowListeners.focus]) listener()
    },
    fireConfigChanged() {
      windowMock.dispatchEvent(new Event(CONFIG_CHANGED_EVENT))
    },
    fireConnectionReset() {
      for (const entry of [...resets]) entry.listener()
    },
    fireVisibility(state) {
      documentMock.visibilityState = state
      for (const listener of [...documentListeners.visibilitychange]) listener()
    },
  }
}

const CONFIG = {
  ok: true,
  writable: true,
  config: { mode: 'automatic', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 },
  catalog: { providers: [{ id: 'alpha', models: ['a-model', 'b-model'] }, { id: 'zeta', models: ['z1'] }] },
}

function configBackend(options = {}) {
  return async (url, init = {}) => {
    if (init.method === 'POST') {
      return options.postResponse || { status: 200, body: { ok: true, config: {}, catalog: { providers: [] } } }
    }
    if (options.configResponse) {
      const result = typeof options.configResponse === 'function' ? options.configResponse() : options.configResponse
      return result
    }
    return { status: CONFIG.ok ? 200 : 500, body: { ...CONFIG, ...(options.overrides || {}) } }
  }
}

// --- Slot contracts ------------------------------------------------------------

test('the client registers the plugins.bundle.config slot with the exact key and inject contract', async () => {
  const env = await loadBundle({ backend: configBackend() })
  assert.equal(env.resets.length, 1, 'apply subscribes the connection reset signal')
  assert.equal(env.resets[0].event, 'connection/reset')
  const entry = env.cardComponent()
  assert.equal(entry.spec.name, CARD_SLOT)
  assert.equal(entry.spec.key, CARD_KEY)
  assert.equal(typeof entry.spec.inject, 'function')
  const face = entry.spec.inject()
  assert.ok(face && typeof face === 'object', 'the card inject face returns an object')
  assert.equal(typeof entry.component, 'function')
})

test('the client registers the conversation.session.header.actions slot with inject(sessionId)', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const entry = env.actionComponent()
  assert.equal(entry.spec.name, ACTION_SLOT)
  assert.equal(entry.spec.id, CARD_KEY)
  assert.equal(typeof entry.spec.inject, 'function')
  assert.equal(entry.spec.inject('s-1').sessionId, 's-1')
  assert.equal(entry.spec.inject(undefined).sessionId, '')
  assert.equal(entry.spec.inject(42).sessionId, '')
  assert.equal(typeof entry.component, 'function')
})

// --- Settings card -------------------------------------------------------------

test('the settings card refreshes once on mount from the document-relative config route', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].url, 'api/dsh-double-take/config')
  assert.equal(env.calls[0].init.method, undefined, 'the mount refresh is a GET')
  assert.match(textOf(view.output), /Double Take/)
  view.unmount()
})

test('the settings mode radios use the double-take radio group name', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  const radios = findAll(view.output, 'input').filter((node) => node.props.type === 'radio')
  assert.equal(radios.length, 2)
  assert.deepEqual(radios.map((node) => node.props.name), ['double-take-mode', 'double-take-mode'])
  view.unmount()
})

test('the provider select lists only catalog providers and the model select follows the provider', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()

  // Switch to a pinned route.
  const pinned = findByAria(view.output, 'Pinned model')
  assert.ok(pinned, 'the pinned mode control renders')
  pinned.props.onChange({ target: { checked: true } })

  const provider = findByAria(view.output, 'Provider')
  assert.ok(provider, 'the provider select renders in pinned mode')
  const ids = provider.props.children.map((option) => option.props.value)
  assert.deepEqual(ids, ['alpha', 'zeta'], 'only catalog providers are options')

  provider.props.onChange({ target: { value: 'alpha' } })
  const model = findByAria(view.output, 'Model')
  assert.ok(model, 'the model select renders after a provider is chosen')
  assert.deepEqual(model.props.children.map((option) => option.props.value), ['a-model', 'b-model'])
  view.unmount()
})

test('Save posts the exact bounded config for the selected route', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()

  findByAria(view.output, 'Pinned model').props.onChange({ target: { checked: true } })
  findByAria(view.output, 'Provider').props.onChange({ target: { value: 'zeta' } })
  findByAria(view.output, 'Model').props.onChange({ target: { value: 'z1' } })
  findByAria(view.output, 'Minimum turn delta').props.onChange({ target: { value: '42' } })
  findByAria(view.output, 'Cooldown turns').props.onChange({ target: { value: '7' } })
  findByAria(view.output, 'Context messages').props.onChange({ target: { value: '4' } })
  findByAria(view.output, 'Max reviewer tokens').props.onChange({ target: { value: '512' } })

  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()

  const post = env.calls.find((call) => call.init && call.init.method === 'POST')
  assert.ok(post, 'Save POSTs the config')
  assert.equal(post.url, 'api/dsh-double-take/config')
  assert.deepEqual(JSON.parse(post.init.body), {
    mode: 'pinned',
    provider: 'zeta',
    model: 'z1',
    reviewerMode: 'balanced',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 42,
    cooldownTurns: 7,
    maxContextMessages: 4,
    maxTokens: 512,
    maxReviewerCallsPerHour: 8,
    criticalOnly: false,
  })
  view.unmount()
})

test('Save posts automatic mode without a provider or model', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  const post = env.calls.find((call) => call.init && call.init.method === 'POST')
  const payload = JSON.parse(post.init.body)
  assert.equal(payload.mode, 'automatic')
  assert.equal('provider' in payload, false)
  assert.equal('model' in payload, false)
  assert.equal(payload.minDeltaChars, 1200)
  view.unmount()
})

test('a stale Save keeps edits, offers explicit Reload, and does not fetch a fresh revision by itself', async () => {
  const initial = {
    mode: 'automatic',
    reviewerMode: 'balanced',
    additionalInstructions: 'Original instruction.',
    customReviewerPrompt: '',
    minDeltaChars: 1200,
    cooldownTurns: 3,
    maxContextMessages: 12,
    maxTokens: 768,
    maxReviewerCallsPerHour: 8,
    criticalOnly: false,
  }
  const state = { config: { ...initial }, revision: 3, gets: 0, posts: [] }
  const backend = async (url, init = {}) => {
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      const posted = JSON.parse(init.body)
      state.posts.push(posted)
      if (posted.expectedRevision !== state.revision) {
        return { status: 409, body: { ok: false, error: 'stale-config' } }
      }
      const { expectedRevision: _expected, ...fields } = posted
      state.config = { ...state.config, ...fields }
      state.revision += 1
      return { status: 200, body: { ok: true, config: { ...state.config }, catalog: { providers: [] }, revision: state.revision } }
    }
    if (url === 'api/dsh-double-take/config') {
      state.gets += 1
      return { status: 200, body: { ok: true, writable: true, config: { ...state.config }, catalog: { providers: [] }, revision: state.revision } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(state.gets, 1)
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'Original instruction.')
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: 'My edited instruction.' } })
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'My edited instruction.')
  state.config = { ...state.config, additionalInstructions: 'Concurrent rule.' }
  state.revision = 4
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(state.posts.length, 1, 'Save posts once')
  assert.deepEqual(state.posts[0], { ...initial, additionalInstructions: 'My edited instruction.', expectedRevision: 3 })
  assert.match(textOf(view.output), /Save failed: stale-config/)
  assert.match(textOf(view.output), /Settings changed elsewhere/)
  assert.match(textOf(view.output), /Reload is required/)
  assert.match(textOf(view.output), /edits stay/i)
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'My edited instruction.', 'Save keeps the edited input after a stale conflict')
  assert.equal(state.gets, 1, 'Save does not fetch a fresh revision before posting')
  assert.equal(buttonByText(view.output, 'Save').props.disabled, false, 'a stale conflict does not leave Save stuck')
  const staleSave = buttonByText(view.output, 'Save')
  staleSave.props.onClick()
  await flushAsync()
  assert.equal(state.posts.length, 2, 'a manual Save still sends the captured revision')
  assert.equal(state.posts[1].expectedRevision, 3)
  assert.equal(state.gets, 1)
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'My edited instruction.')
  assert.match(textOf(view.output), /Save failed: stale-config/)
  const reload = buttonByText(view.output, 'Reload')
  assert.ok(reload, 'the stale message surfaces an explicit Reload action')
  assert.notEqual(reload.props.disabled, true, 'Reload is enabled')
  env.fireFocus()
  await flushAsync()
  assert.equal(state.gets, 1, 'focus does not fetch while stale recovery is pending')
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'My edited instruction.', 'focus keeps the edits until explicit Reload')
  buttonByText(view.output, 'Reload').props.onClick()
  await flushAsync()
  assert.equal(state.gets, 2, 'Reload fetches the current config and revision')
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'Concurrent rule.')
  assert.doesNotMatch(textOf(view.output), /Save failed: stale-config/)
  assert.doesNotMatch(textOf(view.output), /Settings changed elsewhere/)
  assert.equal(buttonByText(view.output, 'Reload'), null, 'the recovery action disappears after reload')
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: 'Second edit.' } })
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(state.posts.length, 3)
  assert.equal(state.posts[2].expectedRevision, 4)
  assert.equal(state.posts[2].additionalInstructions, 'Second edit.')
  assert.match(textOf(view.output), /Saved/)
  assert.equal(state.revision, 5)
  assert.equal(state.config.additionalInstructions, 'Second edit.')
  assert.equal(state.gets, 2, 'a successful Save refreshes the revision from its response without another GET')
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: 'Third edit.' } })
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(state.posts.length, 4)
  assert.equal(state.posts[3].expectedRevision, 5, 'the next Save uses the revision from the successful response')
  assert.equal(state.posts[3].additionalInstructions, 'Third edit.')
  assert.equal(state.gets, 2)
  view.unmount()
})

test('stale Save shows Reload; clicking it fetches a fresh revision and the next Save succeeds', async () => {
  const config = {
    mode: 'automatic',
    reviewerMode: 'balanced',
    additionalInstructions: 'Server value.',
    customReviewerPrompt: '',
    minDeltaChars: 1200,
    cooldownTurns: 3,
    maxContextMessages: 12,
    maxTokens: 768,
    maxReviewerCallsPerHour: 8,
    criticalOnly: false,
  }
  let revision = 7
  let gets = 0
  const posts = []
  const backend = async (url, init = {}) => {
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      const posted = JSON.parse(init.body)
      posts.push(posted)
      if (posted.expectedRevision !== revision) {
        return { status: 409, body: { ok: false, error: 'stale-config' } }
      }
      revision += 1
      return { status: 200, body: { ok: true, config: { ...config, ...posted }, catalog: { providers: [] }, revision } }
    }
    if (url === 'api/dsh-double-take/config') {
      gets += 1
      return { status: 200, body: { ok: true, writable: true, config: { ...config }, catalog: { providers: [] }, revision } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: 'Local edit.' } })
  config.additionalInstructions = 'Server value.'
  revision = 8
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(posts.length, 1)
  assert.equal(posts[0].expectedRevision, 7)
  assert.match(textOf(view.output), /Save failed: stale-config/)
  const reload = buttonByText(view.output, 'Reload')
  assert.ok(reload, 'the stale error surfaces Reload')
  assert.notEqual(reload.props.disabled, true, 'Reload is enabled')
  reload.props.onClick()
  await flushAsync()
  assert.equal(gets, 2, 'Reload fetches the current config once')
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'Server value.', 'Reload repopulates the form from the fresh config')
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(posts.length, 2)
  assert.equal(posts[1].expectedRevision, 8, 'the Save after Reload submits the fresh revision')
  assert.match(textOf(view.output), /Saved/)
  view.unmount()
})

test('an invalid pinned selection blocks Save and shows a bounded message', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  findByAria(view.output, 'Pinned model').props.onChange({ target: { checked: true } })
  // No provider or model selected yet.
  const save = buttonByText(view.output, 'Save')
  save.props.onClick()
  await flushAsync()
  assert.equal(env.calls.filter((call) => call.init && call.init.method === 'POST').length, 0)
  assert.match(textOf(view.output), /provider|model|route/i)
  view.unmount()
})

test('a read-only host disables every control and explains why', async () => {
  const env = await loadBundle({
    backend: configBackend({ overrides: { writable: false } }),
  })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Pinned model').props.disabled, true)
  assert.equal(findByAria(view.output, 'Minimum turn delta').props.disabled, true)
  assert.equal(findByAria(view.output, 'Critical only').props.disabled, true)
  assert.equal(buttonByText(view.output, 'Save').props.disabled, true)
  assert.match(textOf(view.output), /read-only/i)
  view.unmount()
})

test('the settings card refreshes on window focus and on connection reset without any interval', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(env.calls.length, 1)
  env.fireFocus()
  await flushAsync()
  assert.equal(env.calls.length, 2, 'focus refreshes once')
  env.fireConnectionReset()
  await flushAsync()
  assert.equal(env.calls.length, 3, 'a connection reset refreshes once')
  view.unmount()
})

test('a stale config response for an old generation never overwrites a newer one', async () => {
  let release = null
  let gets = 0
  const env = await loadBundle({
    backend: async (url, init = {}) => {
      if (init.method === 'POST') return { status: 200, body: { ok: true, config: {}, catalog: { providers: [] } } }
      gets += 1
      if (gets === 1) {
        // The first GET hangs until the test releases it.
        return new Promise((resolve) => {
          release = () => resolve({ status: 200, body: { ok: true, writable: true, config: { mode: 'automatic', minDeltaChars: 11, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 }, catalog: { providers: [] } } })
        })
      }
      return { status: 200, body: { ok: true, writable: true, config: { mode: 'automatic', minDeltaChars: 99, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 }, catalog: { providers: [] } } }
    },
  })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  // A reset starts a newer request; the hanging first response arrives last.
  env.fireConnectionReset()
  await flushAsync()
  assert.ok(release, 'the first request is still in flight')
  release()
  await flushAsync()
  const delta = findByAria(view.output, 'Minimum turn delta')
  assert.equal(delta.props.value, '99', 'the newest response wins')
  view.unmount()
})

test('the note card code is preserved alongside the new settings surfaces', async () => {
  const env = await loadBundle({ backend: configBackend() })
  assert.deepEqual(env.seen.filter((item) => typeof item === 'string'), ['conversation.input.dock', CARD_SLOT, ACTION_SLOT])
})

// --- Session header action -----------------------------------------------------

function sessionBackend(state) {
  return async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/session') && init.method === 'POST') {
      const body = JSON.parse(init.body)
      state.sessionPosts.push(body)
      if (body.action === 'set-model') {
        state.session = { ...state.session, effectiveRoute: { provider: body.provider, model: body.model }, effectiveRouteSource: 'session', sessionOverride: { provider: body.provider, model: body.model } }
        return { status: 200, body: { ok: true, action: 'set-model', ...state.session } }
      }
      if (body.action === 'reset-model') {
        state.session = { ...state.session, effectiveRoute: { provider: 'alpha', model: 'a-model' }, effectiveRouteSource: 'global', sessionOverride: null }
        return { status: 200, body: { ok: true, action: 'reset-model', removed: true, ...state.session } }
      }
      if (body.action === 'set-mode') {
        state.session = { ...state.session, effectiveMode: body.mode, effectiveModeSource: 'session', sessionModeOverride: body.mode }
        return { status: 200, body: { ok: true, action: 'set-mode', ...state.session } }
      }
      if (body.action === 'reset-mode') {
        state.session = { ...state.session, effectiveMode: 'balanced', effectiveModeSource: 'global', sessionModeOverride: null, globalMode: 'balanced' }
        return { status: 200, body: { ok: true, action: 'reset-mode', removed: true, ...state.session } }
      }
      if (body.action === 'resume') {
        state.session = { ...state.session, session: { ...state.session.session, runtimeStatus: 'idle', runtime: { runtimeStatus: 'idle' } } }
        return { status: 200, body: { ok: true, action: 'resume', resumed: true } }
      }
    }
    if (url.startsWith('api/dsh-double-take/session')) {
      return { status: 200, body: { ok: true, ...state.session } }
    }
    if (url.startsWith('api/dsh-double-take/config')) {
      return { status: 200, body: { ok: true, writable: true, config: { mode: 'automatic', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 }, catalog: { providers: [{ id: 'alpha', models: ['a-model', 'b-model'] }] } } }
    }
    return { status: 200, body: { ok: true } }
  }
}

function sessionState(overrides = {}) {
  return {
    session: {
      ok: true,
      configured: true,
      sessionId: 's-1',
      effectiveRoute: { provider: 'alpha', model: 'a-model' },
      effectiveRouteSource: 'global',
      sessionOverride: null,
      session: { reviewStarts: 2, lastOutcome: 'quota_exhausted', runtimeStatus: 'quota_exhausted', runtime: { runtimeStatus: 'quota_exhausted' }, noteCount: 1, inFlight: false },
      ...overrides,
    },
    sessionPosts: [],
  }
}

test('the session action shows the effective route, source, status, and pending count', async () => {
  const state = sessionState()
  const env = await loadBundle({ backend: sessionBackend(state) })
  const component = env.actionComponent().component
  const view = env.runtime.mount(component, { sessionId: 's-1' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  const rendered = textOf(view.output)
  assert.match(rendered, /alpha/)
  assert.match(rendered, /a-model/)
  assert.match(rendered, /Global/i)
  assert.match(rendered, /Effective: alpha\/a-model · Global/, 'the effective route source label is rendered')
  assert.match(rendered, /quota_exhausted/)
  assert.match(rendered, /Pending notes: 1/, 'pending note count is shown')
  assert.equal(env.calls[0].url, 'api/dsh-double-take/session?sessionId=s-1')
  view.unmount()
})

test('pinning a session route posts set-model, reset posts reset-model, and quota enables resume', async () => {
  const state = sessionState()
  const env = await loadBundle({ backend: sessionBackend(state) })
  const component = env.actionComponent().component
  const view = env.runtime.mount(component, { sessionId: 's-1' })
  await flushAsync()

  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()

  const provider = findByAria(view.output, 'Session provider')
  provider.props.onChange({ target: { value: 'alpha' } })
  const model = findByAria(view.output, 'Session model')
  model.props.onChange({ target: { value: 'b-model' } })
  buttonByText(view.output, 'Pin for this session').props.onClick()
  await flushAsync()
  assert.deepEqual(state.sessionPosts.at(-1), { action: 'set-model', sessionId: 's-1', provider: 'alpha', model: 'b-model' })

  buttonByText(view.output, 'Use global default').props.onClick()
  await flushAsync()
  assert.deepEqual(state.sessionPosts.at(-1), { action: 'reset-model', sessionId: 's-1' })

  const resume = buttonByText(view.output, 'Resume reviewer')
  assert.ok(resume, 'resume is offered only for a quota-exhausted runtime')
  resume.props.onClick()
  await flushAsync()
  assert.deepEqual(state.sessionPosts.at(-1), { action: 'resume', sessionId: 's-1' })
  view.unmount()
})

test('a non-quota runtime never offers resume', async () => {
  const state = sessionState({ session: { reviewStarts: 1, lastOutcome: 'noted', runtimeStatus: 'idle', runtime: { runtimeStatus: 'idle' }, noteCount: 0 } })
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  assert.equal(buttonByText(view.output, 'Resume reviewer'), null)
  view.unmount()
})

test('a stale session response for session A never populates session B', async () => {
  let releaseA = null
  const env = await loadBundle({
    backend: async (url) => {
      const id = new URL(url, 'http://localhost').searchParams.get('sessionId')
      if (id === 'A') {
        return new Promise((resolve) => {
          releaseA = () => resolve({ status: 200, body: { ok: true, sessionId: 'A', configured: true, effectiveRoute: { provider: 'alpha', model: 'a-model' }, effectiveRouteSource: 'global', sessionOverride: null, session: { runtimeStatus: 'idle', noteCount: 0 } } })
        })
      }
      return { status: 200, body: { ok: true, sessionId: 'B', configured: true, effectiveRoute: { provider: 'zeta', model: 'z-model' }, effectiveRouteSource: 'session', sessionOverride: { provider: 'zeta', model: 'z-model' }, session: { runtimeStatus: 'idle', noteCount: 0 } } }
    },
  })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 'A' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  // Switch to B while A is still in flight.
  view.render({ sessionId: 'B' })
  await flushAsync()
  if (releaseA !== null) releaseA()
  await flushAsync()
  const rendered = textOf(view.output)
  assert.match(rendered, /zeta/)
  assert.doesNotMatch(rendered, /alpha/, 'A must never populate B')
  view.unmount()
})

test('the session action refreshes on focus and connection reset and on session change', async () => {
  const state = sessionState()
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  const before = env.calls.length
  env.fireFocus()
  await flushAsync()
  assert.ok(env.calls.length > before, 'focus refreshes the open panel')
  assert.equal(env.calls.at(-2).url, 'api/dsh-double-take/session?sessionId=s-1')
  assert.equal(env.calls.at(-1).url, 'api/dsh-double-take/config')

  const afterFocus = env.calls.length
  env.fireConnectionReset()
  await flushAsync()
  assert.ok(env.calls.length > afterFocus, 'a connection reset refreshes the open panel')
  assert.equal(env.calls.at(-2).url, 'api/dsh-double-take/session?sessionId=s-1')

  const beforeChange = env.calls.length
  view.render({ sessionId: 's-2' })
  await flushAsync()
  const changed = env.calls.slice(beforeChange).map((call) => call.url)
  assert.ok(changed.includes('api/dsh-double-take/session?sessionId=s-2'), 'a session change refreshes the new session')
  view.unmount()
})

test('the session action never renders a transcript or posts to the primary agent', async () => {
  const secret = 'TRANSCRIPT-SECRET-3'
  const state = sessionState()
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(textOf(view.output).includes(secret), false)
  for (const call of env.calls) {
    assert.equal(call.url.startsWith('api/dsh-double-take/'), true, 'only plugin-owned document-relative routes are used')
  }
  view.unmount()
})


// --- Composer-aligned note card geometry ---------------------------------------
// The composer geometry below is quoted from the installed DSH conversation shell
// (@deepseek-ai/dsh-client-ui-conversation, ConversationRoot.module.css and the
// composer module), so this suite fails if the build moves or the plugin stops
// matching it:
//   .ST7X_W_body         { --dsh-composer-side-clearance:16px;
//                          --dsh-composer-card-max-width:calc(var(--dsh-chat-content-width) + 32px) }
//   .ST7X_W_embeddedBody { --dsh-composer-side-clearance:8px;
//                          --dsh-composer-card-max-width:min(calc(100% - 16px), 952px) }
//   .yhfFVG_root         { padding:0 var(--dsh-composer-side-clearance) 4px; align-items:center; display:flex }
//   .yhfFVG_card         { box-sizing:border-box; width:100%; max-width:var(--dsh-composer-card-max-width) }

/** The custom properties the conversation body defines for one shell variant. */
function composerVariables(variant) {
  if (variant === 'embedded') {
    return {
      '--dsh-composer-side-clearance': '8px',
      '--dsh-composer-card-max-width': 'min(calc(100% - 16px), 952px)',
    }
  }
  return {
    '--dsh-composer-side-clearance': '16px',
    '--dsh-chat-content-width': '768px',
    '--dsh-composer-card-max-width': 'calc(var(--dsh-chat-content-width) + 32px)',
  }
}

/** Split a comma-separated argument list at the top level of nested parentheses. */
function splitArguments(text) {
  const parts = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts
}

/** Split a calc() sum at its top-level plus and minus operators. */
function splitTerms(text) {
  const terms = []
  let depth = 0
  let current = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (depth === 0 && (char === '+' || char === '-') && index > 0 && /\s/.test(text[index - 1])) {
      terms.push(current)
      current = char
      continue
    }
    current += char
  }
  terms.push(current)
  return terms.filter((term) => term.trim() !== '')
}

/** Resolve the subset of CSS lengths the composer and the dock use. */
function resolveLength(expression, basis, variables = {}) {
  const text = String(expression).trim()
  const call = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(text)
  if (call !== null) {
    const name = call[1].toLowerCase()
    const args = splitArguments(call[2])
    if (name === 'var') {
      const variable = args[0].trim()
      if (Object.hasOwn(variables, variable)) return resolveLength(variables[variable], basis, variables)
      assert.ok(args.length > 1, variable + ' needs a fallback')
      return resolveLength(args.slice(1).join(','), basis, variables)
    }
    if (name === 'min') return Math.min(...args.map((arg) => resolveLength(arg, basis, variables)))
    if (name === 'max') return Math.max(...args.map((arg) => resolveLength(arg, basis, variables)))
    if (name === 'calc') {
      return splitTerms(args[0]).reduce((total, term, index) => {
        const sign = term.trim().startsWith('-') ? -1 : 1
        const value = resolveLength(term.replace(/^[+-]/, ''), basis, variables)
        return index === 0 ? sign * value : total + sign * value
      }, 0)
    }
    throw new Error('unsupported CSS function ' + name)
  }
  if (text.endsWith('%')) return (basis * Number.parseFloat(text)) / 100
  if (text.endsWith('px')) return Number.parseFloat(text)
  throw new Error('unsupported CSS length ' + text)
}

/** The width the composer card resolves to inside a container of containerWidth. */
function composerCardWidth(containerWidth, variant, variables) {
  const clearance = resolveLength(variables['--dsh-composer-side-clearance'], containerWidth, variables)
  const content = containerWidth - 2 * clearance
  const cardMax = resolveLength(variables['--dsh-composer-card-max-width'], content, variables)
  return Math.min(content, cardMax)
}

/** The width the note card resolves to from its own rendered inline styles. */
function dockCardWidth(wrapperStyle, cardStyle, containerWidth, variables) {
  const clearance = resolveLength(wrapperStyle.paddingInline, containerWidth, variables)
  const content = containerWidth - 2 * clearance
  const cardMax = resolveLength(cardStyle.maxWidth, content, variables)
  return Math.min(content, cardMax)
}

function notesBackend(notes) {
  return async (url) => {
    if (url.startsWith('api/dsh-double-take/notes')) return { status: 200, body: { ok: true, notes } }
    return { status: 200, body: { ok: true } }
  }
}

/** A backend that serves the active notes plus the bounded per-session history. */
function historyBackend(options = {}) {
  const notes = options.notes || []
  const history = options.history || []
  const historyCount = Number.isInteger(options.historyCount) ? options.historyCount : history.length
  return async (url) => {
    if (url.startsWith('api/dsh-double-take/history')) return { status: 200, body: { ok: true, history } }
    if (url.startsWith('api/dsh-double-take/notes')) return { status: 200, body: { ok: true, notes, historyCount } }
    return { status: 200, body: { ok: true } }
  }
}

async function mountNoteCard() {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'One important thing.', importance: 'high' }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  return { env, view }
}

test('the note card wrapper mirrors the composer root instead of a fixed column', async () => {
  const { view } = await mountNoteCard()
  const wrapper = view.output
  const card = findByType(wrapper, 'section')
  assert.equal(wrapper.type, 'div', 'the dock renders a wrapper')
  assert.ok(card, 'the note renders inside the wrapper')
  assert.equal(wrapper.props.style.boxSizing, 'border-box')
  assert.equal(wrapper.props.style.width, '100%', 'the wrapper fills the dock')
  assert.equal(wrapper.props.style.paddingInline, 'var(--dsh-composer-side-clearance, 16px)', 'the wrapper uses the composer side clearance')
  assert.equal(wrapper.props.style.alignItems, 'center', 'the column is centered like the composer root')
  assert.equal(card.props.style.boxSizing, 'border-box')
  assert.equal(card.props.style.width, '100%', 'the card fills the padded column')
  assert.equal(card.props.style.maxWidth, 'var(--dsh-composer-card-max-width, 952px)', 'the card caps at the composer card width')
  view.unmount()
})

test('the note card resolves to the exact composer card width at every breakpoint', async () => {
  const { view } = await mountNoteCard()
  const wrapperStyle = view.output.props.style
  const cardStyle = findByType(view.output, 'section').props.style
  for (const variant of ['composer', 'embedded']) {
    const variables = composerVariables(variant)
    for (const containerWidth of [560, 720, 900, 1200, 1600]) {
      assert.equal(
        dockCardWidth(wrapperStyle, cardStyle, containerWidth, variables),
        composerCardWidth(containerWidth, variant, variables),
        variant + ' shell at ' + containerWidth + 'px',
      )
    }
    assert.equal(
      resolveLength(wrapperStyle.paddingInline, 1000, variables),
      resolveLength(variables['--dsh-composer-side-clearance'], 1000, variables),
      variant + ' shell side clearance',
    )
  }
  view.unmount()
})

// --- Note source and human-controlled actions ----------------------------------

test('the note card renders every undismissed note oldest-first and dismisses only the clicked one', async () => {
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-new', note: 'Newer finding.', importance: 'high', createdAt: 200 },
      { id: 'n-old', note: 'Older finding.', importance: 'critical', createdAt: 100 },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  assert.equal(cards.length, 2, 'every undismissed note renders in the stack')
  assert.match(textOf(cards[0]), /Older finding\./, 'the oldest note renders first')
  assert.match(textOf(cards[1]), /Newer finding\./, 'the newest note sits nearest the composer')

  buttonByText(cards[0], 'Dismiss').props.onClick()
  const remaining = findAll(view.output, 'section')
  assert.equal(remaining.length, 1, 'Dismiss removes exactly one note')
  assert.match(textOf(remaining[0]), /Newer finding\./)

  const posts = env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss')
  assert.equal(posts.length, 1)
  assert.deepEqual(JSON.parse(posts[0].init.body), { sessionId: 's-1', noteId: 'n-old', action: 'dismissed' })
  view.unmount()
})

test('the note card renders a source row for valid and unsafe paths without linking the unsafe one', async () => {
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-1', note: 'With source.', importance: 'high', createdAt: 1, source: { path: 'src/a.js', line: 12 } },
      { id: 'n-2', note: 'No source.', importance: 'high', createdAt: 2 },
      { id: 'n-3', note: 'Unsafe source.', importance: 'high', createdAt: 3, source: { path: 'javascript:alert(1)' } },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  assert.equal(cards.length, 3)
  assert.match(textOf(cards[0]), /src\/a\.js:12/)
  assert.equal(textOf(cards[1]).includes('src/'), false, 'a note without a source renders no path')
  // D5: a stale or unsafe path stays visible as plain text and gets no link.
  assert.equal(findAll(cards[2], 'code').length, 1, 'an unsafe path renders as plain text')
  assert.equal(textOf(findAll(cards[2], 'code')[0]), 'javascript:alert(1)')
  view.unmount()
})

test('a source without a file-navigation service renders copyable text and no fake link', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'Fix it.', importance: 'high', createdAt: 1, source: { path: 'src/a.js', line: 12 } }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  assert.equal(buttonByText(view.output, 'Open file'), null, 'no navigation service means no link')
  const code = findAll(view.output, 'code')
  assert.equal(code.length, 1)
  assert.equal(textOf(code[0]), 'src/a.js:12')
  view.unmount()
})

test('Open file navigates through the sidebar resource API and never runs a command', async () => {
  const opened = []
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'Fix it.', importance: 'high', createdAt: 1, source: { path: 'src/a.js', line: 12 } }]),
    allowIntervals: true,
    sidebarRight: { openResource: (address, options) => opened.push({ address, options }) },
  })
  const dock = env.dockComponent()
  const face = dock.spec.inject('s-1')
  assert.equal(typeof face.onOpenFile, 'function', 'an available navigation service exposes the open action')
  const view = env.runtime.mount(dock.component, { ...face, inputActions: null, input: null })
  await flushAsync()

  const open = buttonByText(view.output, 'Open file')
  assert.ok(open, 'the source renders an Open file action')
  open.props.onClick()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].address, 'dsh-resource://file/session/s-1/src/a.js')
  assert.equal(opened[0].options.params.line, 12)
  view.unmount()
})

test('an unsafe source path renders as plain text and never becomes a resource URL', async () => {
  const opened = []
  const unsafe = [
    { path: 'src/../secret.txt' },
    { path: '../secret.txt' },
    { path: '/etc/passwd' },
    { path: 'C:\\repo\\a.ts' },
    { path: '\\\\server\\share\\a.ts' },
    { path: 'src/%2e%2e/secret.txt' },
  ]
  const notes = unsafe.map((source, index) => ({ id: 'n-' + index, note: 'Unsafe source.', importance: 'high', createdAt: index, source }))
  const env = await loadBundle({
    backend: notesBackend(notes),
    allowIntervals: true,
    sidebarRight: { openResource: (address) => opened.push(address) },
  })
  const dock = env.dockComponent()
  const face = dock.spec.inject('s-1')
  const view = env.runtime.mount(dock.component, { ...face, inputActions: null, input: null })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  assert.equal(cards.length, notes.length)
  for (const [index, card] of cards.entries()) {
    assert.equal(buttonByText(card, 'Open file'), null, 'an unsafe path never gets a link')
    const code = findAll(card, 'code')
    assert.equal(code.length, 1, 'the unsafe path stays visible as plain text')
    assert.equal(textOf(code[0]), unsafe[index].path)
  }
  assert.deepEqual(opened, [], 'no unsafe path reaches the navigation service')
  view.unmount()
})

test('the file-address seam fails closed for unsafe paths', async () => {
  const opened = []
  const env = await loadBundle({
    backend: notesBackend([]),
    allowIntervals: true,
    sidebarRight: { openResource: (address) => opened.push(address) },
  })
  const face = env.dockComponent().spec.inject('s-1')
  for (const path of ['../secret.js', 'src/../secret.js', '/etc/passwd', 'C:\\repo\\a.ts', '\\\\server\\share\\a.ts', 'src/%2e%2e/a.js']) {
    face.onOpenFile({ path })
  }
  assert.deepEqual(opened, [], 'an unsafe path never reaches the resource service')
  face.onOpenFile({ path: 'src/a.js', line: 4 })
  assert.deepEqual(opened, ['dsh-resource://file/session/s-1/src/a.js'])
})

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/
// Every control the card must never render: C0, DEL, C1, and bidi formatting.
const CONTROL_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

test('the card strips bidi controls from a hostile payload without corrupting natural RTL text', async () => {
  const hebrew = 'הסוכן מחק את הקובץ (בטעות).'
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-1', note: 'The file \u202Eis safe.', importance: 'high', createdAt: 1, action: 'Fix \u202Ethe path.', source: { path: 'src/\u202Ea.js' } },
      { id: 'n-2', note: hebrew, importance: 'high', createdAt: 2 },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  const hostileText = textOf(cards[0])
  assert.equal(BIDI_CONTROLS.test(hostileText), false, 'no bidi control reaches the card')
  assert.match(hostileText, /The file is safe\./)
  assert.equal(textOf(findAll(cards[0], 'code')[0]), 'src/a.js')
  assert.ok(textOf(cards[1]).includes(hebrew), 'natural Hebrew text is unchanged')
  view.unmount()
})

test('the card shows a bidi-hostile path as stripped plain text and never links it', async () => {
  const opened = []
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-rlo', note: 'RLO source.', importance: 'high', createdAt: 1, source: { path: 'src/\u202Efile.js' } },
      { id: 'n-lri', note: 'LRI source.', importance: 'high', createdAt: 2, source: { path: 'src/\u2066file.js' } },
      { id: 'n-he', note: 'Hebrew source.', importance: 'high', createdAt: 3, source: { path: 'src/\u05E7\u05D5\u05D1\u05E5.js', line: 4 } },
      { id: 'n-safe', note: 'Safe source.', importance: 'high', createdAt: 4, source: { path: 'src/plain.js' } },
    ]),
    allowIntervals: true,
    sidebarRight: { openResource: (address, options) => opened.push({ address, options }) },
  })
  const dock = env.dockComponent()
  const face = dock.spec.inject('s-1')
  const view = env.runtime.mount(dock.component, { ...face, inputActions: null, input: null })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  assert.equal(cards.length, 4)
  for (const card of cards.slice(0, 2)) {
    assert.equal(buttonByText(card, 'Open file'), null, 'a control-carrying path never gets a link')
    assert.equal(textOf(findAll(card, 'code')[0]), 'src/file.js', 'the stripped path stays visible as plain text')
    assert.equal(BIDI_CONTROLS.test(textOf(card)), false, 'the card carries no bidi control')
  }

  const hebrewOpen = buttonByText(cards[2], 'Open file')
  assert.ok(hebrewOpen, 'a natural Hebrew path still gets a link')
  hebrewOpen.props.onClick()
  assert.equal(opened[0].address, 'dsh-resource://file/session/s-1/src/%D7%A7%D7%95%D7%91%D7%A5.js')
  assert.equal(opened[0].options.params.line, 4)

  const safeOpen = buttonByText(cards[3], 'Open file')
  assert.ok(safeOpen, 'an ordinary path is unchanged')
  safeOpen.props.onClick()
  assert.equal(opened[1].address, 'dsh-resource://file/session/s-1/src/plain.js')
  assert.equal(opened[1].options, undefined)
  view.unmount()
})

test('the file-address seam fails closed for bidi-hostile paths but keeps safe RTL and ASCII paths', async () => {
  const opened = []
  const env = await loadBundle({
    backend: notesBackend([]),
    allowIntervals: true,
    sidebarRight: { openResource: (address) => opened.push(address) },
  })
  const face = env.dockComponent().spec.inject('s-1')
  for (const path of ['src/\u202Efile.js', 'src/\u2066file.js', 'src/\u202Efile.js']) {
    face.onOpenFile({ path, line: 2 })
  }
  assert.deepEqual(opened, [], 'a control-carrying path never reaches the resource service')

  face.onOpenFile({ path: 'src/\u05E7\u05D5\u05D1\u05E5.js' })
  assert.deepEqual(opened, ['dsh-resource://file/session/s-1/src/%D7%A7%D7%95%D7%91%D7%A5.js'], 'a natural Hebrew path still addresses normally')

  face.onOpenFile({ path: 'src/a.js', line: 4 })
  assert.deepEqual(opened, [
    'dsh-resource://file/session/s-1/src/%D7%A7%D7%95%D7%91%D7%A5.js',
    'dsh-resource://file/session/s-1/src/a.js',
  ], 'an ordinary safe path is unchanged')
})

test('Add to chat fails closed when the note carries bidi controls', async () => {
  const composer = createComposer('s-1')
  const hostile = {
    id: 'n-bidi',
    note: 'Note \u202Ehere.',
    importance: 'high',
    createdAt: 1,
    action: 'Fix \u202Eit.',
    source: { path: 'src/\u202Ea.js', line: 4 },
  }
  const { view } = await mountNotes([hostile], composer)
  assert.equal(BIDI_CONTROLS.test(textOf(view.output)), false, 'the card never renders a control')
  assert.equal(textOf(findAll(view.output, 'code')[0]), 'src/a.js', 'the card may still show the stripped path as plain text')
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, '', 'a control-carrying note never becomes a draft')
  assert.equal(composer.setDraftCalls, 0, 'setDraft is never called')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  view.unmount()
})

test('the card strips C0, DEL, and C1 controls from a stale payload and never links a hostile path', async () => {
  const hebrew = 'הסוכן מחק את הקובץ (בטעות).'
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-ctl', note: 'The file \u0007is safe.', importance: 'high', createdAt: 1, action: 'Fix \u009f it.', source: { path: 'src/\u0085a.js' } },
      { id: 'n-he', note: hebrew, importance: 'high', createdAt: 2 },
    ]),
    allowIntervals: true,
    sidebarRight: { openResource: () => {} },
  })
  const dock = env.dockComponent()
  const face = dock.spec.inject('s-1')
  const view = env.runtime.mount(dock.component, { ...face, inputActions: null, input: null })
  await flushAsync()

  const cards = findAll(view.output, 'section')
  assert.equal(cards.length, 2)
  const hostileText = textOf(cards[0])
  assert.equal(CONTROL_TEXT.test(hostileText), false, 'no C0, DEL, or C1 control reaches the card')
  assert.match(hostileText, /The file is safe\./)
  assert.equal(buttonByText(cards[0], 'Open file'), null, 'a control-carrying path never gets a link')
  assert.equal(textOf(findAll(cards[0], 'code')[0]), 'src/a.js', 'the stripped path stays visible as plain text')
  assert.ok(textOf(cards[1]).includes(hebrew), 'natural Hebrew text is unchanged')
  view.unmount()
})

test('Add to chat fails closed when the note carries a C1 control', async () => {
  const composer = createComposer('s-1', 'draft in progress')
  const { view } = await mountNotes([{ id: 'n-c1-note', note: 'Note \u0085here.', importance: 'high', createdAt: 1 }], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'draft in progress', 'the draft is untouched')
  assert.equal(composer.setDraftCalls, 0, 'setDraft is never called')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  view.unmount()
})

test('Add to chat fails closed when the action carries a C0 control', async () => {
  const composer = createComposer('s-1', 'keep me')
  const { view } = await mountNotes([{ id: 'n-c0-action', note: 'Safe note.', importance: 'high', createdAt: 1, action: 'Fix \u0007it.' }], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'keep me', 'the draft is untouched')
  assert.equal(composer.setDraftCalls, 0, 'setDraft is never called')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  view.unmount()
})

test('Add to chat fails closed when the source path carries a control', async () => {
  const composer = createComposer('s-1', 'keep me')
  const note = { id: 'n-ctl-path', note: 'Safe note.', importance: 'high', createdAt: 1, action: 'Fix src/a.js now.', source: { path: 'src/\u0085a.js' } }
  const { view } = await mountNotes([note], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'keep me', 'the draft is untouched')
  assert.equal(composer.setDraftCalls, 0, 'setDraft is never called')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  view.unmount()
})

test('the open history panel fails closed for a control-carrying entry', async () => {
  const composer = createComposer('s-1', 'keep me')
  const env = await loadBundle({
    backend: historyBackend({
      notes: [],
      history: [{ id: 'n-history-ctl', note: 'Note \u0085here.', importance: 'high', createdAt: 1, resolved: false, action: 'Fix \u0007it.' }],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, {
    sessionId: 's-1',
    inputActions: composer.inputActions,
    input: { draft: 'keep me' },
  })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()

  const group = findByAria(view.output, 'Notification history')
  assert.ok(group, 'the open history renders as one group')
  const addButtons = findAll(group, 'button').filter((button) => textOf(button).includes('Add to chat'))
  assert.equal(addButtons.length, 1, 'the single active entry offers Add to chat')
  addButtons[0].props.onClick()
  assert.equal(composer.draft, 'keep me', 'the draft is untouched')
  assert.equal(composer.setDraftCalls, 0, 'setDraft is never called')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss').length, 0, 'no dismiss POST is made for n-history-ctl')
  view.unmount()
})

test('the file-address seam fails closed for C0, DEL, and C1 paths', async () => {
  const opened = []
  const env = await loadBundle({
    backend: notesBackend([]),
    allowIntervals: true,
    sidebarRight: { openResource: (address) => opened.push(address) },
  })
  const face = env.dockComponent().spec.inject('s-1')
  for (const path of ['src/\u0000a.js', 'src/\u007fa.js', 'src/\u0085a.js']) {
    face.onOpenFile({ path })
  }
  assert.deepEqual(opened, [], 'a control-carrying path never reaches the resource service')

  face.onOpenFile({ path: 'src/קובץ.js' })
  assert.deepEqual(opened, ['dsh-resource://file/session/s-1/src/%D7%A7%D7%95%D7%91%D7%A5.js'], 'a natural Hebrew path still addresses normally')

  face.onOpenFile({ path: 'src/a.js', line: 4 })
  assert.deepEqual(opened, [
    'dsh-resource://file/session/s-1/src/%D7%A7%D7%95%D7%91%D7%A5.js',
    'dsh-resource://file/session/s-1/src/a.js',
  ], 'an ordinary safe path is unchanged')
})

// --- Add to chat: composer lifecycle -----------------------------------------
// The dock writes into the composer through the public InputActions face. This
// model mirrors the real surface closely enough to reproduce the v0.3.3 Enter
// gesture: setDraft is the canonical whole-draft programmatic write,
// captureInsertion/insertText is the deferred-insertion seam, submit is the
// editor's optimistic send. Focus follows the browser rule verified in
// Chromium: a mousedown that does not preventDefault moves focus to the button,
// and a later Enter activates whatever holds focus before the draft keymap.
const NOTE_WITH_SOURCE = { id: 'n-1', note: 'Guard the write.', importance: 'high', createdAt: 1, source: { path: 'src/store.js', line: 7 } }
const NOTE_DRAFT = 'Fix this reviewer finding: Guard the write.\nFile: src/store.js:7'

function createComposer(sessionId, initialDraft = '') {
  const composer = {
    sessionId,
    draft: initialDraft,
    sent: [],
    focused: null,
    deferredCalls: [],
    setDraftCalls: 0,
    inputActions: {
      setDraft(text) {
        composer.setDraftCalls += 1
        composer.draft = text
      },
      captureInsertion() {
        composer.deferredCalls.push('captureInsertion')
        return { start: composer.draft.length, end: composer.draft.length, draftRev: 1 }
      },
      insertText(text, span) {
        composer.deferredCalls.push('insertText')
        composer.draft = composer.draft.slice(0, span.start) + text + composer.draft.slice(span.end)
        return true
      },
      submit() {
        composer.sent.push(composer.draft)
        composer.draft = ''
      },
    },
  }
  return composer
}

/** Apply the browser's pointer/focus rule to one rendered control. */
function pressControl(label, control, composer) {
  let prevented = false
  if (typeof control.props.onMouseDown === 'function') {
    control.props.onMouseDown({ preventDefault() { prevented = true } })
  }
  if (!prevented) composer.focused = label
  control.props.onClick()
}

/** Enter activates the focused control; with focus in the draft it submits. */
function pressEnter(view, composer) {
  if (composer.focused !== null) {
    const focused = buttonByText(view.output, composer.focused)
    if (focused !== null) {
      focused.props.onClick()
      return
    }
  }
  composer.inputActions.submit()
}

async function mountAddToChat(composer) {
  const env = await loadBundle({ backend: notesBackend([NOTE_WITH_SOURCE]), allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, {
    sessionId: composer.sessionId,
    inputActions: composer.inputActions,
    input: { draft: composer.draft },
  })
  await flushAsync()
  return { env, view }
}

const NOTE_ACTION = {
  id: 'n-action',
  note: 'The loading state never clears because GET /session returns 400.',
  importance: 'high',
  createdAt: 1,
  action: 'Fix the /session route registration so GET/HEAD do not use a streaming request body, and add a regression test for the live bridge behavior.',
}
const NOTE_ACTION_DRAFT = 'Fix the /session route registration so GET/HEAD do not use a streaming request body, and add a regression test for the live bridge behavior.'

/** Mount the dock with an explicit note list and composer face. */
async function mountNotes(notes, composer) {
  const env = await loadBundle({ backend: notesBackend(notes), allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, {
    sessionId: composer.sessionId,
    inputActions: composer.inputActions,
    input: { draft: composer.draft },
  })
  await flushAsync()
  return { env, view }
}

test('Add to chat inserts the actionable repair instruction instead of the human note', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountNotes([NOTE_ACTION], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, NOTE_ACTION_DRAFT, 'the action is the draft, not the finding prose')
  assert.equal(composer.draft.includes(NOTE_ACTION.note), false, 'the notification text is never inserted')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')
  view.unmount()
})

test('Add to chat appends File only when the action does not already name the exact source path', async () => {
  const first = createComposer('s-1')
  const withSource = { ...NOTE_ACTION, source: { path: 'src/live-bridge.js', line: 12 } }
  const firstMount = await mountNotes([withSource], first)
  pressControl('Add to chat', buttonByText(firstMount.view.output, 'Add to chat'), first)
  assert.equal(first.draft, NOTE_ACTION_DRAFT + '\nFile: src/live-bridge.js:12')
  firstMount.view.unmount()

  const second = createComposer('s-2')
  const mentionsPath = {
    ...NOTE_ACTION,
    action: 'Fix src/live-bridge.js so the bridge does not time out.',
    source: { path: 'src/live-bridge.js', line: 12 },
  }
  const secondMount = await mountNotes([mentionsPath], second)
  pressControl('Add to chat', buttonByText(secondMount.view.output, 'Add to chat'), second)
  assert.equal(second.draft, 'Fix src/live-bridge.js so the bridge does not time out.', 'an action that already names the exact path gets no duplicate File line')
  secondMount.view.unmount()
})

test('Add to chat appends File when the action names only a longer path that contains the source path', async () => {
  const composer = createComposer('s-1')
  const note = {
    ...NOTE_ACTION,
    action: 'Fix src/a.js.map handling so the bridge does not time out.',
    source: { path: 'src/a.js', line: 4 },
  }
  const { view } = await mountNotes([note], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'Fix src/a.js.map handling so the bridge does not time out.\nFile: src/a.js:4', 'a longer token is not the exact source path')
  view.unmount()
})

test('Add to chat does not duplicate File when the action names the exact path with punctuation', async () => {
  const composer = createComposer('s-1')
  const note = { ...NOTE_ACTION, action: 'Fix `src/a.js` handling.', source: { path: 'src/a.js', line: 4 } }
  const { view } = await mountNotes([note], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'Fix `src/a.js` handling.', 'the exact path is already named')
  view.unmount()
})

test('a stale action card cannot write into the next session draft', async () => {
  const first = createComposer('s-1')
  const second = createComposer('s-2')
  const env = await loadBundle({ backend: notesBackend([NOTE_ACTION]), allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1', inputActions: first.inputActions, input: { draft: '' } })
  await flushAsync()
  const stale = buttonByText(view.output, 'Add to chat')
  assert.ok(stale, 'the previous session action card rendered')
  view.render({ sessionId: 's-2', inputActions: second.inputActions, input: { draft: '' } })
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the stale action card is dropped before the new poll resolves')
  stale.props.onClick()
  assert.equal(second.draft, '', 'the stale action card never writes into the next session draft')
  view.unmount()
})

test('a note without an action falls back to an imperative wrapper', async () => {
  const composer = createComposer('s-1')
  const legacy = { id: 'n-legacy', note: 'Guard the write.', importance: 'high', createdAt: 1, source: { path: 'src/store.js', line: 7 } }
  const { view } = await mountNotes([legacy], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'Fix this reviewer finding: Guard the write.\nFile: src/store.js:7')
  assert.equal(composer.draft.includes('Please address this reviewer finding:'), false, 'the old notification wrapper is gone')
  view.unmount()
})

test('Add to chat keeps an existing draft and separates the action with a blank line', async () => {
  const composer = createComposer('s-1', 'draft in progress')
  const { view } = await mountNotes([NOTE_ACTION], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, 'draft in progress\n\n' + NOTE_ACTION_DRAFT)
  assert.deepEqual(composer.sent, [])
  view.unmount()
})

test('Add to chat with an action resolves the note and removes the card', async () => {
  const composer = createComposer('s-1')
  const { env, view } = await mountNotes([NOTE_ACTION], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the resolved card leaves the stack immediately')
  const posts = env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss')
  assert.equal(posts.length, 1)
  assert.deepEqual(JSON.parse(posts[0].init.body), { sessionId: 's-1', noteId: 'n-action', action: 'added_to_chat' })
  view.unmount()
})

test('Add to chat then Enter submits the action draft once and never replays it', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountNotes([NOTE_ACTION], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  view.render({ sessionId: 's-1', inputActions: composer.inputActions, input: { draft: composer.draft } })
  pressEnter(view, composer)
  assert.notEqual(composer.draft, NOTE_ACTION_DRAFT + '\n\n' + NOTE_ACTION_DRAFT, 'Enter never replays the insertion')
  assert.deepEqual(composer.sent, [NOTE_ACTION_DRAFT], 'Enter submits the action once')
  assert.equal(composer.draft, '', 'the submitted draft is cleared')
  assert.deepEqual(composer.deferredCalls, [])
  view.unmount()
})

test('History keeps showing the human finding rather than the action', async () => {
  const env = await loadBundle({
    backend: historyBackend({
      notes: [],
      history: [{ ...NOTE_ACTION, resolved: true, resolution: 'added_to_chat', resolvedAt: 1 }],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()
  const text = textOf(view.output)
  assert.match(text, /The loading state never clears because GET \/session returns 400\./)
  assert.equal(text.includes('Fix the /session route registration'), false, 'the history keeps the finding and not the action')
  view.unmount()
})

test('one Add to chat click writes the finding into the draft exactly once and never sends', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, NOTE_DRAFT, 'one click inserts the finding once')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends the draft')
  assert.deepEqual(composer.deferredCalls, [], 'the deferred-insertion seam is not a programmatic draft write')
  view.unmount()
})

test('Add to chat then Enter submits the existing draft and does not replay the insertion', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  view.render({ sessionId: 's-1', inputActions: composer.inputActions, input: { draft: composer.draft } })
  assert.equal(composer.draft, NOTE_DRAFT)
  pressEnter(view, composer)
  assert.notEqual(composer.draft, `${NOTE_DRAFT}\n\n${NOTE_DRAFT}`, 'Enter must not replay the finding into the draft')
  assert.deepEqual(composer.sent, [NOTE_DRAFT], 'Enter submits the built draft exactly once')
  assert.equal(composer.draft, '', 'the submitted draft is cleared')
  assert.deepEqual(composer.deferredCalls, [])
  view.unmount()
})

test('Add to chat keeps an existing draft and separates the finding with a blank line', async () => {
  const composer = createComposer('s-1', 'draft in progress')
  const { view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, `draft in progress\n\n${NOTE_DRAFT}`)
  assert.deepEqual(composer.sent, [])
  view.unmount()
})

test('a second Add to chat click is impossible because the resolved card is gone', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  view.render({ sessionId: 's-1', inputActions: composer.inputActions, input: { draft: composer.draft } })
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the resolved card leaves the stack')
  assert.equal(composer.draft, NOTE_DRAFT, 'the finding is inserted exactly once')
  assert.deepEqual(composer.sent, [], 'no click sends')
  view.unmount()
})

test('a card from a previous session cannot write into the next session draft', async () => {
  const first = createComposer('s-1')
  const second = createComposer('s-2')
  const env = await loadBundle({ backend: notesBackend([NOTE_WITH_SOURCE]), allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1', inputActions: first.inputActions, input: { draft: '' } })
  await flushAsync()
  const stale = buttonByText(view.output, 'Add to chat')
  assert.ok(stale, 'the previous session card rendered')
  view.render({ sessionId: 's-2', inputActions: second.inputActions, input: { draft: '' } })
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the stale card is dropped before the new poll resolves')
  stale.props.onClick()
  assert.equal(second.draft, '', 'the stale card never writes into the next session draft')
  view.unmount()
})

test('Add to chat fails quietly when the composer action face is unavailable', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'Guard the write.', importance: 'high', createdAt: 1 }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  const button = buttonByText(view.output, 'Add to chat')
  assert.ok(button, 'the action is offered even when the composer cannot accept it')
  assert.doesNotThrow(() => button.props.onClick())
  view.unmount()
})

// --- Notification history -----------------------------------------------------

/** The history-fetch count for one environment. */
function historyFetchCount(env) {
  return env.calls.filter((call) => call.url.startsWith('api/dsh-double-take/history')).length
}

test('Add to chat resolves the note, removes the card immediately, and posts added_to_chat', async () => {
  const composer = createComposer('s-1')
  const { env, view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, NOTE_DRAFT, 'one click inserts the finding once')
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the resolved card leaves the stack immediately')
  assert.deepEqual(composer.sent, [], 'Add to chat never sends')

  const posts = env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss')
  assert.equal(posts.length, 1, 'one click posts exactly one resolve transition')
  assert.deepEqual(JSON.parse(posts[0].init.body), { sessionId: 's-1', noteId: 'n-1', action: 'added_to_chat' })
  view.unmount()
})

test('Add to chat then Enter submits the existing draft once and never replays the insertion', async () => {
  const composer = createComposer('s-1')
  const { view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the card is gone after the resolve')
  view.render({ sessionId: 's-1', inputActions: composer.inputActions, input: { draft: composer.draft } })
  pressEnter(view, composer)
  assert.notEqual(composer.draft, NOTE_DRAFT + '\n\n' + NOTE_DRAFT, 'Enter never replays the finding')
  assert.deepEqual(composer.sent, [NOTE_DRAFT], 'Enter submits the built draft exactly once')
  assert.equal(composer.draft, '', 'the submitted draft is cleared')
  assert.deepEqual(composer.deferredCalls, [])
  view.unmount()
})

test('Add to chat that cannot write the draft leaves the card active and never resolves', async () => {
  const env = await loadBundle({
    backend: notesBackend([NOTE_WITH_SOURCE]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1', inputActions: null, input: null })
  await flushAsync()

  const button = buttonByText(view.output, 'Add to chat')
  assert.ok(button, 'the action is offered even when the composer cannot accept it')
  button.props.onClick()
  assert.ok(buttonByText(view.output, 'Add to chat'), 'a failed draft write keeps the card active')
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss').length, 0, 'a failed draft write never resolves the note')
  view.unmount()
})

test('a resolved Add to chat card cannot be re-inserted or re-resolved', async () => {
  const composer = createComposer('s-1')
  const { env, view } = await mountAddToChat(composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  view.render({ sessionId: 's-1', inputActions: composer.inputActions, input: { draft: composer.draft } })
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'the resolved card never returns')
  assert.equal(composer.draft, NOTE_DRAFT, 'no second insertion happens')
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss').length, 1, 'exactly one resolve transition is posted')
  view.unmount()
})

test('History opens on demand, shows every state, and never polls while closed', async () => {
  const env = await loadBundle({
    backend: historyBackend({
      notes: [{ id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 1700000000000, source: { path: 'src/a.js', line: 4 } }],
      history: [
        { id: 'n-chat', note: 'Added finding.', importance: 'critical', createdAt: 1700000000000, resolved: true, resolution: 'added_to_chat', resolvedAt: 1700000001000, source: { path: 'src/b.js', line: 9 } },
        { id: 'n-done', note: 'Dismissed finding.', importance: 'high', createdAt: 1600000000000, resolved: true, resolution: 'dismissed', resolvedAt: 1600000001000 },
        { id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 1700000000000, resolved: false, source: { path: 'src/a.js', line: 4 } },
      ],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(historyFetchCount(env), 0, 'history is never fetched while closed')
  env.runIntervals()
  await flushAsync()
  assert.equal(historyFetchCount(env), 0, 'the note poll never fetches history')

  const open = buttonByText(view.output, 'History')
  assert.ok(open, 'the compact History action renders')
  open.props.onClick()
  await flushAsync()
  assert.equal(historyFetchCount(env), 1, 'opening history refreshes it exactly once')

  const text = textOf(view.output)
  assert.match(text, /State: Added to chat/)
  assert.match(text, /State: Dismissed/)
  assert.match(text, /State: Active/)
  assert.match(text, /Added finding\./)
  assert.match(text, /Dismissed finding\./)
  assert.match(text, /Active finding\./)
  assert.match(text, /2023-11-14 22:13 UTC/, 'the timestamp renders deterministically')
  assert.match(text, /src\/b\.js:9/, 'the source path renders with its line')

  buttonByText(view.output, 'Hide history').props.onClick()
  await flushAsync()
  env.runIntervals()
  await flushAsync()
  assert.equal(historyFetchCount(env), 1, 'a closed history never polls')
  view.unmount()
})

test('the open history panel stays inside the viewport so its Hide control remains reachable', async () => {
  const entries = []
  for (let index = 0; index < 24; index += 1) {
    entries.push({
      id: 'n-' + index,
      note: 'Finding ' + index + '.',
      importance: 'high',
      createdAt: 1700000000000 - index,
      resolved: true,
      resolution: 'thanks',
      resolvedAt: 1700000000000 - index,
    })
  }
  const env = await loadBundle({
    backend: historyBackend({ notes: [], history: entries }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()

  const group = findByAria(view.output, 'Notification history')
  assert.ok(group, 'the open history renders as one group')
  // The dock is the first child of a bottom-sticky composer seat: a list taller
  // than the scrollport pushes its own toggle out of reach, with no scroll
  // position that brings it back.
  assert.equal(group.props.style.maxHeight, 'min(45vh, 420px)', 'the list is capped to a fraction of the viewport')
  assert.equal(group.props.style.overflowY, 'auto', 'the capped list scrolls instead of stretching the seat')
  assert.equal(group.props.style.maxWidth, 'var(--dsh-composer-card-max-width, 952px)', 'the scroll box keeps the composer card width')
  assert.equal(findAll(group, 'button').filter((button) => textOf(button).includes('Hide history')).length, 0, 'the toggle sits outside the scrolling box')
  assert.ok(buttonByText(view.output, 'Hide history'), 'the toggle stays rendered above the list')
  assert.equal(findAll(group, 'section').length, 24, 'every entry stays inside the scroll box')
  view.unmount()
})

test('a resolved history entry is read-only and cannot be re-resolved', async () => {
  const env = await loadBundle({
    backend: historyBackend({
      notes: [],
      history: [
        { id: 'n-chat', note: 'Added finding.', importance: 'critical', createdAt: 10, resolved: true, resolution: 'added_to_chat', resolvedAt: 11 },
        { id: 'n-done', note: 'Dismissed finding.', importance: 'high', createdAt: 9, resolved: true, resolution: 'dismissed', resolvedAt: 10 },
      ],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  const open = buttonByText(view.output, 'History')
  assert.ok(open, 'history with no active note still offers the action')
  open.props.onClick()
  await flushAsync()

  assert.equal(buttonByText(view.output, 'Dismiss'), null, 'a resolved entry offers no Dismiss')
  assert.equal(buttonByText(view.output, 'Add to chat'), null, 'a resolved entry offers no Add to chat')
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss').length, 0, 'nothing can be re-resolved')
  view.unmount()
})

test('an active history entry keeps Add to chat while a resolved one stays read-only', async () => {
  const composer = createComposer('s-1')
  const env = await loadBundle({
    backend: historyBackend({
      notes: [],
      history: [
        { id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 10, resolved: false },
        { id: 'n-done', note: 'Dismissed finding.', importance: 'high', createdAt: 9, resolved: true, resolution: 'dismissed', resolvedAt: 10 },
      ],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1', inputActions: composer.inputActions, input: { draft: '' } })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()

  const addButtons = findAll(view.output, 'button').filter((button) => textOf(button).includes('Add to chat'))
  const dismissButtons = findAll(view.output, 'button').filter((button) => textOf(button).includes('Dismiss'))
  assert.equal(addButtons.length, 1, 'only the active entry offers Add to chat')
  assert.equal(dismissButtons.length, 1, 'only the active entry offers Dismiss')

  addButtons[0].props.onClick()
  assert.equal(composer.draft, 'Fix this reviewer finding: Active finding.', 'the history entry writes the draft once')
  const posts = env.calls.filter((call) => call.url === 'api/dsh-double-take/dismiss')
  assert.equal(posts.length, 1)
  assert.deepEqual(JSON.parse(posts[0].init.body), { sessionId: 's-1', noteId: 'n-active', action: 'added_to_chat' })
  view.unmount()
})

test('history refreshes after a resolve while it stays open', async () => {
  const composer = createComposer('s-1')
  const env = await loadBundle({
    backend: historyBackend({
      notes: [{ id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 10 }],
      history: [
        { id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 10, resolved: false },
        { id: 'n-old', note: 'Old finding.', importance: 'high', createdAt: 9, resolved: true, resolution: 'dismissed', resolvedAt: 10 },
      ],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1', inputActions: composer.inputActions, input: { draft: '' } })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()
  assert.equal(historyFetchCount(env), 1)

  buttonByText(view.output, 'Dismiss').props.onClick()
  await flushAsync()
  assert.equal(historyFetchCount(env), 2, 'a resolve refreshes the open history')
  view.unmount()
})

test('a stale history response for session A never populates session B', async () => {
  let releaseA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  const backend = async (url) => {
    if (url.startsWith('api/dsh-double-take/history')) {
      if (url.includes('sessionId=A')) {
        await gateA
        return { status: 200, body: { ok: true, history: [{ id: 'A:1', note: 'Alpha finding.', importance: 'high', createdAt: 1, resolved: false }] } }
      }
      return { status: 200, body: { ok: true, history: [{ id: 'B:1', note: 'Beta finding.', importance: 'high', createdAt: 2, resolved: false }] } }
    }
    if (url.startsWith('api/dsh-double-take/notes')) {
      const sessionId = new URL(url, 'http://localhost').searchParams.get('sessionId')
      return { status: 200, body: { ok: true, notes: [], historyCount: sessionId === 'A' ? 1 : 1 } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 'A' })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()

  view.render({ sessionId: 'B' })
  await flushAsync()
  assert.match(textOf(view.output), /Beta finding\./)

  releaseA()
  await flushAsync()
  assert.doesNotMatch(textOf(view.output), /Alpha finding\./, 'a stale history response never crosses sessions')
  view.unmount()
})

// --- Hidden empty state -----------------------------------------------------------

test('a session with no notes and no history renders no dock at all', async () => {
  const env = await loadBundle({ backend: notesBackend([]), allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  assert.equal(view.output, null, 'the empty dock renders nothing, not an empty banner')
  assert.equal(textOf(view.output), '', 'no empty-state text is left above the composer')
  assert.equal(findByAria(view.output, 'Double Take'), null, 'no empty-state label remains')
  assert.equal(findAll(view.output, 'section').length, 0, 'no empty card element occupies layout')
  for (const label of ['Add to chat', 'Dismiss', 'Knew it', 'Thanks', 'Explain']) {
    assert.equal(buttonByText(view.output, label), null, 'the empty session offers no ' + label + ' action')
  }
  view.unmount()
})

test('an empty session stays empty across an unmount and a fresh mount after a host restart', async () => {
  const first = await loadBundle({ backend: notesBackend([]), allowIntervals: true })
  const before = first.runtime.mount(first.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(before.output, null, 'no empty banner before a restart')
  before.unmount()

  // A host restart reloads the page: the bundle is fresh and holds no in-memory
  // note or history for the session, so the dock must stay hidden.
  const restarted = await loadBundle({ backend: notesBackend([]), allowIntervals: true })
  const after = restarted.runtime.mount(restarted.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(after.output, null, 'no empty banner after a restart')
  after.unmount()
})

test('a real note appears as soon as the poll reports one, with its heading and actions', async () => {
  let notes = []
  const backend = async (url) => {
    if (url.startsWith('api/dsh-double-take/notes')) return { status: 200, body: { ok: true, notes, historyCount: notes.length } }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(view.output, null, 'the dock is hidden while there is nothing to report')

  notes = [{ id: 'n-1', note: 'A real finding.', importance: 'high', createdAt: 1 }]
  env.runIntervals()
  await flushAsync()
  assert.match(textOf(view.output), /A real finding\./, 'the real note renders once it exists')
  assert.match(textOf(view.output), /Double Take/, 'the usual heading returns with the note')
  assert.doesNotMatch(textOf(view.output), /No notes yet/, 'no empty-state text comes back with the note')
  const card = findByAria(view.output, 'Double Take')
  assert.ok(card, 'the populated dock carries the note card')
  assert.equal(card.props.role, 'note', 'the populated dock is a finding card')
  assert.ok(buttonByText(view.output, 'Add to chat'), 'the note keeps its Add to chat action')
  assert.ok(buttonByText(view.output, 'Dismiss'), 'the note keeps its Dismiss action')
  view.unmount()
})

test('switching from a note session to an empty session hides the dock, and back', async () => {
  const backend = async (url) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      const sessionId = new URL(url, 'http://localhost').searchParams.get('sessionId')
      const notes = sessionId === 'A' ? [{ id: 'A:1', note: 'Alpha finding.', importance: 'high', createdAt: 1 }] : []
      return { status: 200, body: { ok: true, notes, historyCount: 0 } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 'A' })
  await flushAsync()
  assert.match(textOf(view.output), /Alpha finding\./)

  view.render({ sessionId: 'B' })
  assert.doesNotMatch(textOf(view.output), /Alpha finding\./, 'the stale note is dropped in the same frame')
  await flushAsync()
  assert.equal(view.output, null, 'an empty session renders no dock, not an empty banner')

  view.render({ sessionId: 'A' })
  await flushAsync()
  assert.match(textOf(view.output), /Alpha finding\./, 'the note returns for its own session')
  view.unmount()
})

// --- Reviewer strictness modes in the UI ---------------------------------------

test('the settings card renders the exact five reviewer modes with a mode helper line', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()

  const select = findByAria(view.output, 'Reviewer mode')
  assert.ok(select, 'the reviewer mode select renders')
  assert.deepEqual(Array.from(select.props.children, (option) => option.props.children), ['Relaxed', 'Balanced', 'Strict', 'Paranoid', 'Custom'])
  assert.deepEqual(Array.from(select.props.children, (option) => option.props.value), ['relaxed', 'balanced', 'strict', 'paranoid', 'custom'])
  assert.equal(select.props.value, 'balanced', 'the default mode is Balanced')
  assert.match(textOf(view.output), /Material overlooked problems/, 'the Balanced helper line renders')
  assert.ok(findByAria(view.output, 'Additional reviewer instructions'), 'the instructions field renders')

  select.props.onChange({ target: { value: 'paranoid' } })
  assert.match(textOf(view.output), /Aggressively searches hidden failure modes/, 'the helper line follows the mode')
  view.unmount()
})

test('Save posts the reviewer mode and the exact additional instructions', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()

  findByAria(view.output, 'Reviewer mode').props.onChange({ target: { value: 'custom' } })
  const text = '  Check tenant isolation.\nKeep exact bytes.  '
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: text } })
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()

  const post = env.calls.find((call) => call.init && call.init.method === 'POST')
  assert.ok(post, 'Save POSTs the config')
  const payload = JSON.parse(post.init.body)
  assert.equal(payload.reviewerMode, 'custom')
  assert.equal(payload.additionalInstructions, text)
  assert.equal(payload.mode, 'automatic')
  view.unmount()
})

test('the settings card populates the mode and instructions from the live config', async () => {
  const env = await loadBundle({
    backend: configBackend({ overrides: { config: { mode: 'automatic', reviewerMode: 'strict', additionalInstructions: 'live custom text', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 } } }),
  })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Reviewer mode').props.value, 'strict')
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'live custom text')
  view.unmount()
})

test('the session header offers Default plus the five modes and never posts global config', async () => {
  const state = sessionState()
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()

  const select = findByAria(view.output, 'Session reviewer mode')
  assert.ok(select, 'the session mode select renders')
  assert.deepEqual(Array.from(select.props.children, (option) => option.props.children), ['Default', 'Relaxed', 'Balanced', 'Strict', 'Paranoid', 'Custom'])
  assert.deepEqual(Array.from(select.props.children, (option) => option.props.value), ['', 'relaxed', 'balanced', 'strict', 'paranoid', 'custom'])
  assert.equal(select.props.value, '', 'Default is selected without a session override')

  findByAria(view.output, 'Session reviewer mode').props.onChange({ target: { value: 'paranoid' } })
  await flushAsync()
  assert.deepEqual(state.sessionPosts.at(-1), { action: 'set-mode', sessionId: 's-1', mode: 'paranoid' })
  assert.equal(
    env.calls.some((call) => call.url.startsWith('api/dsh-double-take/config') && call.init && call.init.method === 'POST'),
    false,
    'a session mode override never writes the global config route',
  )

  findByAria(view.output, 'Session reviewer mode').props.onChange({ target: { value: '' } })
  await flushAsync()
  assert.deepEqual(state.sessionPosts.at(-1), { action: 'reset-mode', sessionId: 's-1' })
  view.unmount()
})

test('the session header shows the effective mode and its source', async () => {
  const state = sessionState({ effectiveMode: 'paranoid', effectiveModeSource: 'session', sessionModeOverride: 'paranoid', globalMode: 'balanced' })
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /Mode: Paranoid/)
  assert.equal(findByAria(view.output, 'Session reviewer mode').props.value, 'paranoid')
  view.unmount()
})

test('the settings card shows the custom prompt only in Custom mode and posts it exactly', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Custom reviewer prompt'), null, 'hidden outside Custom mode')

  findByAria(view.output, 'Reviewer mode').props.onChange({ target: { value: 'custom' } })
  const field = findByAria(view.output, 'Custom reviewer prompt')
  assert.ok(field, 'shown in Custom mode')
  const text = '  Watch every write.\nKeep exact.  '
  field.props.onChange({ target: { value: text } })

  findByAria(view.output, 'Reviewer mode').props.onChange({ target: { value: 'strict' } })
  assert.equal(findByAria(view.output, 'Custom reviewer prompt'), null, 'hidden again')
  findByAria(view.output, 'Reviewer mode').props.onChange({ target: { value: 'custom' } })
  assert.equal(findByAria(view.output, 'Custom reviewer prompt').props.value, text, 'the saved value is restored')

  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  const post = env.calls.find((call) => call.init && call.init.method === 'POST')
  const payload = JSON.parse(post.init.body)
  assert.equal(payload.customReviewerPrompt, text)
  assert.equal(payload.reviewerMode, 'custom')
  view.unmount()
})

test('the settings card populates the saved custom prompt from the live config', async () => {
  const env = await loadBundle({
    backend: configBackend({ overrides: { config: { mode: 'automatic', reviewerMode: 'custom', customReviewerPrompt: 'saved custom text', additionalInstructions: 'overlay', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 } } }),
  })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Custom reviewer prompt').props.value, 'saved custom text')
  assert.equal(findByAria(view.output, 'Additional reviewer instructions').props.value, 'overlay')
  view.unmount()
})

test('the session header has no per-session custom prompt field and notes the global reuse', async () => {
  const state = sessionState({ effectiveMode: 'custom', effectiveModeSource: 'session', sessionModeOverride: 'custom', globalMode: 'balanced' })
  const env = await loadBundle({ backend: sessionBackend(state) })
  const view = env.runtime.mount(env.actionComponent().component, { sessionId: 's-1' })
  buttonByText(view.output, 'Reviewer').props.onClick()
  await flushAsync()
  assert.equal(findByAria(view.output, 'Custom reviewer prompt'), null, 'no per-session custom prompt field')
  assert.match(textOf(view.output), /Custom uses the global custom reviewer prompt/)
  view.unmount()
})

// --- Update settings and notification -----------------------------------------

const UPDATE_STATUS = {
  currentVersion: '0.3.8',
  latestVersion: '0.4.0',
  latestTag: 'v0.4.0',
  installSpec: 'github:PipaGs/dsh-double-take#v0.4.0',
  source: 'git-tags',
  updateAvailable: true,
  dismissed: false,
  dismissedVersion: '',
  autoCheckUpdates: true,
  updateBehavior: 'ask-before-update',
  automaticSupported: false,
  lastAutoCheckDate: '2026-06-15',
  lastCheckedAt: null,
  lastResult: null,
}

/**
 * A backend that serves the config GET (carrying the bounded update status) and
 * the update POST route. It records every update-route body so a test can prove
 * exactly which action the browser sent.
 */
function updateBackend(overrides = {}, options = {}) {
  const status = { ...UPDATE_STATUS, ...overrides }
  const posts = []
  async function backend(url, init = {}) {
    if (init.method === 'POST' && url === 'api/dsh-double-take/update') {
      const body = JSON.parse(init.body)
      posts.push(body)
      if (body.action === 'check') {
        return { status: 200, body: { ok: true, result: 'update-available', update: { ...status, lastResult: 'update-available' } } }
      }
      if (body.action === 'set-preferences') {
        if (typeof body.autoCheckUpdates === 'boolean') status.autoCheckUpdates = body.autoCheckUpdates
        if (typeof body.updateBehavior === 'string') status.updateBehavior = body.updateBehavior
        return { status: 200, body: { ok: true, action: 'set-preferences', update: { ...status } } }
      }
      if (body.action === 'dismiss') {
        status.dismissed = true
        status.dismissedVersion = body.version
        return { status: 200, body: { ok: true, action: 'dismiss', update: { ...status } } }
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        writable: options.writable !== false,
        config: { mode: 'automatic', reviewerMode: 'balanced', additionalInstructions: '', customReviewerPrompt: '', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 },
        catalog: { providers: [] },
        update: { ...status },
      },
    }
  }
  return { backend, posts, status }
}

function mountSettingsCard(env) {
  return env.runtime.mount(env.cardComponent().component, { connection: env.connection })
}

test('the update settings render the controls and versions from the single config read', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(env.calls.length, 1, 'update status comes with the config read, not a second request')
  assert.equal(findByAria(view.output, 'Check for updates automatically').props.checked, true)
  const behavior = findByAria(view.output, 'Update behavior')
  assert.equal(behavior.props.value, 'ask-before-update')
  // Array.from keeps the comparison in the test realm; the options array was
  // built inside the vm sandbox and carries that realm's prototype.
  assert.deepEqual(Array.from(behavior.props.children).map((option) => option.props.value), ['notify-only', 'ask-before-update', 'automatic'])
  assert.deepEqual(Array.from(behavior.props.children).map((option) => option.props.children), ['Notify only', 'Ask before update', 'Automatic'])
  assert.ok(buttonByText(view.output, 'Check for updates'), 'the manual check button renders')
  assert.match(textOf(view.output), /0\.3\.8/)
  assert.match(textOf(view.output), /v0\.4\.0/)
  view.unmount()
})

test('changing the automatic-check toggle persists the boolean through the update route', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  findByAria(view.output, 'Check for updates automatically').props.onChange({ target: { checked: false } })
  await flushAsync()
  assert.deepEqual(backend.posts, [{ action: 'set-preferences', autoCheckUpdates: false }])
  assert.equal(findByAria(view.output, 'Check for updates automatically').props.checked, false)
  view.unmount()
})

test('the behavior select persists each value and Automatic shows the exact unsupported helper', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  findByAria(view.output, 'Update behavior').props.onChange({ target: { value: 'notify-only' } })
  await flushAsync()
  assert.deepEqual(backend.posts.at(-1), { action: 'set-preferences', updateBehavior: 'notify-only' })
  findByAria(view.output, 'Update behavior').props.onChange({ target: { value: 'automatic' } })
  await flushAsync()
  assert.deepEqual(backend.posts.at(-1), { action: 'set-preferences', updateBehavior: 'automatic' })
  assert.match(textOf(view.output), /Automatic installation is not supported by this DSH version/)
  view.unmount()
})

test('the Check for updates button runs one manual check and shows deterministic feedback', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Check for updates').props.onClick()
  await flushAsync()
  assert.deepEqual(backend.posts, [{ action: 'check' }])
  assert.match(textOf(view.output), /Update available/)
  view.unmount()
})

test('the update card shows the exact pinned spec and the restart note, and installs nothing', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.match(textOf(view.output), /v0\.4\.0/)
  assert.match(textOf(view.output), /github:PipaGs\/dsh-double-take#v0\.4\.0/)
  assert.match(textOf(view.output), /Restart/)
  assert.ok(findByAria(view.output, 'Copy install spec'))
  assert.equal(typeof env.module.installBundle, 'undefined', 'the browser half exposes no install call')
  assert.equal(backend.posts.length, 0, 'rendering the notice mutates nothing')
  view.unmount()
})

test('the update card names the Git tag source and the exact target address', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.match(textOf(view.output), /Git tags/)
  assert.match(textOf(view.output), /target: github:PipaGs\/dsh-double-take#v0\.4\.0/)
  assert.equal(textOf(view.output).includes('Update check failed'), false)
  view.unmount()
})

test('dismissing a version hides its card while a newer release surfaces again', async () => {
  const backend = updateBackend()
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  findByAria(view.output, 'Dismiss update').props.onClick()
  await flushAsync()
  assert.deepEqual(backend.posts, [{ action: 'dismiss', version: 'v0.4.0' }])
  assert.equal(findByAria(view.output, 'Copy install spec'), null, 'the dismissed version stays hidden')
  view.unmount()

  const newer = updateBackend({ latestTag: 'v0.5.0', latestVersion: '0.5.0', installSpec: 'github:PipaGs/dsh-double-take#v0.5.0', dismissed: false, dismissedVersion: 'v0.4.0' })
  const env2 = await loadBundle({ backend: newer.backend })
  const view2 = mountSettingsCard(env2)
  await flushAsync()
  assert.ok(findByAria(view2.output, 'Copy install spec'), 'a newer release surfaces again')
  assert.match(textOf(view2.output), /v0\.5\.0/)
  view2.unmount()
})

test('without an update status the card still offers the conservative defaults and no notice', async () => {
  const env = await loadBundle({
    backend: async () => ({
      status: 200,
      body: { ok: true, writable: true, config: { mode: 'automatic', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 }, catalog: { providers: [] } },
    }),
  })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(findByAria(view.output, 'Check for updates automatically').props.checked, true)
  assert.equal(findByAria(view.output, 'Update behavior').props.value, 'ask-before-update')
  assert.equal(findByAria(view.output, 'Copy install spec'), null)
  view.unmount()
})

test('a read-only host disables the update controls too', async () => {
  const backend = updateBackend({}, { writable: false })
  const env = await loadBundle({ backend: backend.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(findByAria(view.output, 'Check for updates automatically').props.disabled, true)
  assert.equal(findByAria(view.output, 'Update behavior').props.disabled, true)
  assert.equal(buttonByText(view.output, 'Check for updates').props.disabled, true)
  view.unmount()
})

// --- v0.4.0 feedback and Explain ----------------------------------------------

test('the note card offers Knew it, Thanks, and Explain alongside the existing actions', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'One important thing.', importance: 'high', createdAt: 1 }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const card = findByType(view.output, 'section')
  for (const label of ['Add to chat', 'Dismiss', 'Knew it', 'Thanks', 'Explain']) {
    assert.ok(buttonByText(card, label), label + ' is present')
  }
  view.unmount()
})

test('Knew it and Thanks post their exact resolutions and remove the card', async () => {
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-1', note: 'First finding.', importance: 'high', createdAt: 1 },
      { id: 'n-2', note: 'Second finding.', importance: 'high', createdAt: 2 },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'Knew it').props.onClick()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 1, 'Knew it removes exactly its own card')
  buttonByText(view.output, 'Thanks').props.onClick()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 0, 'Thanks removes the last card')
  const posts = env.calls
    .filter((call) => call.url === 'api/dsh-double-take/dismiss')
    .map((call) => JSON.parse(call.init.body))
  assert.deepEqual(posts, [
    { sessionId: 's-1', noteId: 'n-1', action: 'knew_it' },
    { sessionId: 's-1', noteId: 'n-2', action: 'thanks' },
  ])
  view.unmount()
})

// --- v0.6.0 dismiss reason chips ----------------------------------------------

test('chips render only for sampled note ids and never block or undo the dismiss', async () => {
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-sample', note: 'Sampled finding.', importance: 'high', createdAt: 1 },
      { id: 'n-nosample', note: 'Unsampled finding.', importance: 'high', createdAt: 2 },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const posts = () => env.calls
    .filter((call) => call.url === 'api/dsh-double-take/dismiss')
    .map((call) => JSON.parse(call.init.body))

  let cards = findAll(view.output, 'section')
  assert.equal(cards.length, 2)
  assert.match(textOf(cards[0]), /Sampled finding\./, 'the sampled note renders oldest first')
  assert.match(textOf(cards[1]), /Unsampled finding\./)

  buttonByText(cards[1], 'Dismiss').props.onClick()
  assert.equal(findAll(view.output, 'section').length, 1, 'the non-sampled dismiss hides its note immediately')
  assert.equal(findByAria(view.output, 'Dismiss reason'), null, 'a non-sampled note shows no chip row')
  assert.equal(textOf(view.output).includes('Not relevant to this change'), false, 'no chip label renders for a non-sampled note')
  assert.deepEqual(posts(), [{ sessionId: 's-1', noteId: 'n-nosample', action: 'dismissed' }])
  assert.equal('reason' in posts()[0], false, 'the immediate dismiss posts no reason key')

  cards = findAll(view.output, 'section')
  assert.equal(cards.length, 1)
  buttonByText(cards[0], 'Dismiss').props.onClick()
  assert.equal(findAll(view.output, 'section').length, 0, 'the sampled note leaves the active stack before any chip click')
  const group = findByAria(view.output, 'Dismiss reason')
  assert.ok(group, 'the sampled note shows a chip row after its reason-free dismiss')
  const chips = findAll(group, 'button')
  assert.deepEqual(chips.map((chip) => textOf(chip)), [
    'Not relevant to this change',
    'Too long / too much detail',
    'Too minor to act on',
    'Points at the wrong place',
    'Something else',
  ])
  assert.deepEqual(posts(), [
    { sessionId: 's-1', noteId: 'n-nosample', action: 'dismissed' },
    { sessionId: 's-1', noteId: 'n-sample', action: 'dismissed' },
  ])

  buttonByText(group, 'Too long / too much detail').props.onClick()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 0, 'the chip annotation never undoes or reopens the dismiss')
  assert.deepEqual(posts(), [
    { sessionId: 's-1', noteId: 'n-nosample', action: 'dismissed' },
    { sessionId: 's-1', noteId: 'n-sample', action: 'dismissed' },
    { sessionId: 's-1', noteId: 'n-sample', action: 'dismissed', reason: 'too_verbose' },
  ])
  view.unmount()

  for (const action of ['knew_it', 'thanks', 'added_to_chat']) {
    const composer = createComposer('s-1')
    const other = await loadBundle({
      backend: notesBackend([{ id: 'n-sample', note: 'Sampled finding.', importance: 'high', createdAt: 1 }]),
      allowIntervals: true,
    })
    const otherView = other.runtime.mount(other.dockComponent().component, {
      sessionId: 's-1',
      inputActions: composer.inputActions,
      input: { draft: '' },
    })
    await flushAsync()
    if (action === 'knew_it') buttonByText(otherView.output, 'Knew it').props.onClick()
    else if (action === 'thanks') buttonByText(otherView.output, 'Thanks').props.onClick()
    else buttonByText(otherView.output, 'Add to chat').props.onClick()
    await flushAsync()
    assert.equal(findByAria(otherView.output, 'Dismiss reason'), null, action + ' resolutions never show dismiss chips')
    assert.equal(textOf(otherView.output).includes('Too long / too much detail'), false, action + ' resolution shows no reason labels')
    const actionPosts = other.calls
      .filter((call) => call.url === 'api/dsh-double-take/dismiss')
      .map((call) => JSON.parse(call.init.body))
    assert.deepEqual(actionPosts, [{ sessionId: 's-1', noteId: 'n-sample', action }])
    otherView.unmount()
  }
})

test('client chip labels and sampling parity with the host feedback module', async () => {
  const ids = [
    'n-sample',
    'n-nosample',
    'n-1',
    'n-2',
    'n-old',
    'n-new',
    ...Array.from({ length: 16 }, (_, index) => `s-1:n-${index}`),
  ]
  assert.ok(ids.some((id) => shouldSampleChips(id)), 'the parity sample covers a host-sampled id')
  assert.ok(ids.some((id) => !shouldSampleChips(id)), 'the parity sample covers a host-unsampled id')

  for (const id of ids) {
    const env = await loadBundle({
      backend: notesBackend([{ id, note: 'Parity finding.', importance: 'high', createdAt: 1 }]),
      allowIntervals: true,
    })
    const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
    await flushAsync()
    buttonByText(view.output, 'Dismiss').props.onClick()
    const group = findByAria(view.output, 'Dismiss reason')
    assert.equal(group !== null, shouldSampleChips(id), 'sampling for ' + id + ' matches host hash ' + hashNoteId(id))
    if (group !== null) {
      const expected = DISMISS_REASONS.map((reason) => DISMISS_REASON_LABELS[reason])
      assert.deepEqual(findAll(group, 'button').map((button) => textOf(button)), expected, 'chip labels match the host table for ' + id)
    }
    view.unmount()
  }

  const sampledId = ids.find((id) => shouldSampleChips(id))
  for (const reason of DISMISS_REASONS) {
    const env = await loadBundle({
      backend: notesBackend([{ id: sampledId, note: 'Parity finding.', importance: 'high', createdAt: 1 }]),
      allowIntervals: true,
    })
    const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
    await flushAsync()
    buttonByText(view.output, 'Dismiss').props.onClick()
    const group = findByAria(view.output, 'Dismiss reason')
    assert.ok(group, 'the sampled id renders the chip row')
    buttonByText(group, DISMISS_REASON_LABELS[reason]).props.onClick()
    await flushAsync()
    const posts = env.calls
      .filter((call) => call.url === 'api/dsh-double-take/dismiss')
      .map((call) => JSON.parse(call.init.body))
    assert.deepEqual(posts.at(-1), { sessionId: 's-1', noteId: sampledId, action: 'dismissed', reason }, 'the ' + reason + ' chip posts the host wire id')
    view.unmount()
  }
})

test('Explain is collapsed by default, expands inline, and reuses the cached text', async () => {
  const explainPosts = []
  const env = await loadBundle({
    backend: async (url, init = {}) => {
      if (url.startsWith('api/dsh-double-take/explain')) {
        explainPosts.push(JSON.parse(init.body))
        return { status: 200, body: { ok: true, cached: false, explanation: 'It matters because the cache is stale.' } }
      }
      if (url.startsWith('api/dsh-double-take/notes')) {
        return { status: 200, body: { ok: true, notes: [{ id: 'n-1', note: 'One important thing.', importance: 'high', createdAt: 1 }] } }
      }
      return { status: 200, body: { ok: true } }
    },
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Explanation'), null, 'collapsed by default')
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  assert.ok(findByAria(view.output, 'Explanation'), 'the explanation expands inline')
  assert.match(textOf(view.output), /cache is stale/)
  assert.deepEqual(explainPosts, [{ sessionId: 's-1', noteId: 'n-1' }])

  buttonByText(view.output, 'Hide explanation').props.onClick()
  await flushAsync()
  assert.equal(findByAria(view.output, 'Explanation'), null, 'it collapses again')
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /cache is stale/)
  assert.equal(explainPosts.length, 1, 'the cached explanation needs no second request')
  view.unmount()
})

test('a failed Explain shows a retry and never blocks the other card actions', async () => {
  let attempts = 0
  const env = await loadBundle({
    backend: async (url) => {
      if (url.startsWith('api/dsh-double-take/explain')) {
        attempts += 1
        if (attempts === 1) return { status: 200, body: { ok: false, error: 'failed' } }
        return { status: 200, body: { ok: true, cached: false, explanation: 'Second attempt worked.' } }
      }
      if (url.startsWith('api/dsh-double-take/notes')) {
        return { status: 200, body: { ok: true, notes: [{ id: 'n-1', note: 'One thing.', importance: 'high', createdAt: 1 }] } }
      }
      return { status: 200, body: { ok: true } }
    },
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /Could not load an explanation/)
  assert.ok(buttonByText(view.output, 'Dismiss'), 'the other actions stay available')
  findByAria(view.output, 'Retry explanation').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /Second attempt worked/)
  assert.equal(attempts, 2)
  view.unmount()
})

test('a note that already carries an explanation expands it without a request', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-1', note: 'One thing.', importance: 'high', createdAt: 1, explanation: 'Cached reasoning.' }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /Cached reasoning/)
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/explain').length, 0)
  view.unmount()
})

test('a note renders its delivery-time provenance line without a model call', async () => {
  const env = await loadBundle({
    backend: notesBackend([{
      id: 'n-1',
      note: 'One important thing.',
      importance: 'high',
      createdAt: 1,
      provenance: { mode: 'balanced', kind: 'defect', instructionsApplied: true, customPromptApplied: true },
    }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const provenance = findByAria(view.output, 'Provenance')
  assert.ok(provenance, 'the provenance line renders with the note')
  const text = textOf(provenance)
  assert.ok(text.includes('Balanced'), 'the line uses the capitalized mode label')
  assert.ok(text.includes('defect'), 'the line names the finding kind')
  assert.ok(text.includes('custom instructions applied'))
  assert.ok(text.includes('custom prompt applied'))
  assert.equal(text.includes('balanced'), false, 'the line never shows the raw mode id')
  assert.equal(env.calls.filter((call) => call.url === 'api/dsh-double-take/explain').length, 0)
  view.unmount()
})

test('a legacy note without provenance renders no provenance line and stays usable', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-legacy', note: 'Legacy finding.', importance: 'high', createdAt: 1 }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Provenance'), null, 'no snapshot renders no provenance line')
  assert.match(textOf(view.output), /Legacy finding/)
  assert.ok(buttonByText(view.output, 'Dismiss'), 'the legacy note stays actionable')
  view.unmount()
})

test('a malformed provenance snapshot renders nothing and never crashes', async () => {
  const env = await loadBundle({
    backend: notesBackend([{
      id: 'n-bad',
      note: 'Still usable.',
      importance: 'high',
      createdAt: 1,
      provenance: { mode: 'not-a-mode', kind: 42, instructionsApplied: 'yes' },
    }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(findByAria(view.output, 'Provenance'), null)
  assert.match(textOf(view.output), /Still usable/)
  assert.ok(buttonByText(view.output, 'Dismiss'))
  view.unmount()
})

test('History renders every resolution state distinctly and shows a bounded explanation', async () => {
  const env = await loadBundle({
    backend: historyBackend({
      notes: [{ id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 5 }],
      historyCount: 5,
      history: [
        { id: 'n-active', note: 'Active finding.', importance: 'high', createdAt: 5, resolved: false },
        { id: 'n-dismissed', note: 'Dismissed finding.', importance: 'high', createdAt: 4, resolved: true, resolution: 'dismissed' },
        { id: 'n-added', note: 'Added finding.', importance: 'high', createdAt: 3, resolved: true, resolution: 'added_to_chat' },
        { id: 'n-knew', note: 'Known finding.', importance: 'high', createdAt: 2, resolved: true, resolution: 'knew_it', explanation: 'Why it matters.' },
        { id: 'n-thanks', note: 'Thanked finding.', importance: 'high', createdAt: 1, resolved: true, resolution: 'thanks' },
      ],
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()
  const entries = findAll(view.output, 'section').filter((node) => node.props && node.props.role === 'history-entry')
  assert.equal(entries.length, 5)
  assert.deepEqual(entries.map((entry) => entry.props['data-state']).sort(), ['active', 'added_to_chat', 'dismissed', 'knew_it', 'thanks'])
  const rendered = textOf(view.output)
  for (const label of ['State: Active', 'State: Dismissed', 'State: Added to chat', 'State: Knew it', 'State: Thanks']) {
    assert.ok(rendered.includes(label), label + ' is rendered distinctly')
  }
  assert.match(rendered, /Why it matters\./)
  view.unmount()
})

test('the settings card renders and posts the hourly reviewer-call budget', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  const field = findByAria(view.output, 'Max reviewer calls per hour')
  assert.ok(field, 'the budget field renders')
  assert.equal(field.props.value, '8', 'the conservative host default is shown')
  field.props.onChange({ target: { value: '24' } })
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  const post = env.calls.find((call) => call.init && call.init.method === 'POST')
  assert.equal(JSON.parse(post.init.body).maxReviewerCallsPerHour, 24)
  view.unmount()
})

// --- Authenticated self-check diagnostics --------------------------------------

const SELF_CHECK = {
  ok: true,
  authTransport: 'host-authenticated-connection',
  healthy: true,
  configured: true,
  pluginVersion: '0.4.1',
  runtimeVersion: '0.4.1',
  installedVersion: '0.4.1',
  runtimeStatus: 'idle',
  reviewerMode: 'balanced',
  routes: [
    { name: 'notes', methods: ['GET', 'HEAD'], registered: true },
    { name: 'self-check', methods: ['GET', 'HEAD'], registered: true },
  ],
  capabilities: { feedback: true, explain: true, evidence: true, episodeTrigger: true, adaptiveBudget: true, updateChecker: true },
  update: { currentVersion: '0.4.1', latestTag: 'v0.4.1' },
}

function findByState(node, state) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    if (entry.props && entry.props['data-state'] === state) found = entry
  })
  return found
}

/** Serves the config GET and the authenticated self-check GET. */
function selfCheckBackend(selfCheck, options = {}) {
  const calls = []
  async function backend(url, init = {}) {
    calls.push({ url, init })
    if (url === 'api/dsh-double-take/self-check') {
      if (options.fail === true) return { status: 500, body: { ok: false, error: 'internal' } }
      return { status: 200, body: selfCheck }
    }
    return {
      status: 200,
      body: {
        ok: true,
        writable: true,
        config: { mode: 'automatic', reviewerMode: 'balanced', additionalInstructions: '', customReviewerPrompt: '', minDeltaChars: 1200, cooldownTurns: 3, maxContextMessages: 12, maxTokens: 768 },
        catalog: { providers: [] },
        update: null,
      },
    }
  }
  return { backend, calls }
}

test('the settings card offers a Diagnostics control that runs the self-check on demand', async () => {
  const harness = selfCheckBackend(SELF_CHECK)
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.match(textOf(view.output), /Diagnostics/)
  const button = buttonByText(view.output, 'Run self-check')
  assert.ok(button, 'the Run self-check control renders')
  assert.equal(findByState(view.output, 'healthy'), null, 'no result is shown before the run')
  button.props.onClick()
  view.unmount()
})

test('Run self-check calls the document-relative route through the authenticated session, never a token', async () => {
  const harness = selfCheckBackend(SELF_CHECK)
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Run self-check').props.onClick()
  await flushAsync()
  const call = harness.calls.find((entry) => entry.url === 'api/dsh-double-take/self-check')
  assert.ok(call, 'the self-check request targets the plugin route')
  assert.equal(call.init.method, undefined, 'the self-check is a GET')
  assert.equal(call.init.cache, 'no-store')
  assert.equal(call.init.credentials, undefined, 'the browser session credentials are never overridden')
  assert.equal(call.init.headers, undefined, 'the browser half attaches no auth header itself')
  assert.match(textOf(view.output), /Healthy/)
  assert.match(textOf(view.output), /0\.4\.1/)
  assert.match(textOf(view.output), /feedback/)
  assert.match(textOf(view.output), /explain/)
  view.unmount()
})

test('the self-check shows checking, then a bounded failure state', async () => {
  const harness = selfCheckBackend(SELF_CHECK, { fail: true })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Run self-check').props.onClick()
  assert.notEqual(findByState(view.output, 'checking'), null, 'the checking state renders immediately')
  await flushAsync()
  assert.match(textOf(view.output), /Self-check failed/)
  assert.notEqual(findByState(view.output, 'failed'), null, 'the failed state renders distinctly')
  view.unmount()
})

test('a running version that differs from the installed package shows Restart required', async () => {
  const harness = selfCheckBackend({ ...SELF_CHECK, installedVersion: '0.4.2' })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Run self-check').props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /Restart required/)
  assert.notEqual(findByState(view.output, 'restart-required'), null)
  view.unmount()
})

test('a not-healthy payload is never shown as Healthy and names why', async () => {
  const harness = selfCheckBackend({ ...SELF_CHECK, healthy: false, configured: false, routes: [{ name: 'explain', methods: ['POST'], registered: false }] })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Run self-check').props.onClick()
  await flushAsync()
  assert.equal(textOf(view.output).includes('Healthy - running'), false)
  assert.notEqual(findByState(view.output, 'unhealthy'), null, 'the not-healthy state renders distinctly')
  assert.match(textOf(view.output), /not configured/)
  assert.match(textOf(view.output), /unregistered routes: explain/)
  view.unmount()
})

test('an unavailable installed version is not guessed into a restart notice', async () => {
  const harness = selfCheckBackend({ ...SELF_CHECK, installedVersion: null })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  buttonByText(view.output, 'Run self-check').props.onClick()
  await flushAsync()
  assert.equal(textOf(view.output).includes('Restart required'), false)
  view.unmount()
})

// --- RTL human text and the deliberate plain-text fallback --------------------
// The card and history text carry dir="auto" so a human RTL note starts at the
// correct edge. The composer draft deliberately stays plain text: invisible bidi
// isolates would be submitted to the primary agent on Enter, and the host
// composer rendering is outside this repository.

const HEBREW_NOTE = 'הקובץ lib/runtime.js:42 לא נטען כי הבקשה נכשלה.'
const HEBREW_EXPLANATION = 'הבקשה נכשלה לפני שהקובץ נטען, ולכן המסך נשאר ריק.'
const ARABIC_NOTE = 'الملف lib/runtime.js:42 لم يتم تحميله لأن الطلب فشل.'
const ARABIC_EXPLANATION = 'فشل الطلب قبل تحميل الملف، لذلك بقيت الشاشة فارغة.'

/** The first div whose exact rendered text equals one human string. */
function findByExactText(node, text) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object') return
    if (entry.type !== 'div') return
    if (textOf(entry) === text) found = entry
  })
  return found
}

test('a Hebrew human note and its explanation declare their own base direction', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-he', note: HEBREW_NOTE, importance: 'high', createdAt: 1, explanation: HEBREW_EXPLANATION }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const note = findByExactText(view.output, HEBREW_NOTE)
  assert.ok(note, 'the Hebrew note renders in its own text element')
  assert.equal(note.props.dir, 'auto', 'the human note declares dir=auto')
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  const explanation = findByAria(view.output, 'Explanation')
  assert.ok(explanation, 'the cached Hebrew explanation renders inline')
  assert.equal(explanation.props.dir, 'auto', 'the explanation declares dir=auto')
  view.unmount()
})

test('an Arabic human note and its explanation declare their own base direction', async () => {
  const env = await loadBundle({
    backend: notesBackend([{ id: 'n-ar', note: ARABIC_NOTE, importance: 'high', createdAt: 1, explanation: ARABIC_EXPLANATION }]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const note = findByExactText(view.output, ARABIC_NOTE)
  assert.ok(note, 'the Arabic note renders in its own text element')
  assert.equal(note.props.dir, 'auto', 'the human note declares dir=auto')
  buttonByText(view.output, 'Explain').props.onClick()
  await flushAsync()
  const explanation = findByAria(view.output, 'Explanation')
  assert.ok(explanation, 'the cached Arabic explanation renders inline')
  assert.equal(explanation.props.dir, 'auto', 'the explanation declares dir=auto')
  view.unmount()
})

test('an explanation strips bidi controls and keeps natural RTL text intact', async () => {
  const env = await loadBundle({
    backend: notesBackend([
      { id: 'n-1', note: 'One thing.', importance: 'high', createdAt: 1, explanation: 'The cache \u202Estays stale.' },
      { id: 'n-2', note: HEBREW_NOTE, importance: 'high', createdAt: 2, explanation: HEBREW_EXPLANATION },
    ]),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()

  buttonByText(findAll(view.output, 'section')[0], 'Explain').props.onClick()
  await flushAsync()
  const hostileText = textOf(findAll(view.output, 'section')[0])
  assert.equal(BIDI_CONTROLS.test(hostileText), false, 'no bidi control reaches the explanation')
  assert.match(hostileText, /The cache stays stale\./)

  buttonByText(findAll(view.output, 'section')[1], 'Explain').props.onClick()
  await flushAsync()
  assert.ok(textOf(findAll(view.output, 'section')[1]).includes(HEBREW_EXPLANATION), 'natural Hebrew explanation text is unchanged')
  view.unmount()
})

test('a Hebrew history entry declares its own base direction', async () => {
  const entry = { id: 'n-he', note: HEBREW_NOTE, importance: 'high', createdAt: 1, resolved: true, resolution: 'thanks', explanation: HEBREW_EXPLANATION }
  const env = await loadBundle({
    backend: historyBackend({ notes: [], history: [entry] }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  buttonByText(view.output, 'History').props.onClick()
  await flushAsync()
  const note = findByExactText(view.output, HEBREW_NOTE)
  assert.ok(note, 'the history note renders in its own text element')
  assert.equal(note.props.dir, 'auto', 'the history note declares dir=auto')
  const explanation = findByAria(view.output, 'Explanation')
  assert.ok(explanation, 'the history explanation renders in its own text element')
  assert.equal(explanation.props.dir, 'auto', 'the history explanation declares dir=auto')
  view.unmount()
})

test('an actionless RTL note keeps the deliberate plain-text fallback draft', async () => {
  for (const entry of [
    { sessionId: 's-he', note: HEBREW_NOTE },
    { sessionId: 's-ar', note: ARABIC_NOTE },
  ]) {
    const composer = createComposer(entry.sessionId)
    const actionless = { id: entry.sessionId, note: entry.note, importance: 'high', createdAt: 1 }
    const { view } = await mountNotes([actionless], composer)
    pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
    assert.equal(composer.draft, 'Fix this reviewer finding: ' + entry.note, 'the fallback wrapper stays byte-identical')
    assert.equal(/[\u2068\u2069]/.test(composer.draft), false, 'the draft carries no bidi isolate controls')
    assert.deepEqual(composer.sent, [], 'Add to chat never sends')
    view.unmount()
  }
})

test('an action-carrying RTL note still inserts exactly its action', async () => {
  const composer = createComposer('s-he-action')
  const note = { id: 'n-he-action', note: HEBREW_NOTE, importance: 'high', createdAt: 1, action: NOTE_ACTION.action }
  const { view } = await mountNotes([note], composer)
  pressControl('Add to chat', buttonByText(view.output, 'Add to chat'), composer)
  assert.equal(composer.draft, NOTE_ACTION.action, 'the action is the whole draft')
  assert.equal(/[\u2068\u2069]/.test(composer.draft), false, 'the action carries no bidi isolate controls')
  assert.equal(composer.draft.includes(HEBREW_NOTE), false, 'the human note is never inserted')
  assert.deepEqual(composer.sent, [])
  view.unmount()
})

test('the human-only card actions never write or send a composer draft', async () => {
  const note = { id: 'n-human', note: 'One important thing.', importance: 'high', createdAt: 1, explanation: 'Cached reasoning.' }
  for (const label of ['Knew it', 'Thanks', 'Explain', 'Dismiss']) {
    const composer = createComposer('s-1')
    const { view } = await mountNotes([note], composer)
    pressControl(label, buttonByText(view.output, label), composer)
    await flushAsync()
    assert.equal(composer.draft, '', label + ' must not write a composer draft')
    assert.deepEqual(composer.sent, [], label + ' must not send')
    view.unmount()
  }
})

// --- Rule proposal card -------------------------------------------------------

const RULE_SENTENCE = 'Keep each note to one or two short sentences; omit background detail.'

/** A backend that serves a polled rule proposal and the full config snapshot. */
function ruleBackend(options = {}) {
  const config = {
    mode: 'automatic',
    reviewerMode: 'balanced',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 1200,
    cooldownTurns: 3,
    maxContextMessages: 12,
    maxTokens: 768,
    maxReviewerCallsPerHour: 8,
    criticalOnly: false,
    ...(options.config || {}),
  }
  return async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      const body = { ok: true, notes: options.notes || [], historyCount: 0 }
      if ('ruleProposal' in options) body.ruleProposal = options.ruleProposal
      return { status: 200, body }
    }
    if (url.startsWith('api/dsh-double-take/config')) {
      if (init.method === 'POST') return { status: 200, body: { ok: true, config } }
      return { status: 200, body: { ok: true, writable: true, config } }
    }
    return { status: 200, body: { ok: true } }
  }
}

test('the rule proposal card renders the exact sentence for every closed reason and offers both human actions', async () => {
  for (const [reasonId, sentence] of Object.entries(RULE_SENTENCES)) {
    const env = await loadBundle({
      backend: ruleBackend({ ruleProposal: { reasonId, sentence } }),
      allowIntervals: true,
    })
    const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-rule' })
    await flushAsync()
    assert.ok(view.output, 'a proposal renders even without notes or history')
    assert.ok(textOf(view.output).includes(sentence), 'the card shows the exact host sentence for ' + reasonId)
    assert.ok(buttonByText(view.output, 'Add to instructions'), 'the card offers Add to instructions')
    assert.ok(buttonByText(view.output, 'Not now'), 'the card offers Not now')
    view.unmount()
  }
  assert.deepEqual(RULE_SENTENCES.too_verbose, RULE_SENTENCE)
})

test('an invalid or mismatched rule proposal renders no card and writes nothing', async () => {
  const invalid = [
    undefined,
    null,
    { reasonId: 'other', sentence: RULE_SENTENCE },
    { reasonId: 'toString', sentence: RULE_SENTENCE },
    { reasonId: 'too_verbose', sentence: 'A sentence the host never authored.' },
    { reasonId: 'too_verbose' },
    { sentence: RULE_SENTENCE },
  ]
  for (const ruleProposal of invalid) {
    const env = await loadBundle({
      backend: ruleBackend(ruleProposal === undefined ? {} : { ruleProposal }),
      allowIntervals: true,
    })
    const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-rule' })
    await flushAsync()
    assert.equal(view.output, null, 'an invalid proposal leaves no dock trace: ' + JSON.stringify(ruleProposal))
    assert.equal(env.calls.filter((call) => call.init.method === 'POST').length, 0)
    view.unmount()
  }
})

test('the Add action is disabled and shows the 2000-character limit when the sentence cannot fit', async () => {
  const env = await loadBundle({
    backend: ruleBackend({
      ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE },
      config: { additionalInstructions: 'x'.repeat(2000) },
    }),
    allowIntervals: true,
  })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-rule' })
  await flushAsync(5)
  const add = buttonByText(view.output, 'Add to instructions')
  assert.ok(add)
  assert.equal(add.props.disabled, true, 'overflowing Add is disabled')
  assert.ok(textOf(view.output).includes('2000'), 'the card states the 2000-character limit')
  add.props.onClick()
  await flushAsync(3)
  assert.equal(env.calls.filter((call) => call.init.method === 'POST').length, 0, 'overflow never posts a config write')
  view.unmount()
})

test('Add becomes enabled when settings shrink instructions while the dock stays mounted', async () => {
  let instructions = 'x'.repeat(2000)
  let revision = 4
  const posts = []
  const backend = async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      return { status: 200, body: { ok: true, notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } } }
    }
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      const posted = JSON.parse(init.body)
      posts.push(posted)
      if (posted.expectedRevision !== revision) return { status: 409, body: { ok: false, error: 'stale-config' } }
      revision += 1
      return { status: 200, body: { ok: true, config: { additionalInstructions: posted.patch.additionalInstructions }, revision } }
    }
    if (url === 'api/dsh-double-take/config') {
      return { status: 200, body: { ok: true, writable: true, config: { additionalInstructions: instructions }, revision } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-rule' })
  await flushAsync(5)
  assert.equal(buttonByText(view.output, 'Add to instructions').props.disabled, true, 'the full field starts over limit')
  assert.ok(textOf(view.output).includes('2000-character instruction limit'), 'the card explains the initial over-limit state')

  instructions = 'Short enough.'
  env.fireConfigChanged()
  await flushAsync(5)
  assert.equal(buttonByText(view.output, 'Add to instructions').props.disabled, false, 'the event recheck enables Add after a shrink')
  assert.equal(textOf(view.output).includes('2000-character instruction limit'), false, 'the over-limit warning clears after a shrink')

  instructions = 'Fresh shorter base.'
  buttonByText(view.output, 'Add to instructions').props.onClick()
  await flushAsync(5)
  assert.equal(posts.length, 1, 'Add posts one narrow patch')
  assert.deepEqual(posts[0], {
    patch: { additionalInstructions: 'Fresh shorter base. ' + RULE_SENTENCE },
    expectedRevision: 4,
  }, 'Add re-reads the fresh shorter instructions before posting')

  view.unmount()
  const callsBeforeEvent = env.calls.length
  env.fireConfigChanged()
  await flushAsync()
  assert.equal(env.calls.length, callsBeforeEvent, 'unmount removes the config-changed listener')
})

test('Add becomes disabled when settings grow instructions while the dock stays mounted', async () => {
  let instructions = 'Short enough.'
  const backend = async (url) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      return { status: 200, body: { ok: true, notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } } }
    }
    if (url === 'api/dsh-double-take/config') {
      return { status: 200, body: { ok: true, writable: true, config: { additionalInstructions: instructions } } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-rule' })
  await flushAsync(5)
  assert.equal(buttonByText(view.output, 'Add to instructions').props.disabled, false, 'a short field leaves Add enabled')
  assert.equal(textOf(view.output).includes('2000-character instruction limit'), false, 'no warning while the field is short')

  instructions = 'x'.repeat(2000)
  env.fireConfigChanged()
  await flushAsync(5)
  assert.equal(buttonByText(view.output, 'Add to instructions').props.disabled, true, 'the event recheck disables Add after growth')
  assert.ok(textOf(view.output).includes('2000-character instruction limit'), 'the over-limit warning returns after growth')
  view.unmount()
})

test('a settings Save announces config changed only after the save succeeds', async () => {
  let attempts = 0
  const backend = async (url, init = {}) => {
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      attempts += 1
      if (attempts === 1) return { status: 409, body: { ok: false, error: 'stale-config' } }
      return { status: 200, body: { ok: true, config: { ...CONFIG.config, additionalInstructions: 'Short.' } } }
    }
    if (url === 'api/dsh-double-take/config') {
      return { status: 200, body: { ok: true, writable: true, config: { ...CONFIG.config, additionalInstructions: 'x'.repeat(2000) } } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  let events = 0
  env.window.addEventListener(CONFIG_CHANGED_EVENT, () => { events += 1 })
  findByAria(view.output, 'Additional reviewer instructions').props.onChange({ target: { value: 'Short.' } })
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(events, 0, 'a failed save does not announce config changed')
  buttonByText(view.output, 'Save').props.onClick()
  await flushAsync()
  assert.equal(events, 1, 'a successful save announces config changed once')
  view.unmount()
})

// --- Critical-only filter ---------------------------------------------------

test('the critical-only toggle hides non-critical cards, shows the honest hidden count, and writes through targeted patches', async () => {
  const config = {
    mode: 'pinned',
    provider: 'alpha',
    model: 'a-model',
    reviewerMode: 'strict',
    additionalInstructions: 'Keep this.',
    customReviewerPrompt: 'Custom prompt.',
    minDeltaChars: 1300,
    cooldownTurns: 6,
    maxContextMessages: 9,
    maxTokens: 700,
    maxReviewerCallsPerHour: 5,
    criticalOnly: false,
  }
  const expectedPatch = (criticalOnly, revision) => ({ patch: { criticalOnly }, expectedRevision: revision })
  const expectedFullPayload = (criticalOnly, revision) => ({ ...config, criticalOnly, expectedRevision: revision })
  const unresolved = [
    { id: 'n-critical', note: 'Critical finding.', importance: 'critical', createdAt: 1 },
    { id: 'n-high-1', note: 'High finding one.', importance: 'high', createdAt: 2 },
    { id: 'n-high-2', note: 'High finding two.', importance: 'high', createdAt: 3 },
  ]
  const configPosts = []
  // The host filters notes() when criticalOnly is on, so its payload can hold
  // fewer notes than noteCount. A resolved note remains in historyCount 4, but
  // noteCount 3 is the unresolved total that drives the hidden indicator.
  let stored = { ...config }
  let revision = 5
  const backend = async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      const notes = stored.criticalOnly
        ? unresolved.filter((note) => note.importance === 'critical')
        : unresolved
      return { status: 200, body: { ok: true, notes, historyCount: 4, noteCount: unresolved.length, criticalOnly: stored.criticalOnly === true } }
    }
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      const posted = JSON.parse(init.body)
      configPosts.push(posted)
      if (posted.expectedRevision !== revision) return { status: 409, body: { ok: false, error: 'stale-config' } }
      if (posted.patch !== undefined) {
        stored = { ...stored, ...posted.patch }
      } else {
        const { expectedRevision: _expected, ...section } = posted
        stored = { ...stored, ...section }
      }
      revision += 1
      return { status: 200, body: { ok: true, config: stored, catalog: { providers: [{ id: 'alpha', models: ['a-model'] }] }, revision } }
    }
    if (url === 'api/dsh-double-take/config') {
      return { status: 200, body: { ok: true, writable: true, config: stored, catalog: { providers: [{ id: 'alpha', models: ['a-model'] }] }, revision } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ allowIntervals: true, backend })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 3, 'the unresolved notes render before filtering')
  assert.equal(findByAria(view.output, 'Critical only').props['aria-pressed'], false)
  assert.equal(textOf(view.output).includes('non-critical notes hidden'), false)
  assert.equal(configPosts.length, 0)

  findByAria(view.output, 'Critical only').props.onClick()
  await flushAsync()
  assert.deepEqual(configPosts, [expectedPatch(true, 5)], 'the dock toggle posts only criticalOnly')
  let cards = findAll(view.output, 'section')
  assert.equal(cards.length, 1, 'only the critical card remains')
  assert.ok(textOf(cards[0]).includes('Critical finding.'))
  assert.ok(!textOf(view.output).includes('High finding one.'), 'the non-critical card is hidden')
  assert.ok(textOf(view.output).includes('2 non-critical notes hidden'), 'the count uses unresolved noteCount, not historyCount: 3 minus 1 visible')
  assert.ok(!textOf(view.output).includes('3 non-critical notes hidden'))
  assert.equal(findByAria(view.output, 'Critical only').props['aria-pressed'], true)

  env.runIntervals()
  await flushAsync()
  cards = findAll(view.output, 'section')
  assert.equal(cards.length, 1, 'the host-filtered poll returns only the critical note')
  assert.ok(textOf(view.output).includes('2 non-critical notes hidden'), 'the hidden count stays honest when the host returns only the filtered notes')

  const showAll = findByAria(view.output, 'Show all notes')
  assert.ok(showAll, 'the hidden indicator offers a way to turn the filter off')
  showAll.props.onClick()
  await flushAsync()
  assert.deepEqual(configPosts, [expectedPatch(true, 5), expectedPatch(false, 6)], 'turning the filter off posts only criticalOnly')
  assert.equal(textOf(view.output).includes('non-critical notes hidden'), false, 'the indicator disappears with the filter')
  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 3, 'all unresolved notes return on the next poll')

  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 3, 'the next poll keeps the non-critical cards visible')

  findByAria(view.output, 'Critical only').props.onClick()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 1, 'the dock toggle hides non-critical cards again')
  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 1, 'the filtered cards stay hidden after the next poll')
  findByAria(view.output, 'Critical only').props.onClick()
  await flushAsync()
  assert.equal(textOf(view.output).includes('non-critical notes hidden'), false, 'turning the filter off removes the indicator')
  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 3, 'the dock toggle shows every card again on the next poll')
  assert.deepEqual(configPosts.slice(2), [expectedPatch(true, 7), expectedPatch(false, 8)])
  assert.ok(findByAria(view.output, 'Critical only'), 'the dock toggle stays available with the full list')
  view.unmount()

  const settings = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  const checkbox = findByAria(settings.output, 'Critical only')
  assert.ok(checkbox, 'the settings checkbox exists')
  assert.equal(checkbox.props.type, 'checkbox')
  assert.equal(checkbox.props.checked, false)
  checkbox.props.onChange({ target: { checked: true } })
  buttonByText(settings.output, 'Save').props.onClick()
  await flushAsync()
  assert.deepEqual(configPosts[configPosts.length - 1], expectedFullPayload(true, 9), 'the settings checkbox posts the full config with its captured revision')
  settings.unmount()

  const reloaded = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  assert.equal(findByAria(reloaded.output, 'Critical only').props.checked, true, 'a fresh settings read reflects the saved criticalOnly value')
  reloaded.unmount()

  const fresh = await loadBundle({ allowIntervals: true, backend })
  const remounted = fresh.runtime.mount(fresh.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  assert.equal(findByAria(remounted.output, 'Critical only').props['aria-pressed'], true, 'a persisted criticalOnly renders the dock toggle pressed on a fresh mount')
  assert.equal(findAll(remounted.output, 'section').length, 1, 'the first poll returns only the critical note')
  assert.ok(textOf(remounted.output).includes('2 non-critical notes hidden'), 'a fresh mount shows the hidden indicator from noteCount')
  assert.equal(fresh.calls.filter((call) => call.url === 'api/dsh-double-take/config').length, 0, 'the dock reads criticalOnly from the notes payload, not a config request')
  remounted.unmount()
})

test('the digest groups same-path notes and keeps every per-note action', async () => {
  const active = [
    { id: 'n-a1', note: 'First finding on alpha.', importance: 'high', createdAt: 1, source: { path: 'src/alpha.js', line: 3 } },
    { id: 'n-b1', note: 'Finding on beta.', importance: 'high', createdAt: 2, source: { path: 'src/beta.js' } },
    { id: 'n-a2', note: 'Second finding on alpha.', importance: 'critical', createdAt: 3, source: { path: 'src/alpha.js', line: 9 } },
    { id: 'n-p1', note: 'Plain finding one.', importance: 'high', createdAt: 4 },
    { id: 'n-p2', note: 'Plain finding two.', importance: 'high', createdAt: 5 },
    { id: 'n-case', note: 'Upper-case path finding.', importance: 'high', createdAt: 6, source: { path: 'src/Alpha.js' } },
    { id: 'n-g1', note: 'Gamma finding one.', importance: 'high', createdAt: 7, source: { path: 'src/gamma.js' } },
    { id: 'n-g2', note: 'Gamma finding two.', importance: 'high', createdAt: 8, source: { path: 'src/gamma.js' } },
  ]
  const resolved = new Set()
  const dismissPosts = []
  const explainPosts = []
  const backend = async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      const notes = active.filter((note) => !resolved.has(note.id))
      return { status: 200, body: { ok: true, notes, historyCount: 0, noteCount: notes.length, criticalOnly: false } }
    }
    if (url === 'api/dsh-double-take/dismiss') {
      const body = JSON.parse(init.body)
      dismissPosts.push(body)
      resolved.add(body.noteId)
      return { status: 200, body: { ok: true } }
    }
    if (url.startsWith('api/dsh-double-take/explain')) {
      const body = JSON.parse(init.body)
      explainPosts.push(body)
      return { status: 200, body: { ok: true, explanation: 'Explanation for ' + body.noteId } }
    }
    return { status: 200, body: { ok: true } }
  }
  const composer = createComposer('s-1')
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, {
    sessionId: 's-1',
    inputActions: composer.inputActions,
    input: { draft: '' },
  })
  await flushAsync()

  const titled = (node, title) => findAll(node, 'button').filter((button) => button.props.title === title)
  const sectionWith = (text) => findAll(view.output, 'section').find((section) => textOf(section).includes(text)) || null
  const digest = (path, count = 2) => {
    const header = `Double Take · ${count} notes on ${path}`
    return sectionWith(header)
  }

  assert.equal(findAll(view.output, 'section').length, 6, 'two digests and four single cards')
  const alpha = digest('src/alpha.js')
  assert.ok(alpha, 'two notes sharing a path render one digest')
  assert.ok(textOf(alpha).includes('First finding on alpha.'), 'the digest keeps the first member text')
  assert.ok(textOf(alpha).includes('Second finding on alpha.'), 'the digest keeps the second member text')
  assert.equal(textOf(alpha).includes('Finding on beta.'), false, 'a different path never joins the digest')
  assert.equal(alpha.props.style.borderLeft.includes('rgba(239, 68, 68, 0.95)'), true, 'a critical member makes the digest accent critical')
  const gamma = digest('src/gamma.js')
  assert.ok(gamma, 'the second same-path pair renders its own digest')
  assert.equal(gamma.props.style.borderLeft.includes('rgba(245, 158, 11, 0.95)'), true, 'a non-critical digest keeps the amber accent')
  for (const title of ['Knew it', 'Thanks', 'Explain', 'Add to chat', 'Dismiss']) {
    assert.equal(titled(alpha, title).length, 2, `each alpha sub-row keeps ${title}`)
    assert.equal(titled(gamma, title).length, 2, `each gamma sub-row keeps ${title}`)
  }
  const beta = sectionWith('Finding on beta.')
  assert.ok(beta)
  assert.equal(textOf(beta).includes('notes on src/beta.js'), false, 'a different path is not grouped')
  const upper = sectionWith('Upper-case path finding.')
  assert.ok(upper)
  assert.equal(textOf(upper).includes('notes on src/Alpha.js'), false, 'source path equality is case-sensitive')
  assert.equal(textOf(alpha).includes('Upper-case path finding.'), false, 'a case-different path never joins the digest')
  for (const text of ['Plain finding one.', 'Plain finding two.']) {
    const plain = sectionWith(text)
    assert.ok(plain)
    assert.equal(textOf(plain).includes('notes on'), false, 'a note without a source path is never grouped')
  }

  titled(alpha, 'Explain')[0].props.onClick()
  await flushAsync()
  assert.deepEqual(explainPosts, [{ sessionId: 's-1', noteId: 'n-a1' }], 'Explain requests only the pressed sub-row')
  const alphaExplained = digest('src/alpha.js')
  assert.ok(alphaExplained)
  assert.ok(textOf(alphaExplained).includes('Explanation for n-a1'), 'the pressed sub-row expands its explanation')
  assert.equal(textOf(alphaExplained).includes('Explanation for n-a2'), false, 'a sibling sub-row stays collapsed')

  titled(alphaExplained, 'Add to chat')[1].props.onClick()
  await flushAsync()
  assert.ok(composer.draft.includes('Second finding on alpha.'), 'Add to chat inserts the pressed sub-row text')
  assert.deepEqual(dismissPosts, [{ sessionId: 's-1', noteId: 'n-a2', action: 'added_to_chat' }], 'Add to chat resolves only the pressed sub-row')
  assert.equal(digest('src/alpha.js'), null, 'one remaining member is no longer a digest')
  const alphaNormal = sectionWith('First finding on alpha.')
  assert.ok(alphaNormal)
  assert.equal(textOf(alphaNormal).includes('notes on src/alpha.js'), false, 'the remaining member renders as a normal card')
  assert.equal(textOf(alphaNormal).includes('Second finding on alpha.'), false, 'the resolved member left the card')
  assert.ok(digest('src/gamma.js'), 'resolving one member leaves the other digest untouched')

  env.runIntervals()
  await flushAsync()
  assert.equal(digest('src/alpha.js'), null, 'the next poll keeps the single member a normal card')
  assert.equal(findAll(view.output, 'section').length, 6, 'the fixed note set keeps its grouping')

  titled(digest('src/gamma.js'), 'Thanks')[0].props.onClick()
  await flushAsync()
  assert.deepEqual(dismissPosts[dismissPosts.length - 1], { sessionId: 's-1', noteId: 'n-g1', action: 'thanks' })
  assert.equal(digest('src/gamma.js'), null)
  const gammaNormal = sectionWith('Gamma finding two.')
  assert.ok(gammaNormal)
  assert.equal(textOf(gammaNormal).includes('notes on src/gamma.js'), false, 'the surviving gamma member is a normal card')
  assert.equal(textOf(gammaNormal).includes('Gamma finding one.'), false, 'the thanked member left the card')

  active.push({ id: 'n-g3', note: 'Gamma finding three.', importance: 'high', createdAt: 9, source: { path: 'src/gamma.js' } })
  env.runIntervals()
  await flushAsync()
  const gammaRegrouped = digest('src/gamma.js')
  assert.ok(gammaRegrouped, 'a new same-path member regroups the remaining note on the next poll')
  assert.ok(textOf(gammaRegrouped).includes('Gamma finding two.'))
  assert.ok(textOf(gammaRegrouped).includes('Gamma finding three.'))

  titled(gammaRegrouped, 'Knew it')[1].props.onClick()
  await flushAsync()
  assert.deepEqual(dismissPosts[dismissPosts.length - 1], { sessionId: 's-1', noteId: 'n-g3', action: 'knew_it' })
  assert.equal(digest('src/gamma.js'), null)
  assert.ok(sectionWith('Gamma finding two.'))
  assert.equal(sectionWith('Gamma finding three.'), null)

  active.push({ id: 'n-g4', note: 'Gamma finding four.', importance: 'high', createdAt: 10, source: { path: 'src/gamma.js' } })
  env.runIntervals()
  await flushAsync()
  const gammaAgain = digest('src/gamma.js')
  assert.ok(gammaAgain, 'grouping is recomputed each poll')
  titled(gammaAgain, 'Dismiss')[0].props.onClick()
  await flushAsync()
  assert.deepEqual(dismissPosts[dismissPosts.length - 1], { sessionId: 's-1', noteId: 'n-g2', action: 'dismissed' })
  assert.equal(digest('src/gamma.js'), null)
  const gammaRemain = sectionWith('Gamma finding four.')
  assert.ok(gammaRemain)
  assert.equal(textOf(gammaRemain).includes('notes on src/gamma.js'), false, 'the last member is a normal card')
  assert.equal(textOf(gammaRemain).includes('Gamma finding two.'), false, 'the dismissed member left the card')
  view.unmount()
})

test('critical-only filters before digest grouping and restoring the filter regroups', async () => {
  const notes = [
    { id: 'n-a1', note: 'Alpha high finding.', importance: 'high', createdAt: 1, source: { path: 'src/alpha.js' } },
    { id: 'n-a2', note: 'Alpha critical finding.', importance: 'critical', createdAt: 2, source: { path: 'src/alpha.js' } },
    { id: 'n-b1', note: 'Beta high one.', importance: 'high', createdAt: 3, source: { path: 'src/beta.js' } },
    { id: 'n-b2', note: 'Beta high two.', importance: 'high', createdAt: 4, source: { path: 'src/beta.js' } },
  ]
  let stored = {
    mode: 'pinned',
    provider: 'alpha',
    model: 'a-model',
    reviewerMode: 'strict',
    additionalInstructions: '',
    customReviewerPrompt: '',
    minDeltaChars: 1200,
    cooldownTurns: 5,
    maxContextMessages: 12,
    maxTokens: 768,
    maxReviewerCallsPerHour: 8,
    criticalOnly: false,
  }
  const backend = async (url, init = {}) => {
    if (url.startsWith('api/dsh-double-take/notes')) {
      // The client must filter before grouping even when the payload still carries every note.
      return { status: 200, body: { ok: true, notes, noteCount: notes.length, historyCount: 0, criticalOnly: stored.criticalOnly } }
    }
    if (url === 'api/dsh-double-take/config' && init.method === 'POST') {
      const posted = JSON.parse(init.body)
      const fields = { ...(posted.patch || posted) }
      delete fields.expectedRevision
      stored = { ...stored, ...fields }
      return { status: 200, body: { ok: true, config: stored, catalog: { providers: [{ id: 'alpha', models: ['a-model'] }] } } }
    }
    if (url === 'api/dsh-double-take/config') {
      return { status: 200, body: { ok: true, writable: true, config: stored, catalog: { providers: [{ id: 'alpha', models: ['a-model'] }] } } }
    }
    return { status: 200, body: { ok: true } }
  }
  const env = await loadBundle({ backend, allowIntervals: true })
  const view = env.runtime.mount(env.dockComponent().component, { sessionId: 's-1' })
  await flushAsync()
  const digest = (path, count = 2) => findAll(view.output, 'section').find((section) => textOf(section).includes(`Double Take · ${count} notes on ${path}`)) || null
  assert.ok(digest('src/alpha.js'), 'before filtering the alpha pair groups')
  assert.ok(digest('src/beta.js'), 'before filtering the beta pair groups')

  findByAria(view.output, 'Critical only').props.onClick()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 1, 'the filter leaves one visible card')
  const remaining = findAll(view.output, 'section')[0]
  assert.ok(textOf(remaining).includes('Alpha critical finding.'))
  assert.equal(textOf(remaining).includes('notes on src/alpha.js'), false, 'the filtered single member is a normal card, never a digest')
  assert.equal(textOf(remaining).includes('Alpha high finding.'), false, 'the non-critical same-path member is filtered before grouping')
  assert.equal(textOf(remaining).includes('Beta high one.'), false, 'the other high pair is filtered before grouping')
  assert.ok(textOf(view.output).includes('3 non-critical notes hidden'))
  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 1, 'the next poll keeps the filter before grouping')
  assert.equal(findByAria(view.output, 'Critical only').props['aria-pressed'], true)

  findByAria(view.output, 'Critical only').props.onClick()
  await flushAsync()
  assert.ok(digest('src/alpha.js'), 'turning the filter off regroups the alpha pair')
  assert.ok(digest('src/beta.js'), 'turning the filter off regroups the beta pair')
  env.runIntervals()
  await flushAsync()
  assert.equal(findAll(view.output, 'section').length, 2, 'only the two digests remain after the filter is off')
  assert.equal(textOf(view.output).includes('non-critical notes hidden'), false)
  view.unmount()
})

// --- Local metrics -------------------------------------------------------------

const METRICS_ENDPOINT = 'api/dsh-double-take/metrics'
const METRICS_REGION_ID = 'double-take-local-metrics'
const METRICS_MAX = 999999999999999
const METRICS_ERROR_TEXT = 'Could not load local metrics.'
const METRIC_REVIEW_OUTCOMES = ['noted', 'silent', 'empty', 'unparsed', 'filtered', 'duplicate', 'suppressed', 'budget', 'unroutable', 'error', 'aborted', 'halted', 'queue_full', 'disposed', 'dropped', 'other']
const METRIC_EXPLAIN_OUTCOMES = ['ok', 'timeout', 'unparsable', 'failed']
const METRIC_TOKEN_FIELDS = [
  ['inputTokens', 'Input tokens'],
  ['outputTokens', 'Output tokens'],
  ['totalTokens', 'Total tokens'],
  ['cacheReadTokens', 'Cache read tokens'],
  ['cacheWriteTokens', 'Cache write tokens'],
  ['reasoningTokens', 'Reasoning tokens'],
]

function metricsData() {
  const reviewOutcomes = {}
  for (const key of METRIC_REVIEW_OUTCOMES) reviewOutcomes[key] = 0
  const explainOutcomes = {}
  for (const key of METRIC_EXPLAIN_OUTCOMES) explainOutcomes[key] = 0
  const reviewTokens = {}
  const explainTokens = {}
  for (const [key] of METRIC_TOKEN_FIELDS) {
    reviewTokens[key] = { sum: 0, reported: 0 }
    explainTokens[key] = { sum: 0, reported: 0 }
  }
  return {
    version: 1,
    since: 1700000000000,
    updatedAt: 1700000005000,
    reviews: { jobs: 0, calls: 0, outcomes: reviewOutcomes },
    explain: { cached: 0, calls: 0, outcomes: explainOutcomes },
    notes: { shown: 0, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 },
    tokens: { reviews: reviewTokens, explain: explainTokens },
    timeMs: { reviews: { totalMs: 0, measuredCalls: 0 }, explain: { totalMs: 0, measuredCalls: 0 } },
  }
}

function metricsBody(metrics, state = 'saved') {
  return { status: 200, body: { ok: true, metrics, storage: { state } } }
}

function metricsBackend(options = {}) {
  const calls = []
  async function backend(url, init = {}) {
    if (url === METRICS_ENDPOINT) {
      calls.push({ url, init })
      if (typeof options.respond === 'function') return options.respond(url, init, calls.length)
      return metricsBody(options.metrics || metricsData(), options.state || 'saved')
    }
    if (url === 'api/dsh-double-take/config') {
      if (init && init.method === 'POST') {
        return options.postResponse || { status: 200, body: { ok: true, config: CONFIG.config, catalog: CONFIG.catalog } }
      }
      if (options.configResponse) return options.configResponse
      return { status: 200, body: { ...CONFIG, ...(options.configOverrides || {}) } }
    }
    return { status: 200, body: { ok: true } }
  }
  return { backend, calls }
}

function metricsFieldsetByLegend(node, legendText) {
  return findAll(node, 'fieldset').find((fieldset) => {
    const legend = findAll(fieldset, 'legend')[0]
    return legend !== undefined && textOf(legend) === legendText
  }) || null
}

function metricsFieldset(node) {
  return metricsFieldsetByLegend(node, 'Local metrics')
}

function metricsNodesWithProp(node, name) {
  const found = []
  walk(node, (entry) => {
    if (typeof entry === 'object' && entry !== null && entry.props && Object.prototype.hasOwnProperty.call(entry.props, name)) found.push(entry)
  })
  return found
}

function metricsNodeByProp(node, name, value) {
  return metricsNodesWithProp(node, name).find((entry) => entry.props[name] === value) || null
}

function metricsRegion(view) {
  return metricsNodeByProp(view.output, 'id', METRICS_REGION_ID)
}

function metricsExactButton(node, text) {
  return findAll(node, 'button').find((button) => textOf(button) === text) || null
}

function metricsDeferred() {
  let resolve
  const promise = new Promise((settle) => { resolve = settle })
  return { promise, resolve }
}

test('Local metrics starts closed, fetches only on Show metrics, and refetches after Hide', async () => {
  const data = metricsData()
  data.reviews.jobs = 7
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(harness.calls.length, 0, 'mounting settings does not request metrics')
  const fieldset = metricsFieldset(view.output)
  assert.ok(fieldset, 'the Local metrics fieldset renders')
  assert.equal(fieldset.props.disabled, undefined, 'the Local metrics fieldset is not disabled')
  assert.equal(env.intervals.length, 0, 'Local metrics installs no polling interval')
  const show = metricsExactButton(view.output, 'Show metrics')
  assert.ok(show)
  assert.equal(show.props['aria-expanded'], false)
  assert.equal(show.props['aria-controls'], METRICS_REGION_ID)
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'closed')
  assert.equal(textOf(metricsRegion(view)), '')

  show.props.onClick()
  assert.equal(harness.calls.length, 1, 'Show metrics requests the route once')
  assert.equal(harness.calls[0].url, METRICS_ENDPOINT)
  assert.equal(harness.calls[0].init.cache, 'no-store')
  const loadingButton = metricsExactButton(view.output, 'Hide metrics')
  assert.ok(loadingButton)
  assert.equal(loadingButton.props['aria-expanded'], true)
  assert.equal(loadingButton.props.disabled, undefined)
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'loading')
  assert.equal(textOf(metricsRegion(view)), 'Loading metrics…')

  await flushAsync()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'ready')
  assert.ok(textOf(metricsRegion(view)).includes('Jobs: 7'), 'resolved metrics render')
  const openButton = metricsExactButton(view.output, 'Hide metrics')
  assert.ok(openButton)
  assert.equal(openButton.props['aria-expanded'], true)
  assert.equal(openButton.props.disabled, undefined)

  openButton.props.onClick()
  assert.equal(metricsExactButton(view.output, 'Show metrics').props['aria-expanded'], false)
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'closed')
  assert.equal(textOf(metricsRegion(view)), '')
  assert.equal(harness.calls.length, 1, 'Hide does not fetch')

  metricsExactButton(view.output, 'Show metrics').props.onClick()
  assert.equal(harness.calls.length, 2, 'reopening fetches again')
  await flushAsync()
  assert.ok(textOf(metricsRegion(view)).includes('Jobs: 7'))
  view.unmount()
})

test('Local metrics shows the exact empty state when no metrics were recorded', async () => {
  const data = metricsData()
  data.since = 0
  data.updatedAt = 0
  const harness = metricsBackend({ metrics: data, state: 'pending' })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const text = textOf(metricsRegion(view))
  assert.equal(text, 'No metrics recorded yet.')
  assert.equal(text.includes('Recorded since'), false)
  assert.equal(text.includes('Last change'), false)
  assert.equal(text.includes('Jobs:'), false)
  view.unmount()
})

test('Local metrics shows ISO UTC timestamps and every metrics group', async () => {
  const data = metricsData()
  data.since = Date.UTC(2026, 0, 2, 3, 4, 5)
  data.updatedAt = Date.UTC(2026, 0, 2, 3, 5, 6)
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const region = metricsRegion(view)
  const text = textOf(region)
  assert.ok(text.includes('Recorded since ' + new Date(data.since).toISOString()))
  assert.ok(text.includes('Last change ' + new Date(data.updatedAt).toISOString()))
  assert.ok(text.includes('Recorded since 2026-01-02T03:04:05.000Z'))
  assert.ok(text.includes('Last change 2026-01-02T03:05:06.000Z'))
  assert.deepEqual(findAll(region, 'h4').map((node) => textOf(node)), [
    'Reviews',
    'Explain',
    'Notes and reactions',
    'Tokens',
    'Provider stream time',
    'Saving',
  ])
  assert.equal(findAll(region, 'p').filter((node) => textOf(node) === 'No outcomes yet.').length, 2)
  view.unmount()
})

test('Local metrics renders Reviews, Explain, and Not settled only above the outcome sum', async () => {
  const data = metricsData()
  data.reviews.jobs = 12
  data.reviews.calls = 5
  data.reviews.outcomes.noted = 3
  data.reviews.outcomes.silent = 4
  data.reviews.outcomes.error = 2
  data.reviews.outcomes.queue_full = 1
  data.explain.calls = 4
  data.explain.cached = 2
  data.explain.outcomes.ok = 3
  data.explain.outcomes.timeout = 1
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const region = metricsRegion(view)
  const reviews = metricsNodeByProp(region, 'data-metrics-group', 'reviews')
  const explain = metricsNodeByProp(region, 'data-metrics-group', 'explain')
  assert.ok(reviews)
  assert.ok(explain)
  const reviewsText = textOf(reviews)
  assert.ok(reviewsText.includes('Jobs: 12'))
  assert.ok(reviewsText.includes('Calls: 5'))
  assert.deepEqual(metricsNodesWithProp(reviews, 'data-outcome').map((node) => [node.props['data-outcome'], textOf(node)]), [
    ['noted', 'noted: 3'],
    ['silent', 'silent: 4'],
    ['error', 'error: 2'],
    ['queue_full', 'queue_full: 1'],
  ])
  assert.equal(reviewsText.includes('budget:'), false)
  assert.ok(reviewsText.includes('Not settled: 2'))
  assert.ok(reviewsText.includes('This is in-flight, quota-paused, or forgotten work, not a failure.'))
  const explainText = textOf(explain)
  assert.ok(explainText.includes('Calls: 4'))
  assert.ok(explainText.includes('Cached: 2'))
  assert.deepEqual(metricsNodesWithProp(explain, 'data-outcome').map((node) => [node.props['data-outcome'], textOf(node)]), [
    ['ok', 'ok: 3'],
    ['timeout', 'timeout: 1'],
  ])
  assert.equal(explainText.includes('unparsable:'), false)

  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  data.reviews.jobs = 10
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const equalReviews = textOf(metricsNodeByProp(metricsRegion(view), 'data-metrics-group', 'reviews'))
  assert.equal(equalReviews.includes('Not settled'), false)
  assert.equal(equalReviews.includes('in-flight'), false)
  assert.equal(equalReviews.includes('quota-paused'), false)
  assert.equal(equalReviews.includes('forgotten'), false)
  assert.equal(equalReviews.includes('not a failure'), false)

  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  data.reviews.jobs = 0
  for (const key of METRIC_REVIEW_OUTCOMES) data.reviews.outcomes[key] = 0
  for (const key of METRIC_EXPLAIN_OUTCOMES) data.explain.outcomes[key] = 0
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const zeroRegion = metricsRegion(view)
  assert.ok(textOf(metricsNodeByProp(zeroRegion, 'data-metrics-group', 'reviews')).includes('No outcomes yet.'))
  assert.ok(textOf(metricsNodeByProp(zeroRegion, 'data-metrics-group', 'explain')).includes('No outcomes yet.'))
  assert.equal(metricsNodesWithProp(zeroRegion, 'data-outcome').length, 0)
  view.unmount()
})

test('Local metrics renders every notes counter and computes acted-on only when shown is positive', async () => {
  const data = metricsData()
  data.notes = { shown: 2000, thanks: 100, added_to_chat: 100, knew_it: 5, dismissed: 7, auto_closed: 2 }
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const notes = metricsNodeByProp(metricsRegion(view), 'data-metrics-group', 'notes')
  assert.ok(notes)
  const text = textOf(notes)
  for (const line of ['shown: 2,000', 'Thanks: 100', 'Added to chat: 100', 'Knew it: 5', 'Dismissed: 7', 'auto-closed: 2']) {
    assert.ok(text.includes(line), 'notes counter ' + line)
  }
  assert.ok(findAll(notes, 'h5').some((node) => textOf(node) === 'Acted on (Thanks + Added to chat)'), 'exact acted-on heading')
  assert.ok(text.includes('Acted on count: 200'))
  assert.ok(text.includes('Acted on rate: 10% (200 of 2,000 shown)'))
  assert.ok(text.includes('A reaction proxy, not a measured saving.'))

  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  data.notes = { shown: 0, thanks: 0, added_to_chat: 0, knew_it: 0, dismissed: 0, auto_closed: 0 }
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const zeroNotes = metricsNodeByProp(metricsRegion(view), 'data-metrics-group', 'notes')
  const zeroText = textOf(zeroNotes)
  assert.ok(zeroText.includes('shown: 0'))
  assert.ok(zeroText.includes('Acted on count: 0'))
  assert.ok(zeroText.includes('Acted on rate: Not available'))
  assert.equal(/0%|NaN|Infinity/.test(zeroText), false)
  view.unmount()
})

test('Local metrics renders all token categories per scope, token averages, and provider stream time', async () => {
  const data = metricsData()
  data.reviews.calls = 10
  data.explain.calls = 5
  data.tokens.reviews.inputTokens = { sum: 1000, reported: 4 }
  data.tokens.reviews.outputTokens = { sum: 250, reported: 2 }
  data.tokens.reviews.totalTokens = { sum: 750, reported: 2 }
  data.tokens.reviews.cacheReadTokens = { sum: METRICS_MAX, reported: 3 }
  data.tokens.reviews.cacheWriteTokens = { sum: 0, reported: 0 }
  data.tokens.reviews.reasoningTokens = { sum: 40, reported: 1 }
  data.tokens.explain.inputTokens = { sum: 500, reported: 1 }
  data.tokens.explain.outputTokens = { sum: 300, reported: 1 }
  data.tokens.explain.totalTokens = { sum: 500, reported: 1 }
  data.tokens.explain.cacheReadTokens = { sum: 20, reported: 2 }
  data.tokens.explain.cacheWriteTokens = { sum: 0, reported: 0 }
  data.tokens.explain.reasoningTokens = { sum: 0, reported: 0 }
  data.timeMs.reviews = { totalMs: 12345, measuredCalls: 8 }
  data.timeMs.explain = { totalMs: 4200, measuredCalls: 3 }
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const region = metricsRegion(view)
  const tokensGroup = metricsNodeByProp(region, 'data-metrics-group', 'tokens')
  assert.ok(tokensGroup)
  const reviewTokens = metricsNodeByProp(tokensGroup, 'data-token-scope', 'reviews')
  const explainTokens = metricsNodeByProp(tokensGroup, 'data-token-scope', 'explain')
  assert.ok(reviewTokens)
  assert.ok(explainTokens)
  for (const [, label] of METRIC_TOKEN_FIELDS) {
    assert.ok(textOf(reviewTokens).includes(label + ':'), 'Reviews token category ' + label)
    assert.ok(textOf(explainTokens).includes(label + ':'), 'Explain token category ' + label)
  }
  assert.equal(metricsNodesWithProp(reviewTokens, 'data-token').length, 6)
  assert.equal(metricsNodesWithProp(explainTokens, 'data-token').length, 6)
  const tokenText = (scope, field) => textOf(metricsNodeByProp(scope, 'data-token', field))
  assert.equal(tokenText(reviewTokens, 'inputTokens'), 'Input tokens: 1,000 total; reported in 4 of 10 calls; average 250 per reported call')
  assert.equal(tokenText(reviewTokens, 'outputTokens'), 'Output tokens: 250 total; reported in 2 of 10 calls; average 125 per reported call')
  assert.equal(tokenText(reviewTokens, 'totalTokens'), 'Total tokens: 750 total; reported in 2 of 10 calls; average 375 per reported call')
  assert.equal(tokenText(reviewTokens, 'cacheReadTokens'), 'Cache read tokens: 999,999,999,999,999+ total; reported in 3 of 10 calls')
  assert.equal(tokenText(reviewTokens, 'cacheWriteTokens'), 'Cache write tokens: not reported by the provider; reported in 0 of 10 calls')
  assert.equal(tokenText(reviewTokens, 'reasoningTokens'), 'Reasoning tokens: 40 total; reported in 1 of 10 calls; average 40 per reported call')
  assert.equal(tokenText(explainTokens, 'inputTokens'), 'Input tokens: 500 total; reported in 1 of 5 calls; average 500 per reported call')
  assert.equal(tokenText(explainTokens, 'outputTokens'), 'Output tokens: 300 total; reported in 1 of 5 calls; average 300 per reported call')
  assert.equal(tokenText(explainTokens, 'totalTokens'), 'Total tokens: 500 total; reported in 1 of 5 calls; average 500 per reported call')
  assert.equal(tokenText(explainTokens, 'cacheReadTokens'), 'Cache read tokens: 20 total; reported in 2 of 5 calls; average 10 per reported call')
  assert.equal(tokenText(explainTokens, 'cacheWriteTokens'), 'Cache write tokens: not reported by the provider; reported in 0 of 5 calls')
  assert.equal(tokenText(explainTokens, 'reasoningTokens'), 'Reasoning tokens: not reported by the provider; reported in 0 of 5 calls')
  const cacheWrite = tokenText(reviewTokens, 'cacheWriteTokens')
  assert.equal(cacheWrite.includes('average'), false, 'a zero reported count never shows an average')
  assert.equal(cacheWrite.includes('0 total'), false, 'a zero reported count never shows a zero token total')
  const saturated = tokenText(reviewTokens, 'cacheReadTokens')
  assert.equal(saturated.includes('average'), false, 'a saturated sum omits its average')
  const combinedTotal = new Intl.NumberFormat('en-US').format(1000 + 250 + 750 + METRICS_MAX + 40)
  assert.equal(textOf(tokensGroup).includes(combinedTotal), false, 'no combined cross-category total')
  assert.equal(/combined|all categories/i.test(textOf(tokensGroup)), false)

  const timeGroup = metricsNodeByProp(region, 'data-metrics-group', 'stream-time')
  assert.ok(timeGroup)
  const timeText = textOf(timeGroup)
  assert.ok(timeText.includes('Provider stream time is time spent in model streams, not time saved.'))
  assert.equal(textOf(metricsNodeByProp(timeGroup, 'data-time-scope', 'reviews')), 'Reviews: total 12,345 ms; measured calls: 8; mean 1,543 ms per measured call')
  assert.equal(textOf(metricsNodeByProp(timeGroup, 'data-time-scope', 'explain')), 'Explain: total 4,200 ms; measured calls: 3; mean 1,400 ms per measured call')

  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  data.timeMs.explain.measuredCalls = 0
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const zeroTimeGroup = metricsNodeByProp(metricsRegion(view), 'data-metrics-group', 'stream-time')
  const zeroExplain = metricsNodeByProp(zeroTimeGroup, 'data-time-scope', 'explain')
  assert.equal(textOf(zeroExplain), 'Explain: total 4,200 ms; measured calls: 0')
  assert.equal(textOf(zeroExplain).includes('mean'), false)
  assert.equal(/NaN|Infinity/.test(textOf(zeroExplain)), false)
  view.unmount()
})

test('Local metrics renders all four storage states and never disables the control for them', async () => {
  const expected = [
    ['saved', ['Saved in this profile on this device.']],
    ['pending', ['Saving in this profile on this device…']],
    ['unsaved', [
      'Not saved in this profile on this device yet.',
      'The host did not accept the last write. New metrics are kept in memory and retried on the next change.',
    ]],
    ['unavailable', [
      'Not saved: host settings are unavailable.',
      'New metrics are kept in memory.',
    ]],
  ]
  for (const [state, lines] of expected) {
    const harness = metricsBackend({ metrics: metricsData(), state })
    const env = await loadBundle({ backend: harness.backend })
    const view = mountSettingsCard(env)
    await flushAsync()
    const show = metricsExactButton(view.output, 'Show metrics')
    assert.ok(show, state + ' still offers Show metrics')
    assert.equal(show.props.disabled, undefined, state + ' does not disable Show metrics')
    assert.equal(metricsFieldset(view.output).props.disabled, undefined, state + ' does not disable the fieldset')
    show.props.onClick()
    await flushAsync()
    const saving = metricsNodeByProp(metricsRegion(view), 'data-metrics-group', 'saving')
    assert.ok(saving, state + ' renders the Saving group')
    for (const line of lines) assert.ok(textOf(saving).includes(line), state + ' line: ' + line)
    const hide = metricsExactButton(view.output, 'Hide metrics')
    assert.ok(hide)
    assert.equal(hide.props.disabled, undefined, state + ' never disables Hide metrics')
    view.unmount()
  }
})

test('Local metrics remains enabled and usable when the config is read-only', async () => {
  const harness = metricsBackend({ metrics: metricsData(), configOverrides: { writable: false } })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(metricsExactButton(view.output, 'Save').props.disabled, true, 'the settings form is read-only')
  assert.equal(metricsFieldsetByLegend(view.output, 'Reviewer route').props.disabled, true)
  assert.equal(metricsFieldset(view.output).props.disabled, undefined)
  const show = metricsExactButton(view.output, 'Show metrics')
  assert.ok(show)
  assert.equal(show.props.disabled, undefined)
  show.props.onClick()
  await flushAsync()
  assert.ok(textOf(metricsRegion(view)).includes('Recorded since'))
  view.unmount()
})

test('Local metrics remains enabled and usable after a settings Save fails', async () => {
  const harness = metricsBackend({
    metrics: metricsData(),
    postResponse: { status: 500, body: { ok: false, error: 'write-failed' } },
  })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  const save = metricsExactButton(view.output, 'Save')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await flushAsync()
  assert.ok(textOf(view.output).includes('Save failed: write-failed'))
  const show = metricsExactButton(view.output, 'Show metrics')
  assert.ok(show)
  assert.equal(show.props.disabled, undefined)
  show.props.onClick()
  await flushAsync()
  assert.ok(textOf(metricsRegion(view)).includes('Recorded since'))
  view.unmount()
})

test('Local metrics remains enabled and usable when the config read fails with 503', async () => {
  const harness = metricsBackend({
    metrics: metricsData(),
    configResponse: { status: 503, body: { ok: false, error: 'unavailable' } },
  })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(metricsExactButton(view.output, 'Save').props.disabled, true)
  const show = metricsExactButton(view.output, 'Show metrics')
  assert.ok(show)
  assert.equal(show.props.disabled, undefined)
  show.props.onClick()
  await flushAsync()
  assert.ok(textOf(metricsRegion(view)).includes('Recorded since'))
  view.unmount()
})

test('Local metrics ignores stale responses after close and after a newer request wins', async () => {
  const oldData = metricsData()
  oldData.reviews.jobs = 3
  const newData = metricsData()
  newData.reviews.jobs = 9
  const pending = []
  const harness = metricsBackend({
    respond: () => {
      const deferred = metricsDeferred()
      pending.push(deferred)
      return deferred.promise
    },
  })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()

  metricsExactButton(view.output, 'Show metrics').props.onClick()
  assert.equal(harness.calls.length, 1)
  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  pending[0].resolve(metricsBody(oldData))
  await flushAsync()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'closed')
  assert.equal(textOf(metricsRegion(view)), '')
  assert.ok(metricsExactButton(view.output, 'Show metrics'))

  metricsExactButton(view.output, 'Show metrics').props.onClick()
  assert.equal(harness.calls.length, 2)
  metricsExactButton(view.output, 'Hide metrics').props.onClick()
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  assert.equal(harness.calls.length, 3)
  pending[2].resolve(metricsBody(newData))
  await flushAsync()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'ready')
  assert.ok(textOf(metricsRegion(view)).includes('Jobs: 9'))
  pending[1].resolve(metricsBody(oldData))
  await flushAsync()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'ready')
  assert.ok(textOf(metricsRegion(view)).includes('Jobs: 9'))
  assert.equal(textOf(metricsRegion(view)).includes('Jobs: 3'), false, 'the earlier response never replaces newer data')
  assert.equal(metricsExactButton(view.output, 'Hide metrics').props['aria-expanded'], true)
  view.unmount()
})

test('Local metrics reports short HTTP and network errors without raw detail and retries', async () => {
  const data = metricsData()
  data.reviews.jobs = 5
  let mode = 'http'
  const harness = metricsBackend({
    respond: () => {
      if (mode === 'http') return { status: 503, body: { ok: false, error: 'raw-http-detail' } }
      if (mode === 'network') throw new Error('raw-network-detail ECONNRESET')
      return metricsBody(data)
    },
  })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()

  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  let region = metricsRegion(view)
  assert.equal(region.props['data-metrics-state'], 'error')
  assert.ok(textOf(region).includes(METRICS_ERROR_TEXT))
  assert.equal(textOf(region).includes('raw-http-detail'), false)
  assert.equal(textOf(region).includes('503'), false)
  assert.ok(textOf(region).length <= 80, 'the metrics error stays short')
  let hide = metricsExactButton(view.output, 'Hide metrics')
  assert.ok(hide)
  assert.equal(hide.props.disabled, undefined)
  assert.equal(hide.props['aria-expanded'], true)

  hide.props.onClick()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'closed')
  mode = 'network'
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  region = metricsRegion(view)
  assert.equal(region.props['data-metrics-state'], 'error')
  assert.ok(textOf(region).includes(METRICS_ERROR_TEXT))
  assert.equal(textOf(region).includes('raw-network-detail'), false)
  assert.equal(textOf(region).includes('ECONNRESET'), false)
  hide = metricsExactButton(view.output, 'Hide metrics')
  assert.ok(hide)
  assert.equal(hide.props.disabled, undefined)

  hide.props.onClick()
  mode = 'ok'
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  assert.equal(metricsRegion(view).props['data-metrics-state'], 'ready')
  assert.ok(textOf(metricsRegion(view)).includes('Jobs: 5'))
  assert.equal(harness.calls.length, 3)
  view.unmount()
})

test('Local metrics rejects an out-of-range payload instead of rendering an invalid date', async () => {
  const data = metricsData()
  data.since = 9000000000000000
  data.updatedAt = 9000000000000000
  const harness = metricsBackend({ metrics: data })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()

  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const region = metricsRegion(view)
  assert.equal(region.props['data-metrics-state'], 'error')
  assert.ok(textOf(region).includes(METRICS_ERROR_TEXT))
  assert.equal(textOf(region).includes('RangeError'), false)
  const hide = metricsExactButton(view.output, 'Hide metrics')
  assert.ok(hide)
  assert.equal(hide.props.disabled, undefined)
  view.unmount()
})

test('Local metrics offers no JSON, export, reset, clear, price, or saved-value claims', async () => {
  const data = metricsData()
  data.note = 'SECRET_NOTE_TEXT'
  data.sourcePath = 'src/secret.ts'
  data.savedValueUsd = 42
  data.noteText = 'SECRET_NOTE_TEXT'
  data.savedValue = 99
  const body = metricsBody(data)
  body.noteText = 'SECRET_NOTE_TEXT'
  body.sourcePath = 'src/secret.ts'
  body.savedValueUsd = 42
  const harness = metricsBackend({ respond: () => body })
  const env = await loadBundle({ backend: harness.backend })
  const view = mountSettingsCard(env)
  await flushAsync()
  assert.equal(findAll(metricsFieldset(view.output), 'button').length, 1)
  assert.equal(textOf(metricsFieldset(view.output)).includes('SECRET_NOTE_TEXT'), false)
  metricsExactButton(view.output, 'Show metrics').props.onClick()
  await flushAsync()
  const fieldset = metricsFieldset(view.output)
  assert.ok(fieldset)
  const text = textOf(fieldset)
  assert.equal(findAll(fieldset, 'button').length, 1, 'only the Show metrics or Hide metrics control exists')
  assert.equal(/[$€£¥]/.test(text), false, 'no currency sign is rendered')
  assert.equal(/export|reset|clear|json/i.test(text), false, 'no JSON, export, reset, or clear control is rendered')
  assert.equal(text.includes('{'), false)
  assert.equal(/\b(price|cost|usd|savings)\b/i.test(text), false, 'no price, cost, USD, or savings wording is rendered')
  assert.equal(/saved\s+(?:tokens|time|\d)/i.test(text), false, 'no saved-value claim is rendered')
  assert.equal(/\b(price|cost|usd|savings)\b/i.test('price cost USD savings'), true, 'the forbidden-wording regex matches')
  assert.equal(/saved\s+(?:tokens|time|\d)/i.test('saved tokens'), true, 'the saved-claim regex matches')
  assert.equal(text.includes('SECRET_NOTE_TEXT'), false, 'unknown note text is never rendered')
  assert.equal(text.includes('src/secret.ts'), false, 'unknown source paths are never rendered')
  assert.equal(text.includes('savedValue'), false)
  view.unmount()
})
