import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { ROUTE_CAPABILITIES, SELF_CHECK_PATH } from '../lib/self-check.js'
import { name as PLUGIN_NAME, PLUGIN_VERSION } from '../lib/index.js'

const MIGRATION_HEADING = '### Upgrade from You Should Know (manual migration)'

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
    '/api/dsh-double-take/metrics',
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

test('rename acceptance: README places Configure before migration and names the patch row', async () => {
  const readme = await read('README.md')
  const configureAt = readme.indexOf('### Configure')
  const migrationAt = readme.indexOf(MIGRATION_HEADING)
  assert.notEqual(configureAt, -1, 'README carries the Configure heading')
  assert.notEqual(migrationAt, -1, 'README carries the migration heading')
  assert.ok(configureAt < migrationAt, 'README places Configure before the manual migration')
  const configure = readme.slice(configureAt, migrationAt)
  assert.ok(
    configure.includes('Place one row for Double Take in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`.'),
    'Configure names the profile patch file and the one-row placement',
  )
})

test('rename acceptance: 0.9.0 version mirrors', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.version, '0.9.0')
  assert.equal(PLUGIN_VERSION, '0.9.0')
  const readme = await read('README.md')
  assert.ok(readme.includes('Version `0.9.0`'), 'README status line names 0.9.0')
  const reference = await read('docs/reference.md')
  for (const field of ['pluginVersion', 'runtimeVersion', 'installedVersion', 'currentVersion']) {
    assert.ok(reference.includes('"' + field + '": "0.9.0"'), `docs/reference.md ${field} names 0.9.0`)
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
    '`id: you-should-know` -> `id: double-take`',
    '`name: dsh-you-should-know` -> `name: dsh-double-take`',
    'Keep the whole `config` block, including `topicMemory`',
    'Do not add a new row',
    'The migrated row must carry both `id: double-take` and `name: dsh-double-take`, even if the old row omitted `name`.',
    'Restart the DSH host or reload the profile, then reload the browser page',
  ]) {
    assert.ok(section.includes(fragment), `migration section states: ${fragment}`)
  }
  assert.ok(section.includes('Install from GitHub'), 'migration section points to the install command above')
  assert.equal(section.includes('0.8.0'), false, 'migration section stays version-neutral')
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
