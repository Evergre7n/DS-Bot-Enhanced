import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { overlaps, within } from '../src/canonical-path.mjs'
import { disk } from '../src/copy-tree.mjs'

// Only Electron's fs shows the bug, and this job has no Electron: check-packed.mjs runs the copy
// itself. This keeps the files that touch the user's folders from going back to that fs.
test('the import, the data move and the data location stay off Electron\'s fs', () => {
  for (const name of ['canonical-path', 'copy-tree', 'import', 'move-data', 'place']) {
    const source = readFileSync(new URL(`../src/${name}.mjs`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /from 'node:fs(\/promises)?'/u, name)
  }
  assert.doesNotMatch(readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8'), /import \{[^}]*\brm\b[^}]*\} from 'node:fs/u)
})

test('outside Electron the disk is plain fs', () => {
  assert.equal(disk, process.getBuiltinModule('node:fs'))
})

test('path containment distinguishes a parent component from a two-dot name', () => {
  const root = resolve('fixture', 'data')
  const child = join(root, '..notes', 'file')
  const sibling = resolve(root, '..', 'data-other')
  assert.equal(within(root, root), true)
  assert.equal(within(child, root), true)
  assert.equal(within(root, child), false)
  assert.equal(within(sibling, root), false)
  assert.equal(overlaps(child, root), true)
  assert.equal(overlaps(root, child), true)
  assert.equal(overlaps(sibling, root), false)
})
