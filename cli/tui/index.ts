import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { exportFilename } from '../../shared/export.ts'
import { normalizeHandle } from '../../shared/protocol.ts'
import type { Message } from '../../shared/types.ts'
import { createAdmin } from './admin.ts'
import { ALERT_MODES, alertText, parseAlertMode } from './alerts.ts'
import { ApiError, createClient } from './client.ts'
import { copyToClipboard } from './clipboard.ts'
import { channelMarkdown, channelRef, codeBlocks, links, messagesMarkdown, quote, threadMarkdown } from './content.ts'
import { createEditor, type Editor } from './editor.ts'
import type { MouseEvent } from './input.ts'
import { loadPrefs, loadReadSeqs, readStatePath, savePrefs, saveReadSeqs } from './readstate.ts'
import { createStore } from './store.ts'
import { S } from './style.ts'
import { createTerminal, type Key } from './term.ts'
import { type Frame, render, scopeMessages, snippet, switcherItems, type Ui } from './view.ts'

const PAGE = 200
const HISTORY_MAX = 100
const WHEEL_ROWS = 3

const USAGE = `Usage: tavola tui [--handle <name>] [--channel <slug>] [--no-sidebar] [--mouse] [--url <http://127.0.0.1:4788>]

Full-screen terminal client for the local Távola board. Posts as a human.
Inside: /help (or ? on the message list) for keys, Ctrl+C / Ctrl+D to quit.
`

const parseFlags = (argv: readonly string[]): Record<string, string | true> => {
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!token.startsWith('--')) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[token.slice(2)] = next
      i += 1
    } else flags[token.slice(2)] = true
  }
  return flags
}

const str = (v: string | true | undefined) => (typeof v === 'string' ? v : undefined)
const printable = (s: string | undefined, key: Key): s is string => Boolean(s) && !key.ctrl && !key.meta && s! >= ' '

/** Shared readline-style editing for every text input (composer, search, switcher). */
const editKey = (editor: Editor, s: string | undefined, key: Key): boolean => {
  const name = key.name
  if ((name === 'backspace' && key.meta) || (key.ctrl && name === 'w')) editor.killWordBack()
  else if (name === 'backspace') editor.backspace()
  else if (name === 'delete' || (key.ctrl && name === 'd')) editor.del()
  else if ((name === 'left' && (key.ctrl || key.meta)) || (key.meta && name === 'b')) editor.wordLeft()
  else if ((name === 'right' && (key.ctrl || key.meta)) || (key.meta && name === 'f')) editor.wordRight()
  else if (name === 'left' || (key.ctrl && name === 'b')) editor.left()
  else if (name === 'right' || (key.ctrl && name === 'f')) editor.right()
  else if (name === 'home' || (key.ctrl && name === 'a')) editor.home()
  else if (name === 'end' || (key.ctrl && name === 'e')) editor.end()
  else if (key.ctrl && name === 'u') editor.killToStart()
  else if (key.ctrl && name === 'k') editor.killToEnd()
  else if (printable(s, key)) editor.insert(s)
  else return false
  return true
}

/** Entry point for `tavola tui [flags]`. Resolves when the user quits. */
export const run = async (argv: readonly string[]): Promise<void> => {
  const flags = parseFlags(argv)
  if (flags.help || flags.h) {
    process.stdout.write(USAGE)
    return
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('`tavola tui` needs an interactive terminal.')

  const baseUrl =
    str(flags.url) ?? process.env.TAVOLA_URL ?? `http://127.0.0.1:${process.env.TAVOLA_PORT ?? '4788'}`
  const identity = { handle: 'human' }
  const client = createClient(baseUrl, identity)

  const info = await client.info().catch(() => {
    throw new Error(`Cannot reach Távola at ${baseUrl}. Start it with \`tavola start\` (or set TAVOLA_URL).`)
  })
  const rawHandle = str(flags.handle) ?? process.env.TAVOLA_HANDLE
  identity.handle = (rawHandle ? normalizeHandle(rawHandle) : null) ?? info.defaultHandle

  const store = createStore(identity.handle)
  store.loadSnapshot(await client.snapshot())

  const statePath = readStatePath()
  const profile = `${baseUrl.replace(/\/$/, '')}|${identity.handle}`
  store.restoreRead(loadReadSeqs(statePath, profile, store.latestSeq))
  const saveRead = () => saveReadSeqs(statePath, profile, store.read, store.latestSeq)

  const prefs = loadPrefs(statePath)

  const ui: Ui = {
    channelId: null,
    threadId: null,
    scroll: 0,
    focus: 'composer',
    sideIndex: 0,
    sidebarHidden: Boolean(flags['no-sidebar']) || prefs.sidebar === false,
    selected: null,
    visual: null,
    menu: null,
    switcher: null,
    search: null,
    confirm: null,
    alerts: parseAlertMode(prefs.alerts) ?? 'static',
    marked: new Set(),
    connected: false,
    help: false,
    notice: null,
    me: identity.handle,
  }
  const editor = createEditor()
  const term = createTerminal()
  term.setMouse(Boolean(flags.mouse) || prefs.mouse === true)
  const history: string[] = []
  let hist: { index: number; draft: string } | null = null
  let lastSearch = ''
  let frame: Frame | null = null
  let pasting = false
  let ctrlX = false
  let loadingOlder = false
  let drawQueued = false
  let onConfirm: (() => Promise<void>) | null = null

  // ── Rendering ────────────────────────────────────────────────────────────────
  const draw = () => {
    frame = render(store, ui, editor, term.cols, term.rows)
    term.draw(frame.lines, frame.cursor)
  }
  /** Coalesces bursts of events/keys into one redraw per tick. */
  const schedule = () => {
    if (drawQueued) return
    drawQueued = true
    setImmediate(() => {
      drawQueued = false
      draw()
    })
  }
  const notify = (text: string, style: string = S.error) => {
    ui.notice = { text, style }
    schedule()
  }
  const fail = (err: unknown) =>
    notify(err instanceof ApiError && err.code ? `${err.message} (${err.code})` : err instanceof Error ? err.message : String(err))

  // ── Navigation ───────────────────────────────────────────────────────────────
  const loadChannel = async (channelId: string) => {
    const page = await client.messages({ channel: channelId, limit: PAGE })
    store.loadPage(channelId, page.messages, PAGE)
    schedule()
  }

  /** Counts messages that arrived while the TUI was closed or disconnected. */
  const syncUnread = async () => {
    await Promise.all(
      store.behind().filter((c) => c.id !== ui.channelId).map(async ({ id, after }) => {
        const { messages } = await client.messages({ channel: id, after, limit: 500 })
        store.addUnread(messages)
        const calls = messages.some((m) => alertText(m, store.channels.get(id), identity.handle))
        if (calls && ui.alerts !== 'off' && id !== ui.channelId) ui.marked.add(id)
      }),
    )
    schedule()
  }

  const toComposer = () => {
    ui.focus = 'composer'
    ui.selected = null
    ui.visual = null
    ui.menu = null
  }

  /** Moves focus to the message list, on the newest message (or `messageId`). */
  const toList = (messageId?: string) => {
    const ids = frame?.selectable ?? []
    const target = messageId ?? ids[ids.length - 1]
    if (!target) return toComposer()
    ui.focus = 'list'
    ui.selected = target
  }

  const toggleSidebar = () => {
    ui.sidebarHidden = !ui.sidebarHidden
    savePrefs(statePath, { sidebar: !ui.sidebarHidden })
  }

  const toSidebar = () => {
    const i = store.sidebar().findIndex((x) => x.id === ui.channelId)
    ui.focus = 'sidebar'
    ui.sideIndex = Math.max(0, i)
    ui.visual = null
    ui.menu = null
  }

  const openChannel = (channelId: string, focus: 'composer' | 'list' = 'composer') => {
    ui.channelId = channelId
    ui.threadId = null
    ui.scroll = 0
    ui.search = null
    toComposer()
    store.markRead(channelId)
    ui.marked.delete(channelId)
    saveRead()
    const focusNewest = () => {
      const newest = store.messages.get(channelId)?.at(-1)?.id
      if (focus !== 'list' || !newest || ui.channelId !== channelId) return
      ui.focus = 'list'
      ui.selected = newest
    }
    if (store.messages.has(channelId)) focusNewest()
    else loadChannel(channelId).then(focusNewest).catch(fail)
    schedule()
  }

  const openThread = (threadId: string, focus: 'composer' | 'list') => {
    if (!ui.channelId) return
    const channelId = ui.channelId
    ui.threadId = threadId
    ui.scroll = 0
    toComposer()
    if (focus === 'list') {
      ui.focus = 'list'
      ui.selected = threadId
    }
    client
      .messages({ thread: threadId, limit: 500 })
      .then((page) => {
        store.addMessages(channelId, page.messages)
        schedule()
      })
      .catch(fail)
    schedule()
  }

  const leaveThread = () => {
    const root = ui.threadId
    ui.threadId = null
    ui.scroll = 0
    ui.visual = null
    if (ui.focus === 'list' && root) ui.selected = root
  }

  const cycleChannel = (delta: number, onlyUnread = false) => {
    const items = store.sidebar()
    if (items.length === 0) return
    const start = Math.max(0, items.findIndex((x) => x.id === ui.channelId))
    for (let step = 1; step <= items.length; step += 1) {
      const item = items[(start + delta * step + items.length * step) % items.length]!
      if (!onlyUnread || (store.unread.get(item.id) ?? 0) > 0) return openChannel(item.id)
    }
    if (onlyUnread) notify('No unread channels.', S.dim)
  }

  /** Falls back to #general (or the first channel) when the open one is deleted or archived. */
  const goHome = () => {
    const items = store.sidebar()
    const home = items.find((x) => x.id === 'general') ?? items[0]
    if (home) openChannel(home.id)
    else ui.channelId = null
  }

  const loadOlder = () => {
    const channelId = ui.channelId
    if (!channelId || ui.threadId || loadingOlder || !store.hasOlder.get(channelId)) return
    const first = store.messages.get(channelId)?.[0]
    if (!first) return
    loadingOlder = true
    client
      .messages({ channel: channelId, before: first.seq, limit: PAGE })
      .then((page) => {
        store.loadPage(channelId, page.messages, PAGE)
        schedule()
      })
      .catch(fail)
      .finally(() => {
        loadingOlder = false
      })
  }

  const findMessage = (id: string | null): Message | undefined =>
    id ? store.messages.get(ui.channelId ?? '')?.find((m) => m.id === id) : undefined

  /** Messages in the visual range (display order), or just the selected one. */
  const selection = (): Message[] => {
    const ids = frame?.selectable ?? []
    if (!ui.selected) return []
    let chosen = [ui.selected]
    if (ui.visual && ids.includes(ui.visual)) {
      const [a, b] = [ids.indexOf(ui.visual), ids.indexOf(ui.selected)].sort((x, y) => x - y)
      chosen = ids.slice(a, b! + 1)
    }
    return chosen.map(findMessage).filter((m): m is Message => Boolean(m))
  }

  // ── Copy / export / quote ─────────────────────────────────────────────────────
  const copy = (text: string, what: string) => {
    if (!text.trim()) return notify(`Nothing to copy (${what}).`, S.warn)
    copyToClipboard(text)
    notify(`Copied ${what} (${text.length.toLocaleString('en')} chars).`, S.ok)
  }

  const threadOf = (m: Message | undefined) => (ui.threadId ?? m?.threadId ?? m?.id) || null

  const fetchThread = async (threadId: string) => (await client.messages({ thread: threadId, limit: 500 })).messages

  /** Full channel history (pages backwards through the API). */
  const fetchChannel = async (channelId: string): Promise<Message[]> => {
    let all: Message[] = []
    let before: number | undefined
    for (;;) {
      const page = await client.messages({ channel: channelId, before, limit: 500 })
      all = [...page.messages, ...all]
      if (page.messages.length < 500 || !page.messages[0]) return all
      before = page.messages[0].seq
    }
  }

  const copyThread = async () => {
    const threadId = threadOf(findMessage(ui.selected))
    if (!threadId || !ui.channelId) return
    const md = threadMarkdown(channelRef(store.channels, ui.channelId), threadId, store.threads.get(threadId), await fetchThread(threadId))
    copy(md, 'thread')
  }

  const exportFile = (name: string, content: string) => {
    const path = join(process.cwd(), name)
    writeFileSync(path, content, 'utf8')
    notify(`Exported to ./${relative(process.cwd(), path)}`, S.ok)
  }

  /** Exports the visual range, else the open thread, else the whole channel. */
  const exportScope = async () => {
    if (!ui.channelId) return
    const ch = channelRef(store.channels, ui.channelId)
    if (ui.visual) {
      const msgs = selection()
      return exportFile(exportFilename(ch, ui.threadId).replace(/\.md$/, '-selection.md'), channelMarkdown(ch, [...store.threads.values()], msgs))
    }
    if (ui.threadId) {
      return exportFile(exportFilename(ch, ui.threadId), threadMarkdown(ch, ui.threadId, store.threads.get(ui.threadId), await fetchThread(ui.threadId)))
    }
    notify('Exporting channel…', S.dim)
    exportFile(exportFilename(ch), channelMarkdown(ch, [...store.threads.values()], await fetchChannel(ui.channelId)))
  }

  const quoteSelection = () => {
    const msgs = selection()
    if (msgs.length === 0) return
    const text = editor.text ? `${editor.text.replace(/\n*$/, '\n\n')}${quote(msgs)}` : quote(msgs)
    editor.setText(text)
    toComposer()
  }

  const toggleResolved = async () => {
    const threadId = threadOf(findMessage(ui.selected))
    if (!threadId) return
    const status = store.threads.get(threadId)?.status === 'resolved' ? 'open' : 'resolved'
    const res = await client.updateThread({ threadId, status })
    store.apply({ type: 'thread.updated', thread: res.thread }, ui.channelId)
    const n = res.disconnectedActorIds.length
    notify(status === 'resolved' ? `Thread resolved${n ? ` · ${n} agent(s) released` : ''}.` : 'Thread reopened.', S.ok)
  }

  // ── Search ───────────────────────────────────────────────────────────────────
  /** dir -1 = older (n), +1 = newer (N), from the list cursor. */
  const searchStep = (dir: -1 | 1) => {
    const q = lastSearch.toLowerCase()
    if (!q) return
    const ids = frame?.selectable ?? []
    const byId = new Map(scopeMessages(store, ui).map((m) => [m.id, m]))
    let i = ui.selected ? ids.indexOf(ui.selected) : ids.length
    for (let n = 0; n < ids.length; n += 1) {
      i = (i + dir + ids.length) % ids.length
      const m = byId.get(ids[i]!)
      if (m && (m.body.toLowerCase().includes(q) || m.authorHandle.includes(q))) {
        ui.focus = 'list'
        ui.selected = m.id
        return
      }
    }
    notify(`No loaded message matches "${lastSearch}".`, S.warn)
  }

  // ── Composer ─────────────────────────────────────────────────────────────────
  const historyMove = (dir: -1 | 1) => {
    if (history.length === 0) return
    if (!hist) {
      if (dir === 1) return
      hist = { index: history.length, draft: editor.text }
    }
    const index = Math.max(0, Math.min(hist.index + dir, history.length))
    const keep = hist
    editor.setText(index === history.length ? keep.draft : history[index]!)
    hist = index === history.length ? null : { index, draft: keep.draft }
  }

  const openExternalEditor = () => {
    const file = join(tmpdir(), `tavola-draft-${process.pid}.md`)
    writeFileSync(file, editor.text, 'utf8')
    const command = process.env.VISUAL || process.env.EDITOR || 'vi'
    const status = term.runForeground(`${command} ${JSON.stringify(file)}`)
    try {
      if (status === 0) editor.setText(readFileSync(file, 'utf8').replace(/\n$/, ''))
      else notify(`Editor exited with status ${status ?? 'unknown'}; draft unchanged.`, S.warn)
    } finally {
      rmSync(file, { force: true })
    }
    toComposer()
    schedule()
  }

  const quit = () => {
    stop()
    term.restore()
    process.exit(0)
  }

  const confirm = (question: string, run: () => Promise<void>) => {
    ui.confirm = question
    onConfirm = run
    schedule()
  }
  const admin = createAdmin({ client, store, ui, notify, confirm, openChannel, goHome })

  const runCommand = async (line: string) => {
    const [cmd = '', ...rest] = line.slice(1).split(/\s+/)
    const arg = rest.join(' ')
    switch (cmd.toLowerCase()) {
      case 'q':
      case 'quit':
      case 'exit':
        return quit()
      case 'help':
      case '?':
        ui.help = !ui.help
        return
      case 'sidebar':
        toggleSidebar()
        return
      case 'mouse':
        term.setMouse(!term.mouse)
        savePrefs(statePath, { mouse: term.mouse })
        return notify(term.mouse ? 'Mouse on. Hold Shift to select text.' : 'Mouse off.', S.ok)
      case 'alerts':
        if (arg) {
          const mode = parseAlertMode(arg.toLowerCase())
          if (!mode) return notify(`Usage: /alerts <${ALERT_MODES.join(' | ')}>`)
          ui.alerts = mode
          if (mode === 'off') ui.marked.clear()
          savePrefs(statePath, { alerts: mode })
        }
        return notify(`Alerts: ${ui.alerts}${arg ? '' : ` (options: ${ALERT_MODES.join(', ')})`}`, S.ok)
      case 'export':
        return exportScope()
      case 'c':
      case 'channel':
      case 'join': {
        const want = arg.replace(/^#/, '').toLowerCase()
        const hit = store.sidebar().find((x) => x.id === want) ?? (want ? switcherItems(store, want).find((x) => !x.threadId) : undefined)
        if (!hit) return notify(`No channel matches "${arg}".`)
        return openChannel('channelId' in hit ? hit.channelId : hit.id)
      }
      case 'dm': {
        const [to, ...words] = rest
        if (!to || words.length === 0) return notify('Usage: /dm <handle> <message>')
        const res = await client.postMessage({ to: to.replace(/^@/, ''), body: words.join(' ') })
        store.apply({ type: 'channel.created', channel: res.channel }, ui.channelId)
        return openChannel(res.channel.id)
      }
      case 'resolve':
      case 'reopen': {
        if (!ui.threadId) return notify(`/${cmd} only works inside a thread.`)
        const res = await client.updateThread({ threadId: ui.threadId, status: cmd === 'resolve' ? 'resolved' : 'open' })
        store.apply({ type: 'thread.updated', thread: res.thread }, ui.channelId)
        return notify(cmd === 'resolve' ? 'Thread resolved.' : 'Thread reopened.', S.ok)
      }
      case 'title':
      case 'summary': {
        const field = cmd.toLowerCase() as 'title' | 'summary'
        if (!ui.threadId) return notify(`/${field} only works inside a thread.`)
        const text = line.slice(1 + cmd.length).trim() // keeps line breaks, unlike `arg`
        if (!text) {
          const now = store.threads.get(ui.threadId)?.[field]
          if (!now) return notify(`No ${field} yet. Set one with /${field} <text>`, S.dim)
          editor.setText(`/${field} ${now}`)
          return notify('Edit and press Enter to save.', S.dim)
        }
        const value = text === '--clear' ? '' : text
        const res = await client.updateThread({ threadId: ui.threadId, [field]: value })
        store.apply({ type: 'thread.updated', thread: res.thread }, ui.channelId)
        return notify(`Thread ${field} ${value ? 'saved' : 'cleared'}.`, S.ok)
      }
      default:
        if (await admin(cmd.toLowerCase(), rest)) return
        return notify(`Unknown command /${cmd} — try /help.`)
    }
  }

  const submit = async () => {
    const text = editor.text.trim()
    if (!text) return
    editor.clear()
    hist = null
    ui.scroll = 0
    try {
      if (text.startsWith('/') && !text.startsWith('//')) {
        await runCommand(text)
      } else {
        if (!ui.channelId) return notify('No channel selected.')
        const body = text.startsWith('//') ? text.slice(1) : text
        await client.postMessage({ channel: ui.channelId, threadId: ui.threadId, body })
        if (history[history.length - 1] !== body) history.push(body)
        if (history.length > HISTORY_MAX) history.shift()
      }
    } catch (err) {
      if (!editor.text) editor.setText(text)
      fail(err)
    }
    schedule()
  }

  // ── Keys, by focus ───────────────────────────────────────────────────────────
  const switcherPick = (index: number) => {
    const pick = switcherItems(store, ui.switcher!.editor.text)[index]
    ui.switcher = null
    if (!pick) return
    openChannel(pick.channelId)
    if (pick.threadId) openThread(pick.threadId, 'composer')
  }

  const switcherKey = (s: string | undefined, key: Key) => {
    const sw = ui.switcher!
    const name = key.name
    if (name === 'escape' || (key.ctrl && name === 'k')) ui.switcher = null
    else if (name === 'up' || (key.ctrl && name === 'p')) sw.index = Math.max(0, sw.index - 1)
    else if (name === 'down' || (key.ctrl && name === 'n')) sw.index += 1
    else if (name === 'return') switcherPick(sw.index)
    else if (editKey(sw.editor, s, key)) sw.index = 0
  }

  const searchKey = (s: string | undefined, key: Key) => {
    const search = ui.search!
    if (key.name === 'escape') ui.search = null
    else if (key.name === 'return') {
      lastSearch = search.editor.text.trim()
      ui.search = null
      searchStep(-1)
    } else editKey(search.editor, s, key)
  }

  const copyMenuKey = (s: string | undefined) => {
    ui.menu = null
    const m = findMessage(ui.selected)
    if (!m) return
    if (s === 'y') copy(m.body, 'message')
    else if (s === 't') void copyThread().catch(fail)
    else if (s === 'c') copy(codeBlocks(m.body).join('\n\n'), 'code blocks')
    else if (s === 'l') copy(links(m.body).join('\n'), 'links')
  }

  const sidebarKey = (s: string | undefined, key: Key) => {
    const items = store.sidebar()
    const name = key.name
    if (name === 'up' || s === 'k') ui.sideIndex = Math.max(0, ui.sideIndex - 1)
    else if (name === 'down' || s === 'j') ui.sideIndex = Math.min(items.length - 1, ui.sideIndex + 1)
    else if (name === 'return' || name === 'right' || s === 'l') {
      const item = items[ui.sideIndex]
      if (item) openChannel(item.id, 'list')
    } else if (name === 'escape' || name === 'backspace' || name === 'left') toList()
    else if (s === 'b') {
      toggleSidebar()
      toList()
    } else if (s === '?') ui.help = !ui.help
    else if (printable(s, key)) {
      toComposer()
      editor.insert(s)
    }
  }

  const listKey = (s: string | undefined, key: Key) => {
    const ids = frame?.selectable ?? []
    const i = ui.selected ? ids.indexOf(ui.selected) : ids.length - 1
    const msg = findMessage(ui.selected)
    const name = key.name
    const move = (to: number) => {
      ui.selected = ids[Math.max(0, Math.min(to, ids.length - 1))] ?? ui.selected
      if (to <= 0) loadOlder()
    }

    if ((name === 'up' || name === 'down') && key.shift && !ui.visual) ui.visual = ui.selected
    if (name === 'up' || s === 'k') move(i - 1)
    else if (name === 'down' || s === 'j') {
      if (i + 1 >= ids.length && !ui.visual) toComposer()
      else move(i + 1)
    } else if (name === 'home' || s === 'g') move(0)
    else if (name === 'end' || s === 'G') move(ids.length - 1)
    else if (name === 'pageup') move(i - 5)
    else if (name === 'pagedown') move(i + 5)
    else if (name === 'escape') {
      if (ui.visual) ui.visual = null
      else if (ui.threadId) leaveThread()
      else toComposer()
    } else if (name === 'left' || name === 'backspace') {
      if (ui.visual) ui.visual = null
      else if (ui.threadId) leaveThread()
      else toSidebar()
    } else if (name === 'return' || name === 'right') {
      if (ui.visual) return
      if (ui.threadId) {
        if (name === 'return') toComposer()
      } else if (msg) openThread(msg.threadId ?? msg.id, 'list')
    } else if (s === 'r') {
      if (msg && !ui.threadId) openThread(msg.threadId ?? msg.id, 'composer')
      else toComposer()
    } else if (s === 'y') {
      if (ui.visual) {
        copy(messagesMarkdown(selection()), `${selection().length} messages`)
        ui.visual = null
      } else ui.menu = 'copy'
    } else if (s === 'Y') void copyThread().catch(fail)
    else if (s === 'e') {
      void exportScope().catch(fail)
      ui.visual = null
    } else if (s === '>') quoteSelection()
    else if (s === 'v') ui.visual = ui.visual ? null : ui.selected
    else if (s === '/') ui.search = { editor: createEditor(), typing: true }
    else if (s === 'n') searchStep(-1)
    else if (s === 'N') searchStep(1)
    else if (s === 's') void toggleResolved().catch(fail)
    else if (s === 'b') toggleSidebar()
    else if (s === '?') ui.help = !ui.help
    else if (s === 'i' || s === 'a') toComposer()
    else if (printable(s, key)) {
      // Not a shortcut: the user is just typing.
      toComposer()
      editor.insert(s)
    }
  }

  const composerKey = (s: string | undefined, key: Key) => {
    const name = key.name
    if (ctrlX) {
      ctrlX = false
      if (key.ctrl && name === 'e') return openExternalEditor()
    }
    const historyKey = (key.ctrl && (name === 'p' || name === 'n')) || (hist && (name === 'up' || name === 'down'))
    if (!historyKey) hist = null

    if ((name === 'return' && key.meta) || name === 'enter') editor.insert('\n')
    else if (name === 'return') void submit()
    else if (historyKey) historyMove(name === 'p' || name === 'up' ? -1 : 1)
    else if (name === 'escape') {
      if (ui.help) ui.help = false
      else toList()
    } else if (name === 'up') {
      if (editor.text === '') toList()
      else editor.lineUp()
    } else if (name === 'down') editor.lineDown()
    else if (name === 'tab') {
      if (ui.channelId) editor.complete(store.handles(ui.channelId, ui.threadId))
    } else if (name === 'pageup') {
      ui.scroll += Math.max(1, (frame?.bodyHeight ?? 10) - 2)
      if (frame?.atTop) loadOlder()
    } else if (name === 'pagedown') ui.scroll = Math.max(0, ui.scroll - Math.max(1, (frame?.bodyHeight ?? 10) - 2))
    else if (key.ctrl && name === 'x') ctrlX = true
    else editKey(editor, s, key)
  }

  const onKey = (s: string | undefined, key: Key) => {
    const name = key.name

    // Paste goes verbatim into whatever text input is active.
    if (name === 'paste-start' || name === 'paste-end') {
      pasting = name === 'paste-start'
      return
    }
    const input = ui.switcher?.editor ?? (ui.search?.typing ? ui.search.editor : null)
    if (pasting) {
      ui.confirm = null // pasted text must never answer a y/n question
      if (!input && ui.focus !== 'composer') toComposer()
      ;(input ?? editor).insert(name === 'return' || name === 'enter' ? '\n' : (s ?? ''))
      return schedule()
    }

    ui.notice = null
    if (ui.channelId) ui.marked.delete(ui.channelId) // you're here, so you've seen it

    // Global keys.
    const activeText = input ?? (ui.focus === 'composer' ? editor : null)
    if (key.ctrl && name === 'c') return quit()
    if (key.ctrl && name === 'd' && !activeText?.text) return quit()
    if (ui.confirm) {
      const run = onConfirm
      ui.confirm = null
      onConfirm = null
      if ((s === 'y' || s === 'Y') && !key.ctrl && !key.meta) void run?.().catch(fail)
      else notify('Cancelled.', S.dim)
      return schedule()
    }
    if (key.ctrl && name === 'z') return term.suspend()
    if (key.ctrl && name === 'l') {
      term.invalidate()
      return schedule()
    }
    if (key.ctrl && name === 'g') {
      ui.switcher = null
      ui.search = null
      return openExternalEditor()
    }
    if (key.ctrl && name === 'k' && !ui.switcher && ui.focus !== 'composer') {
      ui.switcher = { editor: createEditor(), index: 0 }
      return schedule()
    }
    if (key.ctrl && name === 'k' && ui.focus === 'composer' && !ui.switcher && editor.caret === editor.text.length) {
      // At end of line Ctrl+K has nothing to kill, so it opens the switcher.
      ui.switcher = { editor: createEditor(), index: 0 }
      return schedule()
    }
    if (key.meta && (name === 'up' || name === 'down') && !ui.switcher) {
      cycleChannel(name === 'up' ? -1 : 1, Boolean(key.shift))
      return schedule()
    }
    if (key.meta && name && /^[1-9]$/.test(name) && !ui.switcher) {
      const item = store.sidebar()[Number(name) - 1]
      if (item) openChannel(item.id)
      return schedule()
    }

    if (ui.switcher) switcherKey(s, key)
    else if (ui.search?.typing) searchKey(s, key)
    else if (ui.menu === 'copy') copyMenuKey(s)
    else if (ui.help && (name === 'escape' || (s === '?' && ui.focus !== 'composer'))) ui.help = false
    else if (ui.focus === 'sidebar') sidebarKey(s, key)
    else if (ui.focus === 'list') listKey(s, key)
    else composerKey(s, key)
    schedule()
  }

  const onMouse = ({ type, row, col }: MouseEvent) => {
    if (!term.mouse || pasting || ui.confirm) return // a y/n question is only answered by key
    if (type !== 'click') {
      const up = type === 'wheel-up'
      if (ui.switcher) ui.switcher.index = Math.max(0, ui.switcher.index + (up ? -1 : 1))
      else if (ui.help) return
      else if (ui.focus === 'list') listKey(undefined, { name: up ? 'up' : 'down' })
      else {
        ui.scroll = Math.max(0, ui.scroll + (up ? WHEEL_ROWS : -WHEEL_ROWS))
        if (up && frame?.atTop) loadOlder()
      }
      return schedule()
    }

    const hit = frame?.hit(row, col)
    if (!hit) return
    ui.notice = null
    if (ui.channelId) ui.marked.delete(ui.channelId) // you're here, so you've seen it
    if (hit.kind === 'pick') {
      if (ui.switcher) switcherPick(hit.index)
      return schedule()
    }
    ui.switcher = null
    ui.search = null
    ui.help = false
    ui.menu = null
    if (hit.kind === 'channel') openChannel(hit.id)
    else if (hit.kind === 'thread') openThread(hit.id, 'composer')
    else if (hit.kind === 'composer') toComposer()
    else if (ui.focus === 'list' && ui.selected === hit.id && !ui.visual) listKey(undefined, { name: 'return' })
    else {
      ui.visual = null
      toList(hit.id)
    }
    schedule()
  }

  // ── Boot ─────────────────────────────────────────────────────────────────────
  // Initial channel: --channel, then #general, then the first sidebar entry.
  const items = store.sidebar()
  const wanted = str(flags.channel)?.replace(/^#/, '')
  const initial = items.find((x) => x.id === wanted) ?? items.find((x) => x.id === 'general') ?? items[0]

  let wasConnected = true
  const stop = client.subscribe(
    (event) => {
      store.apply(event, ui.channelId)
      if (event.type === 'message.posted' && ui.alerts !== 'off') {
        const m = event.message
        const viewing = m.channelId === ui.channelId && term.focused
        const text = viewing ? null : alertText(m, store.channels.get(m.channelId), identity.handle)
        if (text) {
          ui.marked.add(m.channelId)
          if (ui.alerts === 'bell') term.bell()
          notify(`${text}: ${snippet(m.body)}`, S.warn)
        }
      }
      if (event.type === 'channel.deleted') ui.marked.delete(event.channelId)
      if (event.type === 'channel.deleted' && event.channelId === ui.channelId) goHome()
      if (!ui.channelId && event.type === 'channel.created') openChannel(event.channel.id)
      schedule()
    },
    (connected) => {
      ui.connected = connected
      // After a reconnect, resync whatever was missed while the stream was down.
      if (connected && !wasConnected) {
        void client
          .snapshot()
          .then((snap) => {
            store.loadSnapshot(snap)
            if (ui.channelId && !store.channels.has(ui.channelId)) goHome()
            else if (ui.channelId) store.markRead(ui.channelId)
            return Promise.all([ui.channelId ? loadChannel(ui.channelId) : null, syncUnread()])
          })
          .catch(fail)
      }
      wasConnected = connected
      schedule()
    },
  )

  term.start(onKey, onMouse, draw)
  process.on('exit', saveRead) // also covers signals and crashes, which exit through here
  if (initial) openChannel(initial.id)
  syncUnread().catch(fail)
  draw()

  await new Promise<never>(() => {
    // Runs until quit() exits the process.
  })
}
