import { promoteOwnTurnTexts } from '../src/client/text.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { install, antigravityStartupContext } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

test('direct and both native openings keep the language of progress separate from tool output', t => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const bot = { name:'Worker', instructions:'Keep file names unchanged.' }
  const rt = { ctx, selfOf:id=>id, botOf:id=>id==='worker'?bot:undefined, isMain:()=>false }
  install(rt)
  const full = ctx.sections.get('bot-identity').text({agent:{id:'worker'}})
  const views = [full, ...[false,true].map(first => antigravityStartupContext(full,rt,'worker',first))]
  assert.equal(new Set(views).size,3)
  for (const guide of views) {
    assert.equal(guide.split('中文对话用中文汇报进度和结果').length,2)
    assert.ok(guide.includes('按用户指定语言'))
    assert.ok(guide.includes('保留原文'))
    assert.ok(guide.includes(bot.instructions))
    assert.ok(guide.includes('[PASS]'))
  }
  assert.equal(antigravityStartupContext('custom',rt,'worker',true),'custom')
  const action = {kind:'reasoning',text:'▸ Read'}
  const text = value => ({kind:'text',text:value})
  const note = 'Checking the current step.'
  const monitor = 'Monitoring the local run.'
  const body = '核对完成。'
  function show(lines, running=false, request='请核对') {
    const blocks = [action,...lines]
    const inputs = [{source:{kind:'user'}, content:[{type:'text',text:request}]}]
    return promoteOwnTurnTexts({blocks,inputs,running,ownBotChat:true,
      rawTexts:blocks.filter(b=>b.kind==='text').map(b=>b.text)})
  }
  const sequence = [text(note),action,text(monitor),action,text(body)]
  const result = show(sequence)
  assert.deepEqual(result.visibleTexts,[body])
  assert.deepEqual(result.progressTexts,[note,monitor])
  for (const request of ['请翻译','用英语回答','请用 EN 回复','Please check']) {
    assert.deepEqual(show(sequence,false,request).visibleTexts,[note,monitor,body])
  }
  for (const line of ['Testing showed zero failures.','Monitoring is disabled.','Reading [the source](./docs.txt).',
    'Reading test.js.','Checking **important** files.','Testing "ok".']) {
    assert.equal(show([text(line),action,...sequence]).visibleTexts[0],line)
  }
  assert.deepEqual(show([text(note),action,text(monitor)]).visibleTexts,[note,monitor])
  assert.deepEqual(show([text(note),action,text(monitor),action,text(note)]).visibleTexts,[note,monitor,note])
  for (const s of ['Check','Checking ',note]) {
    assert.deepEqual(show([text(s)],true).visibleTexts,[])
    assert.deepEqual(show([text(s),{kind:'reasoning',text:'▸ '}],true).visibleTexts,[])
  }
})
