import { createHmac } from 'node:crypto'
import { shouldWake } from '../shared/protocol.ts'
import type { BoardEvent, Channel, Message } from '../shared/types.ts'
import type { Bus } from './bus.ts'
import type { Store, StoredWebhook } from './db.ts'

const MAX_WEBHOOK_URL_LENGTH = 2048
const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000]

const BLOCKED_HOSTNAMES = new Set([
  '0.0.0.0',
  '::',
  '[::]',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
])

const isBlockedHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (BLOCKED_HOSTNAMES.has(lower)) return true
  // IPv4 link-local / cloud instance metadata (169.254.0.0/16)
  if (lower.startsWith('169.254.')) return true
  // IPv6 link-local (fe80::/10)
  if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true
  return false
}

const matchesAllowlist = (hostname: string, allowlistRaw: string): boolean => {
  const patterns = allowlistRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  if (patterns.length === 0) return true
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return patterns.some((pat) => {
    if (pat.startsWith('*.')) {
      const suffix = pat.slice(1) // ".example.com"
      return host.endsWith(suffix) && host.length > suffix.length
    }
    return host === pat
  })
}

export const validateWebhookUrl = (
  rawUrl: string,
  allowlistRaw = process.env.TAVOLA_WEBHOOK_ALLOWLIST ?? '',
): { ok: true; url: URL } | { ok: false; error: string } => {
  const trimmed = rawUrl.trim()
  if (!trimmed) return { ok: false, error: 'Webhook URL is required.' }
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, error: `Webhook URL exceeds maximum length (${MAX_WEBHOOK_URL_LENGTH} chars).` }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Invalid webhook URL.' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Webhook URL must use http:// or https://.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials.' }
  }
  if (!parsed.hostname || isBlockedHost(parsed.hostname)) {
    return { ok: false, error: `Webhook host "${parsed.hostname || '(empty)'}" is not allowed.` }
  }
  if (allowlistRaw.trim() && !matchesAllowlist(parsed.hostname, allowlistRaw)) {
    return { ok: false, error: `Webhook host "${parsed.hostname}" is not in TAVOLA_WEBHOOK_ALLOWLIST.` }
  }
  return { ok: true, url: parsed }
}

const isRetryableStatus = (status: number): boolean =>
  status === 408 || status === 429 || (status >= 500 && status <= 599)

export type WebhookWakePayload = {
  event: 'wake'
  actorId: string
  handle: string
  channelId: string
  threadId: string | null
  reason: string
  latestSeq: number
  wakingCount: number
  ambientCount: number
  dedupeKey: string
  waking: readonly {
    seq: number
    id: string
    channelId: string
    threadId: string | null
    authorActorId: string
    authorHandle: string
    authorKind: Message['authorKind']
    reason: string
    createdAt: number
  }[]
}

export type WebhookManagerOptions = {
  store: Store
  bus: Bus
  now: () => number
  channelMeta: (channelId: string) => Pick<Channel, 'id' | 'kind' | 'dmActorIds'>
  retryDelaysMs?: readonly number[]
  deliveryTimeoutMs?: number
  fetchImpl?: typeof fetch
}

type ActiveWebhook = {
  config: StoredWebhook
  cursor: number
  memberChannelIds: Set<string>
  memberThreadIds: Set<string>
  pendingWaking: { message: Message; reason: string }[]
  pendingAmbient: Message[]
  debounceTimer: ReturnType<typeof setTimeout> | null
  maxDebounceTimer: ReturnType<typeof setTimeout> | null
  retryTimer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  closed: boolean
  unregisterListener: ((opts?: { unexpected?: boolean }) => void) | null
}

export type WebhookManager = ReturnType<typeof createWebhookManager>

export const createWebhookManager = (opts: WebhookManagerOptions) => {
  const { store, bus, now, channelMeta } = opts
  const retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const deliveryTimeoutMs = opts.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS
  const fetchImpl = opts.fetchImpl ?? fetch

  const active = new Map<string, ActiveWebhook>()

  const clearEntryTimers = (entry: ActiveWebhook) => {
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    if (entry.maxDebounceTimer) clearTimeout(entry.maxDebounceTimer)
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.debounceTimer = null
    entry.maxDebounceTimer = null
    entry.retryTimer = null
  }

  const teardownEntry = (actorId: string, unexpected: boolean, deleteFromStore: boolean) => {
    const entry = active.get(actorId)
    if (!entry) return
    entry.closed = true
    clearEntryTimers(entry)
    active.delete(actorId)
    if (deleteFromStore) {
      store.deleteWebhook(actorId)
    }
    if (entry.unregisterListener) {
      const fn = entry.unregisterListener
      entry.unregisterListener = null
      fn({ unexpected })
    }
  }

  const publishActorUpdate = (actorId: string) => {
    const updated = store.getActor(actorId)
    if (updated) {
      bus.publish({ type: 'actor.updated', actor: bus.withPresence(updated, now()) })
    }
  }

  const buildPayload = (
    entry: ActiveWebhook,
    waking: readonly { message: Message; reason: string }[],
    ambientCount: number,
    nextCursor: number,
  ): WebhookWakePayload => {
    const actor = store.getActor(entry.config.actorId)
    const first = waking[0]!
    const last = waking[waking.length - 1]!
    const targetChannelId = last.message.channelId
    const targetThreadId = entry.config.threadFilter ?? last.message.threadId ?? null
    const threadMem = targetThreadId
      ? actor?.threads.find((m) => m.threadId === targetThreadId)
      : undefined
    const channelMem = actor?.channels.find((m) => m.channelId === targetChannelId)
    const handle = threadMem?.handle ?? channelMem?.handle ?? actor?.handle ?? entry.config.actorId

    return {
      event: 'wake',
      actorId: entry.config.actorId,
      handle,
      channelId: targetChannelId,
      threadId: targetThreadId,
      reason: first.reason,
      latestSeq: nextCursor,
      wakingCount: waking.length,
      ambientCount,
      dedupeKey: `${entry.config.actorId}:${targetChannelId}:${targetThreadId ?? 'root'}`,
      waking: waking.map(({ message, reason }) => ({
        seq: message.seq,
        id: message.id,
        channelId: message.channelId,
        threadId: message.threadId,
        authorActorId: message.authorActorId,
        authorHandle: message.authorHandle,
        authorKind: message.authorKind,
        reason,
        createdAt: message.createdAt,
      })),
    }
  }

  const postWithRetries = async (
    entry: ActiveWebhook,
    rawBody: string,
    attempt: number,
    deliveredCursor: number,
    scope: { channelId: string; threadId: string | null },
  ): Promise<void> => {
    if (entry.closed) return

    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'user-agent': 'tavola-webhook/1',
      'x-tavola-event': 'wake',
      'x-tavola-actor': entry.config.actorId,
    }
    if (entry.config.secret) {
      const sig = createHmac('sha256', entry.config.secret).update(rawBody).digest('hex')
      headers['x-tavola-signature'] = `sha256=${sig}`
    }

    let status: number | null = null
    let errorMsg = ''
    let retryable = false

    try {
      const res = await fetchImpl(entry.config.url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(deliveryTimeoutMs),
      })
      status = res.status
      // Drain response body cleanly so sockets can be reused/closed promptly.
      await res.arrayBuffer().catch(() => {})

      if (res.ok) {
        if (entry.closed) return
        entry.inFlight = false
        const deliveredAt = now()
        store.advanceCursor(entry.config.actorId, deliveredCursor)
        store.recordWebhookDelivery(entry.config.actorId, status, '', deliveredAt)
        const existingActivity = bus.getActivity(entry.config.actorId, deliveredAt)
        if (existingActivity?.state === 'working') {
          bus.setActivity(
            entry.config.actorId,
            {
              state: 'working',
              channelId: scope.channelId,
              threadId: scope.threadId,
              preserveStartedAt: true,
              preserveDetailIfEmpty: true,
            },
            deliveredAt,
          )
        } else {
          bus.setActivity(
            entry.config.actorId,
            {
              state: 'waking',
              detail: '',
              channelId: scope.channelId,
              threadId: scope.threadId,
              preserveStartedAt: true,
            },
            deliveredAt,
          )
        }
        publishActorUpdate(entry.config.actorId)
        if (entry.pendingWaking.length > 0) {
          scheduleFlush(entry)
        }
        return
      }

      errorMsg = `HTTP ${status}`
      retryable = isRetryableStatus(status)
    } catch (error) {
      errorMsg = error instanceof Error ? error.message : String(error)
      retryable = true
    }

    if (entry.closed) return

    if (retryable && attempt < retryDelaysMs.length) {
      const delay = retryDelaysMs[attempt]!
      store.recordWebhookDelivery(entry.config.actorId, status, `Retry ${attempt + 1}: ${errorMsg}`)
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null
        void postWithRetries(entry, rawBody, attempt + 1, deliveredCursor, scope)
      }, delay)
      entry.retryTimer.unref()
      return
    }

    // Permanent failure or retries exhausted: mark actor dropped and stop pushing to dead endpoint.
    entry.inFlight = false
    store.recordWebhookDelivery(entry.config.actorId, status, errorMsg)
    teardownEntry(entry.config.actorId, true, true)
    publishActorUpdate(entry.config.actorId)
  }

  const flushEntry = (entry: ActiveWebhook) => {
    if (entry.closed || entry.inFlight || entry.pendingWaking.length === 0) return
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    if (entry.maxDebounceTimer) clearTimeout(entry.maxDebounceTimer)
    entry.debounceTimer = null
    entry.maxDebounceTimer = null

    const waking = entry.pendingWaking.splice(0)
    const ambientCount = entry.pendingAmbient.length
    entry.pendingAmbient.length = 0
    const nextCursor = entry.cursor
    entry.inFlight = true

    const payload = buildPayload(entry, waking, ambientCount, nextCursor)
    const rawBody = JSON.stringify(payload)
    void postWithRetries(entry, rawBody, 0, nextCursor, {
      channelId: payload.channelId,
      threadId: payload.threadId,
    })
  }

  const scheduleFlush = (entry: ActiveWebhook) => {
    if (entry.closed || entry.inFlight) return
    const delay = entry.config.debounceMs
    if (delay <= 0) {
      flushEntry(entry)
      return
    }
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null
      flushEntry(entry)
    }, delay)
    entry.debounceTimer.unref()

    if (!entry.maxDebounceTimer) {
      const maxDelay = Math.max(delay * 2, 4000)
      entry.maxDebounceTimer = setTimeout(() => {
        entry.maxDebounceTimer = null
        flushEntry(entry)
      }, maxDelay)
      entry.maxDebounceTimer.unref()
    }
  }

  const attachEntry = (config: StoredWebhook): boolean => {
    const actor = store.getActor(config.actorId)
    if (!actor) return false

    // Replace any existing push entry cleanly without marking dropped.
    teardownEntry(config.actorId, false, false)

    const entry: ActiveWebhook = {
      config,
      cursor: actor.lastCursor,
      memberChannelIds: new Set(actor.channels.map((m) => m.channelId)),
      memberThreadIds: new Set(actor.threads.map((m) => m.threadId)),
      pendingWaking: [],
      pendingAmbient: [],
      debounceTimer: null,
      maxDebounceTimer: null,
      retryTimer: null,
      inFlight: false,
      closed: false,
      unregisterListener: null,
    }

    entry.unregisterListener = bus.registerListener(
      config.actorId,
      config.channelFilter || '*',
      () => {
        // Triggered by bus.disconnectActor / disconnectThread / disconnectAll.
        entry.closed = true
        entry.unregisterListener = null
        clearEntryTimers(entry)
        active.delete(config.actorId)
        store.deleteWebhook(config.actorId)
      },
      config.threadFilter,
      'push',
    )

    active.set(config.actorId, entry)
    return true
  }

  const unsubscribeBus = bus.subscribe((event: BoardEvent) => {
    if (event.type === 'channel.deleted') {
      for (const entry of [...active.values()]) {
        entry.memberChannelIds.delete(event.channelId)
        if (entry.config.channelFilter === event.channelId) {
          teardownEntry(entry.config.actorId, false, true)
          publishActorUpdate(entry.config.actorId)
        }
      }
      return
    }

    if (event.type === 'actor.updated') {
      const entry = active.get(event.actor.id)
      if (!entry) return
      entry.memberChannelIds = new Set(event.actor.channels.map((m) => m.channelId))
      entry.memberThreadIds = new Set(event.actor.threads.map((m) => m.threadId))
      entry.cursor = Math.max(entry.cursor, event.actor.lastCursor)
      return
    }

    if (event.type === 'message.posted') {
      const msg = event.message
      const ch = channelMeta(msg.channelId)
      for (const entry of active.values()) {
        if (entry.closed) continue
        if (msg.seq <= entry.cursor) continue
        entry.cursor = msg.seq
        const decision = shouldWake(msg, ch, entry.config.actorId, {
          channelFilter: entry.config.channelFilter ?? undefined,
          threadFilter: entry.config.threadFilter ?? undefined,
          watchAll: entry.config.watchAll,
          memberChannelIds: entry.memberChannelIds,
          memberThreadIds: entry.memberThreadIds,
        })
        if (decision.wake && decision.reason) {
          entry.pendingWaking.push({ message: msg, reason: decision.reason })
          scheduleFlush(entry)
        } else if (
          msg.authorActorId !== entry.config.actorId &&
          (entry.config.threadFilter
            ? (msg.threadId ?? msg.id) === entry.config.threadFilter
            : entry.memberChannelIds.has(msg.channelId) ||
              (msg.threadId !== null && entry.memberThreadIds.has(msg.threadId)))
        ) {
          entry.pendingAmbient.push(msg)
          if (entry.pendingWaking.length > 0) scheduleFlush(entry)
        }
      }
    }
  })

  const hydrate = () => {
    for (const wh of store.listWebhooks()) {
      const valid = validateWebhookUrl(wh.url)
      if (!valid.ok) {
        store.deleteWebhook(wh.actorId)
        continue
      }
      attachEntry(wh)
    }
  }

  const register = (input: {
    actorId: string
    url: string
    secret?: string
    channelFilter?: string | null
    threadFilter?: string | null
    watchAll?: boolean
    debounceMs?: number
  }): { ok: true; webhook: StoredWebhook } | { ok: false; status: number; code: string; error: string } => {
    const actor = store.getActor(input.actorId)
    if (!actor) {
      return { ok: false, status: 404, code: 'actor_not_found', error: `Actor ${input.actorId} not found.` }
    }
    const check = validateWebhookUrl(input.url)
    if (!check.ok) {
      return { ok: false, status: 400, code: 'invalid_webhook_url', error: check.error }
    }
    const saved = store.upsertWebhook({
      actorId: actor.id,
      url: check.url.toString(),
      secret: input.secret,
      channelFilter: input.channelFilter,
      threadFilter: input.threadFilter,
      watchAll: input.watchAll,
      debounceMs: input.debounceMs,
    })
    if (!saved) {
      return { ok: false, status: 500, code: 'webhook_save_failed', error: 'Failed to save webhook.' }
    }
    bus.clearDropped(actor.id)
    store.touchActor(actor.id)
    attachEntry(saved)
    publishActorUpdate(actor.id)
    return { ok: true, webhook: saved }
  }

  const remove = (actorId: string): boolean => {
    const hadActive = active.has(actorId)
    const hadStored = store.getWebhook(actorId) !== null
    teardownEntry(actorId, false, true)
    if (hadActive || hadStored) {
      publishActorUpdate(actorId)
      return true
    }
    return false
  }

  const handleActorLeft = (actorId: string, opts: { channelId?: string; threadId?: string }) => {
    const entry = active.get(actorId)
    if (!entry) return
    const updated = store.getActor(actorId)
    const shouldDropScope =
      (opts.threadId && entry.config.threadFilter === opts.threadId) ||
      (opts.channelId && entry.config.channelFilter === opts.channelId) ||
      (updated && updated.channels.length === 0 && updated.threads.length === 0)
    if (shouldDropScope) {
      remove(actorId)
    }
  }

  const close = () => {
    unsubscribeBus()
    for (const entry of active.values()) {
      entry.closed = true
      clearEntryTimers(entry)
    }
    active.clear()
  }

  return {
    hydrate,
    register,
    remove,
    handleActorLeft,
    close,
  }
}
