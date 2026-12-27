// 仅用于隔离验收。输入无法指定命令、落盘路径、目的地址或请求负载。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

export async function exercise(root, prompt, list) {
  const home = await realpath(root)
  const temp = await realpath(tmpdir())
  assert.equal(dirname(home), basename(temp).startsWith('dsb-agy-tmp-') ? dirname(temp) : temp)
  assert.match(basename(home), /^dsb-board-native-[\w-]+$/)
  const read = async name => JSON.parse(await readFile(join(home, name), 'utf8'))
  await writeFile(join(home, 'entered'), 'yes', { flag:'wx' })
  const { cards } = await read('task-board-v1.json')
  assert.equal(cards.length, 1)
  const [card] = cards
  assert.equal(card.botId, 'owner')
  assert.equal(card.status, 'doing')
  assert.equal(card.runs.length, 1)
  assert.equal(card.runs[0].sessionId, 'chat')
  assert.ok(prompt.includes(card.id), 'the model must see its registered task')
  if (list) assert.ok(JSON.stringify(await list()).includes(card.id), 'the native tool sees the same task')
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write("fixture")'],
    { windowsHide:true, cwd:home, timeout:8000 })
  assert.equal(stdout, 'fixture')
  await writeFile(join(home, 'command-result'), card.id, { flag:'wx' })
  const { port } = await read('probe.json')
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536)
  const response = await fetch('http://127.0.0.1:' + port + '/enqueue', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(5000), body:card.id,
  })
  assert.equal(response.status, 202)
  return 'PROOF_OK ' + card.id
}

export async function nativeProof(prompt, list) {
  try {
    return await exercise(process.argv[process.argv.indexOf('--board-proof') + 1], prompt, list)
  } catch (error) {
    return 'PROOF_FAILED ' + error.message
  }
}
