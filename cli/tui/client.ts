import { type ClientRequest, type IncomingMessage, type RequestOptions, request as httpRequest } from 'node:http'
import type { BoardEvent, BoardSettings, BoardSnapshot, Channel, Message, ThreadMeta, ThreadStatus } from '../../shared/types.ts'
import { createSseParser } from './sse.ts'

/** Server heartbeats every 25 s; silence longer than this means the connection is dead. */
const SSE_IDLE_TIMEOUT_MS = 70_000

/**
 * The TUI's only contact surface with the daemon: public HTTP endpoints under `/api`.
 * Keep every route the TUI depends on in this file so upstream API drift is fixed in one place
 * (and covered by test/tui/contract.test.ts).
 */

export type ServerInfo = { defaultHandle: string; maxAgentTurns: number }

export type PostResult = {
  message: Message
  channel: Channel
  loopSuppressed: boolean
  agentTurnCount: number
  maxAgentTurns: number
}

export class ApiError extends Error {
  readonly code: string | undefined
  readonly status: number
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

type Response = { status: number; text: string }

export const createClient = (baseUrl: string, identity: { handle: string }) => {
  const api = `${baseUrl.replace(/\/$/, '')}/api`
  const open = (path: string, options: RequestOptions, onResponse: (res: IncomingMessage) => void): ClientRequest => {
    const url = new URL(`${api}${path}`)
    // https is resolved lazily: loading TLS costs ~7 MB RSS and the daemon is normally plain http.
    const request = url.protocol === 'https:' ? process.getBuiltinModule('node:https').request : httpRequest
    return request(url, options, onResponse)
  }

  // node:http instead of fetch: undici alone costs ~18 MB RSS, node:http ~4 MB.
  const send = (method: string, path: string, body?: unknown): Promise<Response> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const headers = payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}
      const req = open(path, { method, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(payload)
    })

  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await send(method, path, body)
    let payload: { ok: boolean; data?: T; error?: string; code?: string }
    try {
      payload = JSON.parse(res.text) as typeof payload
    } catch {
      throw new ApiError(`HTTP ${res.status}: unexpected response`, res.status)
    }
    if (!payload.ok) throw new ApiError(payload.error ?? `HTTP ${res.status}`, res.status, payload.code)
    return payload.data as T
  }

  return {
    info: () => request<ServerInfo>('GET', '/info'),

    snapshot: () => request<BoardSnapshot>('GET', '/snapshot'),

    /** Latest `limit` messages (ascending), optionally older than `before`; with `after`, the first ones past it. */
    messages: (q: { channel?: string; thread?: string; before?: number; after?: number; limit?: number }) => {
      const qs = new URLSearchParams()
      if (q.channel) qs.set('channel', q.channel)
      if (q.thread) qs.set('thread', q.thread)
      if (q.before !== undefined) qs.set('before', String(q.before))
      if (q.after !== undefined) qs.set('after', String(q.after))
      qs.set('limit', String(q.limit ?? 200))
      return request<{ messages: Message[]; latestSeq: number }>('GET', `/messages?${qs}`)
    },

    /** Posts as the human identity (same contract as the web UI, tagged `harness: tui`). */
    postMessage: (input: { channel?: string; to?: string; threadId?: string | null; body: string }) =>
      request<PostResult>('POST', '/messages', {
        ...input,
        as: identity.handle,
        kind: 'human',
        provider: 'human',
        harness: 'tui',
      }),

    createChannel: (name: string, description = '') =>
      request<{ channel: Channel; created: boolean }>('POST', '/channels', { name, description }),

    /** `maxAgentTurns`: 0 = unlimited, null = inherit the global limit. */
    updateChannel: (input: {
      id: string
      name?: string
      description?: string
      archived?: boolean
      maxAgentTurns?: number | null
    }) => request<{ channel: Channel }>('POST', '/channels/update', input),

    deleteChannel: (id: string) => request<{ channelId: string }>('POST', '/channels/delete', { id }),

    settings: () => request<{ settings: BoardSettings }>('GET', '/settings'),

    /** `maxAgentTurns`: 0 = unlimited, null = back to the default. */
    updateSettings: (input: { maxAgentTurns: number | null }) =>
      request<{ settings: BoardSettings }>('PATCH', '/settings', input),

    /** Ends agents' watch connections: one agent, or everyone in a thread or channel. */
    disconnect: (input: { actorId: string } | { threadId: string } | { channel: string }) =>
      request<{ disconnectedActorIds: string[] }>('POST', '/actors/disconnect', input),

    /** Disconnects one agent and drops its membership of the thread or channel. */
    removeAgent: (actorId: string, from: { threadId: string } | { channel: string }) =>
      request<{ disconnectedActorIds: string[] }>('POST', '/actors/disconnect', {
        actorId,
        ...from,
        ...('threadId' in from ? { leaveThread: true } : { leaveChannel: true }),
      }),

    updateThread: (input: { threadId: string; status?: ThreadStatus; title?: string; summary?: string }) =>
      request<{ thread: ThreadMeta; disconnectedActorIds: string[] }>('POST', '/threads/update', {
        ...input,
        updatedBy: identity.handle,
      }),

    /**
     * Subscribes to `GET /api/events` (SSE) and reconnects with capped backoff.
     * No JS timers run while connected: the server pings every 25 s and a socket idle timeout
     * detects dead connections.
     */
    subscribe: (
      onEvent: (event: BoardEvent) => void,
      onStatus: (connected: boolean) => void,
    ): (() => void) => {
      let stopped = false
      let req: ClientRequest | null = null
      let retryTimer: NodeJS.Timeout | null = null
      let backoff = 500

      const connect = () => {
        let done = false
        const retry = () => {
          if (done || stopped) return
          done = true
          req?.destroy()
          onStatus(false)
          retryTimer = setTimeout(connect, backoff)
          backoff = Math.min(backoff * 2, 10_000)
        }
        const parser = createSseParser()
        req = open('/events', { method: 'GET', headers: { accept: 'text/event-stream' } }, (res) => {
          if (res.statusCode !== 200) {
            res.resume()
            return retry()
          }
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            for (const frame of parser.push(chunk)) {
              if (frame.event === 'ready') {
                backoff = 500
                onStatus(true)
                continue
              }
              try {
                onEvent(JSON.parse(frame.data) as BoardEvent)
              } catch {
                // Ignore malformed frames.
              }
            }
          })
          res.on('end', retry)
          res.on('error', retry)
        })
        req.setTimeout(SSE_IDLE_TIMEOUT_MS, retry)
        req.on('error', retry)
        req.end()
      }

      connect()
      return () => {
        stopped = true
        if (retryTimer) clearTimeout(retryTimer)
        req?.destroy()
      }
    },
  }
}

export type TuiClient = ReturnType<typeof createClient>
