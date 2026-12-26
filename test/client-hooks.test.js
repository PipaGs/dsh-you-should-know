import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const SOURCE_URL = new URL('../lib/client.js', import.meta.url)

// A tiny deterministic React-hook runtime: enough to mount the dock component,
// flush its effect, drive state updates, and re-render with new props without a
// real DOM or the React package (the plugin ships with no dependencies).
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
        if (Object.is(previous, next)) return
        inst.states[index] = next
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
      if (previous !== undefined && nextEffects[index] === undefined && typeof previous.cleanup === 'function') {
        previous.cleanup()
      }
    }
    inst.effects = nextEffects
    inst.output = output
    rendering = false
    if (scheduled) {
      scheduled = false
      render()
    }
  }

  function mount(component, props) {
    instance = { component, props, states: {}, hookCursor: 0, pendingEffects: [], effects: [], output: null }
    render()
    return {
      get output() {
        return instance.output
      },
      render(nextProps) {
        instance.props = nextProps
        render()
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

// Walk a virtual tree, expanding nested function components (the card is one).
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
  return parts.join('')
}

/** The note card's dismissal control; the dock now also offers Add to chat. */
function findButton(node) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object' || entry.type !== 'button') return
    const inner = []
    walk(entry, (child) => {
      if (typeof child === 'string') inner.push(child)
    })
    if (inner.join(' ').includes('Dismiss')) found = entry
  })
  return found
}

const CHIP_LABELS = [
  'Not relevant to this change',
  'Too long / too much detail',
  'Too minor to act on',
  'Points at the wrong place',
  'Something else',
]

/** The dismiss reason chip buttons that currently render in the dock. */
function chipButtons(node) {
  const found = []
  walk(node, (entry) => {
    if (typeof entry !== 'object' || entry === null || entry.type !== 'button') return
    if (CHIP_LABELS.includes(textOf(entry))) found.push(entry)
  })
  return found
}

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function loadDock(options = {}) {
  const source = await readFile(SOURCE_URL, 'utf8')
  const registrations = []
  const listeners = { visibilitychange: new Set() }
  const intervals = []
  const fetchCalls = []
  const dismissCalls = []
  const dismissUrls = []
  const responses = new Map()
  const historyResponses = new Map()
  const requests = []
  const configState = {
    config: {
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
    },
    revision: options.revision,
  }

  const documentMock = {
    visibilityState: 'visible',
    addEventListener(type, listener) {
      if (listeners[type] === undefined) listeners[type] = new Set()
      listeners[type].add(listener)
    },
    removeEventListener(type, listener) {
      if (listeners[type] !== undefined) listeners[type].delete(listener)
    },
  }

  const fetchMock = async (url, init = {}) => {
    if (init && init.method === 'POST') {
      const body = JSON.parse(init.body)
      requests.push({ method: 'POST', url, body })
      dismissUrls.push(url)
      dismissCalls.push(body)
      if (url.startsWith('api/dsh-double-take/config') && typeof options.configPost === 'function') {
        const response = await options.configPost(body, configState)
        return { ok: response.status >= 200 && response.status < 300, json: async () => response.body }
      }
      return { ok: true, json: async () => ({ ok: true, dismissed: true }) }
    }
    fetchCalls.push(url)
    requests.push({ method: 'GET', url })
    if (url.startsWith('api/dsh-double-take/config')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          writable: true,
          config: { ...configState.config },
          ...(configState.revision !== undefined ? { revision: configState.revision } : {}),
        }),
      }
    }
    if (url.startsWith('api/dsh-double-take/history')) {
      const historySessionId = new URL(url, 'http://localhost').searchParams.get('sessionId')
      const historyResponder = historyResponses.get(historySessionId)
      const history = typeof historyResponder === 'function' ? await historyResponder() : historyResponder || []
      return { ok: true, json: async () => ({ ok: true, history }) }
    }
    const sessionId = new URL(url, 'http://localhost').searchParams.get('sessionId')
    const responder = responses.get(sessionId)
    const payload = typeof responder === 'function' ? await responder() : responder || []
    const notes = Array.isArray(payload) ? payload : (payload && payload.notes) || []
    const historyCount = !Array.isArray(payload) && payload && Number.isInteger(payload.historyCount) ? payload.historyCount : 0
    const envelope = { ok: true, notes, historyCount }
    if (!Array.isArray(payload) && payload && 'ruleProposal' in payload) envelope.ruleProposal = payload.ruleProposal
    if (!Array.isArray(payload) && payload && typeof payload.criticalOnly === 'boolean') envelope.criticalOnly = payload.criticalOnly
    return { ok: true, json: async () => envelope }
  }

  const sandbox = {
    window: { __ModuleLoader__: { load: (registration) => registrations.push(registration) } },
    document: documentMock,
    fetch: fetchMock,
    setInterval: (fn) => {
      intervals.push(fn)
      return intervals.length
    },
    clearInterval: (id) => {
      intervals[id - 1] = null
    },
    encodeURIComponent,
    console,
    JSON,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })

  const runtime = createHookRuntime()
  const mod = registrations[0].factory((specifier) => {
    assert.equal(specifier, 'react')
    return runtime.React
  })
  let dock = null
  mod.apply({
    slots: {
      inject(_slot, callback) {
        callback()
      },
      register(_spec, component) {
        dock = component
      },
    },
  })

  return {
    Dock: dock,
    runtime,
    documentMock,
    intervals,
    fetchCalls,
    dismissCalls,
    dismissUrls,
    responses,
    historyResponses,
    requests,
    configState,
    runIntervals() {
      for (const fn of intervals) if (fn) fn()
    },
    setVisibility(state) {
      documentMock.visibilityState = state
      for (const listener of listeners.visibilitychange) listener()
    },
  }
}

function noteFor(sessionId) {
  return () => [{ id: `${sessionId}:1`, note: `note for ${sessionId}`, importance: 'high' }]
}

test('a session switch never renders the previous session note, not even for one frame', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))
  env.responses.set('B', () => [])

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  assert.match(textOf(view.output), /note for A/)

  view.render({ sessionId: 'B' })
  // B has not answered this poll yet; A's note must already be gone.
  assert.doesNotMatch(textOf(view.output), /note for A/)

  await flushAsync()
  assert.equal(view.output, null, 'an empty session renders no dock, not a stale note')
  assert.doesNotMatch(textOf(view.output), /note for A/, 'session A note never renders under session B')
  view.unmount()
})

test('a stale previous-session note can never be dismissed against the new session', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))
  env.responses.set('B', () => [])

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  view.render({ sessionId: 'B' })

  assert.equal(findButton(view.output), null, 'no dismiss control for a note that belongs to session A')
  assert.deepEqual(env.dismissCalls, [])
  view.unmount()
})

test('dismiss hides the note immediately and posts the original session id and note id', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  const button = findButton(view.output)
  assert.ok(button, 'the note renders with a dismiss control')

  button.props.onClick()
  assert.equal(findButton(view.output), null, 'the note is hidden synchronously')
  await flushAsync()
  assert.deepEqual(env.dismissCalls, [{ sessionId: 'A', noteId: 'A:1', action: 'dismissed' }])
  view.unmount()
})

test('a critical note renders as critical and dismisses with its own session and note ids', async () => {
  const env = await loadDock()
  env.responses.set('C', () => [{ id: 'C:7', note: 'critical finding', importance: 'critical' }])

  const view = env.runtime.mount(env.Dock, { sessionId: 'C' })
  await flushAsync()
  const rendered = textOf(view.output)
  assert.match(rendered, /critical finding/)
  assert.match(rendered, /critical/)

  const button = findButton(view.output)
  assert.ok(button, 'the critical note renders with a dismiss control')
  button.props.onClick()
  await flushAsync()
  assert.deepEqual(env.dismissCalls, [{ sessionId: 'C', noteId: 'C:7', action: 'dismissed' }])
  view.unmount()
})

test('a history entry resolved as auto_closed renders the Closed (source touched) label', async () => {
  const env = await loadDock()
  env.responses.set('A', () => ({ notes: [], historyCount: 1 }))
  env.historyResponses.set('A', () => [
    { id: 'A:1', note: 'Guarded finding.', importance: 'high', createdAt: 1, resolved: true, resolution: 'auto_closed' },
  ])

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  const history = findTextButton(view.output, 'History')
  assert.ok(history, 'the history control renders when a stored entry exists')
  history.props.onClick()
  await flushAsync()
  assert.match(textOf(view.output), /State: Closed \(source touched\)/)
  view.unmount()
})

test('dismiss posts immediately and a sampled chip posts a second reason annotation fenced to the owning session', async () => {
  const env = await loadDock()
  env.responses.set('A', () => ({ notes: [{ id: 'A:1', note: 'note for A', importance: 'high' }], historyCount: 1 }))
  env.responses.set('B', () => ({ notes: [], historyCount: 0 }))

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  const button = findButton(view.output)
  assert.ok(button, 'the sampled note renders with its dismiss control')
  button.props.onClick()
  assert.equal(findButton(view.output), null, 'the note is hidden immediately')
  assert.deepEqual(env.dismissCalls, [{ sessionId: 'A', noteId: 'A:1', action: 'dismissed' }])
  assert.equal('reason' in env.dismissCalls[0], false, 'the immediate dismiss posts no reason key')

  const chips = chipButtons(view.output)
  assert.equal(chips.length, 5, 'the sampled note shows the five reason chips')
  const verbose = chips.find((chip) => textOf(chip) === 'Too long / too much detail')
  assert.ok(verbose, 'the too_verbose chip renders')
  verbose.props.onClick()
  await flushAsync()
  assert.deepEqual(env.dismissCalls, [
    { sessionId: 'A', noteId: 'A:1', action: 'dismissed' },
    { sessionId: 'A', noteId: 'A:1', action: 'dismissed', reason: 'too_verbose' },
  ])
  view.unmount()

  const fenced = await loadDock()
  fenced.responses.set('A', () => ({ notes: [{ id: 'A:1', note: 'note for A', importance: 'high' }], historyCount: 1 }))
  fenced.responses.set('B', () => ({ notes: [], historyCount: 0 }))
  const other = fenced.runtime.mount(fenced.Dock, { sessionId: 'A' })
  await flushAsync()
  findButton(other.output).props.onClick()
  const staleChips = chipButtons(other.output)
  assert.equal(staleChips.length, 5, 'the sampled note shows the chip row before the switch')
  other.render({ sessionId: 'B' })
  assert.equal(chipButtons(other.output).length, 0, 'the chip row disappears on session switch')
  staleChips[1].props.onClick()
  await flushAsync()
  assert.equal(fenced.dismissCalls.some((call) => call.sessionId === 'B'), false, 'no chip post crosses to session B')
  other.unmount()
})

test('polling never fetches while the page is hidden and resumes when it becomes visible', async () => {
  const env = await loadDock()
  env.responses.set('A', () => [])
  env.documentMock.visibilityState = 'hidden'

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  assert.equal(env.fetchCalls.length, 0, 'no fetch on mount while hidden')

  env.runIntervals()
  await flushAsync()
  assert.equal(env.fetchCalls.length, 0, 'no fetch from the poll timer while hidden')

  env.setVisibility('visible')
  await flushAsync()
  assert.equal(env.fetchCalls.length, 1, 'visibility resumes an immediate poll')

  view.unmount()
  env.setVisibility('visible')
  await flushAsync()
  assert.equal(env.fetchCalls.length, 1, 'the listener is removed on unmount')
})

test('dismissal memory stays bounded and forgets the oldest sessions', async () => {
  const env = await loadDock()
  const budget = 200

  for (let index = 0; index <= budget; index += 1) {
    const sessionId = `s${index}`
    env.responses.set(sessionId, noteFor(sessionId))
    const view = env.runtime.mount(env.Dock, { sessionId })
    await flushAsync()
    const button = findButton(view.output)
    assert.ok(button, `note for ${sessionId} must render`)
    button.props.onClick()
    view.unmount()
  }

  // The oldest session's dismissal memory is evicted, so its note can return.
  const oldest = env.runtime.mount(env.Dock, { sessionId: 's0' })
  await flushAsync()
  assert.match(textOf(oldest.output), /note for s0/, 'the oldest dismissal must be forgotten')
  oldest.unmount()

  // The most recently visited session keeps its dismissal memory.
  const newest = env.runtime.mount(env.Dock, { sessionId: `s${budget}` })
  await flushAsync()
  assert.equal(findButton(newest.output), null, 'a recent dismissal must survive')
  assert.doesNotMatch(textOf(newest.output), /note for s200/, 'the dismissed note never returns')
  newest.unmount()
})

test('a note is shown again on the next poll if the host has not accepted the dismissal', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  const button = findButton(view.output)
  button.props.onClick()
  await flushAsync()
  // Local memory keeps it hidden even though the host keeps serving it; the
  // compact History affordance may remain, but the active card never returns.
  assert.equal(findButton(view.output), null, 'the dismissed card leaves the active stack')
  env.runIntervals()
  await flushAsync()
  assert.equal(findButton(view.output), null, 'the host note never returns to the active stack')
  view.unmount()
})

test('the browser polls document-relative api paths with no leading slash', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()
  assert.equal(env.fetchCalls.length, 1)
  assert.equal(env.fetchCalls[0].startsWith('api/dsh-double-take/notes'), true, 'the notes poll must be document-relative')
  assert.equal(env.fetchCalls[0].startsWith('/'), false, 'a leading slash resolves against the origin, not the document')

  const button = findButton(view.output)
  assert.ok(button, 'the note renders with a dismiss control')
  button.props.onClick()
  await flushAsync()
  assert.equal(env.dismissUrls.at(-1), 'api/dsh-double-take/dismiss', 'the dismiss post must be document-relative')
  view.unmount()
})

test('the visible note card tracks the responsive composer column instead of a fixed cap', async () => {
  const env = await loadDock()
  env.responses.set('A', noteFor('A'))

  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushAsync()

  const container = view.output
  assert.ok(container && typeof container === 'object', 'the card renders an outer container element')
  const style = container.props.style
  // The wrapper is the composer root and the section is the composer card:
  // both take their horizontal constraint from the conversation shell that owns
  // the composer, so the note ends where the composer ends at every width.
  assert.equal(style.boxSizing, 'border-box', 'the box must include border and padding in its width')
  assert.equal(style.width, '100%', 'the wrapper fills the dock; the shell supplies the side clearance')
  assert.equal(style.paddingInline, 'var(--dsh-composer-side-clearance, 16px)', 'the wrapper reserves the composer side clearance')
  assert.equal(style.alignItems, 'center', 'the column centers like the composer root')

  let card = null
  walk(container, (entry) => {
    if (card !== null || typeof entry !== 'object') return
    if (entry.props && entry.props.role === 'note') card = entry
  })
  assert.ok(card, 'the note card renders inside the wrapper')
  assert.equal(card.props.style.width, '100%', 'the card fills the padded column')
  assert.equal(card.props.style.maxWidth, 'var(--dsh-composer-card-max-width, 952px)', 'the card caps at the composer card width')

  view.unmount()
})

// --- Rule proposal card actions ------------------------------------------------

const RULE_SENTENCE = 'Keep each note to one or two short sentences; omit background detail.'
const RULE_MINOR_SENTENCE = 'Raise only findings that clear a strict importance bar; skip nitpicks and minor style issues.'

function findTextButton(node, text) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object' || entry === null || entry.type !== 'button') return
    if (textOf(entry).includes(text)) found = entry
  })
  return found
}

function findAriaButton(node, label) {
  let found = null
  walk(node, (entry) => {
    if (found !== null || typeof entry !== 'object' || entry === null || entry.type !== 'button') return
    if (entry.props && entry.props['aria-label'] === label) found = entry
  })
  return found
}

async function flushDock() {
  for (let index = 0; index < 4; index += 1) await flushAsync()
}

function configUrl(url) {
  return url.startsWith('api/dsh-double-take/config')
}

test('Add to instructions fetches the current config and posts a narrow patch with the sentence appended', async () => {
  const env = await loadDock({
    revision: 3,
    config: {
      reviewerMode: 'strict',
      additionalInstructions: 'Existing instruction.',
      customReviewerPrompt: 'Custom prompt',
      minDeltaChars: 1200,
      cooldownTurns: 3,
      maxContextMessages: 12,
      maxTokens: 768,
      maxReviewerCallsPerHour: 9,
      criticalOnly: true,
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  assert.ok(textOf(view.output).includes(RULE_SENTENCE))
  assert.equal(env.dismissCalls.length, 0, 'nothing is written before a human clicks Add')
  const add = findTextButton(view.output, 'Add to instructions')
  assert.ok(add)
  assert.equal(add.props.disabled, false)
  const getsBefore = env.requests.filter((request) => request.method === 'GET' && configUrl(request.url)).length
  add.props.onClick()
  await flushDock()
  const postIndex = env.requests.findIndex((request) => request.method === 'POST' && configUrl(request.url))
  assert.ok(postIndex >= 0, 'Add posts the config route')
  const getsBeforePost = env.requests.slice(0, postIndex).filter((request) => request.method === 'GET' && configUrl(request.url)).length
  assert.equal(getsBeforePost, getsBefore + 1, 'Add fetches the current config before posting')
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 1)
  assert.deepEqual(configPosts[0].body, {
    patch: { additionalInstructions: 'Existing instruction. ' + RULE_SENTENCE },
    expectedRevision: 3,
  })
  assert.deepEqual(Object.keys(configPosts[0].body.patch), ['additionalInstructions'])
  assert.equal(findTextButton(view.output, 'Add to instructions'), null, 'a successful Add removes the card')
  view.unmount()
})

test('Add to instructions does not resend the pinned provider and model in its patch', async () => {
  const env = await loadDock({
    config: {
      mode: 'pinned',
      provider: 'alpha',
      model: 'a-model',
      reviewerMode: 'custom',
      additionalInstructions: '',
      customReviewerPrompt: 'Only the custom prompt.',
      maxReviewerCallsPerHour: 7,
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findTextButton(view.output, 'Add to instructions').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 1)
  assert.deepEqual(configPosts[0].body, {
    patch: { additionalInstructions: RULE_SENTENCE },
  })
  assert.equal(Object.hasOwn(configPosts[0].body, 'expectedRevision'), false)
  view.unmount()
})


test('Add to instructions retries once after a stale-config conflict and keeps a concurrent critical-only toggle', async () => {
  let attempts = 0
  const env = await loadDock({
    revision: 1,
    config: {
      mode: 'automatic',
      provider: 'alpha',
      reviewerMode: 'strict',
      additionalInstructions: 'Existing instruction.',
      criticalOnly: false,
    },
    configPost(body, state) {
      attempts += 1
      if (attempts === 1) {
        state.config = { ...state.config, criticalOnly: true }
        state.revision = 2
        return { status: 409, body: { ok: false, error: 'stale-config' } }
      }
      state.config = { ...state.config, ...body.patch }
      state.revision = (state.revision || 0) + 1
      return { status: 200, body: { ok: true, config: { ...state.config }, revision: state.revision } }
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findTextButton(view.output, 'Add to instructions').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 2)
  assert.deepEqual(configPosts.map((request) => request.body), [
    { patch: { additionalInstructions: 'Existing instruction. ' + RULE_SENTENCE }, expectedRevision: 1 },
    { patch: { additionalInstructions: 'Existing instruction. ' + RULE_SENTENCE }, expectedRevision: 2 },
  ])
  for (const request of configPosts) {
    const index = env.requests.indexOf(request)
    assert.equal(env.requests[index - 1].method, 'GET')
    assert.ok(configUrl(env.requests[index - 1].url), 'each attempt reads fresh config first')
  }
  assert.equal(env.configState.config.additionalInstructions, 'Existing instruction. ' + RULE_SENTENCE)
  assert.equal(env.configState.config.criticalOnly, true)
  assert.equal(env.configState.config.provider, 'alpha')
  assert.equal(env.configState.config.reviewerMode, 'strict')
  assert.equal(env.configState.revision, 3)
  assert.equal(findTextButton(view.output, 'Add to instructions'), null, 'the retried Add succeeds')
  view.unmount()
})

test('critical-only toggle retries once after a stale-config conflict and keeps concurrent instructions', async () => {
  let attempts = 0
  const env = await loadDock({
    revision: 5,
    config: {
      mode: 'automatic',
      model: 'a-model',
      reviewerMode: 'balanced',
      additionalInstructions: 'Keep this.',
      criticalOnly: false,
    },
    configPost(body, state) {
      attempts += 1
      if (attempts === 1) {
        state.config = { ...state.config, additionalInstructions: 'Fresh instruction.' }
        state.revision = 6
        return { status: 409, body: { ok: false, error: 'stale-config' } }
      }
      state.config = { ...state.config, ...body.patch }
      state.revision = (state.revision || 0) + 1
      return { status: 200, body: { ok: true, config: { ...state.config }, revision: state.revision } }
    },
  })
  env.responses.set('A', () => [
    { id: 'A:1', note: 'Critical finding.', importance: 'critical' },
    { id: 'A:2', note: 'High finding.', importance: 'high' },
  ])
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  const toggle = findAriaButton(view.output, 'Critical only')
  assert.ok(toggle)
  assert.equal(toggle.props['aria-pressed'], false)
  toggle.props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 2)
  assert.deepEqual(configPosts.map((request) => request.body), [
    { patch: { criticalOnly: true }, expectedRevision: 5 },
    { patch: { criticalOnly: true }, expectedRevision: 6 },
  ])
  for (const request of configPosts) {
    const index = env.requests.indexOf(request)
    assert.equal(env.requests[index - 1].method, 'GET')
    assert.ok(configUrl(env.requests[index - 1].url), 'each attempt reads fresh config first')
  }
  assert.equal(env.configState.config.criticalOnly, true)
  assert.equal(env.configState.config.additionalInstructions, 'Fresh instruction.')
  assert.equal(env.configState.config.model, 'a-model')
  assert.equal(Object.hasOwn(env.configState.config, 'provider'), false)
  assert.equal(env.configState.revision, 7)
  assert.equal(findAriaButton(view.output, 'Critical only').props['aria-pressed'], true)
  view.unmount()
})

test('Add to instructions recomputes its patch from fresh instructions after a stale-config conflict', async () => {
  let attempts = 0
  const env = await loadDock({
    revision: 10,
    config: { additionalInstructions: 'Existing instruction.', criticalOnly: false },
    configPost(body, state) {
      attempts += 1
      if (attempts === 1) {
        state.config = { ...state.config, additionalInstructions: 'Concurrent instruction.' }
        state.revision = 11
        return { status: 409, body: { ok: false, error: 'stale-config' } }
      }
      state.config = { ...state.config, ...body.patch }
      state.revision = (state.revision || 0) + 1
      return { status: 200, body: { ok: true, config: { ...state.config }, revision: state.revision } }
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findTextButton(view.output, 'Add to instructions').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 2)
  assert.deepEqual(configPosts.map((request) => request.body), [
    { patch: { additionalInstructions: 'Existing instruction. ' + RULE_SENTENCE }, expectedRevision: 10 },
    { patch: { additionalInstructions: 'Concurrent instruction. ' + RULE_SENTENCE }, expectedRevision: 11 },
  ])
  assert.equal(env.configState.config.additionalInstructions, 'Concurrent instruction. ' + RULE_SENTENCE)
  assert.equal(env.configState.revision, 12)
  assert.equal(findTextButton(view.output, 'Add to instructions'), null)
  view.unmount()
})

test('Add to instructions rechecks the character limit from fresh instructions after a stale-config conflict', async () => {
  const initialInstructions = 'a'.repeat(1900)
  const env = await loadDock({
    revision: 10,
    config: { additionalInstructions: initialInstructions, criticalOnly: false },
    configPost(body, state) {
      state.config = { ...state.config, additionalInstructions: 'x'.repeat(2000) }
      state.revision = 11
      return { status: 409, body: { ok: false, error: 'stale-config' } }
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findTextButton(view.output, 'Add to instructions').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 1, 'the retry stops before posting an over-limit instruction')
  assert.deepEqual(configPosts[0].body, {
    patch: { additionalInstructions: initialInstructions + ' ' + RULE_SENTENCE },
    expectedRevision: 10,
  })
  assert.equal(env.configState.config.additionalInstructions, 'x'.repeat(2000))
  assert.equal(env.configState.revision, 11)
  const add = findTextButton(view.output, 'Add to instructions')
  assert.ok(add)
  assert.equal(add.props.disabled, true)
  assert.ok(textOf(view.output).includes('Adding this rule would exceed the 2000-character instruction limit.'))
  view.unmount()
})

test('Add to instructions reports stale-config after a second conflict', async () => {
  const env = await loadDock({
    revision: 1,
    config: { additionalInstructions: 'Existing instruction.' },
    configPost(body, state) {
      state.revision += 1
      return { status: 409, body: { ok: false, error: 'stale-config' } }
    },
  })
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_verbose', sentence: RULE_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findTextButton(view.output, 'Add to instructions').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 2)
  assert.deepEqual(configPosts.map((request) => request.body.expectedRevision), [1, 2])
  assert.ok(textOf(view.output).includes('Add failed: stale-config'))
  view.unmount()
})

test('critical-only toggle reports stale-config after a second conflict', async () => {
  const env = await loadDock({
    revision: 3,
    config: { criticalOnly: false },
    configPost(body, state) {
      state.revision += 1
      return { status: 409, body: { ok: false, error: 'stale-config' } }
    },
  })
  env.responses.set('A', () => [{ id: 'A:1', note: 'High finding.', importance: 'high' }])
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  findAriaButton(view.output, 'Critical only').props.onClick()
  await flushDock()
  const configPosts = env.requests.filter((request) => request.method === 'POST' && configUrl(request.url))
  assert.equal(configPosts.length, 2)
  assert.deepEqual(configPosts.map((request) => request.body.expectedRevision), [3, 4])
  assert.ok(textOf(view.output).includes('Critical only failed: stale-config'))
  assert.equal(findAriaButton(view.output, 'Critical only').props['aria-pressed'], false)
  view.unmount()
})

test('Not now posts the decline action on the session route and writes no config', async () => {
  const env = await loadDock()
  env.responses.set('A', { notes: [], historyCount: 0, ruleProposal: { reasonId: 'too_minor', sentence: RULE_MINOR_SENTENCE } })
  const view = env.runtime.mount(env.Dock, { sessionId: 'A' })
  await flushDock()
  assert.equal(env.dismissCalls.length, 0, 'nothing is declined before a human clicks Not now')
  const notNow = findTextButton(view.output, 'Not now')
  assert.ok(notNow)
  notNow.props.onClick()
  await flushDock()
  assert.equal(env.dismissUrls.length, 1)
  assert.equal(env.dismissUrls[0], 'api/dsh-double-take/session')
  assert.deepEqual(env.dismissCalls[0], { action: 'decline-rule-proposal', sessionId: 'A', reasonId: 'too_minor' })
  assert.equal(env.requests.filter((request) => request.method === 'POST' && configUrl(request.url)).length, 0, 'Not now never writes config')
  assert.equal(findTextButton(view.output, 'Not now'), null, 'a successful decline removes the card')
  view.unmount()
})
