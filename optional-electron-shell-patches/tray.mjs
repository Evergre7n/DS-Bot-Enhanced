// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0). See MODIFICATIONS.md.
// The system tray: the way back to a hidden window and the one ordinary way out.

import { requestQuietExit } from './host-process.mjs'

/**
 * @param {{
 *   Tray: new (image: object) => object,
 *   Menu: { buildFromTemplate: (template: object[]) => object },
 *   platform: string,
 *   image: object,
 *   tooltip: string,
 *   open: { label: string, run: () => void },
 *   quit: { label: string, run: () => void },
 *   computer?: { onAction: (kind: string, botId: string | null) => void },
 *   canWait?: () => boolean,
 *   quiet?: { start: string, pending: string, failed: string },
 *   log?: Pick<Console, 'warn'>,
 * }} options the mark, the tooltip and the two entries of the menu
 * @returns {{ tray: object, relabel: () => void, setComputer: (entries: object[]) => void, quitWhenIdle: () => void, dispose: () => void }}
 */
export function createTray({ Tray, Menu, platform, image, tooltip, open, quit, computer, canWait, quiet, log = console }) {
  const tray = new Tray(image)
  let disposed = false
  let entries = []
  // 维护退出独立于原“退出”命令，等待期间可从同一菜单取消。
  let pending, lastFailed = false
  const label = () => pending ? quiet.pending : lastFailed ? quiet.failed : quiet.start
  const quitWhenIdle = () => {
    if (disposed || pending) return
    if (!canWait?.()) { lastFailed = true; relabel(); return }
    const token = pending = {}
    const done = ok => {
      if (pending !== token || disposed) return
      pending = undefined
      // 数据搬迁会让 app.quit 延后，必须在同步提交退出前再次判定。
      ok = ok && canWait?.()
      lastFailed = !ok
      relabel()
      if (ok) { quit.run(); return true }
      return false
    }
    try { token.cancel = requestQuietExit(done) } catch { done(false) }
    if (pending) relabel()
  }
  const toggle = () => {
    if (!pending) { quitWhenIdle(); return }
    const old = pending
    pending = undefined
    old.cancel?.()
    lastFailed = false
    relabel()
  }
  const relabel = () => {
    tray.setToolTip(tooltip)
    const rows = entries.map(entry => ({
      label: entry.label,
      click: () => { computer?.onAction('stop', entry.botId ?? null) },
    }))
    if (entries.length > 1) rows.push({
      label: computer?.stopAll?.() ?? 'Stop all', click: () => { computer?.onAction('stopall', null) },
    })
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: open.label, click: () => { open.run() } },
      ...(rows.length > 0 ? [{ type: 'separator' }, ...rows] : []),
      { type: 'separator' },
      ...(quiet && canWait ? [{ label: label(), click: toggle }] : []),
      { label: quit.label, click: () => { quit.run() } },
    ]))
  }
  // macOS opens the menu of the icon instead of a click of its own; there the menu is the
  // way back to the window.
  if (platform !== 'darwin') tray.on('click', () => { open.run() })
  relabel()
  return {
    tray,
    relabel,
    quitWhenIdle,
    /** The same entries the floating indicator shows, while any Bot is on the computer. */
    setComputer(next) {
      entries = Array.isArray(next) ? next.filter(entry => entry && typeof entry.label === 'string') : []
      if (!disposed) relabel()
    },
    /** Take the icon away; the app leaves no dead icon behind. */
    dispose() {
      if (disposed) return
      disposed = true
      pending?.cancel?.()
      pending = undefined
      try { tray.destroy() } catch (error) { log.warn(`DS Bot: the tray icon did not go away: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }
}
