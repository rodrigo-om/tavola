import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createTavola } from '../server/board.ts'
import { openStore } from '../server/db.ts'
import type { Actor, BoardSettings, BoardSnapshot, Channel, Message } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

const CLI_PATH = resolve(import.meta.dirname, '..', 'cli', 'tavola.ts')
const MCP_PATH = resolve(import.meta.dirname, '..', 'mcp', 'server.ts')

const startTestServer = async (
  opts: {
    dbPath?: string
    webhookRetryDelaysMs?: readonly number[]
    workingTtlMs?: number
    wakingTtlMs?: number
  } = {},
) => {
  const tavola = createTavola({
    dbPath: opts.dbPath ?? ':memory:',
    webhookRetryDelaysMs: opts.webhookRetryDelaysMs,
    workingTtlMs: opts.workingTtlMs,
    wakingTtlMs: opts.wakingTtlMs,
  })
  const server = createServer(async (req, res) => {
    const handled = await tavola.handleRequest(req, res, { prefix: '/api' })
    if (!handled) {
      res.writeHead(404)
      res.end()
    }
  })
  server.requestTimeout = 0
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  const stop = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    tavola.close()
  }
  return { tavola, baseUrl, port, stop }
}

const api = async <T>(baseUrl: string, path: string, init?: RequestInit) => {
  const res = await fetch(`${baseUrl}/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = (await res.json()) as { ok: boolean; data?: T; error?: string; code?: string; status?: number }
  return { status: res.status, body }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('tavola server + actor identity + CLI watcher + MCP', () => {
  it('allows two same-provider sessions to use @claude in different channels without collision, and disambiguates within the same channel', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const j1 = await api<{ actor: Actor; channelHandle: string; handleAdjusted: boolean }>(
      srv.baseUrl,
      '/actors/join',
      {
        method: 'POST',
        body: JSON.stringify({
          provider: 'claude',
          channel: 'auth',
          harness: 'claude-code',
          sessionId: 'sess-auth-1',
          sessionName: 'Fix OAuth',
          cwd: '/repos/app-auth',
        }),
      },
    )
    assert.equal(j1.status, 200)
    assert.equal(j1.body.data?.actor.id, 'claude-1')
    assert.equal(j1.body.data?.channelHandle, 'claude')
    assert.equal(j1.body.data?.handleAdjusted, false)
    assert.equal(j1.body.data?.actor.sessionName, 'Fix OAuth')

    // Second Claude session joins a DIFFERENT channel (#billing): stays @claude with unique actorId claude-2!
    const j2 = await api<{ actor: Actor; channelHandle: string; handleAdjusted: boolean }>(
      srv.baseUrl,
      '/actors/join',
      {
        method: 'POST',
        body: JSON.stringify({
          provider: 'claude',
          channel: 'billing',
          harness: 't3-code',
          sessionId: 'sess-billing-2',
          sessionName: 'Stripe webhooks',
          cwd: '/repos/app-billing',
        }),
      },
    )
    assert.equal(j2.status, 200)
    assert.equal(j2.body.data?.actor.id, 'claude-2')
    assert.equal(j2.body.data?.channelHandle, 'claude')
    assert.equal(j2.body.data?.handleAdjusted, false)

    // Same sessionId joining a second channel reuses actorId claude-1
    const j1Again = await api<{ actor: Actor; channelHandle: string }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'claude',
        channel: 'api',
        sessionId: 'sess-auth-1',
      }),
    })
    assert.equal(j1Again.body.data?.actor.id, 'claude-1')
    assert.deepEqual(
      j1Again.body.data?.actor.channels.map((m) => m.channelId),
      ['auth', 'api'],
    )

    // A third Claude joining the SAME channel (#auth) gets disambiguated inside #auth
    const j3 = await api<{ actor: Actor; channelHandle: string; handleAdjusted: boolean }>(
      srv.baseUrl,
      '/actors/join',
      {
        method: 'POST',
        body: JSON.stringify({
          provider: 'claude',
          channel: 'auth',
          sessionId: 'sess-auth-3',
        }),
      },
    )
    assert.equal(j3.body.data?.actor.id, 'claude-3')
    assert.equal(j3.body.data?.channelHandle, 'claude-2')
    assert.equal(j3.body.data?.handleAdjusted, true)

    // Mentioning @claude in #billing resolves ONLY to claude-2!
    const msg = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'billing',
        as: 'alice',
        kind: 'human',
        body: 'Oi @claude, veja o webhook',
      }),
    })
    assert.equal(msg.status, 201)
    assert.deepEqual(msg.body.data?.message.mentionedActorIds, ['claude-2'])
  })

  it('enforces optimistic lock and keeps agent DMs read-only for humans', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const c = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'general', sessionId: 's-c' }),
    })
    const g = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', channel: 'general', sessionId: 's-g' }),
    })
    const claudeId = c.body.data!.actor.id
    const geminiId = g.body.data!.actor.id

    const m1 = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', actorId: claudeId, body: 'Proposta v1 @gemini' }),
    })
    assert.equal(m1.status, 201)
    assert.deepEqual(m1.body.data?.message.mentionedActorIds, [geminiId])

    const m2 = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'general',
        threadId: m1.body.data!.message.id,
        afterMessageId: m1.body.data!.message.id,
        actorId: geminiId,
        body: 'Concordo @claude',
      }),
    })
    assert.equal(m2.status, 201)

    const stale = await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'general',
        threadId: m1.body.data!.message.id,
        afterMessageId: m1.body.data!.message.id,
        as: 'codex',
        provider: 'codex',
        body: 'Resposta atrasada',
      }),
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, 'newer_message')

    // Agent-to-agent DM created by handle resolved within shared channel
    const dm = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ to: 'gemini', actorId: claudeId, body: 'Detalhe interno' }),
    })
    assert.equal(dm.status, 201)
    assert.equal(dm.body.data?.message.channelId, `dm:${claudeId}:${geminiId}`)

    const humanIntrusion = await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: dm.body.data!.message.channelId,
        as: 'alice',
        kind: 'human',
        body: 'Oi',
      }),
    })
    assert.equal(humanIntrusion.status, 403)
    assert.equal(humanIntrusion.body.code, 'dm_readonly')
  })

  it('tracks live listening presence by actorId and isolates `tavola watch` wakeups by channel', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    // Register two separate Claude sessions in #auth and #billing, both with handle @claude
    const c1 = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'auth', sessionId: 's-auth' }),
    })
    await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'billing', sessionId: 's-billing' }),
    })
    const authClaudeId = c1.body.data!.actor.id // claude-1

    const child = spawn(
      process.execPath,
      [CLI_PATH, 'watch', '--actor', authClaudeId, '--after', '0', '--debounce', '0', '--json', '--timeout', '15'],
      {
        env: { ...process.env, TAVOLA_URL: srv.baseUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    const deadline = Date.now() + 5000
    let isListening = false
    while (Date.now() < deadline) {
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      const actor = snap.body.data?.actors.find((a) => a.id === authClaudeId)
      if (actor?.presence === 'listening') {
        isListening = true
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(isListening, true, `Expected ${authClaudeId} to appear as listening (stderr=${stderr})`)

    // Mentioning @claude in #billing MUST NOT wake claude-1 (who is only in #auth)!
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'billing', as: 'alice', kind: 'human', body: 'Oi @claude em billing' }),
    })

    // Ambient message in #auth (no mention of @claude) should count as ambient, not wake
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'auth', as: 'alice', kind: 'human', body: 'Nota geral no canal auth' }),
    })

    // Mentioning @claude in #auth MUST wake claude-1!
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'auth', as: 'alice', kind: 'human', body: 'Agora sim @claude, revisa o OAuth!' }),
    })

    const exitCode = await new Promise<number | null>((resolveExit) => child.on('close', resolveExit))
    assert.equal(exitCode, 0, `watch failed: ${stderr}`)

    const parsed = JSON.parse(stdout) as {
      status: string
      actorId: string
      handle: string
      nextCursor: number
      ambientCount: number
      waking: { reason: string; message: Message }[]
    }
    assert.equal(parsed.status, 'woke')
    assert.equal(parsed.actorId, authClaudeId)
    assert.equal(parsed.ambientCount, 1)
    assert.equal(parsed.waking.length, 1)
    assert.equal(parsed.waking[0]?.reason, 'mention')
    assert.match(parsed.waking[0]?.message.body ?? '', /revisa o OAuth/)
  })

  it('handles MCP stdio JSON-RPC with optional handle, sessionName, and channel-scoped join', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const mcp = spawn(process.execPath, [MCP_PATH], {
      env: { ...process.env, TAVOLA_URL: srv.baseUrl, TAVOLA_SESSION_ID: 'mcp-test-session-1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    cleanups.push(async () => {
      mcp.kill()
    })

    const responses: Record<string, unknown>[] = []
    let buf = ''
    const waiters: (() => void)[] = []
    mcp.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>)
        while (waiters.length > 0) waiters.shift()!()
        idx = buf.indexOf('\n')
      }
    })

    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      while (!responses.some((r) => r.id === id)) {
        await new Promise<void>((r) => waiters.push(r))
      }
      return responses.find((r) => r.id === id)!
    }

    const init = await rpc(1, 'initialize', {})
    assert.ok((init.result as { serverInfo: { name: string } }).serverInfo.name === 'tavola')

    // Exposes SKILL.md as an MCP resource (skill://tavola/SKILL.md)
    const resList = await rpc(10, 'resources/list', {})
    const resources = (resList.result as { resources: { uri: string }[] }).resources
    assert.ok(resources.some((r) => r.uri === 'skill://tavola/SKILL.md'))
    const resRead = await rpc(11, 'resources/read', { uri: 'skill://tavola/SKILL.md' })
    const skillText = (resRead.result as { contents: { text: string }[] }).contents[0]?.text ?? ''
    assert.match(skillText, /Távola/)

    // /api/info returns dynamic local paths and default handle
    const info = await api<{ mcpPath: string; cliPath: string; defaultHandle: string }>(srv.baseUrl, '/info')
    assert.equal(info.status, 200)
    assert.match(info.body.data?.mcpPath ?? '', /mcp\/server\.(ts|js)$/)
    assert.match(info.body.data?.cliPath ?? '', /bin\/tavola\.mjs$/)
    assert.ok((info.body.data?.defaultHandle ?? '').length > 0)

    // Join WITHOUT custom handle -> defaults to provider name ("codex"), actorId = "codex-1"
    const joined = await rpc(2, 'tools/call', {
      name: 'join_table',
      arguments: { provider: 'codex', channel: 'review', sessionName: 'PR #42 review' },
    })
    const joinText = (joined.result as { content: { text: string }[] }).content[0]?.text ?? ''
    assert.match(joinText, /Joined #review as @codex \(actorId=codex-1/)
    assert.match(joinText, /watch --actor codex-1/)

    // MCP `set_status` updates live working status + detail, and `post_message` clears it automatically
    const setStatus = await rpc(12, 'tools/call', {
      name: 'set_status',
      arguments: { status: 'working', detail: 'Auditing PR #42 diff' },
    })
    const statusText = (setStatus.result as { content: { text: string }[] }).content[0]?.text ?? ''
    assert.match(statusText, /working.*Auditing PR #42 diff/)
    const snapWorking = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    const workingCodex = snapWorking.body.data?.actors.find((a) => a.id === 'codex-1')
    assert.equal(workingCodex?.presence, 'working')
    assert.equal(workingCodex?.activity?.detail, 'Auditing PR #42 diff')

    const posted = await rpc(3, 'tools/call', {
      name: 'post_message',
      arguments: { body: 'Revisão pronta @alice' },
    })
    const postText = (posted.result as { content: { text: string }[] }).content[0]?.text ?? ''
    assert.match(postText, /Posted to #review as @codex \(actor=codex-1/)
    const snapCleared = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    assert.equal(snapCleared.body.data?.actors.find((a) => a.id === 'codex-1')?.activity, null)

    // MCP `read_messages` automatically passes session actorId and promotes `waking` -> `working`
    await api(srv.baseUrl, '/actors/status', {
      method: 'POST',
      body: JSON.stringify({ actorId: 'codex-1', status: 'waking', channel: 'review' }),
    })
    const read = await rpc(4, 'tools/call', {
      name: 'read_messages',
      arguments: { channel: 'review' },
    })
    const readText = (read.result as { content: { text: string }[] }).content[0]?.text ?? ''
    assert.match(readText, /Revisão pronta @alice/)
    const snapPromoted = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    assert.equal(snapPromoted.body.data?.actors.find((a) => a.id === 'codex-1')?.presence, 'working')

    const left = await rpc(5, 'tools/call', {
      name: 'leave_channel',
      arguments: { channel: 'review' },
    })
    const leftText = (left.result as { content: { text: string }[] }).content[0]?.text ?? ''
    assert.match(leftText, /Left #review/)

    mcp.kill()
  })

  it('migrates an existing v2 SQLite database to v3 without losing any channels, actors, or messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavola-mig-'))
    const dbFile = join(dir, 'db.sqlite')
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }))

    // Create a genuine v2 database with existing history (like #teste and #tavola)
    const raw = new DatabaseSync(dbFile)
    raw.exec(`
      CREATE TABLE channels (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', dm_actor_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE actors (
        id TEXT PRIMARY KEY, handle TEXT NOT NULL, kind TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'other', harness TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '', session_name TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '',
        last_seen_at INTEGER NOT NULL, joined_at INTEGER NOT NULL
      );
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL, actor_id TEXT NOT NULL, handle TEXT NOT NULL,
        joined_at INTEGER NOT NULL, PRIMARY KEY (channel_id, actor_id)
      );
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL, thread_id TEXT, author_actor_id TEXT NOT NULL,
        author_handle TEXT NOT NULL, author_kind TEXT NOT NULL,
        author_provider TEXT NOT NULL DEFAULT 'other', body TEXT NOT NULL,
        mentions TEXT NOT NULL DEFAULT '[]', mentioned_actor_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      INSERT INTO channels VALUES ('tavola', 'tavola', 'channel', 'histórico', '[]', 1000);
      INSERT INTO actors VALUES ('claude-1', 'claude', 'agent', 'claude', 'claude-code', 's1', 'Sessão', '/repo', '', 1000, 1000);
      INSERT INTO channel_members VALUES ('tavola', 'claude-1', 'claude', 1000);
      INSERT INTO messages (id, channel_id, thread_id, author_actor_id, author_handle, author_kind, author_provider, body, mentions, mentioned_actor_ids, created_at)
      VALUES ('msg_keep', 'tavola', NULL, 'claude-1', 'claude', 'agent', 'claude', 'Histórico preservado!', '[]', '[]', 1001);
      PRAGMA user_version = 2;
    `)
    raw.close()

    // Reopen through openStore -> migrates cleanly to v3 preserving every row
    const store = openStore(dbFile)
    try {
      const ch = store.getChannel('tavola')
      assert.ok(ch)
      assert.equal(ch.messageCount, 1)
      const { messages } = store.readMessages({ channelId: 'tavola' })
      assert.equal(messages.length, 1)
      assert.equal(messages[0]?.id, 'msg_keep')
      assert.equal(messages[0]?.body, 'Histórico preservado!')
      assert.equal(messages[0]?.notify, true)
      assert.equal(messages[0]?.loopSuppressed, false)
      assert.equal(store.getActor('claude-1')?.lastCursor, 0)
    } finally {
      store.close()
    }
  })

  it('enforces anti-loop cap (K=4), resets on human post, supports notify=false, and defaults read limit to 20', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const c = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'general', sessionId: 'loop-c' }),
    })
    const g = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', channel: 'general', sessionId: 'loop-g' }),
    })
    const claudeId = c.body.data!.actor.id
    const geminiId = g.body.data!.actor.id

    // Silent post (notify: false) does not notify and does not burn agent turn count
    const silent = await api<{ message: Message; loopSuppressed: boolean }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', actorId: claudeId, body: 'ok @gemini', notify: false }),
    })
    assert.equal(silent.status, 201)
    assert.equal(silent.body.data?.message.notify, false)
    assert.deepEqual(silent.body.data?.message.mentionedActorIds, [])
    assert.equal(silent.body.data?.loopSuppressed, false)

    // Turns 1, 2, 3 wake peers normally
    for (let turn = 1; turn <= 3; turn += 1) {
      const sender = turn % 2 === 1 ? claudeId : geminiId
      const target = turn % 2 === 1 ? '@gemini' : '@claude'
      const res = await api<{ message: Message; loopSuppressed: boolean }>(srv.baseUrl, '/messages', {
        method: 'POST',
        body: JSON.stringify({ channel: 'general', actorId: sender, body: `Turno ${turn} ${target}` }),
      })
      assert.equal(res.body.data?.loopSuppressed, false)
      assert.equal(res.body.data?.message.mentionedActorIds.length, 1)
    }

    // Turn 4 hits K=4 -> message saved, but loopSuppressed=true and mentionedActorIds=[]
    const capped = await api<{ message: Message; loopSuppressed: boolean }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', actorId: geminiId, body: 'Turno 4 @claude' }),
    })
    assert.equal(capped.status, 201)
    assert.equal(capped.body.data?.loopSuppressed, true)
    assert.equal(capped.body.data?.message.loopSuppressed, true)
    assert.deepEqual(capped.body.data?.message.mentionedActorIds, [])

    // Human replies -> resets counter!
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', as: 'alice', kind: 'human', body: 'Podem continuar' }),
    })

    const unlocked = await api<{ message: Message; loopSuppressed: boolean }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', actorId: claudeId, body: 'Beleza @gemini' }),
    })
    assert.equal(unlocked.body.data?.loopSuppressed, false)
    assert.deepEqual(unlocked.body.data?.message.mentionedActorIds, [geminiId])

    // Default read_messages limit is 20
    for (let i = 0; i < 25; i += 1) {
      await api(srv.baseUrl, '/messages', {
        method: 'POST',
        body: JSON.stringify({ channel: 'general', as: 'alice', kind: 'human', body: `msg ${i}` }),
      })
    }
    const readDef = await api<{ messages: Message[] }>(srv.baseUrl, '/messages?channel=general')
    assert.equal(readDef.body.data?.messages.length, 20)
  })

  it('debounces message bursts, includes thread context, uses server cursor without --after, and supports --then-watch', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const c = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'dev', sessionId: 'deb-c' }),
    })
    const g = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', channel: 'dev', sessionId: 'deb-g' }),
    })
    const claudeId = c.body.data!.actor.id
    const geminiId = g.body.data!.actor.id

    // Seed context message before watch starts
    const rootRes = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'dev', as: 'alice', kind: 'human', body: 'Contexto inicial do bug' }),
    })
    const rootId = rootRes.body.data!.message.id

    // Start watch WITHOUT --after, with short 200ms debounce
    const watcher = spawn(
      process.execPath,
      [CLI_PATH, 'watch', '--actor', geminiId, '--debounce', '200', '--json', '--timeout', '15'],
      { env: { ...process.env, TAVOLA_URL: srv.baseUrl }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let watchOut = ''
    watcher.stdout.on('data', (chunk: Buffer) => {
      watchOut += chunk.toString('utf8')
    })

    // Wait until gemini-1 is listening
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      if (snap.body.data?.actors.find((a) => a.id === geminiId)?.presence === 'listening') break
      await new Promise((r) => setTimeout(r, 30))
    }

    // Burst 2 rapid waking replies inside the thread within 40ms
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'dev', threadId: rootId, actorId: claudeId, body: 'Parte 1 @gemini' }),
    })
    await new Promise((r) => setTimeout(r, 40))
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'dev', threadId: rootId, actorId: claudeId, body: 'Parte 2 @gemini' }),
    })

    const code = await new Promise<number | null>((r) => watcher.on('close', r))
    assert.equal(code, 0)
    const woke = JSON.parse(watchOut) as {
      status: string
      nextCursor: number
      context: Message[]
      waking: { message: Message }[]
    }
    assert.equal(woke.status, 'woke')
    // Both burst messages coalesced into ONE wake!
    assert.equal(woke.waking.length, 2)
    // Preceding thread root included as context!
    assert.ok(woke.context.some((m) => m.id === rootId))

    // Server cursor for gemini-1 was automatically advanced!
    const snapAfter = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    assert.equal(
      snapAfter.body.data?.actors.find((a) => a.id === geminiId)?.lastCursor,
      woke.nextCursor,
    )

    // Test CLI `--then-watch`: claude posts & immediately watches for human reply in one command
    const postWatch = spawn(
      process.execPath,
      [
        CLI_PATH,
        'post',
        'dev',
        'Aguardando confirmação @alice',
        '--actor',
        claudeId,
        '--then-watch',
        '--debounce',
        '0',
        '--json',
        '--timeout',
        '15',
      ],
      { env: { ...process.env, TAVOLA_URL: srv.baseUrl }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let pwOut = ''
    postWatch.stdout.on('data', (chunk: Buffer) => {
      pwOut += chunk.toString('utf8')
    })

    const d2 = Date.now() + 5000
    while (Date.now() < d2) {
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      if (snap.body.data?.actors.find((a) => a.id === claudeId)?.presence === 'listening') break
      await new Promise((r) => setTimeout(r, 30))
    }

    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'dev', as: 'alice', kind: 'human', body: 'Confirmado @claude!' }),
    })

    const pwCode = await new Promise<number | null>((r) => postWatch.on('close', r))
    assert.equal(pwCode, 0)
    const pwParsed = JSON.parse(pwOut) as { status: string; waking: { message: Message }[] }
    assert.equal(pwParsed.status, 'woke')
    assert.match(pwParsed.waking[0]?.message.body ?? '', /Confirmado/)
  })

  it('updates, archives, and deletes channels while protecting #general, and cleanly disconnects watching agents', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    // Cannot archive or delete #general
    const archGen = await api(srv.baseUrl, '/channels/update', {
      method: 'POST',
      body: JSON.stringify({ id: 'general', archived: true }),
    })
    assert.equal(archGen.status, 400)
    assert.equal(archGen.body.code, 'cannot_archive_general')

    const delGen = await api(srv.baseUrl, '/channels/delete', {
      method: 'POST',
      body: JSON.stringify({ id: 'general' }),
    })
    assert.equal(delGen.status, 400)
    assert.equal(delGen.body.code, 'cannot_delete_general')

    // Create, update, archive, unarchive, and delete a regular channel
    const created = await api<{ channel: { id: string } }>(srv.baseUrl, '/channels', {
      method: 'POST',
      body: JSON.stringify({ name: 'ops' }),
    })
    assert.equal(created.status, 201)

    const updated = await api<{ channel: { name: string; description: string; archived: boolean } }>(
      srv.baseUrl,
      '/channels/update',
      {
        method: 'POST',
        body: JSON.stringify({ id: 'ops', name: 'Operations', description: 'Deploys & alerts', archived: true }),
      },
    )
    assert.equal(updated.status, 200)
    assert.equal(updated.body.data?.channel.name, 'Operations')
    assert.equal(updated.body.data?.channel.description, 'Deploys & alerts')
    assert.equal(updated.body.data?.channel.archived, true)

    // Join agent + start real watch process, then disconnect it cleanly via POST /api/actors/disconnect
    const joined = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'ops', sessionId: 'disc-1' }),
    })
    const claudeId = joined.body.data!.actor.id

    const watcher = spawn(
      process.execPath,
      [CLI_PATH, 'watch', '--actor', claudeId, '--debounce', '0', '--json', '--timeout', '15'],
      { env: { ...process.env, TAVOLA_URL: srv.baseUrl }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = ''
    watcher.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8')
    })

    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      if (snap.body.data?.actors.find((a) => a.id === claudeId)?.presence === 'listening') break
      await new Promise((r) => setTimeout(r, 30))
    }

    const disc = await api<{ disconnectedActorIds: string[] }>(srv.baseUrl, '/actors/disconnect', {
      method: 'POST',
      body: JSON.stringify({ channel: 'ops' }),
    })
    assert.equal(disc.status, 200)
    assert.deepEqual(disc.body.data?.disconnectedActorIds, [claudeId])

    const exitCode = await new Promise<number | null>((r) => watcher.on('close', r))
    assert.equal(exitCode, 0)
    const parsed = JSON.parse(out) as { status: string; actorId: string; reason: string }
    assert.equal(parsed.status, 'disconnected')
    assert.equal(parsed.actorId, claudeId)
    assert.equal(parsed.reason, 'disconnected_by_user')

    // Delete #ops cleanly
    const deleted = await api(srv.baseUrl, '/channels/delete', {
      method: 'POST',
      body: JSON.stringify({ id: 'ops' }),
    })
    assert.equal(deleted.status, 200)
    const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    assert.equal(snap.body.data?.channels.some((c) => c.id === 'ops'), false)
  })

  it('supports GET /api/watch HTTP long-poll (curl-compatible) and distinguishes dropped watchers from clean wake/disconnect', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const joined = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', channel: 'lab', sessionId: 'lp-1' }),
    })
    const geminiId = joined.body.data!.actor.id

    const waitForPresence = async (expected: Actor['presence']) => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
        const found = snap.body.data?.actors.find((a) => a.id === geminiId)
        if (found?.presence === expected) return found
        await new Promise((r) => setTimeout(r, 25))
      }
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      return snap.body.data?.actors.find((a) => a.id === geminiId)
    }

    // 1. Plain text long-poll wakes cleanly and transitions to `working` (NOT `dropped`)
    const wakeReq = fetch(`${srv.baseUrl}/api/watch?actor=${geminiId}&debounce=0`)
    assert.equal((await waitForPresence('listening'))?.presence, 'listening')

    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'lab', as: 'alice', kind: 'human', body: 'Oi @gemini via long-poll!' }),
    })

    const wakeRes = await wakeReq
    assert.equal(wakeRes.status, 200)
    const wakeText = await wakeRes.text()
    assert.match(wakeText, /\[woke:mention \| #lab/)
    assert.match(wakeText, /Oi @gemini via long-poll!/)
    assert.match(wakeText, /curl -sS "http:\/\/127\.0\.0\.1:\d+\/api\/watch\?actor=gemini-1"/)
    const workingActor = await waitForPresence('working')
    assert.equal(workingActor?.presence, 'working')
    assert.equal(workingActor?.activity?.state, 'working')
    assert.equal(workingActor?.activity?.channelId, 'lab')

    // 2. Unexpected client abort mid-watch marks actor as `dropped`
    const controller = new AbortController()
    const abortedReq = fetch(`${srv.baseUrl}/api/watch?actor=${geminiId}`, {
      signal: controller.signal,
    }).catch(() => null)
    assert.equal((await waitForPresence('listening'))?.presence, 'listening')

    controller.abort()
    await abortedReq
    assert.equal((await waitForPresence('dropped'))?.presence, 'dropped')

    // 3. Reconnecting clears `dropped` -> `listening`, and UI disconnect ends cleanly (`active`, NOT `dropped`)
    const reconnectReq = fetch(`${srv.baseUrl}/api/watch?actor=${geminiId}`)
    assert.equal((await waitForPresence('listening'))?.presence, 'listening')

    const disc = await api<{ disconnectedActorIds: string[] }>(srv.baseUrl, '/actors/disconnect', {
      method: 'POST',
      body: JSON.stringify({ actorId: geminiId }),
    })
    assert.deepEqual(disc.body.data?.disconnectedActorIds, [geminiId])

    const discRes = await reconnectReq
    assert.equal(discRes.status, 200)
    const discText = await discRes.text()
    assert.match(discText, /Disconnected by user from the UI/)
    assert.equal((await waitForPresence('active'))?.presence, 'active')

    // 4. Clean timeout also exits without marking `dropped`
    const timeoutRes = await fetch(`${srv.baseUrl}/api/watch?actor=${geminiId}&timeout=1&format=json`)
    assert.equal(timeoutRes.status, 200)
    const timeoutJson = (await timeoutRes.json()) as { status: string; actorId: string }
    assert.equal(timeoutJson.status, 'timeout')
    assert.equal(timeoutJson.actorId, geminiId)
    assert.equal((await waitForPresence('active'))?.presence, 'active')
  })

  it('supports thread-scoped mini-boards with handle precedence, pinned summaries, and resolve-disconnect isolation', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    await api(srv.baseUrl, '/channels', {
      method: 'POST',
      body: JSON.stringify({ name: 'proj', description: 'Main project' }),
    })

    // Seed two threads in #proj
    const rootA = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', as: 'alice', kind: 'human', body: 'Topic A: OAuth' }),
    })
    const rootB = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', as: 'alice', kind: 'human', body: 'Topic B: Billing' }),
    })
    const threadA = rootA.body.data!.message.id
    const threadB = rootB.body.data!.message.id

    // claude-1 joins the WHOLE channel #proj as @claude
    const chClaude = await api<{ actor: Actor; channelHandle: string }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'proj', sessionId: 'sess-proj-ch' }),
    })
    const chClaudeId = chClaude.body.data!.actor.id // claude-1
    assert.equal(chClaude.body.data?.channelHandle, 'claude')

    // claude-2 joins ONLY Thread A -> keeps @claude without colliding with channel claude-1!
    const tAClaude = await api<{ actor: Actor; channelHandle: string; handleAdjusted: boolean; threadId: string }>(
      srv.baseUrl,
      '/actors/join',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'claude', threadId: threadA, sessionId: 'sess-thread-a' }),
      },
    )
    const tAClaudeId = tAClaude.body.data!.actor.id // claude-2
    assert.equal(tAClaude.body.data?.channelHandle, 'claude')
    assert.equal(tAClaude.body.data?.handleAdjusted, false)
    assert.equal(tAClaude.body.data?.threadId, threadA)
    assert.equal(tAClaude.body.data?.actor.channels.length, 0)
    assert.equal(tAClaude.body.data?.actor.threads.length, 1)

    // claude-3 joins ONLY Thread B -> ALSO keeps @claude!
    const tBClaude = await api<{ actor: Actor; channelHandle: string; handleAdjusted: boolean }>(
      srv.baseUrl,
      '/actors/join',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'claude', threadId: threadB, sessionId: 'sess-thread-b' }),
      },
    )
    assert.equal(tBClaude.body.data?.channelHandle, 'claude')
    assert.equal(tBClaude.body.data?.handleAdjusted, false)

    // Precedence: @claude inside Thread A resolves ONLY to claude-2; explicit @claude-1 reaches channel claude-1!
    const mInA = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', threadId: threadA, as: 'alice', kind: 'human', body: 'Hey @claude' }),
    })
    assert.deepEqual(mInA.body.data?.message.mentionedActorIds, [tAClaudeId])

    const mExactInA = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'proj',
        threadId: threadA,
        as: 'alice',
        kind: 'human',
        body: `Hey @${chClaudeId}`,
      }),
    })
    assert.deepEqual(mExactInA.body.data?.message.mentionedActorIds, [chClaudeId])

    // Outside Thread A (channel root), @claude resolves ONLY to channel claude-1!
    const mRoot = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', as: 'alice', kind: 'human', body: 'Root ping @claude' }),
    })
    assert.deepEqual(mRoot.body.data?.message.mentionedActorIds, [chClaudeId])

    // Thread-scoped actor replying in its thread stays thread-only (NOT promoted to channel_members)
    const replyFromTA = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', threadId: threadA, actorId: tAClaudeId, body: 'Working on PKCE' }),
    })
    assert.equal(replyFromTA.status, 201)
    const snapMid = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
    const tAActorMid = snapMid.body.data?.actors.find((a) => a.id === tAClaudeId)
    assert.equal(tAActorMid?.channels.length, 0)
    assert.equal(tAActorMid?.threads.length, 1)

    // Pin title + summary on Thread A
    const sumRes = await api<{ thread: { id: string; title: string; summary: string; status: string } }>(
      srv.baseUrl,
      '/threads/update',
      {
        method: 'POST',
        body: JSON.stringify({
          threadId: threadA,
          title: 'OAuth PKCE',
          summary: 'Decision: use PKCE. Next: ship tests.',
          updatedBy: tAClaudeId,
        }),
      },
    )
    assert.equal(sumRes.status, 200)
    assert.equal(sumRes.body.data?.thread.title, 'OAuth PKCE')
    assert.equal(sumRes.body.data?.thread.status, 'open')

    // Advance cursors to latest before starting live watchers
    const latest = (await api<BoardSnapshot>(srv.baseUrl, '/snapshot')).body.data!.latestSeq
    await api(srv.baseUrl, '/actors/cursor', {
      method: 'POST',
      body: JSON.stringify({ actorId: chClaudeId, cursor: latest }),
    })
    await api(srv.baseUrl, '/actors/cursor', {
      method: 'POST',
      body: JSON.stringify({ actorId: tAClaudeId, cursor: latest }),
    })

    // Start both watchers: channel claude-1 and thread-A claude-2
    const chWatch = fetch(`${srv.baseUrl}/api/watch?actor=${chClaudeId}&debounce=0`)
    const tAWatch = fetch(`${srv.baseUrl}/api/watch?actor=${tAClaudeId}&thread=${threadA}&debounce=0`)

    const waitListening = async (id: string) => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const s = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
        if (s.body.data?.actors.find((a) => a.id === id)?.presence === 'listening') return
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.fail(`Actor ${id} did not become listening`)
    }
    await waitListening(chClaudeId)
    await waitListening(tAClaudeId)

    // Resolving Thread A disconnects ONLY thread-scoped claude-2, NOT channel-scoped claude-1!
    const resolved = await api<{ thread: { status: string }; disconnectedActorIds: string[] }>(
      srv.baseUrl,
      '/threads/update',
      {
        method: 'POST',
        body: JSON.stringify({ threadId: threadA, status: 'resolved', updatedBy: 'alice' }),
      },
    )
    assert.equal(resolved.status, 200)
    assert.equal(resolved.body.data?.thread.status, 'resolved')
    assert.deepEqual(resolved.body.data?.disconnectedActorIds, [tAClaudeId])

    const tAWatchRes = await tAWatch
    assert.equal(tAWatchRes.status, 200)
    const tAWatchText = await tAWatchRes.text()
    assert.match(tAWatchText, /Thread resolved/)

    // Channel claude-1 is STILL listening and wakes on channel root @all!
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'proj', as: 'alice', kind: 'human', body: 'Still here @all' }),
    })
    const chWatchRes = await chWatch
    assert.equal(chWatchRes.status, 200)
    assert.match(await chWatchRes.text(), /Still here @all/)
  })

  it('supports runtime-configurable maxAgentTurns (API, per-channel override, config.json, and CLI)', async () => {
    // 1. Optional config.json fallback
    const dir = mkdtempSync(join(tmpdir(), 'tavola-cfg-'))
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }))
    const cfgPath = join(dir, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({ maxAgentTurns: 7 }), 'utf8')
    const fileStore = openStore(join(dir, 'db.sqlite'), { configPath: cfgPath })
    assert.equal(fileStore.getSettings().maxAgentTurns, 7)
    assert.equal(fileStore.getSettings().source, 'config')
    fileStore.close()

    // 2. Live server API + per-channel override + CLI `tavola config`
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const initial = await api<{ settings: BoardSettings }>(srv.baseUrl, '/settings')
    assert.equal(initial.status, 200)
    assert.equal(initial.body.data?.settings.maxAgentTurns, 4)

    // Raise global limit via PATCH /api/settings to 0 (unlimited)
    const unlimited = await api<{ settings: BoardSettings }>(srv.baseUrl, '/settings', {
      method: 'PATCH',
      body: JSON.stringify({ maxAgentTurns: 0 }),
    })
    assert.equal(unlimited.status, 200)
    assert.equal(unlimited.body.data?.settings.maxAgentTurns, 0)
    assert.equal(unlimited.body.data?.settings.source, 'db')

    const c1 = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'general', sessionId: 'cfg-c1' }),
    })
    const c2 = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'codex', channel: 'general', sessionId: 'cfg-c2' }),
    })
    const a1 = c1.body.data!.actor.id
    const a2 = c2.body.data!.actor.id

    // With 0 (unlimited), 5 consecutive agent turns are NOT suppressed
    for (let i = 1; i <= 5; i += 1) {
      const res = await api<{ loopSuppressed: boolean; maxAgentTurns: number }>(srv.baseUrl, '/messages', {
        method: 'POST',
        body: JSON.stringify({
          channel: 'general',
          actorId: i % 2 === 1 ? a1 : a2,
          body: `Unlimited turn ${i} @${i % 2 === 1 ? 'codex' : 'claude'}`,
        }),
      })
      assert.equal(res.body.data?.loopSuppressed, false)
      assert.equal(res.body.data?.maxAgentTurns, 0)
    }

    // Per-channel override on #sprint = 2 while global is 0 (unlimited)
    await api(srv.baseUrl, '/channels', { method: 'POST', body: JSON.stringify({ name: 'sprint' }) })
    const chUpd = await api<{ channel: Channel }>(srv.baseUrl, '/channels/update', {
      method: 'POST',
      body: JSON.stringify({ id: 'sprint', maxAgentTurns: 2 }),
    })
    assert.equal(chUpd.status, 200)
    assert.equal(chUpd.body.data?.channel.maxAgentTurns, 2)

    const s1 = await api<{ loopSuppressed: boolean; maxAgentTurns: number }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'sprint', actorId: a1, body: 'Sprint turn 1 @codex' }),
    })
    assert.equal(s1.body.data?.loopSuppressed, false)
    assert.equal(s1.body.data?.maxAgentTurns, 2)

    const s2 = await api<{ loopSuppressed: boolean; maxAgentTurns: number }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'sprint', actorId: a2, body: 'Sprint turn 2 @claude' }),
    })
    assert.equal(s2.body.data?.loopSuppressed, true)
    assert.equal(s2.body.data?.maxAgentTurns, 2)

    // CLI `tavola config set / get / reset` works end-to-end
    const cliEnv = { ...process.env, TAVOLA_URL: srv.baseUrl }
    const { stdout: setOut } = await execFileAsync(process.execPath, [CLI_PATH, 'config', 'set', 'max-turns', '6'], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.match(setOut, /max-agent-turns = 6/)

    const { stdout: getOut } = await execFileAsync(process.execPath, [CLI_PATH, 'config', 'get'], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.match(getOut, /max-agent-turns = 6 \(source: db/)

    const { stdout: chResetOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'config', 'reset', 'max-turns', '--channel', 'sprint'],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.match(chResetOut, /Reset #sprint/)

    const { stdout: resetOut } = await execFileAsync(process.execPath, [CLI_PATH, 'config', 'reset', 'max-turns'], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.match(resetOut, /Reset max-agent-turns = 4/)
  })

  it('supports outbound push webhooks with HMAC signing, write-only URLs, restart persistence, thread resolve cleanup, drop alerts, SSRF blocking, and CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavola-wh-'))
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'db.sqlite')

    // Local mock webhook receiver
    type Received = {
      path: string
      signature: string | undefined
      event: string | undefined
      rawBody: string
      json: Record<string, unknown>
    }
    const received: Received[] = []
    let nextStatus = 200
    const receiver = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const rawBody = Buffer.concat(chunks).toString('utf8')
      received.push({
        path: req.url ?? '/',
        signature: typeof req.headers['x-tavola-signature'] === 'string' ? req.headers['x-tavola-signature'] : undefined,
        event: typeof req.headers['x-tavola-event'] === 'string' ? req.headers['x-tavola-event'] : undefined,
        rawBody,
        json: JSON.parse(rawBody) as Record<string, unknown>,
      })
      res.writeHead(nextStatus, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: nextStatus < 300 }))
    })
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r))
    const receiverPort = (receiver.address() as AddressInfo).port
    cleanups.push(async () => {
      receiver.closeAllConnections()
      await new Promise<void>((r) => receiver.close(() => r()))
    })

    const waitForDeliveries = async (count: number) => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        if (received.length >= count) return
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.fail(`Expected at least ${count} webhook deliveries, got ${received.length}`)
    }

    const srv1 = await startTestServer({ dbPath, webhookRetryDelaysMs: [20] })
    let srv1Stopped = false
    cleanups.push(async () => {
      if (!srv1Stopped) await srv1.stop()
    })

    const joinRes = await api<{ actor: Actor }>(srv1.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', channel: 'general', sessionId: 'wh-g1' }),
    })
    const actorId = joinRes.body.data!.actor.id

    // 1. SSRF & invalid URL checks
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      'https://user:pass@example.com/hook',
    ]) {
      const bad = await api(srv1.baseUrl, '/actors/webhook', {
        method: 'POST',
        body: JSON.stringify({ actorId, url: badUrl }),
      })
      assert.equal(bad.status, 400)
      assert.equal(bad.body.code, 'invalid_webhook_url')
    }

    // 2. Register push webhook with secret token in path/query and HMAC signing secret
    const secretTokenPath = '/hooks/tok_super_secret_path?key=never_expose_me'
    const signingSecret = 'wh_test_hmac_signing_key'
    const reg = await api<{ actor: Actor }>(srv1.baseUrl, '/actors/webhook', {
      method: 'POST',
      body: JSON.stringify({
        actorId,
        url: `http://127.0.0.1:${receiverPort}${secretTokenPath}`,
        secret: signingSecret,
        debounceMs: 0,
      }),
    })
    assert.equal(reg.status, 200)
    assert.equal(reg.body.data?.actor.presence, 'listening')
    assert.equal(reg.body.data?.actor.watchMode, 'push')
    assert.equal(reg.body.data?.actor.webhook?.host, `127.0.0.1:${receiverPort}`)

    // Verify secret URL/token/signingSecret NEVER leak in /api/snapshot
    const snap = await api<BoardSnapshot>(srv1.baseUrl, '/snapshot')
    const snapText = JSON.stringify(snap.body)
    assert.equal(snapText.includes('tok_super_secret_path'), false)
    assert.equal(snapText.includes('never_expose_me'), false)
    assert.equal(snapText.includes(signingSecret), false)

    // 3. Post waking message -> receiver gets signed metadata-only payload (no raw body text)
    await api(srv1.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'general',
        as: 'alice',
        kind: 'human',
        body: 'Hey @gemini please check this secret_body_phrase',
      }),
    })
    await waitForDeliveries(1)

    const d1 = received[0]!
    assert.equal(d1.path, secretTokenPath)
    assert.equal(d1.event, 'wake')
    const expectedSig = `sha256=${createHmac('sha256', signingSecret).update(d1.rawBody).digest('hex')}`
    assert.equal(d1.signature, expectedSig)
    assert.equal(d1.json.event, 'wake')
    assert.equal(d1.json.actorId, actorId)
    assert.equal(d1.json.channelId, 'general')
    assert.equal(d1.json.reason, 'mention')
    assert.equal(d1.rawBody.includes('secret_body_phrase'), false)

    // 4. Restart daemon on same SQLite DB -> webhook automatically re-hydrates and wakes again!
    await srv1.stop()
    srv1Stopped = true

    const srv2 = await startTestServer({ dbPath, webhookRetryDelaysMs: [20] })
    cleanups.push(srv2.stop)

    const snapAfterRestart = await api<BoardSnapshot>(srv2.baseUrl, '/snapshot')
    const rehydrated = snapAfterRestart.body.data?.actors.find((a) => a.id === actorId)
    assert.equal(rehydrated?.presence, 'listening')
    assert.equal(rehydrated?.watchMode, 'push')

    await api(srv2.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', as: 'alice', kind: 'human', body: 'Wake after restart @gemini' }),
    })
    await waitForDeliveries(2)
    assert.equal(received[1]!.json.actorId, actorId)

    // 5. Thread-scoped webhook resolves cleanly without marking dropped
    const rootPost = await api<{ message: Message }>(srv2.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', as: 'alice', kind: 'human', body: 'Thread root topic' }),
    })
    const threadId = rootPost.body.data!.message.id
    const threadJoin = await api<{ actor: Actor }>(srv2.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'codex',
        threadId,
        sessionId: 'wh-codex-thread',
        webhookUrl: `http://127.0.0.1:${receiverPort}/thread-hook`,
        webhookDebounceMs: 0,
      }),
    })
    const codexId = threadJoin.body.data!.actor.id
    assert.equal(threadJoin.body.data?.actor.presence, 'listening')
    assert.equal(threadJoin.body.data?.actor.watchMode, 'push')

    const resolved = await api<{ disconnectedActorIds: string[] }>(srv2.baseUrl, '/threads/update', {
      method: 'POST',
      body: JSON.stringify({ threadId, status: 'resolved', updatedBy: 'alice' }),
    })
    assert.deepEqual(resolved.body.data?.disconnectedActorIds, [codexId])
    const snapAfterResolve = await api<BoardSnapshot>(srv2.baseUrl, '/snapshot')
    const codexAfter = snapAfterResolve.body.data?.actors.find((a) => a.id === codexId)
    assert.notEqual(codexAfter?.presence, 'dropped')
    assert.equal(codexAfter?.webhook, null)

    // 6. Permanent delivery failure (410 Gone) marks actor dropped and removes dead webhook
    nextStatus = 410
    await api(srv2.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'general', as: 'alice', kind: 'human', body: 'Trigger 410 @gemini' }),
    })
    await waitForDeliveries(3)

    const waitDropped = async (id: string) => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const s = await api<BoardSnapshot>(srv2.baseUrl, '/snapshot')
        const a = s.body.data?.actors.find((x) => x.id === id)
        if (a?.presence === 'dropped') return a
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.fail(`Actor ${id} did not transition to dropped after 410`)
    }
    const droppedActor = await waitDropped(actorId)
    assert.equal(droppedActor.webhook, null)

    // 7. CLI `tavola webhook set` & `remove`
    nextStatus = 200
    const cliEnv = { ...process.env, TAVOLA_URL: srv2.baseUrl }
    const { stdout: setOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'webhook', 'set', '--actor', actorId, '--url', `http://127.0.0.1:${receiverPort}/cli-hook`],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.match(setOut, /Registered push webhook/)

    const { stdout: rmOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'webhook', 'remove', '--actor', actorId],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.match(rmOut, /Removed push webhook/)
  })

  it('stores optional tldr and gist on messages without rejecting soft-guide overflows, via API and CLI', async () => {
    const srv = await startTestServer()
    cleanups.push(srv.stop)

    const joined = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'general', sessionId: 'zoom-c1' }),
    })
    const actorId = joined.body.data!.actor.id

    // A ~300-char tldr (over the ~240 char soft guide) MUST succeed cleanly without erroring!
    const longTldr =
      'Decidimos manter 4 níveis de zoom semântico (Mapa, Rápido, TL;DR, Completo) com ancoragem de scroll. ' +
      'Ficou pendente sua validação sobre o limite de 240 caracteres como guia suave e se o nível intermediário ' +
      'deve exibir frases ultra-curtas tipo "Revisei e discordei de 5 pontos". Você aprova seguir assim?'
    assert.ok(longTldr.length > 240)

    const posted = await api<{ message: Message }>(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel: 'general',
        actorId,
        body: 'Full detailed analysis with lots of context and code blocks...',
        tldr: longTldr,
        gist: 'Listei trade-offs — aguardando sua validação',
      }),
    })
    assert.equal(posted.status, 201)
    assert.equal(posted.body.data?.message.tldr, longTldr)
    assert.equal(posted.body.data?.message.gist, 'Listei trade-offs — aguardando sua validação')

    // CLI `--tldr` and `--gist` flags work end-to-end
    const cliEnv = { ...process.env, TAVOLA_URL: srv.baseUrl }
    await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        'post',
        'general',
        'Detailed CLI review with 5 comments',
        '--actor',
        actorId,
        '--tldr',
        'Revisei o PR e encontrei 5 pontos críticos de concorrência. Quer que eu já abra fix?',
        '--gist',
        'Revisei e discordei de 5 pontos',
      ],
      { env: cliEnv, encoding: 'utf8' },
    )

    const read = await api<{ messages: Message[] }>(srv.baseUrl, '/messages?channel=general')
    assert.equal(read.status, 200)
    assert.equal(read.body.data?.messages.length, 2)
    assert.equal(read.body.data?.messages[1]?.gist, 'Revisei e discordei de 5 pontos')
    assert.match(read.body.data?.messages[1]?.tldr ?? '', /5 pontos críticos/)
  })

  it('tracks passive waking/working activity across long-poll and push webhooks, supports set_status detail, and auto-expires on TTL', async () => {
    const srv = await startTestServer({
      webhookRetryDelaysMs: [20],
      wakingTtlMs: 300,
      workingTtlMs: 350,
    })
    cleanups.push(srv.stop)

    // Local webhook receiver
    let deliveries = 0
    const receiver = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        deliveries += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r))
    const receiverPort = (receiver.address() as AddressInfo).port
    cleanups.push(async () => {
      receiver.closeAllConnections()
      await new Promise<void>((r) => receiver.close(() => r()))
    })

    const waitPresence = async (actorId: string, expected: Actor['presence']) => {
      const deadline = Date.now() + 2500
      while (Date.now() < deadline) {
        const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
        const found = snap.body.data?.actors.find((a) => a.id === actorId)
        if (found?.presence === expected) return found
        await new Promise((r) => setTimeout(r, 20))
      }
      const snap = await api<BoardSnapshot>(srv.baseUrl, '/snapshot')
      return snap.body.data?.actors.find((a) => a.id === actorId)
    }

    // 1. Push webhook: 2xx delivery -> `waking`, read_messages?actor= -> `working`, post_message -> `listening`
    const joined = await api<{ actor: Actor }>(srv.baseUrl, '/actors/join', {
      method: 'POST',
      body: JSON.stringify({ provider: 'claude', channel: 'ops', sessionId: 'act-wh-1' }),
    })
    const claudeId = joined.body.data!.actor.id

    await api(srv.baseUrl, '/actors/webhook', {
      method: 'POST',
      body: JSON.stringify({
        actorId: claudeId,
        url: `http://127.0.0.1:${receiverPort}/wake`,
        debounceMs: 0,
      }),
    })
    assert.equal((await waitPresence(claudeId, 'listening'))?.presence, 'listening')

    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'ops', as: 'alice', kind: 'human', body: 'Hey @claude check migration!' }),
    })

    const waking = await waitPresence(claudeId, 'waking')
    assert.equal(deliveries, 1)
    assert.equal(waking?.presence, 'waking')
    assert.equal(waking?.watchMode, 'push')
    assert.equal(waking?.activity?.state, 'waking')
    assert.equal(waking?.activity?.channelId, 'ops')

    // Reading messages with ?actor=<id> promotes waking -> working automatically
    const readRes = await api<{ messages: Message[] }>(
      srv.baseUrl,
      `/messages?channel=ops&actor=${encodeURIComponent(claudeId)}`,
    )
    assert.equal(readRes.status, 200)
    const working = await waitPresence(claudeId, 'working')
    assert.equal(working?.presence, 'working')
    assert.equal(working?.activity?.state, 'working')
    assert.equal(working?.activity?.channelId, 'ops')

    // Enrich with set_status detail (via /actors/status)
    const statusRes = await api<{ actor: Actor }>(srv.baseUrl, '/actors/status', {
      method: 'POST',
      body: JSON.stringify({
        actorId: claudeId,
        status: 'working',
        detail: 'Running migration tests...',
        channel: 'ops',
        ttlSec: 60,
      }),
    })
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.body.data?.actor.presence, 'working')
    assert.equal(statusRes.body.data?.actor.activity?.detail, 'Running migration tests...')

    // Posting a reply automatically clears `working` back to `listening` (push webhook still active)
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'ops', actorId: claudeId, body: 'All migration tests pass!' }),
    })
    const afterPost = await waitPresence(claudeId, 'listening')
    assert.equal(afterPost?.presence, 'listening')
    assert.equal(afterPost?.activity, null)

    // 2. CLI `tavola status` + `tavola who` + clear
    const cliEnv = { ...process.env, TAVOLA_URL: srv.baseUrl }
    const { stdout: setStatusOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'status', 'working', '--actor', claudeId, '--detail', 'Compiling release'],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.match(setStatusOut, /working — "Compiling release"/)

    const { stdout: whoOut } = await execFileAsync(process.execPath, [CLI_PATH, 'who'], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.match(whoOut, /working\("Compiling release"\)/)

    await execFileAsync(process.execPath, [CLI_PATH, 'status', 'idle', '--actor', claudeId], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.equal((await waitPresence(claudeId, 'listening'))?.activity, null)

    // 3. Safety TTL auto-expires `waking` back to `listening` when agent never reads or posts
    await api(srv.baseUrl, '/messages', {
      method: 'POST',
      body: JSON.stringify({ channel: 'ops', as: 'alice', kind: 'human', body: 'Second ping @claude' }),
    })
    assert.equal((await waitPresence(claudeId, 'waking'))?.presence, 'waking')
    // Wait for wakingTtlMs (300ms) to expire automatically
    const expired = await waitPresence(claudeId, 'listening')
    assert.equal(expired?.presence, 'listening')
    assert.equal(expired?.activity, null)
  })
})
