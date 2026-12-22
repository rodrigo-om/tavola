import { useMemo } from 'react'
import { analyzeBody, groupMessagesIntoBeats, resolveGist, resolveTldr } from '../../shared/zoom.ts'
import type { ThreadGroup } from '../../shared/threads.ts'
import type { Actor, Message, ThreadMeta, ZoomLevel } from '../../shared/types.ts'
import type { Locale, Messages } from './i18n.ts'
import { renderMarkdown } from './markdown.ts'
import { ProviderIcon } from './ProviderIcon.tsx'

type SemanticFeedProps = {
  zoomLevel: Exclude<ZoomLevel, 4>
  activeThreadId: string | null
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

const hasExtraDetail = (msg: Message, tldr: string, codeBlockCount: number): boolean =>
  codeBlockCount > 0 || msg.body.trim().length > tldr.length + 28 || msg.body.includes('\n\n')

export const SemanticFeed = ({
  zoomLevel,
  activeThreadId,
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

  // Level 1 in channel view: interleave actual threads and beats of consecutive standalone messages.
  const channelMapItems = useMemo(() => {
    if (activeThreadId || zoomLevel !== 1) return []
    const items: (
      | { kind: 'thread'; group: ThreadGroup; meta: ThreadMeta | undefined }
      | { kind: 'beats'; beats: ReturnType<typeof groupMessagesIntoBeats> }
    )[] = []
    let standaloneBuf: Message[] = []
    const flushStandalone = () => {
      if (standaloneBuf.length === 0) return
      items.push({ kind: 'beats', beats: groupMessagesIntoBeats(standaloneBuf) })
      standaloneBuf = []
    }
    for (const group of groupedThreads) {
      const meta = threadMetaById.get(group.root.id)
      if (group.replies.length > 0 || meta) {
        flushStandalone()
        items.push({ kind: 'thread', group, meta })
      } else {
        standaloneBuf.push(group.root)
      }
    }
    flushStandalone()
    return items
  }, [activeThreadId, zoomLevel, groupedThreads, threadMetaById])

  // ── LEVEL 1: MAP / TOPICS ──────────────────────────────────────────────────
  if (zoomLevel === 1) {
    if (activeThreadId) {
      return (
        <div className="zoom-stage zoom-level-1">
          {threadBeats.map((beat) => {
            const ids = beat.messages.map((m) => m.id).join(',')
            const isHumanLead = beat.leadMessage.authorKind === 'human'
            return (
              <section
                key={beat.id}
                className={`zoom-map-card ${isHumanLead ? 'has-human-lead' : ''}`}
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
                    <span className="zoom-map-providers">
                      {beat.participants.slice(0, 4).map((p) => (
                        <ProviderIcon
                          key={`${p.provider}:${p.handle}`}
                          provider={p.provider}
                          size={13}
                          label={t.providerLabels[p.provider]}
                        />
                      ))}
                    </span>
                    <strong className="zoom-map-title">
                      @{beat.leadMessage.authorHandle}: {beat.highlights[0]?.gist}
                    </strong>
                  </div>
                  <div className="zoom-map-meta">
                    {beat.questionCount > 0 && (
                      <span className="zoom-pill-question" title={t.zoomQuestionsCount(beat.questionCount)}>
                        ? {beat.questionCount}
                      </span>
                    )}
                    <span className="zoom-map-count">{t.zoomMsgsCount(beat.messages.length)}</span>
                    <span className="zoom-map-time">{formatShortTime(beat.endedAt, locale)}</span>
                  </div>
                </div>
                {beat.highlights.length > 1 && (
                  <div className="zoom-map-rows">
                    {beat.highlights.slice(1).map((h) => (
                      <button
                        key={h.messageId}
                        type="button"
                        className="zoom-map-row"
                        data-zoom-anchor={h.messageId}
                        onClick={() => onZoomToMessage(h.messageId)}
                      >
                        <ProviderIcon
                          provider={h.authorProvider}
                          size={12}
                          label={t.providerLabels[h.authorProvider]}
                        />
                        <span className="zoom-map-row-author">@{h.authorHandle}</span>
                        <span className="zoom-map-row-gist">{h.gist}</span>
                        {h.hasQuestion && <span className="zoom-q-dot">?</span>}
                      </button>
                    ))}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )
    }

    return (
      <div className="zoom-stage zoom-level-1">
        {channelMapItems.map((item, idx) => {
          if (item.kind === 'thread') {
            const { group, meta } = item
            const allMsgs = [group.root, ...group.replies]
            const ids = allMsgs.map((m) => m.id).join(',')
            const title = meta?.title || resolveGist(group.root.body, group.root.gist, group.root.tldr)
            const seen = new Set<string>()
            const providers: Message['authorProvider'][] = []
            let questionCount = 0
            for (const m of allMsgs) {
              if (!seen.has(m.authorProvider)) {
                seen.add(m.authorProvider)
                providers.push(m.authorProvider)
              }
              if (analyzeBody(m.body).hasQuestion || m.tldr.includes('?')) questionCount += 1
            }
            const keyReplies = group.replies.slice(-3)
            const lastMsg = allMsgs[allMsgs.length - 1]!

            return (
              <section
                key={group.root.id}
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
                    <span className="zoom-map-providers">
                      {providers.slice(0, 4).map((p) => (
                        <ProviderIcon key={p} provider={p} size={13} label={t.providerLabels[p]} />
                      ))}
                    </span>
                    <strong className="zoom-map-title">{title}</strong>
                    {meta?.status && (
                      <span className={`msg-flag ${meta.status === 'resolved' ? 'resolved' : ''}`}>
                        {meta.status === 'resolved' ? t.threadResolved : t.threadOpen}
                      </span>
                    )}
                  </div>
                  <div className="zoom-map-meta">
                    {questionCount > 0 && (
                      <span className="zoom-pill-question" title={t.zoomQuestionsCount(questionCount)}>
                        ? {questionCount}
                      </span>
                    )}
                    <span className="zoom-map-count">{t.zoomMsgsCount(allMsgs.length)}</span>
                    <span className="zoom-map-time">{formatShortTime(lastMsg.createdAt, locale)}</span>
                  </div>
                </div>
                {meta?.summary ? (
                  <div
                    className="zoom-map-summary"
                    onClick={() => onOpenThread(group.root.id)}
                  >
                    {resolveTldr(meta.summary, undefined, 220)}
                  </div>
                ) : null}
                {keyReplies.length > 0 && (
                  <div className="zoom-map-rows">
                    {keyReplies.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className="zoom-map-row"
                        data-zoom-anchor={m.id}
                        onClick={() => onZoomToMessage(m.id, group.root.id)}
                      >
                        <ProviderIcon
                          provider={m.authorProvider}
                          size={12}
                          label={t.providerLabels[m.authorProvider]}
                        />
                        <span className="zoom-map-row-author">@{m.authorHandle}</span>
                        <span className="zoom-map-row-gist">{resolveGist(m.body, m.gist, m.tldr)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            )
          }

          return (
            <div key={`beats-${idx}`} className="zoom-map-beats-group">
              {item.beats.map((beat) => {
                const ids = beat.messages.map((m) => m.id).join(',')
                return (
                  <section
                    key={beat.id}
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
                        <span className="zoom-map-providers">
                          {beat.participants.slice(0, 4).map((p) => (
                            <ProviderIcon
                              key={`${p.provider}:${p.handle}`}
                              provider={p.provider}
                              size={13}
                              label={t.providerLabels[p.provider]}
                            />
                          ))}
                        </span>
                        <strong className="zoom-map-title">{beat.highlights[0]?.gist}</strong>
                      </div>
                      <div className="zoom-map-meta">
                        {beat.questionCount > 0 && (
                          <span className="zoom-pill-question">? {beat.questionCount}</span>
                        )}
                        <span className="zoom-map-count">{t.zoomMsgsCount(beat.messages.length)}</span>
                        <span className="zoom-map-time">{formatShortTime(beat.endedAt, locale)}</span>
                      </div>
                    </div>
                    {beat.highlights.length > 1 && (
                      <div className="zoom-map-rows">
                        {beat.highlights.slice(1).map((h) => (
                          <button
                            key={h.messageId}
                            type="button"
                            className="zoom-map-row"
                            data-zoom-anchor={h.messageId}
                            onClick={() => onZoomToMessage(h.messageId)}
                          >
                            <ProviderIcon
                              provider={h.authorProvider}
                              size={12}
                              label={t.providerLabels[h.authorProvider]}
                            />
                            <span className="zoom-map-row-author">@{h.authorHandle}</span>
                            <span className="zoom-map-row-gist">{h.gist}</span>
                            {h.hasQuestion && <span className="zoom-q-dot">?</span>}
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                )
              })}
            </div>
          )
        })}
      </div>
    )
  }

  // ── LEVEL 2: SCAN / ULTRA-SHORT GIST PILLS ─────────────────────────────────
  const renderScanRow = (msg: Message, threadRootId?: string) => {
    const gist = resolveGist(msg.body, msg.gist, msg.tldr)
    const stats = analyzeBody(msg.body)
    const hasQ = stats.hasQuestion || msg.tldr.includes('?')
    const isHuman = msg.authorKind === 'human'
    const isExpanded = expandedInlineIds.has(msg.id)
    const isHighlighted = highlightedMessageId === msg.id

    return (
      <div
        key={msg.id}
        className={`zoom-scan-item ${isHuman ? 'is-human' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
        data-zoom-anchor={msg.id}
      >
        <div className="zoom-scan-pill-wrap">
          <button
            type="button"
            className={`zoom-scan-pill ${isHuman ? 'is-human' : ''}`}
            onClick={() => onZoomToMessage(msg.id, threadRootId)}
            title={t.zoomJumpHere}
          >
            <ProviderIcon
              provider={msg.authorProvider}
              size={13}
              label={t.providerLabels[msg.authorProvider]}
            />
            <span className="zoom-scan-handle">@{msg.authorHandle}</span>
            <span className="zoom-scan-gist">{gist}</span>
            {hasQ && <span className="zoom-q-dot" title={t.zoomQuestionBadge}>?</span>}
            {stats.codeBlockCount > 0 && (
              <span className="zoom-mini-badge">{t.zoomCodeBlocks(stats.codeBlockCount)}</span>
            )}
            <span className="zoom-scan-time">
              #{msg.seq} · {formatShortTime(msg.createdAt, locale)}
            </span>
          </button>
          <button
            type="button"
            className="btn ghost zoom-peek-btn"
            onClick={() => onToggleInlineExpand(msg.id)}
            aria-label={isExpanded ? t.zoomCollapseInline : t.zoomExpandInline}
            title={isExpanded ? t.zoomCollapseInline : t.zoomExpandInline}
          >
            {isExpanded ? '▴' : '▾'}
          </button>
        </div>
        {isExpanded && (
          <div className="zoom-inline-expanded">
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
      return (
        <div className="zoom-stage zoom-level-2">
          {visibleMessages.map((msg) => renderScanRow(msg))}
        </div>
      )
    }

    return (
      <div className="zoom-stage zoom-level-2">
        {groupedThreads.map(({ root, replies }) => {
          const meta = threadMetaById.get(root.id)
          if (replies.length === 0 && !meta) {
            return renderScanRow(root)
          }
          const last = replies[replies.length - 1] ?? root
          const heading = meta?.title || resolveGist(root.body, root.gist, root.tldr)
          return (
            <section key={root.id} className="zoom-scan-section">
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
          )
        })}
      </div>
    )
  }

  // ── LEVEL 3: TL;DR (~240-CHAR HIGH-SIGNAL SUMMARIES) ───────────────────────
  const renderTldrCard = (msg: Message, threadRootId?: string, isReply = false) => {
    const tldr = resolveTldr(msg.body, msg.tldr)
    const stats = analyzeBody(msg.body)
    const hasQ = stats.hasQuestion || tldr.includes('?')
    const expandable = hasExtraDetail(msg, tldr, stats.codeBlockCount)
    const isExpanded = expandedInlineIds.has(msg.id)
    const authorActor = actorById.get(msg.authorActorId)
    const isHighlighted = highlightedMessageId === msg.id

    return (
      <article
        key={msg.id}
        className={`message zoom-tldr-card ${isReply ? 'reply' : ''} ${msg.authorKind === 'human' ? 'is-human' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
        data-zoom-anchor={msg.id}
      >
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
            {hasQ && <span className="zoom-pill-question">{t.zoomQuestionBadge}</span>}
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
