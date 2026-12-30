// 真实 React 输入组件与固定的原生恢复、上传方法。存储、音频与发送均为内存合成数据。
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(join(root,'package.json'))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(root,'dev','harness'),'package.json'))('jsdom')
const dom = new JSDOM('<!doctype html><body></body>',{url:'http://127.0.0.1/'})
const { window } = dom
const { document, localStorage, MutationObserver, Event, Element } = window
Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
const { build } = require('esbuild')
const { act, createElement:h } = require('react')
const { createRoot } = require('react-dom/client')
const nativePath = 'optional-dsh-runtime-patches/patched-conversation/client.js'
const native = readFileSync(join(root,'..',nativePath),'utf8')
const { outputFiles } = await build({
  stdin:{resolveDir:root,contents:[
    "export { DraftKeeper, ComposerVoice } from './src/client/composer.js'",
    "export { keepDraft, takeDraft, forgetKeptFiles } from './src/client/draft-keep.js'",
    "export { PasteGuard, PasteDock } from './src/client/paste-card.js'",
    "export { VoiceMode } from './src/client/voice.js'",
  ].join('\n')},
  bundle:true,format:'cjs',platform:'browser',write:false,logLevel:'silent',
  external:['react','react-dom','@deepseek-ai/dsh-client-ui-primitives'],
})
const timers = new Set()
const engines = []
window.SpeechRecognition = class {
  constructor() { engines.push(this) }
  start() {}
  stop() { this.stopped=true }
  abort() { this.aborted=true }
  final(transcript) { this.onresult?.({resultIndex:0,results:[{isFinal:true,0:{transcript}}]}) }
}
let selected='a'
const world = {
  document,window,Element,Event,localStorage,MutationObserver,navigator:window.navigator,AbortController,
  File, DataTransfer:class { files=[];items={add:file=>this.files.push(file)} },
  setTimeout(fn,ms) { const timer={fn,ms};timers.add(timer);return timer },
  clearTimeout(timer) { timers.delete(timer) },
  __DS_BOT_ACTIVE_MAIN_SOURCE__:{getSnapshot:()=>({key:selected})},
  __DS_BOT_RAM_DECK__:{getSnapshot:()=>({botMode:true,activeMainId:selected})},
  require:name=>name==='react'||name==='react-dom'?require(name):{},
  module:{exports:{}},
}
runInNewContext(outputFiles[0].text,world)
const { DraftKeeper, ComposerVoice, VoiceMode, keepDraft, takeDraft, forgetKeptFiles, PasteGuard, PasteDock }=world.module.exports
function mount(t) {
  selected='a'
  const card=document.createElement('div')
  card.setAttribute('data-composer-card','')
  document.body.append(card)
  const root=createRoot(card)
  t.after(()=>{act(()=>root.unmount());card.remove();timers.clear();engines.length=0;forgetKeptFiles()})
  return {card,draw:(Component,props)=>act(()=>root.render(h(Component,props)))}
}
function move(sessionId) {
  selected=sessionId
  act(()=>{window.dispatchEvent(new window.CustomEvent('dsbot-deck-switch',{detail:{phase:'sync',sessionId}}))})
}
function advance(ms) {
  // 只执行这次推进前已有的定时器，回调新增的留给下一次。
  const pending = [...timers]
  act(()=>{for (const timer of pending) if (timer.ms===ms&&timers.delete(timer)) timer.fn()})
}
function inside(first,last) {
  const i=native.indexOf(first),j=native.indexOf(last,i)
  assert.ok(i>=0&&j>i,first)
  return native.slice(i,j)
}
function controller() {
  let id=0
  const uploads=[]
  const c=runInNewContext(
    inside('function composerDraftAudience(', '/** Scope-addressed conversation service')+
    '\nnew (class {\n'+inside('restoreDraftAttachments(sessionId, shell, saved, retryOnly) {','async runPromptWithTimeout(')+
    inside('createDrafts(sessionId, files, uploadImages) {','captureSubmittedAttachments(attachments) {')+'\n})()', {
      AbortController,File,Blob,clearTimeout,setTimeout,indexedDB:{},nextPaint:()=>Promise.resolve(),
      randomUUID:()=>'cache-'+(++id),isImageMediaType:()=>false,nativeSendList:async()=>[],nativeDraftMark:()=>undefined,
    })
  let status={}
  Object.assign(c,{
    draftAttachments:new Map(),fileUploadOperations:new Map(),draftUploadGenerations:new WeakMap(),
    fileUploadQueue:[],pendingFileUploads:new Set(),activeFileUploads:0,maxConcurrentFileUploads:2,
    activeComposerShells:new Map(),nativeSendDrafts:new Map(),nativeBadSends:new Map(),
    nativeDraftFingerprints:new Map(),nativeRestorePromises:new Map(),unsavedComposerDrafts:new Map(),
    nativeRestoring:new Set(),fileUploads:{getSnapshot:()=>status,update:fn=>fn(status),set:value=>{status=value}},
    persistComposerDraft(){},ctx:{fileUpload:{upload:(sid,file,name,signal,progress)=>new Promise(resolve=>uploads.push({sid,file,signal,progress,resolve}))}},
  })
  return {c,uploads}
}
test('返回同一聊天时，原生恢复先保留原附件 ID，插件不重复创建待上传或暂存副本', async t=>{
  const {draw}=mount(t)
  const {c,uploads}=controller()
  const sid='a',file=new File(['synthetic'],'same.txt',{type:'text/plain'})
  const item={blob:file,kind:'file',id:'persisted',name:file.name,mediaType:file.type,intakeSessionId:sid}
  c.readComposerDraft=async()=>({draft:{version:1,sessionId:sid,revision:'r',attachments:[item]}})
  const shell={snapshot:{phase:'plain',draft:'',draftRev:1,attachmentIds:[]},publish(){},notify(){assert.fail('unexpected native notice')},
    addAttachments(ids){this.snapshot.attachmentIds=[...this.snapshot.attachmentIds,...ids];return true}}
  const props={sessionId:sid,inputActions:shell,useRoster:sel=>sel({byId:{a:{id:sid}}}),
    useInput:sel=>sel({...shell.snapshot,nativeRestorePending:shell.nativeRestorePending}),
    actions:{draftFiles:ids=>c.resolveDraftAttachments(ids),restoreDraftFiles:(key,files)=>c.createDrafts(key,files,true).map(a=>a.id),reopenPastes(){}}}
  keepDraft({chatId:sid,part:sid,text:'',files:[{kind:'file',file}]})
  const restored=c.restoreNativeSend({sessionId:sid,getSnapshot:()=>({})},shell)
  draw(DraftKeeper,props)
  await restored
  draw(DraftKeeper,props)
  for(const u of uploads) u.resolve({ok:true,value:{receiptId:'a'}})
  await Promise.all(c.pendingFileUploads)
  assert.deepEqual({ids:shell.snapshot.attachmentIds,held:shell.heldComposerFiles.length,uploads:uploads.map(u=>u.sid)},
    {ids:['persisted'],held:0,uploads:['a']})
})
test('输入框重绑后，旧上传的进度、结果和错误重试都不能替换新归属',async()=>{
  const {c,uploads}=controller()
  const [{id}]=c.createDrafts('a',[new File(['synthetic'],'sample.txt')],true)
  c.rebindDraftFiles('b',[id],true)
  assert.equal(uploads[0].signal.aborted,true)
  uploads[0].progress({loaded:12})
  assert.equal(c.fileUploads.getSnapshot()[id].loaded,0)
  uploads[1].resolve({ok:false,error:{code:'fixture',message:'synthetic'}})
  uploads[0].resolve({ok:true,value:{receiptId:'old'}})
  await Promise.all(c.pendingFileUploads)
  assert.equal(c.fileUploads.getSnapshot()[id].status,'error')
  c.retryFileUpload('a',id)
  c.retryFileUpload('b',id)
  for (const u of uploads.slice(2)) u.resolve({ok:true,value:{receiptId:u.sid}})
  await Promise.all(c.pendingFileUploads)
  assert.deepEqual(uploads.map(u=>u.sid),['a','b','b'])
  assert.equal(c.fileUploads.getSnapshot()[id].receiptId,'b')
})
test('隐藏后回切，同一输入框不接受旧录音，正常停止仍能收到最后一句',t=>{
  const {draw,card}=mount(t),writes=[]
  draw(ComposerVoice,{sessionId:'a',useRoster:sel=>sel({}),useUi:sel=>sel({}),actions:{speech:()=>undefined},
    inputActions:{captureInsertion:()=>({}),insertText:text=>writes.push(text)}})
  const click=()=>act(()=>card.querySelector('button.bt-mic').click())
  click()
  const first=engines[0]
  move('b')
  act(()=>first.final('hidden'))
  move('a')
  act(()=>first.final('late'))
  click()
  const current=engines[1]
  if(current) {
    act(()=>first.onend?.())
    click()
    act(()=>current.final('normal'))
  }
  assert.deepEqual(writes,['normal'])
  assert.equal(first.aborted,true)
  assert.equal(current.stopped,true)
})
test('语音会话关闭后，浏览器迟到的识别结果不得发送',t=>{
  const {draw}=mount(t),sent=[]
  draw(VoiceMode,{sessionId:'a',roster:{byId:{},roomsById:{},exchangeTurns:{}},
    useSessions:()=>-1,useSessionStatus:()=>false,actions:{speech:()=>undefined,send:async(id,text)=>sent.push([id,text])}})
  advance(250)
  const first=engines[0]
  assert.ok(first)
  draw(()=>null,{})
  act(()=>first.final('late'))
  assert.deepEqual(sent,[])
})
test('发送被拒绝时不得解除用户刚设置的暂停',async t=>{
  const {draw,card}=mount(t)
  let reject
  draw(VoiceMode,{sessionId:'a',roster:{byId:{},roomsById:{},exchangeTurns:{}},
    useSessions:()=>-1,useSessionStatus:()=>false,actions:{speech:()=>undefined,send:()=>new Promise((_,fail)=>{reject=fail})}})
  advance(250)
  act(()=>engines[0].final('one'))
  act(()=>card.querySelector('.bt-voice-btn').click())
  assert.equal(card.querySelector('.bt-voice-stage').dataset.phase,'paused')
  await act(async()=>reject(new Error('synthetic')))
  assert.equal(card.querySelector('.bt-voice-stage').dataset.phase,'paused')
})
test('长粘贴上传被拒后，等发送锁解除再回填，保留失败后输入框中已有内容',t=>{
  const {draw}=mount(t)
  const block={id:'block',text:'p'.repeat(1630),attachmentId:null}
  const state={draft:'typed',phase:'plain',attachmentIds:[]},blocks=[block],events=[]
  const props={sessionId:'a',useInput:sel=>sel(state),useUi:sel=>sel({paste:{a:blocks}}),
    actions:{removePaste:sid=>events.push([sid,'removed'])},
    inputActions:{captureInsertion:()=>({}),insertText:()=>false,setDraft:text=>events.push([state.phase,text.length])}}
  draw(PasteGuard,props)
  state.phase='sending'
  draw(PasteGuard,props)
  advance(3000)
  state.phase='plain'
  state.draft='restored'
  draw(PasteGuard,props)
  advance(3000)
  assert.deepEqual(events,[['plain',1638],['a','removed']])
})

test('无目标、已移除和旧版无归属的附件不得触发重试',()=>{
  const {c}=controller()
  const starts=[]
  c.beginFileUpload=(sid,file)=>starts.push([sid,file?.id])
  const inputs=[
    [undefined,undefined],['a',undefined],[undefined,{id:'sample'}],['a',{id:'sample'}],
    [null,{id:'sample',intakeSessionId:null}],['',{id:'sample',intakeSessionId:''}],
    [undefined,{id:'sample',intakeSessionId:'a'}],['a',{id:'sample',intakeSessionId:'a'}],
  ]
  for (const [sid,file] of inputs) {
    c.draftAttachments.clear()
    if(file)c.draftAttachments.set('sample',file)
    c.fileUploads.set({sample:{status:'error'}})
    c.retryFileUpload(sid,'sample')
  }
  assert.deepEqual(starts,[['a','sample']])
})
test('识别器同步结束或启动失败后仍能再次听写，中止抛错也不能保留回调',t=>{
  const {draw,card}=mount(t),writes=[]
  const Api=window.SpeechRecognition
  window.SpeechRecognition=class extends Api {
    start(){
      if(engines.length===1)this.onend()
      if(engines.length===2)throw new Error('synthetic failure')
    }
    abort(){throw new Error('synthetic failure')}
  }
  t.after(()=>{window.SpeechRecognition=Api})
  draw(ComposerVoice,{sessionId:'a',useRoster:sel=>sel({}),useUi:sel=>sel({}),actions:{speech:()=>undefined},
    inputActions:{captureInsertion:()=>({}),insertText:text=>writes.push(text)}})
  const click=()=>act(()=>card.querySelector('button.bt-mic').click())
  click()
  click()
  click()
  assert.equal(engines.length,3)
  assert.equal(card.querySelector('button.bt-mic').getAttribute('aria-pressed'),'true')
  act(()=>engines[2].final('ok'))
  let errors=0
  const onError=e=>{errors++;e.preventDefault()}
  window.addEventListener('error',onError)
  try {move('b')}finally{window.removeEventListener('error',onError)}
  for(const engine of engines)act(()=>engine.final('stale'))
  assert.equal(errors,0)
  assert.equal(engines[2].stopped,true)
  assert.deepEqual(writes,['ok'])
})
test('录音期间会话切换立即关闭面板，延迟布局事件不关闭新面板',t=>{
  const {draw}=mount(t),sent=[],closed=[]
  draw(VoiceMode,{sessionId:'a',roster:{byId:{},roomsById:{},exchangeTurns:{}},
    useSessions:()=>-1,useSessionStatus:()=>false,actions:{speech:()=>undefined,send:async(id,text)=>sent.push([id,text]),closeVoice:()=>closed.push('a')}})
  advance(250)
  move('a')
  assert.deepEqual(closed,[])
  act(()=>{window.dispatchEvent(new window.CustomEvent('dsbot-deck-switch',{detail:{phase:'settled',sessionId:'b'}}))})
  assert.deepEqual(closed,[])
  move('b')
  act(()=>engines[0].final('late'))
  assert.deepEqual(sent,[])
  assert.deepEqual(closed,['a'])
})
test('已切到其他聊天但旧输入框仍在，长粘贴不能创建文件或回填卡片',t=>{
  const {draw,card}=mount(t),records=[]
  const props={sessionId:'a',useUi:sel=>sel({}),useInput:sel=>sel({attachmentIds:[],draft:'',phase:'plain'}),
    actions:{addPaste:sid=>records.push(sid)}}
  draw(PasteGuard,props)
  const input=document.createElement('input')
  input.type='file'
  Object.defineProperty(input,'files',{value:[],writable:true})
  card.append(input)
  input.addEventListener('change',()=>records.push('file'))
  const text='long'.repeat(500)
  const paste=()=>{
    const event=new Event('paste',{bubbles:true,cancelable:true})
    Object.defineProperty(event,'clipboardData',{value:{files:[],getData:()=>text}})
    card.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
  }
  move('b')
  paste()
  move('a')
  paste()
  assert.deepEqual(records,['file','a'])
})
test('长粘贴卡片的人工操作在原生恢复和发送中都不可用，失败解锁后能移除',t=>{
  const {draw,card}=mount(t)
  const state={draft:'before',phase:'plain',nativeRestorePending:true,attachmentIds:['one']}
  const block={id:'id',text:'test',attachmentId:'one'},events=[]
  const props={sessionId:'a',useUi:sel=>sel({paste:{a:[block]}}),useInput:sel=>sel(state),
    actions:{removePaste:sid=>events.push(sid)},inputActions:{removeAttachment:id=>events.push(id)}}
  const click=()=>act(()=>card.querySelector('.bt-paste-x').click())
  draw(PasteDock,props)
  click()
  state.nativeRestorePending=false
  for (const phase of ['adjudicating','submitting','sending','plain']) {
    state.phase=phase
    draw(PasteDock,props)
    click()
  }
  assert.deepEqual(events,['one','a'])
})


test('已缓存的同一会话重新核对附件时，即使卸载也不按发送清空缓存',t=>{
  const {draw}=mount(t)
  const state={draft:'draft',attachmentIds:['kept'],phase:'plain',nativeRestorePending:false}
  const props={sessionId:'a',inputActions:{},useRoster:sel=>sel({byId:{a:{id:'a'}}}),useInput:sel=>sel(state),
    actions:{draftFiles:ids=>ids.map(id=>({kind:'file',file:new File(['synthetic'],id)}))}}
  draw(DraftKeeper,props)
  Object.assign(state,{draft:'',attachmentIds:[],nativeRestorePending:true})
  draw(DraftKeeper,props)
  draw(()=>null,{})
  const saved=takeDraft({chatId:'a',part:'a-2',text:'',attached:0})
  assert.equal(saved.text,'draft')
  assert.deepEqual(Array.from(saved.files,a=>a.file.name),['kept'])
})

after(()=>{dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.IS_REACT_ACT_ENVIRONMENT})
