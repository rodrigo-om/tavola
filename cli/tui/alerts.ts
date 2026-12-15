import type { Channel, Message } from '../../shared/types.ts'

/**
 * How alerts show. All but `off` mark the channel until you open it: `static` with a steady `@`,
 * `blink` with a blinking one (where the terminal supports blinking), `bell` steady plus a sound.
 */
export const ALERT_MODES = ['static', 'blink', 'bell', 'off'] as const
export type AlertMode = (typeof ALERT_MODES)[number]

export const parseAlertMode = (raw: unknown): AlertMode | undefined => ALERT_MODES.find((m) => m === raw)

/**
 * Text for a message worth interrupting the user for, or null: a mention (also @all / @everyone),
 * a DM to them, or agents paused at the turn limit. Same triggers as the web UI's notifications.
 */
export const alertText = (m: Message, channel: Channel | undefined, me: string): string | null => {
  if (m.authorActorId === me || (m.authorKind === 'human' && m.authorHandle === me)) return null
  const dm = channel?.kind === 'dm'
  const where = dm ? 'a direct message' : `#${channel?.name || m.channelId}`
  if (m.loopSuppressed) return `Agents paused in ${where}, waiting for you`
  if (dm && channel.dmActorIds.includes(me)) return `${m.authorHandle} sent you a direct message`
  const mentioned = m.mentionedActorIds.includes(me) || m.mentions.some((x) => x === me || x === 'all' || x === 'everyone')
  return mentioned ? `${m.authorHandle} mentioned you in ${where}` : null
}
