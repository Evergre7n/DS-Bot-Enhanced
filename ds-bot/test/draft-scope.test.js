// 用已固定版本的真实文档级拖放监听与输入框回调复现，多框保留时只允许一次写入。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(join(process.env.DSH_HARNESS ?? join(root,'dev','harness'),'package.json'))
const client = name => join(dirname(require.resolve('@deepseek-ai/dsh-client-ui-' + name + '/package.json')), 'lib','client.js')
const listeners = readFileSync(client('attachment'),'utf8')
const source = readFileSync(join(root,'..','optional-dsh-runtime-patches/patched-conversation/client.js'),'utf8')

function inside(s, first, last) {
  const i = s.indexOf(first), j = s.indexOf(last, i)
  assert.ok(i !== -1 && j > i, first)
  return s.slice(i,j)
}

function screen() {
  let selected = 'a', visible = 'a', dragging, retired = new Set()
  const document = new EventTarget()
  const world = { document, window:new EventTarget(), Element:class {}, Set,
    __DS_BOT_ACTIVE_MAIN_SOURCE__:{getSnapshot:()=>({key:selected})},
    __DS_BOT_RAM_DECK__:{getSnapshot:()=>({botMode:true,activeMainId:selected})} }
  const install = runInNewContext(inside(listeners,'function droppedDirectories(', '\n\t\t//#endregion') + '\ninstallDocumentDropEvents', world)
  const tracked = {}, boxes = {}, added = [], releases = []
  const setup = source.includes('function ownsComposerIntake(') ? inside(source,'function ownsComposerIntake(', '\n\t\tconst InputBar =') : ''
  const code = inside(source,'const intakeFiles = (0, react.useCallback)', 'const canAcceptDrop =')
  const mount = sessionId => {
    const node = {
      get isConnected(){return !retired.has(sessionId)},
      querySelector:()=>visible===sessionId ? node : null,
      getAttribute:name => name==='data-dsbot-deck-slot' ? sessionId :
        name==='data-dsbot-deck-active' && visible===sessionId ? 'true' : null,
      closest: s => {
        if (s==='[data-dsbot-deck-slot]' || s==='[data-dsbot-ram-deck]') return node
        if (s.includes('inactive') || s.includes('inert')) return sessionId!==visible ? node : null
        if (s.includes('deck-active')) return sessionId===visible ? node : null
        return null
      }
    }
    const pending = []
    const env = {...world, react:{useCallback:fn=>fn}, uploadDenied:false, subagent:null,continuable:false,
      sessionId, cardRef:{current:node}, locked:false, machineBusy:false, imageLimits:undefined, attachments:[],
      t:x=>x,showToast:()=>assert.fail(),addFiles: files=>{
        added.push(sessionId)
        pending.push(...files)
        return null
      }}
    const intake = runInNewContext(setup+'\n'+code+'\nintakeFiles',env)
    tracked[sessionId] = intake
    boxes[sessionId]=pending
    releases.push(install(true,intake,{current:0},()=>{},()=>dragging))
    return intake
  }
  const drop = (files,internal=false)=>{
    const event = new Event('drop',{cancelable:true})
    dragging=files[0]
    const host = new world.Element()
    host.closest=()=>host
    class DropEvent extends Event { get target(){return host} }
    const data = internal ? new DropEvent('drop',{cancelable:true}) : event
    data.dataTransfer={types:[internal?'application/x-dsh-file':'Files'],files,items:[]}
    document.dispatchEvent(data)
    assert.equal(data.defaultPrevented,true)
  }
  return {mount,drop,boxes,added,tracked,release:()=>releases.splice(0).forEach(fn=>fn()),
    select:id=>{selected=id}, show:id=>{visible=id},retire:id=>retired.add(id)}
}

test('draft tray: same names and sizes never merge different bytes or mutate the source',async () => {
  const helper=inside(source,'async function heldFileRows(', '\n\t\tfunction HeldFileIcon(')
  const rows=runInNewContext(helper+'\nheldFileRows',{Uint8Array})
  const make=(id,name='one.png',text='abc')=>({id,name,mediaType:'image/png',blob:new Blob([text])})
  const items=[make('1'),make('2','two.png'),make('3','one.png','abd'),make('4'),make('5','two.png'),make('6','one.png','abd')]
  const grouped=await rows(items,()=>true)
  assert.deepEqual(Array.from(grouped,g=>[g.item.id,g.count]),[['1',2],['2',2],['3',2]])
  assert.deepEqual(items.map(it=>it.id),['1','2','3','4','5','6'])
  assert.equal((await rows(items,()=>false)).length,0)
  const broken={...make('7'),blob:{size:3,arrayBuffer:async()=>{throw Error('unavailable')}}}
  assert.equal((await rows([items[0],broken],()=>true)).length,2)
})

test('draft isolation: three images dropped twice never enter hidden composers',()=>{
  const s=screen()
  const images=['one','two','three'].map(n=>({name:n+'.png',type:'image/png'}))
  for(const id of ['a','b','group','other']) s.mount(id)
  s.drop(images)
  assert.deepEqual(s.boxes.a,images)
  s.boxes.a.length=0
  s.drop(images)
  assert.deepEqual(s.boxes.b,[])
  assert.deepEqual(s.boxes.group,[])
  assert.deepEqual(s.boxes.other,[])
  assert.deepEqual(s.added,['a','a'])
  s.select('b');s.show('b')
  s.drop([{name:'next.txt',type:'text/plain'}])
  assert.deepEqual(s.added,['a','a','b'])
  s.drop([images[0]],true)
  assert.deepEqual(s.added,['a','a','b','b'])
  s.release()
})

test('draft isolation: stale picker, paste, unmount and switching gap cannot upload',()=>{
  const s=screen(), batch=[{name:'only.png',type:'image/png'}]
  const stale=s.mount('a')
  s.mount('b');s.select('b')
  stale(batch);s.drop(batch)
  assert.deepEqual(s.added,[])
  s.show('b');stale(batch);s.tracked.b(batch)
  assert.deepEqual(s.added,['b'])
  s.retire('b');s.drop(batch)
  assert.deepEqual(s.added,['b'])
  s.release()
})

test('draft isolation: persisted files need an owner, legacy blobs are held across edits until chosen',()=>{
  const code=inside(source,'function composerFileSets(', 'function composerDraftSnapshotApplies(')
  const env={Blob, validateComposerDraft:()=>{},composerDraftAudience:x=>x}
  const split=runInNewContext(code+'\ncomposerFileSets',env)
  const old={id:'prior',kind:'image',blob:new Blob(['old'])}
  const own={id:'new',kind:'file',blob:new Blob(['new']),intakeSessionId:'A'}
  const foreign={...own,id:'other',intakeSessionId:'B'}
  const row={sessionId:'A',attachments:[old,own]}
  const first=split('A',row)
  assert.deepEqual(Array.from(first.live,x=>x.id),['new'])
  assert.deepEqual(Array.from(first.held,x=>x.id),['prior'])
  assert.throws(()=>split('A',{...row,attachments:[foreign]}))
  assert.throws(()=>split('B',row))
  const next=split('A',{...row,attachments:[],heldAttachments:first.held})
  assert.equal(next.live.length,0)
  assert.equal(next.held[0],old)
  const blocked=split('A',row,true)
  assert.equal(blocked.live.length,0)
  assert.equal(blocked.held.length,2)
  assert.match(source,/intakeSessionId: sid, stageImage:/)
  assert.match(source,/heldAttachments: held/)
  assert.match(source,/shell\.heldComposerFiles = .+held/)
  assert.match(source,/attachments\.some\(.+intakeSessionId !== sid/)
})
