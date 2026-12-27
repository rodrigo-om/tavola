import { useEffect, useMemo, useRef, useState } from 'react'
import {
  applyMentionCompletion,
  findActiveMention,
  splitComposerHighlights,
} from '../../shared/mentions.ts'
import type { PresenceState, Provider } from '../../shared/types.ts'
import { isAndroidApp } from './desktop.ts'
import type { Messages } from './i18n.ts'
import { ProviderIcon } from './ProviderIcon.tsx'

export type MentionCandidate = {
  key: string
  handle: string
  provider: Provider | 'all'
  presence?: PresenceState
  subtitle?: string
}

type ComposerProps = {
  value: string
  onChange: (next: string) => void
  onSend: () => void
  sending: boolean
  canSendEmpty?: boolean
  autoFocusKey?: number
  placeholder: string
  candidates: readonly MentionCandidate[]
  knownHandles: ReadonlySet<string>
  t: Messages
}

export const Composer = ({
  value,
  onChange,
  onSend,
  sending,
  canSendEmpty = false,
  autoFocusKey,
  placeholder,
  candidates,
  knownHandles,
  t,
}: ComposerProps) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const [caret, setCaret] = useState(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const isTouchComposer = () =>
    isAndroidApp() ||
    window.matchMedia('(pointer: coarse)').matches ||
    window.matchMedia('(max-width: 780px)').matches

  const active = useMemo(() => findActiveMention(value, caret), [value, caret])

  const matches = useMemo(() => {
    if (!active) return []
    if (dismissedAt === active.start) return []
    const q = active.query
    const filtered = candidates.filter((c) => {
      if (!q) return true
      const h = c.handle.toLowerCase()
      const sub = (c.subtitle ?? '').toLowerCase()
      return h.includes(q) || sub.includes(q)
    })
    return filtered.sort((a, b) => {
      const aPrefix = a.handle.toLowerCase().startsWith(q) ? 0 : 1
      const bPrefix = b.handle.toLowerCase().startsWith(q) ? 0 : 1
      return aPrefix - bPrefix
    })
  }, [active, candidates, dismissedAt])

  const menuOpen = active !== null && matches.length > 0
  const safeIndex = menuOpen ? selectedIndex % matches.length : 0

  useEffect(() => {
    setSelectedIndex(0)
  }, [active?.query, active?.start])

  useEffect(() => {
    if (!active) setDismissedAt(null)
  }, [active])

  useEffect(() => {
    if (!autoFocusKey) return
    const id = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(id)
  }, [autoFocusKey])

  // Auto-size textarea cleanly up to max-height while keeping backdrop in sync.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    if (!value) {
      el.style.height = ''
      if (backdropRef.current) backdropRef.current.scrollTop = 0
      return
    }
    el.style.height = 'auto'
    const compact = window.matchMedia('(max-width: 780px)').matches
    const minHeight = compact ? 38 : 44
    const maxHeight = compact ? 120 : 160
    const nextHeight = Math.min(Math.max(el.scrollHeight, minHeight), maxHeight)
    el.style.height = `${nextHeight}px`
    if (backdropRef.current) {
      backdropRef.current.scrollTop = el.scrollTop
    }
  }, [value])

  const segments = useMemo(
    () => splitComposerHighlights(value, knownHandles),
    [value, knownHandles],
  )

  const acceptCandidate = (candidate: MentionCandidate) => {
    if (!active) return
    const { nextValue, nextCaret } = applyMentionCompletion(value, active, candidate.handle)
    onChange(nextValue)
    setDismissedAt(null)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
      setCaret(nextCaret)
    })
  }

  const syncCaret = () => {
    const el = textareaRef.current
    if (el) setCaret(el.selectionStart ?? value.length)
  }

  return (
    <div className="composer-container">
      {menuOpen && (
        <div className="mention-popover" role="listbox" aria-label={t.mentionSuggestionsAria}>
          {matches.map((item, idx) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={idx === safeIndex}
              className={`mention-option ${idx === safeIndex ? 'selected' : ''}`}
              onMouseEnter={() => setSelectedIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault()
                acceptCandidate(item)
              }}
            >
              <span className="mention-option-left">
                {item.provider === 'all' ? (
                  <span className="mention-all-icon">@</span>
                ) : (
                  <ProviderIcon
                    provider={item.provider}
                    size={14}
                    label={t.providerLabels[item.provider]}
                  />
                )}
                <span className="mention-option-handle">@{item.handle}</span>
                {item.presence === 'listening' && (
                  <span className="presence-dot listening" title={t.listening} />
                )}
                {item.presence === 'working' && (
                  <span className="presence-dot working" title={t.working} />
                )}
                {item.presence === 'waking' && (
                  <span className="presence-dot waking" title={t.waking} />
                )}
                {item.presence === 'dropped' && (
                  <span className="presence-dot dropped" title={t.droppedTitle} />
                )}
              </span>
              {item.subtitle && <span className="mention-option-sub">{item.subtitle}</span>}
            </button>
          ))}
        </div>
      )}

      <div className="composer">
        <div className="composer-field">
          <div className="composer-backdrop" ref={backdropRef} aria-hidden="true">
            {segments.map((seg, i) =>
              seg.isMention ? (
                <mark key={i} className="composer-mention">
                  {seg.text}
                </mark>
              ) : (
                <span key={i}>{seg.text}</span>
              ),
            )}
            {value.endsWith('\n') ? '\n\u200b' : '\u200b'}
          </div>
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            enterKeyHint={isTouchComposer() ? 'enter' : 'send'}
            value={value}
            placeholder={placeholder}
            onChange={(e) => {
              onChange(e.target.value)
              setCaret(e.target.selectionStart ?? e.target.value.length)
            }}
            onClick={syncCaret}
            onKeyUp={syncCaret}
            onSelect={syncCaret}
            onScroll={(e) => {
              if (backdropRef.current) {
                backdropRef.current.scrollTop = e.currentTarget.scrollTop
              }
            }}
            onKeyDown={(e) => {
              if (menuOpen) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSelectedIndex((prev) => (prev + 1) % matches.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSelectedIndex((prev) => (prev - 1 + matches.length) % matches.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked = matches[safeIndex]
                  if (picked) acceptCandidate(picked)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  if (active) setDismissedAt(active.start)
                  return
                }
              }

              if (e.nativeEvent.isComposing) return

              if (e.key === 'Enter') {
                const touch = isTouchComposer()
                if (touch) {
                  if (e.metaKey || e.ctrlKey) {
                    e.preventDefault()
                    onSend()
                  }
                  return
                }
                if (!e.shiftKey) {
                  e.preventDefault()
                  onSend()
                }
              }
            }}
          />
        </div>

        <button
          type="button"
          className="btn primary"
          disabled={sending || (!value.trim() && !canSendEmpty)}
          onClick={onSend}
        >
          {t.send}
        </button>
      </div>
    </div>
  )
}
