<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { i18n } from '../../i18n'
import type { ReaderV2ChangeCandidate, ReaderV2WeakRegion } from '../../tempoDetect/types'
import { theme } from '../../theme'
import { formatBpm } from '../../utils/format'
import {
    computeAnchorTimes,
    computeScrollBounds,
    createScalogramTileCache,
    createWaveformPyramid,
    draftBeatToAudioS,
    hitTestOverview,
    hitTestTimeline,
    renderOverview,
    renderTimeline,
    syncCanvasBackingSize,
    timeToX,
    xToTime,
    type PointerKind,
    type ScalogramTileCache,
    type TimelineReadout,
    type WaveformPyramid,
} from './canvas'
import {
    getFlagDragTimeBounds,
    moveFlagToAudioS,
    snapTimeToOnset,
    warpBarlineToAudioS,
} from './core'
import type { TimingDraft, TimingLoopRange, TimingSelection, TimingViewport } from './types'

const props = defineProps<{
    buffer: AudioBuffer
    draft: TimingDraft
    playheadS: number
    isPlaying: boolean
    selection: TimingSelection
    loopRange: TimingLoopRange | null
    snapEnabled: boolean
    candidates: readonly ReaderV2ChangeCandidate[]
    weakRegions: readonly ReaderV2WeakRegion[]
    noteBeats: readonly number[]
    disabled?: boolean
    beforeInteract?: () => TimingDraft | null
}>()

const emit = defineEmits<{
    seek: [timeS: number]
    select: [selection: TimingSelection]
    previewDraft: [draft: TimingDraft, selection?: TimingSelection]
    commitDrag: [draft: TimingDraft, selection?: TimingSelection]
    cancelDrag: [baseDraft: TimingDraft, baseSelection: TimingSelection]
    acceptCandidate: [candidate: ReaderV2ChangeCandidate]
}>()

const mainContainer = useTemplateRef<HTMLDivElement>('mainContainer')
const mainCanvas = useTemplateRef<HTMLCanvasElement>('mainCanvas')
const overviewCanvas = useTemplateRef<HTMLCanvasElement>('overviewCanvas')

const widthPx = ref(0)
const heightPx = ref(0)
const overviewWidthPx = ref(0)
const overviewHeightPx = ref(32)
const dpr = ref(window.devicePixelRatio || 1)
const fontFamily = ref('system-ui, -apple-system, sans-serif')

const startS = ref(-0.5)
const pxPerSecond = ref(80)
const userPannedDuringPlay = ref(false)
const cursorClass = ref('cursor-default')
const readout = shallowRef<TimelineReadout>()

const durationS = computed(() => Math.max(0.01, props.buffer.duration))
const hasNotes = computed(() => props.noteBeats.length > 0)
const minPxPerSecond = computed(() =>
    Math.max(4, Math.max(1, widthPx.value) / Math.max(4, durationS.value + 4)),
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
            renderTimeline(ctx, {
                viewport: viewport.value,
                dpr: dpr.value,
                theme: theme.value,
                draft: props.draft,
                durationS: durationS.value,
                playheadS: props.playheadS,
                pyramid,
                tileCache,
                selection: props.selection,
                loopRange: props.loopRange,
                candidates: props.candidates,
                noteBeats: props.noteBeats,
                readout: readout.value,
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
        () => props.playheadS,
        () => props.selection,
        () => props.loopRange,
        () => props.candidates,
        () => props.weakRegions,
        () => props.noteBeats,
        viewport,
        dpr,
        readout,
    ],
    scheduleDraw,
)

// Auto-follow playhead during playback unless user panned manually or is dragging.
watch(
    () => props.isPlaying,
    (playing) => {
        if (!playing) userPannedDuringPlay.value = false
    },
)

watch(
    () => props.playheadS,
    (t) => {
        if (!props.isPlaying || userPannedDuringPlay.value || activeGesture) return
        if (!(pxPerSecond.value > 0) || !(widthPx.value > 0)) return
        const span = widthPx.value / pxPerSecond.value
        const rel = (t - startS.value) / span
        if (rel < 0.08 || rel > 0.85) {
            startS.value = clampStartS(t - span * 0.2)
        }
    },
)

// --- Pointer & Multi-Touch Gesture State Machine ---
const toPointerKind = (pointerType: string): PointerKind =>
    pointerType === 'touch' ? 'touch' : pointerType === 'pen' ? 'pen' : 'mouse'

type FlagDragGesture = {
    readonly kind: 'flag'
    readonly pointerId: number
    readonly pointerType: PointerKind
    readonly startX: number
    readonly startY: number
    readonly baseDraft: TimingDraft
    readonly baseSelection: TimingSelection
    readonly index: number
    readonly startTimeS: number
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
    moved: boolean
    insertedAnchorId?: string
    latestDraft: TimingDraft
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
}

type PinchGesture = {
    readonly kind: 'pinch'
    readonly pointerIds: [number, number]
    readonly startDist: number
    readonly startScale: number
    readonly anchorTimeS: number
    readonly startMidX: number
}

type ActiveGesture = FlagDragGesture | BarlineDragGesture | PanGesture | ScrubGesture | PinchGesture

const activePointers = new Map<number, { x: number; y: number }>()
let activeGesture: ActiveGesture | undefined
const isDragging = ref(false)

const localPoint = (el: HTMLElement, event: PointerEvent) => {
    const rect = el.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

const formatFlagReadout = (draft: TimingDraft, index: number, baseDraft: TimingDraft): string => {
    if (index === 0) {
        const ms = draft.offset * 1000
        const sign = ms >= 0 ? '+' : ''
        return `${sign}${ms.toFixed(1)} ms`
    }
    const prev = draft.anchors[index - 1]
    const cur = draft.anchors[index]
    if (!prev || !cur) return ''
    if (index < draft.anchors.length - 1) {
        return `${formatBpm(prev.bpm)} → ${formatBpm(cur.bpm)} BPM`
    }
    const basePrev = baseDraft.anchors[index - 1]
    const bpmText = formatBpm(prev.bpm)
    return basePrev ? `${bpmText} BPM` : bpmText
}

const applyOptionalSnap = (
    rawTimeS: number,
    event: PointerEvent,
    minTimeS?: number,
    maxTimeS?: number,
): number => {
    if (!props.snapEnabled || event.altKey || event.shiftKey) return rawTimeS
    const snapped = snapTimeToOnset(props.buffer, rawTimeS)
    if (!snapped) return rawTimeS
    if (minTimeS !== undefined && snapped.timeS < minTimeS) return rawTimeS
    if (maxTimeS !== undefined && snapped.timeS > maxTimeS) return rawTimeS
    return snapped.timeS
}

const beginPinch = (el: HTMLElement) => {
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
        startMidX: midX,
    }
    isDragging.value = true
    readout.value = undefined
    if (props.isPlaying) {
        userPannedDuringPlay.value = true
    }
    try {
        el.setPointerCapture(p0Id)
        el.setPointerCapture(p1Id)
    } catch {
        // Ignore capture failure on synthetic pointers.
    }
}

const onMainPointerDown = (event: PointerEvent) => {
    if (props.disabled) return
    if (event.button !== 0 && event.pointerType === 'mouse') return
    const el = mainCanvas.value
    if (!el) return
    let currentDraft = props.draft
    if (props.beforeInteract) {
        const committed = props.beforeInteract()
        if (!committed) return
        currentDraft = committed
    }
    const pt = localPoint(el, event)
    const kind = toPointerKind(event.pointerType)
    activePointers.set(event.pointerId, pt)

    // Ignore 2nd finger while an active handle drag is in progress.
    if (activeGesture && (activeGesture.kind === 'flag' || activeGesture.kind === 'barline')) {
        return
    }

    // 2nd finger starts pinch-zoom + pan.
    if (activePointers.size >= 2) {
        beginPinch(el)
        event.preventDefault()
        return
    }

    const hit = hitTestTimeline({
        xPx: pt.x,
        yPx: pt.y,
        pointerType: kind,
        mode: 'drag',
        viewport: viewport.value,
        draft: currentDraft,
        hasNotes: hasNotes.value,
        selection: props.selection,
        candidates: props.candidates,
    })

    if (hit.kind === 'candidate' && kind === 'mouse') {
        const cand = props.candidates[hit.index]
        if (cand) emit('acceptCandidate', cand)
        activePointers.delete(event.pointerId)
        event.preventDefault()
        return
    }

    try {
        el.setPointerCapture(event.pointerId)
    } catch {
        // Synthetic pointer events may not support capture.
    }

    if (hit.kind === 'flag') {
        const nextSel: TimingSelection = { kind: 'flag', anchorId: hit.anchorId }
        emit('select', nextSel)
        activeGesture = {
            kind: 'flag',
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
        if (props.isPlaying) {
            userPannedDuringPlay.value = true
        }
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
            moved: false,
            latestDraft: currentDraft,
        }
        isDragging.value = true
        if (props.isPlaying) {
            userPannedDuringPlay.value = true
        }
        event.preventDefault()
        return
    }

    if (hit.kind === 'playhead') {
        activeGesture = {
            kind: 'scrub',
            pointerId: event.pointerId,
            pointerType: kind,
        }
        isDragging.value = true
        emit('seek', Math.max(0, Math.min(durationS.value, hit.timeS)))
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
            const hoverHit = hitTestTimeline({
                xPx: pt.x,
                yPx: pt.y,
                pointerType: 'mouse',
                mode: 'drag',
                viewport: viewport.value,
                draft: props.draft,
                hasNotes: hasNotes.value,
                selection: props.selection,
                candidates: props.candidates,
            })
            cursorClass.value =
                hoverHit.kind === 'flag' || hoverHit.kind === 'barline'
                    ? 'cursor-ew-resize'
                    : hoverHit.kind === 'candidate'
                      ? 'cursor-pointer'
                      : 'cursor-default'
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
        const t = xToTime(pt.x, viewport.value)
        emit('seek', Math.max(0, Math.min(durationS.value, t)))
        return
    }

    const threshold = activeGesture.pointerType === 'mouse' ? 4 : 6

    if (activeGesture.kind === 'pan') {
        const dx = pt.x - activeGesture.startX
        const dy = pt.y - activeGesture.startY
        if (!activeGesture.moved && Math.hypot(dx, dy) < threshold) return
        if (!activeGesture.moved) {
            activeGesture.moved = true
            cursorClass.value = 'cursor-grabbing'
            if (props.isPlaying) {
                userPannedDuringPlay.value = true
            }
        }
        startS.value = clampStartS(activeGesture.initialStartS - dx / pxPerSecond.value)
        return
    }

    if (activeGesture.kind === 'flag') {
        const dx = pt.x - activeGesture.startX
        if (!activeGesture.moved && Math.abs(dx) < threshold) return
        activeGesture.moved = true
        const rawT = activeGesture.startTimeS + dx / pxPerSecond.value
        const bounds = getFlagDragTimeBounds(activeGesture.baseDraft, activeGesture.index)
        const targetT = applyOptionalSnap(rawT, event, bounds?.minTimeS, bounds?.maxTimeS)
        const nextDraft = moveFlagToAudioS(activeGesture.baseDraft, activeGesture.index, targetT)
        activeGesture.latestDraft = nextDraft
        const anchorTimes = computeAnchorTimes(nextDraft)
        const flagX = timeToX(anchorTimes[activeGesture.index] ?? nextDraft.offset, viewport.value)
        readout.value = {
            text: formatFlagReadout(nextDraft, activeGesture.index, activeGesture.baseDraft),
            xPx: flagX,
            yPx: pt.y,
            pointerType: activeGesture.pointerType,
        }
        emit('previewDraft', nextDraft, activeGesture.baseSelection)
        return
    }

    // Remaining gesture kind: barline warp drag.
    const dx = pt.x - activeGesture.startX
    if (!activeGesture.moved && Math.abs(dx) < threshold) return
    activeGesture.moved = true
    const rawT = activeGesture.startTimeS + dx / pxPerSecond.value
    const targetT = applyOptionalSnap(rawT, event)
    const result = warpBarlineToAudioS(
        activeGesture.baseDraft,
        activeGesture.sectionIndex,
        activeGesture.beat,
        targetT,
        activeGesture.insertedAnchorId,
    )
    activeGesture.insertedAnchorId = result.insertedAnchorId
    activeGesture.latestDraft = result.draft
    const nextSelection: TimingSelection = result.insertedAnchorId
        ? { kind: 'flag', anchorId: result.insertedAnchorId }
        : activeGesture.baseSelection
    const solvedBpm = result.draft.anchors[activeGesture.sectionIndex]?.bpm ?? 120
    const barX = timeToX(draftBeatToAudioS(result.draft, activeGesture.beat), viewport.value)
    readout.value = {
        text: `${formatBpm(solvedBpm)} BPM`,
        xPx: barX,
        yPx: pt.y,
        pointerType: activeGesture.pointerType,
    }
    emit('previewDraft', result.draft, nextSelection)
}

const finishMainPointer = (event: PointerEvent, cancelled: boolean) => {
    const el = mainCanvas.value
    const pt = el ? localPoint(el, event) : { x: 0, y: 0 }
    activePointers.delete(event.pointerId)

    if (!activeGesture) return

    // Lifting one finger from pinch transitions remaining finger to pan-only (never edits).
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
    cursorClass.value = 'cursor-default'

    if (gesture.kind === 'flag') {
        if (cancelled) {
            if (gesture.moved) emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
        } else if (gesture.moved) {
            emit('commitDrag', gesture.latestDraft, gesture.baseSelection)
        }
        return
    }

    if (gesture.kind === 'barline') {
        if (cancelled) {
            if (gesture.moved) emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
        } else if (gesture.moved) {
            const nextSel: TimingSelection = gesture.insertedAnchorId
                ? { kind: 'flag', anchorId: gesture.insertedAnchorId }
                : gesture.baseSelection
            emit('commitDrag', gesture.latestDraft, nextSel)
        }
        return
    }

    if (gesture.kind === 'pan' && !cancelled && !gesture.moved && gesture.allowTap) {
        const tapHit = hitTestTimeline({
            xPx: pt.x,
            yPx: pt.y,
            pointerType: gesture.pointerType,
            mode: 'tap',
            viewport: viewport.value,
            draft: props.draft,
            hasNotes: hasNotes.value,
            selection: props.selection,
            candidates: props.candidates,
        })
        if (tapHit.kind === 'candidate') {
            const cand = props.candidates[tapHit.index]
            if (cand) emit('acceptCandidate', cand)
            return
        }
        emit('seek', Math.max(0, Math.min(durationS.value, tapHit.timeS)))
        if (tapHit.kind === 'flag') {
            emit('select', { kind: 'flag', anchorId: tapHit.anchorId })
        } else if (tapHit.kind === 'barline') {
            emit('select', {
                kind: 'barline',
                sectionIndex: tapHit.sectionIndex,
                beat: tapHit.beat,
            })
        }
    }
}

const onMainPointerUp = (event: PointerEvent) => {
    finishMainPointer(event, false)
}
const onMainPointerCancel = (event: PointerEvent) => {
    finishMainPointer(event, true)
}

const onWheel = (event: WheelEvent) => {
    if (props.disabled) return
    const el = mainCanvas.value
    if (!el || !(widthPx.value > 0)) return
    event.preventDefault()

    const rect = el.getBoundingClientRect()
    const xPx = event.clientX - rect.left
    if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * 0.004)
        zoomAtX(factor, xPx)
        return
    }

    const deltaPx =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey
            ? event.deltaX || event.deltaY
            : event.deltaY
    if (props.isPlaying) {
        userPannedDuringPlay.value = true
    }
    startS.value = clampStartS(startS.value + deltaPx / pxPerSecond.value)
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

const jumpToTime = (timeS: number) => {
    userPannedDuringPlay.value = false
    const span = pxPerSecond.value > 0 ? Math.max(1, widthPx.value) / pxPerSecond.value : 10
    startS.value = clampStartS(timeS - span * 0.25)
    emit('seek', Math.max(0, Math.min(durationS.value, timeS)))
}

const cancelActiveDrag = (): boolean => {
    if (!activeGesture) return false
    const gesture = activeGesture
    activeGesture = undefined
    activePointers.clear()
    isDragging.value = false
    readout.value = undefined
    cursorClass.value = 'cursor-default'
    if ((gesture.kind === 'flag' || gesture.kind === 'barline') && gesture.moved) {
        emit('cancelDrag', gesture.baseDraft, gesture.baseSelection)
        return true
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
    if (props.disabled) return
    if (event.button !== 0 && event.pointerType === 'mouse') return
    if (props.beforeInteract && !props.beforeInteract()) return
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
        if (props.isPlaying) {
            userPannedDuringPlay.value = true
        }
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
    if (props.isPlaying) {
        userPannedDuringPlay.value = true
    }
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
        overviewHeightPx.value = Math.max(24, Math.floor(ov.clientHeight))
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
    measure()
})

onBeforeUnmount(() => {
    cancelAnimationFrame(drawFrame)
    resizeObserver?.disconnect()
    dprQuery?.removeEventListener('change', updateDpr)
    tileCache?.dispose()
    tileCache = undefined
})

defineExpose({
    zoomBy,
    jumpToTime,
    cancelActiveDrag,
    isDragging,
})
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col bg-bg select-none" data-timing-canvas-wrap>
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
                @wheel="onWheel"
                @contextmenu.prevent
            />
        </div>
        <div class="relative h-8 shrink-0 border-t border-white/10 bg-bg">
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
    </div>
</template>
