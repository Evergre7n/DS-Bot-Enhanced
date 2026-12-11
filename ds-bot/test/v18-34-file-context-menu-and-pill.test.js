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
