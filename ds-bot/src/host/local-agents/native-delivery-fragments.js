const EVENT_LIMIT = 4096

function plainFragment(event) {
  return (event.type === 'text' || event.type === 'thought') &&
    typeof event.text === 'string' && Object.keys(event).length === 2
}

// Keep activity, tool boundaries and all metadata-bearing events intact.
export function compactDeliveryFragments(events) {
  if (events.length <= EVENT_LIMIT) return events
  const compact = []
  let begin = 0
  while (begin < events.length) {
    const first = events[begin]
    let end = begin + 1
    if (plainFragment(first)) {
      while (end < events.length && events[end].type === first.type && plainFragment(events[end])) end++
    }
    if (end === begin + 1) compact.push(first)
    else compact.push({ type: first.type, text: events.slice(begin, end).map(event => event.text).join('') })
    begin = end
  }
  return compact
}
