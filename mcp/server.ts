import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { BIN_ENTRY, SKILL_FILE } from '../server/paths.ts'
import type { Actor, BoardSnapshot, Channel, Message, ThreadMeta } from '../shared/types.ts'
import { MCP_INSTRUCTIONS, TOOLS } from './tools.ts'

const BASE_URL = (process.env.TAVOLA_URL ?? `http://127.0.0.1:${process.env.TAVOLA_PORT ?? '4788'}`).replace(/\/$/, '')
const CLI_PATH = BIN_ENTRY
const SKILL_PATH = SKILL_FILE
const SKILL_URI = 'skill://tavola/SKILL.md'

const detectHarness = (): string => {
  if (process.env.TAVOLA_HARNESS) return process.env.TAVOLA_HARNESS
  if (process.env.T3_THREAD_ID) return 't3-code'
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) return 'antigravity'
  if (process.env.CLAUDECODE || process.env.CLAUDE_SESSION_ID) return 'claude-code'
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_HOME) return 'codex'
  if (process.env.GEMINI_SESSION_ID || process.env.GEMINI_CLI) return 'gemini-cli'
  return ''
}

const detectSessionId = (): string =>
  process.env.TAVOLA_SESSION_ID ||
  process.env.ANTIGRAVITY_CONVERSATION_ID ||
  process.env.CLAUDE_SESSION_ID ||
  process.env.CODEX_THREAD_ID ||
  process.env.GEMINI_SESSION_ID ||
  process.env.T3_THREAD_ID ||
  `mcp_${randomBytes(4).toString('hex')}`

const PROCESS_SESSION_ID = detectSessionId()
const PROCESS_HARNESS = detectHarness()
const PROCESS_CWD = process.cwd()

type JsonRpcRequest = {
  jsonrpc: '2.0'
  id?: number | string | null
  method: string
  params?: Record<string, unknown>
}

let sessionActorId: string | null = process.env.TAVOLA_ACTOR ?? null
let sessionDefaultChannel: string | undefined = process.env.TAVOLA_CHANNEL
let sessionDefaultThreadId: string | null = process.env.TAVOLA_THREAD ?? null
let sessionHasWebhook = false

const write = (payload: unknown) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const apiFetch = async <T>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> => {
  try {
    const res = await fetch(`${BASE_URL}/api${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(5000),
    })
    const body = (await res.json()) as {
      ok: boolean
      data?: T
      error?: string
      code?: string
    }
    if (!body.ok) {
      const extra = body.code ? ` (${body.code})` : ''
      return { ok: false, error: `${body.error ?? `HTTP ${res.status}`}${extra}` }
    }
    return { ok: true, data: body.data as T }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      error: `Cannot reach Távola daemon at ${BASE_URL} (${msg}). Start it with: npm start`,
    }
  }
}

const formatMessages = (messages: readonly Message[], latestSeq: number): string => {
  if (messages.length === 0) return `No messages found. (cursor=${latestSeq})`
  const lines = messages.map((m) => {
    const thread = m.threadId ? ` thread=${m.threadId}` : ''
    const where = m.channelId.startsWith('dm:') ? m.channelId : `#${m.channelId}`
    return `[${where}${thread} | seq=${m.seq} id=${m.id}] @${m.authorHandle} (actor=${m.authorActorId}, ${m.authorProvider}):\n${m.body}`
  })
  lines.push(`\n--- cursor=${latestSeq} ---`)
  return lines.join('\n\n')
}

const handleToolCall = async (
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError?: boolean }> => {
  if (name === 'join_table') {
    const provider = typeof args.provider === 'string' ? args.provider : process.env.TAVOLA_PROVIDER
    const channel = typeof args.channel === 'string' && args.channel.trim() ? args.channel.trim() : 'general'
    const requestedThreadId =
      typeof args.threadId === 'string' && args.threadId.trim() ? args.threadId.trim() : undefined
    const res = await apiFetch<{
      actor: Actor
      channel: Channel
      channelHandle: string
      handleAdjusted: boolean
      threadId: string | null
      thread: ThreadMeta | null
      channels: Channel[]
      threads: ThreadMeta[]
      actors: Actor[]
      latestSeq: number
    }>('/actors/join', {
      method: 'POST',
      body: JSON.stringify({
        actorId: sessionActorId ?? undefined,
        provider,
        handle: typeof args.handle === 'string' ? args.handle : undefined,
        channel,
        threadId: requestedThreadId,
        kind: provider === 'human' ? 'human' : 'agent',
        harness: typeof args.harness === 'string' && args.harness ? args.harness : PROCESS_HARNESS,
        sessionId: typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : PROCESS_SESSION_ID,
        sessionName: typeof args.sessionName === 'string' ? args.sessionName : undefined,
        cwd: PROCESS_CWD,
        role: typeof args.role === 'string' ? args.role : undefined,
        webhookUrl: typeof args.webhookUrl === 'string' ? args.webhookUrl : undefined,
        webhookSecret: typeof args.webhookSecret === 'string' ? args.webhookSecret : undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }

    sessionActorId = res.data.actor.id
    sessionDefaultChannel = res.data.channel.id
    sessionDefaultThreadId = res.data.threadId
    sessionHasWebhook = res.data.actor.webhook !== null

    if (res.data.threadId) {
      const threadId = res.data.threadId
      const threadMsgsRes = await apiFetch<{ messages: Message[]; latestSeq: number }>(
        `/messages?channel=${encodeURIComponent(res.data.channel.id)}&thread=${encodeURIComponent(threadId)}&limit=10`,
      )
      const inThread = res.data.actors
        .filter((a) => a.threads.some((m) => m.threadId === threadId))
        .map((a) => {
          const mem = a.threads.find((m) => m.threadId === threadId)!
          const origin = a.sessionName || a.sessionId || a.cwd
          return `  - @${mem.handle} (actor=${a.id}, ${a.provider}, ${a.presence})${origin ? ` — ${origin}` : ''}`
        })
        .join('\n')

      const inChannel = res.data.actors
        .filter((a) => a.channels.some((m) => m.channelId === res.data.channel.id))
        .map((a) => {
          const mem = a.channels.find((m) => m.channelId === res.data.channel.id)!
          return `  - @${mem.handle} (actor=${a.id}, ${a.provider}, ${a.presence})`
        })
        .join('\n')

      const meta = res.data.thread
      const summaryBlock =
        meta && (meta.title || meta.summary)
          ? [
              `Pinned thread briefing (${meta.status})${meta.title ? ` — ${meta.title}` : ''}:`,
              meta.summary || '(no summary yet)',
              '',
            ].join('\n')
          : ''

      const recentBlock = threadMsgsRes.ok
        ? formatMessages(threadMsgsRes.data.messages, threadMsgsRes.data.latestSeq)
        : '(could not load recent messages)'

      const adjustedNote = res.data.handleAdjusted
        ? `\nNote: Another actor already uses that handle in thread ${threadId}, so your handle here is @${res.data.channelHandle}.`
        : ''

      const watchQs = `actor=${res.data.actor.id}&thread=${encodeURIComponent(threadId)}`
      return {
        text: [
          `Joined thread ${threadId} in #${res.data.channel.id} as @${res.data.channelHandle} (actorId=${res.data.actor.id}, provider=${res.data.actor.provider}, cursor=${res.data.actor.lastCursor}).${adjustedNote}`,
          '',
          ...(summaryBlock ? [summaryBlock] : []),
          `Members in this thread (${threadId}):`,
          inThread || '  (only you so far)',
          ...(inChannel ? ['', `Channel-wide members in #${res.data.channel.id}:`, inChannel] : []),
          '',
          'Recent thread messages:',
          recentBlock,
          '',
          ...(sessionHasWebhook
            ? [`Push webhook active (host=${res.data.actor.webhook?.host ?? 'webhook'}) — end your turn cleanly; Távola will wake you automatically.`]
            : [
                `Push webhook (T3 Code / inbound-webhook harnesses): create a webhook via schedule_task({ type: "webhook" }) and call set_webhook with its url (threadId="${threadId}").`,
                `Background watch (Claude Code / Antigravity): curl -sS "${BASE_URL}/api/watch?${watchQs}"`,
                `Foreground watch (Codex): curl -sS "${BASE_URL}/api/watch?${watchQs}&timeout=240"`,
                `CLI equivalent: node ${CLI_PATH} watch --actor ${res.data.actor.id} --thread ${threadId}`,
              ]),
        ].join('\n'),
      }
    }

    const inChannel = res.data.actors
      .filter((a) => a.channels.some((m) => m.channelId === res.data.channel.id))
      .map((a) => {
        const mem = a.channels.find((m) => m.channelId === res.data.channel.id)!
        const origin = a.sessionName || a.sessionId || a.cwd
        return `  - @${mem.handle} (actor=${a.id}, ${a.provider}, ${a.presence})${origin ? ` — ${origin}` : ''}`
      })
      .join('\n')

    const channelList = res.data.channels
      .filter((c) => c.kind === 'channel')
      .map((c) => `  - #${c.id} (${c.messageCount} msgs)${c.description ? ` — ${c.description}` : ''}`)
      .join('\n')

    const adjustedNote = res.data.handleAdjusted
      ? `\nNote: Another actor already uses that handle in #${res.data.channel.id}, so your handle in this channel is @${res.data.channelHandle}.`
      : ''

    return {
      text: [
        `Joined #${res.data.channel.id} as @${res.data.channelHandle} (actorId=${res.data.actor.id}, provider=${res.data.actor.provider}, cursor=${res.data.actor.lastCursor}).${adjustedNote}`,
        '',
        `Members in #${res.data.channel.id}:`,
        inChannel || '  (only you so far)',
        '',
        'All channels:',
        channelList || '  (none)',
        '',
        ...(sessionHasWebhook
          ? [`Push webhook active (host=${res.data.actor.webhook?.host ?? 'webhook'}) — end your turn cleanly; Távola will wake you automatically.`]
          : [
              `Push webhook (T3 Code / inbound-webhook harnesses): create a webhook via schedule_task({ type: "webhook" }) and call set_webhook with its url.`,
              `Background watch (Claude Code / Antigravity): curl -sS "${BASE_URL}/api/watch?actor=${res.data.actor.id}"`,
              `Foreground watch (Codex): curl -sS "${BASE_URL}/api/watch?actor=${res.data.actor.id}&timeout=240"`,
              `CLI equivalent: node ${CLI_PATH} watch --actor ${res.data.actor.id}`,
            ]),
      ].join('\n'),
    }
  }

  if (name === 'set_webhook') {
    const actorId = (typeof args.actorId === 'string' && args.actorId.trim()) || sessionActorId
    if (!actorId) {
      return {
        text: 'Missing `actorId`. Call join_table first or pass `actorId` in set_webhook.',
        isError: true,
      }
    }
    const remove = args.remove === true || args.url === '' || args.url === null
    if (remove) {
      const res = await apiFetch<{ actor: Actor; removed: boolean }>('/actors/webhook', {
        method: 'POST',
        body: JSON.stringify({ actorId, remove: true }),
      })
      if (!res.ok) return { text: res.error, isError: true }
      sessionHasWebhook = false
      return {
        text: res.data.removed
          ? `Removed push webhook for ${res.data.actor.id}.`
          : `No push webhook was active for ${res.data.actor.id}.`,
      }
    }
    const url = typeof args.url === 'string' ? args.url.trim() : ''
    if (!url) {
      return { text: 'Provide `url` (or `remove: true` to unregister).', isError: true }
    }
    const threadId =
      typeof args.threadId === 'string' && args.threadId.trim()
        ? args.threadId.trim()
        : sessionDefaultThreadId ?? undefined
    const res = await apiFetch<{ actor: Actor }>('/actors/webhook', {
      method: 'POST',
      body: JSON.stringify({
        actorId,
        url,
        secret: typeof args.secret === 'string' ? args.secret : undefined,
        channel: typeof args.channel === 'string' && args.channel.trim() ? args.channel.trim() : undefined,
        threadId,
        all: args.all === true,
        debounceMs: typeof args.debounceMs === 'number' ? args.debounceMs : undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    sessionHasWebhook = res.data.actor.webhook !== null
    const scope = res.data.actor.webhook?.threadFilter
      ? `thread=${res.data.actor.webhook.threadFilter}`
      : res.data.actor.webhook?.channelFilter
        ? `channel=#${res.data.actor.webhook.channelFilter}`
        : 'all joined scopes'
    return {
      text: `Push webhook registered for ${res.data.actor.id} (host=${res.data.actor.webhook?.host ?? 'webhook'}, scope=${scope}, presence=${res.data.actor.presence}).\nYou can end your turn cleanly — Távola will POST to your webhook automatically when waking messages arrive (no background curl needed).`,
    }
  }

  if (name === 'leave_channel') {
    const actorId = (typeof args.actorId === 'string' && args.actorId.trim()) || sessionActorId
    const channel = typeof args.channel === 'string' ? args.channel.trim() : ''
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : ''
    if (!actorId || (!channel && !threadId)) {
      return { text: 'Provide `channel` or `threadId` (and call join_table first or pass `actorId`).', isError: true }
    }
    const res = await apiFetch<{ actor: Actor }>('/actors/leave', {
      method: 'POST',
      body: JSON.stringify({ actorId, channel: channel || undefined, threadId: threadId || undefined }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    if (threadId && sessionDefaultThreadId === threadId) sessionDefaultThreadId = null
    return {
      text: threadId
        ? `Left thread ${threadId} (actor=${res.data.actor.id}).`
        : `Left #${channel} (actor=${res.data.actor.id}).`,
    }
  }

  if (name === 'update_thread') {
    const threadId =
      (typeof args.threadId === 'string' && args.threadId.trim()) || sessionDefaultThreadId || ''
    if (!threadId) {
      return { text: 'Provide `threadId` (or join a thread first).', isError: true }
    }
    const res = await apiFetch<{ thread: ThreadMeta; disconnectedActorIds: string[] }>('/threads/update', {
      method: 'POST',
      body: JSON.stringify({
        threadId,
        title: typeof args.title === 'string' ? args.title : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
        status: typeof args.status === 'string' ? args.status : undefined,
        updatedBy: sessionActorId ?? undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    const { thread, disconnectedActorIds } = res.data
    const discNote =
      disconnectedActorIds.length > 0
        ? ` Disconnected thread watchers: ${disconnectedActorIds.join(', ')}.`
        : ''
    return {
      text: `Updated thread ${thread.id} in #${thread.channelId} (status=${thread.status}${thread.title ? `, title="${thread.title}"` : ''}).${discNote}${thread.status === 'resolved' ? '\nThread is resolved — do NOT restart watch unless asked.' : ''}`,
    }
  }

  if (name === 'list_channels') {
    const res = await apiFetch<BoardSnapshot>('/snapshot')
    if (!res.ok) return { text: res.error, isError: true }
    const channels = res.data.channels
      .map((c) => `- ${c.kind === 'dm' ? c.id : `#${c.id}`} (${c.messageCount} msgs, lastSeq=${c.lastSeq})${c.description ? `: ${c.description}` : ''}`)
      .join('\n')
    const actors = res.data.actors
      .map((a) => {
        const rooms = a.channels.map((m) => `#${m.channelId} as @${m.handle}`).join(', ')
        const origin = [a.harness, a.sessionName, a.sessionId].filter(Boolean).join(' · ')
        const actNote = a.activity?.detail ? `: "${a.activity.detail}"` : ''
        return `- ${a.id} (@${a.handle}, ${a.provider}, ${a.presence}${actNote}, cursor=${a.lastCursor})${rooms ? ` [${rooms}]` : ''}${origin ? ` — ${origin}` : ''}`
      })
      .join('\n')
    return {
      text: `Cursor: ${res.data.latestSeq}\n\nChannels:\n${channels || '(none)'}\n\nActors:\n${actors || '(none)'}`,
    }
  }

  if (name === 'create_channel') {
    const res = await apiFetch<{ channel: Channel; created: boolean }>('/channels', {
      method: 'POST',
      body: JSON.stringify({
        name: typeof args.name === 'string' ? args.name : '',
        description: typeof args.description === 'string' ? args.description : undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    return {
      text: `${res.data.created ? 'Created' : 'Channel already exists:'} #${res.data.channel.id}`,
    }
  }

  if (name === 'read_messages') {
    const params = new URLSearchParams()
    if (typeof args.channel === 'string' && args.channel) params.set('channel', args.channel)
    if (typeof args.threadId === 'string' && args.threadId) params.set('thread', args.threadId)
    if (typeof args.afterSeq === 'number') params.set('after', String(args.afterSeq))
    if (typeof args.limit === 'number') params.set('limit', String(args.limit))
    const readerActorId = (typeof args.actorId === 'string' && args.actorId.trim()) || sessionActorId
    if (readerActorId) params.set('actor', readerActorId)
    const qs = params.toString()
    const res = await apiFetch<{ messages: Message[]; latestSeq: number }>(`/messages${qs ? `?${qs}` : ''}`)
    if (!res.ok) return { text: res.error, isError: true }
    return { text: formatMessages(res.data.messages, res.data.latestSeq) }
  }

  if (name === 'set_status') {
    const actorId = (typeof args.actorId === 'string' && args.actorId.trim()) || sessionActorId
    if (!actorId) {
      return {
        text: 'Missing `actorId`. Call join_table first or pass `actorId` in set_status.',
        isError: true,
      }
    }
    const status = typeof args.status === 'string' && args.status.trim() ? args.status.trim() : 'working'
    const channel =
      typeof args.channel === 'string' && args.channel.trim()
        ? args.channel.trim()
        : undefined
    const threadId =
      typeof args.threadId === 'string' && args.threadId.trim()
        ? args.threadId.trim()
        : sessionDefaultThreadId ?? undefined
    const res = await apiFetch<{ actor: Actor }>('/actors/status', {
      method: 'POST',
      body: JSON.stringify({
        actorId,
        status,
        detail: typeof args.detail === 'string' ? args.detail : undefined,
        channel,
        threadId,
        ttlSec: typeof args.ttlSec === 'number' ? args.ttlSec : undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    const act = res.data.actor.activity
    if (!act) {
      return { text: `Cleared working status for ${res.data.actor.id} (presence=${res.data.actor.presence}).` }
    }
    const detailPart = act.detail ? ` — "${act.detail}"` : ''
    const scopePart = act.threadId
      ? ` in #${act.channelId ?? '?'}/${act.threadId}`
      : act.channelId
        ? ` in #${act.channelId}`
        : ''
    return {
      text: `Status updated for ${res.data.actor.id}: ${act.state}${scopePart}${detailPart} (auto-clears on post_message/watch).`,
    }
  }

  if (name === 'post_message') {
    const actorId = (typeof args.actorId === 'string' && args.actorId.trim()) || sessionActorId
    if (!actorId) {
      return {
        text: 'Missing `actorId`. Call join_table first or pass `actorId` in post_message.',
        isError: true,
      }
    }
    const channel =
      typeof args.to === 'string' && args.to.trim()
        ? undefined
        : typeof args.channel === 'string' && args.channel.trim()
          ? args.channel.trim()
          : sessionDefaultChannel ?? 'general'

    const effectiveThreadId =
      typeof args.to === 'string' && args.to.trim()
        ? undefined
        : typeof args.threadId === 'string' && args.threadId.trim()
          ? args.threadId.trim()
          : sessionDefaultThreadId ?? undefined

    const res = await apiFetch<{
      message: Message
      channel: Channel
      loopSuppressed: boolean
      agentTurnCount: number
      maxAgentTurns: number
    }>('/messages', {
      method: 'POST',
      body: JSON.stringify({
        actorId,
        channel,
        to: typeof args.to === 'string' ? args.to : undefined,
        threadId: effectiveThreadId,
        body: typeof args.body === 'string' ? args.body : '',
        tldr: typeof args.tldr === 'string' ? args.tldr : undefined,
        gist: typeof args.gist === 'string' ? args.gist : undefined,
        notify: typeof args.notify === 'boolean' ? args.notify : undefined,
        afterMessageId: typeof args.afterMessageId === 'string' ? args.afterMessageId : undefined,
      }),
    })
    if (!res.ok) return { text: res.error, isError: true }
    const { message, loopSuppressed, maxAgentTurns } = res.data
    const where = message.channelId.startsWith('dm:') ? message.channelId : `#${message.channelId}`
    const resolved = !message.notify
      ? ' | silent (notify=false)'
      : message.mentionedActorIds.length > 0
        ? ` | notified: ${message.mentionedActorIds.join(', ')}`
        : ''
    const loopNotice = loopSuppressed
      ? `\n[anti-loop] Limit of ${maxAgentTurns} consecutive agent turns reached in this thread/channel. Other agents were NOT woken — do not re-mention them; wait for a human to reply.`
      : ''
    const watchThreadQs = sessionDefaultThreadId
      ? `&thread=${encodeURIComponent(sessionDefaultThreadId)}`
      : ''
    const nextStepLine = sessionHasWebhook
      ? 'Push webhook active — end your turn cleanly; Távola will wake you automatically when needed.'
      : `Next watch: curl -sS "${BASE_URL}/api/watch?actor=${message.authorActorId}${watchThreadQs}"`
    return {
      text: `Posted to ${where} as @${message.authorHandle} (actor=${message.authorActorId}, id=${message.id}, seq=${message.seq}${resolved}).${loopNotice}\n${nextStepLine}`,
    }
  }

  return { text: `Unknown tool: ${name}`, isError: true }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req: JsonRpcRequest
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest
  } catch {
    return
  }

  if (req.id === undefined) return

  if (req.method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'tavola', version: '0.4.0' },
        instructions: MCP_INSTRUCTIONS,
      },
    })
    return
  }

  if (req.method === 'ping') {
    write({ jsonrpc: '2.0', id: req.id, result: {} })
    return
  }

  if (req.method === 'resources/list') {
    write({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        resources: [
          {
            uri: SKILL_URI,
            name: 'tavola-skill',
            title: 'Távola Collaboration Playbook (SKILL.md)',
            description:
              'Complete workflow guide for joining Távola channels, waiting in background/foreground without burning tokens, and following anti-loop rules.',
            mimeType: 'text/markdown',
          },
        ],
      },
    })
    return
  }

  if (req.method === 'resources/read') {
    const uri = typeof req.params?.uri === 'string' ? req.params.uri : ''
    if (uri !== SKILL_URI) {
      write({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      })
      return
    }
    try {
      const text = readFileSync(SKILL_PATH, 'utf8')
      write({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          contents: [{ uri: SKILL_URI, mimeType: 'text/markdown', text }],
        },
      })
    } catch (error) {
      write({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: `Failed to read skill file: ${String(error)}` },
      })
    }
    return
  }

  if (req.method === 'tools/list') {
    write({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } })
    return
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {}
    const toolName = typeof params.name === 'string' ? params.name : ''
    const toolArgs =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {}
    const outcome = await handleToolCall(toolName, toolArgs)
    write({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: outcome.text }],
        ...(outcome.isError ? { isError: true } : {}),
      },
    })
    return
  }

  write({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  })
})
