// Builds link.js, the phone link that src/host/phone.js runs, from the shared code in ../link/src.
//
//   node scripts/build-link.mjs           writes link.js
//   node scripts/build-link.mjs --check   exits 1 when link.js differs from a fresh build
//
//   --allow-prebuilt   accepts the pinned Enhanced bundle only when ../link is absent
//
// link.js is committed with its crypto libraries inside, so the plugin installs with no
// dependencies of its own, as client.js does. The build needs `npm ci` in ../link.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const OUTPUT = join(PLUGIN, 'link.js')

// Enhanced release checkouts include link.js but omit the sibling source tree.
// Update the pin only when reviewing a new prebuilt bundle from a full checkout.
const RELEASE_SHA256 = '1f94cb79271f7278f351759c33b620b8cabb98dc5fbc0a4751df83d8f96630ea'

export function verifyPrebuiltLink(plugin = PLUGIN) {
  // A partial checkout or broken symlink should still fail the source build.
  if (lstatSync(join(plugin, '..', 'link'), { throwIfNoEntry: false })) return false
  const bytes = readFileSync(join(plugin, 'link.js'))
  if (createHash('sha256').update(bytes).digest('hex') !== RELEASE_SHA256) {
    throw new Error('link.js differs from the pinned Enhanced bundle. Restore it or build from ../link/src.')
  }
  return true
}

export async function bundleLink() {
  const result = await build({
    absWorkingDir: join(PLUGIN, '..', 'link'),
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    legalComments: 'inline',
    write: false,
    logLevel: 'silent',
  })
  if (result.warnings.length > 0) throw new Error(`esbuild warnings:\n${result.warnings.map(warning => warning.text).join('\n')}`)
  return `// Generated from ../link/src by \`npm run build\` (scripts/build-link.mjs). Do not edit by hand.\n${result.outputFiles[0].text}`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check')
  if (!check && process.argv.includes('--allow-prebuilt') && verifyPrebuiltLink()) {
    console.log('Verified the pinned Enhanced link.js. No ../link source tree is present.')
  } else if (check) {
    const next = await bundleLink()
    let current = null
    try { current = readFileSync(OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    if (current !== next) {
      console.error('link.js is stale: run `npm run build` in ds-bot and commit the result')
      process.exit(1)
    }
  } else {
    writeFileSync(OUTPUT, await bundleLink())
  }
}
