import { highlightCode } from './highlight.ts'
import { S } from './style.ts'
import type { Line, Seg } from './text.ts'

/**
 * Minimal Markdown → styled lines for chat bodies: fenced code, headings, bullets, quotes,
 * inline code, bold, links and `@mentions`. Unwrapped — the view wraps to the pane width.
 */

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\s]+\))|((?:^|(?<=[^a-zA-Z0-9_/.]))@[a-zA-Z][a-zA-Z0-9_-]{0,31})/g

export const inline = (text: string, base = '', me = ''): Seg[] => {
  const out: Seg[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0
    if (at > last) out.push({ text: text.slice(last, at), style: base })
    const [token] = m
    if (m[1]) out.push({ text: token.slice(1, -1), style: S.code })
    else if (m[2]) out.push({ text: token.slice(2, -2), style: S.bold + base })
    else if (m[3]) {
      const close = token.indexOf('](')
      out.push({ text: token.slice(1, close), style: S.link })
      out.push({ text: ` (${token.slice(close + 2, -1)})`, style: S.dim })
    } else out.push({ text: token, style: me && token.slice(1).toLowerCase() === me ? S.mentionYou : S.mention })
    last = at + token.length
  }
  if (last < text.length) out.push({ text: text.slice(last), style: base })
  return out
}

/** `me` underlines mentions of the viewer. */
export const renderMarkdown = (body: string, me = ''): Line[] => {
  const lines: Line[] = []
  let fence: { lang: string; code: string[] } | null = null
  const flush = () => {
    if (!fence) return
    for (const l of highlightCode(fence.code, fence.lang)) lines.push([{ text: '▏ ', style: S.gutter }, ...l])
    fence = null
  }
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const marker = /^\s*```\s*([\w+#.-]*)/.exec(raw)
    if (marker) {
      if (fence) flush()
      else fence = { lang: marker[1] ?? '', code: [] }
      continue
    }
    if (fence) {
      fence.code.push(raw)
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (heading) {
      lines.push(inline(heading[2]!, S.bold, me))
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (bullet) {
      lines.push([{ text: `${bullet[1]}• `, style: S.dim }, ...inline(bullet[2]!, '', me)])
      continue
    }
    const quote = /^>\s?(.*)$/.exec(raw)
    if (quote) {
      lines.push([{ text: '│ ', style: S.gutter }, ...inline(quote[1]!, S.italic, me)])
      continue
    }
    lines.push(inline(raw, '', me))
  }
  flush() // unterminated fence: still show it as code
  while (lines.length > 1 && lines[lines.length - 1]!.every((s) => s.text.trim() === '')) lines.pop()
  return lines
}
