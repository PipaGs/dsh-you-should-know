import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const SHIPPED = ['lib/core.js', 'lib/self-check.js', 'lib/review-profile.js', 'lib/review-strictness.js', 'lib/language.js', 'lib/feedback.js', 'lib/adaptive.js', 'lib/evidence.js', 'lib/explain.js', 'lib/update.js', 'lib/index.js', 'lib/client.js']
const PUBLIC = ['package.json', 'cordis.patch.yml', 'README.md', 'LICENSE']

async function read(path) {
  return await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
}

// Non-Latin script ranges: CJK/Kana, Hangul, Cyrillic, and Greek. English-only
// means these must never appear in shipped or public text, not just CJK.
const NON_LATIN = /[\u0370-\u03ff\u0400-\u04ff\u1100-\u11ff\u1f00-\u1fff\u3000-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/

/** Remove comments so prose about a forbidden shape never trips the scan. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

// Delivery shapes that would wake, steer, or rewrite the primary agent, or
// write into the conversation transcript. The plugin must contain none of them.
const FORBIDDEN = [
  { label: 'agent.steer call', pattern: /\.steer\s*\(/ },
  { label: 'agent.followup call', pattern: /\.followup\s*\(/ },
  { label: 'agent.inject call', pattern: /\bagents?\s*\.\s*inject\s*\(/ },
  { label: 'agent registry access', pattern: /ctx\.agents\b/ },
  { label: 'agent.ctx access', pattern: /\.agent\.ctx\b/ },
  { label: 'inbox access', pattern: /\binbox\b/i },
  { label: 'session append', pattern: /(session|sessions)\.(append|push)\s*\(/ },
  { label: 'transcript access', pattern: /transcript/i },
  { label: 'system prompt tooling', pattern: /systemPrompt/ },
  { label: 'tool registration', pattern: /tools\.register\s*\(/ },
  { label: 'conversation node registration', pattern: /conversation\.chat\.node/ },
  { label: 'idle waiting', pattern: /\.whenIdle\s*\(/ },
]

test('shipped sources contain no path that could deliver advice to the primary agent', async () => {
  for (const path of SHIPPED) {
    const source = stripComments(await read(path))
    for (const { label, pattern } of FORBIDDEN) {
      assert.equal(pattern.test(source), false, `${path} contains ${label} (${pattern})`)
    }
  }
})

test('the plugin uses only the sanctioned seams', async () => {
  const index = await read('lib/index.js')
  const core = await read('lib/core.js')
  const feedback = await read('lib/feedback.js')
  const client = await read('lib/client.js')
  const selfCheck = await read('lib/self-check.js')

  assert.ok(index.includes("ctx.on('session/event'"), 'host observes committed session events')
  assert.ok(core.includes('llm.stream('), 'reviewer call goes through the LLM service stream')
  assert.ok(index.includes('connection.fetch.register('), 'notes are served over the connection Fetch carrier')
  assert.ok(client.includes("'api/dsh-you-should-know/notes'"), 'the notes poll is document-relative for the Desktop app origin')
  assert.ok(client.includes("'api/dsh-you-should-know/dismiss'"), 'the dismiss post is document-relative for the Desktop app origin')
  assert.ok(client.includes("'api/dsh-you-should-know/history'"), 'the history read is document-relative for the Desktop app origin')
  assert.ok(client.includes("'api/dsh-you-should-know/self-check'"), 'the self-check call is document-relative for the Desktop app origin')
  assert.equal(client.includes("'/dsh-you-should-know/"), false, 'no origin-root absolute route remains in the browser half')
  assert.ok(index.includes('ROUTE_CAPABILITIES'), 'every route registers from the one shared capability table')
  assert.ok(selfCheck.includes("path: '/api/dsh-you-should-know/explain'"), 'Explain is served over one dedicated bounded route')
  assert.ok(selfCheck.includes("name: 'self-check'"), 'the diagnostics route is part of the shared capability table')
  assert.ok(core.includes('EPISODE_EVIDENCE_BEGIN'), 'the evidence capsule has explicit untrusted markers')
  assert.ok(core.includes('parseExplanation'), 'the explanation reply uses the strict bounded parser')
  assert.ok(client.includes('conversation.input.dock'), 'the card lives in the composer-adjacent slot')
  assert.ok(client.includes("ctx.slots.inject("), 'the card registers through the slot system')
  assert.ok(!client.includes('localStorage'), 'resolution state stays in the page, not shared storage')
  assert.ok(index.includes('topicMemory'), 'durable memory persists through the settings row')
  assert.equal(/writeFile|child_process|process\.env/.test(core + index + feedback), false)
})

test('the auth boundary stays host-owned: no no-auth route registration exists', async () => {
  const noAuthRegistration = [
    { label: 'raw web-server route registration', pattern: /webServer\.register\s*\(/ },
    { label: 'raw server route registration', pattern: /\bserver\.register\s*\(/ },
    { label: 'no-auth flag', pattern: /\bnoAuth\b/ },
    { label: 'requireAuth disabled', pattern: /requireAuth\s*:\s*false/ },
    { label: 'auth disabled', pattern: /auth\s*:\s*false/ },
    { label: 'skip-auth flag', pattern: /skipAuth/ },
  ]
  for (const path of ['lib/index.js', 'lib/self-check.js']) {
    const code = stripComments(await read(path))
    assert.ok(code.includes('connection.fetch.register(') || path !== 'lib/index.js', path + ' must reach the authenticated connection carrier')
    for (const { label, pattern } of noAuthRegistration) {
      assert.equal(pattern.test(code), false, path + ' must not add a no-auth route (' + label + ' ' + pattern + ')')
    }
  }
})

test('no shipped source reads, stores, or forwards a cookie, token, or auth header', async () => {
  const secretAccess = [
    { label: 'cookie jar read', pattern: /document\.cookie/ },
    { label: 'cookie accessor', pattern: /\.getCookie\s*\(/ },
    { label: 'authorization header', pattern: /authorization/i },
    { label: 'bearer token', pattern: /\bbearer\b/i },
    { label: 'set-cookie write', pattern: /set-cookie/i },
    { label: 'browser storage', pattern: /localStorage|sessionStorage/ },
    { label: 'process environment', pattern: /\bprocess\.env\b/ },
    { label: 'credentials omission', pattern: /credentials\s*:\s*['"]omit['"]/ },
  ]
  for (const path of SHIPPED) {
    const code = stripComments(await read(path))
    for (const { label, pattern } of secretAccess) {
      assert.equal(pattern.test(code), false, path + ' must not touch ' + label + ' (' + pattern + ')')
    }
  }
})

test('no shipped source can install, upgrade, or self-modify the plugin', async () => {
  const unsafe = [
    { label: 'plugin-manager install call', pattern: /installBundle/ },
    { label: 'plugin-manager access', pattern: /pluginManager/ },
    { label: 'child-process escape', pattern: /child_process/ },
    { label: 'package-manager invocation', pattern: /\b(?:pnpm|yarn)\b/ },
    { label: 'npm invocation', pattern: /\bnpm\s+(?:install|add|update|i)\b/ },
    // A regexp .exec() is not a shell escape; only the child-process APIs are.
    { label: 'shell execution', pattern: /\b(?:execSync|spawn|spawnSync)\s*\(/ },
    { label: 'profile file write', pattern: /writeFile/ },
    { label: 'browser storage', pattern: /localStorage/ },
  ]
  // The update checker is the only module that talks about installing; it must
  // not reach for any install or self-modify seam even in its own prose.
  for (const { label, pattern } of unsafe) {
    assert.equal(pattern.test(await read('lib/update.js')), false, 'lib/update.js contains ' + label + ' (' + pattern + ')')
  }
  // Every shipped file is scanned with comments removed, so a documented
  // command in prose never hides an executable path.
  for (const path of SHIPPED) {
    const code = stripComments(await read(path))
    for (const { label, pattern } of unsafe) {
      assert.equal(pattern.test(code), false, path + ' contains ' + label + ' (' + pattern + ')')
    }
  }
})

test('the browser half reaches files and the composer only through their public seams', async () => {
  const client = await read('lib/client.js')
  assert.ok(client.includes('openResource('), 'file navigation goes through the sidebar resource service')
  assert.ok(client.includes('dsh-resource://file/session/'), 'the file address follows the documented resource grammar')
  // Comments name the deferred-insertion seam to explain why it is not used;
  // the scan checks executable code only.
  const clientCode = stripComments(client)
  assert.ok(clientCode.includes('setDraft('), 'a draft edit goes through the public programmatic draft write')
  assert.equal(clientCode.includes('captureInsertion('), false, 'the deferred-insertion seam is not a programmatic draft write')
  assert.equal(clientCode.includes('insertText('), false, 'the deferred-insertion seam is not a programmatic draft write')
  for (const pattern of [/child_process/, /shell\.openPath/, /openExternal/, /window\.open/, /\bexec\s*\(/, /\bspawn\s*\(/, /\.submit\s*\(/]) {
    assert.equal(pattern.test(client), false, 'lib/client.js contains an escape hatch (' + pattern + ')')
  }
})

test('Add to chat can only compose the draft and never hands the action to the agent', async () => {
  const client = stripComments(await read('lib/client.js'))
  assert.ok(client.includes('Fix this reviewer finding:'), 'the actionless fallback is an imperative repair wrapper')
  assert.ok(client.includes('noteActionOf('), 'the action is the preferred draft source')
  for (const { label, pattern } of FORBIDDEN) {
    assert.equal(pattern.test(client), false, 'Add to chat must not reach the agent: ' + label)
  }
  assert.equal(/\.submit\s*\(/.test(client), false, 'Add to chat must not auto-send the draft')
})

test('the English-only scan rejects Cyrillic, Greek, and CJK text', () => {
  for (const sample of ['Привет', 'Ελληνικά', '日本語', '한국어']) {
    assert.equal(NON_LATIN.test(sample), true, `${sample} must be flagged as non-English`)
  }
  assert.equal(NON_LATIN.test('plain english text'), false)
})

test('public-facing text stays English-only and free of unrelated project references', async () => {
  const unrelated = [/\bozon\b/i, /chatgpt/i, /new-reg-ozon/i, /\bloto\b/i, /\bairo\b/i, /O-komplex/i, /immutable evidence/i]
  for (const path of [...SHIPPED, ...PUBLIC]) {
    const source = await read(path)
    assert.equal(NON_LATIN.test(source), false, `${path} contains non-English text`)
    for (const pattern of unrelated) {
      assert.equal(pattern.test(source), false, `${path} references an unrelated project (${pattern})`)
    }
  }
})

test('the bundled row leaves the reviewer route to adaptive discovery', async () => {
  const patch = await read('cordis.patch.yml')
  assert.equal(/^\s*provider\s*:/m.test(patch), false, 'the bundled row must not pin a provider')
  assert.equal(/^\s*model\s*:/m.test(patch), false, 'the bundled row must not pin a model')
})

test('the manifest declares the bundle, the client half, and no build step', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.name, 'dsh-you-should-know')
  assert.equal(manifest.version, '0.7.0')
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.dsh.manifestVersion, 1)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.exports['./client'], './lib/client.js')
  assert.equal(manifest.scripts.prepare, undefined, 'a git install must not need a build')
  assert.equal(manifest.dependencies, undefined, 'the plugin must stay dependency-free')
  for (const file of ['lib', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(file), `files must include ${file}`)
  }
})
