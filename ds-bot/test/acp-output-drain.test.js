import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bridge=fileURLToPath(new URL('../../optional-bridges/zcode-native-bridge/acp-effort.mjs',import.meta.url))
const fixture=fileURLToPath(new URL('./fixtures/output-after-launcher.mjs',import.meta.url))

for(const harness of ['zcode','minimaxCode']) for(const mode of ['direct','result','tail','empty','error']) {
  test('ACP launcher exit drains exactly one final response: '+harness+' / '+mode,{timeout:9000},async t=>{
    assert.match(await readFile(bridge,'utf8'),/process\.env\.DSBOT_HARNESS_LAUNCHER/)
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:systemroot|windir|comspec|temp|tmp|path)$/i.test(k)))
    const child=spawn(process.execPath,['--import',new URL('./fixtures/pipe-pressure.mjs',import.meta.url).href,bridge,harness],{
      windowsHide:true,stdio:['pipe','pipe','pipe'],
      env:{...env,DSBOT_HARNESS_LAUNCHER:fixture,DSBOT_TEST_DRAIN:mode}
    })
    t.after(()=>{ if(child.exitCode===null && child.signalCode===null)child.kill() })
    const sent=[], packet=[]
    const send=(id,method,params={})=>{
      sent.push(id)
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    }
    const complete=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(new Error('fixture did not close'))},6800)
      child.once('close',code=>{clearTimeout(timer);resolve(code)})
      child.once('error',reject)
    })
    let log=''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data',part=>{ log+=part })
    child.stdin.on('error',()=>{})
    createInterface({input:child.stdout}).on('line',line=>{
      const frame=JSON.parse(line)
      packet.push(frame)
      if(frame.id===1)send(2,'session/new')
      if(frame.id===2)send(3,'session/prompt',{sessionId:'fixture',prompt:[{type:'text',text:'local'}]})
    })
    send(1,'initialize',{protocolVersion:1})
    assert.equal(await complete,0)
    if(mode!=='empty') assert.ok(log.includes('fixture-written'),log)
    if(mode!=='empty' && mode!=='direct') {
      assert.ok(log.includes('fixture-exit') && log.includes('fixture-read'),log)
      assert.ok(log.indexOf('fixture-exit') < log.indexOf('fixture-read'),log)
    }
    assert.deepEqual(sent,[1,2,3])
    assert.deepEqual(packet.map(x=>x.id),sent)
    const response=packet[2]
    if(mode==='empty') {
      assert.equal(response.error?.code,'ACP_UPSTREAM_TRANSPORT')
      assert.equal(response.result,undefined)
    } else if (mode==='error') {
      assert.equal(response.error?.message,'Fixture error')
      assert.equal(response.result,undefined)
    } else {
      assert.equal(response.result?.stamp,mode==='direct'?'直接完成':'核对完成')
      assert.equal(response.error,undefined)
    }
  })
}
