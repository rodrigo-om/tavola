import { useEffect, useMemo, useRef, useState } from 'react'
import { exportFilename, exportToMarkdown } from '../../shared/export.ts'
import { isDmChannelId, normalizeHandle } from '../../shared/protocol.ts'
import { formatQuotedReply } from '../../shared/quotes.ts'
import type { DraftQuote } from '../../shared/quotes.ts'
import { groupChannelThreads } from '../../shared/threads.ts'
import type { Actor, BoardEvent, BoardSettings, Channel, Message, ThreadMeta, ZoomLevel } from '../../shared/types.ts'
import { ActorModal } from './ActorModal.tsx'
import { createClient } from './api.ts'
import type { ServerInfo } from './api.ts'
import { ChannelModal } from './ChannelModal.tsx'
import { Composer } from './Composer.tsx'
import type { MentionCandidate } from './Composer.tsx'
import { ConnectModal } from './ConnectModal.tsx'
import { CopyButton } from './CopyButton.tsx'
import {
  isAndroidApp,
  isDesktopApp,
  isDesktopMac,
  openAndroidServerSettings,
  sendDesktopNotification,
  syncAndroidHandle,
} from './desktop.ts'
import { BackIcon, DownloadIcon, MoreIcon } from './icons.tsx'
import { getMessages, loadInitialLocale } from './i18n.ts'
import type { Locale } from './i18n.ts'
import { renderMarkdown } from './markdown.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { QuoteTray, SelectionQuotePopover } from './QuoteUi.tsx'
import type { PendingQuoteInput } from './QuoteUi.tsx'
import { SemanticFeed } from './SemanticFeed.tsx'
import type { SemanticFeedHandle } from './SemanticFeed.tsx'
import { SettingsModal } from './SettingsModal.tsx'
import type { FeedWidthMode } from './SettingsModal.tsx'
import { TavolaLogo } from './TavolaLogo.tsx'

const client = createClient('/api')

const loadStoredHandle = (): string => {
  try {
    return localStorage.getItem('tavola:handle') || ''
  } catch {
    return ''
  }
}

const loadNumberMap = (key: string): Record<string, number> => {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

const loadAlertsPref = (): boolean => {
  try {
    return localStorage.getItem('tavola:alerts') === '1'
  } catch {
    return false
  }
}

const FEED_WIDTH_PX: Record<FeedWidthMode, string> = {
  compact: '860px',
  wide: '1080px',
  extra: '1360px',
  full: '100%',
}

const loadFeedWidth = (): FeedWidthMode => {
  try {
    const saved = localStorage.getItem('tavola:feed-width')
    if (saved === 'compact' || saved === 'wide' || saved === 'extra' || saved === 'full') return saved
  } catch {
    // Storage unavailable.
  }
  return 'wide'
}

/** Above this many characters, pasting into chat apps or agent prompts may truncate or lag. */
const LARGE_COPY_CHARS = 100_000
const LARGE_COPY_WARNED_KEY = 'tavola:large-copy-warned'

const previewText = (raw: string): string => {
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  return singleLine.length > 72 ? `${singleLine.slice(0, 72)}…` : singleLine
}

export const App = () => {
  const [channels, setChannels] = useState<Channel[]>([])
  const [threads, setThreads] = useState<ThreadMeta[]>([])
  const [actors, setActors] = useState<Actor[]>([])
  const [activeChannelId, setActiveChannelId] = useState('general')
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [pendingThreadId, setPendingThreadId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null)
  const [myHandle, setMyHandle] = useState(loadStoredHandle)
  const [draft, setDraft] = useState('')
  const [pendingQuotes, setPendingQuotes] = useState<DraftQuote[]>([])
  const [sending, setSending] = useState(false)
  const [addingChannel, setAddingChannel] = useState(false)
  const [newChannelName, setNewChannelName] = useState('')
  const [showConnect, setShowConnect] = useState(false)
  const [connectThreadId, setConnectThreadId] = useState<string | null>(null)
  const [editingSummary, setEditingSummary] = useState(false)
  const [summaryTitleDraft, setSummaryTitleDraft] = useState('')
  const [summaryBodyDraft, setSummaryBodyDraft] = useState('')
  const [savingThread, setSavingThread] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [largeCopyChars, setLargeCopyChars] = useState<number | null>(null)
  const [showChannelModal, setShowChannelModal] = useState(false)
  const [showSettingsModal, setShowSettingsModal] = useState(false)
  const [settings, setSettings] = useState<BoardSettings>({
    maxAgentTurns: 4,
    source: 'default',
    defaultMaxAgentTurns: 4,
  })
  const [showArchived, setShowArchived] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [threadActionsOpen, setThreadActionsOpen] = useState(false)
  const [mobileSummaryExpanded, setMobileSummaryExpanded] = useState(false)
  const [isCompactViewport, setIsCompactViewport] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 780px)').matches,
  )
  const [rosterScope, setRosterScope] = useState<'channel' | 'all'>('channel')
  const [inspectedActorId, setInspectedActorId] = useState<string | null>(null)
  const [collapsedThreads, setCollapsedThreads] = useState<Record<string, number>>(() =>
    loadNumberMap('tavola:collapsed-threads'),
  )
  const [channelReadSeq, setChannelReadSeq] = useState<Record<string, number>>(() =>
    loadNumberMap('tavola:channel-read-seq'),
  )
  const [channelUnreadCounts, setChannelUnreadCounts] = useState<Record<string, number>>({})
  const [expandedUnreadAfter, setExpandedUnreadAfter] = useState<Record<string, number>>({})
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(loadAlertsPref)
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    isDesktopApp()
      ? 'granted'
      : typeof Notification === 'undefined'
        ? 'unsupported'
        : Notification.permission,
  )
  const [theme, setTheme] = useState<'system' | 'dark' | 'light'>('system')
  const [locale, setLocale] = useState<Locale>(loadInitialLocale)
  const [feedWidth, setFeedWidth] = useState<FeedWidthMode>(loadFeedWidth)
  const [zoomLevel, setZoomLevel] = useState<ZoomLevel>(4)
  const [expandedInlineIds, setExpandedInlineIds] = useState<Set<string>>(() => new Set())
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const t = getMessages(locale)

  const feedRef = useRef<HTMLDivElement | null>(null)
  const semanticFeedRef = useRef<SemanticFeedHandle | null>(null)
  const threadActionsRef = useRef<HTMLDivElement | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeChannelRef = useRef(activeChannelId)
  activeChannelRef.current = activeChannelId
  const normalizedMe = normalizeHandle(myHandle) ?? serverInfo?.defaultHandle ?? 'human'
  const normalizedMeRef = useRef(normalizedMe)
  normalizedMeRef.current = normalizedMe
  const alertsRef = useRef(alertsEnabled)
  alertsRef.current = alertsEnabled
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  useEffect(() => {
    document.documentElement.style.setProperty('--feed-max-width', FEED_WIDTH_PX[feedWidth])
    try {
      localStorage.setItem('tavola:feed-width', feedWidth)
    } catch {
      // Storage unavailable.
    }
  }, [feedWidth])

  useEffect(() => {
    document.documentElement.lang = locale
    try {
      localStorage.setItem('tavola:locale', locale)
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [locale])

  useEffect(() => {
    if (!myHandle) return
    try {
      localStorage.setItem('tavola:handle', myHandle)
    } catch {
      // Storage unavailable in private contexts.
    }
    syncAndroidHandle(normalizedMe)
  }, [myHandle, normalizedMe])

  useEffect(() => {
    try {
      localStorage.setItem('tavola:collapsed-threads', JSON.stringify(collapsedThreads))
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [collapsedThreads])

  useEffect(() => {
    try {
      localStorage.setItem('tavola:channel-read-seq', JSON.stringify(channelReadSeq))
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [channelReadSeq])

  useEffect(() => {
    try {
      localStorage.setItem('tavola:alerts', alertsEnabled ? '1' : '0')
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [alertsEnabled])

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 780px)')
    const onChange = (e: MediaQueryListEvent) => setIsCompactViewport(e.matches)
    setIsCompactViewport(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    setPendingQuotes([])
  }, [activeChannelId])

  useEffect(() => {
    setThreadActionsOpen(false)
    setMobileSummaryExpanded(false)
    setExpandedInlineIds(new Set())
  }, [activeChannelId, activeThreadId])

  const changeZoomLevel = (
    nextLevel: ZoomLevel,
    opts?: { focalClientY?: number; anchorId?: string; flash?: boolean; instant?: boolean },
  ) => {
    const clamped = Math.max(1, Math.min(4, nextLevel)) as ZoomLevel
    if (opts?.flash && opts.anchorId) {
      setHighlightedMessageId(opts.anchorId)
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = setTimeout(() => setHighlightedMessageId(null), 1400)
    }
    if (semanticFeedRef.current) {
      semanticFeedRef.current.animateTo(clamped, opts)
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

  const zoomToMessage = (messageId: string, threadRootId?: string) => {
    if (threadRootId) {
      setCollapsedThreads((prev) => {
        if (prev[threadRootId] === undefined) return prev
        const next = { ...prev }
        delete next[threadRootId]
        return next
      })
    }
    changeZoomLevel(4, { anchorId: messageId, flash: true })
  }

  useEffect(() => {
    if (!threadActionsOpen) return
    const onPointer = (e: MouseEvent) => {
      if (!threadActionsRef.current?.contains(e.target as Node)) setThreadActionsOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThreadActionsOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [threadActionsOpen])

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return
      const id = activeChannelRef.current
      setChannelUnreadCounts((prev) => {
        if (!prev[id]) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  useEffect(() => {
    let cancelled = false
    client
      .getSettings()
      .then((res) => {
        if (!cancelled) setSettings(res.settings)
      })
      .catch(() => {
        // Fallback to serverInfo / default settings.
      })
    client
      .getInfo()
      .then((info) => {
        if (cancelled) return
        setServerInfo(info)
        setMyHandle((prev) => prev || info.defaultHandle)
      })
      .catch(() => {
        // Non-critical metadata endpoint; fall back to defaults if unavailable.
      })
    client
      .getSnapshot()
      .then((snap) => {
        if (cancelled) return
        setChannels([...snap.channels])
        setThreads([...(snap.threads ?? [])])
        setActors([...snap.actors])
        setChannelReadSeq((prev) => {
          let changed = false
          const next = { ...prev }
          for (const ch of snap.channels) {
            if (next[ch.id] === undefined) {
              next[ch.id] = ch.lastSeq
              changed = true
            }
          }
          return changed ? next : prev
        })
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })

    const unsubscribe = client.subscribe(
      (event: BoardEvent) => {
        if (event.type === 'settings.updated') {
          setSettings(event.settings)
          return
        }
        if (event.type === 'channel.created') {
          setChannels((prev) => {
            if (prev.some((c) => c.id === event.channel.id)) return prev
            return [...prev, event.channel]
          })
          return
        }
        if (event.type === 'channel.updated') {
          setChannels((prev) =>
            prev.map((c) => (c.id === event.channel.id ? event.channel : c)),
          )
          return
        }
        if (event.type === 'channel.deleted') {
          setChannels((prev) => prev.filter((c) => c.id !== event.channelId))
          setThreads((prev) => prev.filter((th) => th.channelId !== event.channelId))
          if (activeChannelRef.current === event.channelId) {
            setActiveChannelId('general')
          }
          return
        }
        if (event.type === 'thread.updated') {
          setThreads((prev) => {
            const exists = prev.some((th) => th.id === event.thread.id)
            if (!exists) return [event.thread, ...prev]
            return prev.map((th) => (th.id === event.thread.id ? event.thread : th))
          })
          return
        }
        if (event.type === 'actor.updated') {
          setActors((prev) => {
            const existing = prev.find((a) => a.id === event.actor.id)
            if (
              event.actor.presence === 'dropped' &&
              existing?.presence !== 'dropped' &&
              alertsRef.current
            ) {
              showAlertNotification(
                tRef.current.notifyDroppedTitle(event.actor.handle),
                tRef.current.notifyDroppedBody(event.actor.id),
                `tavola-dropped-${event.actor.id}`,
                () => setInspectedActorId(event.actor.id),
              )
            }
            if (!existing) return [...prev, event.actor]
            return prev.map((a) => (a.id === event.actor.id ? event.actor : a))
          })
          return
        }
        if (event.type === 'message.posted') {
          const msg = event.message
          setChannels((prev) =>
            prev.map((c) =>
              c.id === msg.channelId
                ? { ...c, lastSeq: Math.max(c.lastSeq, msg.seq), messageCount: c.messageCount + 1 }
                : c,
            ),
          )
          const isViewing = msg.channelId === activeChannelRef.current && !document.hidden
          if (msg.channelId === activeChannelRef.current) {
            setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]))
          }
          if (isViewing) {
            setChannelReadSeq((prev) => ({
              ...prev,
              [msg.channelId]: Math.max(prev[msg.channelId] ?? 0, msg.seq),
            }))
          } else if (msg.authorActorId !== normalizedMeRef.current) {
            setChannelUnreadCounts((prev) => ({
              ...prev,
              [msg.channelId]: (prev[msg.channelId] ?? 0) + 1,
            }))
          }

          // Optional desktop / browser notification for mentions or anti-loop pause.
          const me = normalizedMeRef.current
          if (alertsRef.current && msg.authorActorId !== me && !isViewing) {
            const mentionedMe =
              msg.mentionedActorIds.includes(me) ||
              msg.mentions.includes(me) ||
              msg.mentions.includes('all') ||
              msg.mentions.includes('everyone')
            if (mentionedMe || msg.loopSuppressed) {
              const title = msg.loopSuppressed
                ? tRef.current.notifyLoopTitle(msg.channelId)
                : tRef.current.notifyMentionTitle(msg.authorHandle, msg.channelId)
              showAlertNotification(
                title,
                previewText(msg.body),
                `tavola-${msg.channelId}`,
                () => setActiveChannelId(msg.channelId),
              )
            }
          }
        }
      },
      (ok) => setConnected(ok),
    )

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setActiveThreadId(pendingThreadId)
    setPendingThreadId(null)
    setEditingSummary(false)
    setExpandedUnreadAfter({})
    setChannelUnreadCounts((prev) => {
      if (!prev[activeChannelId]) return prev
      const next = { ...prev }
      delete next[activeChannelId]
      return next
    })
    client
      .getMessages({ channel: activeChannelId, limit: 200 })
      .then((res) => {
        if (!cancelled) {
          setMessages(res.messages)
          const maxSeq = res.messages.reduce((acc, m) => Math.max(acc, m.seq), 0)
          if (maxSeq > 0) {
            setChannelReadSeq((prev) => ({
              ...prev,
              [activeChannelId]: Math.max(prev[activeChannelId] ?? 0, maxSeq),
            }))
          }
          setError(null)
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [activeChannelId])

  const threadGroups = useMemo(() => groupChannelThreads(messages), [messages])

  const visibleMessages = useMemo(() => {
    if (!activeThreadId) return messages
    return messages.filter((m) => m.id === activeThreadId || m.threadId === activeThreadId)
  }, [messages, activeThreadId])

  const renderedCount = useMemo(() => {
    if (activeThreadId) return visibleMessages.length
    let count = 0
    for (const g of threadGroups) {
      count += 1
      if (collapsedThreads[g.root.id] === undefined) count += g.replies.length
    }
    return count
  }, [activeThreadId, visibleMessages.length, threadGroups, collapsedThreads])

  useEffect(() => {
    const el = feedRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [renderedCount, activeChannelId, activeThreadId])

  const publicChannels = useMemo(
    () => channels.filter((c) => c.kind === 'channel' && !c.archived),
    [channels],
  )
  const archivedChannels = useMemo(
    () => channels.filter((c) => c.kind === 'channel' && c.archived),
    [channels],
  )
  const dmChannels = useMemo(() => channels.filter((c) => c.kind === 'dm'), [channels])
  const activeChannel = useMemo(
    () => channels.find((c) => c.id === activeChannelId) ?? null,
    [channels, activeChannelId],
  )

  const actorById = useMemo(() => new Map(actors.map((a) => [a.id, a])), [actors])
  const threadById = useMemo(() => new Map(threads.map((th) => [th.id, th])), [threads])
  const activeThreadMeta = activeThreadId ? threadById.get(activeThreadId) ?? null : null

  const channelActors = useMemo(() => {
    if (!activeChannel) return []
    if (activeChannel.kind === 'dm') {
      return activeChannel.dmActorIds
        .map((id) => actorById.get(id))
        .filter((a): a is Actor => a !== undefined)
    }
    return actors.filter((a) => a.channels.some((m) => m.channelId === activeChannel.id))
  }, [actors, activeChannel, actorById])

  const threadActors = useMemo(() => {
    if (!activeThreadId) return []
    return actors.filter((a) => a.threads.some((m) => m.threadId === activeThreadId))
  }, [actors, activeThreadId])

  const scopeActors = useMemo(() => {
    if (!activeThreadId) return channelActors
    const seen = new Set(threadActors.map((a) => a.id))
    return [...threadActors, ...channelActors.filter((a) => !seen.has(a.id))]
  }, [activeThreadId, threadActors, channelActors])

  const visibleRoster = rosterScope === 'channel' ? scopeActors : actors
  const listeningInScope = useMemo(() => {
    if (rosterScope === 'channel' && activeThreadId) {
      return threadActors.filter(
        (a) =>
          a.kind === 'agent' &&
          (a.presence === 'listening' || a.listeningOn.length > 0) &&
          a.listeningOn.includes(`thread:${activeThreadId}`),
      )
    }
    return visibleRoster.filter(
      (a) => a.kind === 'agent' && (a.presence === 'listening' || a.listeningOn.length > 0),
    )
  }, [visibleRoster, rosterScope, activeThreadId, threadActors])

  const anyActorBusy = useMemo(
    () => actors.some((a) => a.activity !== null && (a.presence === 'working' || a.presence === 'waking')),
    [actors],
  )
  const [activityNow, setActivityNow] = useState(() => Date.now())
  useEffect(() => {
    if (!anyActorBusy) return undefined
    setActivityNow(Date.now())
    const id = setInterval(() => setActivityNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [anyActorBusy])

  const channelActivityMap = useMemo(() => {
    const map = new Map<string, 'working' | 'waking'>()
    for (const a of actors) {
      if (!a.activity || (a.presence !== 'working' && a.presence !== 'waking')) continue
      const chId = a.activity.channelId
      if (!chId) continue
      const prev = map.get(chId)
      if (!prev || (prev === 'waking' && a.activity.state === 'working')) {
        map.set(chId, a.activity.state)
      }
    }
    return map
  }, [actors])

  const activeScopeActivities = useMemo(() => {
    return actors
      .filter((a) => {
        if (!a.activity || (a.presence !== 'working' && a.presence !== 'waking')) return false
        const act = a.activity
        if (activeThreadId) {
          if (act.threadId === activeThreadId) return true
          if (!act.threadId && act.channelId === activeChannelId) {
            return (
              a.threads.some((m) => m.threadId === activeThreadId) ||
              a.channels.some((m) => m.channelId === activeChannelId)
            )
          }
          if (!act.channelId && !act.threadId) {
            return a.threads.some((m) => m.threadId === activeThreadId)
          }
          return false
        }
        if (act.channelId === activeChannelId) return true
        if (!act.channelId && !act.threadId) {
          return a.channels.some((m) => m.channelId === activeChannelId)
        }
        return false
      })
      .sort((a, b) => (a.activity?.startedAt ?? 0) - (b.activity?.startedAt ?? 0))
  }, [actors, activeChannelId, activeThreadId])

  const formatElapsed = (startedAt: number): string => {
    const sec = Math.max(0, Math.floor((activityNow - startedAt) / 1000))
    if (sec < 60) return `${sec}s`
    const min = Math.floor(sec / 60)
    const rem = sec % 60
    return rem > 0 ? `${min}m ${rem}s` : `${min}m`
  }

  const inspectedActor = inspectedActorId ? actorById.get(inspectedActorId) ?? null : null

  const isReadOnlyDm =
    activeChannel !== null &&
    activeChannel.kind === 'dm' &&
    !activeChannel.dmActorIds.includes(normalizedMe)

  useEffect(() => {
    if (isDesktopMac()) {
      document.documentElement.classList.add('tauri-mac')
      return () => document.documentElement.classList.remove('tauri-mac')
    }
    return undefined
  }, [])

  const showAlertNotification = (
    title: string,
    body: string,
    tag: string,
    onClick: () => void,
  ) => {
    if (isDesktopApp()) {
      void sendDesktopNotification(title, body)
      return
    }
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const n = new Notification(title, { body, tag })
    n.onclick = () => {
      window.focus()
      onClick()
      n.close()
    }
  }

  const toggleAlerts = async () => {
    if (isDesktopApp()) {
      setNotifPerm('granted')
      setAlertsEnabled((prev) => !prev)
      return
    }
    if (typeof Notification === 'undefined') return
    if (alertsEnabled) {
      setAlertsEnabled(false)
      return
    }
    if (Notification.permission === 'granted') {
      setNotifPerm('granted')
      setAlertsEnabled(true)
      return
    }
    const perm = await Notification.requestPermission()
    setNotifPerm(perm)
    setAlertsEnabled(perm === 'granted')
  }

  const handleDisconnectScope = async () => {
    setError(null)
    try {
      if (rosterScope === 'channel' && activeThreadId) {
        await client.disconnectActors({ threadId: activeThreadId })
      } else if (rosterScope === 'channel') {
        await client.disconnectActors({ channel: activeChannelId })
      } else {
        await client.disconnectActors({ all: true })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const exportChannel = () =>
    activeChannel ?? {
      id: activeChannelId,
      name: activeChannelId,
      kind: isDmChannelId(activeChannelId) ? ('dm' as const) : ('channel' as const),
      description: '',
    }

  /** Builds Markdown for the active chat, or one of its threads, from its full history. */
  const buildMarkdown = async (threadId: string | null): Promise<string> => {
    const all = await client.getAllMessages(
      threadId ? { channel: activeChannelId, thread: threadId } : { channel: activeChannelId },
    )
    return exportToMarkdown({
      channel: exportChannel(),
      thread: threadId ? { id: threadId, meta: threadById.get(threadId) ?? null } : null,
      threads,
      messages: all,
    })
  }

  const handleDownload = async (threadId: string | null) => {
    if (exporting) return
    setExporting(true)
    setError(null)
    try {
      const md = await buildMarkdown(threadId)
      const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }))
      const a = document.createElement('a')
      a.href = url
      a.download = exportFilename(exportChannel(), threadId)
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  /** Warns once per browser-tab session when a copy is large enough to be awkward to paste. */
  const handleCopied = (text: string) => {
    if (text.length <= LARGE_COPY_CHARS) return
    try {
      if (sessionStorage.getItem(LARGE_COPY_WARNED_KEY)) return
      sessionStorage.setItem(LARGE_COPY_WARNED_KEY, '1')
    } catch {
      // Storage unavailable: still warn, just without the once-per-session guard.
    }
    setLargeCopyChars(text.length)
  }

  useEffect(() => {
    if (largeCopyChars === null) return
    const id = setTimeout(() => setLargeCopyChars(null), 12_000)
    return () => clearTimeout(id)
  }, [largeCopyChars])

  const openSummaryEditor = () => {
    setSummaryTitleDraft(activeThreadMeta?.title ?? '')
    setSummaryBodyDraft(activeThreadMeta?.summary ?? '')
    setMobileSummaryExpanded(true)
    setThreadActionsOpen(false)
    setEditingSummary(true)
  }

  const handleSaveThreadSummary = async () => {
    if (!activeThreadId || savingThread) return
    setSavingThread(true)
    setError(null)
    try {
      await client.updateThread({
        threadId: activeThreadId,
        title: summaryTitleDraft,
        summary: summaryBodyDraft,
        updatedBy: normalizedMe,
      })
      setEditingSummary(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingThread(false)
    }
  }

  const handleToggleThreadStatus = async () => {
    if (!activeThreadId || savingThread) return
    setSavingThread(true)
    setError(null)
    try {
      const nextStatus = activeThreadMeta?.status === 'resolved' ? 'open' : 'resolved'
      await client.updateThread({
        threadId: activeThreadId,
        status: nextStatus,
        updatedBy: normalizedMe,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingThread(false)
    }
  }

  const handleAskSummarize = () => {
    if (!activeThreadId) return
    const candidate =
      threadActors.find((a) => a.kind === 'agent' && (a.presence === 'listening' || a.listeningOn.length > 0)) ??
      threadActors.find((a) => a.kind === 'agent') ??
      channelActors.find((a) => a.kind === 'agent' && (a.presence === 'listening' || a.listeningOn.length > 0)) ??
      channelActors.find((a) => a.kind === 'agent')
    if (!candidate) {
      openSummaryEditor()
      return
    }
    const threadMem = candidate.threads.find((m) => m.threadId === activeThreadId)
    const mention = threadMem?.handle ?? handleOfInActiveChannel(candidate)
    setDraft(t.summarizePrompt(mention))
  }

  const channelUnread = (ch: Channel): { isUnread: boolean; count: number } => {
    if (ch.id === activeChannelId) return { isUnread: false, count: 0 }
    const live = channelUnreadCounts[ch.id] ?? 0
    if (live > 0) return { isUnread: true, count: live }
    const seen = channelReadSeq[ch.id]
    if (seen !== undefined && ch.lastSeq > seen) return { isUnread: true, count: 0 }
    return { isUnread: false, count: 0 }
  }

  const collapseThread = (rootId: string, latestSeq: number) => {
    setCollapsedThreads((prev) => ({ ...prev, [rootId]: latestSeq }))
    setExpandedUnreadAfter((prev) => {
      if (prev[rootId] === undefined) return prev
      const next = { ...prev }
      delete next[rootId]
      return next
    })
  }

  const expandThread = (rootId: string, unread: number) => {
    const seenSeq = collapsedThreads[rootId]
    setCollapsedThreads((prev) => {
      if (prev[rootId] === undefined) return prev
      const next = { ...prev }
      delete next[rootId]
      return next
    })
    if (seenSeq !== undefined && unread > 0) {
      setExpandedUnreadAfter((prev) => ({ ...prev, [rootId]: seenSeq }))
    }
  }

  const openThreadView = (rootId: string) => {
    setActiveThreadId(rootId)
    setEditingSummary(false)
    setCollapsedThreads((prev) => {
      if (prev[rootId] === undefined) return prev
      const next = { ...prev }
      delete next[rootId]
      return next
    })
  }

  const handleOfInActiveChannel = (actor: Actor) =>
    actor.channels.find((m) => m.channelId === activeChannelId)?.handle ?? actor.handle

  const handleOfInActiveScope = (actor: Actor) => {
    if (activeThreadId) {
      const tm = actor.threads.find((m) => m.threadId === activeThreadId)
      if (tm) return tm.handle
    }
    return handleOfInActiveChannel(actor)
  }

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    const list: MentionCandidate[] = []
    const seenHandles = new Set<string>()
    const addedActorIds = new Set<string>()

    if (activeThreadId) {
      for (const actor of threadActors) {
        if (actor.id === normalizedMe) continue
        const h = actor.threads.find((m) => m.threadId === activeThreadId)?.handle ?? actor.handle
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
    }

    for (const actor of channelActors) {
      if (actor.id === normalizedMe || addedActorIds.has(actor.id)) continue
      const h = handleOfInActiveChannel(actor)
      // Inside a thread, if a thread-scoped actor owns `@handle`, use exact `@actorId` for the channel actor.
      const token = activeThreadId && seenHandles.has(h) ? actor.id : h
      seenHandles.add(token)
      addedActorIds.add(actor.id)
      list.push({
        key: actor.id,
        handle: token,
        provider: actor.provider,
        presence: actor.presence,
        subtitle: activeThreadId
          ? `${t.inChannelSub(activeChannelId)}${actor.sessionName ? ` · ${actor.sessionName}` : ''}`
          : actor.sessionName || actor.id,
      })
    }

    list.push({
      key: '__all__',
      handle: 'all',
      provider: 'all',
      subtitle: t.allInChannelSub,
    })

    for (const actor of actors) {
      if (actor.id === normalizedMe || addedActorIds.has(actor.id)) continue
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
    activeThreadId,
    threadActors,
    channelActors,
    actors,
    activeChannelId,
    normalizedMe,
    t.allInChannelSub,
    t.inThisThreadSub,
    t.inChannelSub,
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

  const addQuote = (input: PendingQuoteInput) => {
    const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    setPendingQuotes((prev) => [...prev, { ...input, id }])
  }

  const updateQuoteComment = (id: string, comment: string) => {
    setPendingQuotes((prev) => prev.map((q) => (q.id === id ? { ...q, comment } : q)))
  }

  const removeQuote = (id: string) => {
    setPendingQuotes((prev) => prev.filter((q) => q.id !== id))
  }

  const handleSend = async (extraQuote?: PendingQuoteInput) => {
    const quotesToSend: DraftQuote[] = extraQuote
      ? [...pendingQuotes, { ...extraQuote, id: 'q_now' }]
      : pendingQuotes
    const body =
      quotesToSend.length > 0
        ? formatQuotedReply(quotesToSend, draft, normalizedMe)
        : draft.trim()
    if (!body || sending || isReadOnlyDm) return
    setSending(true)
    setError(null)
    try {
      await client.postMessage({
        channel: activeChannelId,
        threadId: activeThreadId,
        as: normalizedMe,
        body,
      })
      setDraft('')
      setPendingQuotes([])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const handleCreateChannel = async () => {
    const name = newChannelName.trim()
    if (!name) return
    setError(null)
    try {
      const res = await client.createChannel(name)
      setNewChannelName('')
      setAddingChannel(false)
      setActiveChannelId(res.channel.id)
      setMobileNavOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const insertMention = (handle: string) => {
    setDraft((prev) => {
      const prefix = prev.length === 0 || prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' '
      return `${prev}${prefix}@${handle} `
    })
  }

  const cycleTheme = () => {
    setTheme((prev) => (prev === 'system' ? 'dark' : prev === 'dark' ? 'light' : 'system'))
  }

  const toggleLocale = () => {
    setLocale((prev) => (prev === 'en' ? 'pt-BR' : 'en'))
  }

  const selectChannel = (channelId: string) => {
    setActiveChannelId(channelId)
    setMobileNavOpen(false)
  }

  const hasAnyOtherUnread = channels.some((ch) => channelUnread(ch).isUnread)

  return (
    <div className="layout">
      {mobileNavOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside className={`sidebar ${mobileNavOpen ? 'open' : ''}`}>
        <div className="brand" data-tauri-drag-region>
          <div className="brand-title" data-tauri-drag-region>
            <TavolaLogo size={22} />
            <span>Távola</span>
            <span
              className={`brand-dot ${connected ? '' : 'offline'}`}
              title={connected ? t.connectedSse : t.reconnecting}
            />
          </div>
          <div style={{ display: 'flex', gap: 2 }}>
            {isAndroidApp() && (
              <button
                type="button"
                className="btn ghost"
                onClick={openAndroidServerSettings}
                title={t.switchServerTitle}
                aria-label={t.switchServerTitle}
              >
                ⇄
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              onClick={() => setShowSettingsModal(true)}
              title={t.tableSettingsTitle}
              aria-label={t.tableSettings}
            >
              ⚙
            </button>
            <button type="button" className="btn ghost" onClick={toggleLocale} title={t.toggleLanguage}>
              {locale === 'en' ? 'EN' : 'PT'}
            </button>
            <button type="button" className="btn ghost" onClick={cycleTheme} title={t.toggleTheme}>
              {theme === 'system' ? t.themeAuto : theme === 'dark' ? t.themeDark : t.themeLight}
            </button>
            <button
              type="button"
              className="btn ghost mobile-close-btn"
              onClick={() => setMobileNavOpen(false)}
              aria-label={t.closeMenu}
            >
              ✕
            </button>
          </div>
        </div>

        <div className="sidebar-scroll">
          <div className="section-header">
            <span>{t.channels}</span>
            <button type="button" className="btn ghost" onClick={() => setAddingChannel((v) => !v)}>
              +
            </button>
          </div>

          {addingChannel && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                void handleCreateChannel()
              }}
            >
              <input
                placeholder={t.channelPlaceholder}
                value={newChannelName}
                onChange={(e) => setNewChannelName(e.target.value)}
                autoFocus
              />
              <button type="submit" className="btn primary">
                {t.create}
              </button>
            </form>
          )}

          {publicChannels.map((ch) => {
            const u = channelUnread(ch)
            const chActivity = channelActivityMap.get(ch.id)
            return (
              <button
                key={ch.id}
                type="button"
                className={`nav-item ${activeChannelId === ch.id ? 'active' : ''} ${u.isUnread ? 'unread' : ''}`}
                onClick={() => selectChannel(ch.id)}
              >
                <span className="nav-label"># {ch.name}</span>
                <span className="nav-item-right">
                  {chActivity && (
                    <span
                      className={`presence-dot ${chActivity}`}
                      title={chActivity === 'working' ? t.working : t.waking}
                    />
                  )}
                  {u.isUnread ? (
                    <span className="unread-badge">{u.count > 0 ? `+${u.count}` : '●'}</span>
                  ) : (
                    ch.messageCount > 0 && <span className="badge">{ch.messageCount}</span>
                  )}
                </span>
              </button>
            )
          })}

          {archivedChannels.length > 0 && (
            <div className="archived-section">
              <button
                type="button"
                className="archived-toggle"
                onClick={() => setShowArchived((v) => !v)}
              >
                <span>{showArchived ? '▾' : '▸'} {t.archivedChannels(archivedChannels.length)}</span>
              </button>
              {showArchived &&
                archivedChannels.map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    className={`nav-item archived-item ${activeChannelId === ch.id ? 'active' : ''}`}
                    onClick={() => selectChannel(ch.id)}
                  >
                    <span className="nav-label"># {ch.name}</span>
                    {ch.messageCount > 0 && <span className="badge">{ch.messageCount}</span>}
                  </button>
                ))}
            </div>
          )}

          {dmChannels.length > 0 && (
            <>
              <div className="section-header section-gap">
                <span>{t.directChats}</span>
              </div>
              {dmChannels.map((ch) => {
                const u = channelUnread(ch)
                return (
                  <button
                    key={ch.id}
                    type="button"
                    className={`nav-item ${activeChannelId === ch.id ? 'active' : ''} ${u.isUnread ? 'unread' : ''}`}
                    onClick={() => setActiveChannelId(ch.id)}
                  >
                    <span className="nav-label">{ch.name}</span>
                    {u.isUnread ? (
                      <span className="unread-badge">{u.count > 0 ? `+${u.count}` : '●'}</span>
                    ) : (
                      <span className="badge">{ch.messageCount}</span>
                    )}
                  </button>
                )
              })}
            </>
          )}

          <div className="roster-tabs section-gap">
            <button
              type="button"
              className={`roster-tab ${rosterScope === 'channel' ? 'active' : ''}`}
              onClick={() => setRosterScope('channel')}
            >
              {activeThreadId ? t.inThreadTab(scopeActors.length) : t.inChannel(channelActors.length)}
            </button>
            <button
              type="button"
              className={`roster-tab ${rosterScope === 'all' ? 'active' : ''}`}
              onClick={() => setRosterScope('all')}
            >
              {t.allActors(actors.length)}
            </button>
          </div>

          {listeningInScope.length > 0 && (
            <button
              type="button"
              className="disconnect-scope-btn"
              onClick={() => void handleDisconnectScope()}
            >
              {t.disconnectScopeBtn(
                listeningInScope.length,
                rosterScope === 'channel' && activeThreadId ? 'thread' : rosterScope,
              )}
            </button>
          )}

          {visibleRoster.length === 0 ? (
            <div style={{ padding: '6px 8px', color: 'var(--text-faint)', fontSize: 12 }}>
              {rosterScope === 'channel'
                ? activeThreadId
                  ? t.noAgentsInThread
                  : t.noAgentsInChannel
                : t.noAgentsConnected}
            </div>
          ) : (
            visibleRoster.map((actor) => {
              const isThreadMember =
                activeThreadId !== null && actor.threads.some((m) => m.threadId === activeThreadId)
              const shownHandle =
                rosterScope === 'channel' ? handleOfInActiveScope(actor) : actor.handle
              const activitySub =
                (actor.presence === 'working' || actor.presence === 'waking') && actor.activity
                  ? actor.activity.detail ||
                    `${actor.presence === 'working' ? t.working : t.waking} · ${formatElapsed(actor.activity.startedAt)}`
                  : null
              const subline =
                activitySub ??
                (rosterScope === 'all'
                  ? [
                      ...actor.channels.map((m) => `#${m.channelId}`),
                      ...actor.threads.map((m) => `#${m.channelId}/${m.threadId.slice(0, 8)}`),
                    ].join(' ')
                  : activeThreadId
                    ? `${isThreadMember ? t.inThisThreadSub : t.inChannelSub(activeChannelId)}${actor.sessionName ? ` · ${actor.sessionName}` : ''}`
                    : actor.sessionName || actor.id)
              const rowTooltip =
                actor.activity?.detail
                  ? `${t.presenceLabel(actor.presence, actor.watchMode, actor.webhook?.host, actor.activity.detail)} · ${t.clickToInspect}`
                  : t.clickToInspect
              return (
                <button
                  key={actor.id}
                  type="button"
                  className="participant-row"
                  onClick={() => {
                    setInspectedActorId(actor.id)
                    setMobileNavOpen(false)
                  }}
                  title={rowTooltip}
                >
                  <div className="participant-left">
                    <span className={`presence-dot ${actor.presence}`} />
                    <ProviderIcon
                      provider={actor.provider}
                      size={14}
                      label={t.providerLabels[actor.provider]}
                    />
                    <div className="participant-text">
                      <span className="nav-label">@{shownHandle}</span>
                      {subline && (
                        <span
                          className={`participant-sub ${activitySub ? `activity-sub ${actor.presence}` : ''}`}
                        >
                          {subline}
                        </span>
                      )}
                    </div>
                  </div>
                  {actor.presence === 'dropped' && (
                    <span className="dropped-pill" title={t.droppedTitle}>
                      {t.droppedBadge}
                    </span>
                  )}
                  {(actor.presence === 'working' || actor.presence === 'waking') && actor.activity && (
                    <span
                      className={`activity-pill ${actor.presence}`}
                      title={t.presenceLabel(actor.presence, actor.watchMode, actor.webhook?.host, actor.activity.detail)}
                    >
                      {formatElapsed(actor.activity.startedAt)}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="btn primary"
            style={{ width: '100%' }}
            onClick={() => {
              setConnectThreadId(null)
              setShowConnect(true)
              setMobileNavOpen(false)
            }}
          >
            {t.connectAgentBtn}
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar" data-tauri-drag-region>
          <div className="topbar-title" data-tauri-drag-region>
            <button
              type="button"
              className="btn ghost mobile-menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label={t.openMenu}
            >
              ☰
              {hasAnyOtherUnread && <span className="mobile-menu-dot" />}
            </button>
            <h1>
              {activeChannel
                ? activeChannel.kind === 'dm'
                  ? activeChannel.name
                  : `#${activeChannel.name}`
                : `#${activeChannelId}`}
            </h1>
            <span className="chat-actions">
              <button
                type="button"
                className="btn ghost icon-action"
                disabled={exporting}
                onClick={() => void handleDownload(null)}
                title={t.exportChatTitle}
                aria-label={t.exportChatTitle}
              >
                <DownloadIcon />
              </button>
            </span>
            {activeChannel?.archived && <span className="msg-flag">{t.archivedTag}</span>}
            {activeChannel?.kind === 'channel' && activeChannel.maxAgentTurns !== null && (
              <button
                type="button"
                className="msg-flag turns-badge"
                onClick={() => setShowChannelModal(true)}
                title={t.turnsBadgeTitle}
              >
                {t.turnsBadge(activeChannel.maxAgentTurns)}
              </button>
            )}
            {activeChannel?.description && <span className="topbar-desc">{activeChannel.description}</span>}
          </div>
          <div className="topbar-actions">
            <div className="zoom-control" role="group" aria-label={t.zoomAria} title={t.zoomTooltip}>
              {([1, 2, 3, 4] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={`zoom-seg ${zoomLevel === lvl ? 'active' : ''}`}
                  aria-pressed={zoomLevel === lvl}
                  onClick={() => changeZoomLevel(lvl)}
                >
                  {t.zoomLevels[lvl]}
                </button>
              ))}
            </div>
            <div className="zoom-mobile-stepper" role="group" aria-label={t.zoomAria}>
              <button
                type="button"
                className="zoom-step-btn"
                disabled={zoomLevel <= 1}
                onClick={() => changeZoomLevel((zoomLevel - 1) as ZoomLevel)}
                aria-label={t.zoomOutAria}
              >
                −
              </button>
              <button
                type="button"
                className="zoom-step-label"
                onClick={() => changeZoomLevel((zoomLevel === 1 ? 4 : zoomLevel - 1) as ZoomLevel)}
              >
                {t.zoomLevels[zoomLevel]}
              </button>
              <button
                type="button"
                className="zoom-step-btn"
                disabled={zoomLevel >= 4}
                onClick={() => changeZoomLevel((zoomLevel + 1) as ZoomLevel)}
                aria-label={t.zoomInAria}
              >
                +
              </button>
            </div>
            {activeChannel?.kind === 'channel' && (
              <button
                type="button"
                className={`btn ghost ${activeThreadId ? 'hide-mobile-in-thread' : ''}`}
                onClick={() => setShowChannelModal(true)}
              >
                {t.channelSettingsBtn}
              </button>
            )}
            {notifPerm !== 'unsupported' && (
              <button
                type="button"
                className={`btn ghost ${alertsEnabled && notifPerm === 'granted' ? 'alerts-active' : ''}`}
                onClick={() => void toggleAlerts()}
                title={t.alertsTitle}
                disabled={notifPerm === 'denied'}
              >
                {notifPerm === 'denied'
                  ? t.alertsBlocked
                  : alertsEnabled && notifPerm === 'granted'
                    ? t.alertsOn
                    : t.alertsOff}
              </button>
            )}
            <label className="you-handle-label">
              <span className="you-label-prefix">{t.youPrefix}</span>
              <input
                className="handle-input"
                value={myHandle}
                onChange={(e) => setMyHandle(e.target.value)}
                aria-label={t.yourHandleAria}
              />
            </label>
          </div>
        </header>

        {error && <div className="error-banner">{error}</div>}

        {largeCopyChars !== null && (
          <div className="notice-toast" role="status">
            <span>{t.largeCopyWarning(largeCopyChars)}</span>
            <button
              type="button"
              className="btn ghost"
              onClick={() => setLargeCopyChars(null)}
              aria-label={t.close}
            >
              ✕
            </button>
          </div>
        )}

        {activeThreadId && (
          <>
            <div className="thread-banner">
              <div className="thread-banner-left">
                <button
                  type="button"
                  className="btn ghost thread-back-mobile"
                  onClick={() => {
                    setActiveThreadId(null)
                    setEditingSummary(false)
                  }}
                  title={t.backToChannel}
                  aria-label={t.backToChannel}
                >
                  <BackIcon />
                </button>
                <span className="thread-banner-title">
                  {activeThreadMeta?.title || (
                    <>
                      <span className="thread-banner-prefix">{t.replyingInThread} </span>
                      <code>{activeThreadId}</code>
                    </>
                  )}
                </span>
                <span
                  className={`msg-flag ${activeThreadMeta?.status === 'resolved' ? 'resolved' : ''}`}
                >
                  {activeThreadMeta?.status === 'resolved' ? t.threadResolved : t.threadOpen}
                </span>
              </div>
              <div className="thread-banner-actions">
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => {
                    setConnectThreadId(activeThreadId)
                    setShowConnect(true)
                  }}
                >
                  {t.connectToThread}
                </button>
                <button type="button" className="btn ghost" onClick={handleAskSummarize}>
                  {t.askSummarize}
                </button>
                <CopyButton
                  text={() => buildMarkdown(activeThreadId)}
                  t={t}
                  title={t.copyThreadTitle}
                  variant="inline"
                  onCopied={handleCopied}
                >
                  {t.copyThread}
                </CopyButton>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={exporting}
                  onClick={() => void handleDownload(activeThreadId)}
                  title={t.exportThreadTitle}
                >
                  <DownloadIcon />
                  {exporting ? t.exporting : t.exportThreadBtn}
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={savingThread}
                  onClick={() => void handleToggleThreadStatus()}
                >
                  {activeThreadMeta?.status === 'resolved' ? t.reopenThread : t.resolveThread}
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => {
                    setActiveThreadId(null)
                    setEditingSummary(false)
                  }}
                >
                  {t.backToChannel}
                </button>
              </div>
              <div className="thread-banner-menu-wrap" ref={threadActionsRef}>
                <button
                  type="button"
                  className={`btn ghost thread-banner-more-btn ${threadActionsOpen ? 'open' : ''}`}
                  onClick={() => setThreadActionsOpen((v) => !v)}
                  title={t.threadActions}
                  aria-label={t.threadActions}
                  aria-haspopup="menu"
                  aria-expanded={threadActionsOpen}
                >
                  <MoreIcon />
                </button>
                {threadActionsOpen && (
                  <div className="menu-popup" role="menu">
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadActionsOpen(false)
                        setConnectThreadId(activeThreadId)
                        setShowConnect(true)
                      }}
                    >
                      {t.connectToThread}
                    </button>
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitem"
                      onClick={() => {
                        setThreadActionsOpen(false)
                        handleAskSummarize()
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
                      {activeThreadMeta?.summary || activeThreadMeta?.title ? t.editSummary : t.addSummary}
                    </button>
                    <CopyButton
                      text={() => buildMarkdown(activeThreadId)}
                      t={t}
                      title={t.copyThreadTitle}
                      variant="inline"
                      buttonClass="menu-item"
                      role="menuitem"
                      onCopied={(text) => {
                        handleCopied(text)
                        setTimeout(() => setThreadActionsOpen(false), 600)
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
                        setThreadActionsOpen(false)
                        void handleDownload(activeThreadId)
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
                        setThreadActionsOpen(false)
                        void handleToggleThreadStatus()
                      }}
                    >
                      {activeThreadMeta?.status === 'resolved' ? t.reopenThread : t.resolveThread}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div
              className={`thread-summary-card ${!activeThreadMeta?.summary && !editingSummary ? 'is-empty' : ''} ${!mobileSummaryExpanded && !editingSummary ? 'is-collapsed' : ''}`}
            >
              <div className="thread-summary-card-head">
                <button
                  type="button"
                  className="thread-summary-toggle"
                  onClick={() => setMobileSummaryExpanded((v) => !v)}
                  aria-expanded={mobileSummaryExpanded}
                >
                  <span className="thread-summary-chevron" aria-hidden="true">
                    {mobileSummaryExpanded ? '▾' : '▸'}
                  </span>
                  <span className="thread-summary-card-label">
                    {t.threadSummaryHeader}
                    {activeThreadMeta?.updatedBy && (
                      <span className="thread-summary-by"> · {t.updatedBy(activeThreadMeta.updatedBy)}</span>
                    )}
                  </span>
                </button>
                {!editingSummary && (
                  <button type="button" className="btn ghost thread-summary-edit-btn" onClick={openSummaryEditor}>
                    {activeThreadMeta?.summary || activeThreadMeta?.title ? t.editSummary : t.addSummary}
                  </button>
                )}
              </div>

              {editingSummary ? (
                <form
                  className="thread-summary-form"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void handleSaveThreadSummary()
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
              ) : activeThreadMeta?.summary ? (
                <div
                  className="thread-summary-body message-body"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(activeThreadMeta.summary) }}
                />
              ) : (
                <div className="thread-summary-empty">{t.threadSummaryEmpty}</div>
              )}
            </div>
          </>
        )}

        <div className={`feed zoom-feed-${zoomLevel}`} ref={feedRef}>
          {visibleMessages.length === 0 ? (
            <div className="empty-state">
              <h2>{t.emptyTitle}</h2>
              <p>
                {t.emptyLead} <strong>{t.connectAgentBtn}</strong> {t.emptyTail}
              </p>
            </div>
          ) : (
            <SemanticFeed
              key={`${activeChannelId}:${activeThreadId ?? 'root'}`}
              ref={semanticFeedRef}
              feedRef={feedRef}
              zoomLevel={zoomLevel}
              activeThreadId={activeThreadId}
              viewerId={normalizedMe}
              visibleMessages={visibleMessages}
              groupedThreads={threadGroups}
              threadMetaById={threadById}
              actorById={actorById}
              actors={actors}
              collapsedThreads={collapsedThreads}
              expandedUnreadAfter={expandedUnreadAfter}
              expandedInlineIds={expandedInlineIds}
              highlightedMessageId={highlightedMessageId}
              exporting={exporting}
              locale={locale}
              t={t}
              onZoomLevelChange={setZoomLevel}
              onToggleInlineExpand={toggleInlineExpand}
              onZoomToMessage={zoomToMessage}
              onOpenThread={(id) => {
                openThreadView(id)
                setZoomLevel(4)
              }}
              onInspectActor={(id) => setInspectedActorId(id)}
              onCollapseThread={collapseThread}
              onExpandThread={expandThread}
              buildMarkdown={buildMarkdown}
              onDownload={(id) => void handleDownload(id)}
              onCopied={handleCopied}
            />
          )}
        </div>

        <SelectionQuotePopover
          feedRef={feedRef}
          disabled={isReadOnlyDm}
          sending={sending}
          t={t}
          onSaveQuote={addQuote}
          onSendQuoteNow={(q) => handleSend(q)}
        />

        <div className="composer-wrap">
          {activeScopeActivities.length > 0 && (
            <div className="activity-bar" role="status" aria-live="polite">
              {activeScopeActivities.map((actor) => {
                const act = actor.activity!
                const handle = handleOfInActiveScope(actor)
                const isWorking = act.state === 'working'
                const showThreadChip = !activeThreadId && act.threadId !== null
                const threadTitle = showThreadChip
                  ? threadById.get(act.threadId!)?.title || act.threadId!.slice(0, 8)
                  : null
                return (
                  <div key={actor.id} className={`activity-row ${act.state}`}>
                    <button
                      type="button"
                      className="activity-row-main"
                      onClick={() => setInspectedActorId(actor.id)}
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
                        {isWorking ? t.workingStatus : t.wakingStatus}
                      </span>
                      <span className="activity-elapsed">({formatElapsed(act.startedAt)})</span>
                      {act.detail && (
                        <>
                          <span className="activity-sep">·</span>
                          <span className="activity-detail">{act.detail}</span>
                        </>
                      )}
                    </button>
                    {showThreadChip && act.threadId && (
                      <button
                        type="button"
                        className="activity-thread-chip"
                        onClick={() => setActiveThreadId(act.threadId)}
                      >
                        ↳ {threadTitle}
                      </button>
                    )}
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
                onUpdateComment={updateQuoteComment}
                onRemoveQuote={removeQuote}
              />
              <div className="mention-bar">
                <span>{t.mentionInChannel}</span>
                <button type="button" className="chip" onClick={() => insertMention('all')}>
                  @all
                </button>
                {(() => {
                  const usedHandles = new Set<string>()
                  const items: { id: string; token: string; presence: Actor['presence']; hasWatch: boolean }[] = []
                  if (activeThreadId) {
                    for (const a of threadActors) {
                      if (a.id === normalizedMe) continue
                      const h = a.threads.find((m) => m.threadId === activeThreadId)?.handle ?? a.handle
                      usedHandles.add(h)
                      items.push({
                        id: a.id,
                        token: h,
                        presence: a.presence,
                        hasWatch: a.presence === 'listening' || a.listeningOn.length > 0,
                      })
                    }
                  }
                  for (const a of channelActors) {
                    if (a.id === normalizedMe || items.some((x) => x.id === a.id)) continue
                    const h = handleOfInActiveChannel(a)
                    const token = activeThreadId && usedHandles.has(h) ? a.id : h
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
                onChange={setDraft}
                onSend={() => void handleSend()}
                sending={sending}
                canSendEmpty={pendingQuotes.length > 0}
                candidates={mentionCandidates}
                knownHandles={knownMentionHandles}
                t={t}
                placeholder={
                  isDmChannelId(activeChannelId)
                    ? t.dmPlaceholder
                    : activeThreadId
                      ? isCompactViewport
                        ? t.threadPlaceholderShort
                        : t.threadPlaceholderComposer
                      : isCompactViewport
                        ? t.channelPlaceholderShort(activeChannelId)
                        : t.channelPlaceholderComposer(activeChannelId)
                }
              />
            </>
          )}
        </div>
      </main>

      {showConnect && (
        <ConnectModal
          channelId={activeChannelId}
          threadId={connectThreadId}
          mcpPath={serverInfo?.mcpPath ?? '<path-to-tavola>/mcp/server.ts'}
          cliPath={serverInfo?.cliPath ?? '<path-to-tavola>/cli/tavola.ts'}
          t={t}
          onClose={() => {
            setShowConnect(false)
            setConnectThreadId(null)
          }}
        />
      )}

      {showChannelModal && activeChannel && activeChannel.kind === 'channel' && (
        <ChannelModal
          channel={activeChannel}
          globalMaxAgentTurns={settings.maxAgentTurns}
          t={t}
          onUpdate={async (input) => {
            try {
              await client.updateChannel({ id: activeChannel.id, ...input })
              setError(null)
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            }
          }}
          onDelete={async () => {
            try {
              await client.deleteChannel(activeChannel.id)
              setActiveChannelId('general')
              setError(null)
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            }
          }}
          onClose={() => setShowChannelModal(false)}
        />
      )}

      {showSettingsModal && (
        <SettingsModal
          settings={settings}
          feedWidth={feedWidth}
          t={t}
          onFeedWidthChange={setFeedWidth}
          onUpdate={async (maxAgentTurns) => {
            try {
              const res = await client.updateSettings({ maxAgentTurns })
              setSettings(res.settings)
              setError(null)
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            }
          }}
          onClose={() => setShowSettingsModal(false)}
        />
      )}

      {inspectedActor && (
        <ActorModal
          actor={inspectedActor}
          activeChannelId={activeChannelId}
          activeThreadId={activeThreadId}
          t={t}
          onSelectChannel={(id) => setActiveChannelId(id)}
          onSelectThread={(channelId, threadId) => {
            if (channelId === activeChannelId) {
              openThreadView(threadId)
            } else {
              setPendingThreadId(threadId)
              setActiveChannelId(channelId)
            }
          }}
          onMention={(m) => insertMention(m)}
          onDisconnect={async ({ leaveChannel, leaveThread }) => {
            try {
              await client.disconnectActors({
                actorId: inspectedActor.id,
                channel: activeChannelId,
                threadId: activeThreadId ?? undefined,
                leaveChannel,
                leaveThread,
              })
              setError(null)
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            }
          }}
          onClose={() => setInspectedActorId(null)}
        />
      )}
    </div>
  )
}
