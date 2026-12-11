import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const WORK_ROOT = join(import.meta.dirname, '..')
const DESKTOP_ROOT = existsSync(join(WORK_ROOT, '..', 'optional-electron-shell-patches', 'main.mjs'))
  ? join(WORK_ROOT, '..', 'optional-electron-shell-patches')
  : join(WORK_ROOT, '..', 'patched-desktop', 'src')

test('v18.34-1: main.mjs 完整注册 ds-bot:local-file-action IPC 与 9 项系统级文件动作及 fromWindow 安全校验', () => {
  const mainSrc = readFileSync(join(DESKTOP_ROOT, 'main.mjs'), 'utf8')
  assert.match(mainSrc, /import \{[^}]*\bdialog\b[^}]*\} from 'electron'/)
  assert.match(mainSrc, /localFileAction:\s*'ds-bot:local-file-action'/)
  assert.match(mainSrc, /ipcMain\.handle\(IPC\.localFileAction,\s*async \(event, payload\)/)
  assert.match(mainSrc, /if \(!fromWindow\(event\)\) return \{ ok: false, error: 'forbidden' \}/)
  for (const act of ['reveal', 'open', 'open-dir', 'copy-path', 'copy-name', 'copy-dir', 'copy-image', 'save-as', 'open-terminal']) {
    assert.ok(mainSrc.includes(`case '${act}':`), `main.mjs missing action case '${act}'`)
  }
  assert.match(mainSrc, /electronShell\.showItemInFolder\(targetPath\)/)
  assert.match(mainSrc, /electronShell\.openPath\(targetPath\)/)
  assert.match(mainSrc, /clipboard\.writeImage\(img\)/)
  assert.match(mainSrc, /dialog\.showSaveDialog/)
})

test('v18.34-2: preload.cjs 向 dsBotApp 安全暴露 localFileAction 桥接', () => {
  const preSrc = readFileSync(join(DESKTOP_ROOT, 'preload.cjs'), 'utf8')
  assert.match(preSrc, /localFileAction:\s*\(payload\)\s*=>/)
  assert.match(preSrc, /ipcRenderer\.invoke\('ds-bot:local-file-action'/)
})

test('v18.34-3: client.js 完整接通 MarkdownDelegateProvider / fileMentions 右键菜单（全 11 项功能）且置于悬停预览之上', () => {
  const cliSrc = readFileSync(join(WORK_ROOT, 'client.js'), 'utf8')
  assert.match(cliSrc, /MarkdownDelegateProvider,\s*\{\s*openFile,\s*openExternalLink,\s*fileImages,\s*getTriggerProps\s*\}/)
  assert.match(cliSrc, /fileMentions\(\{\s*turn,\s*seq,\s*openFile\s*\},\s*getFileTriggerProps\)/)
  assert.match(cliSrc, /if \(menu\.kind === "file"\) return \(0, import_react\d*\.createElement\)\(FileLinkMenu/)
  assert.match(cliSrc, /zIndex:\s*9999/)
  for (const label of [
    '在文件资源管理器中显示',
    '用默认应用打开',
    '在侧边栏预览',
    '大图查看',
    '复制完整路径',
    '复制文件名',
    '复制所在文件夹路径',
    '复制图片',
    '另存为…',
    '在终端中打开所在文件夹',
  ]) {
    assert.ok(cliSrc.includes(label), `client.js FileLinkMenu missing label: ${label}`)
  }
})

test('v18.34-4: 单大脑重复群胶囊去重 — turns.js 标记 unified:true，client.js 隐藏底部重复胶囊并在主状态行显示群名', () => {
  const turnsSrc = readFileSync(join(WORK_ROOT, 'src', 'host', 'turns.js'), 'utf8')
  const cliSrc = readFileSync(join(WORK_ROOT, 'client.js'), 'utf8')
  assert.match(turnsSrc, /owner\.unified \? \{ unified: true \} : \{\}/)
  assert.match(cliSrc, /work\.bots\[bot\.id\]\.roomId === void 0 \|\| work\.bots\[bot\.id\]\.unified === true/)
  assert.match(cliSrc, /const unifiedRoomName = useWork\?\.\(\(work\) =>/)
  assert.match(cliSrc, /unifiedRoomName \? `\$\{t\("in \{name\}", \{ name: unifiedRoomName \}\)\} · \$\{shown\.text\}…`/)
})

test('v18.37-5: 显式「**给用户**：…」前缀自动剥离上浮前台正文，分隔线后内部群/同事段留在后台小结，且不与 report_to_user 重复', async () => {
  const { splitExplicitUserReport, promoteOwnTurnTexts } = await import('../src/client/text.js')
  const mixed = [
    '**给用户**：你朋友尾号 **`d226`** 的钥匙已经全部办妥——有效期已免重启免费延长 **1 年（到 2027 年 12 月 11 日）**。',
    '',
    '---',
    '',
    '**【OpsBot1 14:47 单飞裁定与账务同步】**',
    '1. 内部裁定内容不应该混进用户私聊前台。',
  ].join('\n')

  const split = splitExplicitUserReport(mixed)
  assert.ok(split !== null)
  assert.match(split.userPart, /^你朋友尾号/)
  assert.ok(!split.userPart.includes('单飞裁定与账务同步'))
  assert.match(split.remainder, /单飞裁定与账务同步/)

  // 1) 未调 report_to_user 时：仅用户段直出前台，内部段保留在后台小结
  const res = promoteOwnTurnTexts({
    rawTexts: [mixed],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: [{ source: { kind: 'bot', role: 'room', unifiedBrain: true } }],
    sessionId: 'sess-own',
    turnHasUserReport: false,
  })
  assert.equal(res.visibleTexts.length, 1)
  assert.match(res.visibleTexts[0], /^你朋友尾号/)
  assert.equal(res.bgTexts.length, 1)
  assert.match(res.bgTexts[0], /单飞裁定与账务同步/)

  // 2) 若本轮已显式调用 report_to_user，不重复上浮纯文本
  const dedup = promoteOwnTurnTexts({
    rawTexts: [mixed],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: [{ source: { kind: 'bot', role: 'room', unifiedBrain: true } }],
    sessionId: 'sess-own',
    turnHasUserReport: true,
  })
  assert.equal(dedup.visibleTexts.length, 0)
  assert.equal(dedup.bgTexts.length, 1)

  // 3) 同事派单（role: 'request'）绝不误上浮
  const peerBlocked = promoteOwnTurnTexts({
    rawTexts: [mixed],
    isNonUserOwnTurn: true,
    ownBotChat: true,
    inputs: [{ source: { kind: 'bot', role: 'request' } }],
    sessionId: 'sess-own',
    turnHasUserReport: false,
  })
  assert.equal(peerBlocked.visibleTexts.length, 0)
})

test('v18.39-6: sourceAudienceForTurn 将孤儿 own-chat resume（父回合为 unifiedBrain 群回合）判为 public，同时仍隔离同事 request/reply 的 resume', async () => {
  const { sourceAudienceForTurn } = await import('../src/client/text.js')
  const sid = 'session-opsbot1-demo'
  const byTurn = {
    1145: [{ seq: 100, source: { kind: 'bot', role: 'room', roomId: 'room-core', unifiedBrain: true } }],
    1146: [{ seq: 110, source: { kind: 'bot', role: 'resume', exchangeId: `resume:${sid}:1145`, resumed: true } }],
    1200: [{ seq: 200, source: { kind: 'bot', role: 'request', senderSessionId: 'bot-peer', work: 'w-1' } }],
    1201: [{ seq: 210, source: { kind: 'bot', role: 'resume', exchangeId: `resume:${sid}:1200`, resumed: true, work: 'w-1' } }],
  }
  const read = t => byTurn[t] ?? []
  assert.equal(sourceAudienceForTurn(1146, read, sid), 'public')
  assert.equal(sourceAudienceForTurn(1201, read, sid), 'private')
})
