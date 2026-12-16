import type { Actor, BoardEvent, PresenceState, WatchMode } from '../shared/types.ts'
import type { StoredActor } from './db.ts'

export type EventSubscriber = (event: BoardEvent) => void

export type ListenerMode = 'poll' | 'push'

type ListenerHandle = {
  channelScope: string
  threadScope: string | null
  mode: ListenerMode
  disconnect: (reason: string) => void
}

const ACTIVE_WINDOW_MS = 2 * 60 * 1000

export type Bus = ReturnType<typeof createBus>

export const createBus = () => {
  const subscribers = new Set<EventSubscriber>()
  // Maps actorId -> Map<listenerId, ListenerHandle>
  const listeners = new Map<string, Map<number, ListenerHandle>>()
  // Actors whose watcher closed unexpectedly (socket dropped before wake/timeout/user-disconnect).
  const droppedActors = new Set<string>()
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

    return (opts?: { unexpected?: boolean }) => {
      const current = listeners.get(actorId)
      if (!current) return
      const existed = current.delete(id)
      if (current.size === 0) {
        listeners.delete(actorId)
        if (existed && opts?.unexpected) {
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
      for (const [id] of matching) byActor.delete(id)
      if (byActor.size === 0) listeners.delete(actorId)
      for (const [, handle] of matching) handle.disconnect(reason)
      disconnected.push(actorId)
    }
    return disconnected
  }

  const disconnectActor = (actorId: string, reason: string): boolean => {
    droppedActors.delete(actorId)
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

  const withPresence = (actor: StoredActor, now: number): Actor => {
    const scopes = listeningOn(actor.id)
    const watchMode = watchModeOf(actor.id)
    const presence: PresenceState =
      scopes.length > 0
        ? 'listening'
        : droppedActors.has(actor.id)
          ? 'dropped'
          : now - actor.lastSeenAt <= ACTIVE_WINDOW_MS
            ? 'active'
            : 'idle'
    return {
      ...actor,
      presence,
      watchMode,
      listeningOn: scopes,
    }
  }

  return {
    publish,
    subscribe,
    clearDropped,
    registerListener,
    disconnectActor,
    disconnectActors,
    disconnectThread,
    disconnectAll,
    listeningOn,
    withPresence,
  }
}
