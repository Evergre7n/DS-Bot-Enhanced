// Splits a text stream into trimmed, non-empty lines. A tool result can put
// megabytes on one line, arriving in 64 KB chunks: only each new chunk is
// scanned and the pieces are joined once, so the cost stays linear.
export function lineSplitter(onLine) {
  let pieces = []
  const split = (chunk) => {
    let start = 0
    let at
    while ((at = chunk.indexOf('\n', start)) !== -1) {
      pieces.push(chunk.slice(start, at))
      const line = pieces.join('').trim()
      pieces = []
      start = at + 1
      if (line !== '') onLine(line)
    }
    if (start < chunk.length) pieces.push(chunk.slice(start))
  }
  split.flush = () => {
    if (pieces.length === 0) return
    const line = pieces.join('').trim()
    pieces = []
    if (line !== '') onLine(line)
  }
  return split
}

// 进程可先于输出管道结束。行解析器已先订阅 end/close，最后一帧必须先结算。
// 继承管道的后代若长期空闲，只等待退出后连续五秒的静默。主动取消仍由调用处立即处理。
export function afterProcessOutput(child, finish) {
  const { stdout } = child
  let drained = false, settle
  const done = () => {
    drained = true
    stdout.off('end', done)
    stdout.off('close', done)
    settle?.()
  }
  stdout.once('end', done)
  stdout.once('close', done)
  child.once('exit', (code, signal) => {
    if (drained) return finish(code, signal)
    const timer = setTimeout(() => stdout.destroy(), 5000)
    timer.unref?.()
    const activity = () => timer.refresh()
    settle = () => {
      clearTimeout(timer)
      stdout.off('data', activity)
      finish(code, signal)
    }
    stdout.on('data', activity)
    stdout.resume()
  })
}
