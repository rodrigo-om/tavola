export type DraftQuote = {
  id: string
  messageId: string
  seq: number
  authorHandle: string
  authorActorId: string
  text: string
  comment: string
}

/**
 * Formats one or more inline quotes (each with an optional comment) plus an optional main composer
 * draft into clean Markdown that renders nicely across Web, Desktop, Android, and TUI while
 * naturally triggering `@handle` wakeups for quoted peers.
 */
export const formatQuotedReply = (
  quotes: readonly DraftQuote[],
  draftBody: string,
  viewerActorId = '',
): string => {
  const viewerLower = viewerActorId.trim().toLowerCase()
  const blocks: string[] = []

  for (const q of quotes) {
    const cleanText = q.text.trim()
    if (!cleanText) continue
    const isSelf =
      viewerLower !== '' &&
      (q.authorActorId.toLowerCase() === viewerLower || q.authorHandle.toLowerCase() === viewerLower)
    const authorLabel = isSelf ? `**${q.authorHandle}**` : `@${q.authorHandle}`
    const header = q.seq > 0 ? `> ${authorLabel} (#${q.seq}):` : `> ${authorLabel}:`
    const quotedLines = cleanText
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `> ${line}` : '>'))
      .join('\n')
    const comment = q.comment.trim()
    blocks.push(comment ? `${header}\n${quotedLines}\n\n${comment}` : `${header}\n${quotedLines}`)
  }

  const trimmedDraft = draftBody.trim()
  if (trimmedDraft) {
    blocks.push(trimmedDraft)
  }

  return blocks.join('\n\n')
}
