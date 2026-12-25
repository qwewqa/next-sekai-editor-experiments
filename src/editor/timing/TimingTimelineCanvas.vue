<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { i18n } from '../../i18n'
import { pluralForm } from '../../i18n/plural'
import { settings } from '../../settings'
import type { ReaderV2WeakRegion } from '../../tempoDetect/types'
import { theme } from '../../theme'
import { formatBpm } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { formatCount } from '../../utils/size'
import { toDisplayedBeat } from '../beatDisplay'
import {
    computeAnchorTimes,
    computeLoupePlacement,
    computeScrollBounds,
    computeTimelineLayout,
    createScalogramTileCache,
    createWaveformPyramid,
    draftBeatToAudioS,
    hitTestOverview,
    hitTestTimeline,
    renderOverview,
    renderTimeline,
    syncCanvasBackingSize,
    TIMELINE_LOOP_BAR_HEIGHT,
    TIMELINE_OVERVIEW_HEIGHTS,
    timeToX,
    xToTime,
    type LoupeSide,
    type PointerKind,
    type ScalogramTileCache,
    type TimelineHitMode,
    type TimelineHitResult,
    type TimelineLoupeState,
    type TimelineReadout,
    type TimelineSnapIndicator,
    type WaveformPyramid,
} from './canvas'
import {
    dragBarline,
    findNearestSoundS,
    findSectionIndexAtAudioS,
    formatSectionTimeS,
    getBarlineTimeBounds,
    getSectionTimeBounds,
    MIN_LOOP_DURATION_S,
    setBeat,
    setTime,
    SNAP_MAX_RADIUS_S,
    snapForBeatEdit,
    snapForLoopHandle,
    snapForTimeEdit,
    type SoundSnapModel,
} from './core'
import type {
    FitPreview,
    SnapConfig,
    SnapKind,
    TimingDraft,
    TimingHitTarget,
    TimingLaterImpact,
    TimingLayoutForm,
    TimingLoopRange,
    TimingSelection,
    TimingSuggestion,
    TimingViewport,
} from './types'

export type CanvasContextMenuRequest = {
    readonly clientX: number
    readonly clientY: number
    readonly target: TimelineHitResult
    readonly rawTimeS: number
    readonly snappedTimeS: number
    readonly snappedBeat: number
    readonly snapKind: SnapKind
    readonly timeSnappedTimeS: number
    readonly timeSnapKind: SnapKind
}

const props = defineProps<{
    buffer: AudioBuffer
    draft: TimingDraft
    form: TimingLayoutForm
    playheadS: number
    isPlaying: boolean
    followEnabled: boolean
    selection: TimingSelection
    loopRange: TimingLoopRange | null
    snap: SnapConfig
    lockLater: boolean
    model?: SoundSnapModel
    suggestions: readonly TimingSuggestion[]
    weakRegions: readonly ReaderV2WeakRegion[]
    noteBeats: readonly number[]
    fitPreview?: FitPreview | null
    contextGuideTimeS?: number | null
    beforeInteract?: () => TimingDraft | null
}>()

const emit = defineEmits<{
    seek: [timeS: number]
    scrubStart: [timeS: number]
    scrubMove: [timeS: number]
    scrubEnd: [timeS: number]
    select: [selection: TimingSelection]
    previewDraft: [draft: TimingDraft, selection?: TimingSelection]
    commitDrag: [draft: TimingDraft, selection?: TimingSelection]
    cancelDrag: [baseDraft: TimingDraft, baseSelection: TimingSelection]
    updateLoopRange: [range: TimingLoopRange]
    restoreLoopRange: [range: TimingLoopRange | null]
    addSectionAtBeat: [beat: number]
    openContextMenu: [request: CanvasContextMenuRequest]
}>()

const mainContainer = useTemplateRef<HTMLDivElement>('mainContainer')
const mainCanvas = useTemplateRef<HTMLCanvasElement>('mainCanvas')
const overviewCanvas = useTemplateRef<HTMLCanvasElement>('overviewCanvas')

const widthPx = ref(0)
const heightPx = ref(0)
const overviewWidthPx = ref(0)
const overviewHeightPx = computed(() => TIMELINE_OVERVIEW_HEIGHTS[props.form])
const dpr = ref(window.devicePixelRatio || 1)
const fontFamily = ref('system-ui, -apple-system, sans-serif')

const startS = ref(-0.5)
const pxPerSecond = ref(80)
const userPannedDuringPlay = ref(false)
const cursorClass = ref('cursor-default')
const hoveredTarget = shallowRef<TimingHitTarget | null>(null)
const readout = shallowRef<TimelineReadout>()
const loupeState = shallowRef<TimelineLoupeState | null>(null)
const snapIndicator = shallowRef<TimelineSnapIndicator | null>(null)

const durationS = computed(() => Math.max(0.01, props.buffer.duration))
const minPxPerSecond = computed(() =>
    Math.max(0.5, Math.max(1, widthPx.value) / Math.max(4, durationS.value + 4)),
)
const maxPxPerSecond = computed(() => Math.min(48000, Math.max(800, props.buffer.sampleRate * 1.2)))

const viewport = computed<TimingViewport>(() => ({
    startS: startS.value,
    pxPerSecond: pxPerSecond.value,
    widthPx: widthPx.value,
    heightPx: heightPx.value,
}))

const clampStartS = (candidateStartS: number, scale = pxPerSecond.value): number => {
    const bounds = computeScrollBounds(durationS.value, props.draft.offset, scale)
    const viewSpan = scale > 0 ? Math.max(1, widthPx.value) / scale : durationS.value
    const maxStart = Math.max(bounds.minS, bounds.maxS - viewSpan * 0.5)
    return Math.max(bounds.minS, Math.min(maxStart, candidateStartS))
}

let pyramid: WaveformPyramid | undefined
let tileCache: ScalogramTileCache | undefined
let drawFrame = 0
let measureCtx: CanvasRenderingContext2D | null = null

const measureLabelText = (text: string): number => {
    if (!measureCtx && mainCanvas.value) {
        measureCtx = mainCanvas.value.getContext('2d', { alpha: false })
    }
    if (measureCtx) {
        measureCtx.font = `600 11px ${fontFamily.value}`
        return measureCtx.measureText(text).width
    }
    return text.length * 6.8
}

const scheduleDraw = () => {
    if (drawFrame) return
    drawFrame = requestAnimationFrame(() => {
        drawFrame = 0
        drawAll()
    })
}

const drawAll = () => {
    const mainEl = mainCanvas.value
    if (mainEl && widthPx.value > 0 && heightPx.value > 0) {
        syncCanvasBackingSize(mainEl, widthPx.value, heightPx.value, dpr.value)
        const ctx = mainEl.getContext('2d', { alpha: false })
        if (ctx) {
            measureCtx = ctx
            renderTimeline(ctx, {
                viewport: viewport.value,
                dpr: dpr.value,
                theme: theme.value,
                draft: props.draft,
                durationS: durationS.value,
                playheadS: props.playheadS,
                form: props.form,
                snapDivision: props.snap.division,
                pyramid,
                tileCache,
                selection: props.selection,
                hoveredTarget: hoveredTarget.value,
                loopRange: props.loopRange,
                suggestions: props.suggestions,
                weakRegions: props.weakRegions,
                noteBeats: props.noteBeats,
                beatPeakTimes: props.model?.beatPeakTimes,
                barPeakTimes: props.model?.barPeakTimes,
                fitPreview: props.fitPreview,
                snapIndicator: snapIndicator.value,
                contextGuideTimeS: props.contextGuideTimeS,
                loupe: loupeState.value,
                readout: readout.value,
                offsetLabel: i18n.value.commands.timing.offsetShort,
                fontFamily: fontFamily.value,
            })
        }
    }

    const ovEl = overviewCanvas.value
    if (ovEl && overviewWidthPx.value > 0 && overviewHeightPx.value > 0) {
        syncCanvasBackingSize(ovEl, overviewWidthPx.value, overviewHeightPx.value, dpr.value)
        const ctx = ovEl.getContext('2d', { alpha: false })
        if (ctx) {
            renderOverview(ctx, {
                widthPx: overviewWidthPx.value,
                heightPx: overviewHeightPx.value,
                dpr: dpr.value,
                theme: theme.value,
                durationS: durationS.value,
                draft: props.draft,
                viewport: viewport.value,
                playheadS: props.playheadS,
                pyramid,
                weakRegions: props.weakRegions,
                loopRange: props.loopRange,
            })
        }
    }
}

const rebuildAudioAssets = (buffer: AudioBuffer) => {
    tileCache?.dispose()
    pyramid = createWaveformPyramid(buffer)
    tileCache = createScalogramTileCache(buffer, {
        theme: theme.value,
        onTileReady: scheduleDraw,
    })
    const initialSpan = Math.min(Math.max(4, buffer.duration), 14)
    const baseW = Math.max(320, widthPx.value || 640)
    pxPerSecond.value = Math.max(
        minPxPerSecond.value,
        Math.min(maxPxPerSecond.value, baseW / initialSpan),
    )
    startS.value = clampStartS(Math.min(0, props.draft.offset) - 0.5)
    scheduleDraw()
}

watch(
    () => props.buffer,
    (buffer) => {
        rebuildAudioAssets(buffer)
    },
    { immediate: true },
)

watch(theme, (nextTheme) => {
    tileCache?.setTheme(nextTheme)
    scheduleDraw()
})

watch(
    [
        () => props.draft,
        () => props.form,
        () => props.playheadS,
        () => props.selection,
        () => props.loopRange,
        () => props.snap,
        () => props.model,
        () => props.suggestions,
        () => props.weakRegions,
        () => props.noteBeats,
        () => props.fitPreview,
        () => props.contextGuideTimeS,
        hoveredTarget,
        viewport,
        overviewHeightPx,
        dpr,
        readout,
        loupeState,
        snapIndicator,
    ],
    scheduleDraw,
)

const framePlayheadIfNeeded = (t: number) => {
    if (!(pxPerSecond.value > 0) || !(widthPx.value > 0)) return
    const span = widthPx.value / pxPerSecond.value
    if (!(span > 0)) return
    const viewEnd = startS.value + span
    const tol = 1e-3
    const minSong = Math.min(0, props.draft.offset)
    // When the entire song is already in view, never scroll it off-screen near the end.
    if (minSong >= startS.value - tol && durationS.value <= viewEnd + tol) return
    const loop = props.loopRange
    if (loop && loop.endS > loop.startS) {
        // When the entire active loop is already visible, never page-turn at 85%.
        if (loop.startS >= startS.value - tol && loop.endS <= viewEnd + tol) return
    }
    const rel = (t - startS.value) / span
    if (rel < 0 || rel > 0.85) {
        let targetStart = t - span * 0.2
        if (loop && loop.endS > loop.startS) {
            const loopSpan = loop.endS - loop.startS
            if (loopSpan <= span * 0.92) {
                targetStart = (loop.startS + loop.endS) * 0.5 - span * 0.5
            }
        }
        const nextStart = clampStartS(targetStart)
        if (Math.abs(nextStart - startS.value) > 1e-6) {
            startS.value = nextStart
        }
    }
}

watch(
    () => props.isPlaying,
    (playing, wasPlaying) => {
        if (!playing) {
            userPannedDuringPlay.value = false
        } else if (!wasPlaying) {
            userPannedDuringPlay.value = false
            if (props.followEnabled && !activeGesture && !overviewDrag) {
                framePlayheadIfNeeded(props.playheadS)
            }
        }
    },
)

watch(
    () => props.followEnabled,
    (enabled) => {
        if (!enabled) return
        userPannedDuringPlay.value = false
        if (props.isPlaying && !activeGesture && !overviewDrag) {
            framePlayheadIfNeeded(props.playheadS)
        }
    },
)

watch(
    () => props.playheadS,
    (t) => {
        if (
            !props.followEnabled ||
            !props.isPlaying ||
            userPannedDuringPlay.value ||
            activeGesture ||
            overviewDrag
        )
            return
        framePlayheadIfNeeded(t)
    },
)

// --- Readout Helpers ---
const formatSignedMs = (ms: number): string => {
    const rounded = Math.round(ms * 10) / 10
    if (Math.abs(rounded) < 0.05) return '0.0 ms'
    return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)} ms`
}

const formatLaterLine = (later: TimingLaterImpact): string => {
    const t = i18n.value.commands.timing
    if (later.count <= 0) return ''
    if (Math.abs(later.deltaS) * 1000 >= 0.05) {
        const tpl = pluralForm(settings.locale, t.laterShiftTime, later.count)
        const ms = later.deltaS * 1000
        const signed = `${ms > 0 ? '+' : '−'}${Math.abs(ms).toFixed(1)}`
        return interpolateRaw(tpl, formatCount(later.count), signed)
    }
    if (Math.abs(later.deltaBeats) >= 1e-4) {
        const tpl = pluralForm(settings.locale, t.laterShiftBeats, later.count)
        const signed = `${later.deltaBeats > 0 ? '+' : '−'}${Math.abs(later.deltaBeats).toFixed(2)}`
        return interpolateRaw(tpl, formatCount(later.count), signed)
    }
    return t.laterStay
}

const snapBadgeFor = (kind: SnapKind, offBeat: boolean): string | undefined => {
    if (kind === 'sound' || kind === 'detectedBeat') return i18n.value.commands.timing.soundBadge
    if (offBeat) return i18n.value.commands.timing.offBeatBadge
    return undefined
}

// --- Pointer and touch input
const toPointerKind = (pointerType: string): PointerKind =>
    pointerType === 'touch' ? 'touch' : pointerType === 'pen' ? 'pen' : 'mouse'

type SectionLineGesture = {
    readonly kind: 'section-line'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly baseDraft: TimingDraft
    readonly baseSelection: TimingSelection
    readonly index: number
    readonly startTimeS: number
    loupeSide?: LoupeSide
    moved: boolean
    latestDraft: TimingDraft
}

type SectionLabelGesture = {
    readonly kind: 'section-label'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly baseDraft: TimingDraft
    readonly baseSelection: TimingSelection
    readonly index: number
    readonly startTimeS: number
    loupeSide?: LoupeSide
    moved: boolean
    latestDraft: TimingDraft
}

type BarlineDragGesture = {
    readonly kind: 'barline'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly baseDraft: TimingDraft
    readonly baseSelection: TimingSelection
    readonly sectionIndex: number
    readonly beat: number
    readonly startTimeS: number
    readonly trackPlayhead: boolean
    loupeSide?: LoupeSide
    moved: boolean
    latestDraft: TimingDraft
}

type LoopDragGesture = {
    readonly kind: 'loop'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly edge: 'start' | 'end' | 'create'
    readonly anchorTimeS: number
    readonly previousLoop: TimingLoopRange | null
}

type PanGesture = {
    readonly kind: 'pan'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly initialStartS: number
    readonly allowTap: boolean
    moved: boolean
}

type ScrubGesture = {
    readonly kind: 'scrub'
    readonly pointerId: number
    readonly pointerType: PointerKind
    lastTimeS: number
}

type PinchGesture = {
    readonly kind: 'pinch'
    readonly pointerIds: [number, number]
    readonly startDist: number
    readonly startScale: number
    readonly anchorTimeS: number
}

type ActiveGesture =
    | SectionLineGesture
    | SectionLabelGesture
    | BarlineDragGesture
    | LoopDragGesture
    | PanGesture
    | ScrubGesture
    | PinchGesture

const activePointers = new Map<number, { x: number; y: number }>()
let activeGesture: ActiveGesture | undefined
const getActiveGesture = () => activeGesture
const isDragging = ref(false)

let longPressTimer: ReturnType<typeof setTimeout> | undefined
const clearLongPress = () => {
    clearTimeout(longPressTimer)
    longPressTimer = undefined
}

const scheduleTouchLongPress = (
    kind: PointerKind,
    event: { clientX: number; clientY: number },
    pt: { x: number; y: number },
) => {
    if (kind !== 'touch' || !settings.touchLongPressContextMenu) return
    clearLongPress()
    const startClientX = event.clientX
    const startClientY = event.clientY
    const startPt = { ...pt }
    longPressTimer = setTimeout(() => {
        longPressTimer = undefined
        const g = getActiveGesture()
        if (
            !g ||
            (g.kind !== 'pan' &&
                g.kind !== 'barline' &&
                g.kind !== 'section-line' &&
                g.kind !== 'section-label') ||
            g.moved
        ) {
            return
        }
        activeGesture = undefined
        isDragging.value = false
        activePointers.clear()
        emit(
            'openContextMenu',
            buildContextMenuRequest(startClientX, startClientY, startPt, 'touch'),
        )
    }, 500)
}

const localPoint = (el: HTMLElement, event: { clientX: number; clientY: number }) => {
    const rect = el.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

const hitAt = (
    pt: { x: number; y: number },
    pointerType: PointerKind,
    mode: TimelineHitMode,
    targetDraft: TimingDraft = props.draft,
): TimelineHitResult =>
    hitTestTimeline({
        xPx: pt.x,
        yPx: pt.y,
        pointerType,
        mode,
        viewport: viewport.value,
        draft: targetDraft,
        form: props.form,
        selection: props.selection,
        loopRange: props.loopRange,
        suggestions: props.suggestions,
        measureText: measureLabelText,
        offsetLabel: i18n.value.commands.timing.offsetShort,
    })

const selectSuggestion = (sug: TimingSuggestion, targetDraft: TimingDraft = props.draft) => {
    emit('select', {
        kind: 'suggestion',
        suggestionId: sug.id,
        sectionIndex: sug.updatesSectionIndex ?? findSectionIndexAtAudioS(targetDraft, sug.timeS),
        beat: 0,
    })
}

const buildContextMenuRequest = (
    clientX: number,
    clientY: number,
    pt: { x: number; y: number },
    pointerType: PointerKind,
): CanvasContextMenuRequest => {
    const hit = hitAt(pt, pointerType, 'tap')
    const rawTimeS = Math.max(0, Math.min(durationS.value, xToTime(pt.x, viewport.value)))
    if (hit.kind === 'barline') {
        const sound = findNearestSoundS({
            timeS: hit.timeS,
            radiusS: SNAP_MAX_RADIUS_S,
            buffer: props.buffer,
            model: props.model,
        })
        return {
            clientX,
            clientY,
            target: hit,
            rawTimeS,
            snappedTimeS: hit.timeS,
            snappedBeat: hit.beat,
            snapKind: 'grid',
            timeSnappedTimeS: sound?.timeS ?? hit.timeS,
            timeSnapKind: sound?.kind ?? 'none',
        }
    }
    const beatSnap = snapForBeatEdit({
        draft: props.draft,
        timeS: rawTimeS,
        config: props.snap,
        pxPerSecond: pxPerSecond.value,
        pointerType,
        buffer: props.buffer,
        model: props.model,
    })
    const timeSnap = snapForTimeEdit({
        timeS: rawTimeS,
        config: props.snap,
        pxPerSecond: pxPerSecond.value,
        pointerType,
        buffer: props.buffer,
        model: props.model,
    })
    const snappedTimeS =
        hit.kind === 'flag' || hit.kind === 'suggestion'
            ? hit.timeS
            : beatSnap.kind !== 'none'
              ? beatSnap.timeS
              : timeSnap.timeS
    const timeSnappedTimeS =
        hit.kind === 'flag' || hit.kind === 'suggestion' ? hit.timeS : timeSnap.timeS
    return {
        clientX,
        clientY,
        target: hit,
        rawTimeS,
        snappedTimeS,
        snappedBeat: beatSnap.beat ?? 0,
        snapKind: beatSnap.kind !== 'none' ? beatSnap.kind : timeSnap.kind,
        timeSnappedTimeS,
        timeSnapKind: timeSnap.kind,
    }
}

const beginPinch = (el: HTMLElement) => {
    clearLongPress()
    // 2nd finger mid-drag cancels any active edit drag before starting pinch-zoom.
    if (activeGesture?.kind === 'scrub') {
        emit('scrubEnd', activeGesture.lastTimeS)
    } else if (activeGesture?.kind === 'loop') {
        emit('restoreLoopRange', activeGesture.previousLoop)
    } else if (
        activeGesture &&
        (activeGesture.kind === 'section-line' ||
            activeGesture.kind === 'section-label' ||
            activeGesture.kind === 'barline') &&
        activeGesture.moved
    ) {
        emit('cancelDrag', activeGesture.baseDraft, activeGesture.baseSelection)
        if (activeGesture.kind === 'barline' && activeGesture.trackPlayhead) {
            emit('seek', Math.max(0, Math.min(durationS.value, activeGesture.startTimeS)))
        }
    }

    const [p0Id, p1Id] = activePointers.keys()
    if (p0Id === undefined || p1Id === undefined) return
    const p0 = activePointers.get(p0Id)
    const p1 = activePointers.get(p1Id)
    if (!p0 || !p1) return
    const dist = Math.max(12, Math.hypot(p1.x - p0.x, p1.y - p0.y))
    const midX = (p0.x + p1.x) * 0.5
    activeGesture = {
        kind: 'pinch',
        pointerIds: [p0Id, p1Id],
        startDist: dist,
        startScale: pxPerSecond.value,
        anchorTimeS: xToTime(midX, viewport.value),
    }
    isDragging.value = true
    readout.value = undefined
    loupeState.value = null
    snapIndicator.value = null
    if (props.isPlaying) {
        userPannedDuringPlay.value = true
    }
    try {
        el.setPointerCapture(p0Id)
        el.setPointerCapture(p1Id)
    } catch {
        // Ignore synthetic pointer capture failure.
    }
}

const updateDragVisuals = (params: {
    readonly pointerType: PointerKind
    readonly targetTimeS: number
    readonly originTimeS: number
    readonly snapTimeS?: number
    readonly snapKind: SnapKind
    readonly offBeat: boolean
    readonly fingerX: number
    readonly fingerY: number
    readonly lines: readonly string[]
    readonly gesture: SectionLineGesture | SectionLabelGesture | BarlineDragGesture
}) => {
    const badge = snapBadgeFor(params.snapKind, params.offBeat)
    snapIndicator.value =
        params.snapKind === 'sound' || params.snapKind === 'detectedBeat'
            ? { timeS: params.snapTimeS ?? params.targetTimeS, kind: params.snapKind, badge }
            : null

    if (params.pointerType !== 'mouse') {
        const layout = computeTimelineLayout(viewport.value, props.form)
        const placement = computeLoupePlacement(
            params.fingerX,
            params.fingerY,
            viewport.value,
            layout.audioTop,
            params.gesture.loupeSide,
        )
        params.gesture.loupeSide = placement.side
        loupeState.value = {
            targetTimeS: params.targetTimeS,
            originTimeS: params.originTimeS,
            snapTimeS:
                params.snapKind !== 'none' ? (params.snapTimeS ?? params.targetTimeS) : undefined,
            fingerX: params.fingerX,
            fingerY: params.fingerY,
            preferredSide: placement.side,
            primaryText: params.lines[0] ?? '',
            secondaryText: params.lines[1],
            badge,
        }
        readout.value = undefined
    } else {
        loupeState.value = null
        readout.value = {
            lines: params.lines,
            badge,
            xPx: timeToX(params.targetTimeS, viewport.value),
            yPx: params.fingerY,
            pointerType: 'mouse',
        }
    }
}

const onMainPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    const el = mainCanvas.value
    if (!el) return
    const pt = localPoint(el, event)
    const kind = toPointerKind(event.pointerType)
    activePointers.set(event.pointerId, pt)

    // 2nd finger always cancels any handle drag and enters pinch-zoom + pan before any settle hook.
    if (activePointers.size >= 2) {
        beginPinch(el)
        event.preventDefault()
        return
    }

    let currentDraft = props.draft
    if (props.beforeInteract) {
        const committed = props.beforeInteract()
        if (!committed) {
            activePointers.delete(event.pointerId)
            event.preventDefault()
            return
        }
        currentDraft = committed
    }

    const hit = hitAt(pt, kind, 'drag', currentDraft)

    if (hit.kind === 'suggestion') {
        const sug = props.suggestions.find((s) => s.id === hit.suggestionId)
        if (sug) selectSuggestion(sug, currentDraft)
        activePointers.delete(event.pointerId)
        event.preventDefault()
        return
    }

    try {
        el.setPointerCapture(event.pointerId)
    } catch {
        // Synthetic pointer events may not support capture.
    }

    if (hit.kind === 'loop-handle' && props.loopRange) {
        activeGesture = {
            kind: 'loop',
            pointerId: event.pointerId,
            pointerType: kind,
            edge: hit.edge,
            anchorTimeS: hit.edge === 'start' ? props.loopRange.endS : props.loopRange.startS,
            previousLoop: props.loopRange,
        }
        isDragging.value = true
        event.preventDefault()
        return
    }

    // Mouse drag on empty loop bar creates a custom loop range.
    if (kind === 'mouse' && pt.y >= 0 && pt.y < TIMELINE_LOOP_BAR_HEIGHT) {
        const rawT = Math.max(0, Math.min(durationS.value, xToTime(pt.x, viewport.value)))
        const snapped = snapForLoopHandle({
            draft: currentDraft,
            timeS: rawT,
            config: props.snap,
            pxPerSecond: pxPerSecond.value,
            bypass: event.altKey,
        })
        const t0 = Math.max(0, Math.min(durationS.value, snapped.timeS))
        activeGesture = {
            kind: 'loop',
            pointerId: event.pointerId,
            pointerType: kind,
            edge: 'create',
            anchorTimeS: t0,
            previousLoop: props.loopRange,
        }
        isDragging.value = true
        event.preventDefault()
        return
    }

    if (hit.kind === 'flag') {
        const nextSel: TimingSelection = { kind: 'flag', anchorId: hit.anchorId }
        emit('select', nextSel)
        activeGesture = {
            kind: hit.part === 'label' ? 'section-label' : 'section-line',
            pointerId: event.pointerId,
            pointerType: kind,
            startX: pt.x,
            startY: pt.y,
            baseDraft: currentDraft,
            baseSelection: nextSel,
            index: hit.index,
            startTimeS: hit.timeS,
            moved: false,
            latestDraft: currentDraft,
        }
        isDragging.value = true
        scheduleTouchLongPress(kind, event, pt)
        event.preventDefault()
        return
    }

    if (hit.kind === 'barline') {
        const nextSel: TimingSelection = {
            kind: 'barline',
            sectionIndex: hit.sectionIndex,
            beat: hit.beat,
        }
        emit('select', nextSel)
        const trackPlayhead =
            !props.isPlaying &&
            hit.timeS >= -1e-6 &&
            hit.timeS <= durationS.value + 1e-6 &&
            Math.abs(props.playheadS - hit.timeS) <= 1e-3
        activeGesture = {
            kind: 'barline',
            pointerId: event.pointerId,
            pointerType: kind,
            startX: pt.x,
            startY: pt.y,
            baseDraft: currentDraft,
            baseSelection: nextSel,
            sectionIndex: hit.sectionIndex,
            beat: hit.beat,
            startTimeS: hit.timeS,
            trackPlayhead,
            moved: false,
            latestDraft: currentDraft,
        }
        isDragging.value = true
        scheduleTouchLongPress(kind, event, pt)
        event.preventDefault()
        return
    }

    if (hit.kind === 'playhead') {
        const t = Math.max(0, Math.min(durationS.value, hit.timeS))
        activeGesture = {
            kind: 'scrub',
            pointerId: event.pointerId,
            pointerType: kind,
            lastTimeS: t,
        }
        isDragging.value = true
        emit('scrubStart', t)
        event.preventDefault()
        return
    }

    // Body drag pans (tap without movement selects/seeks on pointerup).
    activeGesture = {
        kind: 'pan',
        pointerId: event.pointerId,
        pointerType: kind,
        startX: pt.x,
        startY: pt.y,
        initialStartS: startS.value,
        allowTap: true,
        moved: false,
    }
    isDragging.value = true

    // 500 ms touch long-press (10 px slop) opens canvas context menu when enabled.
    scheduleTouchLongPress(kind, event, pt)

    event.preventDefault()
}

const onMainPointerMove = (event: PointerEvent) => {
    const el = mainCanvas.value
    if (!el) return
    const pt = localPoint(el, event)
    if (activePointers.has(event.pointerId)) {
        activePointers.set(event.pointerId, pt)
    }

    if (!activeGesture) {
        if (event.pointerType === 'mouse') {
            const hoverHit = hitAt(pt, 'mouse', 'drag')
            hoveredTarget.value = hoverHit.kind === 'pan' ? null : hoverHit
            if (hoverHit.kind === 'flag') {
                cursorClass.value =
                    hoverHit.part === 'label' || hoverHit.index === 0
                        ? 'cursor-grab'
                        : 'cursor-ew-resize'
            } else if (hoverHit.kind === 'barline' || hoverHit.kind === 'loop-handle') {
                cursorClass.value = 'cursor-ew-resize'
            } else if (hoverHit.kind === 'suggestion') {
                cursorClass.value = 'cursor-pointer'
            } else {
                cursorClass.value = 'cursor-default'
            }
        }
        return
    }

    if (activeGesture.kind === 'pinch') {
        const p0 = activePointers.get(activeGesture.pointerIds[0])
        const p1 = activePointers.get(activeGesture.pointerIds[1])
        if (!p0 || !p1) return
        const dist = Math.max(12, Math.hypot(p1.x - p0.x, p1.y - p0.y))
        const midX = (p0.x + p1.x) * 0.5
        const nextScale = Math.max(
            minPxPerSecond.value,
            Math.min(
                maxPxPerSecond.value,
                activeGesture.startScale * (dist / activeGesture.startDist),
            ),
        )
        pxPerSecond.value = nextScale
        startS.value = clampStartS(activeGesture.anchorTimeS - midX / nextScale, nextScale)
        return
    }

    if (activeGesture.pointerId !== event.pointerId) return

    if (activeGesture.kind === 'scrub') {
        const t = Math.max(0, Math.min(durationS.value, xToTime(pt.x, viewport.value)))
        activeGesture.lastTimeS = t
        emit('scrubMove', t)
        return
    }

    if (activeGesture.kind === 'loop') {
        const rawT = Math.max(0, Math.min(durationS.value, xToTime(pt.x, viewport.value)))
        const snapped = snapForLoopHandle({
            draft: props.draft,
            timeS: rawT,
            config: props.snap,
            pxPerSecond: pxPerSecond.value,
            bypass: event.altKey,
        })
        const t = Math.max(0, Math.min(durationS.value, snapped.timeS))
        let start = activeGesture.edge === 'start' ? t : activeGesture.anchorTimeS
        let end = activeGesture.edge === 'start' ? activeGesture.anchorTimeS : t
        if (activeGesture.edge === 'create') {
            start = Math.min(activeGesture.anchorTimeS, t)
            end = Math.max(activeGesture.anchorTimeS, t)
        }
        if (end - start >= MIN_LOOP_DURATION_S) {
            emit('updateLoopRange', { startS: start, endS: end })
        }
        return
    }

    const threshold = activeGesture.pointerType === 'mouse' ? 4 : 6

    if (activeGesture.kind === 'pan') {
        const dx = pt.x - activeGesture.startX
        const dy = pt.y - activeGesture.startY
        const dist = Math.hypot(dx, dy)
        if (dist > 10) clearLongPress()
        if (!activeGesture.moved && dist < threshold) return
        if (!activeGesture.moved) {
            activeGesture.moved = true
            clearLongPress()
            cursorClass.value = 'cursor-grabbing'
            if (props.isPlaying) userPannedDuringPlay.value = true
        }
        startS.value = clampStartS(activeGesture.initialStartS - dx / pxPerSecond.value)
        return
    }

    const dx = pt.x - activeGesture.startX
    const dy = pt.y - activeGesture.startY
    if (Math.hypot(dx, dy) > 10) clearLongPress()
    if (!activeGesture.moved && Math.abs(dx) < threshold) return
    if (!activeGesture.moved) {
        activeGesture.moved = true
        clearLongPress()
        if (props.isPlaying) userPannedDuringPlay.value = true
    }
    const rawT = activeGesture.startTimeS + dx / pxPerSecond.value
    const rounding = event.altKey || !props.snap.enabled ? 'exact' : 'clean'

    // Section 2+ Label drag: Beat edit keeping previous BPM fixed.
    if (activeGesture.kind === 'section-label' && activeGesture.index > 0) {
        cursorClass.value = 'cursor-grabbing'
        const snapped = snapForBeatEdit({
            draft: activeGesture.baseDraft,
            timeS: rawT,
            config: props.snap,
            pxPerSecond: pxPerSecond.value,
            pointerType: activeGesture.pointerType,
            gridSectionIndex: activeGesture.index - 1,
            bypass: event.altKey,
            buffer: props.buffer,
            model: props.model,
        })
        if (snapped.beat === undefined) return
        const res = setBeat(
            activeGesture.baseDraft,
            activeGesture.index,
            snapped.beat,
            props.lockLater,
        )
        if (!res.ok) return
        activeGesture.latestDraft = res.draft
        const nextTimes = computeAnchorTimes(res.draft)
        const nextTimeS = nextTimes[activeGesture.index] ?? snapped.timeS
        const movedAnchor = res.draft.anchors[activeGesture.index]
        const dispBeat = movedAnchor ? toDisplayedBeat(movedAnchor.beat) : 1
        const beatText = interpolateRaw(
            i18n.value.commands.timing.beatShort,
            formatBpm(Number(dispBeat.toFixed(2))),
        )
        const deltaMs = (nextTimeS - activeGesture.startTimeS) * 1000
        const lines = [beatText, `${formatSectionTimeS(nextTimeS)} · ${formatSignedMs(deltaMs)}`]
        const laterLine = formatLaterLine(res.later)
        if (laterLine) lines.push(laterLine)
        updateDragVisuals({
            pointerType: activeGesture.pointerType,
            targetTimeS: nextTimeS,
            originTimeS: activeGesture.startTimeS,
            snapTimeS: snapped.timeS,
            snapKind: snapped.kind,
            offBeat: snapped.offBeat,
            fingerX: pt.x,
            fingerY: pt.y,
            lines,
            gesture: activeGesture,
        })
        emit('previewDraft', res.draft, activeGesture.baseSelection)
        return
    }

    // Section Line drag (and Section 1 Label drag): Time / Offset edit keeping all beats fixed.
    if (activeGesture.kind === 'section-line' || activeGesture.kind === 'section-label') {
        if (activeGesture.kind === 'section-label') cursorClass.value = 'cursor-grabbing'
        const snapped = snapForTimeEdit({
            timeS: rawT,
            config: props.snap,
            pxPerSecond: pxPerSecond.value,
            pointerType: activeGesture.pointerType,
            bypass: event.altKey,
            buffer: props.buffer,
            model: props.model,
        })
        const bounds = getSectionTimeBounds(
            activeGesture.baseDraft,
            activeGesture.index,
            props.lockLater,
        )
        const targetT = bounds
            ? Math.max(bounds.minTimeS, Math.min(bounds.maxTimeS, snapped.timeS))
            : snapped.timeS
        const res = setTime(
            activeGesture.baseDraft,
            activeGesture.index,
            targetT,
            props.lockLater,
            rounding,
        )
        if (!res.ok) return
        activeGesture.latestDraft = res.draft
        const nextTimes = computeAnchorTimes(res.draft)
        const nextTimeS = nextTimes[activeGesture.index] ?? targetT
        const deltaMs = (nextTimeS - activeGesture.startTimeS) * 1000
        const lines: string[] = []
        if (activeGesture.index === 0) {
            lines.push(
                `${i18n.value.commands.timing.offsetShort} ${(res.draft.offset * 1000).toFixed(1)} ms`,
            )
            lines.push(formatSignedMs(deltaMs))
        } else {
            const prevBpm = res.draft.anchors[activeGesture.index - 1]?.bpm ?? 120
            lines.push(`${formatBpm(Number(prevBpm.toFixed(3)))} BPM`)
            lines.push(`${formatSectionTimeS(nextTimeS)} · ${formatSignedMs(deltaMs)}`)
        }
        const laterLine = formatLaterLine(res.later)
        if (laterLine) lines.push(laterLine)
        updateDragVisuals({
            pointerType: activeGesture.pointerType,
            targetTimeS: nextTimeS,
            originTimeS: activeGesture.startTimeS,
            snapTimeS: snapped.timeS,
            snapKind: snapped.kind,
            offBeat: false,
            fingerX: pt.x,
            fingerY: pt.y,
            lines,
            gesture: activeGesture,
        })
        emit('previewDraft', res.draft, activeGesture.baseSelection)
        return
    }

    // Drawn Barline drag: BPM edit holding section start fixed.
    const snapped = snapForTimeEdit({
        timeS: rawT,
        config: props.snap,
        pxPerSecond: pxPerSecond.value,
        pointerType: activeGesture.pointerType,
        bypass: event.altKey,
        buffer: props.buffer,
        model: props.model,
    })
    const bounds = getBarlineTimeBounds(
        activeGesture.baseDraft,
        activeGesture.sectionIndex,
        activeGesture.beat,
        props.lockLater,
    )
    const targetT = bounds
        ? Math.max(bounds.minTimeS, Math.min(bounds.maxTimeS, snapped.timeS))
        : snapped.timeS
    const res = dragBarline(
        activeGesture.baseDraft,
        activeGesture.sectionIndex,
        activeGesture.beat,
        targetT,
        props.lockLater,
        rounding,
    )
    if (!res.ok) return
    activeGesture.latestDraft = res.draft
    const solvedBpm = res.draft.anchors[activeGesture.sectionIndex]?.bpm ?? 120
    const nextBarT = draftBeatToAudioS(res.draft, activeGesture.beat)
    const deltaMs = (nextBarT - activeGesture.startTimeS) * 1000
    const lines = [
        `${formatBpm(Number(solvedBpm.toFixed(3)))} BPM`,
        `${formatSectionTimeS(nextBarT)} · ${formatSignedMs(deltaMs)}`,
    ]
    const laterLine = formatLaterLine(res.later)
    if (laterLine) lines.push(laterLine)
    updateDragVisuals({
        pointerType: activeGesture.pointerType,
        targetTimeS: nextBarT,
        originTimeS: activeGesture.startTimeS,
        snapTimeS: snapped.timeS,
        snapKind: snapped.kind,
        offBeat: false,
        fingerX: pt.x,
        fingerY: pt.y,
        lines,
        gesture: activeGesture,
    })
    emit('previewDraft', res.draft, activeGesture.baseSelection)
    if (activeGesture.trackPlayhead) {
        emit('seek', Math.max(0, Math.min(durationS.value, nextBarT)))
    }
}

const finishMainPointer = (event: PointerEvent, cancelled: boolean) => {
    const el = mainCanvas.value
    const pt = el ? localPoint(el, event) : { x: 0, y: 0 }
    activePointers.delete(event.pointerId)
    clearLongPress()

    if (!activeGesture) return

    if (activeGesture.kind === 'pinch') {
        const [firstEntry] = activePointers.entries()
        if (activePointers.size === 1 && firstEntry) {
            const [remId, remPt] = firstEntry
            activeGesture = {
                kind: 'pan',
                pointerId: remId,
                pointerType: 'touch',
                startX: remPt.x,
                startY: remPt.y,
                initialStartS: startS.value,
                allowTap: false,
                moved: true,
            }
            return
        }
        activeGesture = undefined
        isDragging.value = false
        cursorClass.value = 'cursor-default'
        return
    }

    if (activeGesture.pointerId !== event.pointerId) return
    const gesture = activeGesture
    activeGesture = undefined
    isDragging.value = false
    readout.value = undefined
    loupeState.value = null
    snapIndicator.value = null
    cursorClass.value = 'cursor-default'

    if (gesture.kind === 'scrub') {
        emit('scrubEnd', gesture.lastTimeS)
        return
    }

    if (gesture.kind === 'loop') {
        if (cancelled) emit('restoreLoopRange', gesture.previousLoop)
        return
    }

    if (
        gesture.kind === 'section-line' ||
        gesture.kind === 'section-label' ||
        gesture.kind === 'barline'
    ) {
        if (cancelled) {
            if (gesture.moved) {
                emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
                if (gesture.kind === 'barline' && gesture.trackPlayhead) {
                    emit('seek', Math.max(0, Math.min(durationS.value, gesture.startTimeS)))
                }
            }
        } else if (gesture.moved) {
            emit('commitDrag', gesture.latestDraft, gesture.baseSelection)
        } else if (gesture.kind === 'barline' || gesture.kind === 'section-line') {
            emit('seek', Math.max(0, Math.min(durationS.value, gesture.startTimeS)))
        }
        return
    }

    if (!cancelled && !gesture.moved && gesture.allowTap) {
        const tapHit = hitAt(pt, gesture.pointerType, 'tap')
        if (tapHit.kind === 'suggestion') {
            const sug = props.suggestions.find((s) => s.id === tapHit.suggestionId)
            if (sug) selectSuggestion(sug)
            return
        }
        if (tapHit.kind === 'flag') {
            emit('select', { kind: 'flag', anchorId: tapHit.anchorId })
            if (tapHit.part === 'line') {
                emit('seek', Math.max(0, Math.min(durationS.value, tapHit.timeS)))
            }
            return
        }
        if (tapHit.kind === 'barline') {
            emit('select', {
                kind: 'barline',
                sectionIndex: tapHit.sectionIndex,
                beat: tapHit.beat,
            })
            emit('seek', Math.max(0, Math.min(durationS.value, tapHit.timeS)))
            return
        }
        emit('seek', Math.max(0, Math.min(durationS.value, tapHit.timeS)))
    }
}

const onMainPointerUp = (event: PointerEvent) => {
    finishMainPointer(event, false)
}
const onMainPointerCancel = (event: PointerEvent) => {
    finishMainPointer(event, true)
}
const onMainPointerLeave = () => {
    if (!activeGesture) {
        hoveredTarget.value = null
        cursorClass.value = 'cursor-default'
    }
}

const onMainDoubleClick = (event: MouseEvent) => {
    const el = mainCanvas.value
    if (!el) return
    if (props.beforeInteract && !props.beforeInteract()) return
    const pt = localPoint(el, event)
    const layout = computeTimelineLayout(viewport.value, props.form)
    if (pt.y < layout.audioTop) return
    const hit = hitAt(pt, 'mouse', 'tap')
    if (hit.kind === 'flag' || hit.kind === 'suggestion') return
    if (hit.kind === 'barline' && !event.altKey) {
        if (hit.beat > 0) emit('addSectionAtBeat', hit.beat)
        return
    }
    const rawT = Math.max(0, Math.min(durationS.value, xToTime(pt.x, viewport.value)))
    const snapped = snapForBeatEdit({
        draft: props.draft,
        timeS: rawT,
        config: props.snap,
        pxPerSecond: pxPerSecond.value,
        pointerType: 'mouse',
        bypass: event.altKey,
        buffer: props.buffer,
        model: props.model,
    })
    if (snapped.beat !== undefined && snapped.beat > 0) {
        emit('addSectionAtBeat', snapped.beat)
    }
}

const onMainContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    const el = mainCanvas.value
    if (!el) return
    if (props.beforeInteract && !props.beforeInteract()) return
    const pt = localPoint(el, event)
    emit('openContextMenu', buildContextMenuRequest(event.clientX, event.clientY, pt, 'mouse'))
}

const onWheel = (event: WheelEvent) => {
    const el = mainCanvas.value
    if (!el || !(widthPx.value > 0)) return
    event.preventDefault()

    const rect = el.getBoundingClientRect()
    const xPx = event.clientX - rect.left
    if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * 0.004)
        if (props.isPlaying) userPannedDuringPlay.value = true
        zoomAtX(factor, xPx)
        return
    }

    const deltaPx =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey
            ? event.deltaX || event.deltaY
            : event.deltaY
    if (props.isPlaying) userPannedDuringPlay.value = true
    startS.value = clampStartS(startS.value + deltaPx / pxPerSecond.value)
}

// Safari macOS trackpad pinch zoom (ignored while any touch pointer is down so iOS never double-pinches).
let safariGestureStartScale: number | undefined
let safariGestureAnchorT = 0
let safariGestureAnchorX = 0
type SafariGestureEvent = Event & { scale?: number; clientX?: number }

const onSafariGestureStart = (event: Event) => {
    if (activePointers.size > 0) return
    const el = mainCanvas.value
    if (!el) return
    event.preventDefault()
    const ge = event as SafariGestureEvent
    const rect = el.getBoundingClientRect()
    safariGestureAnchorX = (ge.clientX ?? rect.left + rect.width * 0.5) - rect.left
    safariGestureAnchorT = xToTime(safariGestureAnchorX, viewport.value)
    safariGestureStartScale = pxPerSecond.value
}

const onSafariGestureChange = (event: Event) => {
    if (activePointers.size > 0 || safariGestureStartScale === undefined) return
    event.preventDefault()
    const ge = event as SafariGestureEvent
    const scale = ge.scale ?? 1
    if (!(scale > 0)) return
    const nextScale = Math.max(
        minPxPerSecond.value,
        Math.min(maxPxPerSecond.value, safariGestureStartScale * scale),
    )
    if (props.isPlaying) userPannedDuringPlay.value = true
    pxPerSecond.value = nextScale
    startS.value = clampStartS(safariGestureAnchorT - safariGestureAnchorX / nextScale, nextScale)
}

const onSafariGestureEnd = () => {
    safariGestureStartScale = undefined
}

const zoomAtX = (factor: number, anchorX: number) => {
    const anchorTime = xToTime(anchorX, viewport.value)
    const nextScale = Math.max(
        minPxPerSecond.value,
        Math.min(maxPxPerSecond.value, pxPerSecond.value * factor),
    )
    pxPerSecond.value = nextScale
    startS.value = clampStartS(anchorTime - anchorX / nextScale, nextScale)
}

const zoomBy = (factor: number) => {
    const playheadX = timeToX(props.playheadS, viewport.value)
    const anchorX =
        playheadX >= 0 && playheadX <= widthPx.value ? playheadX : Math.max(0, widthPx.value * 0.5)
    zoomAtX(factor, anchorX)
}

const zoomToRange = (rangeStartS: number, rangeEndS: number) => {
    const span = Math.max(1, rangeEndS - rangeStartS)
    const padded = span * 1.1
    const targetScale = Math.max(
        minPxPerSecond.value,
        Math.min(maxPxPerSecond.value, Math.max(1, widthPx.value) / padded),
    )
    pxPerSecond.value = targetScale
    const actualViewSpan = targetScale > 0 ? Math.max(1, widthPx.value) / targetScale : span
    startS.value = clampStartS(rangeStartS - Math.max(0, actualViewSpan - span) / 2, targetScale)
    if (props.isPlaying) {
        const viewEnd = startS.value + actualViewSpan
        const tol = 1e-3
        const minSong = Math.min(0, props.draft.offset)
        const wholeSongVisible = minSong >= startS.value - tol && durationS.value <= viewEnd + tol
        const loop = props.loopRange
        const loopVisible =
            !!loop &&
            loop.endS > loop.startS &&
            loop.startS >= startS.value - tol &&
            loop.endS <= viewEnd + tol
        const rel = actualViewSpan > 0 ? (props.playheadS - startS.value) / actualViewSpan : 0
        if (!wholeSongVisible && !loopVisible && (rel < 0 || rel > 0.85)) {
            userPannedDuringPlay.value = true
        }
    }
}

const showWholeSong = () => {
    const minT = Math.min(0, props.draft.offset)
    zoomToRange(minT, Math.max(minT + 1, durationS.value))
}

const jumpToTime = (timeS: number) => {
    const loop = props.loopRange
    const clampedByLoop =
        props.isPlaying &&
        !!loop &&
        loop.endS > loop.startS &&
        (timeS < loop.startS || timeS >= loop.endS)
    userPannedDuringPlay.value = clampedByLoop
    const span = pxPerSecond.value > 0 ? Math.max(1, widthPx.value) / pxPerSecond.value : 10
    startS.value = clampStartS(timeS - span * 0.25)
    emit('seek', Math.max(0, Math.min(durationS.value, timeS)))
}

const cancelActiveDrag = (): boolean => {
    clearLongPress()
    if (!activeGesture) return false
    const gesture = activeGesture
    activeGesture = undefined
    activePointers.clear()
    isDragging.value = false
    readout.value = undefined
    loupeState.value = null
    snapIndicator.value = null
    cursorClass.value = 'cursor-default'
    if (
        (gesture.kind === 'section-line' ||
            gesture.kind === 'section-label' ||
            gesture.kind === 'barline') &&
        gesture.moved
    ) {
        emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
        if (gesture.kind === 'barline' && gesture.trackPlayhead) {
            emit('seek', Math.max(0, Math.min(durationS.value, gesture.startTimeS)))
        }
    } else if (gesture.kind === 'scrub') {
        emit('scrubEnd', gesture.lastTimeS)
    } else if (gesture.kind === 'loop') {
        emit('restoreLoopRange', gesture.previousLoop)
    }
    return true
}

// --- Overview Strip Interaction ---
let overviewDrag:
    | {
          readonly pointerId: number
          readonly startX: number
          readonly initialStartS: number
          readonly mode: 'pan-box' | 'seek-or-pan'
          moved: boolean
      }
    | undefined

const onOverviewPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    if (props.beforeInteract && !props.beforeInteract()) {
        event.preventDefault()
        return
    }
    const el = overviewCanvas.value
    if (!el || !(overviewWidthPx.value > 0)) return
    const pt = localPoint(el, event)
    const hit = hitTestOverview(pt.x, overviewWidthPx.value, durationS.value, viewport.value)
    try {
        el.setPointerCapture(event.pointerId)
    } catch {
        // Ignore synthetic pointers.
    }
    overviewDrag = {
        pointerId: event.pointerId,
        startX: pt.x,
        initialStartS: startS.value,
        mode: hit.kind === 'overview-viewport' ? 'pan-box' : 'seek-or-pan',
        moved: false,
    }
    if (hit.kind === 'overview-track') {
        const span = pxPerSecond.value > 0 ? widthPx.value / pxPerSecond.value : durationS.value
        startS.value = clampStartS(hit.timeS - span * 0.5)
    }
    event.preventDefault()
}

const onOverviewPointerMove = (event: PointerEvent) => {
    const el = overviewCanvas.value
    if (overviewDrag?.pointerId !== event.pointerId || !el) return
    const pt = localPoint(el, event)
    const dx = pt.x - overviewDrag.startX
    if (!overviewDrag.moved && Math.abs(dx) < 3) return
    overviewDrag.moved = true
    if (props.isPlaying) userPannedDuringPlay.value = true
    if (overviewDrag.mode === 'pan-box') {
        const deltaS = (dx / Math.max(1, overviewWidthPx.value)) * durationS.value
        startS.value = clampStartS(overviewDrag.initialStartS + deltaS)
    } else {
        const targetS = Math.max(
            0,
            Math.min(
                durationS.value,
                (pt.x / Math.max(1, overviewWidthPx.value)) * durationS.value,
            ),
        )
        const span = pxPerSecond.value > 0 ? widthPx.value / pxPerSecond.value : durationS.value
        startS.value = clampStartS(targetS - span * 0.5)
    }
}

const onOverviewPointerUp = (event: PointerEvent) => {
    const el = overviewCanvas.value
    if (overviewDrag?.pointerId !== event.pointerId) return
    const drag = overviewDrag
    overviewDrag = undefined
    if (!drag.moved && el) {
        const pt = localPoint(el, event)
        const hit = hitTestOverview(pt.x, overviewWidthPx.value, durationS.value, viewport.value)
        const loop = props.loopRange
        if (
            props.isPlaying &&
            loop &&
            loop.endS > loop.startS &&
            (hit.timeS < loop.startS || hit.timeS >= loop.endS)
        ) {
            userPannedDuringPlay.value = true
        }
        emit('seek', hit.timeS)
    }
}

const onOverviewPointerCancel = (event: PointerEvent) => {
    if (overviewDrag?.pointerId === event.pointerId) overviewDrag = undefined
}

// --- Observers & Lifecycle ---
let resizeObserver: ResizeObserver | undefined
let dprQuery: MediaQueryList | undefined

const updateDpr = () => {
    dpr.value = window.devicePixelRatio || 1
    dprQuery?.removeEventListener('change', updateDpr)
    dprQuery = window.matchMedia(`(resolution: ${dpr.value}dppx)`)
    dprQuery.addEventListener('change', updateDpr)
}

const measure = () => {
    const main = mainContainer.value
    if (main) {
        widthPx.value = Math.max(1, Math.floor(main.clientWidth))
        heightPx.value = Math.max(1, Math.floor(main.clientHeight))
        fontFamily.value = getComputedStyle(main).fontFamily || fontFamily.value
    }
    const ov = overviewCanvas.value
    if (ov) {
        overviewWidthPx.value = Math.max(1, Math.floor(ov.clientWidth))
    }
    if (pxPerSecond.value < minPxPerSecond.value) {
        pxPerSecond.value = minPxPerSecond.value
    }
    startS.value = clampStartS(startS.value)
    scheduleDraw()
}

onMounted(() => {
    updateDpr()
    resizeObserver = new ResizeObserver(measure)
    if (mainContainer.value) resizeObserver.observe(mainContainer.value)
    if (overviewCanvas.value) resizeObserver.observe(overviewCanvas.value)
    const el = mainCanvas.value
    el?.addEventListener('gesturestart', onSafariGestureStart)
    el?.addEventListener('gesturechange', onSafariGestureChange)
    el?.addEventListener('gestureend', onSafariGestureEnd)
    measure()
})

onBeforeUnmount(() => {
    clearLongPress()
    cancelAnimationFrame(drawFrame)
    resizeObserver?.disconnect()
    dprQuery?.removeEventListener('change', updateDpr)
    const el = mainCanvas.value
    if (el) {
        el.removeEventListener('gesturestart', onSafariGestureStart)
        el.removeEventListener('gesturechange', onSafariGestureChange)
        el.removeEventListener('gestureend', onSafariGestureEnd)
        // Zero visible backing stores on unmount to release iOS Safari canvas memory immediately.
        el.width = 0
        el.height = 0
    }
    const ov = overviewCanvas.value
    if (ov) {
        ov.width = 0
        ov.height = 0
    }
    measureCtx = null
    tileCache?.dispose()
    tileCache = undefined
})

const getPxPerSecond = () => pxPerSecond.value

defineExpose({
    zoomBy,
    zoomToRange,
    showWholeSong,
    jumpToTime,
    cancelActiveDrag,
    getPxPerSecond,
    isDragging,
})
</script>

<template>
    <div class="flex size-full min-h-0 flex-col bg-bg select-none" data-timing-canvas-wrap>
        <div
            class="relative shrink-0 border-b border-white/10 bg-bg"
            :style="{ height: `${overviewHeightPx}px` }"
        >
            <canvas
                ref="overviewCanvas"
                class="block size-full cursor-pointer touch-none"
                role="img"
                :aria-label="i18n.commands.timing.overviewLabel"
                data-timing-overview
                @pointerdown="onOverviewPointerDown"
                @pointermove="onOverviewPointerMove"
                @pointerup="onOverviewPointerUp"
                @pointercancel="onOverviewPointerCancel"
                @contextmenu.prevent
            />
        </div>
        <div ref="mainContainer" class="relative min-h-0 flex-1 overflow-hidden">
            <canvas
                ref="mainCanvas"
                class="block size-full touch-none"
                :class="cursorClass"
                role="img"
                :aria-label="i18n.commands.timing.timelineLabel"
                data-timing-timeline
                :data-timing-start-s="startS"
                :data-timing-px-per-s="pxPerSecond"
                @pointerdown="onMainPointerDown"
                @pointermove="onMainPointerMove"
                @pointerup="onMainPointerUp"
                @pointercancel="onMainPointerCancel"
                @pointerleave="onMainPointerLeave"
                @dblclick="onMainDoubleClick"
                @wheel="onWheel"
                @contextmenu="onMainContextMenu"
            />
        </div>
    </div>
</template>
