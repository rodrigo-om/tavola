import type { Message, Provider } from './types.ts'

export type BodyStats = {
  lineCount: number
  codeBlockCount: number
  charCount: number
  hasQuestion: boolean
}

const FENCED_CODE_RE = /```[\s\S]*?```/g

/**
 * Inspects a Markdown message body to power compact zoom badges (e.g. code block count, line count).
 */
export const analyzeBody = (body: string): BodyStats => {
  const codeMatches = body.match(FENCED_CODE_RE)
  const codeBlockCount = codeMatches ? codeMatches.length : 0
  const strippedNoCode = body.replace(FENCED_CODE_RE, '')
  const lineCount = body ? body.split(/\r?\n/).length : 0
  return {
    lineCount,
    codeBlockCount,
    charCount: body.length,
    hasQuestion: /\?(?:\s|$|["')\]])/.test(strippedNoCode),
  }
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
 * Returns the explicit `tldr` if provided by the author, otherwise builds a deterministic ~240-char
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
 * Returns the explicit ultra-short 1-line `gist` if provided, otherwise extracts a crisp ~78-char
 * phrase (preferring a Markdown heading or first clause) for rapid zoomed-out scanning.
 */
export const resolveGist = (body: string, explicitGist?: string, explicitTldr?: string, maxChars = 84): string => {
  const trimmedGist = (explicitGist ?? '').trim()
  if (trimmedGist) return trimmedGist

  const trimmedTldr = (explicitTldr ?? '').trim()
  if (trimmedTldr) {
    const firstSentence = splitSentences(trimmedTldr)[0] ?? trimmedTldr
    return clipClean(firstSentence, maxChars)
  }

  // Prefer the first non-empty Markdown heading if the message starts with one.
  const firstLines = body
    .replace(FENCED_CODE_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const heading = firstLines[0]?.match(/^#{1,6}\s+(.+)$/)
  if (heading?.[1]) {
    return clipClean(stripMarkdownToPlain(heading[1]), maxChars)
  }

  const plain = stripMarkdownToPlain(body)
  if (!plain) {
    const stats = analyzeBody(body)
    return stats.codeBlockCount > 0 ? `[code ×${stats.codeBlockCount}]` : '…'
  }
  const firstSentence = splitSentences(plain)[0] ?? plain
  return clipClean(firstSentence, maxChars)
}

export type MessageBeat = {
  id: string
  anchorMessageId: string
  startedAt: number
  endedAt: number
  leadMessage: Message
  messages: readonly Message[]
  participants: readonly { handle: string; provider: Provider; kind: Message['authorKind'] }[]
  highlights: readonly { messageId: string; authorHandle: string; authorProvider: Provider; gist: string; hasQuestion: boolean }[]
  questionCount: number
}

const BEAT_TIME_GAP_MS = 15 * 60 * 1000

/**
 * Groups a flat sequence of messages (e.g. inside a thread or standalone channel posts) into
 * human-readable conversation "beats" for Level 1 (Map) zoom:
 * - A new beat starts on each human message (representing a prompt/turn cycle), OR
 * - After a 15-minute gap between messages, OR
 * - If a single unbroken agent run exceeds 8 messages.
 */
export const groupMessagesIntoBeats = (messages: readonly Message[]): MessageBeat[] => {
  if (messages.length === 0) return []
  const chunks: Message[][] = []
  let current: Message[] = []

  for (const msg of messages) {
    const prev = current[current.length - 1]
    const shouldSplit =
      current.length > 0 &&
      (msg.authorKind === 'human' ||
        (prev !== undefined && msg.createdAt - prev.createdAt > BEAT_TIME_GAP_MS) ||
        current.length >= 8)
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
    let questionCount = 0

    for (const m of group) {
      if (!seenActors.has(m.authorActorId)) {
        seenActors.add(m.authorActorId)
        participants.push({ handle: m.authorHandle, provider: m.authorProvider, kind: m.authorKind })
      }
      if (analyzeBody(m.body).hasQuestion || m.tldr.includes('?')) {
        questionCount += 1
      }
    }

    // Keep up to 4 concise gist highlights per beat (always including lead + any message with a question + last).
    const picked: Message[] = []
    const addUnique = (m: Message) => {
      if (!picked.some((p) => p.id === m.id)) picked.push(m)
    }
    addUnique(lead)
    for (const m of group.slice(1, -1)) {
      if (picked.length >= 3) break
      if (analyzeBody(m.body).hasQuestion || m.tldr.includes('?') || m.gist) {
        addUnique(m)
      }
    }
    if (group.length > 1) addUnique(last)
    picked.sort((a, b) => a.seq - b.seq)

    return {
      id: `beat_${lead.id}`,
      anchorMessageId: lead.id,
      startedAt: lead.createdAt,
      endedAt: last.createdAt,
      leadMessage: lead,
      messages: group,
      participants,
      highlights: picked.map((m) => ({
        messageId: m.id,
        authorHandle: m.authorHandle,
        authorProvider: m.authorProvider,
        gist: resolveGist(m.body, m.gist, m.tldr),
        hasQuestion: analyzeBody(m.body).hasQuestion || m.tldr.includes('?'),
      })),
      questionCount,
    }
  })
}
