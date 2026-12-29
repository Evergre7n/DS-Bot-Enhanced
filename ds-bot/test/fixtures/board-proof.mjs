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

export async function followProof(root,prompt,call) {
  try {
    assert.match(prompt,/本轮仅处理已获授权的原卡/u)
    assert.doesNotMatch(prompt,/Private order stays within this audience/)
    const match=/get\(id="(T-[\da-f-]{8,36})"\)/iu.exec(prompt)
    assert.ok(match,'missing assigned id')
    const id=match[1]
    const read=async args=>{
      const data=await call(args)
      if(typeof data==='string')return JSON.parse(data)
      assert.notEqual(data.isError,true,'native tool rejected')
      return JSON.parse(data.content.find(c=>c.type==='text').text)
    }
    const card=await read({action:'get',id})
    assert.equal(card.id,id)
    assert.equal(card.steps[0].done,true)
    assert.equal(card.steps[1].done,false)
    const proof=await exercise(root,prompt)
    const result=await read({action:'step',id,index:1,outcome:'Second step verified'})
    assert.equal(result.progress.done,2)
    return proof
  } catch(error) {
    return 'PROOF_FAILED '+ (error.code??error.name)
  }
}

export async function codexFollowProof(root,prompt,server) {
  return followProof(root,prompt,async args=>{
    const url=new URL(server.url)
    assert.equal(url.protocol,'http:')
    assert.equal(url.hostname,'127.0.0.1')
    assert.equal(url.pathname,'/mcp')
    const send=async packet=>fetch(url,{method:'POST',signal:AbortSignal.timeout(5000),redirect:'error',
      headers:{'content-type':'application/json',authorization:server.http_headers.Authorization},
      body:JSON.stringify({jsonrpc:'2.0',...packet})})
    const handshake=await send({id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}}})
    await handshake.text()
    const packet=await send({id:2,method:'tools/call',params:{name:'task_board',arguments:args}})
    const data=await packet.text()
    const line=data.split('\n').find(l=>l.startsWith('data: ') && l.includes('"result"'))
    return JSON.parse(line.slice(6)).result
  })
}
