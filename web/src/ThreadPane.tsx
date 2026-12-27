import { useEffect, useMemo, useRef, useState } from 'react'
import type { DraftQuote } from '../../shared/quotes.ts'
import type { Actor, Message, ThreadMeta, ZoomLevel } from '../../shared/types.ts'
import { Composer } from './Composer.tsx'
import type { MentionCandidate } from './Composer.tsx'
import { CopyButton } from './CopyButton.tsx'
import type { Locale, Messages } from './i18n.ts'
import { BackIcon, CloseIcon, DockPanelIcon, DownloadIcon, ExpandIcon, MoreIcon } from './icons.tsx'
import { renderMarkdown } from './markdown.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { QuoteTray, SelectionQuotePopover } from './QuoteUi.tsx'
import type { PendingQuoteInput } from './QuoteUi.tsx'
import { SemanticFeed } from './SemanticFeed.tsx'
import type { SemanticFeedHandle } from './SemanticFeed.tsx'

export type ThreadPaneMode = 'side' | 'full'

type ThreadPaneProps = {
  channelId: string
  threadId: string
  mode: ThreadPaneMode
  canToggleMode: boolean
  widthPx?: number
  messages: readonly Message[]
  threadMeta: ThreadMeta | undefined
  actors: readonly Actor[]
  threadActors: readonly Actor[]
  channelActors: readonly Actor[]
  actorById: ReadonlyMap<string, Actor>
  threadMetaById: ReadonlyMap<string, ThreadMeta>
  viewerId: string
  isReadOnlyDm: boolean
  isCompactViewport: boolean
  sending: boolean
  savingThread: boolean
  exporting: boolean
  focusComposerKey: number
  activityNow: number
  locale: Locale
  t: Messages
  draft: string
  onDraftChange: (next: string) => void
  pendingQuotes: readonly DraftQuote[]
  onAddQuote: (q: PendingQuoteInput) => void
  onUpdateQuoteComment: (id: string, comment: string) => void
  onRemoveQuote: (id: string) => void
  onSend: (extraQuote?: PendingQuoteInput) => Promise<void>
  onClose: () => void
  onToggleMode: () => void
  onConnectAgent: () => void
  onAskSummarize: () => void
  onSaveSummary: (title: string, summary: string) => Promise<void>
  onToggleStatus: () => Promise<void>
  onInspectActor: (actorId: string) => void
  buildMarkdown: (threadId: string | null) => Promise<string>
  onDownload: (threadId: string | null) => void
  onCopied: (text: string) => void
}

const formatElapsed = (startedAt: number, nowMs: number): string => {
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

export const ThreadPane = ({
  channelId,
  threadId,
  mode,
  canToggleMode,
  widthPx,
  messages,
  threadMeta,
  actors,
  threadActors,
  channelActors,
  actorById,
  threadMetaById,
  viewerId,
  isReadOnlyDm,
  isCompactViewport,
  sending,
  savingThread,
  exporting,
  focusComposerKey,
  activityNow,
  locale,
  t,
  draft,
  onDraftChange,
  pendingQuotes,
  onAddQuote,
  onUpdateQuoteComment,
  onRemoveQuote,
  onSend,
  onClose,
  onToggleMode,
  onConnectAgent,
  onAskSummarize,
  onSaveSummary,
  onToggleStatus,
  onInspectActor,
  buildMarkdown,
  onDownload,
  onCopied,
}: ThreadPaneProps) => {
  const feedRef = useRef<HTMLDivElement | null>(null)
  const semanticRef = useRef<SemanticFeedHandle | null>(null)
  const actionsMenuRef = useRef<HTMLDivElement | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [zoomLevel, setZoomLevel] = useState<ZoomLevel>(4)
  const [expandedInlineIds, setExpandedInlineIds] = useState<Set<string>>(() => new Set())
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [editingSummary, setEditingSummary] = useState(false)
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const [summaryTitleDraft, setSummaryTitleDraft] = useState('')
  const [summaryBodyDraft, setSummaryBodyDraft] = useState('')

  useEffect(() => {
    setZoomLevel(4)
    setExpandedInlineIds(new Set())
    setHighlightedMessageId(null)
    setActionsOpen(false)
    setEditingSummary(false)
    setSummaryExpanded(false)
  }, [threadId])

  useEffect(() => {
    const feed = feedRef.current
    if (!feed) return
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140
    if (nearBottom) {
      feed.scrollTop = feed.scrollHeight
    }
  }, [messages.length, threadId])

  useEffect(() => {
    if (!actionsOpen) return
    const onPointer = (e: MouseEvent) => {
      if (!actionsMenuRef.current?.contains(e.target as Node)) setActionsOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActionsOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [actionsOpen])

  const handleOfInChannel = (actor: Actor) =>
    actor.channels.find((m) => m.channelId === channelId)?.handle ?? actor.handle

  const handleOfInThread = (actor: Actor) =>
    actor.threads.find((m) => m.threadId === threadId)?.handle ?? handleOfInChannel(actor)

  const threadActivities = useMemo(() => {
    return actors
      .filter((a) => {
        if (!a.activity || (a.presence !== 'working' && a.presence !== 'waking')) return false
        const act = a.activity
        if (act.threadId === threadId) return true
        if (!act.threadId && act.channelId === channelId) {
          return a.threads.some((m) => m.threadId === threadId)
        }
        if (!act.channelId && !act.threadId) {
          return a.threads.some((m) => m.threadId === threadId)
        }
        return false
      })
      .sort((a, b) => (a.activity?.startedAt ?? 0) - (b.activity?.startedAt ?? 0))
  }, [actors, channelId, threadId])

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    const list: MentionCandidate[] = []
    const seenHandles = new Set<string>()
    const addedActorIds = new Set<string>()

    for (const actor of threadActors) {
      if (actor.id === viewerId) continue
      const h = actor.threads.find((m) => m.threadId === threadId)?.handle ?? actor.handle
      seenHandles.add(h)
      addedActorIds.add(actor.id)
      list.push({
        key: `thread:${actor.id}`,
        handle: h,
        provider: actor.provider,
        presence: actor.presence,
        subtitle: `${t.inThisThreadSub}${actor.sessionName ? ` · ${actor.sessionName}` : ''}`,
      })
    }

    for (const actor of channelActors) {
      if (actor.id === viewerId || addedActorIds.has(actor.id)) continue
      const h = handleOfInChannel(actor)
      const token = seenHandles.has(h) ? actor.id : h
      seenHandles.add(token)
      addedActorIds.add(actor.id)
      list.push({
        key: actor.id,
        handle: token,
        provider: actor.provider,
        presence: actor.presence,
        subtitle: `${t.inChannelSub(channelId)}${actor.sessionName ? ` · ${actor.sessionName}` : ''}`,
      })
    }

    list.push({
      key: '__all__',
      handle: 'all',
      provider: 'all',
      subtitle: t.allInChannelSub,
    })

    for (const actor of actors) {
      if (actor.id === viewerId || addedActorIds.has(actor.id)) continue
      const token = seenHandles.has(actor.handle) ? actor.id : actor.handle
      const rooms = [
        ...actor.channels.map((m) => `#${m.channelId}`),
        ...actor.threads.map((m) => `#${m.channelId}/${m.threadId.slice(0, 8)}`),
      ].join(' ')
      list.push({
        key: `other:${actor.id}`,
        handle: token,
        provider: actor.provider,
        presence: actor.presence,
        subtitle: rooms ? `${rooms}${actor.sessionName ? ` · ${actor.sessionName}` : ''}` : actor.id,
      })
    }

    return list
  }, [
    threadActors,
    channelActors,
    actors,
    channelId,
    threadId,
    viewerId,
    t.inThisThreadSub,
    t.inChannelSub,
    t.allInChannelSub,
  ])

  const knownMentionHandles = useMemo(() => {
    const set = new Set<string>(['all', 'everyone'])
    for (const c of mentionCandidates) set.add(c.handle.toLowerCase())
    for (const a of actors) {
      set.add(a.handle.toLowerCase())
      set.add(a.id.toLowerCase())
    }
    return set
  }, [mentionCandidates, actors])

  const changeZoom = (nextLevel: ZoomLevel, opts?: { anchorId?: string; flash?: boolean }) => {
    const clamped = Math.max(1, Math.min(4, nextLevel)) as ZoomLevel
    if (opts?.flash && opts.anchorId) {
      setHighlightedMessageId(opts.anchorId)
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = setTimeout(() => setHighlightedMessageId(null), 1400)
    }
    if (semanticRef.current) {
      semanticRef.current.animateTo(clamped, opts)
    } else {
      setZoomLevel(clamped)
    }
  }

  const toggleInlineExpand = (messageId: string) => {
    setExpandedInlineIds((prev) => {
      const next = new Set(prev)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }

  const openSummaryEditor = () => {
    setSummaryTitleDraft(threadMeta?.title ?? '')
    setSummaryBodyDraft(threadMeta?.summary ?? '')
    setSummaryExpanded(true)
    setActionsOpen(false)
    setEditingSummary(true)
  }

  const submitSummary = async () => {
    await onSaveSummary(summaryTitleDraft, summaryBodyDraft)
    setEditingSummary(false)
  }

  const insertMention = (handle: string) => {
    const prefix = draft.length === 0 || draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '
    onDraftChange(`${draft}${prefix}@${handle} `)
  }

  const replyCount = Math.max(0, messages.length - 1)
  const isSide = mode === 'side'

  return (
    <section
      className={`thread-pane ${isSide ? 'is-side' : 'is-full'}`}
      style={isSide && widthPx ? { width: `${widthPx}px` } : undefined}
      aria-label={threadMeta?.title || t.threadHeading}
    >
      <div className="thread-pane-header">
        <div className="thread-pane-header-left">
          {!isSide && (
            <button
              type="button"
              className="btn ghost thread-pane-icon-btn"
              onClick={onClose}
              title={t.backToChannel}
              aria-label={t.backToChannel}
            >
              <BackIcon />
            </button>
          )}
          <div className="thread-pane-title-wrap">
            <strong className="thread-pane-title">
              {threadMeta?.title || t.threadHeading}
            </strong>
            <span className={`msg-flag ${threadMeta?.status === 'resolved' ? 'resolved' : ''}`}>
              {threadMeta?.status === 'resolved' ? t.threadResolved : t.threadOpen}
            </span>
            {replyCount > 0 && (
              <span className="thread-pane-count">{t.replyCount(replyCount)}</span>
            )}
          </div>
        </div>

        <div className="thread-pane-header-right">
          <div className="zoom-control zoom-control-compact" role="group" aria-label={t.zoomAria}>
            {([1, 2, 3, 4] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                className={`zoom-seg ${zoomLevel === lvl ? 'active' : ''}`}
                aria-pressed={zoomLevel === lvl}
                onClick={() => changeZoom(lvl)}
              >
                {t.zoomLevels[lvl]}
              </button>
            ))}
          </div>

          {!isSide && !isCompactViewport && (
            <div className="thread-pane-inline-actions">
              <button type="button" className="btn ghost" onClick={onConnectAgent}>
                {t.connectToThread}
              </button>
              <button type="button" className="btn ghost" onClick={onAskSummarize}>
                {t.askSummarize}
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={savingThread}
                onClick={() => void onToggleStatus()}
              >
                {threadMeta?.status === 'resolved' ? t.reopenThread : t.resolveThread}
              </button>
            </div>
          )}

          <div className="thread-pane-menu-wrap" ref={actionsMenuRef}>
            <button
              type="button"
              className={`btn ghost thread-pane-icon-btn ${actionsOpen ? 'open' : ''}`}
              onClick={() => setActionsOpen((v) => !v)}
              title={t.threadActions}
              aria-label={t.threadActions}
              aria-haspopup="menu"
              aria-expanded={actionsOpen}
            >
              <MoreIcon />
            </button>
            {actionsOpen && (
              <div className="menu-popup" role="menu">
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setActionsOpen(false)
                    onConnectAgent()
                  }}
                >
                  {t.connectToThread}
                </button>
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setActionsOpen(false)
                    onAskSummarize()
                  }}
                >
                  {t.askSummarize}
                </button>
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={openSummaryEditor}
                >
                  {threadMeta?.summary || threadMeta?.title ? t.editSummary : t.addSummary}
                </button>
                <CopyButton
                  text={() => buildMarkdown(threadId)}
                  t={t}
                  title={t.copyThreadTitle}
                  variant="inline"
                  buttonClass="menu-item"
                  role="menuitem"
                  onCopied={(text) => {
                    onCopied(text)
                    setTimeout(() => setActionsOpen(false), 600)
                  }}
                >
                  {t.copyThread}
                </CopyButton>
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  disabled={exporting}
                  onClick={() => {
                    setActionsOpen(false)
                    onDownload(threadId)
                  }}
                  title={t.exportThreadTitle}
                >
                  <DownloadIcon />
                  <span>{exporting ? t.exporting : t.exportThreadBtn}</span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  disabled={savingThread}
                  onClick={() => {
                    setActionsOpen(false)
                    void onToggleStatus()
                  }}
                >
                  {threadMeta?.status === 'resolved' ? t.reopenThread : t.resolveThread}
                </button>
              </div>
            )}
          </div>

          {canToggleMode && (
            <button
              type="button"
              className="btn ghost thread-pane-icon-btn"
              onClick={onToggleMode}
              title={isSide ? t.expandThreadPane : t.dockThreadPane}
              aria-label={isSide ? t.expandThreadPane : t.dockThreadPane}
            >
              {isSide ? <ExpandIcon /> : <DockPanelIcon />}
            </button>
          )}

          <button
            type="button"
            className="btn ghost thread-pane-icon-btn"
            onClick={onClose}
            title={t.closeThreadPane}
            aria-label={t.closeThreadPane}
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      {/* Collapsible pinned summary card */}
      <div
        className={`thread-summary-card thread-pane-summary ${!threadMeta?.summary && !editingSummary ? 'is-empty' : ''} ${!summaryExpanded && !editingSummary ? 'is-collapsed' : ''}`}
      >
        <div className="thread-summary-card-head">
          <button
            type="button"
            className="thread-summary-toggle"
            onClick={() => setSummaryExpanded((v) => !v)}
            aria-expanded={summaryExpanded}
          >
            <span className="thread-summary-chevron" aria-hidden="true">
              {summaryExpanded ? '▾' : '▸'}
            </span>
            <span className="thread-summary-card-label">
              {t.threadSummaryHeader}
              {threadMeta?.updatedBy && (
                <span className="thread-summary-by"> · {t.updatedBy(threadMeta.updatedBy)}</span>
              )}
            </span>
          </button>
          {!editingSummary && (
            <button
              type="button"
              className="btn ghost thread-summary-edit-btn"
              onClick={openSummaryEditor}
            >
              {threadMeta?.summary || threadMeta?.title ? t.editSummary : t.addSummary}
            </button>
          )}
        </div>

        {editingSummary ? (
          <form
            className="thread-summary-form"
            onSubmit={(e) => {
              e.preventDefault()
              void submitSummary()
            }}
          >
            <input
              value={summaryTitleDraft}
              onChange={(e) => setSummaryTitleDraft(e.target.value)}
              placeholder={t.threadTitlePlaceholder}
              aria-label={t.threadTitleLabel}
            />
            <textarea
              rows={3}
              value={summaryBodyDraft}
              onChange={(e) => setSummaryBodyDraft(e.target.value)}
              placeholder={t.threadSummaryPlaceholder}
              aria-label={t.threadSummaryLabel}
            />
            <div className="thread-summary-form-actions">
              <button type="submit" className="btn primary" disabled={savingThread}>
                {t.saveChanges}
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setEditingSummary(false)}
              >
                {t.cancel}
              </button>
            </div>
          </form>
        ) : threadMeta?.summary ? (
          <div
            className="thread-summary-body message-body"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(threadMeta.summary) }}
          />
        ) : (
          <div className="thread-summary-empty">{t.threadSummaryEmpty}</div>
        )}
      </div>

      {/* Dedicated Thread Feed with independent Semantic Zoom */}
      <div className={`feed thread-pane-feed zoom-feed-${zoomLevel}`} ref={feedRef}>
        <SemanticFeed
          key={`thread-pane:${channelId}:${threadId}`}
          ref={semanticRef}
          feedRef={feedRef}
          zoomLevel={zoomLevel}
          activeThreadId={threadId}
          compact={isSide}
          viewerId={viewerId}
          visibleMessages={messages}
          groupedThreads={[]}
          threadMetaById={threadMetaById}
          actorById={actorById}
          actors={actors}
          expandedInlineIds={expandedInlineIds}
          highlightedMessageId={highlightedMessageId}
          exporting={exporting}
          locale={locale}
          t={t}
          onZoomLevelChange={setZoomLevel}
          onToggleInlineExpand={toggleInlineExpand}
          onZoomToMessage={(msgId) => changeZoom(4, { anchorId: msgId, flash: true })}
          onOpenThread={() => {}}
          onInspectActor={onInspectActor}
          buildMarkdown={buildMarkdown}
          onDownload={onDownload}
          onCopied={onCopied}
        />
      </div>

      <SelectionQuotePopover
        feedRef={feedRef}
        disabled={isReadOnlyDm}
        sending={sending}
        t={t}
        onSaveQuote={onAddQuote}
        onSendQuoteNow={(q) => onSend(q)}
      />

      {/* Dedicated Thread Composer (ALWAYS posts inside this thread!) */}
      <div className="composer-wrap thread-pane-composer">
        {threadActivities.length > 0 && (
          <div className="activity-bar" role="status" aria-live="polite">
            {threadActivities.map((actor) => {
              const act = actor.activity!
              const handle = handleOfInThread(actor)
              return (
                <div key={actor.id} className={`activity-row ${act.state}`}>
                  <button
                    type="button"
                    className="activity-row-main"
                    onClick={() => onInspectActor(actor.id)}
                    title={t.clickToInspect}
                  >
                    <span className={`presence-dot ${act.state}`} />
                    <ProviderIcon
                      provider={actor.provider}
                      size={13}
                      label={t.providerLabels[actor.provider]}
                    />
                    <span className="activity-handle">@{handle}</span>
                    <span className="activity-state">
                      {act.state === 'working' ? t.workingStatus : t.wakingStatus}
                    </span>
                    <span className="activity-elapsed">
                      ({formatElapsed(act.startedAt, activityNow)})
                    </span>
                    {act.detail && (
                      <>
                        <span className="activity-sep">·</span>
                        <span className="activity-detail">{act.detail}</span>
                      </>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {isReadOnlyDm ? (
          <div className="readonly-note">{t.dmReadOnly}</div>
        ) : (
          <>
            <QuoteTray
              quotes={pendingQuotes}
              t={t}
              onUpdateComment={onUpdateQuoteComment}
              onRemoveQuote={onRemoveQuote}
            />
            <div className="mention-bar">
              <span>{t.mentionInThread}</span>
              <button type="button" className="chip" onClick={() => insertMention('all')}>
                @all
              </button>
              {(() => {
                const usedHandles = new Set<string>()
                const items: {
                  id: string
                  token: string
                  presence: Actor['presence']
                  hasWatch: boolean
                }[] = []
                for (const a of threadActors) {
                  if (a.id === viewerId) continue
                  const h = a.threads.find((m) => m.threadId === threadId)?.handle ?? a.handle
                  usedHandles.add(h)
                  items.push({
                    id: a.id,
                    token: h,
                    presence: a.presence,
                    hasWatch: a.presence === 'listening' || a.listeningOn.length > 0,
                  })
                }
                for (const a of channelActors) {
                  if (a.id === viewerId || items.some((x) => x.id === a.id)) continue
                  const h = handleOfInChannel(a)
                  const token = usedHandles.has(h) ? a.id : h
                  items.push({
                    id: a.id,
                    token,
                    presence: a.presence,
                    hasWatch: a.presence === 'listening' || a.listeningOn.length > 0,
                  })
                }
                return items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="chip"
                    onClick={() => insertMention(item.token)}
                  >
                    @{item.token}
                    {item.presence === 'working' || item.presence === 'waking' ? (
                      <span className={`chip-dot presence-dot ${item.presence}`} />
                    ) : item.hasWatch ? (
                      ' ●'
                    ) : (
                      ''
                    )}
                  </button>
                ))
              })()}
            </div>
            <Composer
              value={draft}
              onChange={onDraftChange}
              onSend={() => void onSend()}
              sending={sending}
              canSendEmpty={pendingQuotes.length > 0}
              autoFocusKey={focusComposerKey}
              candidates={mentionCandidates}
              knownHandles={knownMentionHandles}
              t={t}
              placeholder={
                isCompactViewport || isSide
                  ? t.threadPlaceholderShort
                  : t.threadPlaceholderComposer
              }
            />
          </>
        )}
      </div>
    </section>
  )
}
