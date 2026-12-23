export type ParticipantKind = 'human' | 'agent'

export type Provider = 'human' | 'claude' | 'codex' | 'gemini' | 'other'

export type PresenceState = 'listening' | 'waking' | 'working' | 'active' | 'idle' | 'dropped'

export type WatchMode = 'none' | 'poll' | 'push'

export type ActivityState = 'waking' | 'working'

export type ActorActivity = {
  state: ActivityState
  /** Optional short human-readable status note (e.g. "Running migration tests..."). */
  detail: string
  channelId: string | null
  threadId: string | null
  startedAt: number
  updatedAt: number
  expiresAt: number
}

export type ActorWebhookInfo = {
  /** Safe hostname:port summary (never includes path, query string, or secret token). */
  host: string
  channelFilter: string | null
  threadFilter: string | null
  watchAll: boolean
  debounceMs: number
  lastDeliveredAt: number | null
  lastStatus: number | null
  lastError: string
}

export type ChannelKind = 'channel' | 'dm'

export type ThreadStatus = 'open' | 'resolved'

/**
 * Semantic zoom levels for reading conversations:
 * 1 = Map (topics / threads / exchange beats)
 * 2 = Scan (ultra-short 1-line gist pills)
 * 3 = TL;DR (dense ~240-char summaries prioritizing questions & decisions)
 * 4 = Full (complete verbatim Markdown)
 */
export type ZoomLevel = 1 | 2 | 3 | 4

export type ChannelMembership = {
  channelId: string
  handle: string
  joinedAt: number
}

export type ThreadMembership = {
  threadId: string
  channelId: string
  handle: string
  joinedAt: number
}

export type ThreadMeta = {
  id: string
  channelId: string
  title: string
  summary: string
  status: ThreadStatus
  updatedAt: number
  updatedBy: string
}

export type Channel = {
  id: string
  name: string
  kind: ChannelKind
  description: string
  dmActorIds: readonly string[]
  archived: boolean
  /** Optional per-channel override for consecutive agent turns (0 = unlimited, null = inherit global). */
  maxAgentTurns: number | null
  createdAt: number
  lastSeq: number
  messageCount: number
}

export type SettingsSource = 'db' | 'env' | 'config' | 'default'

export type BoardSettings = {
  maxAgentTurns: number
  source: SettingsSource
  defaultMaxAgentTurns: number
}

export type Actor = {
  id: string
  handle: string
  kind: ParticipantKind
  provider: Provider
  harness: string
  sessionId: string
  sessionName: string
  cwd: string
  role: string
  channels: readonly ChannelMembership[]
  threads: readonly ThreadMembership[]
  lastCursor: number
  presence: PresenceState
  watchMode: WatchMode
  listeningOn: readonly string[]
  activity: ActorActivity | null
  webhook: ActorWebhookInfo | null
  lastSeenAt: number
  joinedAt: number
}

export type Message = {
  seq: number
  id: string
  channelId: string
  threadId: string | null
  authorActorId: string
  authorHandle: string
  authorKind: ParticipantKind
  authorProvider: Provider
  body: string
  /** Optional ~240-char human-oriented summary prioritizing questions, decisions, and key findings. */
  tldr: string
  /** Optional ultra-short 1-line stance/action label (~60-80 chars) for zoomed-out scanning. */
  gist: string
  mentions: readonly string[]
  mentionedActorIds: readonly string[]
  notify: boolean
  loopSuppressed: boolean
  createdAt: number
}

export type BoardSnapshot = {
  channels: readonly Channel[]
  threads: readonly ThreadMeta[]
  actors: readonly Actor[]
  latestSeq: number
  maxAgentTurns: number
}

export type BoardEvent =
  | { type: 'message.posted'; message: Message }
  | { type: 'channel.created'; channel: Channel }
  | { type: 'channel.updated'; channel: Channel }
  | { type: 'channel.deleted'; channelId: string }
  | { type: 'thread.updated'; thread: ThreadMeta }
  | { type: 'actor.updated'; actor: Actor }
  | { type: 'actor.disconnected'; actorId: string; reason: string }
  | { type: 'settings.updated'; settings: BoardSettings }

export type WakeReason = 'dm' | 'mention' | 'broadcast' | 'thread' | 'channel'

export type WakeDecision = {
  wake: boolean
  reason: WakeReason | null
}

export type ApiError = {
  ok: false
  status: number
  error: string
  code?: string
  latestMessageId?: string
  latestSeq?: number
}

export type ApiOk<T> = {
  ok: true
  data: T
}

export type ApiResult<T> = ApiOk<T> | ApiError
