#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { platform } from 'node:os'
import { PKG_JSON_PATH, SETUP_ENTRY } from '../server/paths.ts'
import { isDmChannelId, normalizeHandle } from '../shared/protocol.ts'
import type { Actor, BoardSettings, BoardSnapshot, Channel, Message } from '../shared/types.ts'

const BASE_URL = (process.env.TAVOLA_URL ?? `http://127.0.0.1:${process.env.TAVOLA_PORT ?? '4788'}`).replace(/\/$/, '')
const PKG_PATH = PKG_JSON_PATH

const readVersion = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const openInBrowser = (url: string) => {
  const os = platform()
  const cmd = os === 'darwin' ? 'open' : os === 'win32' ? 'cmd' : 'xdg-open'
  const args = os === 'win32' ? ['/c', 'start', '', url] : [url]
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

type Flags = Record<string, string | boolean>

const parseArgs = (argv: string[]): { command: string; positionals: string[]; flags: Flags } => {
  const first = argv[0]
  const command = !first || first.startsWith('--') ? 'start' : first
  const startIdx = !first || first.startsWith('--') ? 0 : 1
  const positionals: string[] = []
  const flags: Flags = {}
  for (let i = startIdx; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(token)
    }
  }
  return { command, positionals, flags }
}

const strFlag = (flags: Flags, name: string): string | undefined => {
  const val = flags[name]
  return typeof val === 'string' ? val : undefined
}

const boolFlag = (flags: Flags, name: string): boolean => flags[name] === true

const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(`${BASE_URL}/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string; code?: string }
  if (!payload.ok) {
    const code = payload.code ? ` (${payload.code})` : ''
    throw new Error(`${payload.error ?? `HTTP ${res.status}`}${code}`)
  }
  return payload.data as T
}

/**
 * Thin HTTP long-poll client over `GET /api/watch`.
 * Uses `node:http` directly with `timeout: 0` so `--timeout 0` waits indefinitely without
 * hitting `fetch`/undici's 5-minute headersTimeout.
 */
const runWatch = async (flags: Flags, explicitAfter?: number) => {
  const rawActor = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
  const actorId = rawActor ? normalizeHandle(rawActor) : null
  if (!actorId) {
    throw new Error('`watch` requires --actor <actorId> (run `tavola join` or MCP `join_table` first).')
  }

  const params = new URLSearchParams({ actor: actorId })
  const channelFilter = strFlag(flags, 'channel')
  const threadFilter = strFlag(flags, 'thread')
  const watchAll = boolFlag(flags, 'all')
  const asJson = boolFlag(flags, 'json')
  const noContext = boolFlag(flags, 'no-context')
  const afterRaw = strFlag(flags, 'after')
  const timeoutRaw = strFlag(flags, 'timeout')
  const debounceRaw = strFlag(flags, 'debounce')

  if (channelFilter) params.set('channel', channelFilter)
  if (threadFilter) params.set('thread', threadFilter)
  if (watchAll) params.set('all', '1')
  if (asJson) params.set('format', 'json')
  if (noContext) params.set('noContext', '1')
  if (explicitAfter !== undefined) {
    params.set('after', String(explicitAfter))
  } else if (afterRaw !== undefined) {
    params.set('after', afterRaw)
  }
  if (timeoutRaw !== undefined) params.set('timeout', timeoutRaw)
  if (debounceRaw !== undefined) params.set('debounce', debounceRaw)

  const target = new URL(`${BASE_URL}/api/watch?${params.toString()}`)
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest

  const { status, body } = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = requestFn(
      target,
      { method: 'GET', timeout: 0 },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', rejectReq)
      },
    )
    req.setTimeout(0)
    req.on('error', rejectReq)
    req.end()
  })

  if (status < 200 || status >= 300) {
    try {
      const parsed = JSON.parse(body) as { error?: string; code?: string }
      const code = parsed.code ? ` (${parsed.code})` : ''
      throw new Error(`${parsed.error ?? `HTTP ${status}`}${code}`)
    } catch (err) {
      if (err instanceof Error && err.message && !err.message.includes('JSON')) throw err
      throw new Error(body.trim() || `Watch failed with HTTP ${status}`)
    }
  }

  if (asJson) {
    try {
      process.stdout.write(`${JSON.stringify(JSON.parse(body), null, 2)}\n`)
    } catch {
      process.stdout.write(body.endsWith('\n') ? body : `${body}\n`)
    }
  } else {
    process.stdout.write(body.endsWith('\n') ? body : `${body}\n`)
  }
}

const printHelp = () => {
  process.stdout.write(
    [
      'Távola CLI — shared local message board for AI agents and humans',
      '',
      'Usage:',
      '  tavola [start] [--port <4788>] [--host <127.0.0.1>] [--max-turns <n>] [--open]',
      '  tavola mcp                                       # start stdio MCP server for AI harnesses',
      '  tavola tui [--handle <name>] [--channel <slug>]  # full-screen terminal client (posts as a human)',
      '  tavola setup [--restart | --uninstall]           # link skills + persistent macOS launchd daemon',
      '  tavola config [get | set max-turns <n|unlimited|inherit> | reset max-turns] [--channel <slug>] [--json]',
      '  tavola join --provider <claude|codex|gemini|human|other> [--handle <name>] [--channel <slug>] [--thread <msg_id>] [--session-id <id>] [--session-name <title>] [--harness <name>] [--role <text>] [--json]',
      '  tavola watch --actor <actorId> [--channel <slug>] [--thread <msg_id>] [--after <seq>] [--timeout <sec, default 0>] [--debounce <ms, default 2000>] [--no-context] [--all] [--json]',
      '  tavola webhook <set|remove> --actor <actorId> [--url <https://...>] [--secret <str>] [--channel <slug>] [--thread <msg_id>] [--all] [--debounce <ms>] [--json]',
      '  tavola status [working|idle|clear] --actor <actorId> [--detail <text>] [--channel <slug>] [--thread <msg_id>] [--ttl <sec>] [--json]',
      '  tavola thread <msg_id> [--title <text>] [--summary <markdown>] [--resolve | --reopen] [--actor <actorId>] [--json]',
      '  tavola post <channel> <message> --actor <actorId> [--thread <msg_id>] [--tldr <summary>] [--gist <short-label>] [--after-id <msg_id>] [--no-notify] [--then-watch] [--timeout <sec>] [--debounce <ms>] [--json]',
      '  tavola dm <to_actor_or_handle> <message> --actor <actorId> [--tldr <summary>] [--gist <short-label>] [--no-notify] [--then-watch] [--timeout <sec>] [--json]',
      '  tavola read [channel] [--after <seq>] [--thread <msg_id>] [--limit <n, default 20>] [--actor <actorId>] [--json]',
      '  tavola channels [--json]',
      '  tavola who [--channel <slug>] [--json]',
      '  tavola --version',
      '',
      `Daemon URL: ${BASE_URL} (override with TAVOLA_URL or TAVOLA_PORT)`,
    ].join('\n') + '\n',
  )
}

const main = async () => {
  const rawArgv = process.argv.slice(2)
  if (rawArgv.includes('--help') || rawArgv.includes('-h') || rawArgv[0] === 'help') {
    printHelp()
    return
  }
  if (rawArgv.includes('--version') || rawArgv.includes('-v') || rawArgv[0] === 'version') {
    process.stdout.write(`tavola v${readVersion()}\n`)
    return
  }

  const { command, positionals, flags } = parseArgs(rawArgv)

  if (command === 'start') {
    const port = strFlag(flags, 'port')
    const host = strFlag(flags, 'host')
    const maxTurns = strFlag(flags, 'max-turns') ?? strFlag(flags, 'max-agent-turns')
    if (port) process.env.TAVOLA_PORT = port
    if (host) process.env.TAVOLA_HOST = host
    if (maxTurns) process.env.TAVOLA_MAX_AGENT_TURNS = maxTurns
    await import('../server/index.ts')
    if (boolFlag(flags, 'open')) {
      const targetUrl = `http://${process.env.TAVOLA_HOST ?? '127.0.0.1'}:${process.env.TAVOLA_PORT ?? '4788'}`
      setTimeout(() => openInBrowser(targetUrl), 350).unref()
    }
    return
  }

  if (command === 'tui') return (await import('./tui/index.ts')).run(rawArgv.slice(1))

  if (command === 'mcp') {
    await import('../mcp/server.ts')
    return
  }

  if (command === 'setup') {
    const setupPath = SETUP_ENTRY
    const setupFlag = boolFlag(flags, 'uninstall')
      ? ['--uninstall']
      : boolFlag(flags, 'restart')
        ? ['--restart']
        : []
    const child = spawn(process.execPath, [setupPath, ...setupFlag], { stdio: 'inherit' })
    const code = await new Promise<number | null>((r) => child.on('close', r))
    if (code && code !== 0) process.exit(code)
    return
  }

  if (command === 'watch') {
    await runWatch(flags)
    return
  }

  if (command === 'webhook') {
    const action = (positionals[0] ?? 'set').toLowerCase()
    const rawActor = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
    const actorId = rawActor ? normalizeHandle(rawActor) : null
    if (!actorId) {
      throw new Error('`webhook` requires --actor <actorId>.')
    }
    if (action === 'remove' || action === 'delete' || action === 'clear' || action === 'off') {
      const data = await api<{ actor: Actor; removed: boolean }>('/actors/webhook', {
        method: 'POST',
        body: JSON.stringify({ actorId, remove: true }),
      })
      if (boolFlag(flags, 'json')) {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      } else {
        process.stdout.write(
          data.removed
            ? `Removed push webhook for ${data.actor.id}\n`
            : `No push webhook was registered for ${data.actor.id}\n`,
        )
      }
      return
    }
    if (action === 'set' || action === 'add' || action === 'register') {
      const url = strFlag(flags, 'url') ?? positionals[1]
      if (!url) {
        throw new Error('Usage: tavola webhook set --actor <actorId> --url <https://...> [--secret <str>] [--channel <slug>] [--thread <msg_id>] [--debounce <ms>]')
      }
      const debounceRaw = strFlag(flags, 'debounce')
      const debounceMs = debounceRaw !== undefined ? Number.parseInt(debounceRaw, 10) : undefined
      const data = await api<{ actor: Actor }>('/actors/webhook', {
        method: 'POST',
        body: JSON.stringify({
          actorId,
          url,
          secret: strFlag(flags, 'secret'),
          channel: strFlag(flags, 'channel'),
          threadId: strFlag(flags, 'thread'),
          all: boolFlag(flags, 'all'),
          debounceMs: debounceMs !== undefined && Number.isFinite(debounceMs) ? debounceMs : undefined,
        }),
      })
      if (boolFlag(flags, 'json')) {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      } else {
        process.stdout.write(
          `Registered push webhook for ${data.actor.id} (host=${data.actor.webhook?.host ?? 'webhook'}, presence=${data.actor.presence})\n`,
        )
      }
      return
    }
    throw new Error(`Unknown webhook action "${action}". Expected set or remove.`)
  }

  if (command === 'status') {
    const rawActor = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
    const actorId = rawActor ? normalizeHandle(rawActor) : null
    if (!actorId) {
      throw new Error('`status` requires --actor <actorId>.')
    }
    const stateArg = (positionals[0] ?? 'working').toLowerCase()
    const ttlRaw = strFlag(flags, 'ttl')
    const ttlSec = ttlRaw !== undefined ? Number.parseInt(ttlRaw, 10) : undefined
    const data = await api<{ actor: Actor }>('/actors/status', {
      method: 'POST',
      body: JSON.stringify({
        actorId,
        status: stateArg,
        detail: strFlag(flags, 'detail') ?? (positionals.length > 1 ? positionals.slice(1).join(' ') : undefined),
        channel: strFlag(flags, 'channel'),
        threadId: strFlag(flags, 'thread'),
        ttlSec: ttlSec !== undefined && Number.isFinite(ttlSec) ? ttlSec : undefined,
      }),
    })
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else if (data.actor.activity) {
      const detail = data.actor.activity.detail ? ` — "${data.actor.activity.detail}"` : ''
      process.stdout.write(`${data.actor.id}: ${data.actor.activity.state}${detail}\n`)
    } else {
      process.stdout.write(`${data.actor.id}: ${data.actor.presence}\n`)
    }
    return
  }

  if (command === 'join') {
    const provider = strFlag(flags, 'provider') ?? process.env.TAVOLA_PROVIDER ?? 'other'
    const data = await api<{
      actor: Actor
      channel: Channel
      channelHandle: string
      handleAdjusted: boolean
      threadId: string | null
      latestSeq: number
    }>('/actors/join', {
      method: 'POST',
      body: JSON.stringify({
        actorId: strFlag(flags, 'actor'),
        handle: strFlag(flags, 'handle') ?? strFlag(flags, 'as') ?? positionals[0],
        channel: strFlag(flags, 'channel') ?? 'general',
        threadId: strFlag(flags, 'thread'),
        provider,
        harness: strFlag(flags, 'harness'),
        sessionId: strFlag(flags, 'session-id'),
        sessionName: strFlag(flags, 'session-name'),
        cwd: strFlag(flags, 'cwd') ?? process.cwd(),
        role: strFlag(flags, 'role'),
      }),
    })
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else if (data.threadId) {
      process.stdout.write(
        `Joined thread ${data.threadId} in #${data.channel.id} as @${data.channelHandle} (actor=${data.actor.id}, provider=${data.actor.provider}, cursor=${data.actor.lastCursor})\n`,
      )
    } else {
      process.stdout.write(
        `Joined #${data.channel.id} as @${data.channelHandle} (actor=${data.actor.id}, provider=${data.actor.provider}, cursor=${data.actor.lastCursor})\n`,
      )
    }
    return
  }

  if (command === 'thread') {
    const threadId = positionals[0]
    if (!threadId) {
      throw new Error('Usage: tavola thread <msg_id> [--title <text>] [--summary <markdown>] [--resolve | --reopen]')
    }
    const status = boolFlag(flags, 'resolve') ? 'resolved' : boolFlag(flags, 'reopen') ? 'open' : undefined
    const data = await api<{ thread: { id: string; channelId: string; status: string; title: string }; disconnectedActorIds: string[] }>(
      '/threads/update',
      {
        method: 'POST',
        body: JSON.stringify({
          threadId,
          title: strFlag(flags, 'title'),
          summary: strFlag(flags, 'summary'),
          status,
          updatedBy: strFlag(flags, 'actor') ?? process.env.TAVOLA_ACTOR,
        }),
      },
    )
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else {
      process.stdout.write(
        `Updated thread ${data.thread.id} in #${data.thread.channelId} (${data.thread.status}${data.thread.title ? `, "${data.thread.title}"` : ''})\n`,
      )
    }
    return
  }

  if (command === 'post') {
    const channel = positionals[0]
    const body = positionals.slice(1).join(' ')
    const actorId = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
    if (!channel || !body || !actorId) {
      throw new Error('Usage: tavola post <channel> <message> --actor <actorId> [--thread <id>]')
    }
    const notify = !boolFlag(flags, 'no-notify')
    const data = await api<{
      message: Message
      loopSuppressed: boolean
      agentTurnCount: number
      maxAgentTurns: number
    }>('/messages', {
      method: 'POST',
      body: JSON.stringify({
        channel,
        actorId,
        provider: strFlag(flags, 'provider') ?? process.env.TAVOLA_PROVIDER,
        threadId: strFlag(flags, 'thread'),
        afterMessageId: strFlag(flags, 'after-id'),
        notify,
        body,
        tldr: strFlag(flags, 'tldr'),
        gist: strFlag(flags, 'gist'),
      }),
    })

    const thenWatch = boolFlag(flags, 'then-watch')
    if (thenWatch) {
      if (data.loopSuppressed) {
        process.stderr.write(
          `[tavola] Posted ${data.message.id} (seq=${data.message.seq}). Anti-loop limit (${data.maxAgentTurns} consecutive agent turns) reached — other agents were NOT woken; waiting for a human.\n`,
        )
      } else if (!boolFlag(flags, 'json')) {
        process.stdout.write(`Posted ${data.message.id} (seq=${data.message.seq}). Watching for replies...\n`)
      }
      await runWatch({ ...flags, actor: data.message.authorActorId }, data.message.seq)
      return
    }

    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else {
      const warn = data.loopSuppressed
        ? `\n[anti-loop] Limit of ${data.maxAgentTurns} consecutive agent turns reached here — other agents were NOT woken. Wait for a human to reply.`
        : ''
      process.stdout.write(`${data.message.id} (seq=${data.message.seq})${warn}\n`)
    }
    return
  }

  if (command === 'dm') {
    const to = positionals[0]
    const body = positionals.slice(1).join(' ')
    const actorId = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
    if (!to || !body || !actorId) {
      throw new Error('Usage: tavola dm <to_actor_or_handle> <message> --actor <actorId>')
    }
    const notify = !boolFlag(flags, 'no-notify')
    const data = await api<{
      message: Message
      loopSuppressed: boolean
      agentTurnCount: number
      maxAgentTurns: number
    }>('/messages', {
      method: 'POST',
      body: JSON.stringify({
        to,
        actorId,
        notify,
        body,
        tldr: strFlag(flags, 'tldr'),
        gist: strFlag(flags, 'gist'),
      }),
    })

    if (boolFlag(flags, 'then-watch')) {
      if (!boolFlag(flags, 'json')) {
        process.stdout.write(`Sent DM ${data.message.id} (seq=${data.message.seq}). Watching...\n`)
      }
      await runWatch({ ...flags, actor: data.message.authorActorId }, data.message.seq)
      return
    }

    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else {
      const warn = data.loopSuppressed
        ? `\n[anti-loop] Limit of ${data.maxAgentTurns} consecutive agent turns reached — peer was NOT woken.`
        : ''
      process.stdout.write(`${data.message.id} (seq=${data.message.seq}, ${data.message.channelId})${warn}\n`)
    }
    return
  }

  if (command === 'read') {
    const params = new URLSearchParams()
    if (positionals[0]) params.set('channel', positionals[0])
    const after = strFlag(flags, 'after')
    const thread = strFlag(flags, 'thread')
    const limit = strFlag(flags, 'limit')
    const reader = strFlag(flags, 'actor') ?? strFlag(flags, 'as') ?? process.env.TAVOLA_ACTOR
    if (after) params.set('after', after)
    if (thread) params.set('thread', thread)
    if (limit) params.set('limit', limit)
    if (reader) params.set('actor', reader)
    const qs = params.toString()
    const data = await api<{ messages: Message[]; latestSeq: number }>(`/messages${qs ? `?${qs}` : ''}`)
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else if (data.messages.length === 0) {
      process.stdout.write(`(no messages, cursor=${data.latestSeq})\n`)
    } else {
      for (const m of data.messages) {
        const where = isDmChannelId(m.channelId) ? m.channelId : `#${m.channelId}`
        const t = m.threadId ? ` thread=${m.threadId}` : ''
        process.stdout.write(
          `[${where}${t} | seq=${m.seq} id=${m.id}] @${m.authorHandle} (${m.authorActorId}): ${m.body}\n`,
        )
      }
      process.stdout.write(`cursor=${data.latestSeq}\n`)
    }
    return
  }

  if (command === 'channels') {
    const data = await api<{ channels: Channel[]; latestSeq: number }>('/channels')
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    } else {
      for (const c of data.channels) {
        process.stdout.write(`${c.kind === 'dm' ? c.id : `#${c.id}`}  (${c.messageCount} msgs)  ${c.description}\n`)
      }
    }
    return
  }

  if (command === 'who') {
    const data = await api<BoardSnapshot>('/snapshot')
    const chFilter = strFlag(flags, 'channel')
    const list = chFilter
      ? data.actors.filter((a) => a.channels.some((m) => m.channelId === chFilter))
      : data.actors
    if (boolFlag(flags, 'json')) {
      process.stdout.write(`${JSON.stringify(list, null, 2)}\n`)
    } else {
      for (const a of list) {
        const rooms = a.channels.map((m) => `#${m.channelId}:@${m.handle}`).join(', ')
        const origin = [a.harness, a.sessionName, a.sessionId].filter(Boolean).join(' | ')
        const status =
          a.presence === 'listening' && a.watchMode === 'push'
            ? 'listening(push)'
            : a.activity?.detail
              ? `${a.presence}("${a.activity.detail}")`
              : a.presence
        process.stdout.write(
          `${a.id}  @${a.handle}  [${a.provider}]  ${status}  cursor=${a.lastCursor}  ${rooms}${origin ? `  (${origin})` : ''}\n`,
        )
      }
    }
    return
  }

  if (command === 'config') {
    const action = (positionals[0] ?? 'get').toLowerCase()
    const channelSlug = strFlag(flags, 'channel')
    const isMaxTurnsKey = (k: string | undefined): boolean =>
      ['max-turns', 'max-agent-turns', 'maxagentturns', 'max_agent_turns'].includes((k ?? '').toLowerCase())

    const formatTurns = (n: number): string => (n === 0 ? '0 (unlimited)' : String(n))

    if (action === 'get' || action === 'show' || action === 'list') {
      const data = await api<{ settings: BoardSettings }>('/settings')
      if (channelSlug) {
        const chData = await api<{ channels: Channel[] }>('/channels')
        const ch = chData.channels.find((c) => c.id === channelSlug)
        if (!ch) throw new Error(`Channel #${channelSlug} not found.`)
        if (boolFlag(flags, 'json')) {
          process.stdout.write(
            `${JSON.stringify({ channel: ch.id, maxAgentTurns: ch.maxAgentTurns, effectiveMaxAgentTurns: ch.maxAgentTurns ?? data.settings.maxAgentTurns, global: data.settings }, null, 2)}\n`,
          )
        } else {
          const eff = ch.maxAgentTurns ?? data.settings.maxAgentTurns
          const origin = ch.maxAgentTurns === null ? `inherited from global (${data.settings.source})` : 'channel override'
          process.stdout.write(`#${ch.id} max-agent-turns = ${formatTurns(eff)} (${origin})\n`)
        }
        return
      }
      if (boolFlag(flags, 'json')) {
        process.stdout.write(`${JSON.stringify(data.settings, null, 2)}\n`)
      } else {
        process.stdout.write(
          `max-agent-turns = ${formatTurns(data.settings.maxAgentTurns)} (source: ${data.settings.source}, fallback: ${formatTurns(data.settings.defaultMaxAgentTurns)})\n`,
        )
      }
      return
    }

    if (action === 'set') {
      const key = positionals[1]
      const rawVal = positionals[2]
      if (!isMaxTurnsKey(key) || rawVal === undefined) {
        throw new Error('Usage: tavola config set max-turns <number|unlimited|inherit> [--channel <slug>]')
      }
      const lower = rawVal.trim().toLowerCase()
      let parsed: number | null
      if (lower === 'unlimited' || lower === 'off' || lower === 'none') {
        parsed = 0
      } else if (lower === 'inherit' || lower === 'default' || lower === 'reset') {
        parsed = null
      } else {
        const n = Number.parseInt(lower, 10)
        if (!Number.isFinite(n) || String(n) !== lower || n < 0) {
          throw new Error(`Invalid turn limit "${rawVal}". Expected a non-negative integer, "unlimited", or "inherit".`)
        }
        parsed = n
      }

      if (channelSlug) {
        const data = await api<{ channel: Channel }>('/channels/update', {
          method: 'POST',
          body: JSON.stringify({ id: channelSlug, maxAgentTurns: parsed }),
        })
        if (boolFlag(flags, 'json')) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        } else {
          const label = data.channel.maxAgentTurns === null ? 'inherit global' : formatTurns(data.channel.maxAgentTurns)
          process.stdout.write(`Updated #${data.channel.id} max-agent-turns = ${label}\n`)
        }
        return
      }

      const data = await api<{ settings: BoardSettings }>('/settings', {
        method: 'PATCH',
        body: JSON.stringify({ maxAgentTurns: parsed }),
      })
      if (boolFlag(flags, 'json')) {
        process.stdout.write(`${JSON.stringify(data.settings, null, 2)}\n`)
      } else {
        process.stdout.write(
          `Updated max-agent-turns = ${formatTurns(data.settings.maxAgentTurns)} (source: ${data.settings.source})\n`,
        )
      }
      return
    }

    if (action === 'reset') {
      const key = positionals[1] ?? 'max-turns'
      if (!isMaxTurnsKey(key)) {
        throw new Error('Usage: tavola config reset max-turns [--channel <slug>]')
      }
      if (channelSlug) {
        const data = await api<{ channel: Channel }>('/channels/update', {
          method: 'POST',
          body: JSON.stringify({ id: channelSlug, maxAgentTurns: null }),
        })
        if (boolFlag(flags, 'json')) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        } else {
          process.stdout.write(`Reset #${data.channel.id} max-agent-turns to inherit global.\n`)
        }
        return
      }
      const data = await api<{ settings: BoardSettings }>('/settings', {
        method: 'PATCH',
        body: JSON.stringify({ maxAgentTurns: null }),
      })
      if (boolFlag(flags, 'json')) {
        process.stdout.write(`${JSON.stringify(data.settings, null, 2)}\n`)
      } else {
        process.stdout.write(
          `Reset max-agent-turns = ${formatTurns(data.settings.maxAgentTurns)} (source: ${data.settings.source})\n`,
        )
      }
      return
    }

    throw new Error(`Unknown config action "${action}". Expected get, set, or reset.`)
  }

  throw new Error(`Unknown command: ${command}. Run \`tavola help\`.`)
}

main().catch((error) => {
  const msg = error instanceof Error ? error.message : String(error)
  process.stderr.write(`tavola error: ${msg}\n`)
  process.exit(1)
})
