import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { engineOf, validateCustom } from '../src/host/local-agents/engines.js'
import { findExecutable, launchOf } from '../src/host/local-agents/discover.js'

function fixture(custom = true) {
  const route = custom ? 'local-acp-sample' : 'local-devin-cli'
  const engine = new AcpEngine(route, engineOf(route, [{ id: 'sample', name: 'Sample', command: 'sample' }]))
  const session = engine.sessionFor('host')
  session.acpSessionId = 'child'
  const events = []
  session.push = event => events.push(event)
  const send = update => engine.onNotice('session/update', {
    sessionId: 'child', update: { sessionUpdate: 'tool_call_update', toolCallId: 'one', ...update },
  })
  const start = (extra = {}) => send({ sessionUpdate: 'tool_call', kind: 'execute', status: 'in_progress', ...extra })
  return { send, start, events, activities: () => events.filter(e => e.type === 'activity') }
}

const core = 'registered Core launch requires an installed app'

test('custom ACP reports one command exit even when the agent completes the call and replies', () => {
  const f = fixture()
  f.start()
  const rawOutput = { exit_code: 1, stderr: `private path: ${core}`, stdout: 'private output' }
  f.send({ status: 'completed', rawOutput })
  f.send({ status: 'completed', rawOutput })
  f.send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
  assert.deepEqual(f.activities(), [
    { type: 'activity', text: '▸ Run' },
    { type: 'activity', text: '▸ ACP command — exit code 1. Windows Core launch reported that an installed app is required.', commandResult: true },
  ])
  assert.deepEqual(f.events.at(-1), { type: 'text', text: 'Done' })
  assert.ok(!f.events.some(event => event.type === 'error'))
})

test('a failed ACP command retains its failure status and a structured exit code', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'failed', rawOutput: { exitCode: 17, stderr: 'private output' } })
  f.send({ status: 'failed', rawOutput: { exitCode: 17 } })
  assert.deepEqual(f.activities().slice(1), [
    { type: 'activity', text: '▸ ACP command — failed (exit code 17)', failed: true, commandResult: true },
  ])
})

test('a single failed call can identify the launch error without guessing an exit code', () => {
  const f = fixture()
  f.send({ sessionUpdate: 'tool_call', kind: 'execute', status: 'failed', rawOutput: { stderr: core } })
  assert.deepEqual(f.activities(), [
    { type: 'activity', text: '▸ ACP command — failed. Windows Core launch reported that an installed app is required.', failed: true },
  ])
})

test('ambiguous or absent command details preserve the original failed activity', () => {
  for (const rawOutput of [undefined, { stderr: 'private output' }, { stdout: core }, { exitCode: 1, exit_code: 2 }]) {
    const f = fixture()
    f.start()
    f.send({ status: 'failed', rawOutput })
    assert.deepEqual(f.activities().slice(1), [{ type: 'activity', text: '▸ Run — failed', failed: true }])
  }
})

test('success, malformed fields, stdout, command text and nonterminal updates do not establish an exit', () => {
  for (const rawOutput of [
    { exitCode: 0, stderr: core }, { stdout: core }, { exitCode: '1' }, { exitCode: -2.5 },
    { exitCode: 1, exit_code: 0 }, { exitCode: 2 ** 55 }, `exit code 1: ${core}`, null,
  ]) {
    const f = fixture()
    f.start({ title: core })
    f.send({ status: 'in_progress', rawOutput: { exitCode: 1 } })
    f.send({ status: 'completed', rawOutput })
    assert.deepEqual(f.activities(), [{ type: 'activity', text: `▸ ${core}` }])
  }
})

test('other routes, team calls and non-execute tools retain their original activity', () => {
  for (const [custom, extra] of [[false, {}], [true, { rawInput: { serverName: 'dsbot' } }], [true, { kind: 'read' }]]) {
    const f = fixture(custom)
    f.start(extra)
    f.send({ status: 'completed', rawOutput: { exitCode: 1, stderr: core } })
    assert.equal(f.activities().length, 1)
  }
})

test('a final structured receipt follows preliminary output and an empty completion', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'in_progress', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed' })
  assert.equal(f.activities().length, 1)
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  assert.equal(f.activities().filter(e => e.text.includes('exit code 7')).length, 1)
})

test('empty terminal metadata does not reset an already reported exit', () => {
  const f = fixture()
  f.start()
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  f.send({ status: 'completed', rawOutput: {} })
  f.send({ status: 'completed', rawOutput: { exitCode: 7 } })
  assert.equal(f.activities().filter(e => e.text.includes('exit code 7')).length, 1)
})

test('Windows custom ACP accepts a single executable path and rejects embedded arguments', () => {
  const validate = command => validateCustom({ name: 'Local', command, args: ['acp', 'one argument'] })
  for (const path of ['X:\\Program Files\\Example\\Example CLI.exe', 'D:/Agent Tools/本地软件/agent.EXE']) {
    assert.deepEqual(validate(path), { name: 'Local', command: path, args: ['acp','one argument'] })
  }
  for (const path of ['agent acp', 'a b', 'X:\\Program Files\\a.exe --arg', 'X:\\Tool\\a.exe b.exe',
    '"X:\\Program Files\\a.exe"', 'X:\\Program Files\\a.cmd', 'agent.exe\n', 'a\0b',
    'X:\\Program Files\\agent\rb.exe', 'X:\\Program Files\\a|b.exe', 'X:\\Program Files\\a?b.exe']) {
    assert.throws(() => validate(path), /Command must be a program name/)
  }
})

test('an executable path with spaces stays one argument through lookup and direct launch', () => {
  const exe = 'D:\\Program Files (x86)\\Sample Agent\\adapter.exe'
  const item = validateCustom({ name: 'Example', command: exe, args: ['acp', 'one argument'] })
  const path = findExecutable(item.command, { platform:'win32', isFile: file => file === exe })
  const launch = launchOf(path, item.args, { platform:'win32', readFile:assert.fail })
  assert.equal(launch.file, exe)
  assert.deepEqual(launch.args, ['acp','one argument'])
  assert.equal(launch.options?.shell, undefined)
})

test('custom command checks track real final receipts only, once per call, without command or output text',()=>{
  const engine = new AcpEngine('local-acp-check',engineOf('local-acp-check',[{id:'check',command:'test'}]))
  const session = engine.sessionFor('host')
  session.acpSessionId='local'
  session.push=()=>{}
  const peer={}, seen=[]
  session.onCommandReceipt=kind=>seen.push(kind)
  const call=(id,rawOutput,fields={},sender=peer)=>engine.onNotice('session/update',{
    sessionId:'local',update:{sessionUpdate:'tool_call_update',toolCallId:id,kind:'execute',
      status:'completed',rawOutput,...fields},
  },sender)
  call('replay',{exitCode:0})
  session.running=true
  session.acpPromptWatch={peer,toolStates:new Map(),progress:()=>{}}
  call('other',{exitCode:0},{},{})
  call('team',{exitCode:0},{rawInput:{serverName:'dsbot'}})
  call('file',{exitCode:0},{kind:'read'})
  call('mixed',{exitCode:0,exit_code:1})
  call('wrong',{stdout:'exit code 0',exitCode:'0'})
  call('cancel',{exitCode:0},{status:'cancelled'})
  call('failed',{exitCode:0},{status:'failed'})
  call('not-ready',{exitCode:0},{status:'in_progress'})
  assert.deepEqual(seen,[])
  call('ok',{exitCode:0,stdout:'fixture sensitive output'})
  call('ok',{exitCode:0})
  call('err',{exit_code:1,stderr:'fixture path'})
  call('core',{exit_code:1,stderr:'fixture path '+core})
  call('core',{exit_code:1,stderr:core})
  call('core-again',{stderr:core},{status:'failed'})
  assert.deepEqual(seen,['ok','nonzero','core','core'])
})

test('custom command checks isolate registrations, edited routes, owner and local settings',async()=>{
  const {createCommandChecks}=await import('../src/host/local-agents/index.js')
  let seat='self',isolated=false,entries=[{id:'one',command:'custom',args:[]},{id:'two',command:'custom',args:[]}]
  const rt={selfOf:()=>seat,botOf:id=>({id}),isPrivate:()=>false,isIsolatedForUnify:()=>isolated}
  const checks=createCommandChecks(rt,()=>entries)
  const spec=engineOf('local-acp-one',entries)
  const watch=checks.bind('local-acp-one',spec,'original')
  assert.equal(typeof watch,'function')
  assert.equal(checks.read(entries[0],false),undefined)
  assert.equal(checks.read(entries[0],true),undefined)
  watch('core')
  watch('core')
  watch('ok')
  watch('arbitrary output')
  assert.deepEqual(checks.read(entries[0],true),{last:'ok',coreFailures:2})
  assert.equal(checks.read(entries[0],false),undefined)
  assert.equal(checks.read(entries[1],true),undefined)
  isolated=true
  watch('core')
  assert.equal(checks.bind('local-acp-one',spec,'original'),undefined)
  isolated=false
  seat='another'
  watch('core')
  assert.deepEqual(checks.read(entries[0],true),{last:'ok',coreFailures:2})
  seat='self'
  entries=[{...entries[0],command:'replacement'}]
  watch('nonzero')
  assert.equal(checks.read(entries[0],true),undefined)
  assert.equal(checks.bind('local-acp-one',spec,'original'),undefined)
})

test('custom ACP settings keep model discovery separate from structured command results',async()=>{
  const { build }=await import('esbuild')
  const { runInNewContext }=await import('node:vm')
  const react = await import('react')
  const { renderToStaticMarkup }=await import('react-dom/server')
  const {outputFiles}=await build({
    stdin:{contents:"export { CommandHealth } from './src/client/local-agents-page.js'",resolveDir:process.cwd()},
    bundle:true,format:'cjs',platform:'browser',write:false,logLevel:'silent',
    external:['react','react-dom','@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod={exports:{}}
  runInNewContext(outputFiles[0].text,{
    module:mod,exports:mod.exports,btoa,
    document:{documentElement:{lang:''},querySelectorAll:()=>[]},
    navigator:{},window:{matchMedia:()=>({matches:false}),dshDesktop:{}},
    require:name=>name==='react'?react:{},
  })
  const show=agent=>renderToStaticMarkup(react.createElement(mod.exports.CommandHealth,{agent}))
  assert.equal(show({available:true}),'')
  assert.match(show({available:true,modelListSeen:false}),/ACP registered/)
  const unseen=show({available:true,modelListSeen:true})
  assert.match(unseen,/Models listed/)
  assert.match(unseen,/Command unverified/)
  assert.doesNotMatch(unseen,/exit code 0|https:/)
  const failed=show({available:true,modelListSeen:true,commandCheck:{last:'core',coreFailures:2}})
  assert.match(failed,/Windows Core/)
  assert.match(failed,/developers\.openai\.com\/codex\/windows/)
  assert.match(failed,/<details/)
  assert.doesNotMatch(failed,/<details [^>]*open=/)
  const ok=show({available:true,modelListSeen:true,commandCheck:{last:'ok',coreFailures:2}})
  assert.match(ok,/exit code 0/)
  assert.match(ok,/Windows Core.*2/)
  assert.doesNotMatch(show({available:true,modelListSeen:false,commandCheck:{last:'private input',coreFailures:0}}),/private input/)
})
