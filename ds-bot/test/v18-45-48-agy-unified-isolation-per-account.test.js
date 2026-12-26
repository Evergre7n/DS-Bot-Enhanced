// Regression tests for DS Bot Enhanced v18.45.48:
// DS Bot launched agy with AGY_UNIFIED_LOGIN=0 whenever it managed an account. After the desktop re-logged into the
// same account, the credential DS Bot used was desktop-minted; forced through the legacy login path it got a degraded
// catalogue (no Helium, fewer thinking levels) and conversations created before the re-login were refused with 403.
// Isolation now applies only when the desktop unified login holds a different (or unknown) account.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgyAccountManager } from '../src/host/local-agents/agy-accounts.js'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const decide = (active, unified) => AgyAccountManager.prototype.shouldIsolateUnifiedLogin.call({ cachedAccountId: () => active, unifiedAccountId: unified })

test('v18.45.48: same account on the desktop unified login runs agy on the unified login', () => {
  assert.equal(decide('e252d35996074729', 'e252d35996074729'), false)
})

test('v18.45.48: a different, missing or unknown unified account keeps the isolation', () => {
  assert.equal(decide('e252d35996074729', '6bc2f7c141b2fce2'), true)
  assert.equal(decide('e252d35996074729', null), true)
  assert.equal(decide('e252d35996074729', undefined), true)
  assert.equal(decide(undefined, 'e252d35996074729'), false)
})

test('v18.45.48: the spawn decision consults the per-account check and the sync remembers the unified account', () => {
  const index = fs.readFileSync(path.join(ROOT, '../src/host/local-agents/index.js'), 'utf8')
  assert.match(index, /agyAccounts\.shouldIsolateUnifiedLogin\(\)/)
  const accounts = fs.readFileSync(path.join(ROOT, '../src/host/local-agents/agy-accounts.js'), 'utf8')
  assert.match(accounts, /this\.unifiedAccountId = unifiedCred \? \(parseCredentialIdentity\(stripUnifiedCredFields\(unifiedCred\.blob\)\)\?\.accountId \?\? null\) : null/)
})
