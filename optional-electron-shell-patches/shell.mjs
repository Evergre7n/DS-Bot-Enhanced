// Modified from upstream Fei-Craft/DS-Bot v0.3.10 (Apache-2.0). See MODIFICATIONS.md.
// The window and the tray share one life: closing the window hides it, the tray is the way
// back to it, and the tray's Quit is the one ordinary way out. The app itself decides when
// a close really ends it: an update, a data move, a failed start and the end of the
// operating system's session all close the window for good.
import { BackgroundNotice } from './background-notice.mjs'
import { requestQuietExit } from './host-process.mjs'
import { createTray } from './tray.mjs'

export const SHELL_TEXT = {
  en: {
    tooltip: 'DS Bot',
    open: 'Open DS Bot',
    quit: 'Quit DS Bot',
    quiet: { start: 'Quit after current turns', cancel: 'Cancel scheduled quit' },
    notice: 'DS Bot keeps running in the system tray. Its Bots go on working while the window is closed.',
    noticeConfirm: 'OK',
    fallback: 'The system tray is not available, so DS Bot cannot stay in the background. Do you want to end it?',
    cancel: 'Cancel',
    stopAll: 'Stop all',
  },
  zh: {
    tooltip: 'DS Bot',
    open: '打开 DS Bot',
    quit: '退出 DS Bot',
    quiet: { start: '完成当前回合后退出', cancel: '取消本次退出' },
    notice: 'DS Bot 会留在系统托盘里继续运行，关掉窗口时 Bot 们照常工作。',
    noticeConfirm: '好',
    fallback: '系统托盘不可用，DS Bot 不能留在后台。要结束它吗？',
    cancel: '取消',
    stopAll: '全部停止',
  },
  'zh-TW': {
    tooltip: 'DS Bot',
    open: '打開 DS Bot',
    quit: '結束 DS Bot',
    quiet: { start: '完成目前回合後結束', cancel: '取消這次結束' },
    notice: 'DS Bot 會留在系統匣裡繼續運行，關掉視窗時 Bot 們照常工作。',
    noticeConfirm: '好',
    fallback: '系統匣不可用，DS Bot 不能留在背景。要結束它嗎？',
    cancel: '取消',
    stopAll: '全部停止',
  },
  ja: {
    tooltip: 'DS Bot',
    open: 'DS Bot を開く',
    quit: 'DS Bot を終了',
    quiet: { start: '現在のターンが完了したら終了', cancel: '終了をキャンセル' },
    notice: 'DS Bot はシステムトレイで動作し続けます。ウィンドウを閉じても Bot は作業を続けます。',
    noticeConfirm: 'OK',
    fallback: 'システムトレイが利用できないため、DS Bot をバックグラウンドに残せません。終了しますか？',
    cancel: 'キャンセル',
    stopAll: 'すべて停止',
  },
  ko: {
    tooltip: 'DS Bot',
    open: 'DS Bot 열기',
    quit: 'DS Bot 종료',
    quiet: { start: '현재 작업 후 종료', cancel: '종료 취소' },
    notice: 'DS Bot은 시스템 트레이에서 계속 실행됩니다. 창을 닫아도 Bot은 계속 작업합니다.',
    noticeConfirm: '확인',
    fallback: '시스템 트레이를 사용할 수 없어 DS Bot을 백그라운드에 유지할 수 없습니다. 종료할까요?',
    cancel: '취소',
    stopAll: '모두 중지',
  },
  es: {
    tooltip: 'DS Bot',
    open: 'Abrir DS Bot',
    quit: 'Salir de DS Bot',
    quiet: { start: 'Salir al finalizar los turnos', cancel: 'Cancelar la salida programada' },
    notice: 'DS Bot sigue ejecutándose en la bandeja del sistema. Sus Bots continúan trabajando mientras la ventana está cerrada.',
    noticeConfirm: 'Aceptar',
    fallback: 'La bandeja del sistema no está disponible, por lo que DS Bot no puede permanecer en segundo plano. ¿Quieres cerrarlo?',
    cancel: 'Cancelar',
    stopAll: 'Detener todo',
  },
  fr: {
    tooltip: 'DS Bot',
    open: 'Ouvrir DS Bot',
    quit: 'Quitter DS Bot',
    quiet: { start: 'Quitter à la fin des tours', cancel: 'Annuler la fermeture programmée' },
    notice: 'DS Bot continue de fonctionner dans la barre d’état système. Ses Bots continuent de travailler lorsque la fenêtre est fermée.',
    noticeConfirm: 'OK',
    fallback: 'La barre d’état système n’est pas disponible, DS Bot ne peut donc pas rester en arrière-plan. Voulez-vous l’arrêter ?',
    cancel: 'Annuler',
    stopAll: 'Tout arrêter',
  },
  de: {
    tooltip: 'DS Bot',
    open: 'DS Bot öffnen',
    quit: 'DS Bot beenden',
    quiet: { start: 'Nach den aktuellen Aufgaben beenden', cancel: 'Geplantes Beenden abbrechen' },
    notice: 'DS Bot läuft im Systembereich weiter. Seine Bots arbeiten weiter, während das Fenster geschlossen ist.',
    noticeConfirm: 'OK',
    fallback: 'Der Systembereich ist nicht verfügbar, daher kann DS Bot nicht im Hintergrund bleiben. Möchtest du es beenden?',
    cancel: 'Abbrechen',
    stopAll: 'Alle stoppen',
  },
}

const quietProgress = {
  en: {
    waiting: n => n > 0 ? `Waiting for current turns (${n} remaining)` : 'Checking current turns',
    saving: 'Saving sessions and queued work',
    cancelling: 'Cancelling scheduled quit',
    cancelled: 'Scheduled quit cancelled',
    committing: 'Saved successfully. Closing DS Bot',
    blocked: {
      approval: 'Waiting for an approval',
      continuation: 'Continuation requires attention',
      'direct-request': 'A direct request requires attention',
      'turn-not-completed': 'An interrupted turn requires attention',
      'agent-unavailable': 'An agent is unavailable',
      readonly: 'Cannot save while the host is read-only',
      'host-disconnected': 'Host connection lost. Save was not verified',
      'host-unavailable': 'Host is unavailable',
      'desktop-not-ready': 'Desktop is still starting or moving data',
      'no-tray': 'System tray is unavailable',
      'cancel-unconfirmed': 'Cancellation unconfirmed. Try cancelling again',
      save: 'Could not save all work. Scheduled quit is paused',
      general: 'Could not verify a safe exit. Scheduled quit is paused',
    },
  },
  zh: {
    waiting: n => n > 0 ? `正在等待当前回合完成，剩余 ${n} 个` : '正在检查当前回合',
    saving: '正在保存会话和排队任务',
    cancelling: '正在取消本次退出',
    cancelled: '已取消本次退出',
    committing: '保存完成，正在退出 DS Bot',
    blocked: {
      approval: '等待审批完成',
      continuation: '有续程需要处理，可取消退出后处理',
      'direct-request': '有直接投递的请求需要处理',
      'turn-not-completed': '有中断的回合需要处理',
      'agent-unavailable': '有代理暂不可用',
      readonly: '宿主处于只读状态，无法保存',
      'host-disconnected': '宿主连接丢失，保存未确认',
      'host-unavailable': '宿主暂不可用',
      'desktop-not-ready': '桌面正在启动或搬迁数据',
      'no-tray': '系统托盘不可用',
      'cancel-unconfirmed': '取消尚未确认，可再次取消',
      save: '未能保存全部任务，退出已暂停',
      general: '暂未确认可安全退出，退出已暂停',
    },
  },
  'zh-TW': {
    waiting: n => n > 0 ? `正在等候目前回合完成，剩餘 ${n} 個` : '正在檢查目前回合',
    saving: '正在儲存工作階段與佇列工作',
    cancelling: '正在取消這次結束',
    cancelled: '已取消這次結束',
    committing: '儲存完成，正在結束 DS Bot',
    blocked: {
      approval: '等候核准完成',
      continuation: '有後續工作需要處理，可取消結束後處理',
      'direct-request': '有直接傳送的請求需要處理',
      'turn-not-completed': '有中斷的回合需要處理',
      'agent-unavailable': '有代理暫時無法使用',
      readonly: '主程序處於唯讀狀態，無法儲存',
      'host-disconnected': '主程序連線中斷，儲存未確認',
      'host-unavailable': '主程序暫時無法使用',
      'desktop-not-ready': '桌面正在啟動或搬移資料',
      'no-tray': '系統匣無法使用',
      'cancel-unconfirmed': '尚未確認取消，可再次取消',
      save: '無法儲存全部工作，已暫緩結束',
      general: '暫時無法確認安全結束，已暫緩結束',
    },
  },
}
const progressText = (locale, { state, remaining, reason }) => {
  const t = quietProgress[locale] ?? quietProgress.en
  if (state === 'waiting') return t.waiting(remaining)
  if (state === 'interrupted') return t.blocked['host-disconnected']
  if (state === 'blocked') return t.blocked[reason] ?? t.blocked[reason.endsWith('-save') ? 'save' : 'general']
  return t[state]
}

/**
 * The window and the tray of the desktop app.
 *
 * @param {{
 *   electron: { app: any, Menu: any, Tray: any, powerMonitor: any },
 *   platform: string,
 *   messages: () => { tooltip: string, open: string, quit: string, notice: string, noticeConfirm: string, fallback: string, cancel: string },
 *   trayImage: () => any,
 *   window: () => any,
 *   build: () => any,
 *   reveal: (window: any) => void,
 *   quit: () => void,
 *   onQuietReleased?: () => void,
 *   busy: () => boolean,
 *   ready: () => boolean,
 *   notice: { marker: () => string, show: (options: object) => Promise<{ response: number }>, focus?: () => void },
 *   fallback?: { show: (options: object) => Promise<{ response: number }> },
 *   log?: Pick<Console, 'warn'>,
 * }} options the pieces of the app the shell drives
 */
export function createShell(options) {
  const { electron, platform, log = console } = options
  const { app, powerMonitor } = electron
  // The tray is kept here, so that it stays alive as long as the app runs.
  let tray
  let notice
  // The app is on its way out: the window may close for good.
  let quitting = false
  // A quit was asked for; the app may still refuse it (a first-run dialog, a copy).
  let quitAsked = false
  let sessionEnding = false
  let quietRequest
  let quietStatus
  // 同一桌面实例内保留已用回执号，防止迟到取消命中新请求。
  const usedQuietRequestIds = new Set()
  // The windows the shell has hidden: they do not show themselves again.
  const hidden = new WeakSet()
  // The hides that wait for a fullscreen window to leave fullscreen.
  const pending = new WeakMap()

  const text = () => options.messages()
  const current = () => options.window()

  const hide = (target = current()) => {
    if (quitting || sessionEnding || target === undefined || target.isDestroyed()) return
    hidden.add(target)
    if (platform === 'darwin' && target.isFullScreen()) {
      // A fullscreen window leaves an empty black space behind when it is hidden.
      const onLeave = () => {
        pending.delete(target)
        if (quitting || sessionEnding || target.isDestroyed()) return
        // The window was opened again while it was leaving fullscreen: it stays.
        if (!hidden.has(target)) return
        target.hide()
      }
      pending.set(target, onLeave)
      target.once('leave-full-screen', onLeave)
      target.setFullScreen(false)
      return
    }
    target.hide()
  }

  /** The window is there: show it. It is gone: build one that talks to the running Host. */
  const open = () => {
    if (quitting) return
    const target = current()
    if (target !== undefined && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore()
      // A hide that waits for the fullscreen to end is called off: the window stays.
      const waiting = pending.get(target)
      if (waiting !== undefined) {
        pending.delete(target)
        target.removeListener?.('leave-full-screen', waiting)
      }
      hidden.delete(target)
      options.reveal(target)
      return
    }
    // There is no window yet, and the app is still starting: nothing to show.
    if (!options.ready()) return
    const built = options.build()
    if (built !== undefined && !built.isDestroyed()) {
      hidden.delete(built)
      options.reveal(built)
    }
  }

  /**
   * The tray's Quit: the one ordinary way out of the app. The app may still refuse it (a
   * first-run dialog is open, a copy is under way); then it says so with {@link cancelQuit}.
   */
  const quit = () => {
    if (quitAsked || quietRequest) return
    quitAsked = true
    options.quit()
  }

  const canWait = () => !quitting && !quitAsked && !sessionEnding && options.ready() && (options.quietReady?.() ?? true) && !options.busy()
  const status = (state, reason) => ({ state, remaining: null, reason })
  const report = (next, observer = quietRequest?.observer) => {
    if (next.state !== quietStatus?.state || next.reason !== quietStatus.reason || next.remaining !== quietStatus.remaining) {
      quietStatus = next
      try { tray?.setQuiet(next, Boolean(quietRequest)) } catch { log.warn('DS Bot: could not update the quit status in the tray') }
      observer?.(next)
    }
  }

  const quitWhenIdle = (observer, requestId) => {
    if (quietRequest) {
      if (requestId !== undefined && quietRequest.requestId === requestId) observer?.(quietStatus)
      return
    }
    if (requestId !== undefined) {
      if (usedQuietRequestIds.has(requestId)) return
      usedQuietRequestIds.add(requestId)
    }
    if (tray === undefined || !canWait()) {
      report(status('blocked', tray === undefined ? 'no-tray' : 'desktop-not-ready'), observer)
      return
    }
    const request = quietRequest = { requestId, observer, transport: undefined, cancelTimer: undefined }
    report(status('waiting', 'startup'))
    try {
      request.transport = requestQuietExit(next => {
        if (quietRequest !== request) return
        if (next.state === 'cancelled' || next.state === 'interrupted') {
          // 正常提交后的连接退出不覆盖已经核验的保存回执。
          if (request.committing) return
          clearTimeout(request.cancelTimer)
          quietRequest = undefined
          request.transport?.dispose()
          report(next, request.observer)
          options.onQuietReleased?.()
        } else if (next.state === 'ready') {
          if (request.cancelling) return
          if (!canWait()) { report(status('blocked', 'desktop-not-ready')); return }
          request.commitStarted = true
          request.committing = true
          report({ state: 'committing', remaining: 0, reason: 'persisted' })
          quitAsked = true
          try { options.quit() } catch {
            quitAsked = false
            request.committing = false
            report(status('blocked', 'commit-failed'))
          }
        } else if (quietStatus.state !== 'committing') {
          clearTimeout(request.cancelTimer)
          report(next)
        }
      })
    } catch {
      quietRequest = undefined
      report(status('blocked', 'host-unavailable'), observer)
    }
  }

  const cancelQuiet = () => {
    const request = quietRequest
    if (!request?.transport || request.committing || quietStatus.state === 'cancelling') return
    request.cancelling = true
    report(status('cancelling', 'user-cancel'))
    request.cancelTimer = setTimeout(() => {
      if (quietRequest === request && quietStatus.state === 'cancelling') report(status('blocked', 'cancel-unconfirmed'))
    }, 5000)
    request.transport.cancel()
  }

  const cancelQuietFor = requestId => {
    const request = quietRequest
    if (tray && requestId !== undefined && request?.requestId === requestId &&
        !request.commitStarted && !request.cancelling) cancelQuiet()
  }

  const isQuietHeld = () => quietRequest !== undefined && !quietRequest.committing
  const finishQuiet = () => {
    if (quietStatus?.state === 'committing') report({ state: 'exiting', remaining: 0, reason: 'persisted' })
  }

  /** The app is on its way out; the window may close for good. */
  function beginQuit() { quitting = true; quitAsked = true }

  /** The app refused the quit: it goes on, and the tray works again. */
  function cancelQuit() { quitting = false; quitAsked = false }

  const buildTray = () => {
    try {
      const image = options.trayImage()
      tray = createTray({
        Tray: electron.Tray, Menu: electron.Menu, platform,
        image, tooltip: text().tooltip,
        quiet: {
          ...(text().quiet ?? SHELL_TEXT.en.quiet),
          label: state => progressText(Object.keys(SHELL_TEXT).find(key => SHELL_TEXT[key] === text()), state),
          run: () => { quitWhenIdle() },
          abort: cancelQuiet,
        },
        open: { label: text().open, run: () => { open() } },
        quit: { label: text().quit, run: () => { quit() } },
        computer: { onAction: (kind, botId) => { options.computer?.(kind, botId) }, stopAll: () => text().stopAll },
        log,
      })
    } catch (error) {
      // Without a tray the window stays where the user can reach it; the app never vanishes.
      tray = undefined
      log.warn(`DS Bot: the system tray is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Without a tray there is no Quit of its own: the close asks whether the app should end.
   * @param {any} target the window that stays reachable
   */
  const askFallback = async (target) => {
    const t = text()
    try {
      const { response } = await options.fallback.show({
        type: 'question', title: 'DS Bot', message: t.fallback,
        buttons: [t.quit, t.cancel], defaultId: 1, cancelId: 1, noLink: true,
      })
      if (response === 0) { quit(); return }
    } catch (error) {
      log.warn(`DS Bot: the fallback quit could not be asked: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The window stays in the task bar, where the user can reach it.
    target.minimize()
  }

  /**
   * The window's close: it hides, unless the app is really leaving.
   * @param {{ preventDefault: () => void }} event the window's close event
   */
  const close = (event) => {
    if (quitting || sessionEnding) return
    event.preventDefault()
    const target = current()
    if (target === undefined) return
    // An import or a data move is under way: the close cancels it, as it did before.
    if (options.busy()) { quit(); return }
    // Without a tray there is no way back to a hidden window, and no Quit of its own: the
    // close asks whether the app should end.
    if (tray === undefined) { void askFallback(target); return }
    if (notice === undefined) { hide(target); return }
    notice.close(() => { hide(target) })
  }

  /** The window's own listeners. */
  const watch = (target) => {
    target.on('close', (event) => { close(event) })
    if (platform === 'win32') {
      // The session ends for good: the window may close.
      target.on('session-end', () => { sessionEnding = true })
    } else {
      // A shutdown that another application called off leaves the app running; the next focus
      // or show of the window says that the session goes on.
      target.on('focus', () => { sessionEnding = false })
      target.on('show', () => { sessionEnding = false })
    }
  }

  const install = () => {
    // The app stays in the tray: a closed window is not a closed app.
    app.on('window-all-closed', () => {})
    // macOS: the Dock icon opens the window again.
    app.on('activate', () => { sessionEnding = false; open() })
    if (platform !== 'win32') {
      // macOS and Linux: the power-off notification comes before the terminate request, and
      // another application can still call the shutdown off.
      powerMonitor.on('shutdown', () => { sessionEnding = true })
    }
    notice = new BackgroundNotice({
      marker: options.notice.marker(), show: options.notice.show, focus: options.notice.focus, message: text().notice, confirm: text().noticeConfirm, log,
    })
    buildTray()
  }

  const dispose = () => {
    notice?.dispose()
    notice = undefined
    clearTimeout(quietRequest?.cancelTimer)
    quietRequest?.transport?.dispose()
    tray?.dispose()
    tray = undefined
  }

  return {
    install,
    watch,
    close,
    open,
    quit,
    quitWhenIdle,
    cancelQuietFor,
    finishQuiet,
    isQuietHeld,
    beginQuit,
    cancelQuit,
    dispose,
    /** The same computer-use entries the floating indicator carries. */
    setComputer: entries => { tray?.setComputer(entries) },
    hasTray: () => tray !== undefined,
    isQuitting: () => quitting,
    isHidden: (target) => hidden.has(target),
    isSessionEnding: () => sessionEnding,
  }
}
