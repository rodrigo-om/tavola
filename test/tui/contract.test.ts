import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { createClient } from '../../cli/tui/client.ts'
import { createTavola } from '../../server/board.ts'
import type { BoardEvent } from '../../shared/types.ts'

/**
 * Contract test: exercises every daemon route the TUI depends on through cli/tui/client.ts.
 * If upstream changes one of these routes or payload shapes, this fails after a rebase.
 */
describe('tui client ↔ daemon contract', () => {
  const tavola = createTavola({ dbPath: ':memory:' })
  const server = createServer(async (req, res) => {
    if (!(await tavola.handleRequest(req, res, { prefix: '/api' }))) {
      res.writeHead(404)
      res.end()
    }
  })
  let baseUrl = ''

  before(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    tavola.close()
  })

  it('reads info and snapshot, posts as a human, threads, DMs and receives SSE events', async () => {
    const client = createClient(baseUrl, { handle: 'tester' })

    const info = await client.info()
    assert.equal(typeof info.defaultHandle, 'string')

    const events: BoardEvent[] = []
    let connected = false
    const stop = client.subscribe(
      (e) => events.push(e),
      (c) => {
        connected = c
      },
    )
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 100 && !pred(); i += 1) await new Promise((r) => setTimeout(r, 20))
      assert.ok(pred(), 'condition not met in time')
    }
    await waitFor(() => connected)

    const root = await client.postMessage({ channel: 'general', body: 'hello from the tui' })
    assert.equal(root.message.authorKind, 'human')
    assert.equal(root.message.authorHandle, 'tester')
    assert.equal(root.channel.id, 'general')

    const reply = await client.postMessage({ channel: 'general', threadId: root.message.id, body: 'a reply' })
    assert.equal(reply.message.threadId, root.message.id)

    const snap = await client.snapshot()
    assert.ok(snap.channels.some((c) => c.id === 'general'))
    assert.ok(snap.actors.some((a) => a.handle === 'tester' && a.kind === 'human'))
    assert.ok(snap.latestSeq >= reply.message.seq)

    const page = await client.messages({ channel: 'general', limit: 1 })
    assert.deepEqual(page.messages.map((m) => m.id), [reply.message.id])
    const older = await client.messages({ channel: 'general', before: reply.message.seq, limit: 10 })
    assert.deepEqual(older.messages.map((m) => m.id), [root.message.id])
    const thread = await client.messages({ thread: root.message.id })
    assert.deepEqual(thread.messages.map((m) => m.id), [root.message.id, reply.message.id])

    const resolved = await client.updateThread({ threadId: root.message.id, status: 'resolved' })
    assert.equal(resolved.thread.status, 'resolved')
    assert.ok(Array.isArray(resolved.disconnectedActorIds))

    // DM a second participant by handle.
    const other = createClient(baseUrl, { handle: 'buddy' })
    await other.postMessage({ channel: 'general', body: 'hi' })
    const dm = await client.postMessage({ to: 'buddy', body: 'psst' })
    assert.equal(dm.channel.kind, 'dm')
    assert.ok(dm.channel.dmActorIds.length === 2)

    await waitFor(() => events.some((e) => e.type === 'thread.updated'))
    const types = new Set(events.map((e) => e.type))
    for (const t of ['message.posted', 'actor.updated', 'thread.updated'] as const) assert.ok(types.has(t), `missing ${t}`)
    const posted = events.find((e) => e.type === 'message.posted')
    assert.ok(posted && posted.type === 'message.posted' && typeof posted.message.seq === 'number')

    stop()
  })

  it('manages channels, settings and agent connections', async () => {
    const client = createClient(baseUrl, { handle: 'tester' })

    const made = await client.createChannel('ops', 'on call')
    assert.deepEqual([made.created, made.channel.id, made.channel.description], [true, 'ops', 'on call'])
    assert.equal((await client.createChannel('ops')).created, false)
    const renamed = await client.updateChannel({ id: 'ops', name: 'Operations', maxAgentTurns: 2 })
    assert.deepEqual([renamed.channel.id, renamed.channel.name, renamed.channel.maxAgentTurns], ['ops', 'Operations', 2])
    assert.equal((await client.updateChannel({ id: 'ops', archived: true })).channel.archived, true)
    assert.equal((await client.updateChannel({ id: 'ops', maxAgentTurns: null })).channel.maxAgentTurns, null)

    const before = (await client.settings()).settings.maxAgentTurns
    assert.equal((await client.updateSettings({ maxAgentTurns: 9 })).settings.maxAgentTurns, 9)
    assert.equal((await client.updateSettings({ maxAgentTurns: null })).settings.maxAgentTurns, before)

    const first = await client.postMessage({ channel: 'ops', body: 'one' })
    const second = await client.postMessage({ channel: 'ops', body: 'two' })
    const newer = await client.messages({ channel: 'ops', after: first.message.seq })
    assert.deepEqual(newer.messages.map((m) => m.id), [second.message.id])

    // An agent that is really listening gets released.
    tavola.store.joinActor({ actorId: 'codex-1', handle: 'codex', channel: 'ops', kind: 'agent', provider: 'codex' })
    for (const target of [{ actorId: 'codex-1' }, { channel: 'ops' }]) {
      const watching = fetch(`${baseUrl}/api/watch?actor=codex-1`).then((r) => r.text())
      for (let i = 0; i < 100 && tavola.snapshot().actors.find((a) => a.id === 'codex-1')?.presence !== 'listening'; i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.deepEqual((await client.disconnect(target)).disconnectedActorIds, ['codex-1'])
      await watching
    }
    assert.deepEqual((await client.disconnect({ threadId: first.message.id })).disconnectedActorIds, [])

    tavola.store.joinActor({ actorId: 'codex-1', handle: 'codex', channel: 'ops', threadId: first.message.id, kind: 'agent', provider: 'codex' })
    const codex = async () => (await client.snapshot()).actors.find((a) => a.id === 'codex-1')!
    assert.equal((await codex()).threads.length, 1)
    await client.removeAgent('codex-1', { threadId: first.message.id })
    assert.deepEqual([(await codex()).threads.length, (await codex()).channels.some((c) => c.channelId === 'ops')], [0, true])
    await client.removeAgent('codex-1', { channel: 'ops' })
    assert.equal((await codex()).channels.some((c) => c.channelId === 'ops'), false)

    const titled = await client.updateThread({ threadId: first.message.id, title: 'Plan', summary: 'a\nb' })
    assert.deepEqual([titled.thread.title, titled.thread.summary], ['Plan', 'a\nb'])
    const cleared = await client.updateThread({ threadId: first.message.id, title: '' })
    assert.deepEqual([cleared.thread.title, cleared.thread.summary], ['', 'a\nb'])

    assert.equal((await client.deleteChannel('ops')).channelId, 'ops')
    assert.ok(!(await client.snapshot()).channels.some((c) => c.id === 'ops'))
    await assert.rejects(client.deleteChannel('general'), /cannot be deleted/)
  })
})
