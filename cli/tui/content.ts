import { exportToMarkdown, formatLocalTimestamp } from '../../shared/export.ts'
import { isDmChannelId } from '../../shared/protocol.ts'
import type { Channel, Message, ThreadMeta } from '../../shared/types.ts'

/** What copy / export / quote produce from messages. Pure — no I/O. */

export type ChannelRef = Pick<Channel, 'id' | 'name' | 'kind' | 'description'>

export const channelRef = (channels: ReadonlyMap<string, Channel>, id: string): ChannelRef =>
  channels.get(id) ?? { id, name: id, kind: isDmChannelId(id) ? 'dm' : 'channel', description: '' }

/** Fenced code block contents, joined by blank lines. */
export const codeBlocks = (body: string): string[] =>
  [...body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!.replace(/\n$/, ''))

/** Plain URLs plus Markdown link targets, de-duplicated in order. */
export const links = (body: string): string[] => [...new Set(body.match(/https?:\/\/[^\s)>\]]+/g) ?? [])]

/** A range of messages as paste-friendly Markdown (for agent prompts, notes, issues). */
export const messagesMarkdown = (messages: readonly Message[]): string =>
  messages
    .map((m) => `**@${m.authorHandle}** (${m.authorProvider}) · ${formatLocalTimestamp(m.createdAt)}\n\n${m.body.trim()}`)
    .join('\n\n---\n\n') + '\n'

/** Messages quoted for a reply: `> @handle:` followed by the quoted body. */
export const quote = (messages: readonly Message[]): string =>
  messages
    .map((m) => [`@${m.authorHandle}:`, ...m.body.trim().split('\n')].map((l) => (l ? `> ${l}` : '>')).join('\n'))
    .join('\n>\n') + '\n\n'

export const threadMarkdown = (channel: ChannelRef, threadId: string, meta: ThreadMeta | undefined, messages: readonly Message[]) =>
  exportToMarkdown({ channel, thread: { id: threadId, meta: meta ?? null }, messages })

export const channelMarkdown = (channel: ChannelRef, threads: readonly ThreadMeta[], messages: readonly Message[]) =>
  exportToMarkdown({ channel, threads, messages })
