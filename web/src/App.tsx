import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
import {
  isAndroidApp,
  isDesktopApp,
  isDesktopMac,
  openAndroidServerSettings,
  sendDesktopNotification,
  syncAndroidHandle,
} from './desktop.ts'
import { DownloadIcon } from './icons.tsx'
import { getMessages, loadInitialLocale } from './i18n.ts'
import type { Locale } from './i18n.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { QuoteTray, SelectionQuotePopover } from './QuoteUi.tsx'
import type { PendingQuoteInput } from './QuoteUi.tsx'
import { SemanticFeed } from './SemanticFeed.tsx'
import type { SemanticFeedHandle } from './SemanticFeed.tsx'
import { SettingsModal } from './SettingsModal.tsx'
import type { FeedWidthMode } from './SettingsModal.tsx'
import { TavolaLogo } from './TavolaLogo.tsx'
import { ThreadPane } from './ThreadPane.tsx'
import type { ThreadPaneMode } from './ThreadPane.tsx'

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

const loadThreadViewMode = (): ThreadPaneMode => {
  try {
    const saved = localStorage.getItem('tavola:thread-view-mode')
    if (saved === 'side' || saved === 'full') return saved
  } catch {
    // Storage unavailable.
  }
  return 'side'
}

const loadThreadDrawerWidth = (): number => {
  try {
    const raw = localStorage.getItem('tavola:thread-drawer-width')
    const n = raw ? Number.parseInt(raw, 10) : NaN
    if (Number.isFinite(n) && n >= 340 && n <= 820) return n
  } catch {
    // Storage unavailable.
  }
  return 480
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
  const [threadDraft, setThreadDraft] = useState('')
  const [threadPendingQuotes, setThreadPendingQuotes] = useState<DraftQuote[]>([])
  const [threadFocusKey, setThreadFocusKey] = useState(0)
  const [threadViewMode, setThreadViewMode] = useState<ThreadPaneMode>(loadThreadViewMode)
  const [threadDrawerWidth, setThreadDrawerWidth] = useState<number>(loadThreadDrawerWidth)
  const [resizingDrawer, setResizingDrawer] = useState(false)
  const [sending, setSending] = useState(false)
  const [addingChannel, setAddingChannel] = useState(false)
  const [newChannelName, setNewChannelName] = useState('')
  const [showConnect, setShowConnect] = useState(false)
  const [connectThreadId, setConnectThreadId] = useState<string | null>(null)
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
  const [isCompactViewport, setIsCompactViewport] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 780px)').matches,
  )
  const [isNarrowSplit, setIsNarrowSplit] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 960px)').matches,
  )
  const [rosterScope, setRosterScope] = useState<'channel' | 'all'>('channel')
  const [inspectedActorId, setInspectedActorId] = useState<string | null>(null)
  const [threadReadSeq, setThreadReadSeq] = useState<Record<string, number>>(() =>
    loadNumberMap('tavola:thread-read-seq'),
  )
  const [channelReadSeq, setChannelReadSeq] = useState<Record<string, number>>(() =>
    loadNumberMap('tavola:channel-read-seq'),
  )
  const [channelUnreadCounts, setChannelUnreadCounts] = useState<Record<string, number>>({})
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
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const channelScrollAnchorRef = useRef<
    | { pinnedToBottom: true }
    | { pinnedToBottom: false; msgId: string; edge: 'top' | 'bottom'; offset: number }
    | null
  >(null)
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
      localStorage.setItem('tavola:thread-read-seq', JSON.stringify(threadReadSeq))
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [threadReadSeq])

  useEffect(() => {
    try {
      localStorage.setItem('tavola:thread-view-mode', threadViewMode)
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [threadViewMode])

  useEffect(() => {
    try {
      localStorage.setItem('tavola:thread-drawer-width', String(threadDrawerWidth))
    } catch {
      // Storage unavailable in private contexts.
    }
  }, [threadDrawerWidth])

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
    const mqCompact = window.matchMedia('(max-width: 780px)')
    const mqSplit = window.matchMedia('(max-width: 960px)')
    const onCompact = (e: MediaQueryListEvent) => setIsCompactViewport(e.matches)
    const onSplit = (e: MediaQueryListEvent) => setIsNarrowSplit(e.matches)
    setIsCompactViewport(mqCompact.matches)
    setIsNarrowSplit(mqSplit.matches)
    mqCompact.addEventListener('change', onCompact)
    mqSplit.addEventListener('change', onSplit)
    return () => {
      mqCompact.removeEventListener('change', onCompact)
      mqSplit.removeEventListener('change', onSplit)
    }
  }, [])

  useEffect(() => {
    setPendingQuotes([])
    setExpandedInlineIds(new Set())
  }, [activeChannelId])

  useEffect(() => {
    setThreadPendingQuotes([])
    setThreadDraft('')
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
      openThreadView(threadRootId)
      return
    }
    changeZoomLevel(4, { anchorId: messageId, flash: true })
  }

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
          const grouped = groupChannelThreads(res.messages)
          setThreadReadSeq((prev) => {
            let changed = false
            const next = { ...prev }
            for (const g of grouped) {
              if (g.replies.length > 0 && next[g.root.id] === undefined) {
                next[g.root.id] = g.latestSeq
                changed = true
              }
            }
            return changed ? next : prev
          })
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

  const activeThreadMessages = useMemo(() => {
    if (!activeThreadId) return []
    return messages.filter((m) => m.id === activeThreadId || m.threadId === activeThreadId)
  }, [messages, activeThreadId])

  useEffect(() => {
    if (!activeThreadId || activeThreadMessages.length === 0) return
    const latest = activeThreadMessages[activeThreadMessages.length - 1]!.seq
    setThreadReadSeq((prev) =>
      (prev[activeThreadId] ?? 0) >= latest ? prev : { ...prev, [activeThreadId]: latest },
    )
  }, [activeThreadId, activeThreadMessages])

  const rootCount = threadGroups.length

  useEffect(() => {
    const el = feedRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [rootCount, activeChannelId])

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

  const channelActivities = useMemo(() => {
    return actors
      .filter((a) => {
        if (!a.activity || (a.presence !== 'working' && a.presence !== 'waking')) return false
        const act = a.activity
        if (act.channelId === activeChannelId) return true
        if (!act.channelId && !act.threadId) {
          return a.channels.some((m) => m.channelId === activeChannelId)
        }
        return false
      })
      .sort((a, b) => (a.activity?.startedAt ?? 0) - (b.activity?.startedAt ?? 0))
  }, [actors, activeChannelId])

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

  const handleSaveThreadSummary = async (title: string, summary: string) => {
    if (!activeThreadId || savingThread) return
    setSavingThread(true)
    setError(null)
    try {
      await client.updateThread({
        threadId: activeThreadId,
        title,
        summary,
        updatedBy: normalizedMe,
      })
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
    if (!candidate) return
    const threadMem = candidate.threads.find((m) => m.threadId === activeThreadId)
    const mention = threadMem?.handle ?? handleOfInActiveChannel(candidate)
    setThreadDraft(t.summarizePrompt(mention))
    setThreadFocusKey((k) => k + 1)
  }

  const channelUnread = (ch: Channel): { isUnread: boolean; count: number } => {
    if (ch.id === activeChannelId) return { isUnread: false, count: 0 }
    const live = channelUnreadCounts[ch.id] ?? 0
    if (live > 0) return { isUnread: true, count: live }
    const seen = channelReadSeq[ch.id]
    if (seen !== undefined && ch.lastSeq > seen) return { isUnread: true, count: 0 }
    return { isUnread: false, count: 0 }
  }

  const captureChannelScrollAnchor = (preferredMsgId?: string) => {
    const feed = feedRef.current
    if (!feed) return
    const feedRect = feed.getBoundingClientRect()
    if (feedRect.height <= 0) return

    const escapeId = (id: string) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id

    let targetEl: HTMLElement | null = null
    if (preferredMsgId) {
      targetEl = feed.querySelector<HTMLElement>(
        `.sz-msg-row[data-zoom-anchor="${escapeId(preferredMsgId)}"]`,
      )
    }

    if (!targetEl) {
      if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 24) {
        channelScrollAnchorRef.current = { pinnedToBottom: true }
        return
      }
      const centerY = feedRect.top + feedRect.height * 0.45
      let bestDist = Infinity
      for (const el of feed.querySelectorAll<HTMLElement>('.sz-msg-row[data-zoom-anchor]')) {
        const r = el.getBoundingClientRect()
        if (r.height < 2) continue
        if (r.bottom < feedRect.top || r.top > feedRect.bottom) continue
        const dist = Math.abs(r.top + r.height * 0.5 - centerY)
        if (dist < bestDist) {
          bestDist = dist
          targetEl = el
        }
      }
    }

    const msgId = targetEl?.dataset.zoomAnchor
    if (!targetEl || !msgId) return

    const rect = targetEl.getBoundingClientRect()
    // If the message's top is scrolled above the viewport (e.g. a long root message whose
    // bottom tucked thread bar the user just clicked), anchor to its bottom edge so the
    // clicked thread bar stays locked at the exact same pixel Y when the pane narrows!
    const useBottom = rect.top < feedRect.top + 8 && rect.bottom <= feedRect.bottom + 80
    channelScrollAnchorRef.current = {
      pinnedToBottom: false,
      msgId,
      edge: useBottom ? 'bottom' : 'top',
      offset: (useBottom ? rect.bottom : rect.top) - feedRect.top,
    }
  }

  const openThreadView = (rootId: string) => {
    captureChannelScrollAnchor(rootId)
    setActiveThreadId(rootId)
    setThreadFocusKey((k) => k + 1)
    const group = threadGroups.find((g) => g.root.id === rootId)
    if (group) {
      setThreadReadSeq((prev) => ({
        ...prev,
        [rootId]: Math.max(prev[rootId] ?? 0, group.latestSeq),
      }))
    }
  }

  const closeThreadView = () => {
    captureChannelScrollAnchor()
    setActiveThreadId(null)
  }

  const toggleThreadPaneMode = () => {
    captureChannelScrollAnchor(activeThreadId ?? undefined)
    setThreadViewMode((prev) => (prev === 'side' ? 'full' : 'side'))
  }

  const startResizeDrawer = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    setResizingDrawer(true)
    const onMove = (ev: PointerEvent) => {
      const maxW = Math.min(820, Math.round(window.innerWidth * 0.68))
      const next = Math.max(340, Math.min(maxW, Math.round(window.innerWidth - ev.clientX)))
      setThreadDrawerWidth(next)
    }
    const onUp = () => {
      setResizingDrawer(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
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

    for (const actor of channelActors) {
      if (actor.id === normalizedMe || addedActorIds.has(actor.id)) continue
      const h = handleOfInActiveChannel(actor)
      seenHandles.add(h)
      addedActorIds.add(actor.id)
      list.push({
        key: actor.id,
        handle: h,
        provider: actor.provider,
        presence: actor.presence,
        subtitle: actor.sessionName || actor.id,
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
  }, [channelActors, actors, activeChannelId, normalizedMe, t.allInChannelSub])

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

  const addThreadQuote = (input: PendingQuoteInput) => {
    const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    setThreadPendingQuotes((prev) => [...prev, { ...input, id }])
  }

  const updateThreadQuoteComment = (id: string, comment: string) => {
    setThreadPendingQuotes((prev) => prev.map((q) => (q.id === id ? { ...q, comment } : q)))
  }

  const removeThreadQuote = (id: string) => {
    setThreadPendingQuotes((prev) => prev.filter((q) => q.id !== id))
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
        threadId: null,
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

  const handleSendThread = async (extraQuote?: PendingQuoteInput) => {
    if (!activeThreadId) return
    const quotesToSend: DraftQuote[] = extraQuote
      ? [...threadPendingQuotes, { ...extraQuote, id: 'q_now' }]
      : threadPendingQuotes
    const body =
      quotesToSend.length > 0
        ? formatQuotedReply(quotesToSend, threadDraft, normalizedMe)
        : threadDraft.trim()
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
      setThreadDraft('')
      setThreadPendingQuotes([])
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

  const effectiveThreadMode: ThreadPaneMode = isNarrowSplit ? 'full' : threadViewMode
  const showFullThreadOnly = activeThreadId !== null && effectiveThreadMode === 'full'
  const showSideThreadDrawer = activeThreadId !== null && effectiveThreadMode === 'side'

  useLayoutEffect(() => {
    const anchor = channelScrollAnchorRef.current
    if (!anchor || showFullThreadOnly) return
    const feed = feedRef.current
    if (!feed) return
    channelScrollAnchorRef.current = null

    if (anchor.pinnedToBottom) {
      feed.scrollTop = feed.scrollHeight
      return
    }
    const escapeId = (id: string) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id
    const el = feed.querySelector<HTMLElement>(
      `.sz-msg-row[data-zoom-anchor="${escapeId(anchor.msgId)}"]`,
    )
    if (!el) return
    const feedRect = feed.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const currentOffset = (anchor.edge === 'bottom' ? rect.bottom : rect.top) - feedRect.top
    const delta = currentOffset - anchor.offset
    if (Math.abs(delta) > 0.5) {
      feed.scrollTop += delta
    }
  }, [showSideThreadDrawer, showFullThreadOnly])

  const insertMention = (handle: string) => {
    const targetSetter = activeThreadId ? setThreadDraft : setDraft
    targetSetter((prev) => {
      const prefix = prev.length === 0 || prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' '
      return `${prev}${prefix}@${handle} `
    })
  }

  const insertChannelMention = (handle: string) => {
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
            {!showFullThreadOnly && (
              <>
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
              </>
            )}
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

        <div className={`workspace-split ${resizingDrawer ? 'is-resizing' : ''}`}>
          {!showFullThreadOnly && (
            <div className="channel-pane">
              <div className={`feed zoom-feed-${zoomLevel}`} ref={feedRef}>
                {messages.length === 0 ? (
                  <div className="empty-state">
                    <h2>{t.emptyTitle}</h2>
                    <p>
                      {t.emptyLead} <strong>{t.connectAgentBtn}</strong> {t.emptyTail}
                    </p>
                  </div>
                ) : (
                  <SemanticFeed
                    key={`channel:${activeChannelId}`}
                    ref={semanticFeedRef}
                    feedRef={feedRef}
                    zoomLevel={zoomLevel}
                    activeThreadId={null}
                    openThreadId={activeThreadId}
                    compact={showSideThreadDrawer}
                    viewerId={normalizedMe}
                    visibleMessages={messages}
                    groupedThreads={threadGroups}
                    threadMetaById={threadById}
                    actorById={actorById}
                    actors={actors}
                    threadReadSeq={threadReadSeq}
                    expandedInlineIds={expandedInlineIds}
                    highlightedMessageId={highlightedMessageId}
                    exporting={exporting}
                    locale={locale}
                    t={t}
                    onZoomLevelChange={setZoomLevel}
                    onToggleInlineExpand={toggleInlineExpand}
                    onZoomToMessage={zoomToMessage}
                    onOpenThread={openThreadView}
                    onInspectActor={(id) => setInspectedActorId(id)}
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
                {channelActivities.length > 0 && (
                  <div className="activity-bar" role="status" aria-live="polite">
                    {channelActivities.map((actor) => {
                      const act = actor.activity!
                      const handle = handleOfInActiveChannel(actor)
                      const isWorking = act.state === 'working'
                      const showThreadChip = act.threadId !== null && act.threadId !== activeThreadId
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
                              onClick={() => openThreadView(act.threadId!)}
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
                      <button
                        type="button"
                        className="chip"
                        onClick={() => insertChannelMention('all')}
                      >
                        @all
                      </button>
                      {channelActors
                        .filter((a) => a.id !== normalizedMe)
                        .map((a) => {
                          const token = handleOfInActiveChannel(a)
                          const hasWatch = a.presence === 'listening' || a.listeningOn.length > 0
                          return (
                            <button
                              key={a.id}
                              type="button"
                              className="chip"
                              onClick={() => insertChannelMention(token)}
                            >
                              @{token}
                              {a.presence === 'working' || a.presence === 'waking' ? (
                                <span className={`chip-dot presence-dot ${a.presence}`} />
                              ) : hasWatch ? (
                                ' ●'
                              ) : (
                                ''
                              )}
                            </button>
                          )
                        })}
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
                          : isCompactViewport || showSideThreadDrawer
                            ? t.channelPlaceholderShort(activeChannelId)
                            : t.channelPlaceholderComposer(activeChannelId)
                      }
                    />
                  </>
                )}
              </div>
            </div>
          )}

          {showSideThreadDrawer && (
            <div
              className="split-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={t.threadDrawerResize}
              title={t.threadDrawerResize}
              onPointerDown={startResizeDrawer}
            />
          )}

          {activeThreadId && (
            <ThreadPane
              channelId={activeChannelId}
              threadId={activeThreadId}
              mode={effectiveThreadMode}
              canToggleMode={!isNarrowSplit}
              widthPx={showSideThreadDrawer ? threadDrawerWidth : undefined}
              messages={activeThreadMessages}
              threadMeta={activeThreadMeta ?? undefined}
              actors={actors}
              threadActors={threadActors}
              channelActors={channelActors}
              actorById={actorById}
              threadMetaById={threadById}
              viewerId={normalizedMe}
              isReadOnlyDm={isReadOnlyDm}
              isCompactViewport={isCompactViewport}
              sending={sending}
              savingThread={savingThread}
              exporting={exporting}
              focusComposerKey={threadFocusKey}
              activityNow={activityNow}
              locale={locale}
              t={t}
              draft={threadDraft}
              onDraftChange={setThreadDraft}
              pendingQuotes={threadPendingQuotes}
              onAddQuote={addThreadQuote}
              onUpdateQuoteComment={updateThreadQuoteComment}
              onRemoveQuote={removeThreadQuote}
              onSend={handleSendThread}
              onClose={closeThreadView}
              onToggleMode={toggleThreadPaneMode}
              onConnectAgent={() => {
                setConnectThreadId(activeThreadId)
                setShowConnect(true)
              }}
              onAskSummarize={handleAskSummarize}
              onSaveSummary={handleSaveThreadSummary}
              onToggleStatus={handleToggleThreadStatus}
              onInspectActor={(id) => setInspectedActorId(id)}
              buildMarkdown={buildMarkdown}
              onDownload={(id) => void handleDownload(id)}
              onCopied={handleCopied}
            />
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
