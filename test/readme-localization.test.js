// Structural localization gate for the README translations.
//
// README.md is the canonical English text. These checks are structural only:
// all four README files exist, each carries the same one-line language
// switcher immediately below its H1, every switcher link resolves to an
// existing file, and the heading level sequence and fenced code block
// contents match README.md byte for byte. Translation prose is reviewed
// separately; this suite does not compare it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const README = 'README.md'
const READMES = [README, 'README.ru.md', 'README.zh-CN.md', 'README.es.md']
const SWITCHER = '[English](./README.md) | [Russian](./README.ru.md) | [Simplified Chinese](./README.zh-CN.md) | [Spanish](./README.es.md)'
const SWITCHER_LABELS = ['English', 'Russian', 'Simplified Chinese', 'Spanish']

function read(path) {
  return readFileSync(join(repoRoot, path), 'utf8')
}

function splitLines(markdown) {
  return markdown.split('\n')
}

function headingLevels(markdown) {
  const levels = []
  let inFence = false
  for (const line of splitLines(markdown)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^(#{1,6})\s/.exec(line)
    if (match) levels.push(match[1].length)
  }
  return levels
}

function fencedCodeBlocks(markdown) {
  const blocks = []
  let current = null
  for (const line of splitLines(markdown)) {
    if (/^\s*```/.test(line)) {
      if (current === null) {
        current = []
      } else {
        blocks.push(current.join('\n'))
        current = null
      }
    } else if (current !== null) {
      current.push(line)
    }
  }
  assert.equal(current, null, 'every fenced code block is closed')
  return blocks
}

test('all four README files exist', () => {
  for (const path of READMES) {
    assert.equal(existsSync(join(repoRoot, path)), true, path + ' exists')
  }
})

test('every README carries the exact switcher line once immediately below its H1', () => {
  for (const path of READMES) {
    const lines = splitLines(read(path))
    const h1 = lines.findIndex((line) => /^# \S/.test(line))
    assert.notEqual(h1, -1, path + ' has an H1')
    const next = lines.findIndex((line, index) => index > h1 && line.trim() !== '')
    assert.notEqual(next, -1, path + ' has content below its H1')
    assert.equal(lines[next], SWITCHER, path + ' places the switcher line immediately below its H1')
    assert.equal(lines.filter((line) => line === SWITCHER).length, 1, path + ' carries the switcher line once')
  }
})

test('every switcher link resolves to an existing file', () => {
  for (const path of READMES) {
    const lines = splitLines(read(path))
    const switcher = lines.find((line) => line === SWITCHER)
    assert.ok(switcher, path + ' carries the switcher line')
    const links = [...switcher.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)]
    assert.equal(links.length, 4, path + ' switcher has four markdown links')
    assert.deepEqual(
      links.map((match) => match[1]),
      SWITCHER_LABELS,
      path + ' switcher uses the four ASCII language labels in order',
    )
    for (const match of links) {
      assert.equal(existsSync(resolve(repoRoot, match[2])), true, path + ' switcher link ' + match[2] + ' resolves to an existing file')
    }
  }
})

test('the heading level sequence matches README.md', () => {
  const canonical = headingLevels(read(README))
  assert.ok(canonical.length > 0, 'README.md has headings to compare')
  for (const path of READMES.slice(1)) {
    assert.deepEqual(headingLevels(read(path)), canonical, path + ' mirrors the heading levels and order of README.md')
  }
})

test('the fenced code block contents match README.md byte for byte', () => {
  const canonical = fencedCodeBlocks(read(README))
  assert.ok(canonical.length > 0, 'README.md has fenced code blocks to compare')
  for (const path of READMES.slice(1)) {
    assert.deepEqual(fencedCodeBlocks(read(path)), canonical, path + ' carries the same fenced code block contents as README.md')
  }
})
