import {promoteOwnTurnTexts} from '../src/client/text.js'
import test from 'node:test'
import assert from 'node:assert/strict'

const act = {kind:'reasoning',text:'▸ Read'}
const reply = '这是核对结果。'
const updates = ['Checking the output.', '\n\nMonitoring the `2` tests for `Alpha/Beta`.', 'Testing `draft` in `area`.', 'Reading the status for `item`.', 'Checking the plan.']
function render(items,request='请核对',running=false) {
  const blocks = items.flatMap(item => [act,{kind:'text',text:item}])
  const inputs = [{source:{kind:'user'},content:[{type:'text',text:request}]}]
  return promoteOwnTurnTexts({rawTexts:items,blocks,inputs,ownBotChat:true,isNonUserOwnTurn:false,running})
}

test('keep inline labels verbatim inside background progress', () => {
  const v=render([...updates,reply])
  assert.deepEqual(v.visibleTexts,[reply])
  assert.deepEqual(v.progressTexts,updates)
})
test('protect English answers, literal text, negatives, links, code, and repetitions', () => {
  for (const requested of ['原样回答','例句','英文回答','Translate','Give the answer']) {
    assert.deepEqual(render([...updates,reply],requested).visibleTexts,[...updates,reply])
  }
  for (const answer of ['Reading `test.js`.','Reading `err` is invalid.','Checking does not work.',
    'Testing did not pass.', 'Checking `item` failed.', 'Checking cannot proceed.', 'Testing never failed.',
    "Reading 'sample'.", 'Testing _alpha_.', 'Testing `unterminated.', 'Checking `let x = 7`.',
    'Reading **data**.', 'Reading `https://sample.invalid`.', 'Reading x\ny.', 'Testing `a(){}`.']) {
    const v=render([answer,...updates,reply])
    assert.ok(v.visibleTexts.includes(answer),answer)
    assert.ok(!v.progressTexts?.includes(answer))
  }
  const line=updates[1]
  assert.deepEqual(render([line,reply]).visibleTexts,[line,reply])
  assert.deepEqual(render([line,...updates,reply]).visibleTexts,[line,line,reply])
  assert.deepEqual(render([...updates,'Checking the last file.']).visibleTexts,['Checking the last file.'])
})

test('fold transitions only between real actions with later Chinese answer, retain risks', () => {
  const bridge='Confirmed the **batch**. Now checking the output for matches.'
  assert.deepEqual(render([...updates,bridge,reply]).visibleTexts,[reply])
  assert.deepEqual(render([bridge,...updates,reply]).visibleTexts,[bridge,reply])
  assert.deepEqual(render([...updates,bridge]).visibleTexts,[bridge])
  assert.deepEqual(render([...updates,bridge,'Done.']).visibleTexts,[bridge,'Done.'])
  for (const line of ['Confirmed a failure. Now writing the report.', 'Confirmed permission denied. Now waiting for a decision.',
    'Checking the permission error.', 'Confirmed the files. Now requesting approval.', 'Testing failed.', 'Monitoring critical changes.']) {
    assert.deepEqual(render([...updates,line,reply]).visibleTexts,[line,reply])
  }
})
