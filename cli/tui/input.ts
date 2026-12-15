/** Left click or wheel step, in 0-based screen cells. */
export type MouseEvent = { type: 'click' | 'wheel-up' | 'wheel-down'; row: number; col: number }

/** Terminal window focus reports (the app assumes it's focused until told otherwise). */
export const FOCUS_ON = '\x1b[?1004h'
export const FOCUS_OFF = '\x1b[?1004l'

/** Button reporting with SGR coordinates. No motion tracking: we only need clicks and the wheel. */
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h'
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l'

const REPORT = /\x1b\[(?:<(\d+);(\d+);(\d+)([Mm])|([IO]))/g
const PARTIAL = /\x1b\[<[\d;]*$/

/**
 * Splits raw terminal input into mouse / focus reports and everything else. Node's keypress
 * parser doesn't know these reports and would deliver them as typed characters.
 */
export const createInputFilter = (
  onInput: (data: Buffer) => void,
  onMouse: (event: MouseEvent) => void,
  onFocus: (focused: boolean) => void,
) => {
  let pending = ''
  return (chunk: Buffer | string): void => {
    // latin1 maps bytes 1:1, so UTF-8 text passes through untouched.
    let data = pending + (typeof chunk === 'string' ? Buffer.from(chunk) : chunk).toString('latin1')
    pending = PARTIAL.exec(data)?.[0] ?? ''
    data = data.slice(0, data.length - pending.length)

    let at = 0
    const flush = (end: number) => {
      if (end > at) onInput(Buffer.from(data.slice(at, end), 'latin1'))
    }
    for (const m of data.matchAll(REPORT)) {
      flush(m.index)
      at = m.index + m[0].length
      if (m[5]) {
        onFocus(m[5] === 'I')
        continue
      }
      const button = Number(m[1]) & ~0b11100 // drop Shift / Alt / Ctrl
      const type = button === 0 ? 'click' : button === 64 ? 'wheel-up' : button === 65 ? 'wheel-down' : null
      if (type && m[4] === 'M') onMouse({ type, row: Number(m[3]) - 1, col: Number(m[2]) - 1 })
    }
    flush(data.length)
  }
}
