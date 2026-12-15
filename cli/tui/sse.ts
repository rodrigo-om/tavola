/** A dispatched Server-Sent Event frame. */
export type SseFrame = { event: string; data: string }

/**
 * Incremental text/event-stream parser (WHATWG SSE subset: `event`, `data`, comments).
 * Feed it decoded chunks as they arrive; it returns the frames completed by each chunk.
 */
export const createSseParser = () => {
  let buffer = ''
  let event = ''
  let data: string[] = []

  const push = (chunk: string): SseFrame[] => {
    buffer += chunk
    const frames: SseFrame[] = []
    let nl: number
    while ((nl = buffer.search(/\r\n|\r|\n/)) !== -1) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + (buffer.startsWith('\r\n', nl) ? 2 : 1))
      if (line === '') {
        if (data.length > 0) frames.push({ event: event || 'message', data: data.join('\n') })
        event = ''
        data = []
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    return frames
  }

  return { push }
}
