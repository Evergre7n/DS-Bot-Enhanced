import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskTile, TaskPage, groupRows, TaskColumns, BoardWorkspace, BoardButton } from '../src/client/team-board.js'

const roster = { ready: true, bots: [{ id: 'a', name: 'Alpha' }], byId: { a: { id: 'a', name: 'Alpha' } }, roomsById: {}, sections: [], rooms: [] }
const row = { botId: 'a', id: 'task-not-on-face', reportDue:'progress', title: 'Verify installer', status: 'doing', notes: 'secret',
  priority: 'urgent', progress: { done: 2, total: 4 }, dueAt: 1000, reason: 'Never on face' }
test('both layouts render only the title, owner and progress of a card', () => {
  for (const compact of [false,true]) {
    const html = renderToStaticMarkup(h(TaskTile, { card: row, roster, compact }))
    const text = html.replace(/<svg.*?<\/svg>/gs, '').replace(/<[^>]+>/g,'').trim()
    assert.equal(text.replace(/\s/g,''), 'VerifyinstallerAlpha2/4')
    assert.doesNotMatch(html, /Never on face|task-not-on-face|urgent|secret/)
  }
})
test('the standalone board and rail entries are available without a chat, data or a DOM', () => {
  const props = { roster, actions: {}, scope: {}, paneLeft: 260 }
  assert.match(renderToStaticMarkup(h(BoardWorkspace,props)), /Task board/)
  assert.match(renderToStaticMarkup(h(BoardButton,props)), /Task board/)
  assert.match(renderToStaticMarkup(h(BoardWorkspace,props)), /Report needed/)
})

test('large task and archive columns mount a bounded first page without hiding the true total', () => {
  const cards = Array.from({ length:3000 }, (_,i) => ({ ...row,id:'t'+i,title:'Example-' + i }))
  for (const compact of [true,false]) {
    const html = renderToStaticMarkup(h(TaskPage,{ cards, roster, compact }))
    const count = (html.match(/bt-task-title/g) ?? []).length
    assert.ok(count >= 10 && count <= 48, count)
    assert.match(html,/Example-0</)
    assert.match(html,/3000/)
    assert.match(html,/Next page/)
    assert.doesNotMatch(html,/Example-2999/)
  }
})

test('board phase: both layouts separate unstarted work, missing reports and pending controls without duplicates', () => {
  const cards = [{status:'ready'}, {reportDue:'progress'}, {pendingControl:'pause'}, {reportDue:undefined}].map((c,i) =>
    ({ ...row, ...c, id:'s'+i, title:'Scoped row '+i }))
  for (const compact of [true,false]) {
    const { lanes, count } = groupRows(cards,{},roster,Date.now())
    assert.equal(count,4)
    const html = renderToStaticMarkup(h(TaskColumns,{ lanes, roster, compact }))
    for (const [i,lane] of ['ready','report','confirm','doing'].entries()) {
      const segment = html.split('data-status="'+lane+'"').at(1)?.split('data-status=')[0] ?? ''
      assert.ok(segment.includes('Scoped row '+i), lane)
      assert.equal(html.split('Scoped row '+i+'<').length,2)
    }
  }
})

test('card audit: an unverified closeout cannot appear as ongoing, accepted or a pending control', () => {
  const old = { ...row, reportDue:undefined, progress:{ done:0, total:0 }, needsCloseout:true }
  const current = { ...old, id:'active', title:'Ongoing', needsCloseout:undefined }
  const control = { ...old, id:'control', title:'Pending', pendingControl:'pause' }
  const { lanes, count } = groupRows([old,current,control],{},roster,Date.now())
  assert.equal(count,3)
  assert.deepEqual(lanes.get('doing'),[current])
  assert.deepEqual(lanes.get('confirm'),[old,control])
  for (const compact of [true,false]) {
    const html = renderToStaticMarkup(h(TaskColumns,{ lanes, roster, compact }))
    assert.match(html,/Closeout unverified/)
    assert.equal(html.split('Verify installer<').length,2)
    assert.doesNotMatch(html,/Never on face/)
  }
})

test('boot review: pending recovery is not ongoing work in either view', () => {
  const card = { ...row, status:'doing', reportDue:undefined, progress:{done:0,total:0}, recoveryPending:true }
  const live = { ...card, id:'live', recoveryPending:undefined }
  const { lanes, count } = groupRows([card,live],{},roster,Date.now())
  assert.equal(count,2)
  assert.deepEqual(lanes.get('doing'),[live])
  assert.deepEqual(lanes.get('confirm'),[card])
  for (const compact of [false,true]) {
    const html = renderToStaticMarkup(h(TaskColumns,{ lanes, roster, compact }))
    assert.match(html,/Recovery unverified/)
    assert.doesNotMatch(html,/Closeout unverified/)
  }
})

test('issuer actions: dependency review is localized and never adds text to the card face',async () => {
  const { DICTIONARY } = await import('../src/client/i18n.js')
  const key = 'A required subtask was stopped or cancelled. The issuer must review it before the parent task can be submitted.'
  for (const lang of ['zh','zh-TW','ja','ko','es','fr','de']) {
    assert.ok(DICTIONARY[lang][key]?.length > 8,lang)
    assert.notEqual(DICTIONARY[lang][key],key)
  }
  assert.match(DICTIONARY.zh[key],/必需子任务.*不能提交.*派单方/u)
  for (const compact of [false,true]) {
    const render = card => renderToStaticMarkup(h(TaskTile, {card,roster,compact})).replace(/<svg.*?<\/svg>/gs,'')
    assert.equal(render({...row,stoppedRequired:2}),render(row))
  }
})

test('receipt warning: localize recovery and genuine registration failures separately', async () => {
  const { DICTIONARY } = await import('../src/client/i18n.js')
  assert.match(DICTIONARY.zh['A registration receipt is required'],/登记/u)
  assert.match(DICTIONARY.zh['Recovery could not be verified for a submitted task. Check the original delivery.'],/已提交.*核对/u)
})

test('receipt warning: a Chinese page can translate both reasons before the shell connects', async () => {
  const { boardWarning } = await import('../src/client/board-view.js')
  const saved = ['window','document'].map(k => [k,Object.getOwnPropertyDescriptor(globalThis,k)])
  try {
    globalThis.window = {}
    globalThis.document = { documentElement:{lang:'zh'} }
    assert.match(boardWarning('A registration receipt is required'),/尚未确认登记/u)
    assert.match(boardWarning('Recovery could not be verified for a submitted task. Check the original delivery.'),/任务已提交/u)
    assert.equal(boardWarning('Other failure'), 'Other failure')
    globalThis.document.documentElement.lang = 'en'
    assert.equal(boardWarning('A registration receipt is required'),'A registration receipt is required')
  } finally {
    for (const [key,entry] of saved) {
      if (entry) Object.defineProperty(globalThis,key,entry)
      else delete globalThis[key]
    }
  }
})

test('notice review: both layouts show a waived notice once in confirmation without exposing comments',async()=>{
  const card={...row,status:'doing',noticeReview:true,reportDue:undefined,progress:{done:0,total:0},title:'Advisory only'}
  const active={...card,id:'open',title:'Ongoing',noticeReview:undefined}
  const {lanes,count}=groupRows([card,active],{},roster,Date.now())
  assert.equal(count,2)
  assert.deepEqual(lanes.get('confirm'),[card])
  assert.deepEqual(lanes.get('doing'),[active])
  for (const compact of [true,false]) {
    const html=renderToStaticMarkup(h(TaskColumns,{lanes,roster,compact}))
    assert.match(html,/Verify notice/)
    assert.equal(html.split('Advisory only<').length,2)
    assert.doesNotMatch(html,/Closeout unverified|Recovery unverified|Never on face|secret/)
  }
  const {DICTIONARY}=await import('../src/client/i18n.js')
  assert.equal(DICTIONARY.zh['Verify notice'],'通知待核')
})

test('historical goal: fold a verified duplicate in both layouts and keep exact search available',async()=>{
  const {boardStats}=await import('../src/client/board-view.js')
  const a={botId:'a',issuerId:'b',status:'review',id:'card-a',title:'Report',progress:{done:1,total:1},lastProgressAt:8}
  const b={...a,id:'card-b',title:'Follow up',foldedInto:a.id}
  const list=[a,b]
  assert.equal(groupRows(list,{},roster,10).count,1)
  assert.equal(groupRows(list,{alert:'review'},roster,10).count,1)
  assert.equal(groupRows(list,{query:'Alpha'},roster,10).count,1)
  assert.deepEqual(groupRows(list,{query:'card-b'},roster,10).lanes.get('review').map(c=>c.id),['card-b'])
  assert.equal(groupRows(list,{query:'Follow up'},roster,10).count,1)
  assert.equal(boardStats(list,10).open,1)
  assert.equal(boardStats(list,10).review,1)
})

test('queued recovery: the detail hint is localized and does not change either card layout',async () => {
  const { DICTIONARY } = await import('../src/client/i18n.js')
  const key = 'A request to resume this task was queued when these details loaded. Execution has not been confirmed.'
  for (const lang of ['zh','zh-TW','ja','ko','es','fr','de']) {
    assert.ok(DICTIONARY[lang][key]?.length > 8,lang)
    assert.notEqual(DICTIONARY[lang][key],key)
  }
  assert.match(DICTIONARY.zh[key],/排队.*尚未确认/u)
  for (const compact of [false,true]) {
    const render = flag => renderToStaticMarkup(h(TaskTile, {card:{...row,status:'blocked',recoveryQueued:flag},roster,compact})).replace(/<svg.*?<\/svg>/gs,'')
    assert.equal(render(true),render(false))
  }
})

test('older Bot reviews stay counted with one toggle and never conceal user decisions or required work', () => {
  const now = 1900000000000
  const review = { ...row, reportDue:undefined, status:'review', priority:'normal', dueAt:undefined,
    issuerId:'reviewer', reviewAt:now - 86400000 }
  const cards = [{ title:'Old submission' }, { title:'My decision', issuerId:undefined },
    { title:'Active dependency', parentId:'parent' }, { title:'Known deadline', dueAt:now + 1 },
    { title:'Urgent assignment', priority:'urgent' }, { title:'New delivery', reviewAt:now - 86399999 },
    { title:'No timing evidence', reviewAt:undefined }, { title:'Accepted result', status:'done' },
    { title:'Return pending', pendingDispatch:'rework' }].map((x,i) => ({ ...review, ...x, id:'r'+i }))
  for (const compact of [false,true]) {
    const render = (filter={}) => {
      const { lanes, archived } = groupRows(cards,filter,roster,now)
      if (!filter.query) {
        assert.equal(lanes.get('review').length, 8)
        assert.deepEqual(archived.map(c=>c.id),filter.alert === 'review' ? [] : ['r7'])
      }
      return renderToStaticMarkup(h(TaskColumns,{ lanes, compact, roster, now, filter }))
    }
    const html = render()
    assert.match(html,/aria-expanded="false"/)
    assert.match(html,/Bot reviews/)
    assert.doesNotMatch(html,/Old submission|Accepted result/)
    for (const x of cards.slice(1)) if (x.status === 'review') assert.ok(html.includes(x.title),x.title)
    assert.match(render({query:'Old submission'}),/Old submission/)
    assert.match(render({alert:'review'}),/Old submission/)
  }
})

test('the board uses the execution score, re-ranks as deadlines approach and keeps scores off the tile', () => {
  const now=1800000000000
  const a={ ...row, id:'t-a', title:'Proofread', reportDue:undefined, priority:'normal', createdAt:1,
    dueAt:null,rating:{importance:80,urgency:75},updatedAt:now }
  const b={ ...a, id:'t-b', title:'Checklist', createdAt:2, updatedAt:now-50, dueAt:now+86400000,
    rating:{importance:72,urgency:2} }
  const order = (filter,at=now) => groupRows([a,b],filter,roster,at).lanes.get('doing').map(c=>c.id)
  assert.deepEqual(order({}),['t-a','t-b'])
  assert.deepEqual(order({},now+23*3600000),['t-b','t-a'])
  assert.deepEqual(order({sort:'recent'},now+23*3600000),['t-a','t-b'])
  assert.deepEqual(order({sort:'due'}),['t-b','t-a'])
  b.scoreOverride={importance:100,urgency:90}
  assert.deepEqual(order({}),['t-b','t-a'])
  const face=renderToStaticMarkup(h(TaskTile,{card:b,roster}))
  assert.doesNotMatch(face,/Importance|Urgency|Priority score|96\/100/)
})

test('follow-up details explain a hold without implying execution or changing either task tile', async () => {
  const {followUpText}=await import('../src/client/board-sheet.js')
  const notes=[
    [{state:'session'},/conversation/],
    [{state:'verify'},/original assignment/],
    [{state:'closeout'},/turn results/],
    [{state:'ready',kind:'review'},/available reviewer/],
    [{state:'ready',kind:'coordinate'},/coordination/],
    [{state:'ready',kind:'work'},/available seat/],
    [{state:'unassigned'},/Assignment needed/],
  ]
  for(const [followUp,pattern] of notes) {
    const card={...row,followUp}
    assert.match(followUpText(card),pattern)
    for(const compact of [false,true]) {
      const tile=card=>{
        const html=renderToStaticMarkup(h(TaskTile,{card,roster,compact}))
        // SVG 遮罩每次创建均有独立编号，先验证遮罩及引用成对，再逐字比较其余标记。
        const mask=html.match(/<mask id="(bt-mark-\d+)"/)?.[1]
        assert.ok(mask && html.includes('mask="url(#'+mask+')"'))
        assert.equal(html.split(mask).length,3)
        return html.replaceAll(mask,'mask-pair')
      }
      assert.equal(tile(row),tile(card))
      assert.notEqual(tile(row),tile({...card,title:'A different objective'}))
    }
    assert.equal(followUpText({...card,status:'done'}),undefined)
    assert.equal(followUpText({...card,recoveryQueued:true}),undefined)
    assert.equal(followUpText({...card,control:{type:'pause'}}),undefined)
  }
  assert.equal(followUpText({...row,followUp:{state:'waiting',at:11},blockage:{reviewAt:11}}),undefined)
  assert.equal(followUpText({...row,followUp:{state:'unknown-private-value'}}),undefined)
  assert.equal(followUpText({...row,followUp:{state:'constructor'}}),undefined)
})

test('parent progress stays in collapsed details and the delegation label has translations',async()=>{
  const { ParentProgress }=await import('../src/client/board-sheet.js')
  const { DICTIONARY }=await import('../src/client/i18n.js')
  const activity={ownerAt:10,childAt:20,deliveryAt:30,acceptedAt:40,issueAt:50,
    required:76,remaining:4,blocked:3,reviewing:1,paused:0,stopped:0}
  const result=renderToStaticMarkup(h(ParentProgress,{activity}))
  assert.match(result,/Required subtasks remaining 4\/76/)
  assert.match(result,/Blocked 3/)
  assert.match(result,/Awaiting acceptance 1/)
  assert.doesNotMatch(result,/<details[^>]+open|Paused 0/)
  assert.equal(renderToStaticMarkup(h(ParentProgress,{})),'')
  for (const label of ['Required subtasks remaining','Owner progress','Subtask progress',
    'Latest submission','Latest acceptance','Latest issue','User-delegated review']){
    for (const lang of ['zh','zh-TW','ja','ko','es','fr','de'])assert.ok(DICTIONARY[lang][label],lang+' '+label)
  }
  assert.equal(DICTIONARY.zh['User-delegated review'],'用户委托核验')
  for(const compact of [false,true]){
    const render=card=>renderToStaticMarkup(h(TaskTile,{card,roster,compact})).replace(/<svg.*?<\/svg>/gs,'')
    assert.equal(render({...row,activity}),render(row))
  }
})
