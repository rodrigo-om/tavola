/**
 * Palette: only the 16 standard ANSI colors (plus bold/dim/italic/underline) and never a
 * background, so the TUI inherits the terminal's own theme and background. NO_COLOR
 * (https://no-color.org) drops colors but keeps emphasis.
 */
const noColor = Boolean(process.env.NO_COLOR)
const sgr = (code: string) => `\x1b[${code}m`
const color = (code: string, fallback = '') => (noColor ? (fallback ? sgr(fallback) : '') : sgr(code))

export const RESET = sgr('0')

export const S = {
  plain: '',
  bold: sgr('1'),
  dim: sgr('2'),
  italic: sgr('3'),
  header: sgr('1'),
  selected: sgr('1'),
  activeItem: color('1;36', '1'),
  cursorItem: color('1;33', '1;4'),
  badge: color('1;33', '1'),
  section: sgr('2;1'),
  code: color('33'),
  codeBlock: '',
  /** Who wrote a message (everyone, including you). */
  author: color('1;34', '1'),
  /** `@handle` mentions in text; `mentionYou` when the mention is you. */
  mention: color('1;36', '1'),
  mentionYou: color('1;4;36', '1;4'),
  /** Neutral markers (selection bar, open-thread pointer). */
  marker: sgr('1'),
  link: sgr('4'),
  error: color('1;31', '1'),
  warn: color('33'),
  ok: color('32'),
  unread: color('1;33', '1'),
  /** Channel waiting for you (mention, DM, paused agents). */
  alert: color('1;31', '1'),
  alertBlink: color('1;5;31', '1;5'),
  gutter: color('90', '2'),
} as const

/** Syntax token styles for fenced code. */
export const SYN = {
  keyword: color('35'),
  string: color('32'),
  comment: color('90;3', '2'),
  number: color('33'),
  fn: color('34'),
  type: color('36'),
  punct: '',
} as const
