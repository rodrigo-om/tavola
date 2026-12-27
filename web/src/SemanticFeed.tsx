import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { threadUnreadCount, type ThreadGroup } from '../../shared/threads.ts'
import type { Actor, Message, Provider, ThreadMeta, ZoomLevel } from '../../shared/types.ts'
import {
  analyzeBody,
  groupMessagesIntoBeats,
  localDayKey,
  mentionsViewer,
  resolveGist,
  resolveTldr,
} from '../../shared/zoom.ts'
import { CopyButton } from './CopyButton.tsx'
import type { Locale, Messages } from './i18n.ts'
import { renderMarkdown } from './markdown.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { ThreadMenu } from './ThreadMenu.tsx'

export type SemanticFeedHandle = {
  animateTo: (
    nextLevel: ZoomLevel,
    opts?: { anchorId?: string; focalClientY?: number; instant?: boolean },
  ) => void
  scrollToMessage: (messageId: string) => void
}

type SemanticFeedProps = {
  feedRef: React.RefObject<HTMLDivElement | null>
  zoomLevel: ZoomLevel
  allowZoom?: boolean
  activeThreadId: string | null
  openThreadId?: string | null
  compact?: boolean
  viewerId: string
  visibleMessages: readonly Message[]
  groupedThreads: readonly ThreadGroup[]
  threadMetaById: ReadonlyMap<string, ThreadMeta>
  actorById: ReadonlyMap<string, Actor>
  actors: readonly Actor[]
  threadReadSeq?: Readonly<Record<string, number>>
  expandedInlineIds: ReadonlySet<string>
  highlightedMessageId: string | null
  exporting: boolean
  locale: Locale
  t: Messages
  onZoomLevelChange: (level: ZoomLevel) => void
  onToggleInlineExpand: (messageId: string) => void
  onZoomToMessage: (messageId: string, threadRootId?: string) => void
  onOpenThread: (threadId: string) => void
  onInspectActor: (actorId: string) => void
  buildMarkdown: (threadId: string | null) => Promise<string>
  onDownload: (threadId: string | null) => void
  onCopied: (text: string) => void
}

type BubbleMetrics = {
  w4: number
  h4: number
  w3: number
  h3: number
  w2: number
  h2: number
}

type CachedRow = {
  id: string
  groupId: string
  rowEl: HTMLElement
  bubble: HTMLElement
  l4: HTMLElement
  l3: HTMLElement
  l2: HTMLElement
  side: HTMLElement | null
  isHuman: boolean
  m: BubbleMetrics
  wasVisible: boolean
  everVisible: boolean
}

type CachedGroup = {
  id: string
  groupEl: HTMLElement
  headerEl: HTMLElement | null
  outcomeEl: HTMLElement | null
  msgsWrap: HTMLElement | null
  threadExpanded: HTMLElement | null
  threadRail: HTMLElement | null
  chromes: HTMLElement[]
  isThread: boolean
  isResolved: boolean
  hasTitle: boolean
  headH: number
  outcomeH: number
  chromeH: number
  wasCardLike: boolean
}

type CachedDaySep = {
  el: HTMLElement
  h: number
}

type AnchorState = {
  msgId: string
  groupId: string
  rowIndex: number
  rowEl: HTMLElement | null
  groupEl: HTMLElement | null
  targetTop: number
  pinnedToBottom: boolean
}

type MorphSessionEnv = {
  reduced: boolean
  dark: boolean
  accentRgb: [number, number, number]
  feedHeight: number
}

type UnifiedGroup =
  | {
      kind: 'thread'
      id: string
      dayKey: string
      ts: number
      group: ThreadGroup
      meta: ThreadMeta | undefined
      messages: readonly Message[]
      title: string
      youCount: number
      providers: readonly Provider[]
      paused: boolean
      outcomeKind: 'summary' | 'latest' | 'none'
      outcomeText: string
      outcomeMessage: Message | null
    }
  | {
      kind: 'beat'
      id: string
      dayKey: string
      ts: number
      messages: readonly Message[]
      title: string
      leadProvider: Provider
      youCount: number
      providers: readonly Provider[]
      paused: boolean
      outcomeKind: 'latest' | 'none'
      outcomeText: string
      outcomeMessage: Message | null
    }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

const formatTime = (ts: number, locale: Locale) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })

const formatShortTime = (ts: number, locale: Locale) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })

const previewText = (body: string, maxLen = 110): string => {
  const clean = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

const formatDayHeading = (ts: number, locale: Locale, t: Messages): string => {
  const key = localDayKey(ts)
  const now = Date.now()
  if (key === localDayKey(now)) return t.zoomToday
  if (key === localDayKey(now - 86_400_000)) return t.zoomYesterday
  const d = new Date(ts)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleDateString(
    locale,
    sameYear
      ? { day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' },
  )
}

const hasExtraDetail = (msg: Message, tldr: string, codeBlockCount: number): boolean =>
  codeBlockCount > 0 || msg.body.trim().length > tldr.length + 28 || msg.body.includes('\n\n')

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

const parseAccentRgb = (): [number, number, number] => {
  if (typeof window === 'undefined') return [59, 99, 246]
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim()
  const parts = raw.split(',').map((s) => Number.parseInt(s.trim(), 10))
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return [parts[0]!, parts[1]!, parts[2]!]
  }
  return [59, 99, 246]
}

const isDarkThemeActive = (): boolean => {
  if (typeof window === 'undefined') return false
  const attr = document.documentElement.getAttribute('data-theme')
  if (attr === 'dark') return true
  if (attr === 'light') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export const SemanticFeed = forwardRef<SemanticFeedHandle, SemanticFeedProps>(function SemanticFeed(
  {
    feedRef,
    zoomLevel,
    allowZoom = true,
    activeThreadId,
    openThreadId = null,
    compact = false,
    viewerId,
    visibleMessages,
    groupedThreads,
    threadMetaById,
    actorById,
    actors,
    threadReadSeq = {},
    expandedInlineIds,
    highlightedMessageId,
    exporting,
    locale,
    t,
    onZoomLevelChange,
    onToggleInlineExpand,
    onZoomToMessage,
    onOpenThread,
    onInspectActor,
    buildMarkdown,
    onDownload,
    onCopied,
  },
  ref,
) {
  const stageRef = useRef<HTMLDivElement | null>(null)

  // Live continuous physics state (zero React renders during morph!)
  const currentZoomRef = useRef<number>(zoomLevel)
  const targetZoomRef = useRef<number>(zoomLevel)
  const velocityRef = useRef<number>(0)
  const rawGestureZoomRef = useRef<number>(zoomLevel)
  const isScrubbingRef = useRef<boolean>(false)
  const isMorphingRef = useRef<boolean>(false)
  const rafIdRef = useRef<number | null>(null)
  const lastFrameTsRef = useRef<number>(0)
  const reportedLevelRef = useRef<ZoomLevel>(zoomLevel)
  const hoveredMsgRef = useRef<{ id: string; ts: number } | null>(null)
  const anchorRef = useRef<AnchorState | null>(null)
  const onZoomLevelChangeRef = useRef(onZoomLevelChange)
  onZoomLevelChangeRef.current = onZoomLevelChange

  // Direct DOM caches built once per morph session (zero querySelector/getComputedStyle per frame!)
  const cachedRowsRef = useRef<CachedRow[]>([])
  const cachedGroupsRef = useRef<CachedGroup[]>([])
  const cachedDaySepsRef = useRef<CachedDaySep[]>([])
  const morphEnvRef = useRef<MorphSessionEnv>({
    reduced: false,
    dark: false,
    accentRgb: [59, 99, 246],
    feedHeight: 800,
  })

  // Build unified persistent groups for both channel view and thread view.
  const unifiedGroups = useMemo<UnifiedGroup[]>(() => {
    if (activeThreadId) {
      return groupMessagesIntoBeats(visibleMessages).map((beat) => ({
        kind: 'beat' as const,
        id: beat.id,
        dayKey: beat.dayKey,
        ts: beat.startedAt,
        messages: beat.messages,
        title: beat.leadGist,
        leadProvider: beat.leadMessage.authorProvider,
        youCount: beat.messages.filter((m) => mentionsViewer(m, viewerId)).length,
        providers: beat.participants.map((p) => p.provider),
        paused: beat.lastMessage.loopSuppressed,
        outcomeKind: beat.messages.length > 1 ? ('latest' as const) : ('none' as const),
        outcomeText: beat.lastGist,
        outcomeMessage: beat.messages.length > 1 ? beat.lastMessage : null,
      }))
    }

    const entries: UnifiedGroup[] = []
    let standaloneBuf: Message[] = []
    const flushStandalone = () => {
      if (standaloneBuf.length === 0) return
      for (const beat of groupMessagesIntoBeats(standaloneBuf)) {
        entries.push({
          kind: 'beat',
          id: beat.id,
          dayKey: beat.dayKey,
          ts: beat.startedAt,
          messages: beat.messages,
          title: beat.leadGist,
          leadProvider: beat.leadMessage.authorProvider,
          youCount: beat.messages.filter((m) => mentionsViewer(m, viewerId)).length,
          providers: beat.participants.map((p) => p.provider),
          paused: beat.lastMessage.loopSuppressed,
          outcomeKind: beat.messages.length > 1 ? 'latest' : 'none',
          outcomeText: beat.lastGist,
          outcomeMessage: beat.messages.length > 1 ? beat.lastMessage : null,
        })
      }
      standaloneBuf = []
    }

    for (const group of groupedThreads) {
      const meta = threadMetaById.get(group.root.id)
      const hasThreadMembers = actors.some((a) =>
        a.threads.some((m) => m.threadId === group.root.id),
      )
      if (group.replies.length > 0 || meta || hasThreadMembers) {
        flushStandalone()
        const allMsgs = [group.root, ...group.replies]
        const lastMsg = allMsgs[allMsgs.length - 1]!
        const seen = new Set<Provider>()
        const providers: Provider[] = []
        let youCount = 0
        for (const m of allMsgs) {
          if (!seen.has(m.authorProvider)) {
            seen.add(m.authorProvider)
            providers.push(m.authorProvider)
          }
          if (mentionsViewer(m, viewerId)) youCount += 1
        }
        const title = meta?.title || resolveGist(group.root.body, group.root.gist, group.root.tldr)
        const outcomeKind = meta?.summary ? 'summary' : allMsgs.length > 1 ? 'latest' : 'none'
        const outcomeText = meta?.summary
          ? resolveTldr(meta.summary, undefined, 240)
          : allMsgs.length > 1
            ? resolveGist(lastMsg.body, lastMsg.gist, lastMsg.tldr)
            : ''
        entries.push({
          kind: 'thread',
          id: `thread:${group.root.id}`,
          dayKey: localDayKey(lastMsg.createdAt),
          ts: lastMsg.createdAt,
          group,
          meta,
          messages: allMsgs,
          title,
          youCount,
          providers,
          paused: lastMsg.loopSuppressed,
          outcomeKind,
          outcomeText,
          outcomeMessage: outcomeKind === 'latest' ? lastMsg : null,
        })
      } else {
        standaloneBuf.push(group.root)
      }
    }
    flushStandalone()
    return entries
  }, [activeThreadId, visibleMessages, groupedThreads, threadMetaById, viewerId, actors])

  const msgToGroupIdRef = useRef<Map<string, string>>(new Map())
  useMemo(() => {
    const map = new Map<string, string>()
    for (const g of unifiedGroups) {
      for (const m of g.messages) map.set(m.id, g.id)
    }
    msgToGroupIdRef.current = map
  }, [unifiedGroups])

  // Clear all inline morph styles so resting levels use 100% native responsive CSS!
  const clearInlineMorphStyles = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    stage.classList.remove('is-morphing', 'is-measuring')

    const groups = cachedGroupsRef.current
    if (groups.length > 0) {
      for (const g of groups) {
        g.groupEl.classList.remove('is-card-like')
        g.groupEl.style.borderColor = ''
        g.groupEl.style.borderLeftColor = ''
        if (g.headerEl) {
          g.headerEl.style.height = ''
          g.headerEl.style.opacity = ''
        }
        if (g.outcomeEl) {
          g.outcomeEl.style.height = ''
          g.outcomeEl.style.opacity = ''
        }
        if (g.msgsWrap) {
          g.msgsWrap.style.gap = ''
          g.msgsWrap.style.padding = ''
        }
        if (g.threadExpanded) {
          g.threadExpanded.style.gap = ''
        }
        if (g.threadRail) {
          g.threadRail.style.width = ''
          g.threadRail.style.opacity = ''
          g.threadRail.style.padding = ''
          g.threadRail.style.overflow = ''
        }
        for (const chrome of g.chromes) {
          chrome.style.height = ''
          chrome.style.opacity = ''
          chrome.style.marginTop = ''
          chrome.style.overflow = ''
        }
      }
      cachedGroupsRef.current = []
    }

    const daySeps = cachedDaySepsRef.current
    if (daySeps.length > 0) {
      for (const d of daySeps) {
        d.el.style.height = ''
        d.el.style.opacity = ''
        d.el.style.margin = ''
        d.el.style.overflow = ''
      }
      cachedDaySepsRef.current = []
    }

    const rows = cachedRowsRef.current
    if (rows.length > 0) {
      for (const r of rows) {
        r.rowEl.style.height = ''
        r.rowEl.style.opacity = ''
        r.rowEl.style.overflow = ''
        if (r.everVisible) {
          r.bubble.style.width = ''
          r.bubble.style.height = ''
          r.bubble.style.borderRadius = ''
          r.bubble.style.backgroundColor = ''
          r.bubble.style.borderColor = ''
          for (const layer of [r.l4, r.l3, r.l2]) {
            layer.style.opacity = ''
            layer.style.filter = ''
            layer.style.visibility = ''
            layer.style.position = ''
            layer.style.pointerEvents = ''
            layer.style.color = ''
          }
          if (r.side) {
            r.side.style.opacity = ''
            r.side.style.display = ''
          }
        }
      }
      cachedRowsRef.current = []
    }
  }, [])

  // Build DOM cache + measure every bubble & group in ONE pure read-only pass (zero layout thrashing!)
  const prepareMorphCache = useCallback(() => {
    const stage = stageRef.current
    const feed = feedRef.current
    if (!stage || !feed) return

    const colW = stage.clientWidth || 920
    const isNarrow = compact || (typeof window !== 'undefined' && window.innerWidth <= 780)

    const maxAgent4 = isNarrow ? colW : Math.min(colW, Math.round(colW * 0.88))
    const maxHuman4 = isNarrow ? Math.round(colW * 0.92) : Math.min(760, Math.round(colW * 0.80))
    const maxAgent3 = isNarrow ? colW : Math.min(colW, Math.round(colW * 0.84))
    const maxHuman3 = isNarrow ? Math.round(colW * 0.90) : Math.min(700, Math.round(colW * 0.74))
    const maxScan = isNarrow ? Math.round(colW * 0.88) : Math.min(780, Math.round(colW * 0.82))

    morphEnvRef.current = {
      reduced: prefersReducedMotion(),
      dark: isDarkThemeActive(),
      accentRgb: parseAccentRgb(),
      feedHeight: feed.clientHeight || 800,
    }

    stage.style.setProperty('--sz-w4-agent', `${maxAgent4}px`)
    stage.style.setProperty('--sz-w4-human', `${maxHuman4}px`)
    stage.style.setProperty('--sz-w3-agent', `${maxAgent3}px`)
    stage.style.setProperty('--sz-w3-human', `${maxHuman3}px`)
    stage.style.setProperty('--sz-w2-max', `${maxScan}px`)

    stage.classList.add('is-measuring')

    const rows: CachedRow[] = []
    const groups: CachedGroup[] = []

    for (const rowEl of stage.querySelectorAll<HTMLElement>('.sz-msg-row')) {
      const id = rowEl.dataset.zoomAnchor
      if (!id) continue
      const bubble = rowEl.querySelector<HTMLElement>(':scope > .sz-bubble')
      if (!bubble) continue
      const l4 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-4')
      const l3 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-3')
      const l2 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-2')
      if (!l4 || !l3 || !l2) continue
      const side = rowEl.querySelector<HTMLElement>(':scope > .sz-side-meta')

      const isHuman = rowEl.classList.contains('is-human')
      const w4 = Math.max(80, Math.min(isHuman ? maxHuman4 : maxAgent4, Math.ceil(l4.offsetWidth) + 2))
      const h4 = Math.max(36, Math.ceil(l4.offsetHeight) + 2)
      const w3 = Math.max(80, Math.min(isHuman ? maxHuman3 : maxAgent3, Math.ceil(l3.offsetWidth) + 2))
      const h3 = Math.max(32, Math.ceil(l3.offsetHeight) + 2)
      const w2 = Math.max(72, Math.min(maxScan, Math.ceil(l2.offsetWidth) + 4))
      const h2 = Math.max(28, Math.ceil(l2.offsetHeight) + 2)

      rows.push({
        id,
        groupId: msgToGroupIdRef.current.get(id) ?? '',
        rowEl,
        bubble,
        l4,
        l3,
        l2,
        side,
        isHuman,
        m: { w4, h4, w3, h3, w2, h2 },
        wasVisible: false,
        everVisible: false,
      })
    }

    for (const groupEl of stage.querySelectorAll<HTMLElement>('.sz-group')) {
      const gid = groupEl.dataset.groupId
      if (!gid) continue
      const headerEl = groupEl.querySelector<HTMLElement>(':scope > .sz-group-header')
      const headInner = headerEl?.querySelector<HTMLElement>(':scope > .sz-group-header-inner')
      const outcomeEl = groupEl.querySelector<HTMLElement>(':scope > .sz-group-outcome')
      const outInner = outcomeEl?.querySelector<HTMLElement>(':scope > .sz-group-outcome-inner')
      const msgsWrap = groupEl.querySelector<HTMLElement>(':scope > .sz-group-messages')
      const threadExpanded = msgsWrap?.querySelector<HTMLElement>(':scope > .sz-thread-expanded') ?? null
      const threadRail = threadExpanded?.querySelector<HTMLElement>(':scope > .sz-thread-rail') ?? null
      const chromes = [...groupEl.querySelectorAll<HTMLElement>('.sz-full-chrome')]
      const chromeInner = groupEl.querySelector<HTMLElement>('.sz-full-chrome-inner')

      groups.push({
        id: gid,
        groupEl,
        headerEl,
        outcomeEl,
        msgsWrap,
        threadExpanded,
        threadRail,
        chromes,
        isThread: groupEl.dataset.groupKind === 'thread',
        isResolved: groupEl.classList.contains('is-resolved'),
        hasTitle: groupEl.dataset.hasTitle === '1',
        headH: headInner ? Math.ceil(headInner.offsetHeight) : 0,
        outcomeH: outInner ? Math.ceil(outInner.offsetHeight) : 0,
        chromeH: chromeInner ? Math.ceil(chromeInner.offsetHeight) : 0,
        wasCardLike: false,
      })
    }

    const daySeps: CachedDaySep[] = []
    for (const el of stage.querySelectorAll<HTMLElement>('.sz-day-sep')) {
      daySeps.push({ el, h: Math.max(18, Math.ceil(el.offsetHeight) || 18) })
    }

    stage.classList.remove('is-measuring')

    cachedRowsRef.current = rows
    cachedGroupsRef.current = groups
    cachedDaySepsRef.current = daySeps
  }, [feedRef, compact])

  // Capture focal anchor right before a pinch or button transition begins (pure read pass!).
  const captureAnchor = useCallback(
    (opts?: { anchorId?: string; focalClientY?: number }) => {
      const feed = feedRef.current
      const stage = stageRef.current
      if (!feed || !stage) return

      const feedRect = feed.getBoundingClientRect()
      const hasExplicitY = opts?.focalClientY !== undefined
      const pinnedToBottom =
        !opts?.anchorId &&
        !hasExplicitY &&
        feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48

      const rows = cachedRowsRef.current
      if (pinnedToBottom) {
        const lastIdx = Math.max(0, rows.length - 1)
        const lastRow = rows[lastIdx]
        anchorRef.current = {
          msgId: lastRow?.id ?? '',
          groupId: lastRow?.groupId ?? '',
          rowIndex: lastIdx,
          rowEl: lastRow?.rowEl ?? null,
          groupEl: null,
          targetTop: feedRect.height - 60,
          pinnedToBottom: true,
        }
        return
      }

      const z = currentZoomRef.current
      let chosenMsgId = opts?.anchorId ?? ''

      if (
        !chosenMsgId &&
        !hasExplicitY &&
        hoveredMsgRef.current &&
        Date.now() - hoveredMsgRef.current.ts < 8000
      ) {
        chosenMsgId = hoveredMsgRef.current.id
      }

      const refY = hasExplicitY ? opts!.focalClientY! : feedRect.top + feedRect.height * 0.42

      if (!chosenMsgId) {
        if (z < 1.35) {
          let bestGroup: HTMLElement | null = null
          let bestDist = Infinity
          for (const g of cachedGroupsRef.current) {
            const r = g.groupEl.getBoundingClientRect()
            if (r.height < 2) continue
            const dist = Math.abs(r.top + r.height * 0.5 - refY)
            if (dist < bestDist) {
              bestDist = dist
              bestGroup = g.groupEl
            }
          }
          if (bestGroup?.dataset.leadMsgId) {
            chosenMsgId = bestGroup.dataset.leadMsgId
          }
        } else {
          let bestId = ''
          let bestDist = Infinity
          for (const row of rows) {
            const r = row.rowEl.getBoundingClientRect()
            if (r.height < 2) continue
            if (hasExplicitY && r.top <= refY && r.bottom >= refY) {
              bestId = row.id
              break
            }
            const dist = Math.abs(r.top + r.height * 0.5 - refY)
            if (dist < bestDist) {
              bestDist = dist
              bestId = row.id
            }
          }
          chosenMsgId = bestId
        }
      }

      if (!chosenMsgId) {
        anchorRef.current = null
        return
      }

      const rowIndex = Math.max(
        0,
        rows.findIndex((r) => r.id === chosenMsgId),
      )
      const cachedRow = rows[rowIndex]
      const groupId = cachedRow?.groupId ?? msgToGroupIdRef.current.get(chosenMsgId) ?? ''
      const cachedGroup = cachedGroupsRef.current.find((g) => g.id === groupId)

      const rowEl = cachedRow?.rowEl ?? null
      const groupEl = cachedGroup?.groupEl ?? null
      const targetEl = z < 1.35 && groupEl ? groupEl : rowEl ?? groupEl
      if (!targetEl) {
        anchorRef.current = null
        return
      }

      const rect = targetEl.getBoundingClientRect()
      const rawTop = rect.top - feedRect.top
      const clampedTop = opts?.anchorId
        ? clamp(rawTop, 40, Math.max(40, feedRect.height * 0.35))
        : clamp(rawTop, -rect.height * 0.5, feedRect.height - 32)

      anchorRef.current = {
        msgId: chosenMsgId,
        groupId,
        rowIndex,
        rowEl,
        groupEl,
        targetTop: clampedTop,
        pinnedToBottom: false,
      }
    },
    [feedRef],
  )

  // Apply one continuous frame of Variation A (True-Box Blur) with ZERO layout thrashing!
  const renderContinuousFrame = useCallback(
    (z: number) => {
      const feed = feedRef.current
      if (!feed) return

      const env = morphEnvRef.current
      const [ar, ag, ab] = env.accentRgb
      const maxBlur = env.reduced ? 0 : 4.8
      const rows = cachedRowsRef.current
      const groups = cachedGroupsRef.current
      const anchor = anchorRef.current

      // 1. Groups & day separators (integer-rounded to avoid subpixel compositor seams!)
      const headT = smoothstep(2.85, 2.05, z)
      const dayT = smoothstep(2.65, 2.05, z)
      const mapT = smoothstep(1.85, 1.0, z)
      const foldT = smoothstep(1.0, 1.85, z)
      const railT = smoothstep(2.15, 2.85, z) * foldT
      const chromeT = smoothstep(2.15, 2.85, z) * foldT
      const baseGap = lerp(6, 10, smoothstep(2, 4, z))
      const effectiveGap = Math.round(baseGap * foldT)
      const cardLike = mapT > 0.06
      const borderPct = Math.round(mapT * 100)
      const padStr =
        mapT > 0.04
          ? `${Math.round(lerp(0, 6, foldT))}px ${Math.round(lerp(0, 10, mapT))}px ${Math.round(lerp(0, 8, foldT))}px`
          : '0px'
      const gapStr = `${effectiveGap}px`
      const railWStr = `${Math.round(20 * railT)}px`
      const railGapStr = `${Math.round(8 * railT)}px`
      const railOpStr = railT.toFixed(3)
      const chromeOpStr = chromeT.toFixed(3)
      const chromeOvStr = chromeT < 0.99 ? 'hidden' : ''

      const daySeps = cachedDaySepsRef.current
      for (let di = 0; di < daySeps.length; di += 1) {
        const d = daySeps[di]!
        d.el.style.height = `${Math.round(d.h * dayT)}px`
        d.el.style.opacity = dayT.toFixed(3)
        d.el.style.margin = dayT > 0.02 ? `${Math.round(6 * dayT)}px 0 0` : '0px'
        d.el.style.overflow = 'hidden'
      }

      for (let gi = 0; gi < groups.length; gi += 1) {
        const g = groups[gi]!
        const effectiveHeadT =
          g.isThread && g.hasTitle ? Math.max(headT, smoothstep(3.8, 3.15, z)) : headT
        if (g.headerEl) {
          g.headerEl.style.height = `${Math.round(g.headH * effectiveHeadT)}px`
          g.headerEl.style.opacity = effectiveHeadT.toFixed(3)
        }
        if (cardLike !== g.wasCardLike) {
          g.groupEl.classList.toggle('is-card-like', cardLike)
          g.wasCardLike = cardLike
        }
        g.groupEl.style.borderColor =
          mapT > 0.01 ? `color-mix(in srgb, var(--border) ${borderPct}%, transparent)` : 'transparent'
        if (g.isThread && mapT > 0.01) {
          const accentVar = g.isResolved ? 'var(--listening)' : 'var(--accent)'
          g.groupEl.style.borderLeftColor = `color-mix(in srgb, ${accentVar} ${borderPct}%, transparent)`
        } else {
          g.groupEl.style.borderLeftColor = ''
        }

        if (g.outcomeEl && g.outcomeH > 0) {
          g.outcomeEl.style.height = `${Math.round(g.outcomeH * mapT)}px`
          g.outcomeEl.style.opacity = mapT.toFixed(3)
        }
        if (g.msgsWrap) {
          g.msgsWrap.style.gap = g.isThread ? '0px' : gapStr
          g.msgsWrap.style.padding = padStr
        }
        if (g.threadExpanded) {
          g.threadExpanded.style.gap = railGapStr
        }
        if (g.threadRail) {
          g.threadRail.style.width = railWStr
          g.threadRail.style.opacity = railOpStr
          g.threadRail.style.padding = railT > 0.05 ? '2px 0' : '0'
          g.threadRail.style.overflow = 'hidden'
        }
        for (let ci = 0; ci < g.chromes.length; ci += 1) {
          const chrome = g.chromes[ci]!
          chrome.style.height = `${Math.round(g.chromeH * chromeT)}px`
          chrome.style.opacity = chromeOpStr
          chrome.style.marginTop = '0px'
          chrome.style.overflow = chromeOvStr
        }
      }

      // 2. Pure-arithmetic visibility culling + bell-curve blur (zero low-opacity/high-blur FBO seam!)
      const isUpperBand = z >= 3
      const tBand = isUpperBand ? clamp(z - 3, 0, 1) : clamp(z - 2, 0, 1)
      const geoT = smoothstep(0, 1, tBand)
      const op4 = isUpperBand ? smoothstep(0.16, 0.88, tBand) : 0
      const op3 = isUpperBand ? 1 - smoothstep(0.12, 0.84, tBand) : smoothstep(0.20, 0.88, tBand)
      const op2 = isUpperBand ? 0 : 1 - smoothstep(0.14, 0.80, tBand)
      const sideOp = smoothstep(2.65, 2.1, z) * foldT
      const pillStrength = 1 - smoothstep(2.05, 2.75, z)
      const humanBgAlpha = lerp(env.dark ? 0.14 : 0.10, 1.0, pillStrength)
      const humanBorderAlpha = lerp(0.30, 0.0, pillStrength)
      const humanBgStr = `rgba(${ar}, ${ag}, ${ab}, ${humanBgAlpha.toFixed(3)})`
      const humanBorderStr = `rgba(${ar}, ${ag}, ${ab}, ${humanBorderAlpha.toFixed(3)})`
      const humanL2Color = pillStrength > 0.45 ? '#ffffff' : 'var(--text)'
      const foldOpStr = foldT.toFixed(3)
      const rowOvStr = foldT < 0.99 ? 'hidden' : 'visible'

      // Bell-curve blur peaks smoothly at op=0.5 and drops to 0 at op->0 and op->1,
      // preventing macOS Metal/Skia premultiplied-alpha 1px magenta seams at low opacity!
      const bellBlur = (op: number): string => {
        if (maxBlur <= 0 || op <= 0.04 || op >= 0.98) return 'none'
        const px = Math.round(4 * op * (1 - op) * maxBlur * 2) / 2
        return px >= 0.5 ? `blur(${px}px)` : 'none'
      }
      const blur4Str = bellBlur(op4)
      const blur3Str = bellBlur(op3)
      const blur2Str = bellBlur(op2)

      const visMargin = 700
      const viewTop = -visMargin
      const viewBottom = env.feedHeight + visMargin
      const anchorIdx = anchor ? clamp(anchor.rowIndex, 0, Math.max(0, rows.length - 1)) : 0
      const anchorY = anchor ? anchor.targetTop : env.feedHeight * 0.42

      const rowHeights = new Float32Array(rows.length)
      const rowVisible = new Uint8Array(rows.length)
      for (let i = 0; i < rows.length; i += 1) {
        const m = rows[i]!.m
        rowHeights[i] = isUpperBand ? lerp(m.h3, m.h4, geoT) : lerp(m.h2, m.h3, geoT)
      }

      if (rows.length > 0) {
        let yDown = anchorY
        for (let i = anchorIdx; i < rows.length; i += 1) {
          const effH = rowHeights[i]! * foldT
          const bot = yDown + effH
          if (bot >= viewTop && yDown <= viewBottom) rowVisible[i] = 1
          yDown = bot + effectiveGap
          if (yDown > viewBottom + 600) break
        }
        let yUp = anchorY
        for (let i = anchorIdx - 1; i >= 0; i -= 1) {
          const effH = rowHeights[i]! * foldT
          yUp -= effH + effectiveGap
          const bot = yUp + effH
          if (bot >= viewTop && yUp <= viewBottom) rowVisible[i] = 1
          if (bot < viewTop - 600) break
        }
      }

      // 3. Pure write pass (ZERO DOM reads inside the loop!)
      const applyLayer = (el: HTMLElement, op: number, blurStr: string) => {
        const vis = op > 0.025
        el.style.position = 'absolute'
        el.style.visibility = vis ? 'visible' : 'hidden'
        el.style.opacity = vis ? op.toFixed(3) : '0'
        el.style.pointerEvents = op > 0.6 ? 'auto' : 'none'
        el.style.filter = vis ? blurStr : 'none'
      }

      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!
        const h = Math.round(rowHeights[i]!)
        const effH = Math.round(h * foldT)
        r.rowEl.style.height = `${effH}px`
        r.rowEl.style.opacity = foldOpStr
        r.rowEl.style.overflow = rowOvStr

        const isVis = rowVisible[i] === 1
        if (!isVis) {
          if (r.wasVisible) {
            r.l4.style.filter = 'none'
            r.l3.style.filter = 'none'
            r.l2.style.filter = 'none'
            r.wasVisible = false
          }
          continue
        }

        r.wasVisible = true
        r.everVisible = true
        const m = r.m
        const w = Math.round(isUpperBand ? lerp(m.w3, m.w4, geoT) : lerp(m.w2, m.w3, geoT))
        const radius = Math.round(
          isUpperBand ? 10 : Math.min(lerp(18, 10, smoothstep(0, 0.55, geoT)), h * 0.5),
        )

        r.bubble.style.width = `${w}px`
        r.bubble.style.height = `${h}px`
        r.bubble.style.borderRadius = `${radius}px`

        if (r.isHuman) {
          r.bubble.style.backgroundColor = humanBgStr
          r.bubble.style.borderColor = humanBorderStr
          r.l2.style.color = humanL2Color
        }

        if (r.side) {
          r.side.style.opacity = sideOp.toFixed(3)
          r.side.style.display = sideOp > 0.02 ? 'inline-flex' : 'none'
        }

        applyLayer(r.l4, op4, blur4Str)
        applyLayer(r.l3, op3, blur3Str)
        applyLayer(r.l2, op2, blur2Str)
      }

      // 4. SINGLE scroll anchor read at the very end of the frame (1 layout flush total!)
      if (anchor) {
        if (anchor.pinnedToBottom) {
          feed.scrollTop = feed.scrollHeight
        } else {
          const targetEl = z < 1.28 && anchor.groupEl ? anchor.groupEl : anchor.rowEl ?? anchor.groupEl
          if (targetEl) {
            const feedTop = feed.getBoundingClientRect().top
            const nowTop = targetEl.getBoundingClientRect().top - feedTop
            const delta = nowTop - anchor.targetTop
            if (Math.abs(delta) > 0.25) {
              feed.scrollTop = Math.max(0, feed.scrollTop + delta)
            }
          }
        }
      }
    },
    [feedRef],
  )

  const beginMorphIfNeeded = useCallback(
    (opts?: { anchorId?: string; focalClientY?: number }) => {
      if (isMorphingRef.current) return
      prepareMorphCache()
      captureAnchor(opts)
      isMorphingRef.current = true
      stageRef.current?.classList.add('is-morphing')
    },
    [prepareMorphCache, captureAnchor],
  )

  const finishMorph = useCallback(
    (settled: ZoomLevel) => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      currentZoomRef.current = settled
      targetZoomRef.current = settled
      rawGestureZoomRef.current = settled
      velocityRef.current = 0
      isScrubbingRef.current = false
      isMorphingRef.current = false

      const anchor = anchorRef.current
      clearInlineMorphStyles()
      stageRef.current?.setAttribute('data-settled-zoom', String(settled))

      const feed = feedRef.current
      if (feed && anchor) {
        if (anchor.pinnedToBottom) {
          feed.scrollTop = feed.scrollHeight
        } else {
          const targetEl =
            settled === 1 && anchor.groupEl ? anchor.groupEl : anchor.rowEl ?? anchor.groupEl
          if (targetEl) {
            const feedTop = feed.getBoundingClientRect().top
            const nowTop = targetEl.getBoundingClientRect().top - feedTop
            const delta = nowTop - anchor.targetTop
            if (Math.abs(delta) > 0.5) {
              feed.scrollTop = Math.max(0, feed.scrollTop + delta)
            }
          }
        }
      }
      anchorRef.current = null

      if (reportedLevelRef.current !== settled) {
        reportedLevelRef.current = settled
        onZoomLevelChangeRef.current(settled)
      }
    },
    [clearInlineMorphStyles, feedRef],
  )

  const startLoop = useCallback(() => {
    if (rafIdRef.current !== null) return
    lastFrameTsRef.current = performance.now()

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - lastFrameTsRef.current) / 1000)
      lastFrameTsRef.current = now

      let stillMoving = false

      if (isScrubbingRef.current) {
        const follow = 1 - Math.exp(-28 * dt)
        const goal = clamp(rawGestureZoomRef.current, 1, 4)
        currentZoomRef.current = lerp(currentZoomRef.current, goal, follow)
        velocityRef.current = 0
        stillMoving = Math.abs(currentZoomRef.current - goal) > 0.0008
      } else {
        // Smooth critically-damped spring (~380ms velvety settle, zero harsh snap)
        const stiffness = 155
        const damping = 24.5
        const force =
          -stiffness * (currentZoomRef.current - targetZoomRef.current) -
          damping * velocityRef.current
        velocityRef.current += force * dt
        currentZoomRef.current += velocityRef.current * dt

        if (
          Math.abs(currentZoomRef.current - targetZoomRef.current) < 0.002 &&
          Math.abs(velocityRef.current) < 0.005
        ) {
          currentZoomRef.current = targetZoomRef.current
          velocityRef.current = 0
        } else {
          stillMoving = true
        }
      }

      renderContinuousFrame(currentZoomRef.current)

      if (stillMoving || isScrubbingRef.current) {
        rafIdRef.current = requestAnimationFrame(tick)
      } else {
        rafIdRef.current = null
        const settled = clamp(Math.round(currentZoomRef.current), 1, 4) as ZoomLevel
        finishMorph(settled)
      }
    }

    rafIdRef.current = requestAnimationFrame(tick)
  }, [renderContinuousFrame, finishMorph])

  const animateTo = useCallback(
    (nextLevel: ZoomLevel, opts?: { anchorId?: string; focalClientY?: number; instant?: boolean }) => {
      const clamped = clamp(Math.round(nextLevel), 1, 4) as ZoomLevel

      if (opts?.instant || prefersReducedMotion()) {
        if (opts?.anchorId) captureAnchor(opts)
        finishMorph(clamped)
        return
      }

      if (clamped === currentZoomRef.current && !isMorphingRef.current) {
        if (opts?.anchorId && stageRef.current) {
          const escaped =
            typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(opts.anchorId) : opts.anchorId
          const target = stageRef.current.querySelector<HTMLElement>(
            `.sz-msg-row[data-zoom-anchor="${escaped}"]`,
          )
          target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
        return
      }

      isScrubbingRef.current = false
      beginMorphIfNeeded(opts)
      targetZoomRef.current = clamped
      rawGestureZoomRef.current = clamped
      startLoop()
    },
    [beginMorphIfNeeded, captureAnchor, finishMorph, startLoop],
  )

  const scrollToMessage = useCallback((messageId: string) => {
    const stage = stageRef.current
    if (!stage) return
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(messageId) : messageId
    const target = stage.querySelector<HTMLElement>(`.sz-msg-row[data-zoom-anchor="${escaped}"]`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [])

  useImperativeHandle(ref, () => ({ animateTo, scrollToMessage }), [animateTo, scrollToMessage])

  // Keep synced if parent resets zoomLevel externally (e.g. opening a thread jumps cleanly to Full)
  useLayoutEffect(() => {
    if (!isMorphingRef.current && zoomLevel !== currentZoomRef.current) {
      currentZoomRef.current = zoomLevel
      targetZoomRef.current = zoomLevel
      rawGestureZoomRef.current = zoomLevel
      reportedLevelRef.current = zoomLevel
      clearInlineMorphStyles()
      stageRef.current?.setAttribute('data-settled-zoom', String(zoomLevel))
    }
  }, [zoomLevel, clearInlineMorphStyles])

  // Clean up any in-progress morph on unmount or channel/thread switch
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      isMorphingRef.current = false
      isScrubbingRef.current = false
    }
  }, [activeThreadId])

  // Direct continuous pinch listeners (MacBook trackpad Ctrl+Wheel, Safari gesture*, 2-finger touch)
  useEffect(() => {
    if (!allowZoom) return
    const feed = feedRef.current
    if (!feed) return

    let wheelIdleTimer: ReturnType<typeof setTimeout> | null = null
    let touchBaseDist: number | null = null
    let touchBaseZoom = currentZoomRef.current
    let safariBaseZoom = currentZoomRef.current

    const onPointerOver = (e: PointerEvent) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-zoom-anchor]')
      if (target?.dataset.zoomAnchor) {
        hoveredMsgRef.current = { id: target.dataset.zoomAnchor, ts: Date.now() }
      }
    }

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()

      if (!isScrubbingRef.current) {
        isScrubbingRef.current = true
        rawGestureZoomRef.current = currentZoomRef.current
        beginMorphIfNeeded({ focalClientY: e.clientY })
      }
      const sensitivity = 0.011
      rawGestureZoomRef.current = clamp(rawGestureZoomRef.current - e.deltaY * sensitivity, 1, 4)
      startLoop()

      if (wheelIdleTimer) clearTimeout(wheelIdleTimer)
      wheelIdleTimer = setTimeout(() => {
        isScrubbingRef.current = false
        targetZoomRef.current = clamp(Math.round(rawGestureZoomRef.current), 1, 4)
        rawGestureZoomRef.current = targetZoomRef.current
        startLoop()
      }, 150)
    }

    const onGestureStart = (e: Event) => {
      const ge = e as Event & { scale?: number; clientY?: number }
      e.preventDefault()
      isScrubbingRef.current = true
      safariBaseZoom = currentZoomRef.current
      rawGestureZoomRef.current = currentZoomRef.current
      beginMorphIfNeeded({ focalClientY: ge.clientY })
      startLoop()
    }

    const onGestureChange = (e: Event) => {
      const ge = e as Event & { scale?: number }
      e.preventDefault()
      const scale = Math.max(0.25, ge.scale ?? 1)
      rawGestureZoomRef.current = clamp(safariBaseZoom + Math.log2(scale) * 1.65, 1, 4)
      startLoop()
    }

    const onGestureEnd = (e: Event) => {
      e.preventDefault()
      isScrubbingRef.current = false
      targetZoomRef.current = clamp(Math.round(rawGestureZoomRef.current), 1, 4)
      rawGestureZoomRef.current = targetZoomRef.current
      startLoop()
    }

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0]!.clientX - e.touches[1]!.clientX
        const dy = e.touches[0]!.clientY - e.touches[1]!.clientY
        touchBaseDist = Math.hypot(dx, dy)
        touchBaseZoom = currentZoomRef.current
        rawGestureZoomRef.current = currentZoomRef.current
        isScrubbingRef.current = true
        beginMorphIfNeeded({ focalClientY: (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2 })
        startLoop()
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && touchBaseDist && touchBaseDist >= 10) {
        e.preventDefault()
        const dx = e.touches[0]!.clientX - e.touches[1]!.clientX
        const dy = e.touches[0]!.clientY - e.touches[1]!.clientY
        const ratio = Math.hypot(dx, dy) / touchBaseDist
        rawGestureZoomRef.current = clamp(touchBaseZoom + Math.log2(Math.max(0.25, ratio)) * 1.8, 1, 4)
        startLoop()
      }
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (touchBaseDist !== null && e.touches.length < 2) {
        touchBaseDist = null
        isScrubbingRef.current = false
        targetZoomRef.current = clamp(Math.round(rawGestureZoomRef.current), 1, 4)
        rawGestureZoomRef.current = targetZoomRef.current
        startLoop()
      }
    }

    feed.addEventListener('pointerover', onPointerOver, { passive: true })
    feed.addEventListener('wheel', onWheel, { passive: false })
    feed.addEventListener('gesturestart', onGestureStart, { passive: false } as AddEventListenerOptions)
    feed.addEventListener('gesturechange', onGestureChange, { passive: false } as AddEventListenerOptions)
    feed.addEventListener('gestureend', onGestureEnd, { passive: false } as AddEventListenerOptions)
    feed.addEventListener('touchstart', onTouchStart, { passive: true })
    feed.addEventListener('touchmove', onTouchMove, { passive: false })
    feed.addEventListener('touchend', onTouchEnd, { passive: true })
    feed.addEventListener('touchcancel', onTouchEnd, { passive: true })

    return () => {
      if (wheelIdleTimer) clearTimeout(wheelIdleTimer)
      feed.removeEventListener('pointerover', onPointerOver)
      feed.removeEventListener('wheel', onWheel)
      feed.removeEventListener('gesturestart', onGestureStart)
      feed.removeEventListener('gesturechange', onGestureChange)
      feed.removeEventListener('gestureend', onGestureEnd)
      feed.removeEventListener('touchstart', onTouchStart)
      feed.removeEventListener('touchmove', onTouchMove)
      feed.removeEventListener('touchend', onTouchEnd)
      feed.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [allowZoom, feedRef, beginMorphIfNeeded, startLoop])

  // Render ONE persistent message bubble containing all 3 semantic layers (Full, TL;DR, Scan)
  const renderPersistentMessage = (
    msg: Message,
    opts: {
      isReply?: boolean
      isNewlyRevealed?: boolean
      threadRootId?: string
      threadMeta?: ThreadMeta
      replyCount?: number
      rootThreadMembersCount?: number
      threadUnread?: number
      threadYouCount?: number
      threadBusyActor?: Actor | null
    } = {},
  ) => {
    const authorActor = actorById.get(msg.authorActorId)
    const isHuman = msg.authorKind === 'human' || msg.authorActorId === viewerId
    const isYouMentioned = mentionsViewer(msg, viewerId)
    const tldr = resolveTldr(msg.body, msg.tldr)
    const gist = resolveGist(msg.body, msg.gist, msg.tldr)
    const stats = analyzeBody(msg.body)
    const expandable = hasExtraDetail(msg, tldr, stats.codeBlockCount)
    const isExpanded = expandedInlineIds.has(msg.id)
    const isHighlighted = highlightedMessageId === msg.id
    const renderedFullHtml = renderMarkdown(msg.body)
    const renderedTldrHtml = renderMarkdown(tldr)
    const { threadMeta, replyCount = 0, rootThreadMembersCount = 0 } = opts
    const hasTuckedThreadBar =
      !activeThreadId &&
      !opts.isReply &&
      Boolean(opts.threadRootId && (replyCount > 0 || threadMeta || rootThreadMembersCount > 0))
    const showFullThreadHeader =
      !opts.isReply &&
      !activeThreadId &&
      Boolean(threadMeta?.title || threadMeta?.status === 'resolved' || rootThreadMembersCount > 0)

    return (
      <Fragment key={msg.id}>
        <div
          className={`sz-msg-row ${isHuman ? 'is-human' : ''} ${opts.isReply ? 'is-reply' : ''} ${opts.isNewlyRevealed ? 'unread-reveal' : ''}`}
          data-zoom-anchor={msg.id}
        >
          <article
            className={`sz-bubble ${isHuman ? 'is-human' : ''} ${opts.isReply ? 'reply' : ''} ${hasTuckedThreadBar ? 'has-tuck' : ''} ${threadMeta?.status === 'resolved' ? 'thread-resolved' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
          >
            {/* ── LAYER 4: FULL VERBATIM MARKDOWN ────────────────────────── */}
            <div
              className="sz-layer sz-layer-4"
              data-quote-id={msg.id}
              data-quote-seq={msg.seq}
              data-quote-author={msg.authorHandle}
              data-quote-actor-id={msg.authorActorId}
            >
              {showFullThreadHeader && (
                <div className="thread-card-header">
                  {threadMeta?.title && <span className="thread-card-title">{threadMeta.title}</span>}
                  {threadMeta?.status === 'resolved' && (
                    <span className="msg-flag resolved">{t.threadResolved}</span>
                  )}
                  {rootThreadMembersCount > 0 && (
                    <span className="msg-flag">{t.threadMembersBadge(rootThreadMembersCount)}</span>
                  )}
                </div>
              )}
              <div className="message-meta">
                <div className="message-author">
                  <ProviderIcon
                    provider={msg.authorProvider}
                    size={15}
                    label={t.providerLabels[msg.authorProvider]}
                  />
                  <button
                    type="button"
                    className="author-btn"
                    onClick={() => authorActor && onInspectActor(authorActor.id)}
                    title={
                      authorActor
                        ? t.inspectOrigin(authorActor.id, authorActor.sessionName)
                        : msg.authorActorId
                    }
                  >
                    @{msg.authorHandle}
                  </button>
                  <span className="message-time">
                    #{msg.seq} · {formatTime(msg.createdAt, locale)}
                  </span>
                  {msg.loopSuppressed && (
                    <span className="msg-flag warn" title={t.awaitingHumanTitle}>
                      {t.awaitingHuman}
                    </span>
                  )}
                  {!msg.notify && (
                    <span className="msg-flag" title={t.silentTitle}>
                      {t.silent}
                    </span>
                  )}
                </div>
                <div className="message-actions">
                  <CopyButton text={msg.body} t={t} />
                  {!activeThreadId && !opts.isReply && replyCount > 0 && (
                    <ThreadMenu
                      buildText={() => buildMarkdown(msg.id)}
                      onDownload={() => onDownload(msg.id)}
                      onCopied={onCopied}
                      downloading={exporting}
                      t={t}
                    />
                  )}
                  {!activeThreadId && !opts.isReply && !hasTuckedThreadBar && (
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => onOpenThread(msg.id)}
                    >
                      {t.reply}
                    </button>
                  )}
                </div>
              </div>
              <div
                className="message-body"
                dangerouslySetInnerHTML={{ __html: renderedFullHtml }}
              />
              {!activeThreadId && !opts.isReply && threadMeta?.summary && (
                <button
                  type="button"
                  className="thread-card-summary"
                  onClick={() => onOpenThread(msg.id)}
                >
                  <span className="thread-card-summary-label">{t.threadSummaryHeader}</span>
                  <span className="thread-card-summary-text">
                    {previewText(threadMeta.summary, 130)}
                  </span>
                </button>
              )}
            </div>

            {/* ── LAYER 3: TL;DR (~240-CHAR HIGH-SIGNAL SUMMARY) ─────────── */}
            <div
              className="sz-layer sz-layer-3"
              data-quote-id={msg.id}
              data-quote-seq={msg.seq}
              data-quote-author={msg.authorHandle}
              data-quote-actor-id={msg.authorActorId}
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
                    onClick={() => onZoomToMessage(msg.id, opts.threadRootId)}
                    title={t.zoomJumpHere}
                  >
                    ↗
                  </button>
                </div>
              </div>
              {isExpanded ? (
                <div
                  className="message-body"
                  dangerouslySetInnerHTML={{ __html: renderedFullHtml }}
                />
              ) : (
                <>
                  <div
                    className="zoom-tldr-body message-body"
                    dangerouslySetInnerHTML={{ __html: renderedTldrHtml }}
                  />
                  {expandable && (
                    <div className="zoom-tldr-foot">
                      {stats.codeBlockCount > 0 && (
                        <span className="zoom-mini-badge">
                          {t.zoomCodeBlocks(stats.codeBlockCount)}
                        </span>
                      )}
                      {stats.lineCount > 4 && (
                        <span className="zoom-mini-badge">{t.zoomLines(stats.lineCount)}</span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* ── LAYER 2: SCAN ULTRA-SHORT 1-LINE GIST PILL ─────────────── */}
            <div
              className="sz-layer sz-layer-2"
              role="button"
              tabIndex={zoomLevel === 2 ? 0 : -1}
              onClick={() => onZoomToMessage(msg.id, opts.threadRootId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onZoomToMessage(msg.id, opts.threadRootId)
                }
              }}
              title={`${t.zoomJumpHere} · #${msg.seq} · ${formatShortTime(msg.createdAt, locale)}`}
            >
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
            </div>
          </article>

          {/* Side badges outside bubble (Scan mode) */}
          <span className="sz-side-meta">
            {!activeThreadId && opts.threadRootId && (opts.replyCount ?? 0) > 0 && (
              <button
                type="button"
                className={`sz-scan-thread-pill ${openThreadId === opts.threadRootId ? 'active' : ''} ${(opts.threadUnread ?? 0) > 0 ? 'has-unread' : ''}`}
                onClick={() => onOpenThread(opts.threadRootId!)}
                title={t.openThread(opts.replyCount!)}
              >
                ↳ {opts.replyCount}
                {(opts.threadUnread ?? 0) > 0 ? ` (+${opts.threadUnread})` : ''}
              </button>
            )}
            {!activeThreadId && opts.threadBusyActor?.activity && (
              <span
                className={`presence-dot ${opts.threadBusyActor.activity.state}`}
                title={`@${opts.threadBusyActor.handle} ${opts.threadBusyActor.activity.state === 'working' ? t.workingStatus : t.wakingStatus}`}
              />
            )}
            {(isYouMentioned || (!activeThreadId && (opts.threadYouCount ?? 0) > 0)) && (
              <span className="zoom-you-badge">
                {!activeThreadId && (opts.threadYouCount ?? 0) > 1
                  ? t.zoomYouCount(opts.threadYouCount!)
                  : t.zoomYouBadge}
              </span>
            )}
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

        {zoomLevel === 2 && isExpanded && (
          <div
            className="zoom-inline-expanded"
            data-quote-id={msg.id}
            data-quote-seq={msg.seq}
            data-quote-author={msg.authorHandle}
            data-quote-actor-id={msg.authorActorId}
          >
            <div className="zoom-inline-meta">
              <span>@{msg.authorHandle}</span>
              <span>
                #{msg.seq} · {formatShortTime(msg.createdAt, locale)}
              </span>
            </div>
            <div
              className="message-body"
              dangerouslySetInnerHTML={{ __html: renderedFullHtml }}
            />
          </div>
        )}
      </Fragment>
    )
  }

  let lastDayKey = ''

  return (
    <div
      ref={stageRef}
      className={`sz-stage ${compact ? 'is-compact' : ''}`}
      data-settled-zoom={zoomLevel}
    >
      {unifiedGroups.map((entry) => {
        const showDay = entry.dayKey !== lastDayKey
        lastDayKey = entry.dayKey
        const leadMsgId = entry.messages[0]?.id ?? ''
        const allIds = entry.messages.map((m) => m.id).join(',')

        if (entry.kind === 'thread') {
          const { group, meta } = entry
          const { root, replies } = group
          const rootThreadMembers = actors.filter((a) =>
            a.threads.some((m) => m.threadId === root.id),
          )
          const seenSeq = threadReadSeq[root.id]
          const unread =
            openThreadId === root.id
              ? 0
              : seenSeq !== undefined
                ? threadUnreadCount(replies, seenSeq, viewerId)
                : 0
          const replyProviders: Provider[] = [
            ...new Set((replies.length > 0 ? replies : [root]).map((r) => r.authorProvider)),
          ]
          const lastReply = replies[replies.length - 1]
          const lastMsg = lastReply ?? root
          const repliesYouCount = replies.filter((r) => mentionsViewer(r, viewerId)).length
          const busyActor =
            actors.find(
              (a) =>
                a.activity !== null &&
                (a.presence === 'working' || a.presence === 'waking') &&
                a.activity.threadId === root.id,
            ) ?? null
          const isOpenThread = openThreadId === root.id
          const isRootHuman = root.authorKind === 'human' || root.authorActorId === viewerId

          return (
            <Fragment key={entry.id}>
              {showDay && (
                <div className="sz-day-sep">{formatDayHeading(entry.ts, locale, t)}</div>
              )}
              <section
                className={`sz-group is-thread ${meta?.status === 'resolved' ? 'is-resolved' : ''} ${isOpenThread ? 'is-active-thread' : ''}`}
                data-group-id={entry.id}
                data-group-kind="thread"
                data-has-title={meta?.title ? '1' : '0'}
                data-lead-msg-id={leadMsgId}
                data-zoom-ids={allIds}
              >
                <div
                  className="sz-group-header"
                  role="button"
                  tabIndex={zoomLevel <= 2 ? 0 : -1}
                  onClick={() => onOpenThread(root.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onOpenThread(root.id)
                    }
                  }}
                >
                  <div className="sz-group-header-inner">
                    <div className="zoom-map-head-left">
                      <span className="zoom-thread-tag">{t.zoomThreadTag}</span>
                      <strong className="zoom-map-title">{entry.title}</strong>
                      {meta?.status === 'resolved' && (
                        <span className="msg-flag resolved">{t.threadResolved}</span>
                      )}
                    </div>
                    <div className="zoom-map-meta">
                      {busyActor?.activity && (
                        <span
                          className={`presence-dot ${busyActor.activity.state}`}
                          title={`@${busyActor.handle} ${busyActor.activity.state === 'working' ? t.workingStatus : t.wakingStatus}`}
                        />
                      )}
                      {entry.paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                      {entry.youCount > 0 && (
                        <span className="zoom-you-badge">{t.zoomYouCount(entry.youCount)}</span>
                      )}
                      {unread > 0 && <span className="unread-pill">{t.newBadge(unread)}</span>}
                      <span className="zoom-map-providers">
                        {entry.providers.slice(0, 4).map((p) => (
                          <ProviderIcon key={p} provider={p} size={12} label={t.providerLabels[p]} />
                        ))}
                      </span>
                      <span className="zoom-map-count">
                        {t.zoomMsgsCount(entry.messages.length)}
                      </span>
                      <span className="zoom-map-time">{formatShortTime(lastMsg.createdAt, locale)}</span>
                    </div>
                  </div>
                </div>

                <div className="sz-group-messages">
                  {renderPersistentMessage(root, {
                    threadRootId: root.id,
                    threadMeta: meta,
                    replyCount: replies.length,
                    rootThreadMembersCount: rootThreadMembers.length,
                    threadUnread: unread,
                    threadYouCount: entry.youCount,
                    threadBusyActor: busyActor,
                  })}

                  {/* Tucked Stack Thread Sheet directly emerging beneath the root bubble */}
                  <div className={`sz-full-chrome slack-tuck-wrap ${isRootHuman ? 'is-human' : ''}`}>
                    <button
                      type="button"
                      className={`sz-full-chrome-inner slack-tuck-sheet ${unread > 0 ? 'has-unread' : ''} ${isOpenThread ? 'is-open' : ''}`}
                      onClick={() => onOpenThread(root.id)}
                    >
                      <span className="slack-thread-bar-left">
                        <span className="thread-providers">
                          {replyProviders.slice(0, 4).map((prov) => (
                            <ProviderIcon
                              key={prov}
                              provider={prov}
                              size={13}
                              label={t.providerLabels[prov]}
                            />
                          ))}
                        </span>
                        <span className="slack-thread-count">
                          {replies.length > 0
                            ? t.replyCount(replies.length)
                            : rootThreadMembers.length > 0
                              ? t.threadMembersBadge(rootThreadMembers.length)
                              : t.viewThread}
                        </span>
                        {lastReply && (
                          <span className="slack-thread-preview">
                            @{lastReply.authorHandle}:{' '}
                            {resolveGist(lastReply.body, lastReply.gist, lastReply.tldr)}
                          </span>
                        )}
                        {lastReply && (
                          <span className="slack-thread-time">
                            {formatShortTime(lastReply.createdAt, locale)}
                          </span>
                        )}
                      </span>
                      <span className="slack-thread-bar-right">
                        {busyActor?.activity && (
                          <span className={`slack-thread-busy ${busyActor.activity.state}`}>
                            <span className={`presence-dot ${busyActor.activity.state}`} />
                            @{busyActor.handle}
                          </span>
                        )}
                        {entry.paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                        {repliesYouCount > 0 && (
                          <span className="zoom-you-badge">
                            {t.zoomYouCount(repliesYouCount)}
                          </span>
                        )}
                        {unread > 0 && (
                          <span className="unread-pill">
                            <span className="unread-dot" />
                            {t.newBadge(unread)}
                          </span>
                        )}
                        <span className="slack-thread-chevron" aria-hidden="true">
                          ›
                        </span>
                      </span>
                    </button>
                  </div>
                </div>

                {entry.outcomeKind !== 'none' && (
                  <div className="sz-group-outcome">
                    <button
                      type="button"
                      className="sz-group-outcome-inner zoom-map-outcome"
                      onClick={() =>
                        entry.outcomeKind === 'summary'
                          ? onOpenThread(root.id)
                          : entry.outcomeMessage &&
                            onZoomToMessage(entry.outcomeMessage.id, root.id)
                      }
                    >
                      <span className="zoom-map-outcome-label">
                        {entry.outcomeKind === 'summary' ? t.zoomSummaryLabel : t.zoomLatestLabel}
                      </span>
                      {entry.outcomeKind === 'latest' && entry.outcomeMessage && (
                        <>
                          <ProviderIcon
                            provider={entry.outcomeMessage.authorProvider}
                            size={12}
                            label={t.providerLabels[entry.outcomeMessage.authorProvider]}
                          />
                          <span className="zoom-map-outcome-author">
                            @{entry.outcomeMessage.authorHandle}:
                          </span>
                        </>
                      )}
                      <span className="zoom-map-outcome-text">{entry.outcomeText}</span>
                    </button>
                  </div>
                )}
              </section>
            </Fragment>
          )
        }

        // Standalone / Thread-view time beat
        const lastMsg = entry.messages[entry.messages.length - 1]!
        return (
          <Fragment key={entry.id}>
            {showDay && (
              <div className="sz-day-sep">{formatDayHeading(entry.ts, locale, t)}</div>
            )}
            <section
              className="sz-group is-beat"
              data-group-id={entry.id}
              data-group-kind="beat"
              data-has-title="0"
              data-lead-msg-id={leadMsgId}
              data-zoom-ids={allIds}
            >
              <div
                className="sz-group-header"
                role="button"
                tabIndex={zoomLevel <= 2 ? 0 : -1}
                onClick={() => onZoomToMessage(leadMsgId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onZoomToMessage(leadMsgId)
                  }
                }}
              >
                <div className="sz-group-header-inner">
                  <div className="zoom-map-head-left">
                    <ProviderIcon
                      provider={entry.leadProvider}
                      size={14}
                      label={t.providerLabels[entry.leadProvider]}
                    />
                    <strong className="zoom-map-title">{entry.title}</strong>
                  </div>
                  <div className="zoom-map-meta">
                    {entry.paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                    {entry.youCount > 0 && (
                      <span className="zoom-you-badge">{t.zoomYouCount(entry.youCount)}</span>
                    )}
                    <span className="zoom-map-providers">
                      {entry.providers.slice(0, 4).map((p) => (
                        <ProviderIcon key={p} provider={p} size={12} label={t.providerLabels[p]} />
                      ))}
                    </span>
                    <span className="zoom-map-count">{t.zoomMsgsCount(entry.messages.length)}</span>
                    <span className="zoom-map-time">{formatShortTime(lastMsg.createdAt, locale)}</span>
                  </div>
                </div>
              </div>

              <div className="sz-group-messages">
                {entry.messages.map((msg) => renderPersistentMessage(msg))}
              </div>

              {entry.outcomeKind === 'latest' && entry.outcomeMessage && (
                <div className="sz-group-outcome">
                  <button
                    type="button"
                    className="sz-group-outcome-inner zoom-map-outcome"
                    onClick={() => onZoomToMessage(entry.outcomeMessage!.id)}
                  >
                    <span className="zoom-map-outcome-label">{t.zoomLatestLabel}</span>
                    <ProviderIcon
                      provider={entry.outcomeMessage.authorProvider}
                      size={12}
                      label={t.providerLabels[entry.outcomeMessage.authorProvider]}
                    />
                    <span className="zoom-map-outcome-author">
                      @{entry.outcomeMessage.authorHandle}:
                    </span>
                    <span className="zoom-map-outcome-text">{entry.outcomeText}</span>
                  </button>
                </div>
              )}
            </section>
          </Fragment>
        )
      })}
    </div>
  )
})
