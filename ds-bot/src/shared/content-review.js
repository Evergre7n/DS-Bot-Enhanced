const REVIEW_CODES = new Set([
  'acp_content_review_blocked', 'content_filter', 'content_filter_blocked', 'content_policy',
  'content_policy_rejected', 'content_policy_violation', 'content_review_blocked',
  'content_violation', 'prompt_blocked_by_safety', 'responsibleaipolicyviolation',
])
const REVIEW_TEXT = /\b(?:ACP_CONTENT_REVIEW_BLOCKED|content[\s_-]+review[\s_-]+blocked|content[\s_-]+policy[\s_-]+(?:violation|rejected)|content[\s_-]+filter(?:ed|[\s_-]+blocked)?|ResponsibleAIPolicyViolation)\b|内容审计|内容安全审核|内容审核拦截|命中风险规则/i

// 只识别明确的上游标志。ACL 403、权限拒绝和助手自然语言拒答具有不同语义。
export function contentReviewCode(error) {
  const fields = [error?.data?.error, error?.data, error?.error, error?.failure, error]
  for (const field of fields) {
    for (const code of [field?.code, field?.type, field?.reason, field?.codexErrorInfo]) {
      if (typeof code === 'string' && REVIEW_CODES.has(code.toLowerCase().replace(/-/g, '_'))) return code
    }
  }
  for (const field of fields) {
    for (const text of [typeof field === 'string' ? field : undefined, field?.message, field?.detail, field?.details, field?.additionalDetails]) {
      if (typeof text !== 'string' || !REVIEW_TEXT.test(text)) continue
      return /\bACP_CONTENT_REVIEW_BLOCKED\b/i.test(text) ? 'ACP_CONTENT_REVIEW_BLOCKED' : 'CONTENT_POLICY'
    }
  }
  return undefined
}
