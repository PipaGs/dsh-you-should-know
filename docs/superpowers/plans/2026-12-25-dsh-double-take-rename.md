# Double Take Rename Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename the package and product from `dsh-you-should-know` to Double Take (`dsh-double-take`) at version 0.8.0, including settings row id, ownership key, routes, slots, UI copy, tests, and current docs, with no behavior change and no backwards compatibility.

**Architecture:** Apply the approved naming map in dependency order: package/repository metadata, host identity and settings key, route namespace, client identifiers and copy, version mirrors, current docs, then whole-repository gates. Tests import the committed `lib/*.js`; every source edit is followed by `npm run build`, and no `lib` file is edited by hand. The migration is only documented in README; runtime code has no fallback to the old row id and no old route alias.

**Tech Stack:** TypeScript `7.0.2` compiled to committed ESM `lib/*.js`, Node `>=22.19.0`, native `node:test`, npm scripts, a schemastery `Config` schema exported by the host half, and a small VM-loaded browser bundle.

**Spec:** [docs/superpowers/specs/2026-12-25-dsh-double-take-rename-design.md](../specs/2026-12-25-dsh-double-take-rename-design.md) (approved; read it, do not modify it).

## Global Constraints

- Work in `/Users/pipags/work/dsh-you-should-know/.agents/worktrees/ysk-feedback-memory/.agents/worktrees/ysk-double-take` on branch `ysk-double-take`, baseline HEAD `8c8b033c8e23e2f882c2bca1dec457dcbd993a93`.
- Implementation work does not commit, push, tag, or rename the GitHub repository, and does not publish to npm. Publication is a later release-stage step (after the four mandatory gates and after the GitHub rename and 0.8.0 release).
- Historical artifacts stay byte-identical: `docs/harness-reports/**`, `docs/upstream/**`, and existing files under `docs/superpowers/specs` and `docs/superpowers/plans`. Claude Code's upstream feature name **You should know** stays as written (for example `README.md:7` and `docs/upstream/**`).
- No behavior change: gating, reviewer calls, budgets, defaults, route payloads, config schema, persisted values, `exports`, and the `dsh` manifest block stay identical.
- No fallback to the old row id, no automatic migration or migration tool, no old-route aliases, no profile-file access from plugin code, and no supported coexistence of old and new packages.
- Identifiers are exactly: package and host plugin name `dsh-double-take`; version `0.8.0`; repository `PipaGs/dsh-double-take`; route namespace `/api/dsh-double-take/*`; client module loader id `dsh-double-take`; dock slot id `double-take`; config slot key `dsh-double-take`; header action id `dsh-double-take`; mode radio group `double-take-mode`; settings `ROW_ID` and default `rowId` `double-take`; `OWNER_KEY` `Symbol.for('dsh-double-take.reviewer-owner')`; bundle patch row id `double-take` and name `dsh-double-take`; `UPDATE_REPO` `PipaGs/dsh-double-take`.
- Visible brand is **Double Take**: card title `Double Take`, critical title `Double Take · critical`, digest heading `Double Take · N notes on <path>`, settings heading `Double Take`, and aria labels `Double Take`.
- The old namespace (`you-should-know` or `dsh-you-should-know`) may appear only in README migration text and historical artifacts. It must not remain in `src/**`, `lib/**`, `scripts/**`, `package.json`, `cordis.patch.yml`, `docs/reference.md`, or README outside the migration section.
- Edit `src/**/*.ts`; run `npm run build`; never hand-edit `lib/**/*.js`. Tests import `lib/*.js`, so always build after a source edit before running tests.
- Mandatory final gates, in this order: `npm run build` then `npm run check`, `npm test`, `npm run smoke:local`, `git diff --check`. `npm run smoke:install` is an implementation check after the GitHub repository rename, not a gate; run it when the repository is renamed and network permits, otherwise report it as not run.
- npm publication is release-stage work only: publish `dsh-double-take@0.8.0` to the public npm registry. Never publish under the old name `dsh-you-should-know`; that name belongs to an unrelated package owner. Publication changes no package content, files, or exports.
- npm CLI authentication is not configured or assumed for this plan. Do not add credentials, tokens, or auth configuration to the repository. If `npm publish` cannot authenticate, stop and report; do not change code, package content, or work around authentication.

## Review Focus

1. Existing profile override keeps the old `id`, keeps only the old `name`, or omitted `name` -> the new bundle row does not match; the plugin must start from bundle defaults, must not read the old row and must not crash. Pinned by Task 2 (`rename acceptance: host plugin identity, settings row, and ownership key`) and Task 6 (`rename acceptance: README migration steps and current docs`).
2. A stale browser page still calls the old route namespace -> the host returns 404 and registers no old alias. Pinned by Task 3 (new self-check registry test and `rename acceptance: route registry and client URLs use the new namespace only`).
3. The old package is left installed next to the new one -> the new `OWNER_KEY` does not see the old reviewer and both can run. Pinned by Task 2 (ownership symbol test) and Task 6 (README remove-first warning assertion).
4. A partial rename leaks the old namespace into shipped `lib`, scripts, package metadata, or current docs -> `rename acceptance: no old namespace outside migration text and historical artifacts` in Task 1, made green by Tasks 1-6 and run by Task 7.
5. The migration edit drops the config, update metadata, or `topicMemory`, or adds a new row -> README must require editing both keys in the same row and keeping the whole config block. Pinned by Task 6 (`rename acceptance: README migration steps and current docs`).

## Test conventions and acceptance matrix

- Tests are plain JavaScript under `test/` and run with `node --test`. All runtime tests import `../lib/*.js`; test edits expect the new identifiers before the source is changed, so the first targeted run is red.
- Task 1 writes `test/rename-acceptance.test.js` once. Its eight cases are the rename acceptance matrix. They are intentionally red for later tasks until their deliverable lands. Each task reruns the case it owns; Task 7 runs the whole file.
- Versions keep one source of truth: `package.json:3`, `src/index.ts:129`, `PLUGIN_VERSION` in `lib/index.js`, and the README/reference samples. Task 5 moves all of them together.

---

### Task 1: Package identity, repository URLs, and bundle row

**Files:**
- Modify: `package.json` (line 2 name; lines 7-14 repository/homepage/bugs; leave line 3 version for Task 5)
- Modify: `src/update.ts` (line 1 header comment; line 23 `UPDATE_REPO`)
- Modify: `cordis.patch.yml` (line 1 comment; lines 17-18 example; lines 36-37 bundle row)
- Modify: `scripts/install-smoke.mjs` (line 26 `REPO`)
- Modify: `scripts/local-install-smoke.mjs` (lines 23, 33, 45, 210, 315)
- Modify: `scripts/note-voice-eval-deepseek.mjs` (line 36 `DEEPSEEK_USER_AGENT`)
- Test: `test/rename-acceptance.test.js` (create, full matrix below)
- Test: `test/install-discovery.test.js` (lines 5-6 constants `REPO` and `NAME`)
- Test: `test/update.test.js` (lines 94-105, 298, 509 install-address assertions)
- Test: `test/invariant.test.js` (line 191 manifest name; leave version line 192 for Task 5)
- Test: `test/client-ui.test.js` (lines 2084, 2205, 2219, 2235 install-address fixtures only)
- Test: `test/self-check.test.js` (lines 51, 149, 183-191 `installSpec` fixtures only)
- Test: `test/update-route.test.js` (line 72 `installSpec` fixture only)
- Test: `test/plugin.test.js` (line 438 conditional self-check install-address regex only)

**Interfaces:**
- Consumes: baseline manifest, update-checker constants, install-smoke scripts, and the existing test doubles.
- Produces: `manifest.name = 'dsh-double-take'`, repository URLs pointing at `PipaGs/dsh-double-take`, `UPDATE_REPO = 'PipaGs/dsh-double-take'` (so `UPDATE_GIT_URL`, `TAG_DISCOVERY_COMMAND`, and `installSpec()` derive the new URL), bundle row `{ id: 'double-take', name: 'dsh-double-take' }`, and `test/rename-acceptance.test.js`.

- [ ] **Step 1: Create the acceptance matrix and move repository-address test expectations to the new values**

Create `test/rename-acceptance.test.js` with exactly these eight tests:

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { ROUTE_CAPABILITIES, SELF_CHECK_PATH } from '../lib/self-check.js'
import { name as PLUGIN_NAME, PLUGIN_VERSION } from '../lib/index.js'

const MIGRATION_HEADING = '### Upgrade to Double Take 0.8.0 (manual migration)'

async function read(path) {
  return await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
}

function migrationSection(readme) {
  const at = readme.indexOf(MIGRATION_HEADING)
  assert.notEqual(at, -1, 'README carries the migration heading')
  const rest = readme.slice(at + MIGRATION_HEADING.length)
  const next = rest.search(/\n#{2,3} /)
  return rest.slice(0, next === -1 ? rest.length : next)
}

function outsideMigration(readme) {
  const at = readme.indexOf(MIGRATION_HEADING)
  assert.notEqual(at, -1, 'README carries the migration heading')
  const rest = readme.slice(at + MIGRATION_HEADING.length)
  const next = rest.search(/\n#{2,3} /)
  const end = next === -1 ? readme.length : at + MIGRATION_HEADING.length + next
  return readme.slice(0, at) + readme.slice(end)
}

test('rename acceptance: package name and repository metadata', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.name, 'dsh-double-take')
  assert.equal(manifest.repository.url, 'git+https://github.com/PipaGs/dsh-double-take.git')
  assert.equal(manifest.homepage, 'https://github.com/PipaGs/dsh-double-take#readme')
  assert.equal(manifest.bugs.url, 'https://github.com/PipaGs/dsh-double-take/issues')
  assert.deepEqual(Object.keys(manifest.exports), ['.', './client', './core', './cordis.patch.yml', './package.json'])
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
})

test('rename acceptance: bundle patch row id and name', async () => {
  const patch = await read('cordis.patch.yml')
  assert.match(patch, /^\s*- id: double-take$/m)
  assert.match(patch, /^\s+name: dsh-double-take$/m)
  assert.equal(patch.includes('you-should-know'), false)
})

test('rename acceptance: host plugin identity, settings row, and ownership key', async () => {
  const index = await read('lib/index.js')
  const core = await read('lib/core.js')
  assert.equal(PLUGIN_NAME, 'dsh-double-take')
  assert.match(index, /const ROW_ID = 'double-take'/)
  assert.match(core, /rowId = 'double-take'/)
  assert.ok(index.includes("Symbol.for('dsh-double-take.reviewer-owner')"))
  assert.equal(index.includes('you-should-know'), false)
  assert.equal(core.includes('you-should-know'), false)
})

test('rename acceptance: route registry and client URLs use the new namespace only', async () => {
  const expected = [
    '/api/dsh-double-take/notes',
    '/api/dsh-double-take/history',
    '/api/dsh-double-take/dismiss',
    '/api/dsh-double-take/status',
    '/api/dsh-double-take/session',
    '/api/dsh-double-take/explain',
    '/api/dsh-double-take/config',
    '/api/dsh-double-take/update',
    '/api/dsh-double-take/self-check',
  ]
  assert.equal(SELF_CHECK_PATH, '/api/dsh-double-take/self-check')
  assert.deepEqual(ROUTE_CAPABILITIES.map((capability) => capability.path), expected)
  const client = await read('lib/client.js')
  for (const path of expected.filter((path) => !path.endsWith('/status'))) {
    assert.ok(client.includes(path.slice(1)), `client calls ${path.slice(1)}`)
  }
  for (const text of [client, await read('lib/self-check.js')]) {
    assert.equal(text.includes('/api/dsh-you-should-know/'), false)
    assert.equal(text.includes('api/dsh-you-should-know/'), false)
  }
  assert.equal(client.includes('/dsh-you-should-know/'), false)
})

test('rename acceptance: client identifiers and Double Take brand copy', async () => {
  const client = await read('lib/client.js')
  assert.ok(client.includes("id: 'dsh-double-take'"))
  assert.ok(client.includes("name: 'dsh-double-take'"))
  assert.ok(client.includes("id: 'double-take'"))
  assert.ok(client.includes("key: 'dsh-double-take'"))
  assert.ok(client.includes("name: 'double-take-mode'"))
  assert.ok(client.includes("'Double Take'"))
  assert.ok(client.includes("'Double Take · critical'"))
  assert.ok(client.includes('Double Take · ${group.notes.length} notes on ${group.path}'))
  assert.equal(/You [Ss]hould [Kk]now/.test(client), false)
})

test('rename acceptance: 0.8.0 version mirrors', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.version, '0.8.0')
  assert.equal(PLUGIN_VERSION, '0.8.0')
  const readme = await read('README.md')
  assert.ok(readme.includes('Version `0.8.0`'), 'README status line names 0.8.0')
  for (const path of ['README.md', 'docs/reference.md']) {
    const text = await read(path)
    for (const field of ['pluginVersion', 'runtimeVersion', 'installedVersion', 'currentVersion']) {
      assert.ok(text.includes('"' + field + '": "0.8.0"'), `${path} ${field} names 0.8.0`)
    }
  }
})

test('rename acceptance: README migration steps and current docs', async () => {
  const readme = await read('README.md')
  assert.ok(readme.startsWith('# Double Take\n'))
  const section = migrationSection(readme)
  assert.ok(section.includes('remove the old package before installing the new one'))
  assert.ok(section.includes('`OWNER_KEY` does not recognize the old plugin, so both reviewers can run at once'))
  for (const fragment of [
    'dsh plugin --profile <profile> remove dsh-you-should-know',
    'dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.8.0',
    '`id: you-should-know` -> `id: double-take`',
    '`name: dsh-you-should-know` -> `name: dsh-double-take`',
    'Keep the whole `config` block, including `topicMemory`',
    'Do not add a new row',
    'Restart the DSH host or reload the profile, then reload the browser page',
  ]) {
    assert.ok(section.includes(fragment), `migration section states: ${fragment}`)
  }
  assert.ok(readme.includes('*You Should Know*'), 'Claude Code feature name stays')
  assert.equal((await read('docs/reference.md')).includes('you-should-know'), false)
  assert.equal(outsideMigration(readme).includes('you-should-know'), false)
})

test('rename acceptance: no old namespace outside migration text and historical artifacts', async () => {
  const files = ['package.json', 'cordis.patch.yml', 'docs/reference.md']
  for (const dir of ['src', 'lib', 'scripts']) {
    for (const name of await readdir(new URL(`../${dir}/`, import.meta.url))) {
      if (dir === 'scripts' ? name.endsWith('.mjs') : true) files.push(`${dir}/${name}`)
    }
  }
  for (const path of files) {
    const text = await read(path)
    assert.equal(text.includes('you-should-know'), false, `${path} still contains the old namespace`)
  }
  assert.equal(outsideMigration(await read('README.md')).includes('you-should-know'), false, 'README outside migration still names the old namespace')
})
```

In existing tests, change only the expected repository slug to `PipaGs/dsh-double-take` and package name to `dsh-double-take`: `test/install-discovery.test.js:5-6`, every old GitHub URL in `test/update.test.js` (lines 94-105, 298, 509), the manifest name in `test/invariant.test.js:191`, the GitHub install-address fixtures in `test/client-ui.test.js:2084,2205,2219,2235`, `test/self-check.test.js:51,149,183-191`, and `test/update-route.test.js:72`. In `test/plugin.test.js:438`, change the conditional self-check install-address regex to `/^github:PipaGs\/dsh-double-take#v\d+\.\d+\.\d+$/` so it requires the new repository name. Leave all version literals unchanged in this task.

- [ ] **Step 2: Run the red tests**

Run: `node --test --test-name-pattern="rename acceptance: package name and repository metadata|rename acceptance: bundle patch row id and name" test/rename-acceptance.test.js`
Expected: FAIL; `manifest.name` is still `dsh-you-should-know` and the patch still names the old row.

Run: `node --test --test-name-pattern="package name is the dependency key|first GitHub install|bare default-branch|tag-pinned spec" test/install-discovery.test.js`
Expected: FAIL on the old `package.json` name.

Run: `node --test test/update.test.js`
Expected: FAIL because `UPDATE_REPO`, `UPDATE_GIT_URL`, `TAG_DISCOVERY_COMMAND`, and `installSpec()` still return the old repository.

- [ ] **Step 3: Apply the package, bundle, script, and update-repository renames**

Set `package.json` `name` to `dsh-double-take`; repository url to `git+https://github.com/PipaGs/dsh-double-take.git`; homepage to `https://github.com/PipaGs/dsh-double-take#readme`; bugs url to `https://github.com/PipaGs/dsh-double-take/issues`. Keep version `0.7.0` until Task 5.

In `src/update.ts`, change the header comment to `// Update checking for dsh-double-take.` and set `export const UPDATE_REPO = 'PipaGs/dsh-double-take'`. Leave the derived constants and the update logic unchanged.

In `cordis.patch.yml`, change line 1 to `# dsh-double-take installs one quiet reviewer row.`, the commented example to `- id: double-take` / `name: dsh-double-take`, and the actual bundle row to `id: double-take` / `name: dsh-double-take`. Keep all config defaults and comments about behavior unchanged.

In `scripts/install-smoke.mjs`, set `const REPO = 'PipaGs/dsh-double-take'`. In `scripts/local-install-smoke.mjs`, set `const NAME = 'dsh-double-take'`, replace every old repository slug in the header usage and install-spec example, and set the scratch package name to `dsh-double-take-local-smoke` and the bundle envelope regex to `/\bid:\s*'dsh-double-take'/`. In `scripts/note-voice-eval-deepseek.mjs`, set the user agent to `dsh-double-take-note-voice-eval/1 (+https://github.com/PipaGs/dsh-double-take)`.

- [ ] **Step 4: Build `lib`**

Run: `npm run build`
Expected: exit 0; `lib/update.js` now carries the new repository constant and UA/comment strings; no hand edits.

- [ ] **Step 5: Run the green tests**

Run: `node --test --test-name-pattern="rename acceptance: package name and repository metadata|rename acceptance: bundle patch row id and name" test/rename-acceptance.test.js`
Expected: PASS (2 tests). The other acceptance cases stay red for their owning tasks.

Run: `node --test test/update.test.js`
Expected: PASS.

Run: `node --test --test-name-pattern="package name is the dependency key|first GitHub install|bare default-branch|tag-pinned spec" test/install-discovery.test.js`
Expected: PASS (4 tests). The README install-address case stays red until Task 5 updates the address and Task 6 finishes docs.

Run: `node --test --test-name-pattern="manifest declares" test/invariant.test.js`
Expected: PASS.

---

### Task 2: Host plugin identity, settings row id, ownership key, and labels

**Files:**
- Modify: `src/index.ts` (line 1 header; line 125 `name`; line 176 `ROW_ID`; line 184 `OWNER_KEY`; line 210 log prefix; lines 386 and 495 effect labels; leave line 129 `PLUGIN_VERSION` for Task 5)
- Modify: `src/core.ts` (line 1 header; line 3594 default `rowId`)
- Modify: `src/runtime.ts` (line 1 header)
- Modify: `src/review-profile.ts` (line 1 header)
- Test: `test/config.test.js` (line 6 `ROW_ID`)
- Test: `test/plugin.test.js` (lines 114-116 package-name assertion; settings keys at lines 1109, 1210, 1325, 1364, 1416, 1444, 1463; ownership test at lines 1036-1060)
- Test: `test/update-route.test.js` (line 220 settings key)

**Interfaces:**
- Consumes: the existing plugin `apply`, settings service interface (`update(rowId, patch)` / `replace(rowId, section)`), and `createConfigHandlers` options.
- Produces: `export const name = 'dsh-double-take'`; module-private `ROW_ID = 'double-take'`; `OWNER_KEY = Symbol.for('dsh-double-take.reviewer-owner')`; `createConfigHandlers` default option `rowId = 'double-take'`; warning prefix `[dsh-double-take]`; effect labels `dsh-double-take: teardown` and `` `dsh-double-take: ${route.path} Fetch route` ``. No old row-id fallback is introduced.

- [ ] **Step 1: Move the settings assertions and ownership test to the new key scheme**

Change `test/config.test.js:6` to `const ROW_ID = 'double-take'`. In `test/plugin.test.js:114-116` (`the plugin exports the package name`), change `assert.equal(name, 'dsh-you-should-know')` to `assert.equal(name, 'dsh-double-take')`. In `test/plugin.test.js`, replace the settings keys `'you-should-know'` at lines 1109, 1210, 1325, 1364, 1416, 1444, 1463 with `'double-take'`. In `test/update-route.test.js:220`, change the preserved replace key to `'double-take'`.

In `test/plugin.test.js` ownership test, after the first `firstModule.apply(...)` and its listener assertion, add:
```js
  assert.notEqual(globalThis[Symbol.for('dsh-double-take.reviewer-owner')], undefined, 'the new ownership symbol is claimed')
  assert.equal(globalThis[Symbol.for('dsh-you-should-know.reviewer-owner')], undefined, 'the old ownership symbol is unused')
```
After `first.disposeAll()` (before the third `secondModule.apply(...)`), add:
```js
  assert.equal(globalThis[Symbol.for('dsh-double-take.reviewer-owner')], undefined, 'the released new symbol is cleared')
```

- [ ] **Step 2: Run the red tests**

Run: `node --test --test-name-pattern="rename acceptance: host plugin identity, settings row, and ownership key" test/rename-acceptance.test.js`
Expected: FAIL; the exported plugin name, `ROW_ID`, `OWNER_KEY`, and core default `rowId` still use the old values.

Run: `node --test --test-name-pattern="the plugin exports the package name|ownership is a process-global" test/plugin.test.js`
Expected: FAIL because the exported plugin name still reports `dsh-you-should-know` and the new ownership symbol is not claimed.

Run: `node --test --test-name-pattern="POST automatic clears the pinned route|POST pinned validates through resolveModelInfo" test/config.test.js`
Expected: FAIL because settings writes still record `you-should-know`.

- [ ] **Step 3: Implement the host identity and key changes**

In `src/index.ts`: header `// Host half of dsh-double-take.`; `export const name = 'dsh-double-take'`; `const ROW_ID = 'double-take'`; `const OWNER_KEY = Symbol.for('dsh-double-take.reviewer-owner')`; `console.warn(`[dsh-double-take] ${message}`)`; teardown label `'dsh-double-take: teardown'`; route effect label `` `dsh-double-take: ${route.path} Fetch route` ``. Do not add any alternate constant or fallback lookup for the old id.

In `src/core.ts`, change the header to `// Core of dsh-double-take.` and the `createConfigHandlers` destructuring default to `rowId = 'double-take'`. In `src/runtime.ts` and `src/review-profile.ts`, change the header comment product name to `dsh-double-take`.

- [ ] **Step 4: Build `lib`**

Run: `npm run build`
Expected: exit 0; `lib/index.js` contains `name = 'dsh-double-take'`, `ROW_ID = 'double-take'`, and `Symbol.for('dsh-double-take.reviewer-owner')`; `lib/core.js` contains `rowId = 'double-take'`.

- [ ] **Step 5: Run the green tests**

Run: `node --test --test-name-pattern="rename acceptance: host plugin identity, settings row, and ownership key" test/rename-acceptance.test.js`
Expected: PASS.

Run: `node --test --test-name-pattern="POST automatic clears the pinned route|POST pinned validates through resolveModelInfo" test/config.test.js`
Expected: PASS.

Run: `node --test --test-name-pattern="the plugin exports the package name|ownership is a process-global|config route is writable" test/plugin.test.js`
Expected: PASS.

Run: `node --test --test-name-pattern="an automatic reviewer save preserves the live update state" test/update-route.test.js`
Expected: PASS.

---

### Task 3: Route namespace, self-check registry, and client URLs

**Files:**
- Modify: `src/self-check.ts` (line 1 header; line 27 `SELF_CHECK_PATH`; lines 42-50 nine `ROUTE_CAPABILITIES` paths)
- Modify: `src/client.ts` (lines 37-44 eight URL constants; leave every other edit to Task 4)
- Test: `test/self-check.test.js` (lines 17-25 `EXPECTED_ROUTES`; line 65 `SELF_CHECK_PATH`; add the no-alias test below)
- Test: `test/client-hooks.test.js` (all route URLs: lines 221, 224, 501, 508, 561, 660)
- Test: `test/client-ui.test.js` (replace every `api/dsh-you-should-know/` and `/api/dsh-you-should-know/` URL; leave `CARD_KEY` at line 10 and brand strings for Task 4)
- Test: `test/config.test.js` (all remaining old route URLs)
- Test: `test/core.test.js` (all old URL fixtures from line 722 onward)
- Test: `test/feedback-route.test.js` (all old route URLs)
- Test: `test/plugin.test.js` (all old route URLs, including the self-check request URLs)
- Test: `test/recent-check-diagnostics.test.js` (all old route URLs)
- Test: `test/update-route.test.js` (all old route URLs)
- Test: `test/invariant.test.js` (lines 59-66 route assertions; line 63 negative check becomes `'/dsh-double-take/'`)

**Interfaces:**
- Consumes: `ROUTE_CAPABILITIES`, `SELF_CHECK_PATH`, and the eight client-side document-relative route constants (`api/dsh-double-take/*`).
- Produces: `SELF_CHECK_PATH = '/api/dsh-double-take/self-check'`; `ROUTE_CAPABILITIES` with exactly the nine paths `/api/dsh-double-take/{notes,history,dismiss,status,session,explain,config,update,self-check}` and unchanged names, methods, and `requestBody` modes; client constants for notes, history, dismiss, config, session, update, explain, and self-check use `api/dsh-double-take/*`. No old path is registered.

- [ ] **Step 1: Update route expectations and add the no-alias registry test**

In `test/self-check.test.js`, update `EXPECTED_ROUTES` to the nine new paths, update `SELF_CHECK_PATH` to `/api/dsh-double-take/self-check`, and add:
```js
test('the route registry exposes only the new namespace and no old alias', () => {
  for (const capability of ROUTE_CAPABILITIES) {
    assert.equal(capability.path.startsWith('/api/dsh-double-take/'), true, capability.name + ' uses the new namespace')
    assert.equal(capability.path.includes('you-should-know'), false, capability.name + ' has no old alias')
  }
  assert.equal(SELF_CHECK_PATH, '/api/dsh-double-take/self-check')
})
```

In the remaining test files listed above, replace every old route namespace with the new one. In `test/core.test.js`, `test/feedback-route.test.js`, `test/recent-check-diagnostics.test.js`, and `test/update-route.test.js`, replace `you-should-know` with `double-take` inside all URL strings. In `test/client-ui.test.js` this task changes route URLs only; do not yet change `CARD_KEY` or visible brand assertions. In `test/plugin.test.js` this task changes route URLs only; row keys were handled in Task 2 and version literals stay for Task 5.

- [ ] **Step 2: Run the red tests**

Run: `node --test --test-name-pattern="rename acceptance: route registry and client URLs use the new namespace only" test/rename-acceptance.test.js`
Expected: FAIL; `SELF_CHECK_PATH` and `ROUTE_CAPABILITIES` still use `/api/dsh-you-should-know/...`.

Run: `node --test --test-name-pattern="the shared capability table is the single registration source|route registry exposes only" test/self-check.test.js`
Expected: FAIL on old `/api/dsh-you-should-know/*` paths.

- [ ] **Step 3: Implement the new route namespace**

In `src/self-check.ts`, set `export const SELF_CHECK_PATH = '/api/dsh-double-take/self-check'` and change all nine `ROUTE_CAPABILITIES` paths to `/api/dsh-double-take/<name>`, keeping names, methods, request-body modes, and order exactly as in section 5 of the spec. Update only the header comment name.

In `src/client.ts`, change the eight constants on lines 37-44 to `api/dsh-double-take/notes`, `api/dsh-double-take/history`, `api/dsh-double-take/dismiss`, `api/dsh-double-take/config`, `api/dsh-double-take/session`, `api/dsh-double-take/update`, `api/dsh-double-take/explain`, and `api/dsh-double-take/self-check`. The status route is host-only and has no client constant. Register no aliases.

- [ ] **Step 4: Build `lib`**

Run: `npm run build`
Expected: exit 0; `lib/self-check.js` and `lib/client.js` carry only the new route namespace.

- [ ] **Step 5: Run the green tests**

Run: `node --test --test-name-pattern="rename acceptance: route registry and client URLs use the new namespace only" test/rename-acceptance.test.js`
Expected: PASS.

Run: `node --test test/self-check.test.js test/config.test.js test/core.test.js test/feedback-route.test.js test/recent-check-diagnostics.test.js test/update-route.test.js test/invariant.test.js`
Expected: PASS. These suites cover the shared registry, both halves' route calls, and the no-old-alias assertions.

Run: `node --test --test-name-pattern="the plugin registers the config route|ownership is a process-global" test/plugin.test.js`
Expected: PASS for the route and ownership cases; unrelated client suites remain red until Task 4.

---

### Task 4: Client identifiers, slots, radio group, and Double Take copy

**Files:**
- Modify: `src/client.ts` (line 1 header; line 5 comment; line 11 loader id; lines 1137, 1179, 1959, 1978 aria labels/card titles/digest heading; line 2395 settings heading; lines 2402 and 2412 radio group name; line 2841 plugin name; line 2857 dock slot id; line 2884 config slot key; line 2895 header action id)
- Test: `test/client.test.js` (lines 47, 57, 86 identifiers)
- Test: `test/client-ui.test.js` (line 10 `CARD_KEY`; brand assertions at lines 441, 1866, 1905, 1907, 3166, 3299; add the radio-group test below)

**Interfaces:**
- Consumes: the client `window.__ModuleLoader__.load({ id, factory })` envelope, slot registrations, and `HostContext` from `src/client.ts`.
- Produces: loader id and plugin name `dsh-double-take`; dock slot id `double-take`; config slot key `dsh-double-take`; header action id `dsh-double-take`; radio group name `double-take-mode`; visible copy `Double Take`, `Double Take · critical`, `Double Take · N notes on <path>`, settings heading `Double Take`, and aria label `Double Take`. The embedded aria label `Related note` stays unchanged.

- [ ] **Step 1: Update client identifier and brand expectations, and add a radio-group test**

In `test/client.test.js`, change the loader id, module name, and dock slot id assertions as follows: line 47 `registrations[0].id` is `'dsh-double-take'`; line 57 `mod.name` is `'dsh-double-take'`; line 86 `registrationsSeen[0].spec.id` is `'double-take'`.

In `test/client-ui.test.js`, change `CARD_KEY` to `'dsh-double-take'`, and change every visible-brand expectation to Double Take: `/Double Take/` at line 441, `findByAria(..., 'Double Take')` at lines 1866 and 1907, `/Double Take/` at line 1905, and the digest header template at lines 3166 and 3299 to `` `Double Take · ${count} notes on ${path}` ``. Add:
```js
test('the settings mode radios use the double-take radio group name', async () => {
  const env = await loadBundle({ backend: configBackend() })
  const view = env.runtime.mount(env.cardComponent().component, { connection: env.connection })
  await flushAsync()
  const radios = findAll(view.output, 'input').filter((node) => node.props.type === 'radio')
  assert.equal(radios.length, 2)
  assert.deepEqual(radios.map((node) => node.props.name), ['double-take-mode', 'double-take-mode'])
  view.unmount()
})
```

- [ ] **Step 2: Run the red tests**

Run: `node --test --test-name-pattern="rename acceptance: client identifiers and Double Take brand copy" test/rename-acceptance.test.js`
Expected: FAIL; `lib/client.js` still has old ids, old radio name, and old brand text.

Run: `node --test test/client.test.js`
Expected: FAIL on the old loader id, module name, and dock slot id.

Run: `node --test --test-name-pattern="the settings card refreshes once on mount|an empty session stays empty|a real note appears as soon as the poll reports one|the settings mode radios use" test/client-ui.test.js`
Expected: FAIL on old visible copy and radio-group name.

- [ ] **Step 3: Implement the client identifiers and copy**

In `src/client.ts`: header `// Browser half of dsh-double-take.`; line 5 comment says `"Double Take" note card`; line 11 `id: 'dsh-double-take'`; line 1137 non-embedded aria label `'Double Take'`; line 1179 titles `'Double Take · critical'` and `'Double Take'`; line 1959 aria label `'Double Take'`; line 1978 digest heading `` `Double Take · ${group.notes.length} notes on ${group.path}` ``; line 2395 settings heading `'Double Take'`; lines 2402 and 2412 radio `name: 'double-take-mode'`; line 2841 plugin `name: 'dsh-double-take'`; line 2857 dock slot `id: 'double-take'`; line 2884 config slot `key: 'dsh-double-take'`; line 2895 header action `id: 'dsh-double-take'`. Leave `order: 15`, slot names, inject contracts, action labels, and behavior unchanged.

- [ ] **Step 4: Build `lib`**

Run: `npm run build`
Expected: exit 0; `lib/client.js` registers `dsh-double-take`, uses slot id `double-take` and key `dsh-double-take`, and contains the new visible copy.

- [ ] **Step 5: Run the green tests**

Run: `node --test --test-name-pattern="rename acceptance: client identifiers and Double Take brand copy" test/rename-acceptance.test.js`
Expected: PASS.

Run: `node --test test/client.test.js test/client-ui.test.js test/client-hooks.test.js`
Expected: PASS.

---

### Task 5: Release version 0.8.0 alignment

**Files:**
- Modify: `package.json` (line 3 version to `0.8.0`)
- Modify: `src/index.ts` (line 129 `PLUGIN_VERSION`)
- Modify: `README.md` (line 11 status line; line 76 install address; lines 202-207 self-check sample)
- Modify: `docs/reference.md` (lines 225-232 self-check sample)
- Test: `test/release-consistency.test.js` (lines 40-41 `CURRENT` and `PREVIOUS`; line 81 pinned install address)
- Test: `test/update-route.test.js` (line 257 manifest version literal)
- Test: `test/invariant.test.js` (line 192 manifest version literal)
- Test: `test/plugin.test.js` (lines 399-401 self-check version literals)

**Interfaces:**
- Consumes: `PLUGIN_VERSION` from `lib/index.js`, `manifest.version` from `package.json`, and the release-consistency gate's `CURRENT`/`PREVIOUS` constants.
- Produces: version `0.8.0` in `package.json`, `PLUGIN_VERSION`, README status and self-check sample, and `docs/reference.md` self-check sample; `CURRENT = '0.8.0'` and `PREVIOUS = '0.7.0'` (one minor step).

- [ ] **Step 1: Move the version expectations and release-gate constants to 0.8.0**

In `test/release-consistency.test.js`, set `const CURRENT = '0.8.0'` and `const PREVIOUS = '0.7.0'`, and change the pinned address expectation at line 81 to `github:PipaGs/dsh-double-take#v${CURRENT}`. In `test/update-route.test.js:257`, assert `manifest.version === '0.8.0'`. In `test/invariant.test.js:192`, assert `manifest.version === '0.8.0'`. In `test/plugin.test.js:399-401`, expect `pluginVersion`, `runtimeVersion`, and `installedVersion` to be `'0.8.0'`.

- [ ] **Step 2: Run the red tests**

Run: `node --test test/release-consistency.test.js`
Expected: FAIL; `package.json`, `PLUGIN_VERSION`, README, and the reference sample still say `0.7.0`.

Run: `node --test --test-name-pattern="rename acceptance: 0.8.0 version mirrors" test/rename-acceptance.test.js`
Expected: FAIL; the manifest and `PLUGIN_VERSION` are still `0.7.0`.

- [ ] **Step 3: Implement the version bump and mirror edits**

Set `package.json` version to `0.8.0` and `src/index.ts` line 129 to `export const PLUGIN_VERSION = '0.8.0'`. In `README.md`, change the status line to `Version `0.8.0`, MIT.` and the install command to `dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.8.0`; change `pluginVersion`, `runtimeVersion`, `installedVersion`, and `currentVersion` in the Operational verification sample to `0.8.0`. In `docs/reference.md`, change `pluginVersion`, `runtimeVersion`, `installedVersion`, and `currentVersion` in the self-check sample (lines 225-232) to `0.8.0`. Do not change historical docs or upstream baselines.

- [ ] **Step 4: Build `lib`**

Run: `npm run build`
Expected: exit 0; `lib/index.js` exports `PLUGIN_VERSION = '0.8.0'` and no `0.7.0` version literal remains in the refreshed output.

- [ ] **Step 5: Run the green tests**

Run: `node --test test/release-consistency.test.js`
Expected: PASS (all release-consistency checks pass for 0.8.0 over 0.7.0).

Run: `node --test --test-name-pattern="rename acceptance: 0.8.0 version mirrors" test/rename-acceptance.test.js`
Expected: PASS.

Run: `node --test test/plugin.test.js test/update-route.test.js`
Expected: PASS; the self-check and config-route version mirrors agree.

Run: `node --test --test-name-pattern="manifest declares" test/invariant.test.js`
Expected: PASS.

---

### Task 6: Current docs and README manual migration

**Files:**
- Modify: `README.md` (title and product prose; install/config sections; update and privacy sections; operational verification text)
- Modify: `docs/reference.md` (current-product name, routes, row id, repository and install addresses; leave version lines already updated in Task 5)
- Test: `test/rename-acceptance.test.js` (the docs and old-namespace cases already exist; run them)

**Interfaces:**
- Consumes: the new package name, route namespace, row id, and version from Tasks 1-5.
- Produces: current README and reference prose using Double Take / `dsh-double-take` / `double-take` / `/api/dsh-double-take/*`; README migration section headed `### Upgrade to Double Take 0.8.0 (manual migration)` inserted directly after the Install from GitHub paragraph ending `Restart or let HMR reload the profile after changing the patch.` and before `### Configure`. The Claude Code quote `*You Should Know*` at README line 7 stays unchanged.

- [ ] **Step 1: Run the red docs tests**

Run: `node --test --test-name-pattern="rename acceptance: README migration steps and current docs|rename acceptance: no old namespace outside migration text" test/rename-acceptance.test.js`
Expected: FAIL; the README title and prose still name the old product, the migration heading is absent, and docs/reference still contains `you-should-know`.

- [ ] **Step 2: Update README current-product text and insert the migration section**

Change README line 1 to `# Double Take`. Replace the remaining current-product brand and technical names: line 5 card name **Double Take**; line 69 routes `/api/dsh-double-take/*`; line 79 `github:PipaGs/dsh-double-take` and attribution `dsh-double-take`; line 81 bundle row `double-take`; config example lines 90-91 to `- id: double-take` and `name: dsh-double-take`; line 104 `- id: double-take`; lines 132 and 137 card titles `Double Take`, `Double Take · critical`, and `Double Take · N notes on <path>`; line 171 settings row `double-take`; line 194 **Settings -> Plugins -> Double Take -> Diagnostics** and `/api/dsh-double-take/self-check`; line 216 `api/dsh-double-take/status?sessionId=<session-id>`. Leave line 7's Claude Code *You Should Know* quote unchanged. Keep every config key, default, and behavior statement identical.

Insert this section between the paragraph ending `Restart or let HMR reload the profile after changing the patch.` and `### Configure`. The heading deliberately omits `0.7.0`: the release-consistency gate rejects the previous-version literal in README. Keep each `dsh plugin` command in a fenced `sh` block with no trailing backtick or punctuation, so the release-consistency regex and the install-address test capture the exact address.

````markdown
### Upgrade to Double Take 0.8.0 (manual migration)

> **Warning:** remove the old package before installing the new one. The new
> `OWNER_KEY` does not recognize the old plugin, so both reviewers can run at once.

1. Remove the old package:

   ```sh
   dsh plugin --profile <profile> remove dsh-you-should-know
   ```

2. In `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, edit the existing
   `you-should-know` row. Change both fields:
   - `id: you-should-know` -> `id: double-take`
   - `name: dsh-you-should-know` -> `name: dsh-double-take`
   Keep the whole `config` block, including `topicMemory` and update metadata, in
   that same row. Do not add a new row. The migrated row must carry both
   `id: double-take` and `name: dsh-double-take`, even if the old row omitted `name`.

3. Add the new pinned package:

   ```sh
   dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.8.0
   ```

4. Restart the DSH host or reload the profile, then reload the browser page.

If the user performs step 2 before restarting, the same config is read under the new
row id, so saved values and topic memory survive. There is no automatic migration, no
migration tool, and no fallback to the old row id. Installing the new package over the
old one is not a migration; step 1 is mandatory.
````

- [ ] **Step 3: Update docs/reference.md current-product text**

Replace every old namespace and brand in current reference prose with the new values: line 3 link text `dsh-double-take`; line 109 and line 125 route names to `/api/dsh-double-take/explain` and `/api/dsh-double-take/status`; line 128 example fetch URL to `api/dsh-double-take/status?sessionId=<session-id>`; line 213 **Double Take -> Diagnostics** and `/api/dsh-double-take/self-check`; line 280 settings row `double-take`; line 282 `git ls-remote --tags --refs https://github.com/PipaGs/dsh-double-take.git`; line 294 install address `github:PipaGs/dsh-double-take#vX.Y.Z`; line 305 row `double-take`; line 309 bare address `github:PipaGs/dsh-double-take`; line 311 row `double-take`; line 320 `- id: double-take`. Do not alter `docs/harness-reports/**`, `docs/upstream/**`, or old superpowers files. Do not modify `test/release-notes-consistency.test.js` or `test/upstream-ledger.test.js`: their old package and repository literals pin historical release notes and the upstream baseline and must stay.

- [ ] **Step 4: Run the green docs tests**

Run: `node --test --test-name-pattern="rename acceptance: README migration steps and current docs|rename acceptance: no old namespace outside migration text" test/rename-acceptance.test.js`
Expected: PASS.

Run: `node --test test/install-discovery.test.js test/release-consistency.test.js`
Expected: PASS; README install addresses are pinned to the new repository and 0.8.0, and the self-check samples match.

---

### Task 7: Final acceptance matrix, gates, and historical-artifact check

**Files:**
- Test: `test/rename-acceptance.test.js` (run all eight cases; no new file)
- No production edits are planned in this task; if a gate fails, fix only the owning task's files and repeat its targeted checks.

**Interfaces:**
- Consumes: every deliverable from Tasks 1-6 and the repository scripts `build`, `check`, `test`, `smoke:local`, and `smoke:install`.
- Produces: fresh verification evidence; no commit, push, tag, GitHub repository rename, GitHub release, or npm publication (those belong to the release stage below).

- [ ] **Step 1: Run the complete acceptance matrix**

Run: `node --test test/rename-acceptance.test.js`
Expected: PASS, all eight `rename acceptance:` tests.

- [ ] **Step 2: Verify historical artifacts and the spec are untouched**

Run: `git diff --name-only -- docs/harness-reports docs/upstream docs/superpowers/specs docs/superpowers/plans`
Expected: empty output. The approved spec and this new plan are untracked and must not appear as modified tracked files.

- [ ] **Step 3: Run the mandatory gates in order**

Run: `npm run build`
Expected: exit 0; `lib/**/*.js` is regenerated only from the edited `src/**/*.ts`.

Run: `npm run check`
Expected: exit 0; typecheck has zero diagnostics, the fresh build matches committed `lib` byte for byte, and `node --check` passes on the files and scripts enumerated in `check:js`.

Run: `npm test`
Expected: exit 0; all `test/*.test.js` suites pass, including release consistency and the rename acceptance matrix.

Run: `npm run smoke:local`
Expected: exit 0; the packed tarball installs into the scratch consumer, exports load, and the browser envelope reports module id `dsh-double-take`.

Run: `git diff --check`
Expected: exit 0; no whitespace errors.

- [ ] **Step 4: Post-rename implementation check (not a gate)**

If the GitHub repository has been renamed to `PipaGs/dsh-double-take` and network access permits, run: `npm run smoke:install`.
Expected: `install smoke passed`, and attribution records the package name `dsh-double-take` for the pinned v0.8.0 address. If the repository is not renamed yet or network is unavailable, report the check as not run with the reason; do not treat it as a failed gate or rename the repository from this task.

- [ ] **Step 5: Review the final worktree state**

Run: `git status --short`
Expected: only the intended modified files, the untracked approved spec, and the untracked plan are present. Do not commit.

---

## Release stage (not a code task): npm publication

This stage runs after all implementation tasks and their four mandatory gates, and after the release owner has renamed the GitHub repository to `PipaGs/dsh-double-take` and has published the GitHub `v0.8.0` release. It adds no code, tests, package files, exports, or content. Do not start it until all of those prerequisites are true.

- Prerequisites: `npm run build`, `npm run check`, `npm test`, `npm run smoke:local`, and `git diff --check` passed; GitHub repository is `PipaGs/dsh-double-take`; GitHub release `v0.8.0` exists; `package.json` is `dsh-double-take@0.8.0`. Implementation work never publishes; publication is this later release-stage step.
- Authentication: the npm CLI is not configured or assumed to be authenticated. Do not add credentials, tokens, or auth configuration anywhere. If publication cannot authenticate, stop and report; do not change code, package content, or work around authentication.

- [ ] **Step 1: Confirm the release identity and inspect the package**

Run from the repository root: `npm pkg get name version`
Expected: `{ "name": "dsh-double-take", "version": "0.8.0" }` (allow npm's JSON formatting).

Run: `npm pack --dry-run`
Expected: it reports package `dsh-double-take@0.8.0` and a file list matching the `files` allowlist (`lib`, `cordis.patch.yml`, `README.md`, `docs/reference.md`, `LICENSE`). Do not hard-code or claim a tarball file count unless it is copied from this actual dry-run output. This is a local pre-publication inspection; it publishes nothing.

- [ ] **Step 2: Publish only the new name**

Run from the repository root: `npm publish --access public`
Expected: a successful public publication of `dsh-double-take@0.8.0`. Publish only under `dsh-double-take`; never run npm publish for `dsh-you-should-know` because that npm name belongs to another package owner. If authentication is missing or rejected, stop and report the failure; do not add credentials or change code or package content.

- [ ] **Step 3: Verify the registry artifact and dist-tag**

Run: `npm view dsh-double-take@0.8.0 name version dist.tarball dist.integrity`
Expected: `name` is `dsh-double-take`, `version` is `0.8.0`, and `dist.tarball` and `dist.integrity` are present. Record the returned tarball URL and integrity.

Run: `npm view dsh-double-take dist-tags.latest`
Expected: `0.8.0`.

- [ ] **Step 4: Report the release evidence**

Report the published `dsh-double-take@0.8.0` version, the registry `dist.tarball` and `dist.integrity` values, and the `latest` dist-tag value. Do not make further code or package changes for publication. If any verification step fails, stop and report; do not work around authentication or alter package content.

