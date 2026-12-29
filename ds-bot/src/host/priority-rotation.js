import { isDeepStrictEqual } from 'node:util'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'

// 收件箱对同编号换位保留了最初到达次序。普通输入晚到时，重新登记尚未被领取的加急项。
// 只记录原编号与范围，不复制内容。中断恢复仅接受紧跟意图的那一次精确移出。
const rotation='plugin:ds-bot/priority-rotation'
const rowIds=list=>list.map(m=>m.id)
const same=(ids,list)=>Array.isArray(ids) && ids.length===list.length && list.every((m,i)=>m.id===ids[i])
const hot=m=>m.source?.kind==='bot' && m.source.form==='relay' && m.source.role!=='board' &&
  m.source.audience!=='user' && typeof m.source.mainBotPriority==='boolean'
export function restoreRotation(session,inbox,moving) {
  const tail=session.snapshotEvents(Math.max(0,(session.seq??0)-32))
  const last=tail.findLastIndex(e=>e.type==='agent/inbox/spliced')
  if(last<=0 || tail[last-1].type!==rotation) return
  const plan=pluginRecordOf(tail[last-1])?.data
  const splice=tail[last].data
  if(plan?.version!==1 || plan.sessionId!==session.id || splice.target!=='next-turn' ||
      splice.start!==plan.start || !Number.isSafeInteger(plan.start) || plan.start<0 ||
      !Array.isArray(plan.ids) || splice.removedCount!==plan.ids.length ||
      tail.slice(last+1).some(e=>e.type==='user/message')) return
  const original=[]
  for(const event of session.snapshotEvents()) {
    if(event.seq>=tail[last-1].seq) break
    if(event.type!=='agent/inbox/spliced'||event.data.target!=='next-turn') continue
    const {start,removedCount=0,inserted}=event.data
    if(start<0 || start+removedCount>original.length) return
    original.splice(start,removedCount,...inserted)
  }
  const segment=original.slice(plan.start,plan.start+plan.ids.length)
  const keep=segment.filter(m=>!hot(m))
  if(!same(plan.ids,segment) || !keep.length || keep.length===segment.length ||
      !isDeepStrictEqual(keep,splice.inserted) || !isDeepStrictEqual(keep,inbox.nextTurn.slice(plan.start,plan.start+keep.length))) return
  const current=new Set([...inbox.nextTurn,...inbox.nextStep].map(m=>m.id))
  if(segment.some(m=>hot(m)&&current.has(m.id))) return
  for (const m of keep) moving.set(m.id,{inbox,exchangeId:m.source.exchangeId})
  try { inbox.splice('next-turn',plan.start,keep.length,segment) }
  finally { for (const m of keep) moving.delete(m.id) }
  return true
}

export function rotate(session,inbox,start,before,after,moving) {
  const keep=before.filter(m=>!hot(m))
  if(!keep.length || keep.length===before.length) return false
  appendPluginRecord(session,rotation,{version:1,sessionId:session.id,start,ids:rowIds(before)})
  for(const m of before) if(hot(m)) moving.set(m.id,m.source.exchangeId)
  try {
    inbox.splice('next-turn',start,before.length,keep)
    for(const m of before) if(hot(m)) moving.delete(m.id)
    const current=inbox.nextTurn.slice(start,start+keep.length)
    if(!isDeepStrictEqual(keep,current)) {
      // 同步订阅者撤回或改写了别的输入。保留现场队列，单独归还尚未出现的原件。
      const live=new Set([...inbox.nextTurn,...inbox.nextStep].map(m=>m.id))
      const held=after.filter(m=>hot(m)&&!live.has(m.id))
      if(held.length) inbox.splice('next-turn',inbox.nextTurn.length,0,held)
    } else {
      inbox.splice('next-turn',start,keep.length,after)
    }
  } catch(error) {
    restoreRotation(session,inbox,moving)
    throw error
  }
  return true
}
