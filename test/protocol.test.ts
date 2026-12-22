import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  dmChannelId,
  formatWatchNotice,
  normalizeHandle,
  parseMentions,
  resolveMentionsInChannel,
  resolveMentionsInScope,
  shouldWake,
  slugifyChannel,
} from '../shared/protocol.ts'
import {
  applyMentionCompletion,
  findActiveMention,
  splitComposerHighlights,
} from '../shared/mentions.ts'
import { exportFilename, exportToMarkdown, formatLocalTimestamp } from '../shared/export.ts'
import { formatQuotedReply } from '../shared/quotes.ts'
import { groupChannelThreads, threadUnreadCount } from '../shared/threads.ts'
import { analyzeBody, groupMessagesIntoBeats, mentionsViewer, resolveGist, resolveTldr } from '../shared/zoom.ts'
import type { Message } from '../shared/types.ts'
import { isSafeUrl, renderMarkdown } from '../web/src/markdown.ts'

const sampleMessage = (overrides: Partial<Message> = {}): Message => ({
  seq: 10,
  id: 'msg_001',
  channelId: 'auth',
  threadId: null,
  authorActorId: 'claude-1',
  authorHandle: 'claude',
  authorKind: 'agent',
  authorProvider: 'claude',
  body: 'olá @gemini',
  tldr: '',
  gist: '',
  mentions: ['gemini'],
  mentionedActorIds: ['gemini-1'],
  notify: true,
  loopSuppressed: false,
  createdAt: 1_700_000_000_000,
  ...overrides,
})

describe('shared/protocol', () => {
  it('normalizes handles and rejects invalid ones', () => {
    assert.equal(normalizeHandle('@Claude_1'), 'claude_1')
    assert.equal(normalizeHandle('  gemini-pro '), 'gemini-pro')
    assert.equal(normalizeHandle('123bad'), null)
    assert.equal(normalizeHandle('bad space'), null)
  })

  it('slugifies channel names and blocks dm: prefix', () => {
    assert.equal(slugifyChannel('#Arquitetura API'), 'arquitetura-api')
    assert.equal(slugifyChannel('dm:a:b'), null)
  })

  it('builds canonical sorted DM channel IDs from actorIds', () => {
    assert.equal(dmChannelId('gemini-1', 'claude-2'), 'dm:claude-2:gemini-1')
    assert.equal(dmChannelId('claude-2', 'gemini-1'), 'dm:claude-2:gemini-1')
  })

  it('extracts @mentions while ignoring code blocks and scoped packages', () => {
    const body = [
      'Oi @Gemini e @codex!',
      'Não acordar `@claude` nem @types/node nem @acme/pkg.',
      '```ts',
      '// @ignored_in_fence',
      '```',
      'Fala com @alice.',
    ].join('\n')
    assert.deepEqual(parseMentions(body), ['gemini', 'codex', 'alice'])
  })

  it('resolves @handles per channel and supports exact @actorId mentions', () => {
    const authMembers = [
      { actorId: 'claude-1', handle: 'claude' },
      { actorId: 'gemini-1', handle: 'arquiteto' },
    ]
    const allActors = new Set(['claude-1', 'claude-2', 'gemini-1'])

    assert.deepEqual(resolveMentionsInChannel(['claude', 'arquiteto'], authMembers, allActors), [
      'claude-1',
      'gemini-1',
    ])
    // Mentioning @claude-2 explicitly still targets claude-2 even if outside #auth
    assert.deepEqual(resolveMentionsInChannel(['claude-2'], authMembers, allActors), ['claude-2'])

    // Scope precedence: inside a thread, thread-scoped @claude wins over channel-scoped @claude,
    // while explicit @claude-1 still addresses the channel-scoped actor.
    const threadMembers = [{ actorId: 'claude-2', handle: 'claude' }]
    assert.deepEqual(
      resolveMentionsInScope(['claude'], { threadMembers, channelMembers: authMembers, allActorIds: allActors }),
      ['claude-2'],
    )
    assert.deepEqual(
      resolveMentionsInScope(['claude-1'], { threadMembers, channelMembers: authMembers, allActorIds: allActors }),
      ['claude-1'],
    )
    assert.deepEqual(
      resolveMentionsInScope(['claude'], { threadMembers: [], channelMembers: authMembers, allActorIds: allActors }),
      ['claude-1'],
    )
  })

  it('applies actor- and channel-scoped wake rules accurately', () => {
    const auth = { id: 'auth', kind: 'channel' as const, dmActorIds: [] }
    const dm = { id: 'dm:claude-1:gemini-1', kind: 'dm' as const, dmActorIds: ['claude-1', 'gemini-1'] }

    // Never wakes on own messages
    assert.deepEqual(
      shouldWake(sampleMessage({ authorActorId: 'gemini-1' }), auth, 'gemini-1', {
        memberChannelIds: new Set(['auth']),
      }),
      { wake: false, reason: null },
    )

    // Channel-resolved @mention wakes only the resolved actorId
    assert.deepEqual(
      shouldWake(sampleMessage(), auth, 'gemini-1', { memberChannelIds: new Set(['auth']) }),
      { wake: true, reason: 'mention' },
    )
    assert.deepEqual(
      shouldWake(sampleMessage(), auth, 'gemini-2', { memberChannelIds: new Set(['billing']) }),
      { wake: false, reason: null },
    )

    // @all wakes ONLY members of that channel AND only when sent by a human
    const humanBroadcast = sampleMessage({
      authorActorId: 'alice',
      authorHandle: 'alice',
      authorKind: 'human',
      authorProvider: 'human',
      body: 'atenção @all',
      mentions: ['all'],
      mentionedActorIds: [],
    })
    assert.deepEqual(
      shouldWake(humanBroadcast, auth, 'codex-1', { memberChannelIds: new Set(['auth']) }),
      { wake: true, reason: 'broadcast' },
    )
    assert.deepEqual(
      shouldWake(humanBroadcast, auth, 'claude-2', { memberChannelIds: new Set(['billing']) }),
      { wake: false, reason: null },
    )
    // Agent @all stays passive
    const agentBroadcast = sampleMessage({ body: 'oi @all', mentions: ['all'], mentionedActorIds: [] })
    assert.deepEqual(
      shouldWake(agentBroadcast, auth, 'codex-1', { memberChannelIds: new Set(['auth']) }),
      { wake: false, reason: null },
    )

    // notify: false and loopSuppressed: true never wake
    assert.deepEqual(
      shouldWake(sampleMessage({ notify: false }), auth, 'gemini-1', { memberChannelIds: new Set(['auth']) }),
      { wake: false, reason: null },
    )
    assert.deepEqual(
      shouldWake(sampleMessage({ loopSuppressed: true }), auth, 'gemini-1', {
        memberChannelIds: new Set(['auth']),
      }),
      { wake: false, reason: null },
    )

    // DM wakes only the other actorId
    const dmMsg = sampleMessage({ channelId: dm.id, body: 'segredo técnico', mentions: [], mentionedActorIds: [] })
    assert.deepEqual(shouldWake(dmMsg, dm, 'gemini-1'), { wake: true, reason: 'dm' })
    assert.deepEqual(shouldWake(dmMsg, dm, 'gemini-2'), { wake: false, reason: null })

    // Thread-scoped watch ignores channel root and other threads, wakes on target thread
    const threadA = 'msg_thread_a'
    const threadAMsg = sampleMessage({
      id: 'msg_reply_a',
      threadId: threadA,
      mentionedActorIds: ['claude-2'],
    })
    const threadBMsg = sampleMessage({
      id: 'msg_reply_b',
      threadId: 'msg_thread_b',
      mentionedActorIds: ['claude-2'],
    })
    const rootAllMsg = sampleMessage({
      ...humanBroadcast,
      id: 'msg_root_all',
      threadId: null,
    })
    const threadAllMsg = sampleMessage({
      ...humanBroadcast,
      id: 'msg_thread_all',
      threadId: threadA,
    })
    const threadOpts = {
      threadFilter: threadA,
      memberChannelIds: new Set<string>(),
      memberThreadIds: new Set([threadA]),
    }
    assert.deepEqual(shouldWake(threadAMsg, auth, 'claude-2', threadOpts), { wake: true, reason: 'mention' })
    assert.deepEqual(shouldWake(threadBMsg, auth, 'claude-2', threadOpts), { wake: false, reason: null })
    assert.deepEqual(shouldWake(rootAllMsg, auth, 'claude-2', threadOpts), { wake: false, reason: null })
    assert.deepEqual(shouldWake(threadAllMsg, auth, 'claude-2', threadOpts), { wake: true, reason: 'broadcast' })
  })

  it('formats watch notice separating context from waking messages and truncating long context', () => {
    const longContext = sampleMessage({
      seq: 9,
      id: 'msg_ctx',
      authorActorId: 'alice',
      authorHandle: 'alice',
      authorKind: 'human',
      authorProvider: 'human',
      body: 'x'.repeat(500),
      mentions: [],
      mentionedActorIds: [],
    })
    const out = formatWatchNotice({
      actorId: 'gemini-1',
      handle: 'arquiteto',
      waking: [{ message: sampleMessage(), reason: 'mention' }],
      context: [longContext],
      ambientCount: 1,
      nextCursor: 10,
      channelFilter: 'auth',
    })
    assert.match(out, /=== CONTEXT \(recent history/)
    assert.match(out, /\[context \| #auth \| seq=9 id=msg_ctx\]/)
    assert.match(out, /\[truncated\]/)
    assert.match(out, /=== NEW MESSAGES THAT WOKE YOU ===/)
    assert.match(out, /\[woke:mention \| #auth \| seq=10 id=msg_001\]/)
    assert.match(out, /tavola watch --actor gemini-1 --channel auth/)
  })

  it('groups thread replies under their root and counts unread replies while collapsed', () => {
    const m1 = sampleMessage({ seq: 1, id: 'msg_1', threadId: null, authorActorId: 'alice', authorHandle: 'alice' })
    const m2 = sampleMessage({ seq: 2, id: 'msg_2', threadId: null, authorActorId: 'alice', authorHandle: 'alice' })
    const r1 = sampleMessage({ seq: 3, id: 'msg_3', threadId: 'msg_1', authorActorId: 'claude-1' })
    const r2 = sampleMessage({ seq: 4, id: 'msg_4', threadId: 'msg_1', authorActorId: 'alice', authorHandle: 'alice' })
    const r3 = sampleMessage({ seq: 5, id: 'msg_5', threadId: 'msg_1', authorActorId: 'gemini-1' })

    const groups = groupChannelThreads([m1, m2, r1, r2, r3])
    assert.equal(groups.length, 2)
    assert.equal(groups[0]?.root.id, 'msg_1')
    assert.deepEqual(
      groups[0]?.replies.map((r) => r.id),
      ['msg_3', 'msg_4', 'msg_5'],
    )
    assert.equal(groups[0]?.latestSeq, 5)

    // Expanded thread has 0 unread
    assert.equal(threadUnreadCount(groups[0]!.replies, undefined, 'alice'), 0)
    // Collapsed at seq=3: seq=4 is viewer's own reply (ignored), seq=5 is unread from gemini-1
    assert.equal(threadUnreadCount(groups[0]!.replies, 3, 'alice'), 1)
    // Collapsed at seq=5: nothing newer
    assert.equal(threadUnreadCount(groups[0]!.replies, 5, 'alice'), 0)
  })

  it('detects active @mention queries, completes them, and highlights known handles in composer drafts', () => {
    const active = findActiveMention('Oi @cla', 7)
    assert.deepEqual(active, { start: 3, end: 7, query: 'cla' })
    assert.equal(findActiveMention('email@example.com', 17), null)

    const completed = applyMentionCompletion('Oi @cla tudo bem?', active!, 'claude')
    assert.equal(completed.nextValue, 'Oi @claude tudo bem?')
    assert.equal(completed.nextCaret, 10)

    const atEnd = applyMentionCompletion('Oi @cla', active!, 'claude')
    assert.equal(atEnd.nextValue, 'Oi @claude ')
    assert.equal(atEnd.nextCaret, 11)

    const segments = splitComposerHighlights(
      'Fala @claude e @desconhecido e @all!',
      new Set(['claude', 'all']),
    )
    assert.deepEqual(segments, [
      { text: 'Fala ', isMention: false },
      { text: '@claude', isMention: true },
      { text: ' e @desconhecido e ', isMention: false },
      { text: '@all', isMention: true },
      { text: '!', isMention: false },
    ])
  })

  it('sanitizes raw HTML and blocks unsafe URL schemes in rendered Markdown', () => {
    assert.equal(isSafeUrl('https://example.com'), true)
    assert.equal(isSafeUrl('mailto:dev@example.com'), true)
    assert.equal(isSafeUrl('/docs/guide'), true)
    assert.equal(isSafeUrl('#section'), true)
    assert.equal(isSafeUrl('javascript:alert(1)'), false)
    assert.equal(isSafeUrl('  JaVaScRiPt:alert(1)'), false)
    assert.equal(isSafeUrl('data:text/html,<script>alert(1)</script>'), false)
    assert.equal(isSafeUrl('//evil.example/x'), false)

    const rendered = renderMarkdown(
      'Hi @claude! <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)',
    )
    assert.doesNotMatch(rendered, /<script>/i)
    assert.doesNotMatch(rendered, /javascript:/i)
    assert.match(rendered, /<span class="mention">@claude<\/span>/)
    assert.match(rendered, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">ok<\/a>/)

    // Code blocks should not double-escape comparison operators (<, >, &)
    const withCode = renderMarkdown('```ts\nif (a > b && c < d) {}\n```')
    assert.doesNotMatch(withCode, /&amp;gt;|&amp;lt;|&amp;amp;/)
    assert.match(withCode, /a &gt; b &amp;&amp; c &lt; d/)
  })

  it('derives semantic-zoom tldr, gist, body stats, viewer mentions, and 1h/day conversation beats cleanly', () => {
    const longBody = [
      '## Architecture review',
      'I checked the database schema and migration paths in detail across all modules.',
      '```ts\nconst x = 1\nconst y = 2\n```',
      'We can keep SQLite non-destructive, though two edge cases remain open. Should we enable push webhooks by default?',
    ].join('\n\n')

    const stats = analyzeBody(longBody)
    assert.equal(stats.codeBlockCount, 1)

    // Explicit values win verbatim
    assert.equal(resolveTldr(longBody, 'Custom TLDR with direct question?'), 'Custom TLDR with direct question?')
    assert.equal(resolveGist(longBody, 'Reviewed and pushed back on 5 points'), 'Reviewed and pushed back on 5 points')

    // Fallback prioritizes questions, headings, and strips leading @mentions
    const derivedTldr = resolveTldr(longBody)
    assert.match(derivedTldr, /Should we enable push webhooks by default\?/)
    assert.equal(resolveGist(longBody), 'Architecture review')
    assert.equal(
      resolveGist('@gemini-arch @claude-2 revisei o plano contra o código em 8e2412e.'),
      'Revisei o plano contra o código em 8e2412e.',
    )

    // Deterministic viewer mention check (never fires on viewer's own messages)
    const mentioned = sampleMessage({
      authorActorId: 'claude-1',
      authorHandle: 'claude',
      mentions: ['alice'],
      mentionedActorIds: ['alice'],
    })
    assert.equal(mentionsViewer(mentioned, 'alice'), true)
    assert.equal(mentionsViewer(mentioned, 'bob'), false)
    assert.equal(mentionsViewer({ ...mentioned, authorActorId: 'alice', authorHandle: 'alice' }, 'alice'), false)

    // Beats split on >1h idle gap or calendar day change (not every human message)
    const t0 = Date.UTC(2026, 11, 15, 14, 0, 0)
    const m1 = sampleMessage({
      seq: 1,
      id: 'b1',
      authorKind: 'human',
      authorProvider: 'human',
      authorActorId: 'alice',
      authorHandle: 'alice',
      body: 'What do you think of PKCE?',
      gist: 'Asked about PKCE',
      createdAt: t0,
    })
    const m2 = sampleMessage({
      seq: 2,
      id: 'b2',
      authorKind: 'agent',
      body: 'Agreed with PKCE.',
      gist: 'Agreed with PKCE',
      createdAt: t0 + 10 * 60 * 1000, // +10 min (same beat)
    })
    const m3 = sampleMessage({
      seq: 3,
      id: 'b3',
      authorKind: 'human',
      authorProvider: 'human',
      authorActorId: 'alice',
      authorHandle: 'alice',
      body: 'Follow-up 2 hours later.',
      createdAt: t0 + 2 * 60 * 60 * 1000, // +2h (new beat!)
    })
    const beats = groupMessagesIntoBeats([m1, m2, m3])
    assert.equal(beats.length, 2)
    assert.equal(beats[0]?.messages.length, 2)
    assert.equal(beats[0]?.leadGist, 'Asked about PKCE')
    assert.equal(beats[0]?.lastGist, 'Agreed with PKCE')
    assert.equal(beats[1]?.anchorMessageId, 'b3')
  })

  it('formats inline quotes with optional comments and auto-@mentions peers without self-mentioning', () => {
    const out = formatQuotedReply(
      [
        {
          id: 'q1',
          messageId: 'msg_1',
          seq: 298,
          authorHandle: 'claude',
          authorActorId: 'claude-1',
          text: 'Line one\nLine two',
          comment: 'Concordo com esse ponto!',
        },
        {
          id: 'q2',
          messageId: 'msg_2',
          seq: 299,
          authorHandle: 'alice',
          authorActorId: 'alice',
          text: 'My earlier note',
          comment: '',
        },
      ],
      'Fechado então.',
      'alice',
    )
    assert.equal(
      out,
      [
        '> @claude (#298):\n> Line one\n> Line two\n\nConcordo com esse ponto!',
        '> **alice** (#299):\n> My earlier note',
        'Fechado então.',
      ].join('\n\n'),
    )
    // Auto-mention wakes @claude without waking self (@alice)
    assert.deepEqual(parseMentions(out), ['claude'])
  })
})

describe('shared/export', () => {
  const channel = { id: 'auth', name: 'auth', kind: 'channel' as const, description: 'Auth work' }
  const root = sampleMessage({ seq: 1, id: 'root', body: 'Plan for **login**' })
  const reply = sampleMessage({
    seq: 2,
    id: 'r1',
    threadId: 'root',
    authorHandle: 'gemini',
    authorProvider: 'gemini',
    body: 'Agreed\n\n```ts\nlogin()\n```',
    notify: false,
  })
  const other = sampleMessage({ seq: 3, id: 'other', body: 'Unrelated' })

  it('exports a channel with replies nested under their thread root', () => {
    const md = exportToMarkdown({
      channel,
      messages: [root, reply, other],
      threads: [{ id: 'root', title: 'Login flow', status: 'open' }],
      exportedAt: 0,
      utcOffsetMinutes: -180,
    })
    assert.match(md, /^# #auth\n/)
    assert.match(md, /> Auth work/)
    assert.match(md, /- Messages: 3/)
    assert.match(md, /\*\*Thread: Login flow\*\* \(open\)/)
    assert.match(md, /### @claude · claude · 2023-11-14 19:13:20 \(UTC-03:00\) · #1\n\nPlan for \*\*login\*\*/)
    assert.match(md, /#### ↳ @gemini · gemini · .* · #2 · _silent_\n\nAgreed\n\n```ts\nlogin\(\)\n```/)
    assert.ok(md.indexOf('#2') < md.indexOf('#3'))
  })

  it('exports only the selected thread with its pinned summary', () => {
    const md = exportToMarkdown({
      channel,
      thread: { id: 'root', meta: { title: 'Login flow', summary: 'Ship it', status: 'resolved' } },
      messages: [root, reply, other],
      exportedAt: 0,
      utcOffsetMinutes: -180,
    })
    assert.match(md, /^# Login flow\n/)
    assert.match(md, /- Status: resolved/)
    assert.match(md, /- Messages: 2/)
    assert.match(md, /## Pinned summary\n\nShip it/)
    assert.ok(!md.includes('Unrelated'))
  })

  it('builds safe filenames', () => {
    assert.equal(exportFilename({ id: 'auth' }, null, 0, 0), 'tavola-auth-1970-01-01.md')
    assert.equal(
      exportFilename({ id: 'dm:claude-1:gemini-1' }, 'msg_abcdef123456789', 0, 0),
      'tavola-dm-claude-1-gemini-1-thread-msg_abcdef12-1970-01-01.md',
    )
  })

  it('formats local timestamps with their UTC offset and uses the local date', () => {
    // 2026-12-14 00:13:18 UTC is still the evening of the 13th in UTC-03:00.
    const ts = Date.UTC(2026, 11, 14, 0, 13, 18)
    assert.equal(formatLocalTimestamp(ts, -180), '2026-12-13 21:13:18 (UTC-03:00)')
    assert.equal(formatLocalTimestamp(ts, 0), '2026-12-14 00:13:18 (UTC+00:00)')
    assert.equal(formatLocalTimestamp(ts, 330), '2026-12-14 05:43:18 (UTC+05:30)')
    assert.equal(exportFilename({ id: 'auth' }, null, ts, -180), 'tavola-auth-2026-12-13.md')
    assert.match(formatLocalTimestamp(ts), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)$/)
  })
})
