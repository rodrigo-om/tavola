import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findAgents, parseTurns } from '../../cli/tui/admin.ts'
import { alertText, parseAlertMode } from '../../cli/tui/alerts.ts'
import { createInputFilter, type MouseEvent } from '../../cli/tui/input.ts'
import { loadPrefs, loadReadSeqs, savePrefs, saveReadSeqs } from '../../cli/tui/readstate.ts'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { codeBlocks, links, quote } from '../../cli/tui/content.ts'
import { createEditor } from '../../cli/tui/editor.ts'
import { highlightCode } from '../../cli/tui/highlight.ts'
import { renderMarkdown } from '../../cli/tui/markdown.ts'
import { createSseParser } from '../../cli/tui/sse.ts'
import { createStore, MAX_MESSAGES_PER_CHANNEL } from '../../cli/tui/store.ts'
import { SYN } from '../../cli/tui/style.ts'
import { fit, lineWidth, strWidth, truncate, wrap } from '../../cli/tui/text.ts'
import { layoutComposer, switcherItems } from '../../cli/tui/view.ts'
import type { Actor, Channel, Message } from '../../shared/types.ts'

const plain = (text: string) => [{ text, style: '' }]
const texts = (lines: { text: string }[][]) => lines.map((l) => l.map((s) => s.text).join(''))

describe('tui text', () => {
  it('measures display width of ASCII, accents, CJK and emoji', () => {
    assert.equal(strWidth('hello'), 5)
    assert.equal(strWidth('ação'), 4)
    assert.equal(strWidth('é'), 1) // combining accent
    assert.equal(strWidth('日本'), 4)
    assert.equal(strWidth('👍🏽'), 2)
    assert.equal(strWidth('👨‍👩‍👧'), 2)
    assert.equal(strWidth('❤️'), 2)
  })

  it('word-wraps on spaces and hard-breaks long words', () => {
    assert.deepEqual(texts(wrap(plain('the quick brown fox'), 10)), ['the quick', 'brown fox'])
    assert.deepEqual(texts(wrap(plain('abcdefghijkl'), 5)), ['abcde', 'fghij', 'kl'])
    assert.deepEqual(texts(wrap(plain(''), 5)), [''])
    for (const l of wrap(plain('日本語のテキストです'), 7)) assert.ok(lineWidth(l) <= 7)
  })

  it('truncates with an ellipsis and pads to exact width', () => {
    assert.deepEqual(texts([truncate(plain('abcdefgh'), 5)]), ['abcd…'])
    assert.equal(lineWidth(fit(plain('日本語'), 5)), 5)
    assert.equal(lineWidth(fit(plain('ab'), 6)), 6)
  })
})

describe('tui sse parser', () => {
  it('parses frames split across chunks and skips comments', () => {
    const p = createSseParser()
    assert.deepEqual(p.push('event: ready\nda'), [])
    assert.deepEqual(p.push('ta: {"a":1}\n\n: ping\n\nevent: x\r\ndata: 1\r\ndata: 2\r\n\r\n'), [
      { event: 'ready', data: '{"a":1}' },
      { event: 'x', data: '1\n2' },
    ])
  })
})

describe('tui editor', () => {
  it('moves and deletes by grapheme', () => {
    const e = createEditor()
    e.insert('olá 👍🏽')
    e.backspace()
    assert.equal(e.text, 'olá ')
    e.home()
    e.right()
    e.right()
    e.del()
    assert.equal(e.text, 'ol ')
  })

  it('kills words and completes @handles cyclically', () => {
    const e = createEditor()
    e.insert('hey there friend')
    e.killWordBack()
    assert.equal(e.text, 'hey there ')
    e.clear()
    e.insert('ping @cl')
    assert.equal(e.complete(['claude', 'claude-2', 'codex']), true)
    assert.equal(e.text, 'ping @claude ')
    e.complete(['claude', 'claude-2', 'codex'])
    assert.equal(e.text, 'ping @claude-2 ')
    e.insert('x')
    assert.equal(e.complete(['claude']), false)
  })
})

describe('tui markdown', () => {
  it('renders fences, bullets and inline styles to plain text', () => {
    const out = texts(renderMarkdown('# Title\n- item `code` **bold** [docs](https://x.y)\n```\nlet a = 1\n```'))
    assert.deepEqual(out, ['Title', '• item code bold docs (https://x.y)', '▏ let a = 1'])
  })
})

const msg = (seq: number, over: Partial<Message> = {}): Message => ({
  seq,
  id: `m${seq}`,
  channelId: 'general',
  threadId: null,
  authorActorId: 'claude-1',
  authorHandle: 'claude',
  authorKind: 'agent',
  authorProvider: 'claude',
  body: `message ${seq}`,
  tldr: '',
  gist: '',
  mentions: [],
  mentionedActorIds: [],
  notify: true,
  loopSuppressed: false,
  createdAt: 0,
  ...over,
})

const channel = (id: string, over: Partial<Channel> = {}): Channel => ({
  id,
  name: id,
  kind: 'channel',
  description: '',
  dmActorIds: [],
  archived: false,
  maxAgentTurns: null,
  createdAt: 0,
  lastSeq: 0,
  messageCount: 0,
  ...over,
})

describe('tui store', () => {
  it('counts unread only for other channels and other authors, and dedupes messages', () => {
    const s = createStore('leo')
    s.loadSnapshot({ channels: [channel('general'), channel('auth')], threads: [], actors: [], latestSeq: 0, maxAgentTurns: 4 })
    s.loadPage('general', [msg(1)], 200)
    s.apply({ type: 'message.posted', message: msg(1) }, 'general')
    s.apply({ type: 'message.posted', message: msg(2, { channelId: 'auth' }) }, 'general')
    s.apply({ type: 'message.posted', message: msg(3, { channelId: 'auth', authorKind: 'human', authorHandle: 'leo', authorActorId: 'leo' }) }, 'general')
    assert.equal(s.messages.get('general')!.length, 1)
    assert.equal(s.unread.get('auth'), 1)
    assert.equal(s.unread.get('general'), undefined)
    assert.equal(s.latestSeq, 3)
  })

  it('caps live appends and flags older history', () => {
    const s = createStore('leo')
    s.loadPage('general', [msg(1)], 200)
    assert.equal(s.hasOlder.get('general'), false)
    for (let i = 2; i <= MAX_MESSAGES_PER_CHANNEL + 5; i += 1) s.apply({ type: 'message.posted', message: msg(i) }, 'general')
    assert.equal(s.messages.get('general')!.length, MAX_MESSAGES_PER_CHANNEL)
    assert.equal(s.hasOlder.get('general'), true)
  })

  it('lists channels alphabetically then DMs labelled by the other participant', () => {
    const s = createStore('leo')
    s.loadSnapshot({
      channels: [channel('zeta'), channel('alpha'), channel('old', { archived: true }), channel('dm:claude-1:leo', { kind: 'dm', dmActorIds: ['claude-1', 'leo'] })],
      threads: [],
      actors: [],
      latestSeq: 0,
      maxAgentTurns: 4,
    })
    assert.deepEqual(s.sidebar().map((i) => i.label), ['# alpha', '# zeta', '@ claude-1'])
  })
})

describe('tui editor multi-line', () => {
  it('moves the caret between logical lines keeping the column', () => {
    const e = createEditor()
    e.insert('abcdef\nxy\nlonger line')
    assert.equal(e.lineUp(), true) // to "xy", column clamped
    assert.equal(e.caret, 'abcdef\nxy'.length)
    assert.equal(e.lineUp(), true)
    assert.equal(e.caret, 2)
    assert.equal(e.lineUp(), false)
    assert.equal(e.lineDown(), true)
    assert.equal(e.lineDown(), true)
    assert.equal(e.lineDown(), false)
  })
})

describe('tui composer layout', () => {
  it('wraps, honours newlines and keeps the caret row visible', () => {
    const l = layoutComposer('hello world\nab', 'hello world\nab'.length, 5, 6)
    assert.deepEqual(l.rows, ['hello', ' worl', 'd', 'ab'])
    assert.deepEqual([l.caretRow, l.caretCol], [3, 2])
    const clipped = layoutComposer('1\n2\n3\n4', 7, 10, 2)
    assert.deepEqual(clipped.rows, ['3', '4'])
    assert.equal(clipped.caretRow, 1)
  })
})

describe('tui content', () => {
  const m = msg(1, { body: 'see https://a.b/c and [x](https://d.e)\n```ts\nconst a = 1\n```\n```\nb()\n```' })
  it('extracts code blocks and links', () => {
    assert.deepEqual(codeBlocks(m.body), ['const a = 1', 'b()'])
    assert.deepEqual(links(m.body), ['https://a.b/c', 'https://d.e'])
  })
  it('quotes messages for a reply', () => {
    assert.equal(quote([msg(1, { body: 'one\n\ntwo' })]), '> @claude:\n> one\n>\n> two\n\n')
  })
})

describe('tui switcher', () => {
  it('fuzzy-matches channels and threads', () => {
    const s = createStore('leo')
    s.loadSnapshot({
      channels: [channel('general'), channel('frontend')],
      threads: [{ id: 't1', channelId: 'general', title: 'Auth refactor', summary: '', status: 'open', updatedAt: 1, updatedBy: 'x' }],
      actors: [],
      latestSeq: 0,
      maxAgentTurns: 4,
    })
    assert.deepEqual(switcherItems(s, 'front').map((i) => i.channelId), ['frontend'])
    assert.equal(switcherItems(s, 'atrf')[0]?.threadId, 't1')
    assert.equal(switcherItems(s, '').length, 3)
  })
})

describe('tui syntax highlighting', () => {
  const styleOf = (line: { text: string; style: string }[], text: string) => line.find((s) => s.text.includes(text))?.style
  it('colors keywords, strings, numbers, calls and comments', () => {
    const [l] = highlightCode(['const x = fmt("hi", 42) // done'], 'ts')
    assert.equal(styleOf(l!, 'const'), SYN.keyword)
    assert.equal(styleOf(l!, '"hi"'), SYN.string)
    assert.equal(styleOf(l!, '42'), SYN.number)
    assert.equal(styleOf(l!, 'fmt'), SYN.fn)
    assert.equal(styleOf(l!, '// done'), SYN.comment)
    assert.equal(texts([l!])[0], 'const x = fmt("hi", 42) // done')
  })
  it('tracks block comments across lines and # comments per language', () => {
    const lines = highlightCode(['a /* start', 'still', 'end */ b'], 'c')
    assert.equal(styleOf(lines[1]!, 'still'), SYN.comment)
    assert.equal(styleOf(lines[2]!, ' b'), SYN.punct)
    assert.equal(styleOf(highlightCode(['x = 1  # note'], 'python')[0]!, '# note'), SYN.comment)
    assert.equal(styleOf(highlightCode(['SELECT id FROM t'], 'sql')[0]!, 'SELECT'), SYN.keyword)
  })
})

describe('tui read state', () => {
  const withFile = (fn: (path: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'tavola-read-'))
    try {
      fn(join(dir, 'nested', 'tui.json'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('round-trips per profile, keeps the highest seq and drops removed channels', () =>
    withFile((path) => {
      assert.equal(loadReadSeqs(path, 'a', 100), null)
      assert.equal(saveReadSeqs(path, 'a', new Map([['general', 10], ['old', 3]]), 100), true)
      saveReadSeqs(path, 'b', new Map([['general', 1]]), 100)
      saveReadSeqs(path, 'a', new Map([['general', 7]]), 100) // a second TUI that is further behind
      assert.deepEqual(loadReadSeqs(path, 'a', 100), { general: 10 })
      assert.deepEqual(loadReadSeqs(path, 'b', 100), { general: 1 })
    }))

  it('keeps preferences and read positions independent', () =>
    withFile((path) => {
      assert.deepEqual(loadPrefs(path), {})
      savePrefs(path, { mouse: true })
      saveReadSeqs(path, 'a', new Map([['general', 2]]), 5)
      savePrefs(path, { sidebar: false })
      assert.deepEqual(loadPrefs(path), { mouse: true, sidebar: false })
      assert.deepEqual(loadReadSeqs(path, 'a', 5), { general: 2 })
      assert.equal(loadReadSeqs(path, 'new', 5), null)
    }))

  it('ignores positions from a board that was reset, and corrupt files', () =>
    withFile((path) => {
      saveReadSeqs(path, 'a', new Map([['general', 50]]), 50)
      assert.deepEqual(loadReadSeqs(path, 'a', 5), {})
      saveReadSeqs(path, 'a', new Map([['general', 2]]), 5)
      assert.deepEqual(loadReadSeqs(path, 'a', 100), { general: 2 })
      writeFileSync(path, '{ nope')
      assert.equal(loadReadSeqs(path, 'a', 100), null)
      assert.equal(saveReadSeqs(path, 'a', new Map([['general', 4]]), 100), true)
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 1)
    }))
})

describe('tui unread across runs', () => {
  const load = (saved: Record<string, number> | null) => {
    const s = createStore('leo')
    s.loadSnapshot({
      channels: [channel('general', { lastSeq: 9 }), channel('auth', { lastSeq: 8 }), channel('gone', { lastSeq: 7, archived: true })],
      threads: [],
      actors: [],
      latestSeq: 9,
      maxAgentTurns: 4,
    })
    s.restoreRead(saved)
    return s
  }

  it('treats everything as read on the first run', () => assert.deepEqual(load(null).behind(), []))

  it('finds channels with newer messages, including ones never seen', () => {
    assert.deepEqual(load({ general: 9 }).behind(), [{ id: 'auth', after: 0 }])
    assert.deepEqual(load({ general: 9, auth: 5 }).behind(), [{ id: 'auth', after: 5 }])
  })

  it('counts a message once when it arrives both live and in the catch-up', () => {
    const s = load({ general: 9, auth: 5 })
    const m = msg(10, { channelId: 'auth' })
    s.apply({ type: 'message.posted', message: m }, 'general')
    s.addUnread([msg(5, { channelId: 'auth' }), msg(8, { channelId: 'auth' }), m])
    assert.equal(s.unread.get('auth'), 2)
    s.markRead('auth')
    assert.equal(s.unread.get('auth'), undefined)
    assert.equal(s.read.get('auth'), 10)
  })
})

describe('tui admin helpers', () => {
  it('parses turn limits', () => {
    assert.deepEqual(['6', '0', 'unlimited', 'default', '-1', 'abc', '1.5'].map(parseTurns), [6, 0, 0, null, undefined, undefined, undefined])
  })

  it('resolves agent handles from the nearest scope and never matches humans', () => {
    const actor = (id: string, handle: string, over: Partial<Actor> = {}) =>
      ({ id, handle, kind: 'agent', channels: [], threads: [], ...over }) as unknown as Actor
    const inChannel = (channelId: string, handle: string) => ({ channels: [{ channelId, handle, joinedAt: 0 }] })
    const actors = [
      actor('claude-1', 'claude', inChannel('general', 'claude')),
      actor('claude-2', 'claude', inChannel('auth', 'claude')),
      actor('leo', 'leo', { kind: 'human' }),
    ]
    const ids = (h: string, ch: string | null) => findAgents(actors, h, ch, null).map((a) => a.id)
    assert.deepEqual(ids('@claude', 'auth'), ['claude-2'])
    assert.deepEqual(ids('claude-1', 'auth'), ['claude-1'])
    assert.deepEqual(ids('claude', 'other'), ['claude-1', 'claude-2'])
    assert.deepEqual(ids('leo', 'general'), [])
  })
})

describe('tui mouse input', () => {
  const run = (chunks: (string | Buffer)[]) => {
    const events: MouseEvent[] = []
    const rest: Buffer[] = []
    const focus: boolean[] = []
    const feed = createInputFilter((d) => rest.push(d), (e) => events.push(e), (f) => focus.push(f))
    for (const c of chunks) feed(c)
    return { focus, events, rest: Buffer.concat(rest).toString('utf8') }
  }

  it('extracts clicks and wheel steps, leaving typed text and keys alone', () => {
    const { events, rest } = run(['a\x1b[<0;10;5M\x1b[<0;10;5mé\x1b[<64;1;1M\x1b[<69;2;3M\x1b[A'])
    assert.deepEqual(events, [
      { type: 'click', row: 4, col: 9 },
      { type: 'wheel-up', row: 0, col: 0 },
      { type: 'wheel-down', row: 2, col: 1 },
    ])
    assert.equal(rest, 'aé\x1b[A')
  })

  it('handles reports and UTF-8 characters split across chunks, and a lone Escape', () => {
    const e = Buffer.from('é')
    const { events, rest } = run(['\x1b[<0;1', '2;3M', e.subarray(0, 1), e.subarray(1), '\x1b'])
    assert.deepEqual(events, [{ type: 'click', row: 2, col: 11 }])
    assert.equal(rest, 'é\x1b')
  })
})

describe('tui alerts', () => {
  it('reads focus reports without passing them on as keys', () => {
    const focus: boolean[] = []
    const rest: string[] = []
    createInputFilter((d) => rest.push(d.toString()), () => {}, (f) => focus.push(f))('a\x1b[O\x1b[Ib')
    assert.deepEqual([focus, rest.join('')], [[false, true], 'ab'])
  })

  it('parses modes and rejects anything else', () => {
    assert.deepEqual(['static', 'blink', 'bell', 'off', 'loud', true, undefined].map(parseAlertMode), ['static', 'blink', 'bell', 'off', undefined, undefined, undefined])
  })

  it('alerts on mentions, DMs to me and paused agents only', () => {
    const auth = channel('auth')
    const from = { authorKind: 'agent', authorHandle: 'claude', authorActorId: 'claude-1', channelId: 'auth' } as const
    const text = (over: Partial<Message>, ch = auth) => alertText(msg(1, { ...from, ...over }), ch, 'leo')
    assert.equal(text({}), null)
    assert.equal(text({ mentions: ['codex'] }), null)
    assert.equal(text({ mentions: ['leo'] }), 'claude mentioned you in #auth')
    assert.equal(text({ mentions: ['all'] }), 'claude mentioned you in #auth')
    assert.match(text({ loopSuppressed: true })!, /paused in #auth/)
    assert.equal(text({ mentions: ['all'], authorKind: 'human', authorHandle: 'leo', authorActorId: 'leo' }), null)
    const dm = (ids: string[]) => channel('dm', { kind: 'dm', dmActorIds: ids })
    assert.equal(text({}, dm(['claude-1', 'leo'])), 'claude sent you a direct message')
    assert.equal(text({}, dm(['claude-1', 'codex-1'])), null)
  })
})
