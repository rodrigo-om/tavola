import type {
  ActivityState,
  Actor,
  ActorActivity,
  BoardEvent,
  PresenceState,
  WatchMode,
} from '../shared/types.ts'
import type { StoredActor } from './db.ts'

export type EventSubscriber = (event: BoardEvent) => void

export type ListenerMode = 'poll' | 'push'

type ListenerHandle = {
  channelScope: string
  threadScope: string | null
  mode: ListenerMode
  disconnect: (reason: string) => void
}

type ActivityEntry = {
  activity: ActorActivity
  timer: ReturnType<typeof setTimeout> | null
}

export const ACTIVE_WINDOW_MS = 2 * 60 * 1000
export const DEFAULT_WAKING_TTL_MS = 2 * 60 * 1000
export const DEFAULT_WORKING_TTL_MS = 5 * 60 * 1000
export const MAX_ACTIVITY_DETAIL_LENGTH = 140

export type CreateBusOptions = {
  now?: () => number
  onActivityExpired?: (actorId: string) => void
  defaultWakingTtlMs?: number
  defaultWorkingTtlMs?: number
}

const normalizeDetail = (raw: string | undefined): string => {
  if (!raw) return ''
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= MAX_ACTIVITY_DETAIL_LENGTH) return singleLine
  return `${singleLine.slice(0, MAX_ACTIVITY_DETAIL_LENGTH - 1).trimEnd()}…`
}

export type Bus = ReturnType<typeof createBus>

export const createBus = (options: CreateBusOptions = {}) => {
  const now = options.now ?? Date.now
  const defaultWakingTtlMs = options.defaultWakingTtlMs ?? DEFAULT_WAKING_TTL_MS
  const defaultWorkingTtlMs = options.defaultWorkingTtlMs ?? DEFAULT_WORKING_TTL_MS

  const subscribers = new Set<EventSubscriber>()
  // Maps actorId -> Map<listenerId, ListenerHandle>
  const listeners = new Map<string, Map<number, ListenerHandle>>()
  // Actors whose watcher closed unexpectedly (socket dropped before wake/timeout/user-disconnect).
  const droppedActors = new Set<string>()
  // Ephemeral live activity state (waking / working) with automatic safety TTL.
  const activities = new Map<string, ActivityEntry>()
  let nextListenerId = 0

  const publish = (event: BoardEvent) => {
    for (const fn of subscribers) {
      fn(event)
    }
  }

  const subscribe = (fn: EventSubscriber): (() => void) => {
    subscribers.add(fn)
    return () => {
      subscribers.delete(fn)
    }
  }

  const clearDropped = (actorId: string) => {
    droppedActors.delete(actorId)
  }

  const clearActivity = (actorId: string): boolean => {
    const existing = activities.get(actorId)
    if (!existing) return false
    if (existing.timer) clearTimeout(existing.timer)
    activities.delete(actorId)
    return true
  }

  const getActivity = (actorId: string, nowTs = now()): ActorActivity | null => {
    const entry = activities.get(actorId)
    if (!entry) return null
    if (nowTs >= entry.activity.expiresAt) {
      if (entry.timer) clearTimeout(entry.timer)
      activities.delete(actorId)
      return null
    }
    return entry.activity
  }

  const setActivity = (
    actorId: string,
    input: {
      state: ActivityState
      detail?: string
      channelId?: string | null
      threadId?: string | null
      ttlMs?: number
      preserveStartedAt?: boolean
      preserveDetailIfEmpty?: boolean
    },
    nowTs = now(),
  ): ActorActivity => {
    droppedActors.delete(actorId)
    const prev = getActivity(actorId, nowTs)
    const prevEntry = activities.get(actorId)
    if (prevEntry?.timer) clearTimeout(prevEntry.timer)

    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : input.state === 'waking'
          ? defaultWakingTtlMs
          : defaultWorkingTtlMs

    const normalized = normalizeDetail(input.detail)
    const detail =
      normalized || (input.preserveDetailIfEmpty && prev ? prev.detail : '')

    const startedAt =
      input.preserveStartedAt && prev ? prev.startedAt : nowTs

    const activity: ActorActivity = {
      state: input.state,
      detail,
      channelId: input.channelId !== undefined ? input.channelId : (prev?.channelId ?? null),
      threadId: input.threadId !== undefined ? input.threadId : (prev?.threadId ?? null),
      startedAt,
      updatedAt: nowTs,
      expiresAt: nowTs + ttlMs,
    }

    const entry: ActivityEntry = { activity, timer: null }
    entry.timer = setTimeout(() => {
      const current = activities.get(actorId)
      if (current !== entry) return
      activities.delete(actorId)
      options.onActivityExpired?.(actorId)
    }, Math.max(10, Math.ceil(ttlMs)))
    entry.timer.unref()

    activities.set(actorId, entry)
    return activity
  }

  const promoteWakingToWorking = (
    actorId: string,
    scope: { channelId?: string | null; threadId?: string | null } = {},
    nowTs = now(),
  ): { changed: boolean; activity: ActorActivity | null } => {
    const prev = getActivity(actorId, nowTs)
    if (!prev) return { changed: false, activity: null }

    if (prev.state === 'waking') {
      const promoted = setActivity(
        actorId,
        {
          state: 'working',
          detail: prev.detail,
          channelId: prev.channelId ?? scope.channelId ?? null,
          threadId: prev.threadId ?? scope.threadId ?? null,
          ttlMs: defaultWorkingTtlMs,
          preserveStartedAt: true,
        },
        nowTs,
      )
      return { changed: true, activity: promoted }
    }

    // Already working: silently renew TTL without emitting redundant SSE traffic.
    const renewed = setActivity(
      actorId,
      {
        state: 'working',
        detail: prev.detail,
        channelId: prev.channelId ?? scope.channelId ?? null,
        threadId: prev.threadId ?? scope.threadId ?? null,
        ttlMs: defaultWorkingTtlMs,
        preserveStartedAt: true,
      },
      nowTs,
    )
    return { changed: false, activity: renewed }
  }

  const registerListener = (
    actorId: string,
    channelScope: string,
    disconnect: (reason: string) => void = () => {},
    threadScope: string | null = null,
    mode: ListenerMode = 'poll',
  ): ((opts?: { unexpected?: boolean }) => void) => {
    const id = (nextListenerId += 1)
    let byActor = listeners.get(actorId)
    if (!byActor) {
      byActor = new Map()
      listeners.set(actorId, byActor)
    }
    byActor.set(id, { channelScope, threadScope, mode, disconnect })
    droppedActors.delete(actorId)
    if (mode === 'poll') {
      // Long-poll reconnect means the agent finished its turn and is waiting again.
      clearActivity(actorId)
    }

    return (opts?: { unexpected?: boolean }) => {
      const current = listeners.get(actorId)
      if (!current) return
      const existed = current.delete(id)
      if (current.size === 0) {
        listeners.delete(actorId)
        if (existed && opts?.unexpected) {
          clearActivity(actorId)
          droppedActors.add(actorId)
        } else if (existed) {
          droppedActors.delete(actorId)
        }
      }
    }
  }

  const disconnectThread = (threadId: string, reason: string): string[] => {
    const disconnected: string[] = []
    for (const [actorId, byActor] of [...listeners.entries()]) {
      const matching: [number, ListenerHandle][] = []
      for (const [id, handle] of byActor.entries()) {
        if (handle.threadScope === threadId) matching.push([id, handle])
      }
      if (matching.length === 0) continue
      droppedActors.delete(actorId)
      clearActivity(actorId)
      for (const [id] of matching) byActor.delete(id)
      if (byActor.size === 0) listeners.delete(actorId)
      for (const [, handle] of matching) handle.disconnect(reason)
      disconnected.push(actorId)
    }
    for (const [actorId, entry] of [...activities.entries()]) {
      if (entry.activity.threadId === threadId) {
        clearActivity(actorId)
      }
    }
    return disconnected
  }

  const disconnectActor = (actorId: string, reason: string): boolean => {
    droppedActors.delete(actorId)
    clearActivity(actorId)
    const byActor = listeners.get(actorId)
    if (!byActor || byActor.size === 0) return false
    const handles = [...byActor.values()]
    listeners.delete(actorId)
    for (const h of handles) {
      h.disconnect(reason)
    }
    return true
  }

  const disconnectActors = (actorIds: Iterable<string>, reason: string): string[] => {
    const disconnected: string[] = []
    for (const actorId of actorIds) {
      if (disconnectActor(actorId, reason)) disconnected.push(actorId)
    }
    return disconnected
  }

  const disconnectAll = (reason: string): string[] => {
    for (const actorId of [...activities.keys()]) {
      clearActivity(actorId)
    }
    return disconnectActors([...listeners.keys()], reason)
  }

  const listeningOn = (actorId: string): string[] => {
    const byActor = listeners.get(actorId)
    if (!byActor || byActor.size === 0) return []
    return [
      ...new Set(
        [...byActor.values()].map((h) => (h.threadScope ? `thread:${h.threadScope}` : h.channelScope)),
      ),
    ]
  }

  const watchModeOf = (actorId: string): WatchMode => {
    const byActor = listeners.get(actorId)
    if (!byActor || byActor.size === 0) return 'none'
    for (const h of byActor.values()) {
      if (h.mode === 'push') return 'push'
    }
    return 'poll'
  }

  const withPresence = (actor: StoredActor, nowTs: number): Actor => {
    const scopes = listeningOn(actor.id)
    const watchMode = watchModeOf(actor.id)
    const isDropped = droppedActors.has(actor.id)
    const activity = isDropped ? null : getActivity(actor.id, nowTs)
    const presence: PresenceState = isDropped
      ? 'dropped'
      : activity
        ? activity.state
        : scopes.length > 0
          ? 'listening'
          : nowTs - actor.lastSeenAt <= ACTIVE_WINDOW_MS
            ? 'active'
            : 'idle'
    return {
      ...actor,
      presence,
      watchMode,
      listeningOn: scopes,
      activity,
    }
  }

  const close = () => {
    for (const entry of activities.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    activities.clear()
  }

  return {
    publish,
    subscribe,
    clearDropped,
    clearActivity,
    getActivity,
    setActivity,
    promoteWakingToWorking,
    registerListener,
    disconnectActor,
    disconnectActors,
    disconnectThread,
    disconnectAll,
    listeningOn,
    withPresence,
    close,
  }
}
