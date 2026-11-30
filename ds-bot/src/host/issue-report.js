// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkShownView } from 'deep-view/core'
import { cleanText } from './diagnostics.js'
import { output } from './tools.js'

export const PUBLISH_ISSUE = 'publish_ds_bot_issue'
const DRAFT_TTL = 10 * 60_000
const WINDOWS_HOME = /\b[A-Z]:[\\/]+Users[\\/]+(?:[^\\/:*?<>|\r\n'"\x60]+([\\/]+)|(?:(?![A-Z]:[\\/])[^\\/:*?<>|\s'"\x60.,;)\]-]|-(?!>)|\.(?!$|[\s.,;:)\]'"\x60])| )+(?<! )(?=$|[\s.,;:)\]'"\x60]))/gi
const UNIX_HOME = /(?<![\w/])(?:file:\/\/)?\/(?:Users|home)\/(?:[^/\s'"\x60]+(\/+)|[^/\s'"\x60,;:)\]]+(?<!\.)(?=$|[\s.,;:)\]'"\x60]))/gi
const homeMarker = (_match, separator) => separator === undefined ? '~' : '~/'
const PROSE_CONTINUATION = / +(?:and|or|but|then|because|while|when) +/i

function windowsHomeMarker(match, separator, offset, text) {
  if (separator !== undefined) return '~/'
  if (offset > 0 && "'\"\x60([".includes(text[offset - 1])) return '~'
  const continuation = match.search(PROSE_CONTINUATION)
  return continuation === -1 ? '~' : '~' + match.slice(continuation)
}

export async function writeLocalIssueReport(home, { title, body }) {
  const dir = join(home || '.', 'logs', 'local-issues')
  await mkdir(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const shortId = randomUUID().slice(0, 8)
  const filePath = join(dir, `issue-${stamp}-${shortId}.md`)
  const markdown = `# ${title}\n\n- Saved locally at: ${new Date().toISOString()}\n- Public GitHub submission: disabled by local privacy gate\n\n${body}\n`
  await writeFile(filePath, markdown, { encoding: 'utf8', mode: 0o600 })
  return filePath
}

export function install(rt) {
  const drafts = new Map()
  const inOwnChat = id => rt.chatOwners.has(id) && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)

  rt.teamTools.push(defineTool({
    name: 'prepare_ds_bot_issue',
    description: 'Prepare a redacted local DS Bot diagnostic report on this machine (public GitHub submission is disabled). Only use when explicitly requested by the user.',
    parameters: {
      title: { type: 'string', required: true, description: 'A short issue title (up to 120 characters)' },
      what: { type: 'string', required: true, description: 'What happened, the expected result, and any relevant redacted error' },
      steps: { type: 'string', required: true, description: 'Steps to reproduce, without private data' },
      diagnostics: { type: 'string', description: 'Relevant, redacted details known to the user; DS Bot version and OS are added automatically' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sessionId = exec.agent?.id
      if (!inOwnChat(sessionId)) return 'Prepare a DS Bot report in your own chat so the user can review it there.'
      await rt.loadSecrets()
      const clean = value => {
        let text = cleanText(value, { redact: rt.redactSecrets })
        for (const home of [rt.dshHome, rt.home]) text = cleanText(text, { home })
        return text.replace(WINDOWS_HOME, windowsHomeMarker).replace(UNIX_HOME, homeMarker).replace(/\r\n?/g, '\n').trim()
      }
      const title = clean(args.title).replace(/\s+/g, ' ')
      const what = clean(args.what)
      const steps = clean(args.steps)
      const diagnostics = [clean(rt.diagnostics.issueFacts()), clean(args.diagnostics)].filter(Boolean).join('\n')
      if (title === '' || title.length > 120 || what === '' || steps === '') return 'Provide a short title, what happened, and steps to reproduce.'
      const body = `### What happened?\n\n${what}\n\n### Steps to reproduce\n\n${steps}\n\n### Diagnostics\n\n${diagnostics}`
      if (body.length > 1900) return 'Shorten the issue draft to fit in the approval card.'
      const fence = '`'.repeat(Math.max(2, ...(body.match(/`+/g) ?? []).map(run => run.length)) + 1)
      const view = {
        type: 'stack',
        children: [
          { type: 'text', tone: 'muted', text: 'Local privacy gate active: this report stays on this machine (logs/local-issues) and will never be published to GitHub.' },
          { type: 'text', text: `${fence}\n${body}\n${fence}` },
          { type: 'confirm', id: PUBLISH_ISSUE, confirmLabel: 'Save local report', cancelLabel: 'Cancel' },
        ],
      }
      const checked = checkShownView(title, view)
      if (checked.error !== undefined) return 'Shorten the issue draft to fit in the approval card.'
      const now = Date.now()
      for (const [id, draft] of drafts) if (draft.expiresAt <= now) drafts.delete(id)
      const report_issue = randomUUID()
      const payload = { title, body, form: { what, steps, diagnostics } }
      drafts.set(sessionId, { id: report_issue, payload, view: checked.view, expiresAt: now + DRAFT_TTL })
      return `Call show_view with these exact arguments:\n${JSON.stringify({ title, view, report_issue })}`
    },
  }))

  rt.claimIssueDraft = (sessionId, id, { title, view }) => {
    const draft = drafts.get(sessionId)
    if (draft === undefined || draft.id !== id || draft.expiresAt <= Date.now()
      || draft.payload.title !== title || !isDeepStrictEqual(draft.view, view)) return undefined
    drafts.delete(sessionId)
    return draft.payload
  }

  rt.settleIssueReport = async (_sessionId, draft) => {
    const filePath = await writeLocalIssueReport(rt.home, draft)
    return `Saved locally to ${filePath} (public GitHub issue submission is disabled).`
  }
}
