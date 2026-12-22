import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { DraftQuote } from '../../shared/quotes.ts'
import { isAndroidApp } from './desktop.ts'
import type { Messages } from './i18n.ts'

export type PendingQuoteInput = Omit<DraftQuote, 'id'>

type SelectionTarget = {
  messageId: string
  seq: number
  authorHandle: string
  authorActorId: string
  text: string
  anchorX: number
  anchorTop: number
  anchorBottom: number
}

const isTouchDevice = () =>
  typeof window !== 'undefined' &&
  (isAndroidApp() ||
    window.matchMedia('(pointer: coarse)').matches ||
    window.matchMedia('(max-width: 780px)').matches)

const isMac = () =>
  typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)

const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val))

const findQuoteContainer = (node: Node | null, feed: HTMLElement): HTMLElement | null => {
  let el: HTMLElement | null = node instanceof HTMLElement ? node : node?.parentElement ?? null
  let insideBody = false
  while (el && el !== feed) {
    if (el.classList.contains('message-body')) insideBody = true
    if (insideBody && el.dataset.quoteId) return el
    el = el.parentElement
  }
  return null
}

type SelectionQuotePopoverProps = {
  feedRef: RefObject<HTMLDivElement | null>
  disabled?: boolean
  sending: boolean
  t: Messages
  onSaveQuote: (quote: PendingQuoteInput) => void
  onSendQuoteNow: (quote: PendingQuoteInput) => Promise<void>
}

export const SelectionQuotePopover = ({
  feedRef,
  disabled = false,
  sending,
  t,
  onSaveQuote,
  onSendQuoteNow,
}: SelectionQuotePopoverProps) => {
  const [selectionTarget, setSelectionTarget] = useState<SelectionTarget | null>(null)
  const [editingTarget, setEditingTarget] = useState<SelectionTarget | null>(null)
  const [comment, setComment] = useState('')
  const editorRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const editingRef = useRef(false)
  editingRef.current = editingTarget !== null

  useEffect(() => {
    if (disabled) {
      setSelectionTarget(null)
      setEditingTarget(null)
      return
    }
    const feed = feedRef.current
    if (!feed) return

    let timer: ReturnType<typeof setTimeout> | null = null

    const evaluateSelection = () => {
      if (editingRef.current) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionTarget(null)
        return
      }
      const rawText = sel.toString().replace(/\r\n/g, '\n').trim()
      if (rawText.length < 2) {
        setSelectionTarget(null)
        return
      }

      const range = sel.getRangeAt(0)
      const startContainer = findQuoteContainer(range.startContainer, feed)
      const endContainer = findQuoteContainer(range.endContainer, feed)
      if (!startContainer || startContainer !== endContainer) {
        setSelectionTarget(null)
        return
      }

      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setSelectionTarget(null)
        return
      }
      const feedRect = feed.getBoundingClientRect()
      if (rect.bottom < feedRect.top || rect.top > feedRect.bottom) {
        setSelectionTarget(null)
        return
      }

      setSelectionTarget({
        messageId: startContainer.dataset.quoteId ?? '',
        seq: Number.parseInt(startContainer.dataset.quoteSeq ?? '0', 10) || 0,
        authorHandle: startContainer.dataset.quoteAuthor ?? 'agent',
        authorActorId: startContainer.dataset.quoteActorId ?? '',
        text: rawText.slice(0, 1600),
        anchorX: rect.left + rect.width / 2,
        anchorTop: rect.top,
        anchorBottom: rect.bottom,
      })
    }

    const scheduleEval = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(evaluateSelection, 45)
    }

    const onScroll = () => {
      if (!editingRef.current) setSelectionTarget(null)
    }

    document.addEventListener('mouseup', scheduleEval)
    document.addEventListener('keyup', scheduleEval)
    document.addEventListener('selectionchange', scheduleEval)
    feed.addEventListener('scroll', onScroll, { passive: true })

    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('mouseup', scheduleEval)
      document.removeEventListener('keyup', scheduleEval)
      document.removeEventListener('selectionchange', scheduleEval)
      feed.removeEventListener('scroll', onScroll)
    }
  }, [feedRef, disabled])

  useEffect(() => {
    if (!editingTarget) return
    requestAnimationFrame(() => textareaRef.current?.focus())

    const onPointerDown = (e: MouseEvent) => {
      if (!editorRef.current?.contains(e.target as Node)) {
        setEditingTarget(null)
        setComment('')
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setEditingTarget(null)
        setComment('')
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [editingTarget])

  // Auto-size mini comment textarea cleanly
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 130)}px`
  }, [comment, editingTarget])

  const openEditor = () => {
    if (!selectionTarget) return
    setEditingTarget(selectionTarget)
    setSelectionTarget(null)
    setComment('')
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // Ignore selection clear errors.
    }
  }

  const commitSave = () => {
    if (!editingTarget) return
    onSaveQuote({
      messageId: editingTarget.messageId,
      seq: editingTarget.seq,
      authorHandle: editingTarget.authorHandle,
      authorActorId: editingTarget.authorActorId,
      text: editingTarget.text,
      comment: comment.trim(),
    })
    setEditingTarget(null)
    setComment('')
  }

  const commitSendNow = async () => {
    if (!editingTarget || sending) return
    const payload: PendingQuoteInput = {
      messageId: editingTarget.messageId,
      seq: editingTarget.seq,
      authorHandle: editingTarget.authorHandle,
      authorActorId: editingTarget.authorActorId,
      text: editingTarget.text,
      comment: comment.trim(),
    }
    setEditingTarget(null)
    setComment('')
    await onSendQuoteNow(payload)
  }

  if (editingTarget) {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 900
    const vh = typeof window !== 'undefined' ? window.innerHeight : 700
    const width = Math.min(390, vw - 24)
    const left = clamp(editingTarget.anchorX - width / 2, 12, vw - width - 12)
    const placeAbove = editingTarget.anchorTop > 220
    const top = placeAbove
      ? clamp(editingTarget.anchorTop - 12, 12, vh - 12)
      : clamp(editingTarget.anchorBottom + 10, 12, vh - 210)
    const modKey = isMac() ? '⌘' : 'Ctrl+'

    return (
      <div
        ref={editorRef}
        className={`quote-editor-popover ${placeAbove ? 'above' : 'below'}`}
        style={{ left: `${left}px`, top: `${top}px`, width: `${width}px` }}
        role="dialog"
        aria-label={t.quoteBtn}
      >
        <div className="quote-preview-block">
          <div className="quote-preview-meta">
            @{editingTarget.authorHandle}
            {editingTarget.seq > 0 ? ` · #${editingTarget.seq}` : ''}
          </div>
          <div className="quote-preview-text">{editingTarget.text}</div>
        </div>

        <textarea
          ref={textareaRef}
          className="quote-editor-input"
          rows={2}
          value={comment}
          placeholder={t.quoteCommentPlaceholder}
          onChange={(e) => setComment(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void commitSendNow()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice()) {
              e.preventDefault()
              commitSave()
            }
          }}
        />

        <div className="quote-editor-actions">
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              setEditingTarget(null)
              setComment('')
            }}
          >
            {t.cancel}
          </button>
          <button type="button" className="btn primary" onClick={commitSave}>
            {t.quoteSave} <span className="quote-kbd">↵</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={sending}
            onClick={() => void commitSendNow()}
          >
            {t.quoteSendNow} <span className="quote-kbd">{modKey}↵</span>
          </button>
        </div>
      </div>
    )
  }

  if (!selectionTarget) return null

  const vw = typeof window !== 'undefined' ? window.innerWidth : 900
  const left = clamp(selectionTarget.anchorX, 56, vw - 56)
  const placeAbove = selectionTarget.anchorTop > 56
  const top = placeAbove ? selectionTarget.anchorTop - 10 : selectionTarget.anchorBottom + 10

  return (
    <button
      type="button"
      className={`quote-float-pill ${placeAbove ? 'above' : 'below'}`}
      style={{ left: `${left}px`, top: `${top}px` }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={openEditor}
    >
      <span className="quote-float-icon" aria-hidden="true">
        ❝
      </span>
      <span>{t.quoteBtn}</span>
    </button>
  )
}

type QuoteTrayProps = {
  quotes: readonly DraftQuote[]
  t: Messages
  onUpdateComment: (id: string, comment: string) => void
  onRemoveQuote: (id: string) => void
}

const singleLineExcerpt = (raw: string) => raw.replace(/\s+/g, ' ').trim()

export const QuoteTray = ({ quotes, t, onUpdateComment, onRemoveQuote }: QuoteTrayProps) => {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftComment, setDraftComment] = useState('')
  const trayRef = useRef<HTMLDivElement | null>(null)
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)

  const editingQuote = editingId ? quotes.find((q) => q.id === editingId) ?? null : null

  useEffect(() => {
    if (!editingQuote) return
    requestAnimationFrame(() => {
      const el = editInputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })

    const onPointerDown = (e: MouseEvent) => {
      if (!trayRef.current?.contains(e.target as Node)) {
        onUpdateComment(editingQuote.id, draftComment.trim())
        setEditingId(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setEditingId(null)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [editingQuote, draftComment, onUpdateComment])

  useEffect(() => {
    const el = editInputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 34), 110)}px`
  }, [draftComment, editingId])

  if (quotes.length === 0) return null

  const openEdit = (q: DraftQuote) => {
    if (editingId === q.id) {
      onUpdateComment(q.id, draftComment.trim())
      setEditingId(null)
      return
    }
    if (editingQuote) {
      onUpdateComment(editingQuote.id, draftComment.trim())
    }
    setEditingId(q.id)
    setDraftComment(q.comment)
  }

  const saveEdit = () => {
    if (!editingQuote) return
    onUpdateComment(editingQuote.id, draftComment.trim())
    setEditingId(null)
  }

  return (
    <div className="quote-tray" ref={trayRef}>
      {editingQuote && (
        <div className="quote-tray-popover" role="dialog" aria-label={t.quoteEditTitle}>
          <div className="quote-preview-block">
            <div className="quote-preview-meta">
              @{editingQuote.authorHandle}
              {editingQuote.seq > 0 ? ` · #${editingQuote.seq}` : ''}
            </div>
            <div className="quote-preview-text expanded">{editingQuote.text}</div>
          </div>
          <div className="quote-tray-edit-row">
            <textarea
              ref={editInputRef}
              className="quote-tray-edit-input"
              rows={1}
              value={draftComment}
              placeholder={t.quoteReplyPlaceholder(editingQuote.authorHandle)}
              onChange={(e) => setDraftComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice()) {
                  e.preventDefault()
                  saveEdit()
                }
              }}
            />
            <button
              type="button"
              className="btn ghost quote-icon-btn danger-hover"
              title={t.quoteRemoveAria}
              aria-label={t.quoteRemoveAria}
              onClick={() => {
                setEditingId(null)
                onRemoveQuote(editingQuote.id)
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </svg>
            </button>
            <button
              type="button"
              className="btn ghost quote-icon-btn"
              title={t.quoteSave}
              aria-label={t.quoteSave}
              onClick={saveEdit}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {quotes.map((q) => {
        const hasComment = q.comment.trim().length > 0
        const isEditing = editingId === q.id
        return (
          <div key={q.id} className={`quote-chip ${isEditing ? 'editing' : ''}`}>
            <button
              type="button"
              className="quote-chip-main"
              onClick={() => openEdit(q)}
              title={hasComment ? `${q.comment} — ${t.quoteEditTitle}` : t.quoteEditTitle}
            >
              <span className="quote-chip-arrow" aria-hidden="true">
                ↳
              </span>
              <span className="quote-chip-author">@{q.authorHandle}</span>
              <span className="quote-chip-excerpt">“{singleLineExcerpt(q.text)}”</span>
              {hasComment && <span className="quote-chip-badge">{t.quoteWithReply}</span>}
            </button>
            <button
              type="button"
              className="quote-chip-remove"
              onClick={() => {
                if (editingId === q.id) setEditingId(null)
                onRemoveQuote(q.id)
              }}
              aria-label={t.quoteRemoveAria}
              title={t.quoteRemoveAria}
            >
              ✕
            </button>
          </div>
        )
      })}
    </div>
  )
}
