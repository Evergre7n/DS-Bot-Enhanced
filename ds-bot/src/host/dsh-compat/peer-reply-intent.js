// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
// 人类/RPC 的本条回复上限；正文及模型工具参数不能创建这个绑定。
export function peerReplyIntent(value) {
  if (value === undefined) return undefined
  const bad = () => { throw Object.assign(new Error('peerReplyIntent must be {version:1,replyTo:"me"} or {version:1,replyTo:"user",recipients:[stable Bot IDs]}'), { code: 'session/invalid-peer-reply-intent' }) }
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1 || !['me', 'user'].includes(value.replyTo)
    || Object.keys(value).some(key => !['version', 'replyTo', 'recipients'].includes(key))) bad()
  if (value.replyTo === 'me') {
    if (value.recipients !== undefined) bad()
    return Object.freeze({ version: 1, replyTo: 'me' })
  }
  if (!Array.isArray(value.recipients) || value.recipients.length === 0 || value.recipients.length > 200
    || value.recipients.some(id => typeof id !== 'string' || id.length === 0 || id.length > 200 || id.trim() !== id)
    || new Set(value.recipients).size !== value.recipients.length) bad()
  return Object.freeze({ version: 1, replyTo: 'user', recipients: Object.freeze([...value.recipients].sort()) })
}

export const samePeerReplyIntent = (a, b) => JSON.stringify(peerReplyIntent(a)) === JSON.stringify(peerReplyIntent(b))
