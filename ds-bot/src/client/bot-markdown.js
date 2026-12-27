// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { createElement as h, Fragment, memo, useCallback, useEffect, useMemo, useState } from 'react'
import { onDeckDeparture } from './ram-deck.js'
import * as ui from './dsh-primitives.js'
import { normalizeFileLinks } from './text.js'

export const IMAGE_FILE_EXT = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i

function isAbsoluteLocalPath(value) {
  return typeof value === 'string' && (/^[A-Za-z]:[/\\]/.test(value) || (value.startsWith('/') && !value.startsWith('//')))
}

export function buildLocalMediaUrl(rawPath, sessionId, actions) {
  if (typeof document === 'undefined' || !document.baseURI) return undefined
  const base = document.baseURI
  if (!/^https?:/u.test(base) && !base.startsWith('dsh-app://app/')) return undefined
  const resolved = actions?.resolveLocalPath?.(rawPath, sessionId) ?? rawPath
  if (typeof resolved !== 'string') return undefined
  const clean = resolved.trim()
  if (!isAbsoluteLocalPath(clean) || /[\u0000-\u001f\u007f]/u.test(clean)) return undefined
  return new URL(`api/file?path=${encodeURIComponent(clean)}`, base).href
}

const memoize = typeof memo === 'function' ? memo : fn => fn

export const BotMarkdown = memoize(function BotMarkdown({ text, streaming, labels, variant, fileMentions, actions, sessionId }) {
  const [lightbox, setLightbox] = useState(null)
  const closeLightbox = useCallback(() => setLightbox(null), [])
  useEffect(() => lightbox ? onDeckDeparture(closeLightbox) : undefined, [lightbox, closeLightbox])
  const normalized = useMemo(() => normalizeFileLinks(text ?? ''), [text])

  const openFile = useCallback((filePath, options) => {
    const clean = String(filePath ?? '').split(/[?#]/u)[0]
    if (IMAGE_FILE_EXT.test(clean)) {
      const src = buildLocalMediaUrl(clean, sessionId, actions)
      if (src) {
        const alt = clean.split(/[\\/]/u).pop() || 'Image'
        setLightbox({ src, alt })
        return Promise.resolve()
      }
    }
    if (typeof actions?.openLocalFile === 'function') {
      return Promise.resolve(actions.openLocalFile(filePath, options, sessionId))
    }
    return Promise.resolve()
  }, [actions, sessionId])

  const openExternalLink = useCallback((url) => {
    if (typeof window !== 'undefined' && /^(?:https?:|mailto:)/i.test(String(url ?? ''))) {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

  // v18.34：接通本地文件与图片链接右键菜单触发器
  const getTriggerProps = useCallback((target) => {
    if (!target || typeof actions?.openMenu !== 'function') return {}
    const rawTargetPath = target.kind === 'file' ? target.path : target.kind === 'image' ? target.path : undefined
    if (typeof rawTargetPath !== 'string' || rawTargetPath.trim() === '') return {}
    return {
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        const clean = rawTargetPath.split(/[?#]/u)[0]
        const resolved = typeof actions?.resolveLocalPath === 'function' ? (actions.resolveLocalPath(clean, sessionId) || clean) : clean
        actions.openMenu({
          kind: 'file',
          path: resolved,
          rawPath: rawTargetPath,
          line: target.line,
          sessionId,
          openPreview: () => openFile(rawTargetPath, target.line === undefined ? undefined : { line: target.line }),
          x: event.clientX,
          y: event.clientY,
        })
      },
    }
  }, [actions, openFile, sessionId])

  const fileImages = useMemo(() => ({
    resolve: filePath => buildLocalMediaUrl(filePath, sessionId, actions),
    resourceAddress: filePath => actions?.localFileResourceAddress?.(filePath, sessionId),
    labels: {
      open: labels?.image?.open ?? 'Open image',
      loading: labels?.image?.loading ?? 'Loading image…',
      failed: labels?.image?.failed ?? 'Image unavailable',
      dialog: labels?.image?.dialog ?? 'Image preview',
      close: labels?.image?.close ?? 'Close',
    },
  }), [actions, labels, sessionId])

  const content = h(ui.MarkdownText, { text: normalized, streaming, labels, variant, fileMentions })
  const wrapped = ui.MarkdownDelegateProvider
    ? h(ui.MarkdownDelegateProvider, { openFile, openExternalLink, fileImages, getTriggerProps }, content)
    : content

  if (!lightbox || !ui.ImageLightbox) return wrapped
  return h(Fragment, null,
    wrapped,
    h(ui.ImageLightbox, {
      src: lightbox.src,
      alt: lightbox.alt,
      labels: {
        dialog: lightbox.alt,
        close: labels?.image?.close ?? 'Close',
        zoomIn: 'Zoom in',
        zoomOut: 'Zoom out',
        resetZoom: 'Reset zoom',
        download: 'Download',
      },
      onClose: closeLightbox,
    }))
})
