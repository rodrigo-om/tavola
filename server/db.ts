import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue, StatementSync } from 'node:sqlite'
import {
  dmChannelId,
  isDmChannelId,
  normalizeHandle,
  parseDmActorIds,
  parseMentions,
  parseProvider,
  resolveMentionsInScope,
  slugifyChannel,
} from '../shared/protocol.ts'
import type {
  Actor,
  ActorWebhookInfo,
  ApiResult,
  BoardSettings,
  Channel,
  ChannelMembership,
  Message,
  ParticipantKind,
  Provider,
  SettingsSource,
  ThreadMembership,
  ThreadMeta,
  ThreadStatus,
} from '../shared/types.ts'

type ChannelRow = {
  id: string
  name: string
  kind: string
  description: string
  dm_actor_ids: string
  archived: number
  max_agent_turns: number | null
  created_at: number
  last_seq: number | null
  message_count: number
}

type ActorRow = {
  id: string
  handle: string
  kind: string
  provider: string
  harness: string
  session_id: string
  session_name: string
  cwd: string
  role: string
  last_cursor: number
  last_seen_at: number
  joined_at: number
}

type MemberRow = {
  channel_id: string
  actor_id: string
  handle: string
  joined_at: number
}

type ThreadRow = {
  id: string
  channel_id: string
  title: string
  summary: string
  status: string
  updated_at: number
  updated_by: string
}

type ThreadMemberRow = {
  thread_id: string
  channel_id: string
  actor_id: string
  handle: string
  joined_at: number
}

type ActorWebhookRow = {
  actor_id: string
  url: string
  secret: string
  channel_filter: string
  thread_filter: string
  watch_all: number
  debounce_ms: number
  created_at: number
  updated_at: number
  last_delivered_at: number | null
  last_status: number | null
  last_error: string
}

export type StoredWebhook = {
  actorId: string
  url: string
  secret: string
  channelFilter: string | null
  threadFilter: string | null
  watchAll: boolean
  debounceMs: number
  createdAt: number
  updatedAt: number
  lastDeliveredAt: number | null
  lastStatus: number | null
  lastError: string
}

type MessageRow = {
  seq: number
  id: string
  channel_id: string
  thread_id: string | null
  author_actor_id: string
  author_handle: string
  author_kind: string
  author_provider: string
  body: string
  tldr: string
  gist: string
  mentions: string
  mentioned_actor_ids: string
  notify: number
  loop_suppressed: number
  created_at: number
}

const DEFAULT_MAX_AGENT_TURNS = 4
const MAX_ALLOWED_AGENT_TURNS = 1000

const BASELINE_V2_SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm')),
  description TEXT NOT NULL DEFAULT '',
  dm_actor_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS actors (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  provider TEXT NOT NULL DEFAULT 'other',
  harness TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  session_name TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  last_seen_at INTEGER NOT NULL,
  joined_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_actors_session_id ON actors(session_id) WHERE session_id != '';

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, actor_id)
);

CREATE INDEX IF NOT EXISTS idx_members_actor ON channel_members(actor_id);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  thread_id TEXT,
  author_actor_id TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
  author_provider TEXT NOT NULL DEFAULT 'other',
  body TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  mentioned_actor_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq);
`

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean => {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  return rows.some((r) => r.name === column)
}

/**
 * Applies incremental schema migrations without ever dropping existing tables or data.
 */
const migrate = (db: DatabaseSync) => {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

  if (current < 2) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(BASELINE_V2_SCHEMA)
      db.exec('PRAGMA user_version = 2')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV2 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV2 < 3) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!hasColumn(db, 'actors', 'last_cursor')) {
        db.exec('ALTER TABLE actors ADD COLUMN last_cursor INTEGER NOT NULL DEFAULT 0')
      }
      if (!hasColumn(db, 'messages', 'notify')) {
        db.exec('ALTER TABLE messages ADD COLUMN notify INTEGER NOT NULL DEFAULT 1')
      }
      if (!hasColumn(db, 'messages', 'loop_suppressed')) {
        db.exec('ALTER TABLE messages ADD COLUMN loop_suppressed INTEGER NOT NULL DEFAULT 0')
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS turn_counters (
          scope_key TEXT PRIMARY KEY,
          consecutive_agent_turns INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `)
      db.exec('PRAGMA user_version = 3')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV3 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV3 < 4) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!hasColumn(db, 'channels', 'archived')) {
        db.exec('ALTER TABLE channels ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
      }
      db.exec('PRAGMA user_version = 4')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV4 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV4 < 5) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
          updated_at INTEGER NOT NULL,
          updated_by TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_threads_channel ON threads(channel_id, updated_at);

        CREATE TABLE IF NOT EXISTS thread_members (
          thread_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
          handle TEXT NOT NULL,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (thread_id, actor_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_members_actor ON thread_members(actor_id);
        CREATE INDEX IF NOT EXISTS idx_thread_members_channel ON thread_members(channel_id);
      `)
      db.exec('PRAGMA user_version = 5')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV5 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV5 < 6) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `)
      if (!hasColumn(db, 'channels', 'max_agent_turns')) {
        db.exec('ALTER TABLE channels ADD COLUMN max_agent_turns INTEGER')
      }
      db.exec('PRAGMA user_version = 6')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV6 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV6 < 7) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS actor_webhooks (
          actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
          url TEXT NOT NULL,
          secret TEXT NOT NULL DEFAULT '',
          channel_filter TEXT NOT NULL DEFAULT '',
          thread_filter TEXT NOT NULL DEFAULT '',
          watch_all INTEGER NOT NULL DEFAULT 0,
          debounce_ms INTEGER NOT NULL DEFAULT 2000,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_delivered_at INTEGER,
          last_status INTEGER,
          last_error TEXT NOT NULL DEFAULT ''
        );
      `)
      db.exec('PRAGMA user_version = 7')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const afterV7 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (afterV7 < 8) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!hasColumn(db, 'messages', 'tldr')) {
        db.exec("ALTER TABLE messages ADD COLUMN tldr TEXT NOT NULL DEFAULT ''")
      }
      if (!hasColumn(db, 'messages', 'gist')) {
        db.exec("ALTER TABLE messages ADD COLUMN gist TEXT NOT NULL DEFAULT ''")
      }
      db.exec('PRAGMA user_version = 8')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

const parseJsonStringArray = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    // Non-critical JSON array column falls back to empty list.
  }
  return []
}

const toChannel = (row: ChannelRow): Channel => ({
  id: row.id,
  name: row.name,
  kind: row.kind === 'dm' ? 'dm' : 'channel',
  description: row.description,
  dmActorIds: parseJsonStringArray(row.dm_actor_ids),
  archived: row.archived !== 0,
  maxAgentTurns:
    typeof row.max_agent_turns === 'number' && Number.isFinite(row.max_agent_turns)
      ? row.max_agent_turns
      : null,
  createdAt: row.created_at,
  lastSeq: row.last_seq ?? 0,
  messageCount: row.message_count,
})

const toThreadMeta = (row: ThreadRow): ThreadMeta => ({
  id: row.id,
  channelId: row.channel_id,
  title: row.title,
  summary: row.summary,
  status: row.status === 'resolved' ? 'resolved' : 'open',
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
})

const toMessage = (row: MessageRow): Message => ({
  seq: row.seq,
  id: row.id,
  channelId: row.channel_id,
  threadId: row.thread_id,
  authorActorId: row.author_actor_id,
  authorHandle: row.author_handle,
  authorKind: row.author_kind === 'human' ? 'human' : 'agent',
  authorProvider: parseProvider(row.author_provider),
  body: row.body,
  tldr: row.tldr ?? '',
  gist: row.gist ?? '',
  mentions: parseJsonStringArray(row.mentions),
  mentionedActorIds: parseJsonStringArray(row.mentioned_actor_ids),
  notify: row.notify !== 0,
  loopSuppressed: row.loop_suppressed !== 0,
  createdAt: row.created_at,
})

const validateTurnsValue = (value: number): number | null => {
  if (!Number.isFinite(value) || !Number.isInteger(value)) return null
  if (value < 0 || value > MAX_ALLOWED_AGENT_TURNS) return null
  return value
}

const readConfigFileMaxTurns = (dbPath: string, explicitConfigPath?: string): number | null => {
  const candidate =
    explicitConfigPath ??
    process.env.TAVOLA_CONFIG ??
    (dbPath !== ':memory:' ? join(dirname(dbPath), 'config.json') : null)
  if (!candidate || !existsSync(candidate)) return null
  try {
    const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { maxAgentTurns?: unknown }
    if (typeof parsed.maxAgentTurns === 'number') {
      return validateTurnsValue(parsed.maxAgentTurns)
    }
  } catch {
    // Ignore malformed optional config.json rather than crashing startup.
  }
  return null
}

const resolveFallbackMaxTurns = (
  dbPath: string,
  options: StoreOptions,
): { value: number; source: Exclude<SettingsSource, 'db'> } => {
  if (options.maxAgentTurns !== undefined && Number.isFinite(options.maxAgentTurns) && options.maxAgentTurns >= 0) {
    return { value: Math.min(Math.floor(options.maxAgentTurns), MAX_ALLOWED_AGENT_TURNS), source: 'config' }
  }
  const envVal = process.env.TAVOLA_MAX_AGENT_TURNS
  if (envVal !== undefined && envVal.trim() !== '') {
    const parsed = Number.parseInt(envVal, 10)
    if (Number.isFinite(parsed) && parsed >= 0) {
      return { value: Math.min(parsed, MAX_ALLOWED_AGENT_TURNS), source: 'env' }
    }
  }
  const fromFile = readConfigFileMaxTurns(dbPath, options.configPath)
  if (fromFile !== null) {
    return { value: fromFile, source: 'config' }
  }
  return { value: DEFAULT_MAX_AGENT_TURNS, source: 'default' }
}

const toStoredWebhook = (row: ActorWebhookRow): StoredWebhook => ({
  actorId: row.actor_id,
  url: row.url,
  secret: row.secret,
  channelFilter: row.channel_filter || null,
  threadFilter: row.thread_filter || null,
  watchAll: row.watch_all !== 0,
  debounceMs: row.debounce_ms,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastDeliveredAt: row.last_delivered_at,
  lastStatus: row.last_status,
  lastError: row.last_error,
})

const safeWebhookHost = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).host
  } catch {
    return 'webhook'
  }
}

const toActorWebhookInfo = (row: ActorWebhookRow): ActorWebhookInfo => ({
  host: safeWebhookHost(row.url),
  channelFilter: row.channel_filter || null,
  threadFilter: row.thread_filter || null,
  watchAll: row.watch_all !== 0,
  debounceMs: row.debounce_ms,
  lastDeliveredAt: row.last_delivered_at,
  lastStatus: row.last_status,
  lastError: row.last_error,
})

export type StoredActor = Omit<Actor, 'presence' | 'listeningOn' | 'watchMode' | 'activity'>

export type StoreOptions = {
  now?: () => number
  maxAgentTurns?: number
  configPath?: string
}

export type Store = ReturnType<typeof openStore>

export const openStore = (dbPath: string, options: StoreOptions = {}) => {
  const now = options.now ?? Date.now
  const fallbackTurns = resolveFallbackMaxTurns(dbPath, options)

  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  const db = new DatabaseSync(dbPath)
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL')
  }
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)

  const statements = new Map<string, StatementSync>()
  const stmt = (sql: string): StatementSync => {
    let prepared = statements.get(sql)
    if (!prepared) {
      prepared = db.prepare(sql)
      statements.set(sql, prepared)
    }
    return prepared
  }

  let savepoints = 0
  const tx = <T>(fn: () => T): T => {
    const isOuter = !db.isTransaction
    const sp = `sp_${(savepoints += 1)}`
    db.exec(isOuter ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`)
    try {
      const value = fn()
      db.exec(isOuter ? 'COMMIT' : `RELEASE ${sp}`)
      return value
    } catch (error) {
      db.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO ${sp}`)
      if (!isOuter) db.exec(`RELEASE ${sp}`)
      throw error
    }
  }

  stmt(
    `INSERT OR IGNORE INTO channels (id, name, kind, description, dm_actor_ids, created_at)
     VALUES ('general', 'general', 'channel', 'Main Távola channel', '[]', ?)`,
  ).run(now())

  const latestSeq = (): number => {
    const row = stmt('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages').get() as { seq: number }
    return row.seq
  }

  const membershipsForActor = (actorId: string): ChannelMembership[] => {
    const rows = stmt(
      `SELECT channel_id, actor_id, handle, joined_at
       FROM channel_members
       WHERE actor_id = ?
       ORDER BY joined_at ASC`,
    ).all(actorId) as unknown as MemberRow[]
    return rows.map((r) => ({
      channelId: r.channel_id,
      handle: r.handle,
      joinedAt: r.joined_at,
    }))
  }

  const membersOfChannel = (channelId: string): { actorId: string; handle: string }[] => {
    const rows = stmt(
      `SELECT channel_id, actor_id, handle, joined_at
       FROM channel_members
       WHERE channel_id = ?
       ORDER BY joined_at ASC`,
    ).all(channelId) as unknown as MemberRow[]
    return rows.map((r) => ({ actorId: r.actor_id, handle: r.handle }))
  }

  const threadMembershipsForActor = (actorId: string): ThreadMembership[] => {
    const rows = stmt(
      `SELECT thread_id, channel_id, actor_id, handle, joined_at
       FROM thread_members
       WHERE actor_id = ?
       ORDER BY joined_at ASC`,
    ).all(actorId) as unknown as ThreadMemberRow[]
    return rows.map((r) => ({
      threadId: r.thread_id,
      channelId: r.channel_id,
      handle: r.handle,
      joinedAt: r.joined_at,
    }))
  }

  const membersOfThread = (threadId: string): { actorId: string; handle: string }[] => {
    const rows = stmt(
      `SELECT thread_id, channel_id, actor_id, handle, joined_at
       FROM thread_members
       WHERE thread_id = ?
       ORDER BY joined_at ASC`,
    ).all(threadId) as unknown as ThreadMemberRow[]
    return rows.map((r) => ({ actorId: r.actor_id, handle: r.handle }))
  }

  const listThreads = (channelId?: string): ThreadMeta[] => {
    const rows = (
      channelId
        ? stmt(
            `SELECT id, channel_id, title, summary, status, updated_at, updated_by
             FROM threads WHERE channel_id = ? ORDER BY updated_at DESC`,
          ).all(channelId)
        : stmt(
            `SELECT id, channel_id, title, summary, status, updated_at, updated_by
             FROM threads ORDER BY updated_at DESC`,
          ).all()
    ) as unknown as ThreadRow[]
    return rows.map(toThreadMeta)
  }

  const getThread = (threadId: string): ThreadMeta | null => {
    const row = stmt(
      `SELECT id, channel_id, title, summary, status, updated_at, updated_by
       FROM threads WHERE id = ?`,
    ).get(threadId) as unknown as ThreadRow | undefined
    return row ? toThreadMeta(row) : null
  }

  const resolveThreadRoot = (rawThreadId: string): { rootId: string; channelId: string } | null => {
    const row = stmt('SELECT id, channel_id, thread_id FROM messages WHERE id = ?').get(rawThreadId) as
      | { id: string; channel_id: string; thread_id: string | null }
      | undefined
    if (!row) return null
    return { rootId: row.thread_id ?? row.id, channelId: row.channel_id }
  }

  const upsertThreadMeta = (input: {
    threadId: string
    title?: string
    summary?: string
    status?: ThreadStatus
    updatedBy?: string
  }): ApiResult<{ thread: ThreadMeta }> => {
    const resolved = resolveThreadRoot(input.threadId)
    if (!resolved) {
      return {
        ok: false,
        status: 404,
        code: 'thread_not_found',
        error: `Thread root message ${input.threadId} not found.`,
      }
    }
    const existing = getThread(resolved.rootId)
    const nextTitle =
      input.title !== undefined ? input.title.trim().slice(0, 120) : (existing?.title ?? '')
    const nextSummary =
      input.summary !== undefined ? input.summary.trim().slice(0, 4000) : (existing?.summary ?? '')
    const nextStatus: ThreadStatus =
      input.status === 'resolved' || input.status === 'open'
        ? input.status
        : (existing?.status ?? 'open')
    const nextUpdatedBy = (input.updatedBy ?? existing?.updatedBy ?? '').trim().slice(0, 64)
    const ts = now()

    stmt(
      `INSERT INTO threads (id, channel_id, title, summary, status, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         summary = excluded.summary,
         status = excluded.status,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(resolved.rootId, resolved.channelId, nextTitle, nextSummary, nextStatus, ts, nextUpdatedBy)

    const thread = getThread(resolved.rootId)
    if (!thread) return { ok: false, status: 500, error: 'Failed to load updated thread.' }
    return { ok: true, data: { thread } }
  }

  const getWebhookRow = (actorId: string): ActorWebhookRow | undefined =>
    stmt(
      `SELECT actor_id, url, secret, channel_filter, thread_filter, watch_all, debounce_ms,
              created_at, updated_at, last_delivered_at, last_status, last_error
       FROM actor_webhooks WHERE actor_id = ?`,
    ).get(actorId) as unknown as ActorWebhookRow | undefined

  const getWebhook = (actorId: string): StoredWebhook | null => {
    const row = getWebhookRow(actorId)
    return row ? toStoredWebhook(row) : null
  }

  const listWebhooks = (): StoredWebhook[] => {
    const rows = stmt(
      `SELECT actor_id, url, secret, channel_filter, thread_filter, watch_all, debounce_ms,
              created_at, updated_at, last_delivered_at, last_status, last_error
       FROM actor_webhooks ORDER BY created_at ASC`,
    ).all() as unknown as ActorWebhookRow[]
    return rows.map(toStoredWebhook)
  }

  const upsertWebhook = (input: {
    actorId: string
    url: string
    secret?: string
    channelFilter?: string | null
    threadFilter?: string | null
    watchAll?: boolean
    debounceMs?: number
  }): StoredWebhook | null => {
    const actorExists = stmt('SELECT id FROM actors WHERE id = ?').get(input.actorId) as
      | { id: string }
      | undefined
    if (!actorExists) return null
    const existing = getWebhookRow(input.actorId)
    const ts = now()
    const channelFilter = (input.channelFilter ?? '').trim().slice(0, 64)
    const threadFilter = (input.threadFilter ?? '').trim().slice(0, 64)
    const watchAll = input.watchAll ? 1 : 0
    const rawDebounce =
      typeof input.debounceMs === 'number' && Number.isFinite(input.debounceMs)
        ? Math.floor(input.debounceMs)
        : 2000
    const debounceMs = Math.max(0, Math.min(rawDebounce, 30_000))
    const secret = (input.secret ?? '').slice(0, 256)

    stmt(
      `INSERT INTO actor_webhooks
         (actor_id, url, secret, channel_filter, thread_filter, watch_all, debounce_ms,
          created_at, updated_at, last_delivered_at, last_status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
       ON CONFLICT(actor_id) DO UPDATE SET
         url = excluded.url,
         secret = excluded.secret,
         channel_filter = excluded.channel_filter,
         thread_filter = excluded.thread_filter,
         watch_all = excluded.watch_all,
         debounce_ms = excluded.debounce_ms,
         updated_at = excluded.updated_at,
         last_error = ''`,
    ).run(
      input.actorId,
      input.url,
      secret,
      channelFilter,
      threadFilter,
      watchAll,
      debounceMs,
      existing?.created_at ?? ts,
      ts,
      existing?.last_delivered_at ?? null,
      existing?.last_status ?? null,
    )
    return getWebhook(input.actorId)
  }

  const recordWebhookDelivery = (
    actorId: string,
    status: number | null,
    error: string,
    deliveredAt: number | null = null,
  ) => {
    stmt(
      `UPDATE actor_webhooks
       SET last_delivered_at = COALESCE(?, last_delivered_at),
           last_status = ?,
           last_error = ?,
           updated_at = ?
       WHERE actor_id = ?`,
    ).run(deliveredAt, status, error.slice(0, 240), now(), actorId)
  }

  const deleteWebhook = (actorId: string): boolean => {
    const info = stmt('DELETE FROM actor_webhooks WHERE actor_id = ?').run(actorId)
    return Number(info.changes ?? 0) > 0
  }

  const toStoredActor = (row: ActorRow): StoredActor => {
    const wh = getWebhookRow(row.id)
    return {
      id: row.id,
      handle: row.handle,
      kind: row.kind === 'human' ? 'human' : 'agent',
      provider: parseProvider(row.provider),
      harness: row.harness,
      sessionId: row.session_id,
      sessionName: row.session_name,
      cwd: row.cwd,
      role: row.role,
      channels: membershipsForActor(row.id),
      threads: threadMembershipsForActor(row.id),
      lastCursor: row.last_cursor,
      webhook: wh ? toActorWebhookInfo(wh) : null,
      lastSeenAt: row.last_seen_at,
      joinedAt: row.joined_at,
    }
  }

  const getSettings = (): BoardSettings => {
    const row = stmt('SELECT value FROM settings WHERE key = ?').get('max_agent_turns') as
      | { value: string }
      | undefined
    if (row) {
      const parsed = Number.parseInt(row.value, 10)
      const valid = validateTurnsValue(parsed)
      if (valid !== null) {
        return {
          maxAgentTurns: valid,
          source: 'db',
          defaultMaxAgentTurns: fallbackTurns.value,
        }
      }
    }
    return {
      maxAgentTurns: fallbackTurns.value,
      source: fallbackTurns.source,
      defaultMaxAgentTurns: fallbackTurns.value,
    }
  }

  const updateSettings = (input: {
    maxAgentTurns?: number | null
  }): ApiResult<{ settings: BoardSettings }> => {
    if (input.maxAgentTurns === null) {
      stmt('DELETE FROM settings WHERE key = ?').run('max_agent_turns')
      return { ok: true, data: { settings: getSettings() } }
    }
    if (input.maxAgentTurns !== undefined) {
      const valid = validateTurnsValue(input.maxAgentTurns)
      if (valid === null) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_max_agent_turns',
          error: `maxAgentTurns must be an integer between 0 (unlimited) and ${MAX_ALLOWED_AGENT_TURNS}.`,
        }
      }
      stmt(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('max_agent_turns', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(String(valid), now())
    }
    return { ok: true, data: { settings: getSettings() } }
  }

  const listChannels = (): Channel[] => {
    const rows = stmt(
      `SELECT c.id, c.name, c.kind, c.description, c.dm_actor_ids, c.archived, c.max_agent_turns, c.created_at,
              MAX(m.seq) AS last_seq, COUNT(m.seq) AS message_count
       FROM channels c
       LEFT JOIN messages m ON m.channel_id = c.id
       GROUP BY c.id
       ORDER BY CASE WHEN c.id = 'general' THEN 0 ELSE 1 END,
                c.archived ASC,
                CASE WHEN c.kind = 'channel' THEN 0 ELSE 1 END,
                COALESCE(MAX(m.seq), 0) DESC,
                c.created_at ASC`,
    ).all() as unknown as ChannelRow[]
    return rows.map(toChannel)
  }

  const getChannel = (id: string): Channel | null => {
    const row = stmt(
      `SELECT c.id, c.name, c.kind, c.description, c.dm_actor_ids, c.archived, c.max_agent_turns, c.created_at,
              MAX(m.seq) AS last_seq, COUNT(m.seq) AS message_count
       FROM channels c
       LEFT JOIN messages m ON m.channel_id = c.id
       WHERE c.id = ?
       GROUP BY c.id`,
    ).get(id) as unknown as ChannelRow | undefined
    return row ? toChannel(row) : null
  }

  const updateChannel = (input: {
    id: string
    name?: string
    description?: string
    archived?: boolean
    maxAgentTurns?: number | null
  }): ApiResult<{ channel: Channel }> => {
    const existing = getChannel(input.id)
    if (!existing) {
      return { ok: false, status: 404, code: 'channel_not_found', error: `Channel ${input.id} not found.` }
    }
    if (existing.id === 'general' && input.archived === true) {
      return {
        ok: false,
        status: 400,
        code: 'cannot_archive_general',
        error: 'The #general channel cannot be archived.',
      }
    }
    let nextMaxTurns: number | null = existing.maxAgentTurns
    if (input.maxAgentTurns === null) {
      nextMaxTurns = null
    } else if (input.maxAgentTurns !== undefined) {
      const valid = validateTurnsValue(input.maxAgentTurns)
      if (valid === null) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_max_agent_turns',
          error: `maxAgentTurns must be an integer between 0 (unlimited) and ${MAX_ALLOWED_AGENT_TURNS}.`,
        }
      }
      nextMaxTurns = valid
    }
    const nextName =
      input.name !== undefined && input.name.trim() !== ''
        ? input.name.trim().slice(0, 48)
        : existing.name
    const nextDescription =
      input.description !== undefined ? input.description.trim().slice(0, 240) : existing.description
    const nextArchived = input.archived !== undefined ? input.archived : existing.archived

    stmt('UPDATE channels SET name = ?, description = ?, archived = ?, max_agent_turns = ? WHERE id = ?').run(
      nextName,
      nextDescription,
      nextArchived ? 1 : 0,
      nextMaxTurns,
      existing.id,
    )
    const updated = getChannel(existing.id)
    if (!updated) return { ok: false, status: 500, error: 'Failed to reload updated channel.' }
    return { ok: true, data: { channel: updated } }
  }

  const deleteChannel = (id: string): ApiResult<{ channelId: string; affectedActorIds: string[] }> => {
    if (id === 'general') {
      return {
        ok: false,
        status: 400,
        code: 'cannot_delete_general',
        error: 'The #general channel cannot be deleted.',
      }
    }
    const existing = getChannel(id)
    if (!existing) {
      return { ok: false, status: 404, code: 'channel_not_found', error: `Channel ${id} not found.` }
    }
    return tx(() => {
      const affected = new Set<string>(membersOfChannel(id).map((m) => m.actorId))
      const threadMemberRows = stmt('SELECT DISTINCT actor_id FROM thread_members WHERE channel_id = ?').all(id) as {
        actor_id: string
      }[]
      for (const r of threadMemberRows) affected.add(r.actor_id)
      stmt('DELETE FROM thread_members WHERE channel_id = ?').run(id)
      stmt('DELETE FROM threads WHERE channel_id = ?').run(id)
      stmt('DELETE FROM messages WHERE channel_id = ?').run(id)
      stmt('DELETE FROM channel_members WHERE channel_id = ?').run(id)
      stmt('DELETE FROM turn_counters WHERE scope_key LIKE ?').run(`${id}:%`)
      stmt('DELETE FROM channels WHERE id = ?').run(id)
      return { ok: true, data: { channelId: id, affectedActorIds: [...affected] } }
    })
  }

  const createChannel = (input: {
    name: string
    description?: string
  }): ApiResult<{ channel: Channel; created: boolean }> => {
    const slug = slugifyChannel(input.name)
    if (!slug) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_channel',
        error: 'Channel name must use letters, numbers, dashes or underscores (1–48 chars).',
      }
    }
    const existing = getChannel(slug)
    if (existing) return { ok: true, data: { channel: existing, created: false } }
    const description = (input.description ?? '').trim().slice(0, 240)
    stmt(
      `INSERT INTO channels (id, name, kind, description, dm_actor_ids, created_at)
       VALUES (?, ?, 'channel', ?, '[]', ?)`,
    ).run(slug, slug, description, now())
    const channel = getChannel(slug)
    if (!channel) return { ok: false, status: 500, error: 'Failed to read created channel.' }
    return { ok: true, data: { channel, created: true } }
  }

  const getActor = (actorId: string): StoredActor | null => {
    const row = stmt(
      `SELECT id, handle, kind, provider, harness, session_id, session_name, cwd, role,
              last_cursor, last_seen_at, joined_at
       FROM actors WHERE id = ?`,
    ).get(actorId) as unknown as ActorRow | undefined
    return row ? toStoredActor(row) : null
  }

  const findActorBySessionId = (sessionId: string): StoredActor | null => {
    if (!sessionId) return null
    const row = stmt(
      `SELECT id, handle, kind, provider, harness, session_id, session_name, cwd, role,
              last_cursor, last_seen_at, joined_at
       FROM actors WHERE session_id = ? LIMIT 1`,
    ).get(sessionId) as unknown as ActorRow | undefined
    return row ? toStoredActor(row) : null
  }

  const listActors = (): StoredActor[] => {
    const rows = stmt(
      `SELECT id, handle, kind, provider, harness, session_id, session_name, cwd, role,
              last_cursor, last_seen_at, joined_at
       FROM actors
       ORDER BY CASE WHEN kind = 'human' THEN 0 ELSE 1 END, last_seen_at DESC, id ASC`,
    ).all() as unknown as ActorRow[]
    return rows.map(toStoredActor)
  }

  const allocateActorId = (kind: ParticipantKind, base: string): string => {
    if (kind === 'human') {
      if (!getActor(base)) return base
      let n = 2
      while (getActor(`${base}-${n}`)) n += 1
      return `${base}-${n}`
    }
    let n = 1
    while (getActor(`${base}-${n}`)) n += 1
    return `${base}-${n}`
  }

  const pickChannelHandle = (
    channelId: string,
    actorId: string,
    desired: string,
  ): { handle: string; adjusted: boolean } => {
    const taken = new Set(
      membersOfChannel(channelId)
        .filter((m) => m.actorId !== actorId)
        .map((m) => m.handle),
    )
    if (!taken.has(desired)) return { handle: desired, adjusted: false }
    let n = 2
    while (taken.has(`${desired}-${n}`)) n += 1
    return { handle: `${desired}-${n}`, adjusted: true }
  }

  const pickThreadHandle = (
    threadId: string,
    actorId: string,
    desired: string,
  ): { handle: string; adjusted: boolean } => {
    const taken = new Set(
      membersOfThread(threadId)
        .filter((m) => m.actorId !== actorId)
        .map((m) => m.handle),
    )
    if (!taken.has(desired)) return { handle: desired, adjusted: false }
    let n = 2
    while (taken.has(`${desired}-${n}`)) n += 1
    return { handle: `${desired}-${n}`, adjusted: true }
  }

  const ensureDmChannel = (actorA: StoredActor, actorB: StoredActor): { channel: Channel; created: boolean } => {
    const id = dmChannelId(actorA.id, actorB.id)
    const existing = getChannel(id)
    if (existing) return { channel: existing, created: false }
    const ids = parseDmActorIds(id)
    const first = ids[0] === actorA.id ? actorA : actorB
    const second = ids[0] === actorA.id ? actorB : actorA
    const name = `${first.handle} ↔ ${second.handle}`
    stmt(
      `INSERT OR IGNORE INTO channels (id, name, kind, description, dm_actor_ids, created_at)
       VALUES (?, ?, 'dm', '', ?, ?)`,
    ).run(id, name, JSON.stringify(ids), now())
    return { channel: getChannel(id)!, created: true }
  }

  const joinActor = (input: {
    actorId?: string
    handle?: string
    channel?: string
    threadId?: string
    kind?: ParticipantKind
    provider?: Provider
    harness?: string
    sessionId?: string
    sessionName?: string
    cwd?: string
    role?: string
  }): ApiResult<{
    actor: StoredActor
    channel: Channel
    channelCreated: boolean
    channelHandle: string
    handleAdjusted: boolean
    threadId: string | null
    thread: ThreadMeta | null
  }> => {
    return tx(() => {
      const ts = now()
      const requestedThread = input.threadId?.trim() || null
      let resolvedThread: { rootId: string; channelId: string } | null = null
      if (requestedThread) {
        resolvedThread = resolveThreadRoot(requestedThread)
        if (!resolvedThread) {
          return {
            ok: false,
            status: 404,
            code: 'thread_not_found',
            error: `Thread ${requestedThread} not found.`,
          }
        }
      }

      const cleanSessionId = (input.sessionId ?? '').trim().slice(0, 128)
      const requestedId = input.actorId ? normalizeHandle(input.actorId) : null
      const existing =
        (requestedId ? getActor(requestedId) : null) ??
        (cleanSessionId ? findActorBySessionId(cleanSessionId) : null)

      const kind: ParticipantKind =
        input.kind ?? existing?.kind ?? (input.provider === 'human' ? 'human' : 'agent')
      const provider: Provider = input.provider
        ? parseProvider(input.provider, kind === 'human' ? 'human' : 'other')
        : existing?.provider ?? (kind === 'human' ? 'human' : 'other')

      let desiredHandle: string | null = null
      if (input.handle !== undefined && input.handle.trim() !== '') {
        desiredHandle = normalizeHandle(input.handle)
        if (!desiredHandle) {
          return {
            ok: false,
            status: 400,
            code: 'invalid_handle',
            error: 'Handle must start with a letter and use 1–32 lowercase letters, numbers, dashes or underscores.',
          }
        }
      } else {
        desiredHandle = existing?.handle ?? (kind === 'human' ? 'human' : provider !== 'other' ? provider : 'agent')
      }

      const actorId = existing
        ? existing.id
        : requestedId && !getActor(requestedId)
          ? requestedId
          : allocateActorId(kind, kind === 'human' ? desiredHandle : provider !== 'other' ? provider : desiredHandle)

      const harness = (input.harness ?? existing?.harness ?? '').trim().slice(0, 64)
      const sessionId = cleanSessionId || existing?.sessionId || ''
      const sessionName = (input.sessionName ?? existing?.sessionName ?? '').trim().slice(0, 120)
      const cwd = (input.cwd ?? existing?.cwd ?? '').trim().slice(0, 512)
      const role = (input.role ?? existing?.role ?? '').trim().slice(0, 160)
      const initialCursor = existing ? existing.lastCursor : latestSeq()

      stmt(
        `INSERT INTO actors (
           id, handle, kind, provider, harness, session_id, session_name, cwd, role,
           last_cursor, last_seen_at, joined_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           handle = excluded.handle,
           kind = excluded.kind,
           provider = excluded.provider,
           harness = excluded.harness,
           session_id = excluded.session_id,
           session_name = excluded.session_name,
           cwd = excluded.cwd,
           role = excluded.role,
           last_seen_at = excluded.last_seen_at`,
      ).run(actorId, desiredHandle, kind, provider, harness, sessionId, sessionName, cwd, role, initialCursor, ts, ts)

      if (resolvedThread) {
        const channel = getChannel(resolvedThread.channelId)
        if (!channel) {
          return { ok: false, status: 404, code: 'channel_not_found', error: `Channel ${resolvedThread.channelId} not found.` }
        }
        const { handle: threadHandle, adjusted: handleAdjusted } = pickThreadHandle(
          resolvedThread.rootId,
          actorId,
          desiredHandle,
        )
        stmt(
          `INSERT INTO thread_members (thread_id, channel_id, actor_id, handle, joined_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(thread_id, actor_id) DO UPDATE SET handle = excluded.handle`,
        ).run(resolvedThread.rootId, channel.id, actorId, threadHandle, ts)

        const actor = getActor(actorId)
        if (!actor) return { ok: false, status: 500, error: 'Failed to load joined actor.' }
        return {
          ok: true,
          data: {
            actor,
            channel,
            channelCreated: false,
            channelHandle: threadHandle,
            handleAdjusted,
            threadId: resolvedThread.rootId,
            thread: getThread(resolvedThread.rootId),
          },
        }
      }

      const channelName = (input.channel ?? 'general').trim() || 'general'
      const chResult = createChannel({ name: channelName })
      if (!chResult.ok) return chResult

      const { channel, created: channelCreated } = chResult.data
      const { handle: channelHandle, adjusted: handleAdjusted } = pickChannelHandle(
        channel.id,
        actorId,
        desiredHandle,
      )

      stmt(
        `INSERT INTO channel_members (channel_id, actor_id, handle, joined_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id, actor_id) DO UPDATE SET handle = excluded.handle`,
      ).run(channel.id, actorId, channelHandle, ts)

      const actor = getActor(actorId)
      if (!actor) return { ok: false, status: 500, error: 'Failed to load joined actor.' }

      return {
        ok: true,
        data: {
          actor,
          channel: getChannel(channel.id) ?? channel,
          channelCreated,
          channelHandle,
          handleAdjusted,
          threadId: null,
          thread: null,
        },
      }
    })
  }

  const leaveChannel = (actorId: string, channelId: string): StoredActor | null => {
    stmt('DELETE FROM channel_members WHERE actor_id = ? AND channel_id = ?').run(actorId, channelId)
    return getActor(actorId)
  }

  const leaveThread = (actorId: string, threadId: string): StoredActor | null => {
    stmt('DELETE FROM thread_members WHERE actor_id = ? AND thread_id = ?').run(actorId, threadId)
    return getActor(actorId)
  }

  const touchActor = (actorId: string): StoredActor | null => {
    const existing = getActor(actorId)
    if (!existing) return null
    stmt('UPDATE actors SET last_seen_at = ? WHERE id = ?').run(now(), actorId)
    return getActor(actorId)
  }

  const advanceCursor = (actorId: string, cursor: number): StoredActor | null => {
    const existing = getActor(actorId)
    if (!existing) return null
    const safeCursor = Math.max(existing.lastCursor, Math.floor(cursor))
    stmt('UPDATE actors SET last_cursor = ?, last_seen_at = ? WHERE id = ?').run(safeCursor, now(), actorId)
    return getActor(actorId)
  }

  const resolveRecipientActor = (sender: StoredActor, rawTo: string): StoredActor | null => {
    const key = normalizeHandle(rawTo)
    if (!key) return null
    const exact = getActor(key)
    if (exact) return exact

    const senderChannels = new Set(sender.channels.map((c) => c.channelId))
    const all = listActors().filter((a) => a.id !== sender.id)
    const sharedMatch = all.find((a) =>
      a.channels.some((m) => senderChannels.has(m.channelId) && m.handle === key),
    )
    if (sharedMatch) return sharedMatch

    const globalMatches = all.filter((a) => a.handle === key)
    return globalMatches.length === 1 ? globalMatches[0]! : null
  }

  const postMessage = (input: {
    channel?: string
    to?: string
    threadId?: string | null
    actorId?: string
    as?: string
    kind?: ParticipantKind
    provider?: Provider
    harness?: string
    body: string
    tldr?: string
    gist?: string
    afterMessageId?: string
    notify?: boolean
  }): ApiResult<{
    message: Message
    channel: Channel
    channelCreated: boolean
    actor: StoredActor
    loopSuppressed: boolean
    agentTurnCount: number
    maxAgentTurns: number
  }> => {
    const body = input.body.trim()
    if (!body) {
      return { ok: false, status: 400, code: 'empty_body', error: 'Message body cannot be empty.' }
    }
    if (body.length > 16_000) {
      return { ok: false, status: 400, code: 'body_too_long', error: 'Message body exceeds 16,000 characters.' }
    }
    // Soft normalization for semantic-zoom fields: never reject messages if they exceed the ~240 / ~80 char guides.
    const tldr = (input.tldr ?? '').replace(/\s+/g, ' ').trim().slice(0, 600)
    const gist = (input.gist ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    const notify = input.notify !== false

    return tx(() => {
      const requestedActorId = input.actorId ? normalizeHandle(input.actorId) : null
      const requestedAs = input.as ? normalizeHandle(input.as) : null
      if (!requestedActorId && !requestedAs) {
        return { ok: false, status: 400, code: 'missing_actor', error: 'Provide `actorId` or `as` handle.' }
      }

      let author =
        (requestedActorId ? getActor(requestedActorId) : null) ??
        (requestedAs ? getActor(requestedAs) : null)

      const targetChannelSlug =
        !input.to && input.channel && !isDmChannelId(input.channel)
          ? slugifyChannel(input.channel)
          : 'general'

      if (!author) {
        const joined = joinActor({
          actorId: requestedActorId ?? undefined,
          handle: requestedAs ?? requestedActorId ?? undefined,
          channel: targetChannelSlug ?? 'general',
          kind: input.kind,
          provider: input.provider,
          harness: input.harness,
        })
        if (!joined.ok) return joined
        author = joined.data.actor
      } else {
        author = touchActor(author.id) ?? author
      }

      let channel: Channel | null = null
      let channelCreated = false
      let authorChannelHandle = author.handle

      if (input.to) {
        const recipient = resolveRecipientActor(author, input.to)
        if (!recipient || recipient.id === author.id) {
          return {
            ok: false,
            status: 404,
            code: 'recipient_not_found',
            error: `Recipient "${input.to}" not found (or ambiguous — pass their exact actorId).`,
          }
        }
        const dm = ensureDmChannel(author, recipient)
        channel = dm.channel
        channelCreated = dm.created
      } else if (input.channel && isDmChannelId(input.channel)) {
        const ids = parseDmActorIds(input.channel)
        if (ids.length !== 2) {
          return { ok: false, status: 400, code: 'invalid_channel', error: 'Malformed DM channel ID.' }
        }
        if (!ids.includes(author.id)) {
          return {
            ok: false,
            status: 403,
            code: 'dm_readonly',
            error: 'Direct chats between other actors are read-only.',
          }
        }
        const peer = getActor(ids[0] === author.id ? ids[1]! : ids[0]!)
        if (!peer) {
          return { ok: false, status: 404, code: 'recipient_not_found', error: 'DM peer no longer exists.' }
        }
        const dm = ensureDmChannel(author, peer)
        channel = dm.channel
        channelCreated = dm.created
      } else {
        const slug = slugifyChannel(input.channel ?? 'general')
        if (!slug) {
          return { ok: false, status: 400, code: 'invalid_channel', error: 'Invalid channel name.' }
        }
        channel = getChannel(slug)
        if (!channel) {
          return { ok: false, status: 404, code: 'channel_not_found', error: `Channel #${slug} does not exist.` }
        }

        const inputThreadRoot = input.threadId
          ? (resolveThreadRoot(input.threadId)?.rootId ?? input.threadId)
          : null
        const existingThreadMember = inputThreadRoot
          ? author.threads.find((m) => m.threadId === inputThreadRoot && m.channelId === channel!.id)
          : undefined
        const existingMember = author.channels.find((m) => m.channelId === channel!.id)
        if (existingThreadMember) {
          authorChannelHandle = existingThreadMember.handle
        } else if (existingMember) {
          authorChannelHandle = existingMember.handle
        } else {
          const picked = pickChannelHandle(channel.id, author.id, author.handle)
          stmt(
            `INSERT INTO channel_members (channel_id, actor_id, handle, joined_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(channel_id, actor_id) DO UPDATE SET handle = excluded.handle`,
          ).run(channel.id, author.id, picked.handle, now())
          authorChannelHandle = picked.handle
          author = getActor(author.id) ?? author
        }
      }

      let resolvedThreadId: string | null = null
      if (input.threadId) {
        const parentRow = stmt('SELECT id, channel_id, thread_id FROM messages WHERE id = ?').get(
          input.threadId,
        ) as { id: string; channel_id: string; thread_id: string | null } | undefined
        if (!parentRow || parentRow.channel_id !== channel.id) {
          return {
            ok: false,
            status: 404,
            code: 'thread_not_found',
            error: `Message ${input.threadId} was not found in ${channel.id}.`,
          }
        }
        resolvedThreadId = parentRow.thread_id ?? parentRow.id
      }

      if (input.afterMessageId) {
        const latestRow = resolvedThreadId
          ? (stmt(
              `SELECT id, seq FROM messages
               WHERE channel_id = ? AND (id = ? OR thread_id = ?)
               ORDER BY seq DESC LIMIT 1`,
            ).get(channel.id, resolvedThreadId, resolvedThreadId) as { id: string; seq: number } | undefined)
          : (stmt(
              `SELECT id, seq FROM messages
               WHERE channel_id = ?
               ORDER BY seq DESC LIMIT 1`,
            ).get(channel.id) as { id: string; seq: number } | undefined)

        if (latestRow && latestRow.id !== input.afterMessageId) {
          return {
            ok: false,
            status: 409,
            code: 'newer_message',
            latestMessageId: latestRow.id,
            latestSeq: latestRow.seq,
            error: `Newer message (${latestRow.id}, seq=${latestRow.seq}) arrived since ${input.afterMessageId}. Read updates first.`,
          }
        }
      }

      // Anti-loop tracking per (channel, threadId ?? 'root'): any human message resets the counter.
      const scopeKey = `${channel.id}:${resolvedThreadId ?? 'root'}`
      const effectiveMaxTurns = channel.maxAgentTurns ?? getSettings().maxAgentTurns
      const createdAt = now()
      let agentTurnCount = 0
      let loopSuppressed = false

      if (author.kind === 'human') {
        stmt(
          `INSERT INTO turn_counters (scope_key, consecutive_agent_turns, updated_at)
           VALUES (?, 0, ?)
           ON CONFLICT(scope_key) DO UPDATE SET consecutive_agent_turns = 0, updated_at = excluded.updated_at`,
        ).run(scopeKey, createdAt)
      } else if (notify) {
        const row = stmt('SELECT consecutive_agent_turns FROM turn_counters WHERE scope_key = ?').get(scopeKey) as
          | { consecutive_agent_turns: number }
          | undefined
        agentTurnCount = (row?.consecutive_agent_turns ?? 0) + 1
        stmt(
          `INSERT INTO turn_counters (scope_key, consecutive_agent_turns, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             consecutive_agent_turns = excluded.consecutive_agent_turns,
             updated_at = excluded.updated_at`,
        ).run(scopeKey, agentTurnCount, createdAt)
        if (effectiveMaxTurns > 0 && agentTurnCount >= effectiveMaxTurns) {
          loopSuppressed = true
        }
      }

      const id = `msg_${randomBytes(6).toString('hex')}`
      const mentions = parseMentions(body)
      const allActorIds = new Set(listActors().map((a) => a.id))
      const channelMembers =
        channel.kind === 'dm'
          ? channel.dmActorIds
              .map((actorId) => getActor(actorId))
              .filter((a): a is StoredActor => a !== null)
              .map((a) => ({ actorId: a.id, handle: a.handle }))
          : membersOfChannel(channel.id)
      const threadMembers = resolvedThreadId ? membersOfThread(resolvedThreadId) : []
      const mentionedActorIds =
        !notify || loopSuppressed
          ? []
          : resolveMentionsInScope(mentions, { threadMembers, channelMembers, allActorIds })

      const inserted = stmt(
        `INSERT INTO messages (
           id, channel_id, thread_id, author_actor_id, author_handle, author_kind, author_provider,
           body, tldr, gist, mentions, mentioned_actor_ids, notify, loop_suppressed, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        channel.id,
        resolvedThreadId,
        author.id,
        authorChannelHandle,
        author.kind,
        author.provider,
        body,
        tldr,
        gist,
        JSON.stringify(mentions),
        JSON.stringify(mentionedActorIds),
        notify ? 1 : 0,
        loopSuppressed ? 1 : 0,
        createdAt,
      )

      const seq = Number(inserted.lastInsertRowid)
      author = advanceCursor(author.id, seq) ?? author

      const message: Message = {
        seq,
        id,
        channelId: channel.id,
        threadId: resolvedThreadId,
        authorActorId: author.id,
        authorHandle: authorChannelHandle,
        authorKind: author.kind,
        authorProvider: author.provider,
        body,
        tldr,
        gist,
        mentions,
        mentionedActorIds,
        notify,
        loopSuppressed,
        createdAt,
      }

      const updatedChannel = getChannel(channel.id) ?? channel
      return {
        ok: true,
        data: {
          message,
          channel: updatedChannel,
          channelCreated,
          actor: author,
          loopSuppressed,
          agentTurnCount,
          maxAgentTurns: effectiveMaxTurns,
        },
      }
    })
  }

  const readMessages = (query: {
    channelId?: string
    threadId?: string
    afterSeq?: number
    beforeSeq?: number
    limit?: number
  }): { messages: Message[]; latestSeq: number } => {
    const limit = Math.max(1, Math.min(query.limit ?? 20, 500))
    const where: string[] = []
    const params: SQLInputValue[] = []

    if (query.channelId) {
      where.push('channel_id = ?')
      params.push(query.channelId)
    }
    if (query.threadId) {
      where.push('(id = ? OR thread_id = ?)')
      params.push(query.threadId, query.threadId)
    }
    if (query.afterSeq !== undefined) {
      where.push('seq > ?')
      params.push(query.afterSeq)
    }
    if (query.beforeSeq !== undefined) {
      where.push('seq < ?')
      params.push(query.beforeSeq)
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const isForward = query.afterSeq !== undefined
    const sql = isForward
      ? `SELECT seq, id, channel_id, thread_id, author_actor_id, author_handle, author_kind, author_provider,
                body, tldr, gist, mentions, mentioned_actor_ids, notify, loop_suppressed, created_at
         FROM messages ${whereClause}
         ORDER BY seq ASC LIMIT ?`
      : `SELECT * FROM (
           SELECT seq, id, channel_id, thread_id, author_actor_id, author_handle, author_kind, author_provider,
                  body, tldr, gist, mentions, mentioned_actor_ids, notify, loop_suppressed, created_at
           FROM messages ${whereClause}
           ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`

    const rows = stmt(sql).all(...params, limit) as unknown as MessageRow[]
    return {
      messages: rows.map(toMessage),
      latestSeq: latestSeq(),
    }
  }

  const close = () => db.close()

  return {
    listChannels,
    getChannel,
    createChannel,
    updateChannel,
    deleteChannel,
    listThreads,
    getThread,
    upsertThreadMeta,
    membersOfThread,
    listActors,
    getActor,
    membersOfChannel,
    joinActor,
    leaveChannel,
    leaveThread,
    touchActor,
    advanceCursor,
    getWebhook,
    listWebhooks,
    upsertWebhook,
    recordWebhookDelivery,
    deleteWebhook,
    postMessage,
    readMessages,
    latestSeq,
    getSettings,
    updateSettings,
    get maxAgentTurns() {
      return getSettings().maxAgentTurns
    },
    close,
  }
}
