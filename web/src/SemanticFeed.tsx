import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { DownloadIcon } from './icons.tsx'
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
  activeThreadId: string | null
  viewerId: string
  visibleMessages: readonly Message[]
  groupedThreads: readonly ThreadGroup[]
  threadMetaById: ReadonlyMap<string, ThreadMeta>
  actorById: ReadonlyMap<string, Actor>
  actors: readonly Actor[]
  collapsedThreads: Readonly<Record<string, number>>
  expandedUnreadAfter: Readonly<Record<string, number>>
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
  onCollapseThread: (rootId: string, latestSeq: number) => void
  onExpandThread: (rootId: string, unreadCount: number) => void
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

type GroupMetrics = {
  headH: number
  outcomeH: number
  chromeH: number
}

type AnchorState = {
  msgId: string
  groupId: string
  targetTop: number
  pinnedToBottom: boolean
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
  const clean = body.replace(/\s+/g, ' ').trim()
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
    activeThreadId,
    viewerId,
    visibleMessages,
    groupedThreads,
    threadMetaById,
    actorById,
    actors,
    collapsedThreads,
    expandedUnreadAfter,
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
    onCollapseThread,
    onExpandThread,
    buildMarkdown,
    onDownload,
    onCopied,
  },
  ref,
) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [isMorphing, setIsMorphing] = useState(false)

  // Live continuous physics state (never triggers React renders per frame!)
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

  // Cached measured box dimensions (computed synchronously right when a morph begins)
  const bubbleMetricsRef = useRef<Map<string, BubbleMetrics>>(new Map())
  const groupMetricsRef = useRef<Map<string, GroupMetrics>>(new Map())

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
      if (group.replies.length > 0 || meta) {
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
  }, [activeThreadId, visibleMessages, groupedThreads, threadMetaById, viewerId])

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

    for (const groupEl of stage.querySelectorAll<HTMLElement>('.sz-group')) {
      groupEl.classList.remove('is-card-like')
      groupEl.style.borderColor = ''
      groupEl.style.backgroundColor = ''
      const header = groupEl.querySelector<HTMLElement>(':scope > .sz-group-header')
      if (header) {
        header.style.height = ''
        header.style.opacity = ''
      }
      const outcome = groupEl.querySelector<HTMLElement>(':scope > .sz-group-outcome')
      if (outcome) {
        outcome.style.height = ''
        outcome.style.opacity = ''
      }
      const msgsWrap = groupEl.querySelector<HTMLElement>(':scope > .sz-group-messages')
      if (msgsWrap) {
        msgsWrap.style.gap = ''
        msgsWrap.style.padding = ''
      }
      for (const chrome of groupEl.querySelectorAll<HTMLElement>('.sz-full-chrome')) {
        chrome.style.height = ''
        chrome.style.opacity = ''
        chrome.style.marginTop = ''
        chrome.style.overflow = ''
      }
    }

    for (const rowEl of stage.querySelectorAll<HTMLElement>('.sz-msg-row')) {
      rowEl.style.height = ''
      rowEl.style.opacity = ''
      rowEl.style.overflow = ''
      const bubble = rowEl.querySelector<HTMLElement>(':scope > .sz-bubble')
      if (bubble) {
        bubble.style.width = ''
        bubble.style.height = ''
        bubble.style.borderRadius = ''
        bubble.style.backgroundColor = ''
        bubble.style.borderColor = ''
        for (const layer of bubble.querySelectorAll<HTMLElement>(':scope > .sz-layer')) {
          layer.style.opacity = ''
          layer.style.filter = ''
          layer.style.visibility = ''
          layer.style.position = ''
          layer.style.pointerEvents = ''
          layer.style.color = ''
        }
      }
      const side = rowEl.querySelector<HTMLElement>(':scope > .sz-side-meta')
      if (side) {
        side.style.opacity = ''
        side.style.display = ''
      }
    }
  }, [])

  // Measure every bubble's exact natural width/height for Level 4, 3, and 2 in ONE batched pass!
  const measureMetrics = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    const colW = stage.clientWidth || 920
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 780

    const maxAgent4 = isMobile ? colW : Math.min(colW, Math.round(colW * 0.88))
    const maxHuman4 = isMobile ? Math.round(colW * 0.92) : Math.min(760, Math.round(colW * 0.80))
    const maxAgent3 = isMobile ? colW : Math.min(colW, Math.round(colW * 0.84))
    const maxHuman3 = isMobile ? Math.round(colW * 0.90) : Math.min(700, Math.round(colW * 0.74))
    const maxScan = isMobile ? Math.round(colW * 0.88) : Math.min(780, Math.round(colW * 0.82))

    stage.style.setProperty('--sz-w4-agent', `${maxAgent4}px`)
    stage.style.setProperty('--sz-w4-human', `${maxHuman4}px`)
    stage.style.setProperty('--sz-w3-agent', `${maxAgent3}px`)
    stage.style.setProperty('--sz-w3-human', `${maxHuman3}px`)
    stage.style.setProperty('--sz-w2-max', `${maxScan}px`)

    stage.classList.add('is-measuring')

    const nextBubbleMetrics = new Map<string, BubbleMetrics>()
    const nextGroupMetrics = new Map<string, GroupMetrics>()

    for (const rowEl of stage.querySelectorAll<HTMLElement>('.sz-msg-row')) {
      const id = rowEl.dataset.zoomAnchor
      if (!id) continue
      const bubble = rowEl.querySelector<HTMLElement>(':scope > .sz-bubble')
      if (!bubble) continue
      const l4 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-4')
      const l3 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-3')
      const l2 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-2')
      if (!l4 || !l3 || !l2) continue

      const isHuman = rowEl.classList.contains('is-human')
      const w4 = Math.max(80, Math.min(isHuman ? maxHuman4 : maxAgent4, Math.ceil(l4.offsetWidth) + 2))
      const h4 = Math.max(36, Math.ceil(l4.offsetHeight) + 2)
      const w3 = Math.max(80, Math.min(isHuman ? maxHuman3 : maxAgent3, Math.ceil(l3.offsetWidth) + 2))
      const h3 = Math.max(32, Math.ceil(l3.offsetHeight) + 2)
      const w2 = Math.max(72, Math.min(maxScan, Math.ceil(l2.offsetWidth) + 4))
      const h2 = Math.max(28, Math.ceil(l2.offsetHeight) + 2)

      nextBubbleMetrics.set(id, { w4, h4, w3, h3, w2, h2 })
    }

    for (const groupEl of stage.querySelectorAll<HTMLElement>('.sz-group')) {
      const gid = groupEl.dataset.groupId
      if (!gid) continue
      const headInner = groupEl.querySelector<HTMLElement>(':scope > .sz-group-header > .sz-group-header-inner')
      const outInner = groupEl.querySelector<HTMLElement>(':scope > .sz-group-outcome > .sz-group-outcome-inner')
      const chromeInner = groupEl.querySelector<HTMLElement>('.sz-full-chrome-inner')
      nextGroupMetrics.set(gid, {
        headH: headInner ? Math.ceil(headInner.offsetHeight) : 0,
        outcomeH: outInner ? Math.ceil(outInner.offsetHeight) : 0,
        chromeH: chromeInner ? Math.ceil(chromeInner.offsetHeight) : 0,
      })
    }

    stage.classList.remove('is-measuring')

    bubbleMetricsRef.current = nextBubbleMetrics
    groupMetricsRef.current = nextGroupMetrics
  }, [])

  // Capture focal anchor right before a pinch or button transition begins.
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

      if (pinnedToBottom) {
        anchorRef.current = { msgId: '', groupId: '', targetTop: 0, pinnedToBottom: true }
        return
      }

      const z = currentZoomRef.current
      let chosenMsgId = opts?.anchorId ?? ''

      if (!chosenMsgId && !hasExplicitY && hoveredMsgRef.current && Date.now() - hoveredMsgRef.current.ts < 8000) {
        chosenMsgId = hoveredMsgRef.current.id
      }

      const refY = hasExplicitY ? opts!.focalClientY! : feedRect.top + feedRect.height * 0.42

      if (!chosenMsgId) {
        if (z < 1.35) {
          // Near Map level: find the closest topic card to refY
          let bestGroup: HTMLElement | null = null
          let bestDist = Infinity
          for (const g of stage.querySelectorAll<HTMLElement>('.sz-group')) {
            const r = g.getBoundingClientRect()
            if (r.height < 2) continue
            const dist = Math.abs(r.top + r.height * 0.5 - refY)
            if (dist < bestDist) {
              bestDist = dist
              bestGroup = g
            }
          }
          if (bestGroup?.dataset.leadMsgId) {
            chosenMsgId = bestGroup.dataset.leadMsgId
          }
        } else {
          let bestId = ''
          let bestDist = Infinity
          for (const row of stage.querySelectorAll<HTMLElement>('.sz-msg-row')) {
            const id = row.dataset.zoomAnchor
            if (!id) continue
            const r = row.getBoundingClientRect()
            if (r.height < 2) continue
            if (hasExplicitY && r.top <= refY && r.bottom >= refY) {
              bestId = id
              break
            }
            const dist = Math.abs(r.top + r.height * 0.5 - refY)
            if (dist < bestDist) {
              bestDist = dist
              bestId = id
            }
          }
          chosenMsgId = bestId
        }
      }

      if (!chosenMsgId) {
        anchorRef.current = null
        return
      }

      const groupId = msgToGroupIdRef.current.get(chosenMsgId) ?? ''
      const escapedMsg =
        typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(chosenMsgId) : chosenMsgId
      const escapedGrp =
        groupId && typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(groupId) : groupId

      const rowEl = stage.querySelector<HTMLElement>(`.sz-msg-row[data-zoom-anchor="${escapedMsg}"]`)
      const groupEl = escapedGrp
        ? stage.querySelector<HTMLElement>(`.sz-group[data-group-id="${escapedGrp}"]`)
        : null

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
        targetTop: clampedTop,
        pinnedToBottom: false,
      }
    },
    [feedRef],
  )

  // Apply one continuous frame of Variation A (True-Box Blur) directly to DOM!
  const renderContinuousFrame = useCallback(
    (z: number) => {
      const feed = feedRef.current
      const stage = stageRef.current
      if (!feed || !stage) return

      const feedRect = feed.getBoundingClientRect()
      const reduced = prefersReducedMotion()
      const dark = isDarkThemeActive()
      const [ar, ag, ab] = parseAccentRgb()
      const maxBlur = reduced ? 0 : 5.2

      // 1. Groups (topic headers bloom at 2.85 -> 2.05; Map card + outcome bloom at 1.85 -> 1.0)
      const headT = smoothstep(2.85, 2.05, z)
      const mapT = smoothstep(1.85, 1.0, z)
      const foldT = smoothstep(1.0, 1.85, z)
      const chromeT = smoothstep(3.15, 3.85, z)

      for (const groupEl of stage.querySelectorAll<HTMLElement>('.sz-group')) {
        const gid = groupEl.dataset.groupId
        if (!gid) continue
        const gm = groupMetricsRef.current.get(gid)
        if (!gm) continue

        const isThread = groupEl.dataset.groupKind === 'thread'
        const hasTitle = groupEl.dataset.hasTitle === '1'

        // Show thread title header in TL;DR (3) if thread has explicit title; otherwise bloom in Scan/Map
        const effectiveHeadT = isThread && hasTitle ? Math.max(headT, smoothstep(3.8, 3.15, z)) : headT
        const headerEl = groupEl.querySelector<HTMLElement>(':scope > .sz-group-header')
        if (headerEl) {
          headerEl.style.height = `${(gm.headH * effectiveHeadT).toFixed(2)}px`
          headerEl.style.opacity = `${effectiveHeadT.toFixed(3)}`
        }

        groupEl.classList.toggle('is-card-like', mapT > 0.06)
        if (mapT > 0.01) {
          groupEl.style.borderColor = `color-mix(in srgb, var(--border) ${Math.round(mapT * 100)}%, transparent)`
        } else {
          groupEl.style.borderColor = 'transparent'
        }

        const outcomeEl = groupEl.querySelector<HTMLElement>(':scope > .sz-group-outcome')
        if (outcomeEl && gm.outcomeH > 0) {
          outcomeEl.style.height = `${(gm.outcomeH * mapT).toFixed(2)}px`
          outcomeEl.style.opacity = `${mapT.toFixed(3)}`
        }

        const msgsWrap = groupEl.querySelector<HTMLElement>(':scope > .sz-group-messages')
        if (msgsWrap) {
          const baseGap = lerp(6, 10, smoothstep(2, 4, z))
          msgsWrap.style.gap = `${(baseGap * foldT).toFixed(2)}px`
          msgsWrap.style.padding =
            mapT > 0.04
              ? `${(lerp(0, 6, foldT)).toFixed(1)}px ${(lerp(0, 10, mapT)).toFixed(1)}px ${(lerp(0, 8, foldT)).toFixed(1)}px`
              : '0px'
        }

        for (const chrome of groupEl.querySelectorAll<HTMLElement>('.sz-full-chrome')) {
          chrome.style.height = `${(gm.chromeH * chromeT).toFixed(2)}px`
          chrome.style.opacity = `${chromeT.toFixed(3)}`
          chrome.style.marginTop = `${(6 * chromeT).toFixed(2)}px`
          chrome.style.overflow = chromeT < 0.99 ? 'hidden' : ''
        }
      }

      // 2. Every persistent bubble morphs its true box (width, height, borderRadius, color) + dual-layer blur crossfade!
      for (const rowEl of stage.querySelectorAll<HTMLElement>('.sz-msg-row')) {
        const id = rowEl.dataset.zoomAnchor
        if (!id) continue
        const m = bubbleMetricsRef.current.get(id)
        if (!m) continue

        const bubble = rowEl.querySelector<HTMLElement>(':scope > .sz-bubble')
        if (!bubble) continue
        const l4 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-4')
        const l3 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-3')
        const l2 = bubble.querySelector<HTMLElement>(':scope > .sz-layer-2')
        if (!l4 || !l3 || !l2) continue

        const isHuman = rowEl.classList.contains('is-human')
        let w: number
        let h: number
        let radius: number
        let op4 = 0
        let op3 = 0
        let op2 = 0

        if (z >= 3) {
          const t34 = clamp(z - 3, 0, 1)
          const geoT = smoothstep(0, 1, t34)
          w = lerp(m.w3, m.w4, geoT)
          h = lerp(m.h3, m.h4, geoT)
          radius = lerp(10, 10, geoT)
          op4 = smoothstep(0.16, 0.88, t34)
          op3 = 1 - smoothstep(0.12, 0.84, t34)
        } else {
          const t23 = clamp(z - 2, 0, 1)
          const geoT = smoothstep(0, 1, t23)
          w = lerp(m.w2, m.w3, geoT)
          h = lerp(m.h2, m.h3, geoT)
          radius = Math.min(lerp(18, 10, smoothstep(0, 0.55, geoT)), h * 0.5)
          op3 = smoothstep(0.20, 0.88, t23)
          op2 = 1 - smoothstep(0.14, 0.80, t23)
        }

        // Apply row folding for Map (z < 1.85)
        const effH = h * foldT
        rowEl.style.height = `${effH.toFixed(2)}px`
        rowEl.style.opacity = `${foldT.toFixed(3)}`
        rowEl.style.overflow = foldT < 0.99 ? 'hidden' : 'visible'

        // True box geometry on the persistent bubble
        bubble.style.width = `${w.toFixed(2)}px`
        bubble.style.height = `${h.toFixed(2)}px`
        bubble.style.borderRadius = `${radius.toFixed(2)}px`

        // Smooth human pill (solid accent at Scan) <-> soft accent card (TL;DR & Full)
        if (isHuman) {
          const pillStrength = 1 - smoothstep(2.05, 2.75, z)
          const bgAlpha = lerp(dark ? 0.14 : 0.10, 1.0, pillStrength)
          const borderAlpha = lerp(0.30, 0.0, pillStrength)
          bubble.style.backgroundColor = `rgba(${ar}, ${ag}, ${ab}, ${bgAlpha.toFixed(3)})`
          bubble.style.borderColor = `rgba(${ar}, ${ag}, ${ab}, ${borderAlpha.toFixed(3)})`
          l2.style.color = pillStrength > 0.45 ? '#ffffff' : 'var(--text)'
        }

        // Side meta fades in cleanly near Scan (z ~ 2)
        const side = rowEl.querySelector<HTMLElement>(':scope > .sz-side-meta')
        if (side) {
          const sideOp = smoothstep(2.65, 2.1, z) * foldT
          side.style.opacity = `${sideOp.toFixed(3)}`
          side.style.display = sideOp > 0.02 ? 'inline-flex' : 'none'
        }

        // Viewport-cull expensive Gaussian blur to only bubbles near/inside viewport!
        const rowRect = rowEl.getBoundingClientRect()
        const nearViewport =
          rowRect.bottom >= feedRect.top - 280 && rowRect.top <= feedRect.bottom + 280

        const applyLayer = (el: HTMLElement, op: number) => {
          const visible = op > 0.008
          el.style.position = 'absolute'
          el.style.visibility = visible ? 'visible' : 'hidden'
          el.style.opacity = visible ? op.toFixed(3) : '0'
          el.style.pointerEvents = op > 0.6 ? 'auto' : 'none'
          if (visible && nearViewport && maxBlur > 0) {
            const blur = (1 - op) * maxBlur
            el.style.filter = blur > 0.08 ? `blur(${blur.toFixed(2)}px)` : 'none'
          } else {
            el.style.filter = 'none'
          }
        }

        applyLayer(l4, op4)
        applyLayer(l3, op3)
        applyLayer(l2, op2)
      }

      // 3. Per-frame synchronous scroll anchor lock (zero vertical drift!)
      const anchor = anchorRef.current
      if (anchor) {
        if (anchor.pinnedToBottom) {
          feed.scrollTop = feed.scrollHeight
        } else {
          const escapedMsg =
            anchor.msgId && typeof CSS !== 'undefined' && CSS.escape
              ? CSS.escape(anchor.msgId)
              : anchor.msgId
          const escapedGrp =
            anchor.groupId && typeof CSS !== 'undefined' && CSS.escape
              ? CSS.escape(anchor.groupId)
              : anchor.groupId
          const rowEl = escapedMsg
            ? stage.querySelector<HTMLElement>(`.sz-msg-row[data-zoom-anchor="${escapedMsg}"]`)
            : null
          const groupEl = escapedGrp
            ? stage.querySelector<HTMLElement>(`.sz-group[data-group-id="${escapedGrp}"]`)
            : null
          const targetEl = z < 1.28 && groupEl ? groupEl : rowEl ?? groupEl
          if (targetEl) {
            const nowTop = targetEl.getBoundingClientRect().top - feedRect.top
            const delta = nowTop - anchor.targetTop
            if (Math.abs(delta) > 0.25) {
              feed.scrollTop = Math.max(0, feed.scrollTop + delta)
            }
          }
        }
      }

      // 4. Keep topbar pill indicator synced with nearest integer level
      const rounded = clamp(Math.round(z), 1, 4) as ZoomLevel
      if (rounded !== reportedLevelRef.current) {
        reportedLevelRef.current = rounded
        onZoomLevelChangeRef.current(rounded)
      }
    },
    [feedRef],
  )

  const beginMorphIfNeeded = useCallback(
    (opts?: { anchorId?: string; focalClientY?: number }) => {
      if (isMorphingRef.current) return
      measureMetrics()
      captureAnchor(opts)
      isMorphingRef.current = true
      stageRef.current?.classList.add('is-morphing')
      setIsMorphing(true)
    },
    [measureMetrics, captureAnchor],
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

      // Re-verify exact anchor lock after releasing inline box dimensions back to native CSS
      const feed = feedRef.current
      const stage = stageRef.current
      if (feed && stage && anchor) {
        if (anchor.pinnedToBottom) {
          feed.scrollTop = feed.scrollHeight
        } else {
          const feedRect = feed.getBoundingClientRect()
          const escapedMsg =
            anchor.msgId && typeof CSS !== 'undefined' && CSS.escape
              ? CSS.escape(anchor.msgId)
              : anchor.msgId
          const escapedGrp =
            anchor.groupId && typeof CSS !== 'undefined' && CSS.escape
              ? CSS.escape(anchor.groupId)
              : anchor.groupId
          const rowEl = escapedMsg
            ? stage.querySelector<HTMLElement>(`.sz-msg-row[data-zoom-anchor="${escapedMsg}"]`)
            : null
          const groupEl = escapedGrp
            ? stage.querySelector<HTMLElement>(`.sz-group[data-group-id="${escapedGrp}"]`)
            : null
          const targetEl = settled === 1 && groupEl ? groupEl : rowEl ?? groupEl
          if (targetEl) {
            const nowTop = targetEl.getBoundingClientRect().top - feedRect.top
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
      setIsMorphing(false)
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
        const follow = 1 - Math.exp(-26 * dt)
        const goal = clamp(rawGestureZoomRef.current, 1, 4)
        currentZoomRef.current = lerp(currentZoomRef.current, goal, follow)
        velocityRef.current = 0
        stillMoving = Math.abs(currentZoomRef.current - goal) > 0.0006
      } else {
        // Critically-damped organic spring (Variation A: zero harsh snap!)
        const stiffness = 120
        const damping = 21.5
        const force =
          -stiffness * (currentZoomRef.current - targetZoomRef.current) -
          damping * velocityRef.current
        velocityRef.current += force * dt
        currentZoomRef.current += velocityRef.current * dt

        if (
          Math.abs(currentZoomRef.current - targetZoomRef.current) < 0.001 &&
          Math.abs(velocityRef.current) < 0.0025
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
  }, [feedRef, beginMorphIfNeeded, startLoop])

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
            className={`sz-bubble ${isHuman ? 'is-human' : ''} ${opts.isReply ? 'reply' : ''} ${threadMeta?.status === 'resolved' ? 'thread-resolved' : ''} ${isHighlighted ? 'zoom-target-flash' : ''}`}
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
                  {!activeThreadId && !opts.isReply && (
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => onOpenThread(msg.id)}
                    >
                      {replyCount > 0 ? t.openThread(replyCount) : t.reply}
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
                  <strong>{t.threadSummaryHeader}:</strong> {previewText(threadMeta.summary)}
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

        {!isMorphing && zoomLevel === 2 && isExpanded && (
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
      className={`sz-stage ${isMorphing ? 'is-morphing' : ''}`}
      data-settled-zoom={zoomLevel}
    >
      {unifiedGroups.map((entry) => {
        const showDay = entry.dayKey !== lastDayKey
        lastDayKey = entry.dayKey
        const leadMsgId = entry.messages[0]?.id ?? ''
        const allIds = entry.messages.map((m) => m.id).join(',')

        if (entry.kind === 'thread') {
          const { group, meta } = entry
          const { root, replies, latestSeq } = group
          const rootThreadMembers = actors.filter((a) =>
            a.threads.some((m) => m.threadId === root.id),
          )
          const collapsedAtSeq = collapsedThreads[root.id]
          const isCollapsedInFull =
            collapsedAtSeq !== undefined && zoomLevel === 4 && !isMorphing
          const unread = threadUnreadCount(replies, collapsedAtSeq, viewerId)
          const unreadMarkerSeq = expandedUnreadAfter[root.id]
          const firstUnreadReplyId =
            unreadMarkerSeq !== undefined
              ? replies.find((r) => r.seq > unreadMarkerSeq && r.authorActorId !== viewerId)?.id
              : undefined
          const replyProviders: Provider[] = [...new Set(replies.map((r) => r.authorProvider))]
          const lastReply = replies[replies.length - 1]
          const lastMsg = lastReply ?? root

          return (
            <Fragment key={entry.id}>
              {showDay && (
                <div className="sz-day-sep">{formatDayHeading(entry.ts, locale, t)}</div>
              )}
              <section
                className={`sz-group is-thread ${meta?.status === 'resolved' ? 'is-resolved' : ''}`}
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
                      {entry.paused && <span className="msg-flag warn">{t.awaitingHuman}</span>}
                      {entry.youCount > 0 && (
                        <span className="zoom-you-badge">{t.zoomYouCount(entry.youCount)}</span>
                      )}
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
                  })}

                  {replies.length > 0 && isCollapsedInFull && (
                    <button
                      type="button"
                      className={`thread-summary ${unread > 0 ? 'has-unread' : ''}`}
                      onClick={() => onExpandThread(root.id, unread)}
                    >
                      <div className="thread-summary-left">
                        <span className="thread-chevron">▸</span>
                        <span className="thread-providers">
                          {replyProviders.map((prov) => (
                            <ProviderIcon
                              key={prov}
                              provider={prov}
                              size={13}
                              label={t.providerLabels[prov]}
                            />
                          ))}
                        </span>
                        <span className="thread-count">{t.replyCount(replies.length)}</span>
                        {lastReply && (
                          <span className="thread-preview">
                            @{lastReply.authorHandle}: {previewText(lastReply.body)} ·{' '}
                            {formatTime(lastReply.createdAt, locale)}
                          </span>
                        )}
                      </div>
                      {unread > 0 && (
                        <span className="unread-pill">
                          <span className="unread-dot" />
                          {t.newBadge(unread)}
                        </span>
                      )}
                    </button>
                  )}

                  {replies.length > 0 && !isCollapsedInFull && (
                    <div className="sz-thread-expanded">
                      <button
                        type="button"
                        className="thread-rail sz-thread-rail"
                        onClick={() => onCollapseThread(root.id, latestSeq)}
                        title={t.collapseThreadTitle(replies.length)}
                        aria-label={t.collapseThreadAria}
                      >
                        <span className="thread-rail-line" />
                      </button>

                      <div className="sz-thread-replies">
                        {replies.map((reply) => {
                          const isNewlyRevealed =
                            unreadMarkerSeq !== undefined &&
                            reply.seq > unreadMarkerSeq &&
                            reply.authorActorId !== viewerId
                          return (
                            <Fragment key={reply.id}>
                              {firstUnreadReplyId === reply.id && zoomLevel === 4 && !isMorphing && (
                                <div className="unread-divider">
                                  <span>{t.newMessages}</span>
                                </div>
                              )}
                              {renderPersistentMessage(reply, {
                                isReply: true,
                                isNewlyRevealed,
                                threadRootId: root.id,
                              })}
                            </Fragment>
                          )
                        })}

                        <div className="sz-full-chrome">
                          <div className="sz-full-chrome-inner thread-footer">
                            <button
                              type="button"
                              className="thread-footer-btn"
                              onClick={() => onCollapseThread(root.id, latestSeq)}
                            >
                              {t.collapseThread}
                            </button>
                            <button
                              type="button"
                              className="thread-footer-btn"
                              onClick={() => onOpenThread(root.id)}
                            >
                              {t.replyInThread}
                            </button>
                            <CopyButton
                              text={() => buildMarkdown(root.id)}
                              t={t}
                              title={t.copyThreadTitle}
                              variant="inline"
                              onCopied={onCopied}
                              buttonClass="thread-footer-btn"
                            >
                              {t.copyThread}
                            </CopyButton>
                            <button
                              type="button"
                              className="thread-footer-btn"
                              disabled={exporting}
                              onClick={() => onDownload(root.id)}
                              title={t.exportThreadTitle}
                            >
                              <DownloadIcon />
                              {t.exportThreadBtn}
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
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
