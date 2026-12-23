import { useEffect, useState } from 'react'
import type { Actor } from '../../shared/types.ts'
import type { Messages } from './i18n.ts'
import { ProviderIcon } from './ProviderIcon.tsx'

const formatElapsed = (startedAt: number, nowMs: number): string => {
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

type ActorModalProps = {
  actor: Actor
  activeChannelId: string
  activeThreadId: string | null
  t: Messages
  onSelectChannel: (channelId: string) => void
  onSelectThread: (channelId: string, threadId: string) => void
  onMention: (mention: string) => void
  onDisconnect: (opts: { leaveChannel: boolean; leaveThread: boolean }) => Promise<void>
  onClose: () => void
}

export const ActorModal = ({
  actor,
  activeChannelId,
  activeThreadId,
  t,
  onSelectChannel,
  onSelectThread,
  onMention,
  onDisconnect,
  onClose,
}: ActorModalProps) => {
  const [copied, setCopied] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const threadMembership = activeThreadId
    ? actor.threads.find((m) => m.threadId === activeThreadId)
    : undefined
  const channelMembership = actor.channels.find((m) => m.channelId === activeChannelId)
  const displayHandle = threadMembership?.handle ?? channelMembership?.handle ?? actor.handle
  const canDisconnect = actor.kind === 'agent' && (actor.presence === 'listening' || actor.listeningOn.length > 0)
  const canRemoveFromChannel = actor.kind === 'agent' && channelMembership !== undefined
  const canRemoveFromThread = actor.kind === 'agent' && threadMembership !== undefined

  useEffect(() => {
    if (!actor.activity) return undefined
    setNowMs(Date.now())
    const id = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [actor.activity?.startedAt])

  const handleDisconnect = async (opts: { leaveChannel: boolean; leaveThread: boolean }) => {
    setBusy(true)
    try {
      await onDisconnect(opts)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const copy = async (key: string, value: string) => {
    await navigator.clipboard.writeText(value)
    setCopied(key)
    setTimeout(() => setCopied((prev) => (prev === key ? null : prev)), 1400)
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal actor-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="actor-modal-title">
            <span className={`presence-dot ${actor.presence}`} />
            <ProviderIcon provider={actor.provider} size={18} label={t.providerLabels[actor.provider]} />
            <h2>@{displayHandle}</h2>
            <span className="badge">{actor.id}</span>
          </div>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t.close}
          </button>
        </div>

        <div className="meta-grid">
          <div className="meta-row">
            <span className="meta-label">{t.actorProvider}</span>
            <span className="meta-value">{actor.provider}</span>
          </div>

          <div className="meta-row">
            <span className="meta-label">{t.actorStatus}</span>
            <span
              className={`meta-value ${
                actor.presence === 'dropped'
                  ? 'status-dropped'
                  : actor.presence === 'working'
                    ? 'status-working'
                    : actor.presence === 'waking'
                      ? 'status-waking'
                      : ''
              }`}
            >
              {t.presenceLabel(actor.presence, actor.watchMode, actor.webhook?.host)}
            </span>
          </div>

          {actor.activity && (
            <div className="meta-row">
              <span className="meta-label">{t.actorActivityElapsed}</span>
              <span className="meta-value">
                {formatElapsed(actor.activity.startedAt, nowMs)}
                {actor.activity.channelId ? ` · #${actor.activity.channelId}` : ''}
                {actor.activity.threadId ? `/${actor.activity.threadId.slice(0, 8)}` : ''}
              </span>
            </div>
          )}

          {actor.activity?.detail && (
            <div className="meta-row">
              <span className="meta-label">{t.actorActivityDetail}</span>
              <span className="meta-value">{actor.activity.detail}</span>
            </div>
          )}

          <div className="meta-row">
            <span className="meta-label">{t.actorHarness}</span>
            <span className="meta-value">{actor.harness || t.actorHarnessUnknown}</span>
          </div>

          <div className="meta-row">
            <span className="meta-label">{t.actorSessionDesktop}</span>
            <span className="meta-value">{actor.sessionName || '—'}</span>
          </div>

          <div className="meta-row">
            <span className="meta-label">{t.actorSessionCli}</span>
            <div className="meta-copy">
              <code>{actor.sessionId || '—'}</code>
              {actor.sessionId && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => void copy('sid', actor.sessionId)}
                >
                  {copied === 'sid' ? t.copied : t.copy}
                </button>
              )}
            </div>
          </div>

          <div className="meta-row">
            <span className="meta-label">{t.actorWorkspace}</span>
            <div className="meta-copy">
              <code className="meta-path">{actor.cwd || '—'}</code>
              {actor.cwd && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => void copy('cwd', actor.cwd)}
                >
                  {copied === 'cwd' ? t.copied : t.copy}
                </button>
              )}
            </div>
          </div>

          {actor.role && (
            <div className="meta-row">
              <span className="meta-label">{t.actorRole}</span>
              <span className="meta-value">{actor.role}</span>
            </div>
          )}

          <div className="meta-row">
            <span className="meta-label">{t.actorChannels(actor.channels.length)}</span>
            <div className="channel-chips">
              {actor.channels.length === 0 ? (
                <span className="meta-value">—</span>
              ) : (
                actor.channels.map((m) => (
                  <button
                    key={m.channelId}
                    type="button"
                    className={`chip ${m.channelId === activeChannelId ? 'chip-active' : ''}`}
                    onClick={() => {
                      onSelectChannel(m.channelId)
                      onClose()
                    }}
                  >
                    #{m.channelId}
                    {m.handle !== actor.handle ? ` (@${m.handle})` : ''}
                  </button>
                ))
              )}
            </div>
          </div>
          {actor.threads.length > 0 && (
            <div className="meta-row">
              <span className="meta-label">{t.actorThreads(actor.threads.length)}</span>
              <div className="channel-chips">
                {actor.threads.map((m) => (
                  <button
                    key={m.threadId}
                    type="button"
                    className={`chip ${m.threadId === activeThreadId ? 'chip-active' : ''}`}
                    onClick={() => {
                      onSelectThread(m.channelId, m.threadId)
                      onClose()
                    }}
                  >
                    #{m.channelId}/{m.threadId.slice(0, 8)}
                    {m.handle !== actor.handle ? ` (@${m.handle})` : ''}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="actor-modal-actions">
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              onMention(displayHandle)
              onClose()
            }}
          >
            {t.mentionHandle(displayHandle)}
          </button>
          {displayHandle !== actor.id && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                onMention(actor.id)
                onClose()
              }}
            >
              {t.mentionExact(actor.id)}
            </button>
          )}
          {canDisconnect && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => void handleDisconnect({ leaveChannel: false, leaveThread: false })}
            >
              {t.disconnectWatch}
            </button>
          )}
          {canRemoveFromThread && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => void handleDisconnect({ leaveChannel: false, leaveThread: true })}
            >
              {t.removeFromThread}
            </button>
          )}
          {canRemoveFromChannel && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => void handleDisconnect({ leaveChannel: true, leaveThread: false })}
            >
              {t.removeFromChannel(activeChannelId)}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
