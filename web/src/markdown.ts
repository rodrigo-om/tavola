import { Marked } from 'marked'

const escapeHtml = (raw: string): string =>
  raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

const escapeAttr = (raw: string): string =>
  escapeHtml(raw).replaceAll('"', '&quot;').replaceAll("'", '&#39;')

const SAFE_SCHEME_RE = /^(https?:|mailto:)/i
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

export const isSafeUrl = (raw: string | null | undefined): boolean => {
  if (!raw) return false
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim()
  if (!cleaned) return false
  if (cleaned.startsWith('//')) return false
  if (cleaned.startsWith('#') || cleaned.startsWith('/')) return true
  if (ANY_SCHEME_RE.test(cleaned)) return SAFE_SCHEME_RE.test(cleaned)
  return true
}

const markdown = new Marked({
  async: false,
  breaks: true,
  gfm: true,
  renderer: {
    html({ raw }) {
      return escapeHtml(raw)
    },
    link({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens)
      if (!isSafeUrl(href)) return label
      const safeHref = escapeAttr(href)
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
      const external = /^https?:/i.test(href.trim())
        ? ' target="_blank" rel="noopener noreferrer"'
        : ''
      return `<a href="${safeHref}"${titleAttr}${external}>${label}</a>`
    },
    image({ href, title, text }) {
      if (!isSafeUrl(href)) return escapeHtml(text || '')
      const safeHref = escapeAttr(href)
      const safeAlt = escapeAttr(text || '')
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
      return `<img src="${safeHref}" alt="${safeAlt}"${titleAttr} />`
    },
  },
})

const MARKDOWN_CACHE_LIMIT = 1500
const markdownCache = new Map<string, string>()

/**
 * Renders untrusted Markdown safely by escaping raw HTML before parsing, restricting link/image
 * URL schemes to safe protocols, and highlighting `@handle` mentions outside code blocks.
 */
export const renderMarkdown = (raw: string): string => {
  const cached = markdownCache.get(raw)
  if (cached !== undefined) return cached

  const html = markdown.parse(raw) as string
  const parts = html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<[^>]+>)/g)
  const rendered = parts
    .map((part) => {
      if (part.startsWith('<')) return part
      return part.replace(
        /(^|[^a-zA-Z0-9_/.])@([a-zA-Z][a-zA-Z0-9_-]{0,31})(?![a-zA-Z0-9_/-])/g,
        '$1<span class="mention">@$2</span>',
      )
    })
    .join('')

  if (markdownCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldestKey = markdownCache.keys().next().value
    if (oldestKey !== undefined) markdownCache.delete(oldestKey)
  }
  markdownCache.set(raw, rendered)
  return rendered
}
