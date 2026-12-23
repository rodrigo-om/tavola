import { isDmChannelId } from '../../shared/protocol.ts'
import type { Actor, BoardEvent, BoardSnapshot, Channel, Message, ThreadMeta } from '../../shared/types.ts'

/** Cap on messages kept in memory per channel; older pages are re-fetched on scroll. */
export const MAX_MESSAGES_PER_CHANNEL = 500

export type SidebarItem = { id: string; label: string; kind: 'channel' | 'dm' }

/**
 * Client-side mirror of the board: snapshot entities kept fresh by SSE events, plus a bounded
 * window of messages for channels the user has opened. Pure (no I/O) so it is unit-testable.
 */
export const createStore = (me: string) => {
  const channels = new Map<string, Channel>()
  const threads = new Map<string, ThreadMeta>()
  const actors = new Map<string, Actor>()
  const messages = new Map<string, Message[]>()
  const hasOlder = new Map<string, boolean>()
  const unread = new Map<string, number>()
  /** Seqs behind each unread count, so a message seen both live and in a catch-up fetch counts once. */
  const unreadSeqs = new Map<string, Set<number>>()
  /** Last-read seq per channel (persisted between runs). */
  const read = new Map<string, number>()
  let latestSeq = 0

  /** Merges by id in seq order. Only live appends trim (oldest first) — user-requested history is kept. */
  const merge = (channelId: string, incoming: readonly Message[], trim: boolean) => {
    const byId = new Map<string, Message>()
    for (const m of messages.get(channelId) ?? []) byId.set(m.id, m)
    for (const m of incoming) byId.set(m.id, m)
    let list = [...byId.values()].sort((a, b) => a.seq - b.seq)
    if (trim && list.length > MAX_MESSAGES_PER_CHANNEL) {
      list = list.slice(-MAX_MESSAGES_PER_CHANNEL)
      hasOlder.set(channelId, true)
    }
    messages.set(channelId, list)
  }

  const isMine = (m: Message) => m.authorActorId === me || (m.authorKind === 'human' && m.authorHandle === me)

  const addUnread = (m: Message) => {
    if (isMine(m) || m.seq <= (read.get(m.channelId) ?? 0)) return
    const seqs = unreadSeqs.get(m.channelId) ?? new Set<number>()
    seqs.add(m.seq)
    unreadSeqs.set(m.channelId, seqs)
    unread.set(m.channelId, seqs.size)
  }

  const markRead = (channelId: string) => {
    unread.delete(channelId)
    unreadSeqs.delete(channelId)
    const lastSeq = channels.get(channelId)?.lastSeq
    if (lastSeq !== undefined) read.set(channelId, Math.max(read.get(channelId) ?? 0, lastSeq))
  }

  const actorLabel = (id: string) => {
    const a = actors.get(id)
    return a ? a.handle : id
  }

  return {
    channels,
    threads,
    actors,
    messages,
    hasOlder,
    unread,
    read,
    get latestSeq() {
      return latestSeq
    },

    loadSnapshot: (snap: BoardSnapshot) => {
      channels.clear()
      threads.clear()
      actors.clear()
      for (const c of snap.channels) channels.set(c.id, c)
      for (const t of snap.threads) threads.set(t.id, t)
      for (const a of snap.actors) actors.set(a.id, a)
      latestSeq = snap.latestSeq
    },

    /** Stores the newest page or an older page; a full page means even older history may exist. */
    loadPage: (channelId: string, page: readonly Message[], pageSize: number) => {
      merge(channelId, page, false)
      hasOlder.set(channelId, page.length >= pageSize)
    },

    /** Adds out-of-window messages (e.g. a whole thread) without touching pagination state. */
    addMessages: (channelId: string, list: readonly Message[]) => merge(channelId, list, false),

    /** Applies one SSE event; `activeChannelId` suppresses unread counting for the open channel. */
    apply: (event: BoardEvent, activeChannelId: string | null) => {
      switch (event.type) {
        case 'message.posted': {
          const m = event.message
          latestSeq = Math.max(latestSeq, m.seq)
          if (messages.has(m.channelId)) merge(m.channelId, [m], true)
          const ch = channels.get(m.channelId)
          if (ch) channels.set(ch.id, { ...ch, lastSeq: Math.max(ch.lastSeq, m.seq), messageCount: ch.messageCount + 1 })
          if (m.channelId === activeChannelId) markRead(m.channelId)
          else addUnread(m)
          break
        }
        case 'channel.created':
        case 'channel.updated':
          channels.set(event.channel.id, event.channel)
          break
        case 'channel.deleted':
          channels.delete(event.channelId)
          messages.delete(event.channelId)
          unread.delete(event.channelId)
          unreadSeqs.delete(event.channelId)
          read.delete(event.channelId)
          break
        case 'thread.updated':
          threads.set(event.thread.id, event.thread)
          break
        case 'actor.updated':
          actors.set(event.actor.id, event.actor)
          break
        case 'actor.disconnected': {
          const a = actors.get(event.actorId)
          if (a) actors.set(a.id, { ...a, presence: 'idle', listeningOn: [], activity: null })
          break
        }
        case 'settings.updated':
          break
      }
    },

    markRead,

    /** Restores saved positions. With none (first run), everything already on the board is read. */
    restoreRead: (saved: Record<string, number> | null) => {
      for (const c of channels.values()) {
        if (!saved) read.set(c.id, c.lastSeq)
        else if (saved[c.id] !== undefined) read.set(c.id, saved[c.id]!)
      }
    },

    /** Visible channels holding messages past the last-read position. */
    behind: (): { id: string; after: number }[] =>
      [...channels.values()]
        .filter((c) => !c.archived && c.lastSeq > (read.get(c.id) ?? 0))
        .map((c) => ({ id: c.id, after: read.get(c.id) ?? 0 })),

    addUnread: (list: readonly Message[]) => list.forEach(addUnread),

    /** Visible channels (alphabetical) followed by DMs (most recent first). */
    sidebar: (): SidebarItem[] => {
      const all = [...channels.values()].filter((c) => !c.archived)
      const regular = all
        .filter((c) => c.kind === 'channel' && !isDmChannelId(c.id))
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((c): SidebarItem => ({ id: c.id, label: `# ${c.name || c.id}`, kind: 'channel' }))
      const dms = all
        .filter((c) => c.kind === 'dm' || isDmChannelId(c.id))
        .sort((a, b) => b.lastSeq - a.lastSeq)
        .map((c): SidebarItem => {
          const others = c.dmActorIds.filter((id) => id !== me)
          const names = (others.length === c.dmActorIds.length ? c.dmActorIds : others).map(actorLabel)
          return { id: c.id, label: `@ ${names.join(' ↔ ')}`, kind: 'dm' }
        })
      return [...regular, ...dms]
    },

    /** Actors present in a channel (or a thread within it), humans first. */
    members: (channelId: string, threadId: string | null): Actor[] =>
      [...actors.values()]
        .filter((a) =>
          threadId
            ? a.threads.some((t) => t.threadId === threadId) || a.channels.some((c) => c.channelId === channelId)
            : a.channels.some((c) => c.channelId === channelId),
        )
        .sort((a, b) => (a.kind === b.kind ? a.handle.localeCompare(b.handle) : a.kind === 'human' ? -1 : 1)),

    /** Handles usable for `@` completion in the given scope (scoped handles + actor ids). */
    handles: (channelId: string, threadId: string | null): string[] => {
      const out: string[] = []
      for (const a of actors.values()) {
        for (const t of a.threads) if (t.threadId === threadId) out.push(t.handle)
        for (const c of a.channels) if (c.channelId === channelId) out.push(c.handle)
      }
      return out.filter((h) => h !== me)
    },
  }
}

export type Store = ReturnType<typeof createStore>
