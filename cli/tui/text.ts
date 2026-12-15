/**
 * Terminal text primitives: grapheme-aware display width, styled segments, truncation and
 * word wrapping. Zero dependencies — relies on `Intl.Segmenter` and Unicode regex properties.
 */

/** A run of text drawn with one ANSI SGR prefix (empty string = default style). */
export type Seg = { text: string; style: string }
/** One terminal row made of styled runs. */
export type Line = Seg[]

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const ASCII_PRINTABLE = /^[\x20-\x7e]*$/
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u
const ZERO_WIDTH = /^(?:\p{M}|\p{Default_Ignorable_Code_Point})+$/u

// East Asian Wide / Fullwidth blocks (condensed; emoji handled separately).
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff],
  [0x20000, 0x2fffd], [0x30000, 0x3fffd],
]

const isWideCodePoint = (cp: number): boolean => WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)

export const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (x) => x.segment)

/** Display width of a single grapheme cluster in terminal cells (0, 1 or 2). */
export const graphemeWidth = (g: string): number => {
  const cp = g.codePointAt(0) ?? 0
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (cp < 0x7f) return 1
  if (ZERO_WIDTH.test(g)) return 0
  if (EMOJI_PRESENTATION.test(g) || (g.includes('️') && PICTOGRAPHIC.test(g))) return 2
  return isWideCodePoint(cp) ? 2 : 1
}

export const strWidth = (s: string): number => {
  if (ASCII_PRINTABLE.test(s)) return s.length
  let w = 0
  for (const g of graphemes(s)) w += graphemeWidth(g)
  return w
}

export const lineWidth = (line: Line): number => line.reduce((n, seg) => n + strWidth(seg.text), 0)

type Cell = { g: string; w: number; style: string }

const toCells = (line: Line): Cell[] => {
  const cells: Cell[] = []
  for (const seg of line) {
    for (const g of graphemes(seg.text)) {
      // Tabs expand to two spaces; other control characters are dropped.
      if (g === '\t') {
        cells.push({ g: ' ', w: 1, style: seg.style }, { g: ' ', w: 1, style: seg.style })
        continue
      }
      const w = graphemeWidth(g)
      if (w === 0 && (g.codePointAt(0) ?? 0) < 0xa0) continue
      cells.push({ g, w, style: seg.style })
    }
  }
  return cells
}

const fromCells = (cells: readonly Cell[]): Line => {
  const out: Line = []
  for (const c of cells) {
    const last = out[out.length - 1]
    if (last && last.style === c.style) last.text += c.g
    else out.push({ text: c.g, style: c.style })
  }
  return out
}

/** Cuts a line to at most `width` cells, ending with `…` when something was dropped. */
export const truncate = (line: Line, width: number): Line => {
  if (width <= 0) return []
  if (lineWidth(line) <= width) return line
  const cells = toCells(line)
  const kept: Cell[] = []
  let used = 0
  for (const c of cells) {
    if (used + c.w > width - 1) break
    kept.push(c)
    used += c.w
  }
  kept.push({ g: '…', w: 1, style: kept[kept.length - 1]?.style ?? '' })
  return fromCells(kept)
}

/** Greedy word wrap; words longer than `width` are hard-broken. Always returns ≥ 1 line. */
export const wrap = (line: Line, width: number): Line[] => {
  if (width <= 0) return [[]]
  const cells = toCells(line)
  const rows: Cell[][] = []
  let row: Cell[] = []
  let used = 0
  let lastSpace = -1

  for (const c of cells) {
    if (used + c.w > width) {
      if (c.g === ' ') {
        rows.push(row)
        row = []
        used = 0
        lastSpace = -1
        continue
      }
      if (lastSpace > 0) {
        rows.push(row.slice(0, lastSpace))
        row = row.slice(lastSpace + 1)
      } else {
        rows.push(row)
        row = []
      }
      used = row.reduce((n, x) => n + x.w, 0)
      lastSpace = row.findLastIndex((x) => x.g === ' ')
    }
    if (c.g === ' ') lastSpace = row.length
    row.push(c)
    used += c.w
  }
  rows.push(row)
  return rows.map(fromCells)
}

/** Truncates or right-pads a line to exactly `width` cells. */
export const fit = (line: Line, width: number, padStyle = ''): Line => {
  const cut = truncate(line, width)
  const gap = width - lineWidth(cut)
  return gap > 0 ? [...cut, { text: ' '.repeat(gap), style: padStyle }] : cut
}
