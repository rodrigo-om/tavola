import { Fragment, useMemo } from 'react'
import {
  analyzeBody,
  groupMessagesIntoBeats,
  localDayKey,
  mentionsViewer,
  resolveGist,
  resolveTldr,
} from '../../shared/zoom.ts'
import type { ThreadGroup } from '../../shared/threads.ts'
import type { Actor, Message, ThreadMeta, ZoomLevel } from '../../shared/types.ts'
import type { Locale, Messages } from './i18n.ts'
import { renderMarkdown } from './markdown.ts'
import { ProviderIcon } from './ProviderIcon.tsx'

type SemanticFeedProps = {
  zoomLevel: Exclude<ZoomLevel, 4>
  activeThreadId: string | null
  viewerId: string
  visibleMessages: readonly Message[]
  groupedThreads: readonly ThreadGroup[]
  threadMetaById: ReadonlyMap<string, ThreadMeta>
  actorById: ReadonlyMap<string, Actor>
  expandedInlineIds: ReadonlySet<string>
  highlightedMessageId: string | null
  locale: Locale
  t: Messages
  onToggleInlineExpand: (messageId: string) => void
  onZoomToMessage: (messageId: string, threadRootId?: string) => void
  onOpenThread: (threadId: string) => void
  onInspectActor: (actorId: string) => void
}

const formatShortTime = (ts: number, locale: Locale) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })

const formatDayHeading = (ts: number, locale: Locale, t: Messages): string => {
  const key = localDayKey(ts)
  const now = Date.now()
  if (key === localDayKey(now)) return t.zoomToday
  if (key === localDayKey(now - 86_400_000)) return t.zoomYesterday
  const d = new Date(ts)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleDateString(
    locale,
    sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' },
  )
}

const hasExtraDetail = (msg: Message, tldr: string, codeBlockCount: number): boolean =>
  codeBlockCount > 0 || msg.body.trim().length > tldr.length + 28 || msg.body.includes('\n\n')

export const SemanticFeed = ({
  zoomLevel,
  activeThreadId,
  viewerId,
  visibleMessages,
  groupedThreads,
  threadMetaById,
  actorById,
  expandedInlineIds,
  highlightedMessageId,
  locale,
  t,
  onToggleInlineExpand,
  onZoomToMessage,
  onOpenThread,
  onInspectActor,
}: SemanticFeedProps) => {
  const threadBeats = useMemo(
    () => (activeThreadId && zoomLevel === 1 ? groupMessagesIntoBeats(visibleMessages) : []),
    [activeThreadId, zoomLevel, visibleMessages],
  )

  // Level 1 in channel view: interleave threads and time-grouped (>1h / day) standalone beats.
  type MapEntry =
    | { kind: 'thread'; dayKey: string; ts: number; group: ThreadGroup; meta: ThreadMeta | undefined }
    | { kind: 'beat'; dayKey: string; ts: number; beat: ReturnType<typeof groupMessagesIntoBeats>[number] }

  const channelMapEntries = useMemo<MapEntry[]>(() => {
    if (activeThreadId || zoomLevel !== 1) return []
    const entries: MapEntry[] = []
    let standaloneBuf: Message[] = []
    const flushStandalone = () => {
      if (standaloneBuf.length === 0) return
      for (const beat of groupMessagesIntoBeats(standaloneBuf)) {
        entries.push({ kind: 'beat', dayKey: beat.dayKey, ts: beat.startedAt, beat })
      }
      standaloneBuf = []
    }
    for (const group of groupedThreads) {
      const meta = threadMetaById.get(group.root.id)
      if (group.replies.length > 0 || meta) {
        flushStandalone()
        const last = group.replies[group.replies.length - 1] ?? group.root
        entries.push({
          kind: 'thread',
          dayKey: localDayKey(last.createdAt),
          ts: last.createdAt,
          group,
          meta,
        })
      } else {
        standaloneBuf.push(group.root)
      }
    }
    flushStandalone()
    return entries
  }, [activeThreadId, zoomLevel, groupedThreads, threadMetaById])

  // ── LEVEL 1: MAP B (Day Separators + Opening -> Summary/Latest) ────────────
  if (zoomLevel === 1) {
    if (activeThreadId) {
      let lastDay = ''
      return (
        <div className="zoom-stage zoom-level-1">
          {threadBeats.map((beat) => {
            const showDay = beat.dayKey !== lastDay
            lastDay = beat.dayKey
            const ids = beat.messages.map((m) => m.id).join(',')
            const youCount = beat.messages.filter((m) => mentionsViewer(m, viewerId)).length
            const paused = beat.lastMessage.loopSuppressed
            const hasOutcome = beat.messages.length > 1

            return (
              <Fragment key={beat.id}>
                {showDay && (
                  <div className="zoom-day-sep">{formatDayHeading(beat.startedAt, locale, t)}</div>
                )}
                <section
                  className="zoom-map-card"
                  data-zoom-anchor={beat.anchorMessageId}
                  data-zoom-ids={ids}
                >
                  <div
                    className="zoom-map-head"
                    onClick={() => onZoomToMessage(beat.anchorMessageId)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onZoomToMessage(beat.anchorMessageId)
                      }
                    }}
                  >
                    <div className="zoom-map-head-left">
                      <ProviderIcon
                        provider={beat.leadMessage.authorProvider}
                        size={14}
                        label={t.providerLabels[beat.leadMessage.authorProvider]}
                      />
                      <strong className="zoom-map-title">{beat.leadGist}</strong>
                    </div>
                    <div className="zoom-map-meta">
                      {paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                      {youCount > 0 && (
                        <span className="zoom-you-badge">{t.zoomYouCount(youCount)}</span>
                      )}
                      <span className="zoom-map-providers">
                        {beat.participants.slice(0, 4).map((p) => (
                          <ProviderIcon
                            key={`${p.provider}:${p.handle}`}
                            provider={p.provider}
                            size={12}
                            label={t.providerLabels[p.provider]}
                          />
                        ))}
                      </span>
                      <span className="zoom-map-count">{t.zoomMsgsCount(beat.messages.length)}</span>
                      <span className="zoom-map-time">{formatShortTime(beat.endedAt, locale)}</span>
                    </div>
                  </div>
                  {hasOutcome && (
                    <button
                      type="button"
                      className="zoom-map-outcome"
                      data-zoom-anchor={beat.lastMessage.id}
                      onClick={() => onZoomToMessage(beat.lastMessage.id)}
                    >
                      <span className="zoom-map-outcome-label">{t.zoomLatestLabel}</span>
                      <ProviderIcon
                        provider={beat.lastMessage.authorProvider}
                        size={12}
                        label={t.providerLabels[beat.lastMessage.authorProvider]}
                      />
                      <span className="zoom-map-outcome-author">@{beat.lastMessage.authorHandle}:</span>
                      <span className="zoom-map-outcome-text">{beat.lastGist}</span>
                    </button>
                  )}
                </section>
              </Fragment>
            )
          })}
        </div>
      )
    }

    let lastDay = ''
    return (
      <div className="zoom-stage zoom-level-1">
        {channelMapEntries.map((entry) => {
          const showDay = entry.dayKey !== lastDay
          lastDay = entry.dayKey

          if (entry.kind === 'thread') {
            const { group, meta } = entry
            const allMsgs = [group.root, ...group.replies]
            const ids = allMsgs.map((m) => m.id).join(',')
            const title = meta?.title || resolveGist(group.root.body, group.root.gist, group.root.tldr)
            const seen = new Set<string>()
            const providers: Message['authorProvider'][] = []
            let youCount = 0
            for (const m of allMsgs) {
              if (!seen.has(m.authorProvider)) {
                seen.add(m.authorProvider)
                providers.push(m.authorProvider)
              }
              if (mentionsViewer(m, viewerId)) youCount += 1
            }
            const lastMsg = allMsgs[allMsgs.length - 1]!
            const paused = lastMsg.loopSuppressed

            return (
              <Fragment key={group.root.id}>
                {showDay && <div className="zoom-day-sep">{formatDayHeading(entry.ts, locale, t)}</div>}
                <section
                  className={`zoom-map-card is-thread ${meta?.status === 'resolved' ? 'is-resolved' : ''}`}
                  data-zoom-anchor={group.root.id}
                  data-zoom-ids={ids}
                >
                  <div
                    className="zoom-map-head"
                    onClick={() => onOpenThread(group.root.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onOpenThread(group.root.id)
                      }
                    }}
                  >
                    <div className="zoom-map-head-left">
                      <span className="zoom-thread-tag">{t.zoomThreadTag}</span>
                      <strong className="zoom-map-title">{title}</strong>
                      {meta?.status === 'resolved' && (
                        <span className="msg-flag resolved">{t.threadResolved}</span>
                      )}
                    </div>
                    <div className="zoom-map-meta">
                      {paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                      {youCount > 0 && (
                        <span className="zoom-you-badge">{t.zoomYouCount(youCount)}</span>
                      )}
                      <span className="zoom-map-providers">
                        {providers.slice(0, 4).map((p) => (
                          <ProviderIcon key={p} provider={p} size={12} label={t.providerLabels[p]} />
                        ))}
                      </span>
                      <span className="zoom-map-count">{t.zoomMsgsCount(allMsgs.length)}</span>
                      <span className="zoom-map-time">{formatShortTime(lastMsg.createdAt, locale)}</span>
                    </div>
                  </div>
                  {meta?.summary ? (
                    <button
                      type="button"
                      className="zoom-map-outcome"
                      onClick={() => onOpenThread(group.root.id)}
                    >
                      <span className="zoom-map-outcome-label">{t.zoomSummaryLabel}</span>
                      <span className="zoom-map-outcome-text">
                        {resolveTldr(meta.summary, undefined, 240)}
                      </span>
                    </button>
                  ) : allMsgs.length > 1 ? (
                    <button
                      type="button"
                      className="zoom-map-outcome"
                      data-zoom-anchor={lastMsg.id}
                      onClick={() => onZoomToMessage(lastMsg.id, group.root.id)}
                    >
                      <span className="zoom-map-outcome-label">{t.zoomLatestLabel}</span>
                      <ProviderIcon
                        provider={lastMsg.authorProvider}
                        size={12}
                        label={t.providerLabels[lastMsg.authorProvider]}
                      />
                      <span className="zoom-map-outcome-author">@{lastMsg.authorHandle}:</span>
                      <span className="zoom-map-outcome-text">
                        {resolveGist(lastMsg.body, lastMsg.gist, lastMsg.tldr)}
                      </span>
                    </button>
                  ) : null}
                </section>
              </Fragment>
            )
          }

          const { beat } = entry
          const ids = beat.messages.map((m) => m.id).join(',')
          const youCount = beat.messages.filter((m) => mentionsViewer(m, viewerId)).length
          const paused = beat.lastMessage.loopSuppressed
          const hasOutcome = beat.messages.length > 1

          return (
            <Fragment key={beat.id}>
              {showDay && <div className="zoom-day-sep">{formatDayHeading(entry.ts, locale, t)}</div>}
              <section
                className="zoom-map-card"
                data-zoom-anchor={beat.anchorMessageId}
                data-zoom-ids={ids}
              >
                <div
                  className="zoom-map-head"
                  onClick={() => onZoomToMessage(beat.anchorMessageId)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onZoomToMessage(beat.anchorMessageId)
                    }
                  }}
                >
                  <div className="zoom-map-head-left">
                    <ProviderIcon
                      provider={beat.leadMessage.authorProvider}
                      size={14}
                      label={t.providerLabels[beat.leadMessage.authorProvider]}
                    />
                    <strong className="zoom-map-title">{beat.leadGist}</strong>
                  </div>
                  <div className="zoom-map-meta">
                    {paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                    {youCount > 0 && (
                      <span className="zoom-you-badge">{t.zoomYouCount(youCount)}</span>
                    )}
                    <span className="zoom-map-providers">
                      {beat.participants.slice(0, 4).map((p) => (
                        <ProviderIcon
                          key={`${p.provider}:${p.handle}`}
                          provider={p.provider}
                          size={12}
                          label={t.providerLabels[p.provider]}
                        />
                      ))}
                    </span>
                    <span className="zoom-map-count">{t.zoomMsgsCount(beat.messages.length)}</span>
                    <span className="zoom-map-time">{formatShortTime(beat.endedAt, locale)}</span>
                  </div>
                </div>
                {hasOutcome && (
                  <button
                    type="button"
                    className="zoom-map-outcome"
                    data-zoom-anchor={beat.lastMessage.id}
                    onClick={() => onZoomToMessage(beat.lastMessage.id)}
                  >
                    <span className="zoom-map-outcome-label">{t.zoomLatestLabel}</span>
                    <ProviderIcon
                      provider={beat.lastMessage.authorProvider}
                      size={12}
                      label={t.providerLabels[beat.lastMessage.authorProvider]}
                    />
                    <span className="zoom-map-outcome-author">@{beat.lastMessage.authorHandle}:</span>
                    <span className="zoom-map-outcome-text">{beat.lastGist}</span>
                  </button>
                )}
              </section>
            </Fragment>
          )
        })}
      </div>
    )
  }

  // ── LEVEL 2: SCAN C (Centered Condensed Chat Bubbles) ──────────────────────
  const renderScanRow = (msg: Message, threadRootId?: string) => {
    const gist = resolveGist(msg.body, msg.gist, msg.tldr)
    const stats = analyzeBody(msg.body)
    const isHuman = msg.authorKind === 'human' || msg.authorActorId === viewerId
    const isYouMentioned = mentionsViewer(msg, viewerId)
    const isExpanded = expandedInlineIds.has(msg.id)
    const isHighlighted = highlightedMessageId === msg.id

    return (
      <div
        key={msg.id}
        className={`zoom-scan-item ${isHuman ? 'is-human' : ''}`}
      >
        <div className="zoom-scan-row">
          <button
            type="button"
            className={`zoom-scan-bubble ${isHuman ? 'is-human' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
            data-zoom-anchor={msg.id}
            onClick={() => onZoomToMessage(msg.id, threadRootId)}
            title={`${t.zoomJumpHere} · #${msg.seq} · ${formatShortTime(msg.createdAt, locale)}`}
          >
            <span className="zoom-morph-content zoom-scan-bubble-inner">
              {!isHuman && (
                <>
                  <ProviderIcon
                    provider={msg.authorProvider}
                    size={13}
                    label={t.providerLabels[msg.authorProvider]}
                  />
                  <span className="zoom-scan-handle">{msg.authorHandle}</span>
                </>
              )}
              <span className="zoom-scan-gist">{gist}</span>
            </span>
          </button>

          <span className="zoom-scan-side">
            {isYouMentioned && <span className="zoom-you-badge">{t.zoomYouBadge}</span>}
            {msg.loopSuppressed && <span className="msg-flag warn">{t.awaitingHuman}</span>}
            {stats.codeBlockCount > 0 && (
              <span className="zoom-mini-badge">{t.zoomCodeBlocks(stats.codeBlockCount)}</span>
            )}
            <button
              type="button"
              className="btn ghost zoom-peek-btn"
              onClick={() => onToggleInlineExpand(msg.id)}
              aria-label={isExpanded ? t.zoomCollapseInline : t.zoomExpandInline}
              title={isExpanded ? t.zoomCollapseInline : t.zoomExpandInline}
            >
              {isExpanded ? '▴' : '▾'}
            </button>
          </span>
        </div>

        {isExpanded && (
          <div
            className="zoom-inline-expanded"
            data-quote-id={msg.id}
            data-quote-seq={msg.seq}
            data-quote-author={msg.authorHandle}
            data-quote-actor-id={msg.authorActorId}
          >
            <div className="zoom-inline-meta">
              <span>@{msg.authorHandle}</span>
              <span>#{msg.seq} · {formatShortTime(msg.createdAt, locale)}</span>
            </div>
            <div
              className="message-body"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.body) }}
            />
          </div>
        )}
      </div>
    )
  }

  if (zoomLevel === 2) {
    if (activeThreadId) {
      let lastDay = ''
      return (
        <div className="zoom-stage zoom-level-2">
          <div className="zoom-scan-column">
            {visibleMessages.map((msg) => {
              const dk = localDayKey(msg.createdAt)
              const showDay = dk !== lastDay
              lastDay = dk
              return (
                <Fragment key={msg.id}>
                  {showDay && (
                    <div className="zoom-day-sep">{formatDayHeading(msg.createdAt, locale, t)}</div>
                  )}
                  {renderScanRow(msg)}
                </Fragment>
              )
            })}
          </div>
        </div>
      )
    }

    let lastDay = ''
    return (
      <div className="zoom-stage zoom-level-2">
        <div className="zoom-scan-column">
          {groupedThreads.map(({ root, replies }) => {
            const meta = threadMetaById.get(root.id)
            const last = replies[replies.length - 1] ?? root
            const dk = localDayKey(last.createdAt)
            const showDay = dk !== lastDay
            lastDay = dk

            if (replies.length === 0 && !meta) {
              return (
                <Fragment key={root.id}>
                  {showDay && (
                    <div className="zoom-day-sep">{formatDayHeading(root.createdAt, locale, t)}</div>
                  )}
                  {renderScanRow(root)}
                </Fragment>
              )
            }
            const heading = meta?.title || resolveGist(root.body, root.gist, root.tldr)
            return (
              <Fragment key={root.id}>
                {showDay && (
                  <div className="zoom-day-sep">{formatDayHeading(last.createdAt, locale, t)}</div>
                )}
                <section className="zoom-scan-section">
                  <div className="zoom-scan-section-head">
                    <button
                      type="button"
                      className="zoom-scan-section-title"
                      onClick={() => onOpenThread(root.id)}
                    >
                      {heading}
                    </button>
                    <span className="zoom-scan-section-time">
                      {t.zoomMsgsCount(replies.length + 1)} · {formatShortTime(last.createdAt, locale)}
                    </span>
                  </div>
                  {renderScanRow(root, root.id)}
                  {replies.map((reply) => renderScanRow(reply, root.id))}
                </section>
              </Fragment>
            )
          })}
        </div>
      </div>
    )
  }

  // ── LEVEL 3: TL;DR (~240-CHAR HIGH-SIGNAL SUMMARIES) ───────────────────────
  const renderTldrCard = (msg: Message, threadRootId?: string, isReply = false) => {
    const tldr = resolveTldr(msg.body, msg.tldr)
    const stats = analyzeBody(msg.body)
    const isHuman = msg.authorKind === 'human' || msg.authorActorId === viewerId
    const isYouMentioned = mentionsViewer(msg, viewerId)
    const expandable = hasExtraDetail(msg, tldr, stats.codeBlockCount)
    const isExpanded = expandedInlineIds.has(msg.id)
    const authorActor = actorById.get(msg.authorActorId)
    const isHighlighted = highlightedMessageId === msg.id

    return (
      <article
        key={msg.id}
        className={`message zoom-tldr-card ${isReply ? 'reply' : ''} ${isHuman ? 'is-human' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
        data-zoom-anchor={msg.id}
        data-quote-id={msg.id}
        data-quote-seq={msg.seq}
        data-quote-author={msg.authorHandle}
        data-quote-actor-id={msg.authorActorId}
      >
        <div className="zoom-morph-content">
          <div className="message-meta">
            <div className="message-author">
              <ProviderIcon
                provider={msg.authorProvider}
                size={14}
                label={t.providerLabels[msg.authorProvider]}
              />
              <button
                type="button"
                className="author-btn"
                onClick={() => authorActor && onInspectActor(authorActor.id)}
              >
                @{msg.authorHandle}
              </button>
              <span className="message-time">
                #{msg.seq} · {formatShortTime(msg.createdAt, locale)}
              </span>
              {isYouMentioned && <span className="zoom-you-badge">{t.zoomYouBadge}</span>}
              {msg.loopSuppressed && <span className="msg-flag warn">{t.awaitingHuman}</span>}
              {!msg.notify && <span className="msg-flag">{t.silent}</span>}
            </div>
            <div className="zoom-tldr-actions">
              {expandable && (
                <button
                  type="button"
                  className="btn ghost zoom-card-btn"
                  onClick={() => onToggleInlineExpand(msg.id)}
                >
                  {isExpanded ? t.zoomCollapseInline : t.zoomExpandInline}
                </button>
              )}
              <button
                type="button"
                className="btn ghost zoom-card-btn"
                onClick={() => onZoomToMessage(msg.id, threadRootId)}
                title={t.zoomJumpHere}
              >
                ↗
              </button>
            </div>
          </div>

          {isExpanded ? (
            <div
              className="message-body"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.body) }}
            />
          ) : (
            <>
              <div
                className="zoom-tldr-body message-body"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(tldr) }}
              />
              {expandable && (
                <div className="zoom-tldr-foot">
                  {stats.codeBlockCount > 0 && (
                    <span className="zoom-mini-badge">{t.zoomCodeBlocks(stats.codeBlockCount)}</span>
                  )}
                  {stats.lineCount > 4 && (
                    <span className="zoom-mini-badge">{t.zoomLines(stats.lineCount)}</span>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </article>
    )
  }

  if (activeThreadId) {
    return (
      <div className="zoom-stage zoom-level-3">
        {visibleMessages.map((msg) => renderTldrCard(msg))}
      </div>
    )
  }

  return (
    <div className="zoom-stage zoom-level-3">
      {groupedThreads.map(({ root, replies }) => {
        const meta = threadMetaById.get(root.id)
        if (replies.length === 0 && !meta) {
          return renderTldrCard(root)
        }
        return (
          <div key={root.id} className="thread-group zoom-tldr-thread">
            {meta?.title && (
              <div className="zoom-scan-section-head">
                <button
                  type="button"
                  className="zoom-scan-section-title"
                  onClick={() => onOpenThread(root.id)}
                >
                  {meta.title}
                </button>
                <span className={`msg-flag ${meta.status === 'resolved' ? 'resolved' : ''}`}>
                  {meta.status === 'resolved' ? t.threadResolved : t.threadOpen}
                </span>
              </div>
            )}
            {renderTldrCard(root, root.id, false)}
            {replies.length > 0 && (
              <div className="thread-expanded">
                <div className="thread-rail" aria-hidden="true">
                  <span className="thread-rail-line" />
                </div>
                <div className="thread-replies">
                  {replies.map((reply) => renderTldrCard(reply, root.id, true))}
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
