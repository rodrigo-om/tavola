import type { Message, Provider } from './types.ts'

export type BodyStats = {
  lineCount: number
  codeBlockCount: number
  charCount: number
}

const FENCED_CODE_RE = /```[\s\S]*?```/g
const LEADING_MENTIONS_RE = /^(?:@[a-zA-Z0-9_-]+[\s,:;\-–—]+)+/

/**
 * Inspects a Markdown message body to power compact zoom badges (e.g. code block count, line count).
 */
export const analyzeBody = (body: string): BodyStats => {
  const codeMatches = body.match(FENCED_CODE_RE)
  const codeBlockCount = codeMatches ? codeMatches.length : 0
  const lineCount = body ? body.split(/\r?\n/).length : 0
  return {
    lineCount,
    codeBlockCount,
    charCount: body.length,
  }
}

/**
 * Deterministic check for whether a message explicitly mentions the current viewer
 * (and was not authored by the viewer themselves).
 */
export const mentionsViewer = (msg: Message, viewerId: string): boolean => {
  if (!viewerId) return false
  const norm = viewerId.toLowerCase()
  if (msg.authorActorId.toLowerCase() === norm || msg.authorHandle.toLowerCase() === norm) {
    return false
  }
  return (
    msg.mentionedActorIds.some((id) => id.toLowerCase() === norm) ||
    msg.mentions.some((m) => m.toLowerCase() === norm)
  )
}

const stripMarkdownToPlain = (raw: string): string => {
  return raw
    .replace(FENCED_CODE_RE, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const stripLeadingMentions = (text: string): string => {
  const cleaned = text.replace(LEADING_MENTIONS_RE, '').trim()
  if (!cleaned) return text.trim()
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
}

const clipClean = (text: string, maxChars: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  const cut = clean.slice(0, maxChars - 1)
  const lastSpace = cut.lastIndexOf(' ')
  const base = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut
  return `${base.replace(/[,;:.\-–—]+$/, '')}…`
}

const splitSentences = (plain: string): string[] => {
  const parts = plain
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return parts.length > 0 ? parts : plain ? [plain] : []
}

/**
 * Returns the explicit `tldr` if provided by the author, otherwise builds a deterministic ~260-char
 * summary from the Markdown body that prioritizes direct questions alongside the opening substance.
 */
export const resolveTldr = (body: string, explicitTldr?: string, maxChars = 260): string => {
  const trimmed = (explicitTldr ?? '').trim()
  if (trimmed) return trimmed

  const plain = stripMarkdownToPlain(body)
  if (!plain) {
    const stats = analyzeBody(body)
    return stats.codeBlockCount > 0 ? `[${stats.codeBlockCount} code block${stats.codeBlockCount === 1 ? '' : 's'}]` : ''
  }
  if (plain.length <= maxChars) return plain

  const sentences = splitSentences(plain)
  const first = sentences[0] ?? plain
  const question = sentences.slice(1).find((s) => s.includes('?'))

  if (question && first.length < maxChars - 40) {
    const combined = `${first} ${question}`
    if (combined.length <= maxChars) return combined
    const budgetForFirst = Math.max(80, maxChars - Math.min(question.length, 120) - 2)
    return `${clipClean(first, budgetForFirst)} ${clipClean(question, maxChars - budgetForFirst - 1)}`
  }

  return clipClean(plain, maxChars)
}

/**
 * Returns the explicit ultra-short 1-line `gist` if provided, otherwise extracts a crisp lead
 * (preferring a Markdown heading or first clause with leading `@mentions` stripped so previews stay scannable).
 * Wide cap (140 chars) lets CSS `text-overflow: ellipsis` adapt naturally to the available screen width.
 */
export const resolveGist = (body: string, explicitGist?: string, explicitTldr?: string, maxChars = 140): string => {
  const trimmedGist = (explicitGist ?? '').trim()
  if (trimmedGist) return trimmedGist

  const trimmedTldr = (explicitTldr ?? '').trim()
  if (trimmedTldr) {
    const firstSentence = splitSentences(trimmedTldr)[0] ?? trimmedTldr
    return clipClean(stripLeadingMentions(firstSentence), maxChars)
  }

  // Prefer the first non-empty Markdown heading if the message starts with one.
  const firstLines = body
    .replace(FENCED_CODE_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const heading = firstLines[0]?.match(/^#{1,6}\s+(.+)$/)
  if (heading?.[1]) {
    return clipClean(stripLeadingMentions(stripMarkdownToPlain(heading[1])), maxChars)
  }

  const plain = stripMarkdownToPlain(body)
  if (!plain) {
    const stats = analyzeBody(body)
    return stats.codeBlockCount > 0 ? `[code ×${stats.codeBlockCount}]` : '…'
  }
  const firstSentence = splitSentences(plain)[0] ?? plain
  return clipClean(stripLeadingMentions(firstSentence), maxChars)
}

export type MessageBeat = {
  id: string
  anchorMessageId: string
  dayKey: string
  startedAt: number
  endedAt: number
  leadMessage: Message
  lastMessage: Message
  messages: readonly Message[]
  participants: readonly { handle: string; provider: Provider; kind: Message['authorKind'] }[]
  leadGist: string
  lastGist: string
}

export const BEAT_TIME_GAP_MS = 60 * 60 * 1000 // 1 hour

export const localDayKey = (ts: number): string => {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Groups a flat sequence of messages into transparent time-based sessions ("beats") for Level 1 (Map):
 * - Splits only on calendar day boundary OR an idle gap > 1 hour.
 * - Never hides messages behind arbitrary sub-lists: each beat cleanly exposes Opening -> Latest.
 */
export const groupMessagesIntoBeats = (
  messages: readonly Message[],
  gapMs = BEAT_TIME_GAP_MS,
): MessageBeat[] => {
  if (messages.length === 0) return []
  const chunks: Message[][] = []
  let current: Message[] = []

  for (const msg of messages) {
    const prev = current[current.length - 1]
    const shouldSplit =
      prev !== undefined &&
      (localDayKey(msg.createdAt) !== localDayKey(prev.createdAt) || msg.createdAt - prev.createdAt > gapMs)
    if (shouldSplit) {
      chunks.push(current)
      current = [msg]
    } else {
      current.push(msg)
    }
  }
  if (current.length > 0) chunks.push(current)

  return chunks.map((group) => {
    const lead = group[0]!
    const last = group[group.length - 1]!
    const seenActors = new Set<string>()
    const participants: { handle: string; provider: Provider; kind: Message['authorKind'] }[] = []

    for (const m of group) {
      if (!seenActors.has(m.authorActorId)) {
        seenActors.add(m.authorActorId)
        participants.push({ handle: m.authorHandle, provider: m.authorProvider, kind: m.authorKind })
      }
    }

    return {
      id: `beat_${lead.id}`,
      anchorMessageId: lead.id,
      dayKey: localDayKey(lead.createdAt),
      startedAt: lead.createdAt,
      endedAt: last.createdAt,
      leadMessage: lead,
      lastMessage: last,
      messages: group,
      participants,
      leadGist: resolveGist(lead.body, lead.gist, lead.tldr),
      lastGist: resolveGist(last.body, last.gist, last.tldr),
    }
  })
}
