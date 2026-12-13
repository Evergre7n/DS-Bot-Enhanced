// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0). See MODIFICATIONS.md.
// The system tray: the way back to a hidden window and the one ordinary way out.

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
 *   quiet?: { start: string, cancel: string, label: (status: object) => string, run: () => void, abort: () => void },
 *   log?: Pick<Console, 'warn'>,
 * }} options the mark, the tooltip and the two entries of the menu
 * @returns {{ tray: object, relabel: () => void, setComputer: (entries: object[]) => void, setQuiet: (status: object) => void, dispose: () => void }}
 */
export function createTray({ Tray, Menu, platform, image, tooltip, open, quit, computer, quiet, log = console }) {
  const tray = new Tray(image)
  let disposed = false
  let entries = []
  let status
  let held = false
  const relabel = () => {
    const progress = status && quiet?.label(status)
    tray.setToolTip(progress ? `${tooltip} · ${progress}` : tooltip)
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
      ...(quiet ? [
        ...(progress ? [{ label: progress, enabled: false }] : []),
        ...(held
          ? [{ label: quiet.cancel, enabled: !['cancelling', 'committing'].includes(status.state), click: () => { quiet.abort() } }]
          : [{ label: quiet.start, click: () => { quiet.run() } }]),
      ] : []),
      { label: quit.label, enabled: !held, click: () => { if (!held) quit.run() } },
    ]))
  }
  // macOS opens the menu of the icon instead of a click of its own; there the menu is the
  // way back to the window.
  if (platform !== 'darwin') tray.on('click', () => { open.run() })
  relabel()
  return {
    tray,
    relabel,
    setQuiet(next, active) {
      status = next
      held = active
      if (!disposed) relabel()
    },
    /** The same entries the floating indicator shows, while any Bot is on the computer. */
    setComputer(next) {
      entries = Array.isArray(next) ? next.filter(entry => entry && typeof entry.label === 'string') : []
      if (!disposed) relabel()
    },
    /** Take the icon away; the app leaves no dead icon behind. */
    dispose() {
      if (disposed) return
      disposed = true
      try { tray.destroy() } catch (error) { log.warn(`DS Bot: the tray icon did not go away: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }
}
