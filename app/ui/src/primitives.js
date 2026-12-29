// The window's own versions of the DSH interface primitives the Bot views draw with (see
// ds-bot/src/client/dsh-primitives.js and vite.config.js).
import { createContext, createElement as h, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ArchiveIcon, GearIcon, PersonIcon, StackIcon } from '../../../ds-bot/src/client/icons.js'
import { MENTION_ORIGIN } from '../../../ds-bot/src/client/text.js'

// The DSH Agent's mark. The app has no DSH Agent, so nothing asks for it.
export const FishLogo = () => null

// writeClipboard in the plugin is DSH's (navigator.clipboard with an execCommand
// fallback off-HTTPS); the window keeps the same contract.
export const writeClipboard = text => (navigator.clipboard === undefined
  ? Promise.resolve(document.execCommand('copy', false, text))
  : navigator.clipboard.writeText(text).then(() => true, () => false))

const plugins = [remarkGfm]

function CodeBlock({ children, labels }) {
  const [copied, setCopied] = useState(false)
  const block = useRef(null)
  const copy = () => {
    void navigator.clipboard?.writeText(block.current?.innerText ?? '').then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    })
  }
  return h('div', { className: 'md-code' },
    h('button', { type: 'button', className: 'md-copy', onClick: copy }, copied ? labels?.code?.copiedLabel : labels?.code?.copyLabel),
    h('pre', { ref: block }, children))
}

const OpenLink = createContext(null)
export function MarkdownDelegateProvider({ openExternalLink, children }) {
  return h(OpenLink.Provider, { value: openExternalLink }, children)
}

// 提及和文内跳转交给当前会话，外链才使用调用方提供的打开方式。
function MarkdownLink({ node: _node, ...props }) {
  const open = useContext(OpenLink)
  const href = props.href ?? ''
  if (href.startsWith(MENTION_ORIGIN) || href.startsWith('#')) return h('a', props)
  const onClick = typeof open === 'function' && /^(?:https?:|mailto:)/i.test(href) ? event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    open(href)
  } : undefined
  return h('a', { ...props, onClick, target: '_blank', rel: 'noopener noreferrer' })
}

const elements = labels => ({
  a: MarkdownLink,
  pre: ({ children }) => h(CodeBlock, { labels }, children),
})

// The class keeps the `_markdown` stem that the Bot views' styles give DSH's Markdown.
export function MarkdownText({ text, labels, variant }) {
  // New element types on every render would remount each code block as a reply streams in.
  const components = useMemo(() => elements(labels), [labels?.code?.copyLabel, labels?.code?.copiedLabel])
  return h('div', { className: variant === 'compact' ? 'md_markdown md-compact' : 'md_markdown' },
    h(Markdown, { remarkPlugins: plugins, components }, text ?? ''))
}

// 独立窗口复用聊天侧图标，按设置页指定的尺寸绘制。
const sized = Icon => function SettingsIcon({ size = 15, className }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 15 15', className, 'aria-hidden': true }, h(Icon))
}

export const IconAgentPresetOutlineMedium = sized(StackIcon)
export const IconArchiveOutlineMedium = sized(ArchiveIcon)
export const IconSettingsOutlineMedium = sized(GearIcon)
export const IconUserOutlineMedium = sized(PersonIcon)

// 原生对话框负责焦点和键盘。Esc 只关闭最上层，不能同时关闭下面的设置页。
function DesktopDialog({ className, title, onCancel, children }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return h('dialog', {
    ref, className, 'aria-label': title,
    onKeyDown: event => { if (event.key === 'Escape') event.stopPropagation() },
    onCancel: event => { event.preventDefault(); onCancel() },
  }, children)
}

export function RiskConfirmation({ open, title, description, acknowledgeLabel, cancelLabel, confirmLabel,
  acknowledged, onAcknowledgedChange, disabled, onCancel, onConfirm }) {
  if (!open) return null
  return h(DesktopDialog, { className: 'dsb-risk', title, onCancel },
    h('h2', null, title),
    h('p', null, description),
    h('label', null, h('input', {
      type: 'checkbox', checked: acknowledged, disabled,
      onChange: event => onAcknowledgedChange(event.target.checked),
    }), acknowledgeLabel),
    h('footer', null,
      h('button', { type: 'button', onClick: onCancel }, cancelLabel),
      h('button', { type: 'button', disabled: disabled || !acknowledged, onClick: onConfirm }, confirmLabel)))
}

// 仅展示会话已解析的原图，来源变化时重新建立预览并还原缩放。
export function ImageLightbox({ open = true, src, ...props }) {
  return open && src ? h(ImagePreview, { key: src, src, ...props }) : null
}

function ImagePreview({ src, alt, labels, onClose }) {
  const [scale, setScale] = useState(1)
  return h(DesktopDialog, { className: 'dsb-preview', title: labels.dialog || alt, onCancel: onClose },
    h('div', { className: 'dsb-preview-image' },
      h('img', { src, alt, style: { width: scale * 100 + '%', height: scale * 100 + '%' } })),
    h('footer', null,
      h('button', { type: 'button', disabled: scale <= 0.5, 'aria-label': labels.zoomOut, onClick: () => setScale(s => Math.max(0.5, s - 0.25)) }, '−'),
      h('button', { type: 'button', 'aria-label': labels.resetZoom, onClick: () => setScale(1) }, scale * 100 + '%'),
      h('button', { type: 'button', disabled: scale >= 4, 'aria-label': labels.zoomIn, onClick: () => setScale(s => Math.min(4, s + 0.25)) }, '+'),
      h('button', { type: 'button', onClick: onClose }, labels.close)))
}
