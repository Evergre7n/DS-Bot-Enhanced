// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// Shared classifier for promoting substantive user-facing reports (e.g. scheduled daily/weekly digests
// or direct user-addressed summaries) out of background notes when a Bot omits report_to_user,
// while keeping silent patrol closeouts, 0-Token watchdogs, drafts, audits, and colleague notes folded.

export const SILENT_PATROL_CLOSEOUT_RE = /(?:静默(?:结单|收官|收口|巡核|归档|记账|记\s*\d)|对用户静默|零打扰(?:睡眠中的)?用户|夜间不扰用户|(?:无需|不)打扰用户|免报用户|不发用户|只读复核并(?:静默)?结单|快哨复核结单|红灯核销|误报核销|低在工拉动唤醒|0-Token\s*红灯\s*B0\s*只读复核并结单|待\s*[A-Za-z0-9_]+\s*回(?:执|复|齐)[^\r\n]{0,24}(?:再|后)(?:汇报|呈报|出|发))/iu

export const COLLEAGUE_ADDRESSED_RE = /^(?:[*#\s>-]*)(?:(?:【|\[)\s*@?[A-Za-z0-9_\u4e00-\u9fa5]{2,24}\s*(?:→|->|—>|=>|⟶|~>|\s+to\s+|致|回复)\s*@?[A-Za-z0-9_\u4e00-\u9fa5]{2,24}|(?:【|\[)\s*(?:致|回复|To)\s*@?[A-Za-z0-9_\u4e00-\u9fa5]{2,24}|@?(?:[A-Z][A-Za-z0-9_]{1,15}\d+|Chief)\s*[：:,，])/iu

export const USER_REPORT_SCHEDULE_HEAD_RE = /(?:只发用户(?:本人)?|发(?:给)?用户(?:本人)?|向用户(?:本人)?(?:汇报|报告|呈报|同步|发送)|呈(?:报|交|送)用户|给用户(?:本人)?出|(?:出一页|汇总|生成)[^\r\n]{0,28}(?:日报|周报|月报|晨报|晚报|总汇报)(?!初稿)|(?:每日|每周|周度|月度)[^\r\n]{0,24}(?:运营|健康|精度|全景)[^\r\n]{0,16}(?:日报|周报|月报|复盘)(?!初稿)|正式总汇报)/iu

export const DIRECT_USER_REPORT_HEAD_RE = /^\s*(?:#{1,3}\s+|\*\*)[^\r\n]{2,80}(?:日报|周报|月报|晨报|总汇报|全景复盘)(?![^\r\n]{0,16}(?:初稿|验收|预检|审单|复核|复审))/iu

export const DIRECT_USER_SECOND_PERSON_RE = /(?:(?:待|请|供|由|需要)[你您](?:本人)?(?:拍板|确认|定夺|裁决|审阅|搭把手|决定)|[你您]审阅后由(?:[你您])?本人决定|仅供[你您]本人(?:看|审阅|参考)|无需[你您](?:再)?(?:操心|操作|动手|介入)|(?:向|给)[你您](?:本人)?汇报|今日待[你您])/iu

export const STRUCTURED_REPORT_BODY_RE = /(?:^|\r?\n)\s*(?:#{1,4}\s+\S|[一二三四五1-5][、.]\s*\S|\*\*[一二三四五1-5][、.])/u

function inputTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

export function extractSchedulePromptHeads(rawText) {
  const raw = String(rawText ?? '')
  const prompts = []
  const one = /^reminder_prompt_json:[ \t]*(.*)$/m.exec(raw)
  const batch = /^reminders_json:[ \t]*(.*)$/m.exec(raw)
  try {
    if (one) {
      const parsed = JSON.parse(one[1])
      if (typeof parsed === 'string' && parsed.trim() !== '') prompts.push(parsed)
    }
    if (batch) {
      const list = JSON.parse(batch[1])
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item.reminder_prompt === 'string' && item.reminder_prompt.trim() !== '') {
            prompts.push(item.reminder_prompt)
          }
        }
      }
    }
  } catch {
    // Fall back to raw text when reminder JSON is malformed or absent.
  }
  const sourceList = prompts.length > 0 ? prompts : (raw.trim() !== '' ? [raw] : [])
  return sourceList
    .map(item => String(item).split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? '')
    .filter(Boolean)
}

export function hasScheduleInputs(inputs) {
  return (inputs ?? []).some((input) => {
    const src = input?.source
    if (!src) return false
    if (src.kind === 'schedule') return true
    if (src.kind === 'dsbot-continuation' && (src.sourceClass === 'schedule' || src.routing?.patrolQuiet === true)) return true
    return false
  })
}

export function isUserReportScheduleInputs(inputs) {
  for (const input of inputs ?? []) {
    const src = input?.source
    if (!src || src.kind !== 'schedule' || src.via === 'platform-alert-outbox') continue
    const rawText = inputTextOf(input?.content)
    if (!rawText) continue
    const heads = extractSchedulePromptHeads(rawText)
    if (heads.some(head => USER_REPORT_SCHEDULE_HEAD_RE.test(head))) return true
  }
  return false
}

export function isImplicitUserFacingReport({ text, inputs } = {}) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length < 80 || trimmed === '[PASS]') return false
  if (SILENT_PATROL_CLOSEOUT_RE.test(trimmed) || COLLEAGUE_ADDRESSED_RE.test(trimmed)) return false
  const firstLine = trimmed.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? ''
  const textMatch = DIRECT_USER_REPORT_HEAD_RE.test(firstLine) || DIRECT_USER_SECOND_PERSON_RE.test(trimmed)
  const schedMatch = isUserReportScheduleInputs(inputs) && (textMatch || STRUCTURED_REPORT_BODY_RE.test(trimmed))
  return Boolean(textMatch || schedMatch)
}
