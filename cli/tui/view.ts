import type { AlertMode } from './alerts.ts'
import { groupChannelThreads } from '../../shared/threads.ts'
import type { Actor, Message } from '../../shared/types.ts'
import type { Editor } from './editor.ts'
import { inline, renderMarkdown } from './markdown.ts'
import type { Store } from './store.ts'
import { S } from './style.ts'
import { fit, graphemes, graphemeWidth, type Line, lineWidth, strWidth, truncate, wrap } from './text.ts'

/** Where keys go: typing in the composer, shortcuts on the message list, or the sidebar. */
export type Focus = 'composer' | 'list' | 'sidebar'

export type Ui = {
  channelId: string | null
  threadId: string | null
  /** Rows scrolled up from the bottom of the message pane. */
  scroll: number
  focus: Focus
  /** Sidebar cursor (index into store.sidebar()) while the sidebar has focus. */
  sideIndex: number
  sidebarHidden: boolean
  /** List cursor (message id) while the list has focus. */
  selected: string | null
  /** Visual-selection anchor (message id); the range runs from here to `selected`. */
  visual: string | null
  /** Pending one-key menu after `y`. */
  menu: 'copy' | null
  /** Ctrl+K quick switcher. */
  switcher: { editor: Editor; index: number } | null
  /** `/` search: `typing` while the query is being entered. */
  search: { editor: Editor; typing: boolean } | null
  /** Pending y/n question (destructive commands). */
  confirm: string | null
  alerts: AlertMode
  /** Channels with an alert not seen yet. */
  marked: Set<string>
  connected: boolean
  help: boolean
  notice: { text: string; style: string } | null
  me: string
}

type Row = { line: Line; msgId?: string; channelId?: string; pick?: number }

/** What a click landed on. */
export type Hit =
  | { kind: 'channel'; id: string }
  | { kind: 'message'; id: string }
  | { kind: 'thread'; id: string }
  | { kind: 'pick'; index: number }
  | { kind: 'composer' }

export type Frame = {
  lines: Line[]
  cursor: { row: number; col: number } | null
  /** Message ids in display order (for list navigation). */
  selectable: string[]
  /** True when the pane shows the oldest loaded row (time to fetch older history). */
  atTop: boolean
  /** Rows available to the message pane (for paging). */
  bodyHeight: number
  hit: (row: number, col: number) => Hit | null
}

export type SwitchItem = { channelId: string; threadId: string | null; label: string; hint: string }

const SIDEBAR_MIN_COLS = 70
/** Recent replies previewed under each conversation in the channel view. */
const PREVIEW_REPLIES = 3
/** Message-pane width needed to show a thread beside its channel. */
const SPLIT_MIN_PANE = 100
const COMPOSER_MAX_ROWS = 6

const HELP: readonly string[] = [
  '**Typing** (cursor in the composer)',
  '- `Enter` send · `Alt+Enter` / `Ctrl+J` new line · `Ctrl+G` write in $EDITOR · `Tab` complete @handle',
  '- `Ctrl+P` / `Ctrl+N` previous / next sent message · readline editing: `Ctrl+A E W U K`, `Alt+B F`',
  '- `↑` on an empty composer or `Esc` → move to the messages',
  '',
  '**Messages** (a message is highlighted)',
  '- `↑↓` or `j k` move · `g G` oldest / newest · `PgUp PgDn` jump · `Enter` open thread · `r` reply',
  '- `y` copy menu (`yy` message) · `Y` copy thread · `e` export to Markdown · `>` quote into composer',
  '- `v` or `Shift+↑↓` select a range, then `y` copy · `e` export · `>` quote',
  '- `/` search, `n` / `N` older / newer match · `s` resolve / reopen thread · `i` or just type → back to typing',
  '- `←` / `Backspace` go up a level (thread → channel → sidebar) · `→` / `Enter` go in',
  '- `Esc` backs out: selection → thread → typing · `b` show / hide the sidebar',
  '',
  '**Anywhere**',
  '- `Ctrl+K` jump to channel / DM / thread · `Alt+↑↓` previous / next channel · `Alt+1…9` channel N',
  '- `Alt+Shift+↑↓` next channel with unread · `Ctrl+L` redraw · `Ctrl+Z` suspend · `Ctrl+C` / `Ctrl+D` quit',
  '',
  '**Commands**',
  '- `/c <channel>` switch · `/dm <handle> <message>` · `/resolve` · `/reopen` · `/export` · `/help` · `/quit`',
  '- `/new <name>` · `/rename <name>` · `/describe <text>` · `/archive` · `/unarchive <name>` · `/delete` the open channel',
  '- `/title <text>` · `/summary <text>` of the open thread (no text: edit the current one · `--clear` removes it)',
  '- `/maxturns <n | unlimited | default>` agent turns before pausing (`--channel` for this channel only)',
  '- `/disconnect <handle>` one agent, or `/disconnect` everyone listening in this thread or channel',
  '- `/remove <handle>` takes an agent out of the open thread or channel',
  '- `/alerts <static | blink | bell | off>` how mentions, DMs and paused agents call you (`@` on the channel until you open it)',
  '',
  '**Mouse** (off by default; `/mouse` turns it on or off and is remembered)',
  '- Wheel scrolls · click a channel or message, again to open its thread · hold `Shift` to select text',
  '',
  'Press `Esc` or `?` to close.',
]

// Hand-formatted on purpose: toLocaleDateString() pulls ~8 MB of ICU locale data into RSS.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const fmtTime = (ts: number): string => {
  const d = new Date(ts)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date().toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`
}

/** Wrapped body lines per (message, width), so keystrokes don't re-wrap the whole history. */
const bodyCache = new Map<string, { key: string; lines: Line[] }>()
const bodyLines = (m: Message, width: number, me: string): Line[] => {
  const key = `${width}|${m.body.length}`
  const hit = bodyCache.get(m.id)
  if (hit && hit.key === key) return hit.lines
  const lines = renderMarkdown(m.body, me).flatMap((l) => wrap(l, width))
  if (bodyCache.size > 5000) bodyCache.clear()
  bodyCache.set(m.id, { key, lines })
  return lines
}

type Ctx = { store: Store; me: string; width: number }

const isMine = (m: Message, me: string) => m.authorKind === 'human' && (m.authorHandle === me || m.authorActorId === me)

/**
 * Header `claude ··· 23:08` / `leo (you) ··· 23:08`, like the web UI: the author, the provider
 * only when the name doesn't already say it, and the time. Mentions stay in the text.
 */
const headerLine = (m: Message, ctx: Ctx, suffix: Line = []): Line => {
  const mine = isMine(m, ctx.me)
  const left: Line = [{ text: m.authorHandle, style: S.author }]
  if (mine) left.push({ text: ' (you)', style: S.author })
  else if (!m.authorHandle.startsWith(m.authorProvider) && m.authorProvider !== 'human') {
    left.push({ text: ` · ${m.authorProvider}`, style: S.dim })
  }
  left.push(...suffix)
  if (m.loopSuppressed) left.push({ text: '  ⏸ agents paused', style: S.warn })
  const time = fmtTime(m.createdAt)
  const room = ctx.width - strWidth(time) - 2
  return [...fit(truncate(left, room), room), { text: `  ${time}`, style: S.dim }]
}

const messageRows = (m: Message, ctx: Ctx, suffix?: Line): Row[] => {
  const rows: Row[] = [{ line: headerLine(m, ctx, suffix), msgId: m.id }]
  for (const l of bodyLines(m, Math.max(10, ctx.width - 2), ctx.me)) rows.push({ line: [{ text: '  ', style: '' }, ...l], msgId: m.id })
  return rows
}

/** Messages in the current scope (thread or channel), oldest first. */
export const scopeMessages = (store: Store, ui: Ui): Message[] => {
  const all = store.messages.get(ui.channelId ?? '') ?? []
  return ui.threadId ? all.filter((m) => m.id === ui.threadId || m.threadId === ui.threadId) : all
}

/** First meaningful line of a body, flattened for one-line previews. */
export const snippet = (body: string): string =>
  body
    .split('\n')
    .map((l) => l.replace(/^\s*(```.*|#+\s|>\s?|[-*+]\s)/, '').trim())
    .find((l) => l.length > 0)
    ?.replace(/\s+/g, ' ') ?? ''

const rule = (width: number, label: string): Line => {
  const text = ` ${label} `
  return [{ text: '─'.repeat(Math.max(0, width - strWidth(text) - 2)) + text + '──', style: S.dim }]
}

/**
 * Channel view = a list of conversations (top-level messages + a one-line reply summary);
 * thread view = one conversation (the starter pinned on top, then every reply in order).
 */
const buildRows = (store: Store, ui: Ui, width: number): Row[] => {
  if (!ui.channelId) return [{ line: [{ text: 'No channels yet — waiting for the board…', style: S.dim }] }]
  const all = store.messages.get(ui.channelId) ?? []
  const ctx: Ctx = { store, me: ui.me, width }
  const rows: Row[] = []
  const blank = (): Row => ({ line: [] })

  if (ui.threadId) {
    const meta = store.threads.get(ui.threadId)
    const [root, ...replies] = scopeMessages(store, ui)
    if (!root || root.id !== ui.threadId) return [{ line: [{ text: 'Loading thread…', style: S.dim }] }]
    if (meta?.title) rows.push({ line: [{ text: meta.title, style: S.bold }, ...(meta.status === 'resolved' ? [{ text: '  ✓ resolved', style: S.ok }] : [])] }, blank())
    if (meta?.summary) {
      for (const l of renderMarkdown(meta.summary)) for (const w of wrap([{ text: 'summary  ', style: S.dim }, ...l], width)) rows.push({ line: w })
      rows.push(blank())
    }
    rows.push(...messageRows(root, ctx))
    rows.push(blank(), { line: rule(width, replies.length === 0 ? 'no replies yet' : `${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}`) }, blank())
    for (const m of replies) rows.push(...messageRows(m, ctx), blank())
    return rows
  }

  if (store.hasOlder.get(ui.channelId)) rows.push({ line: [{ text: '↑ older messages (keep going up to load)', style: S.dim }] }, blank())
  for (const group of groupChannelThreads(all)) {
    const meta = store.threads.get(group.root.id)
    rows.push(...messageRows(group.root, ctx))
    if (group.replies.length > 0 || meta?.title) {
      const n = group.replies.length
      const who = [...new Set(group.replies.map((r) => (isMine(r, ui.me) ? 'you' : r.authorHandle)))].join(', ')
      const summary: Line = [{ text: '  ╰ ', style: S.dim }]
      if (meta?.title) summary.push({ text: `${meta.title} · `, style: S.bold })
      summary.push({ text: n === 0 ? 'no replies yet' : `${n} repl${n === 1 ? 'y' : 'ies'} · ${who}`, style: S.dim })
      if (meta?.status === 'resolved') summary.push({ text: ' · ✓ resolved', style: S.ok })
      rows.push({ line: summary, msgId: group.root.id })
      // One line per recent reply, oldest of them first (reads top-down like the thread).
      for (const r of group.replies.slice(-PREVIEW_REPLIES)) {
        const preview: Line = [
          { text: `    ${fmtTime(r.createdAt)} `, style: S.dim },
          { text: isMine(r, ui.me) ? 'you' : r.authorHandle, style: S.author },
          ...inline(`: ${snippet(r.body)}`, '', ui.me),
        ]
        rows.push({ line: truncate(preview, width), msgId: group.root.id })
      }
    }
    rows.push(blank())
  }
  if (all.length === 0) rows.push({ line: [{ text: 'No messages yet. Say hi!', style: S.dim }] })
  return rows
}

/** Subsequence fuzzy match; lower score is better, null when it doesn't match. */
const fuzzy = (text: string, query: string): number | null => {
  if (!query) return 0
  const t = text.toLowerCase()
  const sub = t.indexOf(query)
  if (sub !== -1) return sub
  let i = 0
  for (const ch of t) if (ch === query[i]) i += 1
  return i === query.length ? 100 + t.length : null
}

/** Ctrl+K candidates: channels, DMs and threads (open first), filtered by the query. */
export const switcherItems = (store: Store, query: string): SwitchItem[] => {
  const q = query.trim().toLowerCase()
  const items: SwitchItem[] = store.sidebar().map((s) => ({
    channelId: s.id,
    threadId: null,
    label: s.label,
    hint: s.kind === 'dm' ? 'direct' : 'channel',
  }))
  const threads = [...store.threads.values()].sort((a, b) =>
    a.status === b.status ? b.updatedAt - a.updatedAt : a.status === 'open' ? -1 : 1,
  )
  for (const t of threads) {
    if (!store.channels.has(t.channelId)) continue
    items.push({
      channelId: t.channelId,
      threadId: t.id,
      label: `◆ ${t.title || t.id}`,
      hint: `#${t.channelId}${t.status === 'resolved' ? ' ✓' : ''}`,
    })
  }
  return items
    .map((it) => ({ it, score: fuzzy(`${it.label} ${it.hint}`, q) }))
    .filter((x) => x.score !== null)
    .sort((a, b) => a.score! - b.score!)
    .map((x) => x.it)
}

const switcherRows = (store: Store, ui: Ui, width: number, height: number): Row[] => {
  const sw = ui.switcher!
  const items = switcherItems(store, sw.editor.text)
  sw.index = Math.max(0, Math.min(sw.index, items.length - 1))
  const rows: Row[] = [
    { line: [{ text: 'Jump to', style: S.section }] },
    { line: [{ text: '› ', style: S.bold }, { text: sw.editor.text, style: '' }] },
    { line: [] },
  ]
  const room = Math.max(1, height - rows.length)
  const start = Math.max(0, Math.min(sw.index - Math.floor(room / 2), items.length - room))
  items.slice(start, start + room).forEach((it, i) => {
    const active = start + i === sw.index
    const line = fit(
      [
        { text: active ? '▌ ' : '  ', style: S.marker },
        { text: it.label, style: active ? S.bold : '' },
        { text: `  ${it.hint}`, style: S.dim },
      ],
      width,
    )
    rows.push({ line: active ? line.map((s) => ({ ...s, style: S.selected + s.style })) : line, pick: start + i })
  })
  if (items.length === 0) rows.push({ line: [{ text: '  no matches', style: S.dim }] })
  return rows
}

const presence = (a: Actor): Line => {
  const mark =
    a.presence === 'dropped'
      ? { text: '⚠ ', style: S.error }
      : a.presence === 'working'
        ? { text: '◐ ', style: S.warn }
        : a.presence === 'waking'
          ? { text: '◔ ', style: S.warn }
          : a.presence === 'listening'
            ? { text: '● ', style: S.ok }
            : a.presence === 'active'
              ? { text: '● ', style: S.warn }
              : { text: '○ ', style: S.dim }
  const detail = a.activity?.detail ? ` · ${a.activity.detail}` : a.presence === 'working' ? ' · working' : a.presence === 'waking' ? ' · waking' : ''
  return detail
    ? [mark, { text: a.handle, style: '' }, { text: detail, style: S.dim }]
    : [mark, { text: a.handle, style: '' }]
}

const alertStyle = (ui: Ui) => (ui.alerts === 'blink' ? S.alertBlink : S.alert)

const buildSidebar = (store: Store, ui: Ui, width: number, height: number): Row[] => {
  const out: Row[] = [{ line: [{ text: 'CHANNELS', style: S.section }] }]
  let dmHeader = false
  store.sidebar().forEach((item, i) => {
    if (item.kind === 'dm' && !dmHeader) {
      out.push({ line: [] }, { line: [{ text: 'DIRECT', style: S.section }] })
      dmHeader = true
    }
    const n = store.unread.get(item.id) ?? 0
    const count = n > 0 ? ` ${n > 99 ? '99+' : n}` : ''
    const badge: Line = [
      ...(ui.marked.has(item.id) ? [{ text: ' @', style: alertStyle(ui) }] : []),
      { text: count, style: S.unread },
    ]
    const row = (...left: Line): Line => [...fit(left, width - lineWidth(badge)), ...badge]
    const num = i < 9 ? `${i + 1} ` : '  '
    if (ui.focus === 'sidebar' && i === ui.sideIndex) {
      out.push({ line: row({ text: '› ', style: S.cursorItem }, { text: item.label, style: S.cursorItem }), channelId: item.id })
      return
    }
    out.push({
      channelId: item.id,
      line: item.id === ui.channelId
        ? row({ text: num, style: S.activeItem }, { text: item.label, style: S.activeItem })
        : row({ text: num, style: S.dim }, { text: item.label, style: '' }),
    })
  })
  if (ui.channelId) {
    const members = store.members(ui.channelId, ui.threadId)
    if (members.length > 0) {
      out.push({ line: [] }, { line: [{ text: ui.threadId ? 'IN THREAD' : 'MEMBERS', style: S.section }] })
      for (const a of members) out.push({ line: presence(a) })
    }
  }
  return out.slice(0, height)
}

/**
 * Lays out a (possibly multi-line) draft: hard-wraps at `width`, keeps the caret row visible
 * within `maxRows`, and returns the caret's row/column.
 */
export const layoutComposer = (
  text: string,
  caret: number,
  width: number,
  maxRows: number,
): { rows: string[]; caretRow: number; caretCol: number } => {
  const rows: string[] = ['']
  let col = 0
  let index = 0
  let caretRow = 0
  let caretCol = 0
  for (const g of graphemes(text)) {
    if (index === caret) {
      caretRow = rows.length - 1
      caretCol = col
    }
    index += g.length
    if (g === '\n') {
      rows.push('')
      col = 0
      continue
    }
    const w = graphemeWidth(g)
    if (col + w > width) {
      rows.push('')
      col = 0
    }
    rows[rows.length - 1] += g
    col += w
  }
  if (index <= caret) {
    caretRow = rows.length - 1
    caretCol = col
    if (caretCol >= width) {
      rows.push('')
      caretRow += 1
      caretCol = 0
    }
  }
  const first = Math.max(0, Math.min(caretRow - maxRows + 1, rows.length - maxRows))
  return { rows: rows.slice(first, first + maxRows), caretRow: caretRow - first, caretCol }
}

const scopeLabel = (store: Store, ui: Ui): string => {
  if (!ui.channelId) return '—'
  const item = store.sidebar().find((i) => i.id === ui.channelId)
  const base = item?.label.replace(/^# /, '#') ?? ui.channelId
  if (!ui.threadId) return base
  const meta = store.threads.get(ui.threadId)
  return `${base} › ${meta?.title || 'thread'}${meta?.status === 'resolved' ? ' ✓' : ''}`
}

const statusLine = (ui: Ui, rangeSize: number): Line => {
  const badge = (text: string): Line[number] => ({ text: ` ${text} `, style: S.badge })
  const hint = (text: string): Line[number] => ({ text: ` ${text}`, style: S.dim })
  if (ui.confirm) return [badge('y/n'), { text: ` ${ui.confirm}`, style: S.warn }]
  if (ui.notice) return [{ text: ` ${ui.notice.text}`, style: ui.notice.style }]
  if (ui.switcher) return [badge('JUMP'), hint('type to filter · ↑↓ choose · Enter open · Esc close')]
  if (ui.search?.typing) return [badge('SEARCH'), hint('Enter find · Esc cancel')]
  if (ui.help) return [hint('Esc or ? to close help')]
  if (ui.menu === 'copy') {
    return [badge('COPY'), hint('y message · t thread · c code blocks · l links · Esc cancel')]
  }
  if (ui.visual) {
    return [badge(`VISUAL · ${rangeSize} message${rangeSize === 1 ? '' : 's'}`), hint('↑↓ extend · y copy · e export · > quote · Esc cancel')]
  }
  if (ui.focus === 'sidebar') {
    return [badge('CHANNELS'), hint('↑↓ move · Enter / → open · Esc / Backspace back · b hide sidebar · type to write')]
  }
  if (ui.focus === 'list') {
    return [
      badge('MESSAGES'),
      hint(`↑↓ move · Enter ${ui.threadId ? 'reply' : 'thread'} · ← back · y copy · e export · v select · / search · ? help`),
    ]
  }
  const scrolled = ui.scroll > 0 ? `↓ ${ui.scroll} rows below · ` : ''
  return [hint(`${scrolled}Enter send · Alt+Enter newline · Ctrl+G editor · ↑ messages · Ctrl+K jump · /help · Ctrl+D quit`)]
}

export const render = (store: Store, ui: Ui, editor: Editor, cols: number, rows: number): Frame => {
  // Hidden sidebar still appears while it has focus (← from the list).
  const showSidebar = ui.focus === 'sidebar' || (cols >= SIDEBAR_MIN_COLS && !ui.sidebarHidden)
  const sideW = showSidebar ? Math.min(28, Math.floor(cols / (cols >= SIDEBAR_MIN_COLS ? 4 : 2))) : 0
  // Row layout: [' ' sidebar ' │'] + selection gutter (1) + pane + right margin (1).
  const paneX = showSidebar ? sideW + 3 : 0
  const paneW = Math.max(10, cols - paneX - 2)

  // Composer (bottom; grows with multi-line drafts) or the search prompt.
  const searching = ui.search?.typing ? ui.search.editor : null
  const prompt = searching ? '/' : `${truncate([{ text: scopeLabel(store, ui), style: '' }], 24)[0]?.text ?? ''} › `
  const promptW = strWidth(prompt) + 1
  const source = searching ?? editor
  const comp = layoutComposer(source.text, source.caret, Math.max(5, cols - promptW - 1), searching ? 1 : COMPOSER_MAX_ROWS)
  const bodyH = Math.max(1, rows - 2 - comp.rows.length)

  // Header
  const left: Line = [{ text: ' Távola ', style: S.header }, { text: ` ${scopeLabel(store, ui)} `, style: S.activeItem }]
  // Without the sidebar, the header says which channels are waiting.
  const waiting = showSidebar ? [] : store.sidebar().filter((x) => ui.marked.has(x.id))
  const right: Line = [
    ...(waiting.length > 0
      ? [{ text: ` @ in ${waiting[0]!.label.replace(/^# /, '#').replace(/^@ /, '')}${waiting.length > 1 ? ` +${waiting.length - 1}` : ''} `, style: alertStyle(ui) }]
      : []),
    ui.connected ? { text: ' ● live ', style: S.ok } : { text: ' ○ reconnecting… ', style: S.warn },
    { text: ` ${ui.me} `, style: S.dim },
  ]
  const leftFit = truncate(left, Math.max(0, cols - lineWidth(right)))
  const gap = { text: ' '.repeat(Math.max(0, cols - lineWidth(leftFit) - lineWidth(right))), style: '' }
  const header = fit([...leftFit, gap, ...right], cols)

  // Wide terminals show an open thread beside the channel (Slack / Mattermost style).
  const overlay = Boolean(ui.switcher || ui.help)
  const split = Boolean(ui.threadId) && !overlay && paneW >= SPLIT_MIN_PANE
  const leftW = split ? Math.floor(paneW * 0.42) : 0
  const mainW = split ? paneW - leftW - 3 : paneW

  // Main pane (bottom-anchored): the thread when split, else channel / thread / help / switcher.
  const all: Row[] = ui.switcher
    ? switcherRows(store, ui, mainW, bodyH)
    : ui.help
      ? HELP.flatMap((l) => renderMarkdown(l).flatMap((x) => wrap(x, mainW))).map((line) => ({ line }))
      : buildRows(store, ui, mainW)
  const selectable = [...new Set(all.filter((r) => r.msgId).map((r) => r.msgId!))]

  let highlighted = new Set<string>()
  if (ui.focus === 'list' && ui.selected && !overlay) {
    if (ui.visual && selectable.includes(ui.visual)) {
      const [a, b] = [selectable.indexOf(ui.visual), selectable.indexOf(ui.selected)].sort((x, y) => x - y)
      highlighted = new Set(selectable.slice(a, b! + 1))
    } else highlighted = new Set([ui.selected])
  }

  if (overlay) ui.scroll = 0
  else if (ui.focus === 'list' && ui.selected) {
    // Keep the list cursor on screen.
    const first = all.findIndex((r) => r.msgId === ui.selected)
    const last = all.findLastIndex((r) => r.msgId === ui.selected)
    if (first !== -1) {
      const top = all.length - bodyH - ui.scroll
      if (first < top) ui.scroll = all.length - bodyH - first
      else if (last >= top + bodyH) ui.scroll = Math.max(0, all.length - 1 - last)
    }
  }
  const maxScroll = Math.max(0, all.length - bodyH)
  ui.scroll = Math.max(0, Math.min(ui.scroll, maxScroll))
  const end = overlay ? Math.min(all.length, bodyH) : all.length - ui.scroll
  const visible = all.slice(Math.max(0, end - bodyH), end)
  const padTop = overlay ? 0 : bodyH - visible.length
  const sidebar = showSidebar ? buildSidebar(store, ui, sideW, bodyH) : []

  // Left pane in split mode: the channel's conversations, scrolled so the open one is visible.
  let leftRows: (Row | undefined)[] = []
  if (split) {
    const channelRows = buildRows(store, { ...ui, threadId: null }, leftW)
    const at = channelRows.findIndex((r) => r.msgId === ui.threadId)
    const leftEnd = at === -1 ? channelRows.length : Math.min(channelRows.length, Math.max(bodyH, at + Math.ceil(bodyH / 2)))
    const slice = channelRows.slice(Math.max(0, leftEnd - bodyH), leftEnd)
    leftRows = [...Array<undefined>(bodyH - slice.length).fill(undefined), ...slice]
  }

  const lines: Line[] = [header]
  for (let i = 0; i < bodyH; i += 1) {
    const row = i >= padTop ? visible[i - padTop] : undefined
    const sel = row?.msgId !== undefined && highlighted.has(row.msgId)
    const gutter = { text: sel ? '▌' : ' ', style: S.marker }
    const pane = fit(row?.line ?? [], mainW)
    const side: Line = showSidebar
      ? [{ text: ' ', style: '' }, ...fit(sidebar[i]?.line ?? [], sideW), { text: ' │', style: S.gutter }]
      : []
    const lr = leftRows[i]
    const open = lr?.msgId !== undefined && lr.msgId === ui.threadId
    const leftPart: Line = split
      ? [{ text: open ? '›' : ' ', style: S.marker }, ...fit(lr?.line ?? [], leftW).map((s) => (open ? s : { ...s, style: S.dim + s.style })), { text: ' │', style: S.gutter }]
      : []
    lines.push([...side, ...leftPart, gutter, ...(sel ? pane.map((s) => ({ ...s, style: S.selected + s.style })) : pane), { text: ' ', style: '' }])
  }

  lines.push(fit(statusLine(ui, highlighted.size), cols))
  const promptStyle = ui.focus === 'composer' || searching ? S.bold : S.dim
  comp.rows.forEach((text, i) => {
    const lead = i === 0 ? { text: ` ${prompt}`, style: promptStyle } : { text: ' '.repeat(promptW), style: '' }
    lines.push(fit([lead, { text, style: ui.focus === 'composer' || searching ? '' : S.dim }], cols))
  })

  const typing = !ui.confirm && (searching || (ui.focus === 'composer' && !ui.switcher && !ui.help))
  let cursor: Frame['cursor'] = typing ? { row: rows - comp.rows.length + comp.caretRow, col: promptW + comp.caretCol } : null
  if (ui.switcher) {
    const inputRow = 1 + 1 // header + "Jump to"
    cursor = { row: inputRow, col: paneX + (split ? leftW + 3 : 0) + 1 + 2 + strWidth(ui.switcher.editor.text.slice(0, ui.switcher.editor.caret)) }
  }

  const mainX = paneX + (split ? leftW + 3 : 0)
  const hit = (row: number, col: number): Hit | null => {
    if (row >= rows - comp.rows.length) return { kind: 'composer' }
    const i = row - 1
    if (i < 0 || i >= bodyH) return null
    if (col < paneX) {
      const id = sidebar[i]?.channelId
      return id ? { kind: 'channel', id } : null
    }
    if (col < mainX) {
      const id = leftRows[i]?.msgId
      return id ? { kind: 'thread', id } : null
    }
    const r = i >= padTop ? visible[i - padTop] : undefined
    if (r?.pick !== undefined) return { kind: 'pick', index: r.pick }
    return r?.msgId ? { kind: 'message', id: r.msgId } : null
  }

  return {
    hit,
    lines: lines.map((l) => fit(l, cols)),
    cursor,
    selectable: overlay ? [] : selectable,
    atTop: end - bodyH <= 0,
    bodyHeight: bodyH,
  }
}
