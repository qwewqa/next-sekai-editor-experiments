import { barsInSection } from '../../../state/integrals/bpms'
import {
    getAnchorTimesS as computeAnchorTimes,
    draftAudioSToBeat,
    draftBeatToAudioS,
    formatSectionBpm,
    formatTimingMeter,
} from '../core/math'
import { GRID_MIN_BAR_PX, GRID_MIN_BEAT_PX, GRID_MIN_DIVISION_PX, nearestIndex } from '../core/snap'
import type {
    SnapDivision,
    TimingDraft,
    TimingHitTarget,
    TimingLayoutForm,
    TimingLoopRange,
    TimingSelection,
    TimingSuggestion,
    TimingViewport,
} from '../types'

export { computeAnchorTimes, draftAudioSToBeat, draftBeatToAudioS }

export const TIMELINE_LOOP_BAR_HEIGHT = 12
export const TIMELINE_RULER_HEIGHT = 36
export const TIMELINE_NOTE_STRIP_HEIGHT = 10
export const TIMELINE_NOTE_STRIP_COMPACT_HEIGHT = 8
export const TIMELINE_DETECTED_LANE_HEIGHT = 24
export const TIMELINE_DETECTED_LANE_COMPACT_HEIGHT = 16
export const TIMELINE_OVERVIEW_HEIGHTS: Readonly<Record<TimingLayoutForm, number>> = {
    two: 32,
    one: 24,
    land: 20,
    short: 20,
}

export const WAVEFORM_RATIO = 0.22
export const TOUCH_HIT_RADIUS_PX = 22
export const TOUCH_GRIP_HALF_HEIGHT_PX = 24
export const MOUSE_FLAG_HIT_RADIUS_PX = 6
export const MOUSE_BARLINE_HIT_RADIUS_PX = 6
export const MOUSE_LOOP_HANDLE_RADIUS_PX = 6
export const TOUCH_LOOP_HANDLE_HEIGHT_PX = 28
export const BARLINE_MIN_DRAG_GAP_PX = 24
export const LABEL_PILL_HEIGHT_PX = 18
export const LABEL_HIT_PAD_PX = 4
export const SUGGESTION_TOUCH_HIT_PAD_PX = 8
export const MIN_OVERVIEW_BOX_WIDTH_PX = 10

const defaultRulerLabels = { offsetShort: 'Offset', meterShort: 'Meter\u00a0{0}' }
export type RulerLabels = typeof defaultRulerLabels

export type TextMeasurer = (text: string) => number

export const defaultMeasureText: TextMeasurer = (text) => text.length * 6.8

export type TimelineLayout = {
    readonly widthPx: number
    readonly heightPx: number
    readonly loopBarTop: number
    readonly loopBarHeight: number
    readonly rulerTop: number
    readonly rulerHeight: number
    readonly noteStripTop: number
    readonly noteStripHeight: number
    readonly audioTop: number
    readonly audioHeight: number
    readonly gripY: number
    readonly waveformTop: number
    readonly waveformHeight: number
    readonly scalogramTop: number
    readonly scalogramHeight: number
    readonly detectedLaneTop: number
    readonly detectedLaneHeight: number
}

/**
 * Computes fixed-height canvas lanes for the given layout form.
 * Every lane (loop bar, ruler, chart note ticks, detected beat ticks) is permanently reserved
 * so toggling notes, model beats, or loop ranges never shifts canvas geometry.
 */
export const computeTimelineLayout = (
    viewport: Pick<TimingViewport, 'widthPx' | 'heightPx'>,
    form: TimingLayoutForm = 'two',
): TimelineLayout => {
    const compact = form !== 'two'
    const noteTarget = compact ? TIMELINE_NOTE_STRIP_COMPACT_HEIGHT : TIMELINE_NOTE_STRIP_HEIGHT
    const detectedTarget =
        form === 'short' || form === 'land'
            ? TIMELINE_DETECTED_LANE_COMPACT_HEIGHT
            : TIMELINE_DETECTED_LANE_HEIGHT

    let remaining = Math.max(0, viewport.heightPx)
    const loopBarHeight = Math.min(TIMELINE_LOOP_BAR_HEIGHT, remaining)
    remaining -= loopBarHeight

    const rulerHeight = Math.min(TIMELINE_RULER_HEIGHT, remaining)
    remaining -= rulerHeight

    const noteStripHeight = Math.min(noteTarget, remaining)
    remaining -= noteStripHeight

    const detectedLaneHeight = Math.min(detectedTarget, remaining)
    remaining -= detectedLaneHeight

    const loopBarTop = 0
    const rulerTop = loopBarHeight
    const noteStripTop = rulerTop + rulerHeight
    const audioTop = noteStripTop + noteStripHeight
    const audioHeight = remaining
    const waveformHeight = Math.round(audioHeight * WAVEFORM_RATIO)
    const scalogramTop = audioTop + waveformHeight
    const scalogramHeight = Math.max(0, audioHeight - waveformHeight)
    const detectedLaneTop = audioTop + audioHeight

    return {
        widthPx: viewport.widthPx,
        heightPx: viewport.heightPx,
        loopBarTop,
        loopBarHeight,
        rulerTop,
        rulerHeight,
        noteStripTop,
        noteStripHeight,
        audioTop,
        audioHeight,
        // Leave the waveform free for seeking and panning.
        gripY: audioTop + Math.min(waveformHeight + TOUCH_GRIP_HALF_HEIGHT_PX, audioHeight * 0.5),
        waveformTop: audioTop,
        waveformHeight,
        scalogramTop,
        scalogramHeight,
        detectedLaneTop,
        detectedLaneHeight,
    }
}

export const timeToX = (timeS: number, viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond'>) =>
    (timeS - viewport.startS) * viewport.pxPerSecond

export const xToTime = (xPx: number, viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond'>) =>
    viewport.pxPerSecond > 0 ? viewport.startS + xPx / viewport.pxPerSecond : viewport.startS

/** Computes scroll bounds with pre-zero padding so section 1 stays reachable and clears edge swipes. */
export const computeScrollBounds = (
    durationS: number,
    offsetS: number,
    pxPerSecond: number,
): { readonly minS: number; readonly maxS: number } => {
    const padS = pxPerSecond > 0 ? Math.max(1.5, 48 / pxPerSecond) : 1.5
    return {
        minS: Math.min(0, offsetS) - padS,
        maxS: Math.max(durationS, offsetS) + padS,
    }
}

export type LaidOutSectionLabel = {
    readonly index: number
    readonly anchorId: string
    readonly timeS: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly text: string
}

export type LaidOutSuggestionLabel = {
    readonly id: string
    readonly index: number
    readonly timeS: number
    readonly bpm: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly text: string
}

/** Drawing and hit testing use the same label bounds. */
export const layoutLabels = (
    draft: TimingDraft,
    anchorTimes: readonly number[],
    viewport: TimingViewport,
    measure: TextMeasurer = defaultMeasureText,
    options?: {
        readonly rulerTop?: number
        readonly rulerHeight?: number
        readonly rulerLabels?: RulerLabels
        readonly draggingId?: string
        readonly previewId?: string
    },
): LaidOutSectionLabel[] => {
    const rulerTop = options?.rulerTop ?? TIMELINE_LOOP_BAR_HEIGHT
    const rulerHeight = options?.rulerHeight ?? TIMELINE_RULER_HEIGHT
    const labels = options?.rulerLabels ?? defaultRulerLabels
    const pillH = LABEL_PILL_HEIGHT_PX
    const pillY = rulerTop + Math.max(14, rulerHeight - pillH - 2)
    const out: LaidOutSectionLabel[] = []
    let occupiedUntil = -Infinity

    for (let i = 0; i < draft.anchors.length; i++) {
        const anchor = draft.anchors[i]
        if (!anchor) continue
        const timeS = anchorTimes[i] ?? draft.offset
        const fx = Math.round(timeToX(timeS, viewport))
        if (fx > viewport.widthPx + 40) break
        if (fx < occupiedUntil) continue

        const nextFx =
            i + 1 < draft.anchors.length
                ? timeToX(anchorTimes[i + 1] ?? draft.offset, viewport)
                : Infinity
        const bpm = formatSectionBpm(anchor.bpm)
        const full =
            i === 0
                ? `${labels.offsetShort} · ${bpm} BPM`
                : anchor.meter !== draft.anchors[i - 1]?.meter
                  ? `${bpm} · ${formatTimingMeter(anchor.meter, labels.meterShort)}`
                  : bpm
        // Keep the dragged label steady as it moves past a neighbor. When
        // space is tight, show a grip instead of cutting a BPM in half.
        const room = anchor.id === options?.draggingId ? Infinity : Math.round(nextFx) - fx - 2
        if (room < 16 && anchor.id !== options?.previewId) continue
        let text = full
        let pillW = Math.ceil(measure(text)) + 20
        if (pillW > room) {
            text = bpm
            pillW = Math.ceil(measure(text)) + 20
        }
        // If the preview would disappear behind the next marker, label it
        // from the left. Editable labels always start on their drag target.
        let x = fx
        if (room < 16) {
            x -= pillW
            if (x < Math.max(0, occupiedUntil) || fx > viewport.widthPx) continue
        } else if (pillW > room) {
            text = ''
            pillW = 16
        }
        occupiedUntil = x + pillW + 2
        if (x + pillW < -40) continue

        out.push({
            index: i,
            anchorId: anchor.id,
            timeS,
            x,
            y: pillY,
            width: pillW,
            height: pillH,
            text,
        })
    }
    return out
}

/** Shared suggestion pill layout consumed by both renderer and hit-tester. */
export const layoutSuggestionLabels = (
    suggestions: readonly TimingSuggestion[],
    viewport: TimingViewport,
    measure: TextMeasurer = defaultMeasureText,
    options?: {
        readonly rulerTop?: number
        readonly rulerHeight?: number
        readonly labels?: readonly LaidOutSectionLabel[]
    },
): LaidOutSuggestionLabel[] => {
    if (suggestions.length === 0) return []
    const rulerTop = options?.rulerTop ?? TIMELINE_LOOP_BAR_HEIGHT
    const rulerHeight = options?.rulerHeight ?? TIMELINE_RULER_HEIGHT
    const pillH = LABEL_PILL_HEIGHT_PX
    const pillY = rulerTop + Math.max(14, rulerHeight - pillH - 2)
    const out: LaidOutSuggestionLabel[] = []

    for (let i = 0; i < suggestions.length; i++) {
        const s = suggestions[i]
        if (!s || !Number.isFinite(s.timeS)) continue
        const fx = Math.round(timeToX(s.timeS, viewport))
        if (fx > viewport.widthPx + 40) continue
        const text = formatSectionBpm(s.bpm)
        const pillW = Math.max(26, Math.ceil(measure(text)) + 12)
        if (fx + pillW < -40) continue
        const overlaps = (label: { x: number; width: number }) =>
            label.x + label.width + 2 > fx && label.x < fx + pillW + 2
        if (options?.labels?.some(overlaps) || out.some(overlaps)) continue
        out.push({
            id: s.id,
            index: i,
            timeS: s.timeS,
            bpm: s.bpm,
            x: fx,
            y: pillY,
            width: pillW,
            height: pillH,
            text,
        })
    }
    return out
}

export type VisibleBarline = {
    readonly startsSection: boolean
    readonly sectionIndex: number
    readonly beat: number
    readonly barNumber: number
    readonly timeS: number
    readonly xPx: number
    /** Pixel spacing between consecutive bars in this section (draggable when >= 24 px). */
    readonly barGapPx: number
}

export type DrawnGridLines = {
    readonly bars: readonly VisibleBarline[]
    readonly beats: readonly number[]
    readonly subdivisions: readonly number[]
}

/**
 * Shared visible beat/bar/subdivision collector feeding both the Canvas2D grid renderer
 * and barline hit-testing so culled/undrawn lines can never be accidentally dragged.
 */
export const collectDrawnLines = (
    draft: TimingDraft,
    anchorTimes: readonly number[],
    viewport: TimingViewport,
    division: SnapDivision = 1,
): DrawnGridLines => {
    if (!(viewport.pxPerSecond > 0) || draft.anchors.length === 0) {
        return { bars: [], beats: [], subdivisions: [] }
    }
    const minS = viewport.startS
    const maxS = xToTime(viewport.widthPx, viewport)
    const bars: VisibleBarline[] = []
    const beats: number[] = []
    const subdivisions: number[] = []

    let barOffset = 0
    for (let s = 0; s < draft.anchors.length; s++) {
        const anchor = draft.anchors[s]
        if (!anchor || !(anchor.bpm > 0)) continue
        const nextAnchor = draft.anchors[s + 1]
        const startT = anchorTimes[s] ?? draft.offset
        const endT = nextAnchor ? (anchorTimes[s + 1] ?? maxS) : maxS + 1
        const meter = anchor.meter > 0 ? anchor.meter : 4
        const beatDur = 60 / anchor.bpm
        const beatPx = beatDur * viewport.pxPerSecond
        const barDur = beatDur * meter
        const barPx = barDur * viewport.pxPerSecond

        if (endT >= minS && startT <= maxS && barDur > 1e-6) {
            const showBeats = beatPx >= GRID_MIN_BEAT_PX && barPx >= GRID_MIN_BEAT_PX
            const steps = beatPx / division >= GRID_MIN_DIVISION_PX ? division : 1
            const stride = showBeats ? 1 : Math.max(1, Math.ceil(GRID_MIN_BAR_PX / barPx))
            const firstBar = Math.max(0, Math.floor((minS - startT) / barDur / stride) * stride)
            const lastBar = Math.floor((Math.min(endT, maxS) - startT + 1e-6) / barDur)
            for (let k = firstBar; k <= lastBar && Number.isSafeInteger(k); k += stride) {
                const beat = anchor.beat + k * meter
                if (nextAnchor && beat >= nextAnchor.beat - 1e-9) break
                const t = startT + k * barDur
                if (t >= minS - 1e-6 && t <= maxS + 1e-6) {
                    bars.push({
                        startsSection: k === 0,
                        sectionIndex: s,
                        beat,
                        barNumber: barOffset + k + 1,
                        timeS: t,
                        xPx: timeToX(t, viewport),
                        barGapPx: barPx,
                    })
                }
                if (!showBeats) continue

                // The beat grid restarts at the bar even when it ends on a partial beat.
                const first = Math.max(1, Math.floor(((minS - t) / beatDur) * steps))
                const end = Math.min(meter, (nextAnchor?.beat ?? Infinity) - beat)
                for (let j = first; j / steps < end - 1e-9; j++) {
                    const time = t + (j / steps) * beatDur
                    if (time > maxS + 1e-6) break
                    if (time < minS - 1e-6) continue
                    const lines = j % steps === 0 ? beats : subdivisions
                    lines.push(timeToX(time, viewport))
                }
            }
        }

        if (nextAnchor) barOffset += barsInSection(nextAnchor.beat - anchor.beat, meter)
    }

    return { bars, beats, subdivisions }
}

export type PointerKind = 'mouse' | 'touch' | 'pen'

export type TimelineHitMode = 'tap' | 'drag'

export type TimelineHitResult = TimingHitTarget | { readonly kind: 'pan'; readonly timeS: number }

export type TimelineHitTestInput = {
    readonly xPx: number
    readonly yPx: number
    readonly pointerType: PointerKind
    readonly mode: TimelineHitMode
    readonly division: SnapDivision
    readonly viewport: TimingViewport
    readonly draft: TimingDraft
    readonly form?: TimingLayoutForm
    readonly selection?: TimingSelection
    readonly previewId?: string
    readonly loopRange?: TimingLoopRange | null
    readonly beatPeakTimes?: ArrayLike<number>
    readonly suggestions?: readonly TimingSuggestion[]
    readonly measureText?: TextMeasurer
    readonly rulerLabels?: RulerLabels
}

const isPointInRect = (
    xPx: number,
    yPx: number,
    rect: {
        readonly x: number
        readonly y: number
        readonly width: number
        readonly height: number
    },
    padX: number,
    padY: number,
): boolean =>
    xPx >= rect.x - padX &&
    xPx <= rect.x + rect.width + padX &&
    yPx >= rect.y - padY &&
    yPx <= rect.y + rect.height + padY

export type ResolvedSelectedBarline = {
    readonly sectionIndex: number
    readonly beat: number
    readonly timeS: number
    readonly barGapPx?: number
}

/**
 * Validates that `selection` points to an existing interior barline of `draft`,
 * returning its audio time and (when `viewport` is given) pixel bar spacing.
 * Returns `null` when the selection is stale, out of bounds, or no longer on a bar boundary.
 */
export const resolveSelectedBarline = (
    draft: TimingDraft,
    selection: TimingSelection | undefined,
    anchorTimes: readonly number[] = computeAnchorTimes(draft),
    viewport?: Pick<TimingViewport, 'pxPerSecond'>,
): ResolvedSelectedBarline | null => {
    if (selection?.kind !== 'barline') return null
    const sec = draft.anchors[selection.sectionIndex]
    if (!sec || !(sec.bpm > 0)) return null
    const meter = sec.meter > 0 ? sec.meter : 4
    const relBeats = selection.beat - sec.beat
    if (!(relBeats > 1e-6)) return null
    const next = draft.anchors[selection.sectionIndex + 1]
    if (next && selection.beat >= next.beat - 1e-6) return null
    const barIdx = Math.round(relBeats / meter)
    if (barIdx < 1 || Math.abs(relBeats - barIdx * meter) > 1e-5) return null
    const secStartS = anchorTimes[selection.sectionIndex] ?? draft.offset
    const barDurS = (meter * 60) / sec.bpm
    const timeS = secStartS + barIdx * barDurS
    const barGapPx = viewport ? barDurS * viewport.pxPerSecond : undefined
    return { sectionIndex: selection.sectionIndex, beat: selection.beat, timeS, barGapPx }
}

/** Loop handles and selected grips take priority over the ruler and grid. */
export const hitTestTimeline = (input: TimelineHitTestInput): TimelineHitResult => {
    const {
        xPx,
        yPx,
        pointerType,
        mode,
        viewport,
        draft,
        form = 'two',
        selection,
        loopRange,
        suggestions,
        measureText = defaultMeasureText,
        rulerLabels,
    } = input
    const layout = computeTimelineLayout(viewport, form)
    const isCoarse = pointerType !== 'mouse'
    const timeS = xToTime(xPx, viewport)

    // The strip is a direct target. Pick a visible tick by distance on screen,
    // independent of zoom and the time window used for snapping a marker.
    if (yPx >= layout.detectedLaneTop && input.beatPeakTimes?.length) {
        const radius = isCoarse ? TOUCH_HIT_RADIUS_PX : 12
        const index = nearestIndex(input.beatPeakTimes, timeS, radius / viewport.pxPerSecond)
        const tick = index === undefined ? undefined : input.beatPeakTimes[index]
        if (
            tick !== undefined &&
            tick >= viewport.startS &&
            tick <= xToTime(viewport.widthPx, viewport)
        )
            return { kind: 'tick', timeS: tick }
        return { kind: mode === 'drag' ? 'pan' : 'playhead', timeS }
    }

    const anchorTimes = computeAnchorTimes(draft)

    const labels = layoutLabels(draft, anchorTimes, viewport, measureText, {
        rulerTop: layout.rulerTop,
        rulerHeight: layout.rulerHeight,
        rulerLabels,
        previewId: input.previewId,
    })

    // A finger can reach a loop handle from the ruler unless a label is in the way.
    if (loopRange && loopRange.endS > loopRange.startS) {
        const loopMaxY = isCoarse ? TOUCH_LOOP_HANDLE_HEIGHT_PX : layout.loopBarHeight + 2
        const loopRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_LOOP_HANDLE_RADIUS_PX
        const overLabel =
            isCoarse &&
            yPx > layout.loopBarHeight &&
            labels.some((label) => isPointInRect(xPx, yPx, label, 6, 6))
        if (yPx >= 0 && yPx <= loopMaxY && !overLabel) {
            const startX = timeToX(loopRange.startS, viewport)
            const endX = timeToX(loopRange.endS, viewport)
            const distStart = Math.abs(xPx - startX)
            const distEnd = Math.abs(xPx - endX)
            if (distStart <= loopRadius || distEnd <= loopRadius) {
                const pickEnd = distEnd < distStart
                return {
                    kind: 'loop-handle',
                    edge: pickEnd ? 'end' : 'start',
                    timeS: pickEnd ? loopRange.endS : loopRange.startS,
                }
            }
        }
    }

    const touchDrag = isCoarse && mode === 'drag'
    const onGrip = (time: number) =>
        Math.abs(xPx - timeToX(time, viewport)) <= (touchDrag ? TOUCH_HIT_RADIUS_PX : 8) &&
        Math.abs(yPx - layout.gripY) <= (touchDrag ? TOUCH_GRIP_HALF_HEIGHT_PX : 16)

    if (selection?.kind === 'flag') {
        const index = draft.anchors.findIndex((a) => a.id === selection.anchorId)
        const timeS = anchorTimes[index]
        if (timeS !== undefined && onGrip(timeS)) return { ...selection, index, timeS }
    } else if (selection?.kind === 'barline') {
        const bar = resolveSelectedBarline(draft, selection, anchorTimes, viewport)
        if (bar && (bar.barGapPx ?? 0) >= BARLINE_MIN_DRAG_GAP_PX && onGrip(bar.timeS)) {
            return { ...selection, timeS: bar.timeS }
        }
    }

    // Extra touch area must not take a tap on a neighboring marker or suggestion.
    const proposals =
        suggestions &&
        layoutSuggestionLabels(suggestions, viewport, measureText, {
            labels,
            rulerTop: layout.rulerTop,
            rulerHeight: layout.rulerHeight,
        })
    const direct = (pill: LaidOutSectionLabel | LaidOutSuggestionLabel) =>
        isPointInRect(xPx, yPx, pill, 0, 0)
    const sugPad = isCoarse ? SUGGESTION_TOUCH_HIT_PAD_PX : LABEL_HIT_PAD_PX
    const label =
        labels.find(direct) ??
        proposals?.find(direct) ??
        labels.find((l) => {
            const padX = isCoarse ? Math.max(6, (44 - l.width) / 2) : LABEL_HIT_PAD_PX
            return isPointInRect(xPx, yPx, l, padX, isCoarse ? 8 : LABEL_HIT_PAD_PX)
        }) ??
        proposals?.find((l) => isPointInRect(xPx, yPx, l, sugPad, sugPad))
    if (label) {
        if ('id' in label) {
            return {
                kind: 'suggestion',
                suggestionId: label.id,
                timeS: label.timeS,
                bpm: label.bpm,
            }
        }
        const selected = selection?.kind === 'flag' && selection.anchorId === label.anchorId
        if (isCoarse && mode === 'drag' && !selected) return { kind: 'pan', timeS }
        return {
            kind: 'flag',
            anchorId: label.anchorId,
            index: label.index,
            timeS: label.timeS,
        }
    }

    // The rest of the ruler scrubs the playhead.
    if (yPx < layout.rulerTop + layout.rulerHeight) {
        return { kind: 'playhead', timeS }
    }

    // A touch drag away from the selected grip pans.
    if (isCoarse && mode === 'drag') {
        return { kind: 'pan', timeS }
    }

    // Leave room for the last beat of a short bar. A mouse must still be able to
    // drag a section line close to a beat. Touch has a separate grip.
    const drawn = collectDrawnLines(draft, anchorTimes, viewport, input.division)
    let gridDistance = Infinity
    for (const x of drawn.beats) gridDistance = Math.min(gridDistance, Math.abs(xPx - x))
    for (const x of drawn.subdivisions) gridDistance = Math.min(gridDistance, Math.abs(xPx - x))
    const lineRadius = isCoarse
        ? Math.min(gridDistance, TOUCH_HIT_RADIUS_PX)
        : MOUSE_FLAG_HIT_RADIUS_PX
    let bestLine: { readonly index: number; readonly dist: number } | undefined
    for (let i = 0; i < draft.anchors.length; i++) {
        const anchor = draft.anchors[i]
        if (!anchor) continue
        const fx = timeToX(anchorTimes[i] ?? draft.offset, viewport)
        const dist = Math.abs(xPx - fx)
        if (dist > lineRadius) continue
        if (!bestLine) {
            bestLine = { index: i, dist }
            continue
        }
        const curSelected = selection?.kind === 'flag' && selection.anchorId === anchor.id
        const bestAnchor = draft.anchors[bestLine.index]
        const bestSelected = selection?.kind === 'flag' && selection.anchorId === bestAnchor?.id
        if (Math.abs(dist - bestLine.dist) <= 0.5) {
            if (curSelected && !bestSelected) bestLine = { index: i, dist }
            else if (!bestSelected && i > bestLine.index) bestLine = { index: i, dist }
        } else if (dist < bestLine.dist) {
            bestLine = { index: i, dist }
        }
    }

    const baseBarRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_BARLINE_HIT_RADIUS_PX
    let bestBar: { readonly bar: VisibleBarline; readonly dist: number } | undefined
    for (const bar of drawn.bars) {
        if (bar.startsSection || bar.barGapPx < BARLINE_MIN_DRAG_GAP_PX) continue
        const barRadius = Math.min(baseBarRadius, bar.barGapPx / 4, gridDistance)
        const dist = Math.abs(xPx - bar.xPx)
        if (dist <= barRadius && (!bestBar || dist < bestBar.dist)) {
            bestBar = { bar, dist }
        }
    }

    if (bestLine && bestBar) {
        const lineAnchor = draft.anchors[bestLine.index]
        const lineSelected = selection?.kind === 'flag' && selection.anchorId === lineAnchor?.id
        const barSelected =
            selection?.kind === 'barline' &&
            selection.sectionIndex === bestBar.bar.sectionIndex &&
            Math.abs(selection.beat - bestBar.bar.beat) <= 1e-6
        const pickBar =
            Math.abs(bestLine.dist - bestBar.dist) <= 0.5
                ? barSelected && !lineSelected
                : bestBar.dist < bestLine.dist
        if (pickBar) bestLine = undefined
    }
    if (bestLine) {
        const anchor = draft.anchors[bestLine.index]
        if (anchor) {
            return {
                kind: 'flag',
                anchorId: anchor.id,
                index: bestLine.index,
                timeS: anchorTimes[bestLine.index] ?? draft.offset,
            }
        }
    } else if (bestBar) {
        return {
            kind: 'barline',
            sectionIndex: bestBar.bar.sectionIndex,
            beat: bestBar.bar.beat,
            timeS: bestBar.bar.timeS,
        }
    }

    return mode === 'drag' ? { kind: 'pan', timeS } : { kind: 'playhead', timeS }
}

export type OverviewHitResult = {
    readonly kind: 'overview-viewport' | 'overview-track'
    readonly timeS: number
}

export const overviewBox = (
    widthPx: number,
    durationS: number,
    viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond' | 'widthPx'>,
) => {
    const span = viewport.pxPerSecond > 0 ? viewport.widthPx / viewport.pxPerSecond : durationS
    const scale = widthPx / Math.max(1e-6, durationS)
    const width = Math.min(widthPx, Math.max(MIN_OVERVIEW_BOX_WIDTH_PX, span * scale))
    const center = (viewport.startS + span * 0.5) * scale
    const left = Math.max(0, Math.min(widthPx - width, center - width * 0.5))
    return { left, width }
}

export const hitTestOverview = (
    xPx: number,
    widthPx: number,
    durationS: number,
    viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond' | 'widthPx'>,
    pointerType: PointerKind = 'mouse',
): OverviewHitResult => {
    const { left, width } = overviewBox(widthPx, durationS, viewport)
    const pad = pointerType === 'mouse' ? 0 : Math.max(0, TOUCH_HIT_RADIUS_PX - width / 2)
    return {
        kind:
            xPx >= left - pad && xPx <= left + width + pad ? 'overview-viewport' : 'overview-track',
        timeS: Math.max(0, Math.min(durationS, (xPx / Math.max(1, widthPx)) * durationS)),
    }
}

export type ReadoutPosition = {
    readonly x: number
    readonly y: number
}

/** Keep the label visible and stop at the edge instead of flipping as the text changes. */
export const computeReadoutPosition = (
    anchorX: number,
    anchorY: number,
    pillWidth: number,
    pillHeight: number,
    layout: TimelineLayout,
): ReadoutPosition => {
    const pad = 4
    const x = Math.min(anchorX + 12, layout.widthPx - pillWidth - pad)
    const y = Math.min(
        Math.max(layout.gripY + 18, anchorY - pillHeight - 10),
        Math.max(layout.audioTop, layout.detectedLaneTop - pillHeight - pad),
        layout.heightPx - pillHeight - pad,
    )
    return { x: Math.max(pad, Math.round(x)), y: Math.max(pad, Math.round(y)) }
}
