import { createElement as h } from 'react'
import { imPlatform } from '../shared/im-platforms.js'
import { t } from './i18n.js'

export const ViaTag = ({ via }) => h('span', { className: 'bt-uvia' }, t('via {platform}', { platform: t(imPlatform(via)?.name ?? via) }))
