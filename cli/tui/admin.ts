import type { Actor, Channel } from '../../shared/types.ts'
import type { TuiClient } from './client.ts'
import type { Store } from './store.ts'
import { S } from './style.ts'
import type { Ui } from './view.ts'

/** Channel management, anti-loop settings and agent disconnect, as slash commands. */

type Deps = {
  client: TuiClient
  store: Store
  ui: Ui
  notify: (text: string, style?: string) => void
  /** Asks y/n in the status line; `run` is called only on `y`. */
  confirm: (question: string, run: () => Promise<void>) => void
  openChannel: (channelId: string) => void
  /** Leaves a channel that is gone or hidden. */
  goHome: () => void
}

/** `6` → 6, `unlimited` → 0, `default` / `inherit` → null; undefined when invalid. */
export const parseTurns = (raw: string): number | null | undefined => {
  const v = raw.toLowerCase()
  if (['unlimited', 'off', 'none'].includes(v)) return 0
  if (['default', 'inherit', 'reset'].includes(v)) return null
  return /^\d+$/.test(v) ? Number(v) : undefined
}

/** Agents a handle refers to, nearest scope first: exact id, then thread, channel, global handle. */
export const findAgents = (actors: Iterable<Actor>, handle: string, channelId: string | null, threadId: string | null): Actor[] => {
  const want = handle.replace(/^@/, '').toLowerCase()
  const agents = [...actors].filter((a) => a.kind === 'agent')
  const scopes: ((a: Actor) => boolean)[] = [
    (a) => a.id === want,
    (a) => a.threads.some((t) => t.threadId === threadId && t.handle === want),
    (a) => a.channels.some((c) => c.channelId === channelId && c.handle === want),
    (a) => a.handle === want,
  ]
  for (const match of scopes) {
    const hits = agents.filter(match)
    if (hits.length > 0) return hits
  }
  return []
}

const turnsLabel = (n: number) => (n === 0 ? 'unlimited' : String(n))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export const createAdmin = ({ client, store, ui, notify, confirm, openChannel, goHome }: Deps) => {
  const nameOf = (c: Channel) => `#${c.name || c.id}`

  /** The open channel, or null (with a notice) when it's a DM or nothing is open. */
  const current = (cmd: string): Channel | null => {
    const c = ui.channelId ? store.channels.get(ui.channelId) : undefined
    if (c && c.kind === 'channel') return c
    notify(`/${cmd} only works in a channel.`)
    return null
  }

  const update = async (input: Parameters<TuiClient['updateChannel']>[0]): Promise<Channel> => {
    const { channel } = await client.updateChannel(input)
    store.apply({ type: 'channel.updated', channel }, ui.channelId)
    return channel
  }

  const maxTurns = async (args: string[]) => {
    const scoped = args.includes('--channel')
    const value = args.find((a) => a !== '--channel')
    const channel = scoped ? current('maxturns --channel') : null
    if (scoped && !channel) return
    const { settings } = await client.settings()

    if (value === undefined) {
      const open = ui.channelId ? store.channels.get(ui.channelId) : undefined
      const own = open?.kind === 'channel' && open.maxAgentTurns !== null ? ` · ${nameOf(open)}: ${turnsLabel(open.maxAgentTurns)}` : ''
      return notify(`Agent turns before pausing: ${turnsLabel(settings.maxAgentTurns)}${own}`, S.ok)
    }
    const turns = parseTurns(value)
    if (turns === undefined) return notify('Usage: /maxturns <number | unlimited | default> [--channel]')
    if (channel) {
      const c = await update({ id: channel.id, maxAgentTurns: turns })
      const label = c.maxAgentTurns === null ? `the global limit (${turnsLabel(settings.maxAgentTurns)})` : turnsLabel(c.maxAgentTurns)
      return notify(`${nameOf(c)} now uses ${label}.`, S.ok)
    }
    const res = await client.updateSettings({ maxAgentTurns: turns })
    notify(`Agent turns before pausing: ${turnsLabel(res.settings.maxAgentTurns)} (all channels without their own limit).`, S.ok)
  }

  /** The one agent `handle` refers to, or null with a notice. */
  const pickAgent = (handle: string): Actor | null => {
    const hits = findAgents(store.actors.values(), handle, ui.channelId, ui.threadId)
    if (hits.length === 1) return hits[0]!
    notify(hits.length === 0 ? `No agent called ${handle}.` : `Several agents match ${handle}. Use an id: ${hits.map((a) => a.id).join(', ')}`)
    return null
  }

  const remove = (handle: string | undefined) => {
    if (!handle) return notify('Usage: /remove <handle>')
    const { channelId, threadId } = ui
    const channel = threadId ? null : current('remove')
    if (!channelId || (!threadId && !channel)) return
    const agent = pickAgent(handle)
    if (!agent) return
    const place = threadId ? 'this thread' : nameOf(channel!)
    const member = threadId ? agent.threads.some((t) => t.threadId === threadId) : agent.channels.some((c) => c.channelId === channelId)
    if (!member) return notify(`${agent.id} isn't a member of ${place}.`)
    confirm(`Disconnect ${agent.id} and remove it from ${place}?`, async () => {
      await client.removeAgent(agent.id, threadId ? { threadId } : { channel: channelId })
      notify(`Removed ${agent.id} from ${place}.`, S.ok)
    })
  }

  const disconnect = async (handle: string | undefined) => {
    if (handle) {
      const agent = pickAgent(handle)
      if (!agent) return
      const { disconnectedActorIds } = await client.disconnect({ actorId: agent.id })
      return notify(
        disconnectedActorIds.length > 0 ? `Disconnected ${agent.id}.` : `${agent.id} wasn't connected.`,
        disconnectedActorIds.length > 0 ? S.ok : S.warn,
      )
    }
    if (!ui.channelId) return notify('No channel selected.')
    const target = ui.threadId ? { threadId: ui.threadId } : { channel: ui.channelId }
    confirm(`Disconnect every agent listening in this ${ui.threadId ? 'thread' : 'channel'}?`, async () => {
      const { disconnectedActorIds } = await client.disconnect(target)
      const n = disconnectedActorIds.length
      notify(n > 0 ? `Disconnected ${plural(n, 'agent')}.` : 'No agents were connected.', n > 0 ? S.ok : S.warn)
    })
  }

  /** Runs an admin command; false when `cmd` isn't one. */
  return async (cmd: string, args: string[]): Promise<boolean> => {
    const text = args.join(' ').trim()
    switch (cmd) {
      case 'new': {
        const [name, ...description] = args
        if (!name) notify('Usage: /new <name> [description]')
        else {
          const { channel, created } = await client.createChannel(name.replace(/^#/, ''), description.join(' '))
          store.apply({ type: 'channel.created', channel }, ui.channelId)
          openChannel(channel.id)
          if (!created) {
            notify(`${nameOf(channel)} already exists${channel.archived ? ' (archived, /unarchive to restore it)' : ''}.`, S.warn)
          }
        }
        return true
      }
      case 'rename': {
        const c = current(cmd)
        if (c && !text) notify('Usage: /rename <new name>')
        else if (c) notify(`Renamed to ${nameOf(await update({ id: c.id, name: text.replace(/^#/, '') }))}.`, S.ok)
        return true
      }
      case 'describe': {
        const c = current(cmd)
        if (c && !text) notify(c.description || 'No description. Set one with /describe <text>.', S.dim)
        else if (c) {
          await update({ id: c.id, description: text === '--clear' ? '' : text })
          notify(text === '--clear' ? 'Description cleared.' : 'Description updated.', S.ok)
        }
        return true
      }
      case 'archive': {
        const c = current(cmd)
        if (!c) return true
        await update({ id: c.id, archived: true })
        if (ui.channelId === c.id) goHome()
        notify(`Archived ${nameOf(c)}. Undo with /unarchive ${c.id}`, S.ok)
        return true
      }
      case 'unarchive': {
        const archived = [...store.channels.values()].filter((c) => c.archived)
        const want = text.replace(/^#/, '').toLowerCase()
        const c = want
          ? archived.find((x) => x.id === want || x.name.toLowerCase() === want)
          : archived.find((x) => x.id === ui.channelId)
        if (!c) {
          notify(archived.length > 0 ? `Archived: ${archived.map((x) => x.id).join(', ')}. Use /unarchive <name>` : 'No archived channels.', S.warn)
        } else {
          await update({ id: c.id, archived: false })
          openChannel(c.id)
          notify(`Restored ${nameOf(c)}.`, S.ok)
        }
        return true
      }
      case 'delete': {
        const c = current(cmd)
        if (!c) return true
        if (c.id === 'general') notify("#general can't be deleted.")
        else if (text) notify('/delete takes no name: it deletes the open channel.')
        else {
          confirm(`Delete ${nameOf(c)} and its ${plural(c.messageCount, 'message')}? Can't be undone.`, async () => {
            await client.deleteChannel(c.id)
            store.apply({ type: 'channel.deleted', channelId: c.id }, ui.channelId)
            if (ui.channelId === c.id) goHome()
            notify(`Deleted ${nameOf(c)}.`, S.ok)
          })
        }
        return true
      }
      case 'maxturns':
        await maxTurns(args)
        return true
      case 'disconnect':
        await disconnect(args[0])
        return true
      case 'remove':
        remove(args[0])
        return true
      default:
        return false
    }
  }
}
