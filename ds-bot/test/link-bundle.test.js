import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundleLink, verifyPrebuiltLink } from '../scripts/build-link.mjs'

const output = new URL('../link.js', import.meta.url)
const hasSource = existsSync(new URL('../../link/', import.meta.url))

test(hasSource ? 'link.js is the build of ../link/src' : 'link.js matches the pinned Enhanced release', async () => {
  if (!hasSource) {
    assert.equal(verifyPrebuiltLink(), true)
    return
  }
  assert.equal(verifyPrebuiltLink(), false)
  assert.equal(await bundleLink(), readFileSync(output, 'utf8'), 'link.js is stale: run npm run build and commit it')
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-release-link-'))
  const plugin = join(root, 'ds-bot')
  const file = join(plugin, 'link.js')
  mkdirSync(plugin)
  t.after(() => {
    rmSync(file, { force: true })
    if (existsSync(join(root, 'link'))) rmdirSync(join(root, 'link'))
    rmdirSync(plugin)
    rmdirSync(root)
  })
  return { root, plugin, file }
}

test('a release checkout refuses a missing or changed bundle and never overwrites it', t => {
  const { plugin, file } = fixture(t)
  assert.throws(() => verifyPrebuiltLink(plugin), { code: 'ENOENT' })
  writeFileSync(file, 'changed')
  assert.throws(() => verifyPrebuiltLink(plugin), /differs from the pinned Enhanced bundle/)
  assert.equal(readFileSync(file, 'utf8'), 'changed')
})

test('even an incomplete sibling source tree requires a source build', t => {
  const { root, plugin } = fixture(t)
  mkdirSync(join(root, 'link'))
  assert.equal(verifyPrebuiltLink(plugin), false)
})
