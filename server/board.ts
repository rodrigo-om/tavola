import type { IncomingMessage, ServerResponse } from 'node:http'
import { userInfo } from 'node:os'
import { BIN_ENTRY, MCP_ENTRY } from './paths.ts'
import {
  formatWatchNotice,
  isDmChannelId,
  normalizeHandle,
  parseDmActorIds,
  parseProvider,
  shouldWake,
} from '../shared/protocol.ts'
import type {
  BoardEvent,
  Channel,
  Message,
  ParticipantKind,
  Provider,
  ThreadStatus,
} from '../shared/types.ts'
import { createBus } from './bus.ts'
import { openStore } from './db.ts'
import { createWebhookManager, validateWebhookUrl } from './webhooks.ts'

const MAX_BODY_BYTES = 256 * 1024
const MAX_WATCH_CONTEXT_MESSAGES = 8
const MCP_PATH = MCP_ENTRY
const CLI_PATH = BIN_ENTRY

const detectDefaultHandle = (): string => {
  try {
    return normalizeHandle(userInfo().username) ?? 'human'
  } catch {
    return 'human'
  }
}

const readJsonBody = async (
  req: IncomingMessage,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> => {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Request body too large.' }
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return { ok: true, data: {} }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'JSON body must be an object.' }
    }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body.' }
  }
}

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

const sendText = (res: ServerResponse, status: number, text: string) => {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const optionalInt = (raw: string | null): number | undefined => {
  if (raw === null || raw === '') return undefined
  const num = Number.parseInt(raw, 10)
  return Number.isFinite(num) && num >= 0 ? num : undefined
}

const optionalBool = (raw: string | null): boolean => {
  if (!raw) return false
  const v = raw.toLowerCase()
  return v === '1' || v === 'true' || v === 'yes'
}

export type TavolaOptions = {
  dbPath: string
  now?: () => number
  maxAgentTurns?: number
  configPath?: string
  webhookRetryDelaysMs?: readonly number[]
  webhookTimeoutMs?: number
  workingTtlMs?: number
  wakingTtlMs?: number
}

export type Tavola = ReturnType<typeof createTavola>

/**
 * Self-contained Távola board instance (SQLite store + SSE event bus + embeddable HTTP handler).
 * Mount inside another Node HTTP server with `handleRequest(req, res, { prefix: '/api/tavola' })`.
 */
export const createTavola = (options: TavolaOptions) => {
  const now = options.now ?? Date.now
  const store = openStore(options.dbPath, {
    now,
    maxAgentTurns: options.maxAgentTurns,
    configPath: options.configPath,
  })
  const bus = createBus({
    now,
    defaultWorkingTtlMs: options.workingTtlMs,
    defaultWakingTtlMs: options.wakingTtlMs,
    onActivityExpired: (actorId) => {
      const updated = store.getActor(actorId)
      if (updated) {
        bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
      }
    },
  })

  const snapshot = () => ({
    channels: store.listChannels(),
    threads: store.listThreads(),
    actors: store.listActors().map((a) => bus.withPresence(a, now())),
    latestSeq: store.latestSeq(),
    maxAgentTurns: store.maxAgentTurns,
  })

  const channelMeta = (channelId: string): Pick<Channel, 'id' | 'kind' | 'dmActorIds'> => {
    const found = store.getChannel(channelId)
    if (found) return found
    if (isDmChannelId(channelId)) {
      return { id: channelId, kind: 'dm', dmActorIds: parseDmActorIds(channelId) }
    }
    return { id: channelId, kind: 'channel', dmActorIds: [] }
  }

  const webhooks = createWebhookManager({
    store,
    bus,
    now,
    channelMeta,
    retryDelaysMs: options.webhookRetryDelaysMs,
    deliveryTimeoutMs: options.webhookTimeoutMs,
  })
  webhooks.hydrate()

  /**
   * Gathers recent preceding thread/channel context directly from SQLite so wake responses
   * include enough context for most turns without an extra `read_messages` round-trip.
   */
  const collectWakeContext = (
    waking: readonly { message: Message; reason: string }[],
    ambient: readonly Message[],
  ): Message[] => {
    const wakingIds = new Set(waking.map((w) => w.message.id))
    const byId = new Map<string, Message>()

    for (const m of ambient) {
      if (!wakingIds.has(m.id)) byId.set(m.id, m)
    }

    const fetchedThreads = new Set<string>()
    const fetchedChannels = new Set<string>()

    for (const { message } of waking) {
      if (message.threadId) {
        const key = `${message.channelId}:${message.threadId}`
        if (fetchedThreads.has(key)) continue
        fetchedThreads.add(key)
        const res = store.readMessages({
          channelId: message.channelId,
          threadId: message.threadId,
          limit: 10,
        })
        const nonWaking = res.messages.filter((m) => !wakingIds.has(m.id))
        const root = nonWaking.find((m) => m.id === message.threadId)
        const recent = nonWaking.slice(-5)
        if (root) byId.set(root.id, root)
        for (const m of recent) byId.set(m.id, m)
      } else if (!fetchedChannels.has(message.channelId)) {
        fetchedChannels.add(message.channelId)
        const res = store.readMessages({
          channelId: message.channelId,
          beforeSeq: message.seq,
          limit: 5,
        })
        for (const m of res.messages) {
          if (!wakingIds.has(m.id)) byId.set(m.id, m)
        }
      }
    }

    return [...byId.values()]
      .sort((a, b) => a.seq - b.seq)
      .slice(-MAX_WATCH_CONTEXT_MESSAGES)
  }

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    opts: { prefix?: string } = {},
  ): Promise<boolean> => {
    const prefix = (opts.prefix ?? '/api').replace(/\/$/, '')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      return false
    }

    const path = url.pathname.slice(prefix.length) || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, { ok: true, latestSeq: store.latestSeq(), maxAgentTurns: store.maxAgentTurns })
      return true
    }

    if (method === 'GET' && path === '/info') {
      sendJson(res, 200, {
        ok: true,
        data: {
          mcpPath: MCP_PATH,
          cliPath: CLI_PATH,
          defaultHandle: detectDefaultHandle(),
          maxAgentTurns: store.maxAgentTurns,
        },
      })
      return true
    }

    if (method === 'GET' && path === '/snapshot') {
      sendJson(res, 200, { ok: true, data: snapshot() })
      return true
    }

    if (method === 'GET' && path === '/settings') {
      sendJson(res, 200, { ok: true, data: { settings: store.getSettings() } })
      return true
    }

    if ((method === 'PATCH' || method === 'POST') && path === '/settings') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const rawTurns = parsed.data.maxAgentTurns
      if (rawTurns !== undefined && rawTurns !== null && typeof rawTurns !== 'number') {
        sendJson(res, 400, {
          ok: false,
          status: 400,
          code: 'invalid_max_agent_turns',
          error: 'maxAgentTurns must be a number (0 = unlimited) or null (reset to default).',
        })
        return true
      }
      const result = store.updateSettings({
        maxAgentTurns: rawTurns as number | null | undefined,
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      bus.publish({ type: 'settings.updated', settings: result.data.settings })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && path === '/channels') {
      sendJson(res, 200, { ok: true, data: { channels: store.listChannels(), latestSeq: store.latestSeq() } })
      return true
    }

    if (method === 'POST' && path === '/channels') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const name = optionalString(parsed.data.name)
      if (!name) {
        sendJson(res, 400, { ok: false, status: 400, error: 'Missing channel name.' })
        return true
      }
      const result = store.createChannel({
        name,
        description: optionalString(parsed.data.description),
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      if (result.data.created) {
        bus.publish({ type: 'channel.created', channel: result.data.channel })
      }
      sendJson(res, result.data.created ? 201 : 200, result)
      return true
    }

    if (method === 'POST' && path === '/channels/update') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const id = optionalString(parsed.data.id)
      if (!id) {
        sendJson(res, 400, { ok: false, status: 400, error: 'Missing channel id.' })
        return true
      }
      const rawMaxTurns = parsed.data.maxAgentTurns
      if (rawMaxTurns !== undefined && rawMaxTurns !== null && typeof rawMaxTurns !== 'number') {
        sendJson(res, 400, {
          ok: false,
          status: 400,
          code: 'invalid_max_agent_turns',
          error: 'maxAgentTurns must be a number (0 = unlimited) or null (inherit global).',
        })
        return true
      }
      const result = store.updateChannel({
        id,
        name: optionalString(parsed.data.name),
        description: optionalString(parsed.data.description),
        archived: typeof parsed.data.archived === 'boolean' ? parsed.data.archived : undefined,
        maxAgentTurns: rawMaxTurns as number | null | undefined,
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      bus.publish({ type: 'channel.updated', channel: result.data.channel })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && path === '/channels/delete') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const id = optionalString(parsed.data.id)
      if (!id) {
        sendJson(res, 400, { ok: false, status: 400, error: 'Missing channel id.' })
        return true
      }
      const result = store.deleteChannel(id)
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      for (const actorId of result.data.affectedActorIds) {
        const actor = store.getActor(actorId)
        if (actor) bus.publish({ type: 'actor.updated', actor: bus.withPresence(actor, now()) })
      }
      bus.publish({ type: 'channel.deleted', channelId: id })
      sendJson(res, 200, { ok: true, data: { channelId: id } })
      return true
    }

    if (method === 'GET' && path === '/threads') {
      const channelId = url.searchParams.get('channel') ?? undefined
      sendJson(res, 200, { ok: true, data: { threads: store.listThreads(channelId) } })
      return true
    }

    if (method === 'POST' && path === '/threads/update') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const threadId = optionalString(parsed.data.threadId) ?? optionalString(parsed.data.id)
      if (!threadId) {
        sendJson(res, 400, { ok: false, status: 400, error: 'Missing `threadId`.' })
        return true
      }
      const rawStatus = optionalString(parsed.data.status)
      const status: ThreadStatus | undefined =
        rawStatus === 'open' || rawStatus === 'resolved' ? rawStatus : undefined

      const result = store.upsertThreadMeta({
        threadId,
        title: optionalString(parsed.data.title),
        summary: optionalString(parsed.data.summary),
        status,
        updatedBy: optionalString(parsed.data.updatedBy),
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      const { thread } = result.data
      bus.publish({ type: 'thread.updated', thread })

      let disconnectedActorIds: string[] = []
      if (status === 'resolved' || parsed.data.disconnect === true) {
        disconnectedActorIds = bus.disconnectThread(thread.id, 'thread_resolved')
        for (const id of disconnectedActorIds) {
          const updated = store.getActor(id)
          if (updated) {
            bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
          }
        }
      }

      sendJson(res, 200, { ok: true, data: { thread, disconnectedActorIds } })
      return true
    }

    if (method === 'GET' && path === '/actors') {
      const ts = now()
      const actors = store.listActors().map((a) => bus.withPresence(a, ts))
      sendJson(res, 200, { ok: true, data: { actors, latestSeq: store.latestSeq() } })
      return true
    }

    if (method === 'POST' && path === '/actors/join') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const rawKind = optionalString(parsed.data.kind)
      const kind: ParticipantKind | undefined = rawKind === 'human' || rawKind === 'agent' ? rawKind : undefined
      const rawProvider = optionalString(parsed.data.provider)
      const provider: Provider | undefined = rawProvider ? parseProvider(rawProvider) : undefined
      const webhookUrl = optionalString(parsed.data.webhookUrl)?.trim()
      if (webhookUrl) {
        const check = validateWebhookUrl(webhookUrl)
        if (!check.ok) {
          sendJson(res, 400, { ok: false, status: 400, code: 'invalid_webhook_url', error: check.error })
          return true
        }
      }

      const result = store.joinActor({
        actorId: optionalString(parsed.data.actorId),
        handle: optionalString(parsed.data.handle),
        channel: optionalString(parsed.data.channel),
        threadId: optionalString(parsed.data.threadId),
        kind,
        provider,
        harness: optionalString(parsed.data.harness),
        sessionId: optionalString(parsed.data.sessionId),
        sessionName: optionalString(parsed.data.sessionName),
        cwd: optionalString(parsed.data.cwd),
        role: optionalString(parsed.data.role),
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }
      const {
        actor: storedActor,
        channel,
        channelCreated,
        channelHandle,
        handleAdjusted,
        threadId,
        thread,
      } = result.data
      bus.clearDropped(storedActor.id)
      if (webhookUrl) {
        webhooks.register({
          actorId: storedActor.id,
          url: webhookUrl,
          secret: optionalString(parsed.data.webhookSecret),
          channelFilter: threadId ? null : optionalString(parsed.data.webhookChannel) ?? null,
          threadFilter: threadId,
          watchAll: parsed.data.webhookAll === true,
          debounceMs:
            typeof parsed.data.webhookDebounceMs === 'number' ? parsed.data.webhookDebounceMs : undefined,
        })
      }
      const latestStored = store.getActor(storedActor.id) ?? storedActor
      const actor = bus.withPresence(latestStored, now())
      if (channelCreated) {
        bus.publish({ type: 'channel.created', channel })
      }
      bus.publish({ type: 'actor.updated', actor })
      sendJson(res, 200, {
        ok: true,
        data: {
          actor,
          channel,
          channelHandle,
          handleAdjusted,
          threadId,
          thread,
          channels: store.listChannels(),
          threads: store.listThreads(),
          actors: store.listActors().map((a) => bus.withPresence(a, now())),
          latestSeq: store.latestSeq(),
        },
      })
      return true
    }

    if (method === 'POST' && path === '/actors/leave') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const actorId = optionalString(parsed.data.actorId)
      const channel = optionalString(parsed.data.channel)
      const threadId = optionalString(parsed.data.threadId)
      if (!actorId || (!channel && !threadId)) {
        sendJson(res, 400, { ok: false, status: 400, error: '`actorId` and (`channel` or `threadId`) are required.' })
        return true
      }
      const updated = threadId
        ? store.leaveThread(actorId, threadId)
        : store.leaveChannel(actorId, channel!)
      if (!updated) {
        sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
        return true
      }
      bus.clearDropped(updated.id)
      webhooks.handleActorLeft(updated.id, { channelId: channel, threadId })
      const refreshed = store.getActor(updated.id) ?? updated
      const actor = bus.withPresence(refreshed, now())
      bus.publish({ type: 'actor.updated', actor })
      sendJson(res, 200, { ok: true, data: { actor } })
      return true
    }

    if (method === 'POST' && path === '/actors/webhook') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const rawActorId = optionalString(parsed.data.actorId)
      const actorId = rawActorId ? normalizeHandle(rawActorId) : null
      if (!actorId) {
        sendJson(res, 400, { ok: false, status: 400, error: '`actorId` is required.' })
        return true
      }
      const removeRequested = parsed.data.remove === true || parsed.data.url === null || parsed.data.url === ''
      if (removeRequested) {
        if (!store.getActor(actorId)) {
          sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
          return true
        }
        const removed = webhooks.remove(actorId)
        const actor = bus.withPresence(store.getActor(actorId)!, now())
        sendJson(res, 200, { ok: true, data: { actor, removed } })
        return true
      }
      const webhookUrl = optionalString(parsed.data.url)
      if (!webhookUrl) {
        sendJson(res, 400, { ok: false, status: 400, error: '`url` is required (or pass `remove: true`).' })
        return true
      }
      const registered = webhooks.register({
        actorId,
        url: webhookUrl,
        secret: optionalString(parsed.data.secret),
        channelFilter: optionalString(parsed.data.channel) ?? null,
        threadFilter: optionalString(parsed.data.threadId) ?? optionalString(parsed.data.thread) ?? null,
        watchAll: parsed.data.all === true,
        debounceMs:
          typeof parsed.data.debounceMs === 'number' && Number.isFinite(parsed.data.debounceMs)
            ? parsed.data.debounceMs
            : undefined,
      })
      if (!registered.ok) {
        sendJson(res, registered.status, registered)
        return true
      }
      const actor = bus.withPresence(store.getActor(actorId)!, now())
      sendJson(res, 200, { ok: true, data: { actor } })
      return true
    }

    if (
      (method === 'DELETE' && path === '/actors/webhook') ||
      (method === 'POST' && path === '/actors/webhook/delete')
    ) {
      let rawActorId = url.searchParams.get('actor') ?? undefined
      if (!rawActorId && method === 'POST') {
        const parsed = await readJsonBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, parsed)
          return true
        }
        rawActorId = optionalString(parsed.data.actorId)
      }
      const actorId = rawActorId ? normalizeHandle(rawActorId) : null
      if (!actorId) {
        sendJson(res, 400, { ok: false, status: 400, error: '`actor` / `actorId` is required.' })
        return true
      }
      if (!store.getActor(actorId)) {
        sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
        return true
      }
      const removed = webhooks.remove(actorId)
      const actor = bus.withPresence(store.getActor(actorId)!, now())
      sendJson(res, 200, { ok: true, data: { actor, removed } })
      return true
    }

    if (method === 'POST' && path === '/actors/disconnect') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const actorId = optionalString(parsed.data.actorId)
      const channelId = optionalString(parsed.data.channel)
      const threadId = optionalString(parsed.data.threadId)
      const all = parsed.data.all === true
      const leaveChannel = parsed.data.leaveChannel === true
      const leaveThread = parsed.data.leaveThread === true
      const reason = optionalString(parsed.data.reason) ?? 'disconnected_by_user'

      if (!actorId && !channelId && !threadId && !all) {
        sendJson(res, 400, {
          ok: false,
          status: 400,
          error: 'Provide `actorId`, `channel`, `threadId`, or `all: true`.',
        })
        return true
      }

      let disconnectedActorIds: string[] = []
      if (all) {
        disconnectedActorIds = bus.disconnectAll(reason)
      } else if (threadId && !actorId) {
        disconnectedActorIds = bus.disconnectThread(threadId, reason)
        if (leaveThread) {
          for (const member of store.membersOfThread(threadId)) {
            const a = store.getActor(member.actorId)
            if (a?.kind === 'agent') store.leaveThread(member.actorId, threadId)
          }
        }
      } else if (channelId && !actorId) {
        const memberIds = store.membersOfChannel(channelId).map((m) => m.actorId)
        disconnectedActorIds = bus.disconnectActors(memberIds, reason)
        if (leaveChannel) {
          for (const id of memberIds) {
            const a = store.getActor(id)
            if (a?.kind === 'agent') store.leaveChannel(id, channelId)
          }
        }
      } else if (actorId) {
        if (!store.getActor(actorId)) {
          sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
          return true
        }
        disconnectedActorIds = bus.disconnectActors([actorId], reason)
        if (leaveThread && threadId) {
          store.leaveThread(actorId, threadId)
        }
        if (leaveChannel && channelId) {
          store.leaveChannel(actorId, channelId)
        }
      }

      const toBroadcast = new Set<string>(disconnectedActorIds)
      if (actorId) toBroadcast.add(actorId)
      if ((leaveChannel && channelId) || (leaveThread && threadId)) {
        for (const a of store.listActors()) toBroadcast.add(a.id)
      }
      for (const id of toBroadcast) {
        const updated = store.getActor(id)
        if (updated) {
          bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
        }
      }

      sendJson(res, 200, { ok: true, data: { disconnectedActorIds } })
      return true
    }

    if (method === 'POST' && path === '/actors/cursor') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const actorId = optionalString(parsed.data.actorId)
      const cursor = typeof parsed.data.cursor === 'number' && Number.isFinite(parsed.data.cursor)
        ? parsed.data.cursor
        : undefined
      if (!actorId || cursor === undefined || cursor < 0) {
        sendJson(res, 400, { ok: false, status: 400, error: 'Both `actorId` and non-negative numeric `cursor` are required.' })
        return true
      }
      const updated = store.advanceCursor(actorId, cursor)
      if (!updated) {
        sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
        return true
      }
      bus.clearDropped(updated.id)
      const actor = bus.withPresence(updated, now())
      bus.publish({ type: 'actor.updated', actor })
      sendJson(res, 200, { ok: true, data: { actor } })
      return true
    }

    if (method === 'POST' && path === '/actors/status') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const rawActorId = optionalString(parsed.data.actorId)
      const actorId = rawActorId ? normalizeHandle(rawActorId) : null
      if (!actorId) {
        sendJson(res, 400, { ok: false, status: 400, error: '`actorId` is required.' })
        return true
      }
      const existingActor = store.getActor(actorId)
      if (!existingActor) {
        sendJson(res, 404, { ok: false, status: 404, error: `Actor ${actorId} not found.` })
        return true
      }
      const rawStatus = optionalString(parsed.data.status)?.trim().toLowerCase() ?? 'working'
      if (rawStatus !== 'working' && rawStatus !== 'waking' && rawStatus !== 'idle' && rawStatus !== 'clear') {
        sendJson(res, 400, {
          ok: false,
          status: 400,
          code: 'invalid_status',
          error: '`status` must be "working", "waking", "idle", or "clear".',
        })
        return true
      }
      const ts = now()
      if (rawStatus === 'idle' || rawStatus === 'clear') {
        bus.clearActivity(actorId)
        store.touchActor(actorId)
      } else {
        const prev = bus.getActivity(actorId, ts)
        const requestedThread = optionalString(parsed.data.threadId)?.trim() || undefined
        const requestedChannel = optionalString(parsed.data.channel)?.trim() || undefined
        let resolvedThreadId: string | null = requestedThread ?? prev?.threadId ?? null
        let resolvedChannelId: string | null = requestedChannel ?? prev?.channelId ?? null
        if (resolvedThreadId && !resolvedChannelId) {
          const threadMeta = store.getThread(resolvedThreadId)
          const memThread = existingActor.threads.find((t) => t.threadId === resolvedThreadId)
          const threadSample = threadMeta || memThread ? null : store.readMessages({ threadId: resolvedThreadId, limit: 1 }).messages[0]
          resolvedChannelId = threadMeta?.channelId ?? memThread?.channelId ?? threadSample?.channelId ?? null
        }
        if (!resolvedChannelId && !resolvedThreadId) {
          if (existingActor.threads.length === 1) {
            resolvedThreadId = existingActor.threads[0]!.threadId
            resolvedChannelId = existingActor.threads[0]!.channelId
          } else if (existingActor.channels.length === 1) {
            resolvedChannelId = existingActor.channels[0]!.channelId
          }
        }
        const rawTtl = parsed.data.ttlSec
        const ttlMs =
          typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0
            ? Math.min(Math.max(rawTtl, 5), 900) * 1000
            : undefined
        store.touchActor(actorId)
        bus.setActivity(
          actorId,
          {
            state: rawStatus,
            detail: optionalString(parsed.data.detail),
            channelId: resolvedChannelId,
            threadId: resolvedThreadId,
            ttlMs,
            preserveStartedAt: true,
          },
          ts,
        )
      }
      const updated = store.getActor(actorId) ?? existingActor
      const actor = bus.withPresence(updated, ts)
      bus.publish({ type: 'actor.updated', actor })
      sendJson(res, 200, { ok: true, data: { actor } })
      return true
    }

    if (method === 'GET' && path === '/messages') {
      const channelId = url.searchParams.get('channel') ?? undefined
      const threadId = url.searchParams.get('thread') ?? undefined
      const afterSeq = optionalInt(url.searchParams.get('after'))
      const beforeSeq = optionalInt(url.searchParams.get('before'))
      const limit = optionalInt(url.searchParams.get('limit'))
      const rawReader = url.searchParams.get('actor')
      const readerId = rawReader ? normalizeHandle(rawReader) : null
      if (readerId && store.getActor(readerId)) {
        const ts = now()
        const promoted = bus.promoteWakingToWorking(
          readerId,
          { channelId: channelId ?? null, threadId: threadId ?? null },
          ts,
        )
        if (promoted.changed) {
          store.touchActor(readerId)
          const updated = store.getActor(readerId)
          if (updated) {
            bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, ts) })
          }
        }
      }
      const data = store.readMessages({ channelId, threadId, afterSeq, beforeSeq, limit })
      sendJson(res, 200, { ok: true, data })
      return true
    }

    if (method === 'POST' && path === '/messages') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, parsed)
        return true
      }
      const actorId = optionalString(parsed.data.actorId)
      const as = optionalString(parsed.data.as)
      const body = optionalString(parsed.data.body)
      if ((!actorId && !as) || !body) {
        sendJson(res, 400, { ok: false, status: 400, error: '`body` and (`actorId` or `as`) are required.' })
        return true
      }
      const rawKind = optionalString(parsed.data.kind)
      const kind: ParticipantKind | undefined = rawKind === 'human' || rawKind === 'agent' ? rawKind : undefined
      const rawProvider = optionalString(parsed.data.provider)
      const provider: Provider | undefined = rawProvider ? parseProvider(rawProvider) : undefined
      const notify = typeof parsed.data.notify === 'boolean' ? parsed.data.notify : undefined

      const result = store.postMessage({
        channel: optionalString(parsed.data.channel),
        to: optionalString(parsed.data.to),
        threadId: optionalString(parsed.data.threadId) ?? null,
        actorId,
        as,
        kind,
        provider,
        harness: optionalString(parsed.data.harness),
        body,
        tldr: optionalString(parsed.data.tldr),
        gist: optionalString(parsed.data.gist),
        afterMessageId: optionalString(parsed.data.afterMessageId),
        notify,
      })
      if (!result.ok) {
        sendJson(res, result.status, result)
        return true
      }

      const {
        message,
        channel,
        channelCreated,
        actor: storedAuthor,
        loopSuppressed,
        agentTurnCount,
        maxAgentTurns,
      } = result.data
      if (channelCreated) {
        bus.publish({ type: 'channel.created', channel })
      }
      bus.clearDropped(storedAuthor.id)
      bus.clearActivity(storedAuthor.id)
      bus.publish({ type: 'actor.updated', actor: bus.withPresence(storedAuthor, now()) })
      bus.publish({ type: 'message.posted', message })
      sendJson(res, 201, {
        ok: true,
        data: { message, channel, loopSuppressed, agentTurnCount, maxAgentTurns },
      })
      return true
    }

    if (method === 'GET' && path === '/watch') {
      const rawActor = url.searchParams.get('actor')
      const actorId = rawActor ? normalizeHandle(rawActor) : null
      if (!actorId) {
        sendJson(res, 400, {
          ok: false,
          status: 400,
          error: 'Query parameter `actor` is required (e.g. /api/watch?actor=claude-1).',
        })
        return true
      }

      let selfActor = store.getActor(actorId)
      if (!selfActor) {
        sendJson(res, 404, {
          ok: false,
          status: 404,
          error: `Actor "${actorId}" is not registered. Call join_table or \`tavola join\` first.`,
        })
        return true
      }

      req.setTimeout(0)
      res.setTimeout(0)

      const channelFilter = url.searchParams.get('channel') || undefined
      const threadFilter = url.searchParams.get('thread') || undefined
      const watchAll = optionalBool(url.searchParams.get('all'))
      const noContext = optionalBool(url.searchParams.get('noContext') ?? url.searchParams.get('no-context'))
      const format = url.searchParams.get('format') === 'json' ? 'json' : 'text'
      const afterParam = optionalInt(url.searchParams.get('after'))
      const timeoutSec = optionalInt(url.searchParams.get('timeout')) ?? 0
      const debounceParam = optionalInt(url.searchParams.get('debounce'))
      const debounceMs = debounceParam !== undefined ? debounceParam : 2000
      const maxDebounceMs = debounceMs > 0 ? Math.max(debounceMs * 2, 4000) : 0

      const nextWatchParams = new URLSearchParams({ actor: actorId })
      if (channelFilter) nextWatchParams.set('channel', channelFilter)
      if (threadFilter) nextWatchParams.set('thread', threadFilter)
      if (watchAll) nextWatchParams.set('all', '1')
      if (timeoutSec > 0) nextWatchParams.set('timeout', String(timeoutSec))
      const hostHeader = req.headers.host || `127.0.0.1:${process.env.TAVOLA_PORT ?? '4788'}`
      const nextWatchCommand = `curl -sS "http://${hostHeader}${prefix}/watch?${nextWatchParams.toString()}"`

      bus.clearDropped(actorId)
      store.touchActor(actorId)

      let memberChannelIds = new Set(selfActor.channels.map((m) => m.channelId))
      let memberThreadIds = new Set(selfActor.threads.map((m) => m.threadId))
      let cursor = afterParam !== undefined ? afterParam : selfActor.lastCursor

      const emitWake = (
        waking: { message: Message; reason: string }[],
        ambient: Message[],
        nextCursor: number,
      ) => {
        const ts = now()
        store.advanceCursor(actorId, nextCursor)
        const lastWaking = waking[waking.length - 1]
        bus.setActivity(
          actorId,
          {
            state: 'working',
            detail: '',
            channelId: lastWaking?.message.channelId ?? channelFilter ?? null,
            threadId: threadFilter ?? lastWaking?.message.threadId ?? null,
          },
          ts,
        )
        const latestActor = store.getActor(actorId)
        if (latestActor) {
          bus.publish({ type: 'actor.updated', actor: bus.withPresence(latestActor, ts) })
        }
        const context = noContext ? [] : collectWakeContext(waking, ambient)
        const threadMeta = threadFilter ? store.getThread(threadFilter) : null
        const threadMem = threadFilter
          ? latestActor?.threads.find((m) => m.threadId === threadFilter)
          : undefined
        const handle = threadMem?.handle ?? latestActor?.handle ?? selfActor?.handle ?? actorId
        if (format === 'json') {
          sendJson(res, 200, {
            status: 'woke',
            actorId,
            handle,
            nextCursor,
            ambientCount: ambient.length,
            thread: threadMeta,
            context,
            waking,
          })
        } else {
          sendText(
            res,
            200,
            `${formatWatchNotice({
              actorId,
              handle,
              waking,
              context,
              threadSummary: threadMeta,
              ambientCount: ambient.length,
              nextCursor,
              channelFilter,
              threadFilter,
              watchAll,
              watchCommand: nextWatchCommand,
            })}\n`,
          )
        }
      }

      // 1. Check backlog immediately from cursor (server-saved or explicit `after`).
      const backlog = store.readMessages({ afterSeq: cursor, limit: 200 })
      const backlogWaking: { message: Message; reason: string }[] = []
      const backlogAmbient: Message[] = []
      for (const msg of backlog.messages) {
        cursor = Math.max(cursor, msg.seq)
        const decision = shouldWake(msg, channelMeta(msg.channelId), actorId, {
          channelFilter,
          threadFilter,
          watchAll,
          memberChannelIds,
          memberThreadIds,
        })
        if (decision.wake && decision.reason) {
          backlogWaking.push({ message: msg, reason: decision.reason })
        } else if (
          msg.authorActorId !== actorId &&
          (threadFilter
            ? (msg.threadId ?? msg.id) === threadFilter
            : memberChannelIds.has(msg.channelId) || (msg.threadId !== null && memberThreadIds.has(msg.threadId)))
        ) {
          backlogAmbient.push(msg)
        }
      }
      if (backlogWaking.length > 0) {
        emitWake(backlogWaking, backlogAmbient, cursor)
        return true
      }

      // 2. Hold request open (HTTP long-poll) until waking burst finishes, timeout fires, or user disconnects.
      let settled = false
      const pendingWaking: { message: Message; reason: string }[] = []
      const pendingAmbient: Message[] = [...backlogAmbient]
      let debounceTimer: ReturnType<typeof setTimeout> | null = null
      let maxDebounceTimer: ReturnType<typeof setTimeout> | null = null
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null
      let unregisterListener: ((opts?: { unexpected?: boolean }) => void) | null = null

      const clearTimers = () => {
        if (debounceTimer) clearTimeout(debounceTimer)
        if (maxDebounceTimer) clearTimeout(maxDebounceTimer)
        if (timeoutTimer) clearTimeout(timeoutTimer)
        debounceTimer = null
        maxDebounceTimer = null
        timeoutTimer = null
      }

      const teardown = (unexpected: boolean) => {
        clearTimers()
        if (unsubscribe) {
          unsubscribe()
          unsubscribe = null
        }
        if (unregisterListener) {
          const fn = unregisterListener
          unregisterListener = null
          fn({ unexpected })
        }
      }

      const finishWake = () => {
        if (settled) return
        settled = true
        teardown(false)
        emitWake(pendingWaking, pendingAmbient, cursor)
      }

      const scheduleDebounce = () => {
        if (debounceMs <= 0) {
          finishWake()
          return
        }
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(finishWake, debounceMs)
        if (!maxDebounceTimer) {
          maxDebounceTimer = setTimeout(finishWake, maxDebounceMs)
        }
      }

      unregisterListener = bus.registerListener(
        actorId,
        channelFilter || '*',
        (reason) => {
          if (settled) return
          settled = true
          clearTimers()
          if (unsubscribe) {
            unsubscribe()
            unsubscribe = null
          }
          unregisterListener = null
          if (format === 'json') {
            sendJson(res, 200, { status: 'disconnected', actorId, reason, nextCursor: cursor })
          } else {
            const headline =
              reason === 'thread_resolved'
                ? `[tavola] Thread resolved — session disconnected cleanly (actor=${actorId}, thread=${threadFilter ?? ''}).`
                : `[tavola] Disconnected by user from the UI (actor=${actorId}, reason=${reason}).`
            sendText(
              res,
              200,
              [
                headline,
                'Do NOT restart watch and do NOT post a reply unless the user explicitly asks you to rejoin.',
              ].join('\n') + '\n',
            )
          }
        },
        threadFilter ?? null,
      )

      const listeningActor = store.getActor(actorId)
      if (listeningActor) {
        bus.publish({ type: 'actor.updated', actor: bus.withPresence(listeningActor, now()) })
      }

      unsubscribe = bus.subscribe((event: BoardEvent) => {
        if (settled) return
        if (event.type === 'channel.deleted') {
          memberChannelIds.delete(event.channelId)
          return
        }
        if (event.type === 'actor.updated' && event.actor.id === actorId) {
          selfActor = store.getActor(actorId)
          memberChannelIds = new Set(event.actor.channels.map((m) => m.channelId))
          memberThreadIds = new Set(event.actor.threads.map((m) => m.threadId))
          return
        }
        if (event.type === 'message.posted') {
          const msg = event.message
          if (msg.seq <= cursor) return
          cursor = msg.seq
          const decision = shouldWake(msg, channelMeta(msg.channelId), actorId, {
            channelFilter,
            threadFilter,
            watchAll,
            memberChannelIds,
            memberThreadIds,
          })
          if (decision.wake && decision.reason) {
            pendingWaking.push({ message: msg, reason: decision.reason })
            scheduleDebounce()
          } else if (
            msg.authorActorId !== actorId &&
            (threadFilter
              ? (msg.threadId ?? msg.id) === threadFilter
              : memberChannelIds.has(msg.channelId) || (msg.threadId !== null && memberThreadIds.has(msg.threadId)))
          ) {
            pendingAmbient.push(msg)
            if (pendingWaking.length > 0) scheduleDebounce()
          }
        }
      })

      if (timeoutSec > 0) {
        timeoutTimer = setTimeout(() => {
          if (settled) return
          if (pendingWaking.length > 0) {
            finishWake()
            return
          }
          settled = true
          teardown(false)
          store.advanceCursor(actorId, cursor)
          const updated = store.getActor(actorId)
          if (updated) {
            bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
          }
          if (format === 'json') {
            sendJson(res, 200, {
              status: 'timeout',
              actorId,
              nextCursor: cursor,
              ambientCount: pendingAmbient.length,
            })
          } else {
            sendText(
              res,
              200,
              `[tavola] Watch timed out after ${timeoutSec}s with no waking messages (actor=${actorId}, cursor=${cursor}).\n`,
            )
          }
        }, timeoutSec * 1000)
        timeoutTimer.unref()
      }

      res.on('close', () => {
        if (settled) return
        settled = true
        teardown(true)
        const updated = store.getActor(actorId)
        if (updated) {
          bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
        }
      })

      return true
    }

    if (method === 'GET' && path === '/events') {
      req.setTimeout(0)
      res.setTimeout(0)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })
      res.write(`event: ready\ndata: ${JSON.stringify({ latestSeq: store.latestSeq() })}\n\n`)

      const writeEvent = (event: BoardEvent) => {
        if (res.writableEnded) return
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      }

      const unsubscribe = bus.subscribe(writeEvent)

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n')
      }, 25_000)
      heartbeat.unref()

      let unregisterListener: (() => void) | null = null
      const rawActor = url.searchParams.get('actor')
      const watchActorId = rawActor ? normalizeHandle(rawActor) : null
      if (watchActorId) {
        const channelScope = url.searchParams.get('channel') || '*'
        if (store.getActor(watchActorId)) {
          store.touchActor(watchActorId)
          unregisterListener = bus.registerListener(watchActorId, channelScope, (reason) => {
            clearInterval(heartbeat)
            unsubscribe()
            unregisterListener = null
            if (!res.writableEnded) {
              const ev: BoardEvent = { type: 'actor.disconnected', actorId: watchActorId, reason }
              res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
              res.end()
            }
          })
          const updated = store.getActor(watchActorId)
          if (updated) {
            bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
          }
        }
      }

      const cleanup = () => {
        clearInterval(heartbeat)
        unsubscribe()
        if (unregisterListener) {
          unregisterListener()
          unregisterListener = null
          if (watchActorId) {
            const updated = store.getActor(watchActorId)
            if (updated) {
              bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
            }
          }
        }
      }

      req.on('close', cleanup)
      res.on('close', cleanup)
      return true
    }

    sendJson(res, 404, { ok: false, status: 404, error: `Unknown route: ${method} ${path}` })
    return true
  }

  return {
    store,
    bus,
    webhooks,
    snapshot,
    handleRequest,
    close: () => {
      webhooks.close()
      bus.close()
      store.close()
    },
  }
}
