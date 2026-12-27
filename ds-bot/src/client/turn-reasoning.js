// 同一回合的行都订阅宿主的同一快照，推理位置和回复起点只需找一次。
const snapshots = new WeakMap()
function positions(members) {
  let value = snapshots.get(members)
  if (value) return value
  const reasoner = members.findLast(step => stepReasoning(step) !== '')
  value = { reasoner }
  snapshots.set(members, value)
  return value
}

// Settled and live reasoning of every loaded step in a Turn, shown once on the last
// step that has reasoning: only steps with reasoning get a reasoning part to render
// it. Sitting under the Turn's tool lines keeps the row directly above the reply.
export function turnReasoning(steps, current) {
  const members = steps.length ? steps : [current]
  const position = positions(members)
  if (position.reasoner?.step !== current.step) return ''
  return position.text ??= members.map(stepReasoning).filter(Boolean).join('\n\n')
}

// Whether `current` opens the Turn's reply in the chat: the first step with reply text,
// or — while the reasoning shows — the one that shows the Turn's reasoning, whichever
// comes first.
export function opensReply(steps, current, withReasoning = true, foldBeforeTool = false) {
  const members = steps.length ? steps : [current]
  const position = positions(members)
  const key = (withReasoning ? 'shown' : 'hidden') + (foldBeforeTool ? 'Fold' : 'All')
  if (!Object.hasOwn(position, key)) {
    const visible = foldBeforeTool ? step => texts(step).length > 0
      : step => step?.blocks?.some(block => block?.kind === 'text' && block.text.trim() !== '')
    position[key] = members.find(step => (withReasoning && step === position.reasoner) || visible(step))?.step
  }
  return position[key] === current.step
}

// A step still streaming reasoning with no reply text yet is thinking: the row
// counts its clock from `step.time`, the time its first visible chunk arrived.
export const thinkingStep = steps => steps.find(thinkingLive)

const thinkingLive = step => step.status === 'running' && texts(step).length === 0 && step.blocks.some(block => block.kind === 'reasoning')

const texts = (step) => {
  const blocks = step?.blocks ?? []
  return blocks.filter((block, idx) => {
    if (block?.kind !== 'text' || block.text.trim() === '') return false
    for (let j = idx + 1; j < blocks.length; j += 1) {
      const nb = blocks[j]
      if (!nb) continue
      if (nb.kind === 'tool_use' || nb.kind === 'tool-call' || nb.type === 'tool-call') return false
      if (nb.kind === 'reasoning' && String(nb.text ?? '').split('\n').some(isActivity)) return false
    }
    return true
  })
}

// Reasoning can open with a `<signature>` block meant for the model, not the
// reader; DSH's chat hides it since 0.2.1-rc.5 and the Bot chat strips it the
// same way, keeping the raw record in the session.
const visibleReasoning = text => {
  if (text[0] !== '<') return text
  if ('<signature>'.startsWith(text)) return ''
  if (!text.startsWith('<signature>')) return text
  const end = text.indexOf('</signature>')
  return end === -1 ? '' : text.slice(end + '</signature>'.length).replace(/^(\r?\n)+/, '')
}

// A local agent's own tool calls ride its reasoning as lines that start with
// "▸ ". They show as activity rows of their step, not folded into the thought.
const ACTIVITY = '▸ '
const isActivity = line => line.startsWith(ACTIVITY)
const reasoningText = step => (step?.blocks ?? []).filter(block => block.kind === 'reasoning').map(block => visibleReasoning(block.text)).join('\n')
const stepReasoning = step => reasoningText(step).split('\n').filter(line => !isActivity(line)).join('\n').trim()
export const stepActivity = step => reasoningText(step).split('\n').filter(isActivity).map(line => line.slice(ACTIVITY.length).trim()).filter(Boolean)
