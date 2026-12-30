// ACP 重载旧会话时可能将历史输出作为一次工具调用的前缀送进聊天。
// 旧记录只折叠展示。不要按消息内容去重、重排时间或改写 DSH 事件。
const KIND = 'ds-bot-native-replay'
const MIN_PAIRS = 16
const BURST_MS = 500
const QUIET_MS = 2000

// 仅处理单次突发、逐块可对照、有明确停顿且仍有后续新内容的历史形态。
// 不把一段长引用、重复的回答、单纯的 PASS 或正常工具活动判作回放。
export function replayPrefix(event) {
  const { message, stream } = event?.data ?? {}
  const blocks = message?.content
  if (event?.type !== 'assistant/message' || event.surfaceOp !== 'append' ||
      message?.source?.provider !== 'local-antigravity' || message.role !== 'assistant' ||
      !message.id || !Number.isSafeInteger(event.seq) || event.seq < 0 ||
      !Number.isSafeInteger(event.data.turn) || event.data.turn < 0 || !Number.isSafeInteger(event.data.step) ||
      !Array.isArray(blocks) || blocks.length <= 2 * MIN_PAIRS || !Array.isArray(stream)) return 0
  const origin = stream[0]?.time
  if (!Number.isSafeInteger(origin)) return 0
  let end = origin, markers = 0, activities = 0
  for (let i = 0; i + 1 < blocks.length; i++) {
    const type = i % 2 ? 'reasoning' : 'text'
    const block = blocks[i], start = stream[3*i], parts = stream[3*i+1], finish = stream[3*i+2]
    if (block?.type !== type || typeof block.text !== 'string' ||
        start?.type !== 'chunk' || start.chunk?.type !== 'block-start' ||
        start.chunk.index !== i || start.chunk.blockType !== type ||
        parts?.type !== type + '-chunks' || parts.index !== i ||
        !Array.isArray(parts.texts) || !Array.isArray(parts.dt) || parts.texts.length !== parts.dt.length + 1 ||
        finish?.type !== 'chunk' || finish.chunk?.type !== 'block-end' || finish.chunk.index !== i ||
        finish.chunk.block?.type !== type || finish.chunk.block.text !== block.text ||
        !Number.isSafeInteger(start.time) || start.time < end ||
        !Number.isSafeInteger(parts.time0) || parts.time0 < start.time ||
        !Number.isSafeInteger(finish.time)) return 0
    let time = parts.time0, offset = 0
    for (const [j, text] of parts.texts.entries()) {
      if (typeof text !== 'string' || !block.text.startsWith(text, offset)) return 0
      offset += text.length
      if (j) {
        const dt = parts.dt[j-1]
        if (!Number.isSafeInteger(dt) || dt < 0) return 0
        time += dt
      }
      if (time - origin > BURST_MS) return 0
      if (type === 'text' && text.trim() === '[PASS]') markers++
      if (type === 'reasoning' && text.trimStart().startsWith('▸')) activities++
    }
    if (offset !== block.text.length || time > finish.time) return 0
    end = finish.time
    if (end - origin <= BURST_MS) continue
    const next = stream[3*i+3]
    if (type !== 'reasoning' || i + 1 < 2 * MIN_PAIRS || markers < MIN_PAIRS || activities < MIN_PAIRS ||
        end - time < QUIET_MS || next?.type !== 'chunk' || next.chunk?.type !== 'block-start' ||
        next.chunk.index !== i + 1 || next.chunk.blockType !== blocks[i+1]?.type ||
        !Number.isSafeInteger(next.time) || next.time < end) return 0
    return i + 1
  }
  return 0
}

// 使用会话自身的事件投影。只留下定位信息，随所在回合卸载，不读取其他会话或回扫日志。
const evidence = new WeakMap()
export const historyProjection = {
  kind: KIND,
  match: {
    'assistant/message': event => {
      const count = replayPrefix(event)
      if (!count) return null
      const { turn, step, message } = event.data
      evidence.set(event, { turn, step, seq:event.seq, id:message.id, size:message.content.length, count })
      return { id:String(turn), role:'start' }
    },
  },
  start: (_context, match) => [evidence.get(match.event)],
  update: (context, match) => [...context.state, evidence.get(match.event)],
  buildLocationData({ state }, scope, previous) {
    if (scope !== 'turn' || !state?.[0]) return null
    if (previous?.value === state) return previous
    return { kind:'turn', key:KIND, turn:state[0].turn, value:state }
  },
}

const views = new WeakMap()
export function historyStep(data, location) {
  const matches = location?.data?.get?.(KIND)
  if (!matches || data?.status !== 'settled') return data
  const node = data.finalNode
  const proof = matches.find(p => p && p.turn === data.turn && p.step === data.step &&
    p.seq === node?.seq && p.id === node.messageId && p.size === data.blocks?.length)
  if (!proof) return data
  const cached = views.get(data)
  if (cached?.proof === proof) return cached.view
  const blocks = data.blocks.slice(proof.count)
  const view = { ...data, blocks, finalNode:{ ...node, blocks } }
  views.set(data, { proof, view })
  return view
}

const turnViews = new WeakMap()
export function historySteps(steps, location) {
  const matches = location?.data?.get?.(KIND)
  if (!matches || !Array.isArray(steps)) return steps
  const cached = turnViews.get(steps)
  if (cached?.matches === matches) return cached.view
  const view = steps.map(data => historyStep(data, location))
  turnViews.set(steps, { matches, view })
  return view
}
