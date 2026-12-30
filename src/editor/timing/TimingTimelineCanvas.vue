<script setup lang="ts">
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    useTemplateRef,
    watch,
    watchPostEffect,
} from 'vue'
import { i18n } from '../../i18n'
import { settings } from '../../settings'
import { theme } from '../../theme'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import {
    computeLoupePlacement,
    computeScrollBounds,
    computeTimelineLayout,
    createScalogramTileCache,
    createWaveformPyramid,
    draftBeatToAudioS,
    getTimingCanvasPalette,
    hitTestOverview,
    hitTestTimeline,
    overviewBox,
    renderOverview,
    renderTimeline,
    syncCanvasBackingSize,
    TIMELINE_LOOP_BAR_HEIGHT,
    TIMELINE_OVERVIEW_HEIGHTS,
    TIMELINE_RULER_HEIGHT,
    timeToX,
    xToTime,
    type LoupeSide,
    type PointerKind,
    type ScalogramTileCache,
    type TimelineHitMode,
    type TimelineHitResult,
    type TimelineLoupeState,
    type TimelineReadout,
} from './canvas'
import {
    dragBarline,
    formatOffsetMs,
    formatSectionBeat,
    formatSectionBpm,
    formatSignedMs,
    getBarlineTimeBounds,
    MIN_LOOP_DURATION_S,
    setBeat,
    setTime,
    snapForBeatEdit,
    snapForTimeEdit,
} from './core'
import TimingModelOutputs from './TimingModelOutputs.vue'
import type {
    CachedTimingModel,
    CanvasContextMenuRequest,
    SnapConfig,
    TimingDraft,
    TimingEditResult,
    TimingHitTarget,
    TimingLayoutForm,
    TimingLoopRange,
    TimingPlayhead,
    TimingSelection,
    TimingSuggestion,
    TimingViewport,
} from './types'

const props = defineProps<{
    buffer: AudioBuffer
    draft: TimingDraft
    form: TimingLayoutForm
    playhead: TimingPlayhead
    isPlaying: boolean
    followEnabled: boolean
    selection: TimingSelection
    loopRange: TimingLoopRange | null
    snap: SnapConfig
    lockLater: boolean
    model?: CachedTimingModel
    showModelOutputs: boolean
    suggestions: readonly TimingSuggestion[]
    noteTimesS: readonly number[]
    previewing: boolean
    contextGuideTimeS?: number | null
    beforeInteract?: () => TimingDraft | null
    canFollowMarker: (timeS: number) => boolean
}>()

const emit = defineEmits<{
    seek: [timeS: number, source?: 'tick']
    trackMarker: [timeS: number]
    scrubStart: [timeS: number]
    scrubMove: [timeS: number]
    scrubEnd: [timeS: number]
    select: [selection: TimingSelection]
    selectSuggestion: [id: string]
    previewDraft: [draft: TimingDraft, selection?: TimingSelection]
    commitDrag: [draft: TimingDraft, selection?: TimingSelection]
    cancelDrag: [baseDraft: TimingDraft, baseSelection: TimingSelection]
    updateLoopRange: [range: TimingLoopRange]
    addSectionAtBeat: [beat: number]
    openContextMenu: [request: CanvasContextMenuRequest]
}>()

const mainContainer = useTemplateRef<HTMLDivElement>('mainContainer')
const modelPointerX = ref<number>()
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
const gridDivision = computed(() => (props.snap.target === 'detected' ? 1 : props.snap.target))
// Keep the audio loop running unchanged until the pointer is released.
const loopPreview = shallowRef<TimingLoopRange>()
const visibleLoop = computed(() => loopPreview.value ?? props.loopRange)

const durationS = computed(() => Math.max(0.01, props.buffer.duration))
const firstTimeS = computed(() => Math.min(0, props.draft.offset))
const minPxPerSecond = computed(() =>
    Math.max(0.5, Math.max(1, widthPx.value) / (durationS.value - firstTimeS.value + 4)),
)
const maxPxPerSecond = computed(() => Math.min(48000, Math.max(800, props.buffer.sampleRate * 1.2)))

const viewport = computed<TimingViewport>(() => ({
    startS: startS.value,
    pxPerSecond: pxPerSecond.value,
    widthPx: widthPx.value,
    heightPx: heightPx.value,
}))

// During playback the cursors move over the canvas. While editing, paint the playhead
// under the selected grip, magnifier and readout on the canvas.
const canvasPlayhead = computed(() =>
    props.isPlaying && !readout.value && !loupeState.value ? undefined : props.playhead.timeS,
)
const palette = computed(() => getTimingCanvasPalette(theme.value))
// While panning, redraw the full song only when the box moves a physical pixel.
const viewBox = computed(() => overviewBox(overviewWidthPx.value, durationS.value, viewport.value))
const overviewLeft = computed(() => Math.round(viewBox.value.left * dpr.value) / dpr.value)
const overviewSpan = computed(() => viewBox.value.width)
const overviewX = computed(() =>
    Math.round(
        Math.min(1, Math.max(0, props.playhead.timeS / durationS.value)) * overviewWidthPx.value,
    ),
)
const cursorX = computed(() => Math.round(timeToX(props.playhead.timeS, viewport.value)))

const clampTime = (timeS: number) => Math.max(0, Math.min(durationS.value, timeS))
const clampStartS = (candidateStartS: number, scale = pxPerSecond.value): number => {
    const bounds = computeScrollBounds(durationS.value, props.draft.offset, scale)
    const viewSpan = scale > 0 ? Math.max(1, widthPx.value) / scale : durationS.value
    const maxStart = Math.max(bounds.minS, bounds.maxS - viewSpan * 0.5)
    return Math.max(bounds.minS, Math.min(maxStart, candidateStartS))
}

const pyramid = computed(() => createWaveformPyramid(props.buffer))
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
        drawTimeline()
    })
}

const drawTimeline = () => {
    const el = mainCanvas.value
    if (!el || widthPx.value <= 0 || heightPx.value <= 0) return
    syncCanvasBackingSize(el, widthPx.value, heightPx.value, dpr.value)
    const ctx = el.getContext('2d', { alpha: false })
    if (!ctx) return
    measureCtx = ctx
    renderTimeline(ctx, {
        viewport: viewport.value,
        dpr: dpr.value,
        theme: theme.value,
        draft: props.draft,
        durationS: durationS.value,
        playheadS: canvasPlayhead.value,
        onTick: props.playhead.onTick,
        form: props.form,
        snapDivision: gridDivision.value,
        pyramid: pyramid.value,
        tileCache,
        selection: props.selection,
        hoveredTarget: hoveredTarget.value,
        loopRange: visibleLoop.value,
        suggestions: props.suggestions,
        weakRegions: props.model?.result.weak_regions,
        noteTimesS: props.noteTimesS,
        beatPeakTimes: props.model?.beatPeakTimes,
        barPeakTimes: props.model?.barPeakTimes,
        previewing: props.previewing,
        contextGuideTimeS: props.contextGuideTimeS,
        loupe: loupeState.value,
        readout: readout.value,
        rulerLabels: i18n.value.commands.timing,
        fontFamily: fontFamily.value,
    })
}

watchPostEffect(() => {
    const el = overviewCanvas.value
    const width = overviewWidthPx.value
    const height = overviewHeightPx.value
    if (!el || width <= 0 || height <= 0) return
    syncCanvasBackingSize(el, width, height, dpr.value)
    const ctx = el.getContext('2d', { alpha: false })
    if (!ctx) return
    renderOverview(ctx, {
        box: { left: overviewLeft.value, width: overviewSpan.value },
        widthPx: width,
        heightPx: height,
        dpr: dpr.value,
        theme: theme.value,
        durationS: durationS.value,
        draft: props.draft,
        pyramid: pyramid.value,
        weakRegions: props.model?.result.weak_regions,
        loopRange: visibleLoop.value,
    })
})

const rebuildAudioAssets = (buffer: AudioBuffer) => {
    tileCache?.dispose()
    tileCache = createScalogramTileCache(buffer, {
        theme: theme.value,
        onTileReady: scheduleDraw,
    })
    const initialSpan = Math.min(Math.max(4, buffer.duration), 10)
    const baseW = Math.max(320, widthPx.value || 640)
    pxPerSecond.value = Math.max(
        minPxPerSecond.value,
        Math.min(maxPxPerSecond.value, baseW / initialSpan),
    )
    // A long count-in can otherwise leave the entire waveform offscreen.
    startS.value = clampStartS(Math.max(firstTimeS.value - 0.5, -initialSpan / 4))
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
        canvasPlayhead,
        () => props.playhead.onTick,
        () => props.selection,
        visibleLoop,
        () => props.snap,
        () => props.model,
        () => props.suggestions,
        () => i18n.value.commands.timing,
        () => props.noteTimesS,
        () => props.previewing,
        () => props.contextGuideTimeS,
        hoveredTarget,
        viewport,
        dpr,
        readout,
        loupeState,
    ],
    scheduleDraw,
)

// Keep a fully visible song or loop in place when seeking or following playback.
const passageInView = (viewEnd: number) => {
    const left = startS.value - 1e-3
    const right = viewEnd + 1e-3
    if (firstTimeS.value >= left && durationS.value <= right) return true
    const loop = props.loopRange
    return !!loop && loop.endS > loop.startS && loop.startS >= left && loop.endS <= right
}

const framePlayheadIfNeeded = (t: number) => {
    if (!(pxPerSecond.value > 0) || !(widthPx.value > 0)) return
    const span = widthPx.value / pxPerSecond.value
    if (!(span > 0)) return
    if (passageInView(startS.value + span)) return
    const loop = props.loopRange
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
            if (props.followEnabled && !isDragging.value && !overviewDrag) {
                framePlayheadIfNeeded(props.playhead.timeS)
            }
        }
    },
)

watch(
    () => props.followEnabled,
    (enabled) => {
        if (!enabled) return
        userPannedDuringPlay.value = false
        if (props.isPlaying && !isDragging.value && !overviewDrag) {
            framePlayheadIfNeeded(props.playhead.timeS)
        }
    },
)

watch(
    () => props.playhead.timeS,
    (t) => {
        if (
            !props.followEnabled ||
            !props.isPlaying ||
            userPannedDuringPlay.value ||
            isDragging.value ||
            overviewDrag
        )
            return
        framePlayheadIfNeeded(t)
    },
)

const toPointerKind = (pointerType: string): PointerKind =>
    pointerType === 'touch' ? 'touch' : pointerType === 'pen' ? 'pen' : 'mouse'

type TimelineDrag = {
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly startTimeS: number
    moved: boolean
}

type EditGesture = TimelineDrag & {
    readonly baseDraft: TimingDraft
    readonly baseSelection: TimingSelection
    readonly trackPlayhead: boolean
    readonly index: number
    loupeSide?: LoupeSide
    latestDraft: TimingDraft
} & ({ readonly kind: 'section' } | { readonly kind: 'barline'; readonly beat: number })

type LoopDragGesture = TimelineDrag & {
    readonly kind: 'loop'
    readonly edge: 'start' | 'end' | 'create'
    readonly anchorTimeS: number
}

type PanGesture = {
    readonly kind: 'pan'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly initialStartS: number
    moved: boolean
}

type ScrubGesture = {
    readonly kind: 'scrub'
    readonly startTimeS: number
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

type ActiveGesture = EditGesture | LoopDragGesture | PanGesture | ScrubGesture | PinchGesture

const activePointers = new Map<number, { x: number; y: number }>()
const currentGesture = shallowRef<ActiveGesture>()
const isDragging = computed(() => !!currentGesture.value)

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
        const g = currentGesture.value
        if (!g || (g.kind !== 'pan' && g.kind !== 'barline' && g.kind !== 'section') || g.moved) {
            return
        }
        cancelActiveDrag()
        emit(
            'openContextMenu',
            buildContextMenuRequest(startClientX, startClientY, startPt, 'touch'),
        )
    }, 500)
}

const localPoint = (el: HTMLElement, event: { clientX: number; clientY: number }) => {
    const rect = el.getBoundingClientRect()
    // A new status line can resize the waveform before ResizeObserver runs.
    if (
        el === mainCanvas.value &&
        (Math.round(rect.width) !== widthPx.value || Math.round(rect.height) !== heightPx.value)
    )
        measure()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

// A label selects a section without losing the lead-in. The waveform also seeks.
const belowRuler = (y: number) => y >= TIMELINE_LOOP_BAR_HEIGHT + TIMELINE_RULER_HEIGHT

const hitAt = (
    pt: { x: number; y: number },
    pointerType: PointerKind,
    mode: TimelineHitMode,
    targetDraft: TimingDraft = props.draft,
): TimelineHitResult => {
    const preview = props.previewing && belowRuler(pt.y)
    if (preview && mode === 'drag') return { kind: 'pan', timeS: xToTime(pt.x, viewport.value) }
    const hit = hitTestTimeline({
        xPx: pt.x,
        yPx: pt.y,
        pointerType,
        mode,
        division: gridDivision.value,
        viewport: viewport.value,
        draft: targetDraft,
        form: props.form,
        selection: preview ? undefined : props.selection,
        previewId:
            props.previewing && props.selection.kind === 'flag'
                ? props.selection.anchorId
                : undefined,
        loopRange: props.loopRange,
        suggestions: props.suggestions,
        beatPeakTimes: props.model?.beatPeakTimes,
        measureText: measureLabelText,
        rulerLabels: i18n.value.commands.timing,
    })
    return preview && hit.kind !== 'tick' ? { kind: 'playhead', timeS: hit.timeS } : hit
}

const actionTarget = (
    pt: { x: number; y: number },
    pointerType: PointerKind,
    bypass: boolean,
): CanvasContextMenuRequest['target'] => {
    const hit = hitAt(pt, pointerType, 'tap')
    if (hit.kind === 'flag' || hit.kind === 'suggestion') return hit
    if (props.previewing) return { kind: 'playhead', timeS: clampTime(hit.timeS) }

    const barline = hit.kind === 'barline' && !bypass
    const timeS = barline
        ? hit.timeS
        : clampTime(bypass ? xToTime(pt.x, viewport.value) : hit.timeS)
    const point = snapForBeatEdit({
        draft: props.draft,
        timeS,
        config: props.snap,
        barlineBeat: barline ? hit.beat : undefined,
        beatPeakTimes: props.model?.beatPeakTimes,
        bypass: bypass || hit.kind === 'tick',
    })
    return {
        kind: barline ? 'barline' : 'time',
        beat: point.beat,
        beatTimeS: point.timeS,
        timeS,
        snap: props.snap.enabled && !bypass,
    }
}

const buildContextMenuRequest = (
    clientX: number,
    clientY: number,
    pt: { x: number; y: number },
    pointerType: PointerKind,
    bypass = false,
): CanvasContextMenuRequest => ({
    clientX,
    clientY,
    touch: pointerType === 'touch',
    beside: clientX < document.documentElement.clientWidth / 2 ? 'right' : 'left',
    target: actionTarget(pt, pointerType, bypass),
})

const beginPinch = (el: HTMLElement) => {
    // Cancel the drag but keep both pointers.
    finishGesture()
    const [p0Id, p1Id] = activePointers.keys()
    if (p0Id === undefined || p1Id === undefined) return
    const p0 = activePointers.get(p0Id)
    const p1 = activePointers.get(p1Id)
    if (!p0 || !p1) return
    const dist = Math.max(12, Math.hypot(p1.x - p0.x, p1.y - p0.y))
    const midX = (p0.x + p1.x) * 0.5
    currentGesture.value = {
        kind: 'pinch',
        pointerIds: [p0Id, p1Id],
        startDist: dist,
        startScale: pxPerSecond.value,
        anchorTimeS: xToTime(midX, viewport.value),
    }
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

const updateDragVisuals = (
    gesture: EditGesture,
    pt: { x: number; y: number },
    targetTimeS: number,
    lines: string[],
) => {
    if (gesture.pointerType === 'mouse') {
        readout.value = {
            lines,
            xPx: timeToX(targetTimeS, viewport.value),
            yPx: pt.y,
        }
        return
    }
    const layout = computeTimelineLayout(viewport.value, props.form)
    const placement = computeLoupePlacement(
        pt.x,
        pt.y,
        viewport.value,
        layout.audioTop,
        gesture.loupeSide,
    )
    gesture.loupeSide = placement.side
    loupeState.value = {
        targetTimeS,
        originTimeS: gesture.startTimeS,
        fingerX: pt.x,
        fingerY: pt.y,
        preferredSide: placement.side,
        primaryText: lines[0] ?? '',
        secondaryText: lines[1],
    }
}

// A double tap can produce a MouseEvent with no pointerType.
let lastPointerKind: PointerKind = 'mouse'

const onMainPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    const el = mainCanvas.value
    if (!el) return
    const pt = localPoint(el, event)
    // Chromium can also redirect a tap just outside the canvas to it.
    if (pt.x < 0 || pt.x >= widthPx.value || pt.y < 0 || pt.y >= heightPx.value) return
    const kind = toPointerKind(event.pointerType)
    lastPointerKind = kind
    hoveredTarget.value = null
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

    try {
        el.setPointerCapture(event.pointerId)
    } catch {
        // Synthetic pointer events may not support capture.
    }

    const origin = {
        pointerId: event.pointerId,
        pointerType: kind,
        startX: pt.x,
        startY: pt.y,
        moved: false,
    }
    if (hit.kind === 'loop-handle' && props.loopRange) {
        currentGesture.value = {
            kind: 'loop',
            ...origin,
            edge: hit.edge,
            startTimeS: hit.timeS,
            anchorTimeS: hit.edge === 'start' ? props.loopRange.endS : props.loopRange.startS,
        }
        event.preventDefault()
        return
    }

    // Mouse drag on empty loop bar creates a custom loop range.
    if (kind === 'mouse' && pt.y >= 0 && pt.y < TIMELINE_LOOP_BAR_HEIGHT) {
        const startTimeS = xToTime(pt.x, viewport.value)
        const snapped = snapForBeatEdit({
            draft: currentDraft,
            timeS: startTimeS,
            config: props.snap,
            beatPeakTimes: props.model?.beatPeakTimes,
            drag: { pointerType: kind, pxPerSecond: pxPerSecond.value },
            bypass: event.altKey,
        })
        const t0 = clampTime(snapped.timeS)
        currentGesture.value = {
            kind: 'loop',
            ...origin,
            edge: 'create',
            startTimeS,
            anchorTimeS: t0,
        }
        event.preventDefault()
        return
    }

    if (!props.previewing && (hit.kind === 'flag' || hit.kind === 'barline')) {
        const nextSel: TimingSelection =
            hit.kind === 'flag'
                ? { kind: 'flag', anchorId: hit.anchorId }
                : { kind: 'barline', sectionIndex: hit.sectionIndex, beat: hit.beat }
        emit('select', nextSel)
        currentGesture.value = {
            ...(hit.kind === 'flag'
                ? { kind: 'section' as const, index: hit.index }
                : { kind: 'barline' as const, index: hit.sectionIndex, beat: hit.beat }),
            ...origin,
            baseDraft: currentDraft,
            baseSelection: nextSel,
            startTimeS: hit.timeS,
            trackPlayhead: props.canFollowMarker(hit.timeS),
            latestDraft: currentDraft,
        }
        scheduleTouchLongPress(kind, event, pt)
        event.preventDefault()
        return
    }

    if (hit.kind === 'playhead') {
        const t = clampTime(hit.timeS)
        currentGesture.value = {
            kind: 'scrub',
            startTimeS: props.playhead.timeS,
            ...origin,
            lastTimeS: t,
        }
        emit('scrubStart', t)
        event.preventDefault()
        return
    }

    // Body drag pans (tap without movement selects/seeks on pointerup).
    currentGesture.value = {
        kind: 'pan',
        ...origin,
        initialStartS: startS.value,
    }

    // 500 ms touch long-press (10 px slop) opens canvas context menu when enabled.
    scheduleTouchLongPress(kind, event, pt)

    event.preventDefault()
}

const onMainPointerMove = (event: PointerEvent) => {
    const el = mainCanvas.value
    if (!el) return
    const pt = localPoint(el, event)
    if (props.showModelOutputs && event.pointerType === 'mouse') {
        modelPointerX.value = pt.x
    }
    if (activePointers.has(event.pointerId)) {
        activePointers.set(event.pointerId, pt)
    }

    const activeGesture = currentGesture.value
    if (!activeGesture) {
        if (event.pointerType === 'mouse') {
            const hoverHit = hitAt(pt, 'mouse', 'drag')
            const hover =
                hoverHit.kind === 'tick' ||
                (!props.previewing && (hoverHit.kind === 'barline' || hoverHit.kind === 'flag'))
                    ? hoverHit
                    : null
            if (
                hover?.kind !== hoveredTarget.value?.kind ||
                hover?.timeS !== hoveredTarget.value?.timeS
            )
                hoveredTarget.value = hover
            if (hoverHit.kind === 'tick' || (props.previewing && hoverHit.kind === 'flag')) {
                cursorClass.value = 'cursor-pointer'
            } else if (hoverHit.kind === 'flag') {
                cursorClass.value = 'cursor-grab'
            } else if (
                (!props.previewing && hoverHit.kind === 'barline') ||
                hoverHit.kind === 'loop-handle'
            ) {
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
        const t = clampTime(xToTime(pt.x, viewport.value))
        activeGesture.lastTimeS = t
        emit('scrubMove', t)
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
        if (props.isPlaying && activeGesture.kind !== 'loop') userPannedDuringPlay.value = true
    }
    const { startTimeS, pointerType } = activeGesture
    const input = {
        timeS: startTimeS + dx / pxPerSecond.value,
        config: props.snap,
        beatPeakTimes: props.model?.beatPeakTimes,
        drag: { startTimeS, pointerType, pxPerSecond: pxPerSecond.value },
        bypass: event.altKey,
    }

    if (activeGesture.kind === 'loop') {
        const { anchorTimeS, edge } = activeGesture
        const t = clampTime(snapForBeatEdit({ ...input, draft: props.draft }).timeS)
        const startS = edge === 'end' ? anchorTimeS : Math.min(t, anchorTimeS)
        const endS = edge === 'start' ? anchorTimeS : Math.max(t, anchorTimeS)
        if (endS - startS >= MIN_LOOP_DURATION_S) loopPreview.value = { startS, endS }
        else if (edge === 'create') loopPreview.value = undefined
        return
    }

    const { index, baseDraft } = activeGesture
    let res: TimingEditResult
    if (activeGesture.kind === 'barline') {
        const { beat } = activeGesture
        const bounds = getBarlineTimeBounds(baseDraft, index, beat, props.lockLater)
        if (!bounds) return
        const timeS = Math.max(bounds.minTimeS, Math.min(bounds.maxTimeS, snapForTimeEdit(input)))
        res = dragBarline(baseDraft, index, beat, timeS, props.lockLater)
    } else {
        cursorClass.value = 'cursor-grabbing'
        if (index === 0) {
            res = setTime(baseDraft, 0, snapForTimeEdit(input), props.lockLater)
        } else {
            const { beat } = snapForBeatEdit({
                ...input,
                draft: baseDraft,
                gridSectionIndex: index - 1,
            })
            res = setBeat(baseDraft, index, beat, props.lockLater, 'clamp')
        }
    }
    if (!res.ok) return
    const anchor = res.draft.anchors[index]
    if (!anchor) return
    activeGesture.latestDraft = res.draft
    const timeS = draftBeatToAudioS(
        res.draft,
        activeGesture.kind === 'barline' ? activeGesture.beat : anchor.beat,
    )
    const t = i18n.value.commands.timing
    const delta = formatSignedMs((timeS - startTimeS) * 1000)
    const lines: string[] = []
    if (activeGesture.kind === 'section' && index === 0) {
        lines.push(`${t.offsetShort} ${formatOffsetMs(res.draft.offset)} ms`, delta)
    } else {
        lines.push(
            activeGesture.kind === 'barline'
                ? `${formatSectionBpm(anchor.bpm)} BPM`
                : interpolateRaw(t.beatShort, formatSectionBeat(anchor.beat)),
            `${formatTime(timeS)} · ${delta}`,
        )
    }
    updateDragVisuals(activeGesture, pt, timeS, lines)
    emit('previewDraft', res.draft, activeGesture.baseSelection)
    if (activeGesture.trackPlayhead) emit('trackMarker', timeS)
}

const tapAt = (pt: { x: number; y: number }, pointerType: PointerKind) => {
    const tapHit = hitAt(pt, pointerType, 'tap')
    if (tapHit.kind === 'suggestion') {
        emit('selectSuggestion', tapHit.suggestionId)
        return
    }
    if (tapHit.kind === 'flag') {
        if (!props.previewing) emit('select', { kind: 'flag', anchorId: tapHit.anchorId })
        if (props.previewing || belowRuler(pt.y)) emit('seek', clampTime(tapHit.timeS))
        return
    }
    if (tapHit.kind === 'barline') {
        emit('select', {
            kind: 'barline',
            sectionIndex: tapHit.sectionIndex,
            beat: tapHit.beat,
        })
    }
    emit('seek', clampTime(tapHit.timeS), tapHit.kind === 'tick' ? 'tick' : undefined)
}

const finishGesture = (release?: { x: number; y: number }) => {
    clearLongPress()
    const gesture = currentGesture.value
    if (!gesture) return
    currentGesture.value = undefined
    readout.value = undefined
    loupeState.value = null
    cursorClass.value = 'cursor-default'

    if (gesture.kind === 'scrub') {
        emit('scrubEnd', release ? gesture.lastTimeS : gesture.startTimeS)
    } else if (gesture.kind === 'loop') {
        if (release && loopPreview.value) emit('updateLoopRange', loopPreview.value)
        loopPreview.value = undefined
    } else if (gesture.kind === 'section' || gesture.kind === 'barline') {
        if (gesture.moved && release) {
            emit('commitDrag', gesture.latestDraft, gesture.baseSelection)
        } else if (gesture.moved) {
            emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
            if (gesture.trackPlayhead) emit('trackMarker', gesture.startTimeS)
        } else if (release && (gesture.kind === 'barline' || belowRuler(gesture.startY))) {
            // A finger can tap the beat beside a handle inside its larger drag target.
            if (gesture.pointerType === 'mouse') emit('seek', clampTime(gesture.startTimeS))
            else tapAt(release, gesture.pointerType)
        }
    } else if (release && gesture.kind === 'pan' && !gesture.moved) {
        tapAt(release, gesture.pointerType)
    }
}

const cancelActiveDrag = (): boolean => {
    if (!currentGesture.value) return false
    activePointers.clear()
    finishGesture()
    return true
}

const finishMainPointer = (event: PointerEvent) => {
    activePointers.delete(event.pointerId)
    const gesture = currentGesture.value
    if (!gesture) return

    if (gesture.kind === 'pinch') {
        const [firstEntry] = activePointers.entries()
        if (activePointers.size === 1 && firstEntry) {
            const [remId, remPt] = firstEntry
            currentGesture.value = {
                kind: 'pan',
                pointerId: remId,
                pointerType: 'touch',
                startX: remPt.x,
                startY: remPt.y,
                initialStartS: startS.value,
                moved: true,
            }
            return
        }
    } else if (gesture.pointerId !== event.pointerId) return

    const el = mainCanvas.value
    finishGesture(event.type === 'pointerup' && el ? localPoint(el, event) : undefined)
}

const onMainPointerLeave = () => {
    modelPointerX.value = undefined
    if (!isDragging.value) {
        hoveredTarget.value = null
        cursorClass.value = 'cursor-default'
    }
}

const onMainDoubleClick = (event: MouseEvent) => {
    // A second tap to refine a selection should not insert a section.
    if (props.previewing || lastPointerKind === 'touch') return
    const el = mainCanvas.value
    if (!el) return
    if (props.beforeInteract && !props.beforeInteract()) return
    const pt = localPoint(el, event)
    const layout = computeTimelineLayout(viewport.value, props.form)
    if (pt.y < layout.audioTop) return
    const target = actionTarget(pt, lastPointerKind, event.altKey)
    if ((target.kind === 'time' || target.kind === 'barline') && target.beat > 0)
        emit('addSectionAtBeat', target.beat)
}

const onMainContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    const el = mainCanvas.value
    if (!el) return
    if (props.beforeInteract && !props.beforeInteract()) return
    const pt = localPoint(el, event)
    emit(
        'openContextMenu',
        buildContextMenuRequest(event.clientX, event.clientY, pt, 'mouse', event.altKey),
    )
}

const onWheel = (event: WheelEvent) => {
    const el = mainCanvas.value
    if (!el || !(widthPx.value > 0)) return
    event.preventDefault()
    if (isDragging.value) return
    hoveredTarget.value = null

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
    const playheadX = timeToX(props.playhead.timeS, viewport.value)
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
        const rel = actualViewSpan > 0 ? (props.playhead.timeS - startS.value) / actualViewSpan : 0
        if (!passageInView(viewEnd) && (rel < 0 || rel > 0.85)) {
            userPannedDuringPlay.value = true
        }
    }
}

const showWholeSong = () => {
    const span = widthPx.value / minPxPerSecond.value
    const start = durationS.value - firstTimeS.value <= span ? firstTimeS.value : 0
    zoomToRange(start, durationS.value)
}

const revealTime = (timeS: number) => {
    userPannedDuringPlay.value = false
    const span = pxPerSecond.value > 0 ? Math.max(1, widthPx.value) / pxPerSecond.value : 10
    const position = (timeS - startS.value) / span
    const margin = passageInView(startS.value + span) ? 0 : 0.1
    if (position >= margin && position <= 1 - margin) return
    startS.value = clampStartS(timeS - span * 0.25)
}

const onModelSeek = (timeS: number) => {
    userPannedDuringPlay.value = false
    emit('seek', timeS)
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

const centerTimelineAt = (timeS: number) => {
    const span = pxPerSecond.value > 0 ? widthPx.value / pxPerSecond.value : durationS.value
    startS.value = clampStartS(timeS - span * 0.5)
}

const onOverviewPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    if (props.beforeInteract && !props.beforeInteract()) {
        event.preventDefault()
        return
    }
    const el = overviewCanvas.value
    if (!el || !(overviewWidthPx.value > 0)) return
    const pt = localPoint(el, event)
    const hit = hitTestOverview(
        pt.x,
        overviewWidthPx.value,
        durationS.value,
        viewport.value,
        toPointerKind(event.pointerType),
    )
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
    if (hit.kind === 'overview-track') centerTimelineAt(hit.timeS)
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
        centerTimelineAt(targetS)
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
        // The drag target can extend beyond the time range shown on the timeline.
        const x = timeToX(hit.timeS, viewport.value)
        if (x < 0 || x >= widthPx.value) centerTimelineAt(hit.timeS)
        userPannedDuringPlay.value = false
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
    const previousWidth = widthPx.value
    const x = timeToX(props.playhead.timeS, viewport.value)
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
    // Keep a visible playhead in view on rotation. Leave a panned view alone.
    if (x >= widthPx.value && x < previousWidth && !isDragging.value && !overviewDrag) {
        centerTimelineAt(props.playhead.timeS)
    } else startS.value = clampStartS(startS.value)
    scheduleDraw()
}

onMounted(async () => {
    updateDpr()
    resizeObserver = new ResizeObserver(measure)
    if (mainContainer.value) resizeObserver.observe(mainContainer.value)
    if (overviewCanvas.value) resizeObserver.observe(overviewCanvas.value)
    const el = mainCanvas.value
    el?.addEventListener('gesturestart', onSafariGestureStart)
    el?.addEventListener('gesturechange', onSafariGestureChange)
    el?.addEventListener('gestureend', onSafariGestureEnd)
    // The modal chooses the layout when it mounts.
    await nextTick()
    measure()
    framePlayheadIfNeeded(props.playhead.timeS)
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

defineExpose({
    zoomBy,
    zoomToRange,
    showWholeSong,
    revealTime,
    cancelActiveDrag,
    isDragging,
})
</script>

<template>
    <div
        class="timing-canvas flex size-full min-h-0 flex-col bg-bg select-none"
        data-timing-canvas-wrap
    >
        <div
            class="timing-overview relative shrink-0 overflow-hidden border-b border-white/10 bg-bg"
            :class="{ 'with-model': showModelOutputs }"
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
            <div
                aria-hidden="true"
                class="pointer-events-none absolute inset-y-0 left-0 w-0.5 will-change-transform"
                :style="{
                    transform: `translateX(${overviewX - 1}px)`,
                    background: palette.playhead,
                    boxShadow: `0 0 0 1px ${palette.halo}`,
                }"
            />
        </div>
        <div ref="mainContainer" class="relative min-h-0 flex-1 overflow-hidden">
            <!-- The click listener keeps Chromium from redirecting taps on ticks to nearby buttons. -->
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
                @pointerup="finishMainPointer"
                @pointercancel="finishMainPointer"
                @pointerleave="onMainPointerLeave"
                @click.prevent
                @dblclick="onMainDoubleClick"
                @wheel="onWheel"
                @contextmenu="onMainContextMenu"
            />
            <svg
                v-if="canvasPlayhead === undefined"
                aria-hidden="true"
                class="pointer-events-none absolute top-0 left-0 h-full will-change-transform"
                width="14"
                :style="{ transform: `translateX(${cursorX - 7}px)` }"
                :fill="palette.playhead"
                :stroke="palette.halo"
            >
                <g :transform="`translate(0 ${TIMELINE_LOOP_BAR_HEIGHT})`">
                    <rect x="5.5" :y="TIMELINE_RULER_HEIGHT" width="3" height="100%" />
                    <path d="M1 0h12L7 7Z" />
                </g>
            </svg>
        </div>
        <TimingModelOutputs
            v-if="showModelOutputs && model"
            :model
            :viewport
            :dpr
            :duration-s
            :playhead
            :timeline-x="modelPointerX"
            :before-interact
            @seek="onModelSeek"
            @wheel="onWheel"
        />
    </div>
</template>

<style scoped>
.timing-canvas {
    container-type: size;
}

@container (max-height: 8rem) {
    .timing-overview {
        display: none;
    }
}

@container (max-height: 17rem) {
    .timing-overview.with-model {
        display: none;
    }
}
</style>
