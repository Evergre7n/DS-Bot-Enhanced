import { createElement as h, Fragment, useCallback, useMemo, useState } from 'react'
import * as dshUi from '@deepseek-ai/dsh-client-ui-primitives'
import { MarkdownText } from './dsh-primitives.js'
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

export function BotMarkdown({ text, streaming, labels, variant, fileMentions, actions, sessionId }) {
  const [lightbox, setLightbox] = useState(null)
  const closeLightbox = useCallback(() => setLightbox(null), [])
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

  const content = h(MarkdownText, { text: normalized, streaming, labels, variant, fileMentions })
  const wrapped = dshUi.MarkdownDelegateProvider
    ? h(dshUi.MarkdownDelegateProvider, { openFile, openExternalLink, fileImages }, content)
    : content

  if (!lightbox || !dshUi.ImageLightbox) return wrapped
  return h(Fragment, null,
    wrapped,
    h(dshUi.ImageLightbox, {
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
}
