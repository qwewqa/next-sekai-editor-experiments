import { formatBpm } from '../../../utils/format'
import {
    getAnchorTimesS as computeAnchorTimes,
    draftAudioSToBeat,
    draftBeatToAudioS,
} from '../core/math'
import { GRID_MIN_BAR_PX, GRID_MIN_BEAT_PX, GRID_MIN_DIVISION_PX } from '../core/snap'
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
export const TIMELINE_DETECTED_LANE_HEIGHT = 10
export const TIMELINE_DETECTED_LANE_COMPACT_HEIGHT = 8
export const TIMELINE_OVERVIEW_HEIGHTS: Readonly<Record<TimingLayoutForm, number>> = {
    two: 32,
    one: 24,
    land: 20,
    short: 20,
}

export const WAVEFORM_RATIO = 0.35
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
export const TOUCH_READOUT_OFFSET_Y_PX = 40
export const MIN_OVERVIEW_BOX_WIDTH_PX = 10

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
    const detectedTarget = compact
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
    readonly lineX: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly text: string
    readonly compact: boolean
}

export type LaidOutSuggestionLabel = {
    readonly id: string
    readonly index: number
    readonly timeS: number
    readonly bpm: number
    readonly lineX: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly text: string
}

/**
 * Shared section pill layout consumed by both the Canvas2D renderer and pointer hit-tester
 * so the full drawn pill rectangle always matches its Beat-drag hit box.
 */
export const layoutLabels = (
    draft: TimingDraft,
    anchorTimes: readonly number[],
    viewport: TimingViewport,
    measure: TextMeasurer = defaultMeasureText,
    options?: {
        readonly rulerTop?: number
        readonly rulerHeight?: number
        readonly offsetLabel?: string
    },
): LaidOutSectionLabel[] => {
    const rulerTop = options?.rulerTop ?? TIMELINE_LOOP_BAR_HEIGHT
    const rulerHeight = options?.rulerHeight ?? TIMELINE_RULER_HEIGHT
    const offsetLabel = options?.offsetLabel ?? 'Offset'
    const pillH = LABEL_PILL_HEIGHT_PX
    const pillY = rulerTop + Math.max(14, rulerHeight - pillH - 2)
    const out: LaidOutSectionLabel[] = []

    for (let i = 0; i < draft.anchors.length; i++) {
        const anchor = draft.anchors[i]
        if (!anchor) continue
        const timeS = anchorTimes[i] ?? draft.offset
        const fx = Math.round(timeToX(timeS, viewport))
        if (fx > viewport.widthPx + 40) continue

        const nextFx =
            i + 1 < draft.anchors.length
                ? timeToX(anchorTimes[i + 1] ?? draft.offset, viewport)
                : Infinity
        const compact = nextFx - fx < 96
        const text =
            i === 0
                ? compact
                    ? formatBpm(anchor.bpm)
                    : `${offsetLabel} · ${formatBpm(anchor.bpm)}`
                : compact
                  ? formatBpm(anchor.bpm)
                  : `${formatBpm(anchor.bpm)} · ${formatBpm(anchor.meter)}/4`
        const textW = Math.ceil(measure(text))
        // 10px leading grip dots + 4px gap + text + 6px right pad.
        const pillW = Math.max(28, textW + 20)
        if (fx + pillW < -40) continue

        out.push({
            index: i,
            anchorId: anchor.id,
            timeS,
            lineX: fx,
            x: fx,
            y: pillY,
            width: pillW,
            height: pillH,
            text,
            compact,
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
        const text = formatBpm(s.bpm)
        const pillW = Math.max(26, Math.ceil(measure(text)) + 12)
        if (fx + pillW < -40) continue
        out.push({
            id: s.id,
            index: i,
            timeS: s.timeS,
            bpm: s.bpm,
            lineX: fx,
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
            const showBeats = beatPx >= GRID_MIN_BEAT_PX
            const subStep = division
            const showSubs = subStep > 1 && beatPx / subStep >= GRID_MIN_DIVISION_PX
            const barStride =
                barPx >= GRID_MIN_BAR_PX
                    ? 1
                    : Math.max(1, Math.ceil(GRID_MIN_BAR_PX / Math.max(1e-3, barPx)))

            const sectionEndBeat = nextAnchor
                ? nextAnchor.beat
                : anchor.beat + Math.ceil((maxS - startT) / beatDur) + 1

            if (showBeats) {
                const minRelBeat = Math.max(0, Math.floor((minS - startT) / beatDur))
                const maxRelBeat = Math.min(
                    Math.ceil(sectionEndBeat - anchor.beat),
                    Math.ceil((maxS - startT) / beatDur),
                )

                for (let b = minRelBeat; b <= maxRelBeat; b++) {
                    const absBeat = anchor.beat + b
                    if (nextAnchor && absBeat >= nextAnchor.beat - 1e-9) break
                    const t = startT + b * beatDur
                    if (t >= minS - 1e-6 && t <= maxS + 1e-6) {
                        const isBar = b === 0 || Math.abs(b % meter) < 1e-9
                        const xPx = timeToX(t, viewport)
                        if (isBar) {
                            if (b > 0) {
                                const barIdx = Math.round(b / meter)
                                bars.push({
                                    sectionIndex: s,
                                    beat: absBeat,
                                    barNumber: barOffset + barIdx + 1,
                                    timeS: t,
                                    xPx,
                                    barGapPx: barPx,
                                })
                            }
                        } else {
                            beats.push(xPx)
                        }
                    }

                    if (showSubs) {
                        for (let sub = 1; sub < subStep; sub++) {
                            const frac = sub / subStep
                            const subT = t + beatDur * frac
                            const subBeat = absBeat + frac
                            if (nextAnchor && subBeat >= nextAnchor.beat - 1e-9) break
                            if (subT >= minS && subT <= maxS) {
                                subdivisions.push(timeToX(subT, viewport))
                            }
                        }
                    }
                }
            } else {
                const firstBar = Math.max(1, Math.floor((minS - startT) / barDur))
                const lastBar = nextAnchor
                    ? Math.ceil((nextAnchor.beat - anchor.beat) / meter - 1e-9) - 1
                    : Math.ceil((maxS - startT) / barDur)
                const alignedStart = Math.max(
                    barStride,
                    Math.floor(firstBar / barStride) * barStride,
                )
                for (let k = alignedStart; k <= lastBar; k += barStride) {
                    const beat = anchor.beat + k * meter
                    if (nextAnchor && beat >= nextAnchor.beat - 1e-9) break
                    const t = startT + k * barDur
                    if (t < minS - 1e-6 || t > maxS + 1e-6) continue
                    bars.push({
                        sectionIndex: s,
                        beat,
                        barNumber: barOffset + k + 1,
                        timeS: t,
                        xPx: timeToX(t, viewport),
                        barGapPx: barPx,
                    })
                }
            }
        }

        if (nextAnchor) {
            barOffset += Math.max(1, Math.ceil((nextAnchor.beat - anchor.beat) / meter - 1e-9))
        }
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
    readonly viewport: TimingViewport
    readonly draft: TimingDraft
    readonly form?: TimingLayoutForm
    readonly selection?: TimingSelection
    readonly loopRange?: TimingLoopRange | null
    readonly suggestions?: readonly TimingSuggestion[]
    readonly measureText?: TextMeasurer
    readonly offsetLabel?: string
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

/**
 * Finds what is under the pointer. Earlier checks win: loop handles, selected grips,
 * section label pills (Beat edit), suggestion pills, ruler scrub, section vertical
 * lines (Time edit), drawn barlines (BPM edit), and lane pan/seek.
 */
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
        offsetLabel,
    } = input
    const layout = computeTimelineLayout(viewport, form)
    const isCoarse = pointerType !== 'mouse'
    const anchorTimes = computeAnchorTimes(draft)
    const timeS = xToTime(xPx, viewport)

    // 1. Loop handle bar (top 12px on mouse; 28px tall touch target).
    if (loopRange && loopRange.endS > loopRange.startS) {
        const loopMaxY = isCoarse ? TOUCH_LOOP_HANDLE_HEIGHT_PX : layout.loopBarHeight + 2
        const loopRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_LOOP_HANDLE_RADIUS_PX
        if (yPx >= 0 && yPx <= loopMaxY) {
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

    const labels = layoutLabels(draft, anchorTimes, viewport, measureText, {
        rulerTop: layout.rulerTop,
        rulerHeight: layout.rulerHeight,
        offsetLabel,
    })
    const drawn = collectDrawnLines(draft, anchorTimes, viewport)
    const gripY = layout.audioTop + Math.min(28, layout.audioHeight * 0.5)

    // 2. Handles of selected section or barline get top priority (including touch drag).
    if (selection) {
        if (selection.kind === 'flag') {
            const label = labels.find((l) => l.anchorId === selection.anchorId)
            if (label) {
                const padX = isCoarse
                    ? Math.max(LABEL_HIT_PAD_PX, (44 - label.width) / 2)
                    : LABEL_HIT_PAD_PX
                const padY = isCoarse ? 8 : LABEL_HIT_PAD_PX
                if (isPointInRect(xPx, yPx, label, padX, padY)) {
                    return {
                        kind: 'flag',
                        anchorId: label.anchorId,
                        index: label.index,
                        timeS: label.timeS,
                        part: 'label',
                    }
                }
            }

            const idx = draft.anchors.findIndex((a) => a.id === selection.anchorId)
            const selectedAnchor = idx >= 0 ? draft.anchors[idx] : undefined
            if (selectedAnchor) {
                const flagTime = anchorTimes[idx] ?? draft.offset
                const flagX = timeToX(flagTime, viewport)
                const onTouchGrip =
                    isCoarse &&
                    Math.abs(xPx - flagX) <= TOUCH_HIT_RADIUS_PX &&
                    Math.abs(yPx - gripY) <= TOUCH_GRIP_HALF_HEIGHT_PX
                const onMouseGrip =
                    !isCoarse &&
                    Math.abs(xPx - flagX) <= 8 &&
                    yPx >= gripY - 16 &&
                    yPx <= gripY + 16
                if (onTouchGrip || onMouseGrip) {
                    return {
                        kind: 'flag',
                        anchorId: selectedAnchor.id,
                        index: idx,
                        timeS: flagTime,
                        part: 'line',
                    }
                }
            }
        } else if (selection.kind === 'barline') {
            const resolved = resolveSelectedBarline(draft, selection, anchorTimes, viewport)
            if (resolved && (resolved.barGapPx ?? 0) >= BARLINE_MIN_DRAG_GAP_PX) {
                const barX = timeToX(resolved.timeS, viewport)
                const onTouchGrip =
                    isCoarse &&
                    Math.abs(xPx - barX) <= TOUCH_HIT_RADIUS_PX &&
                    Math.abs(yPx - gripY) <= TOUCH_GRIP_HALF_HEIGHT_PX
                const onMouseGrip =
                    !isCoarse && Math.abs(xPx - barX) <= 8 && yPx >= gripY - 16 && yPx <= gripY + 16
                if (onTouchGrip || onMouseGrip) {
                    return {
                        kind: 'barline',
                        sectionIndex: resolved.sectionIndex,
                        beat: resolved.beat,
                        timeS: resolved.timeS,
                    }
                }
            }
        }
    }

    // 3. Section label pills (Beat edit; Offset on Section 1).
    // Overlap breaks to selected, then later index.
    let bestLabel: LaidOutSectionLabel | undefined
    for (const label of labels) {
        const hit = isPointInRect(
            xPx,
            yPx,
            label,
            isCoarse ? 6 : LABEL_HIT_PAD_PX,
            isCoarse ? 6 : LABEL_HIT_PAD_PX,
        )
        if (!hit) continue
        if (!bestLabel) {
            bestLabel = label
            continue
        }
        const curSelected = selection?.kind === 'flag' && selection.anchorId === label.anchorId
        const bestSelected = selection?.kind === 'flag' && selection.anchorId === bestLabel.anchorId
        if (curSelected && !bestSelected) bestLabel = label
        else if (!bestSelected && label.index > bestLabel.index) bestLabel = label
    }
    if (bestLabel) {
        // On touch, dragging an unselected label pans instead of editing.
        if (isCoarse && mode === 'drag') {
            return { kind: 'pan', timeS }
        }
        return {
            kind: 'flag',
            anchorId: bestLabel.anchorId,
            index: bestLabel.index,
            timeS: bestLabel.timeS,
            part: 'label',
        }
    }

    // 4. Model suggestions in ruler.
    if (suggestions && suggestions.length > 0) {
        const sugLabels = layoutSuggestionLabels(suggestions, viewport, measureText, {
            rulerTop: layout.rulerTop,
            rulerHeight: layout.rulerHeight,
        })
        const sugPad = isCoarse ? SUGGESTION_TOUCH_HIT_PAD_PX : LABEL_HIT_PAD_PX
        let bestSug: LaidOutSuggestionLabel | undefined
        for (const sug of sugLabels) {
            if (!isPointInRect(xPx, yPx, sug, sugPad, sugPad)) continue
            if (!bestSug || sug.index > bestSug.index) bestSug = sug
        }
        if (bestSug) {
            return {
                kind: 'suggestion',
                suggestionId: bestSug.id,
                timeS: bestSug.timeS,
                bpm: bestSug.bpm,
            }
        }
    }

    // 5. Rest of ruler (or loop bar when no handle hit) scrubs playhead.
    if (yPx < layout.rulerTop + layout.rulerHeight) {
        return { kind: 'playhead', timeS }
    }

    // 6. Touch drag on main audio lane body ALWAYS pans (never edits).
    if (isCoarse && mode === 'drag') {
        return { kind: 'pan', timeS }
    }

    // 7 & 8. Section vertical lines (Time edit) and drawn barlines (BPM edit):
    // clamp barline radius to `barGapPx / 4` for both mouse and touch, and pick the nearest line
    // (ties break to currently selected target, then section line).
    const lineRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_FLAG_HIT_RADIUS_PX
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
        if (bar.barGapPx < BARLINE_MIN_DRAG_GAP_PX) continue
        const barRadius = Math.min(baseBarRadius, bar.barGapPx / 4)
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
        if (pickBar) {
            return {
                kind: 'barline',
                sectionIndex: bestBar.bar.sectionIndex,
                beat: bestBar.bar.beat,
                timeS: bestBar.bar.timeS,
            }
        }
        if (lineAnchor) {
            return {
                kind: 'flag',
                anchorId: lineAnchor.id,
                index: bestLine.index,
                timeS: anchorTimes[bestLine.index] ?? draft.offset,
                part: 'line',
            }
        }
    } else if (bestLine) {
        const anchor = draft.anchors[bestLine.index]
        if (anchor) {
            return {
                kind: 'flag',
                anchorId: anchor.id,
                index: bestLine.index,
                timeS: anchorTimes[bestLine.index] ?? draft.offset,
                part: 'line',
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

    // 9. Empty lane: drag pans, click/tap seeks.
    return mode === 'drag' ? { kind: 'pan', timeS } : { kind: 'playhead', timeS }
}

export type OverviewHitResult = {
    readonly kind: 'overview-viewport' | 'overview-track'
    readonly timeS: number
}

export const hitTestOverview = (
    xPx: number,
    widthPx: number,
    durationS: number,
    viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond' | 'widthPx'>,
): OverviewHitResult => {
    const safeW = Math.max(1, widthPx)
    const safeDur = Math.max(1e-6, durationS)
    const timeS = Math.max(0, Math.min(durationS, (xPx / safeW) * safeDur))
    const viewSpanS = viewport.pxPerSecond > 0 ? viewport.widthPx / viewport.pxPerSecond : safeDur
    const rawLeft = (viewport.startS / safeDur) * safeW
    const rawWidth = (viewSpanS / safeDur) * safeW
    const boxWidth = Math.max(MIN_OVERVIEW_BOX_WIDTH_PX, rawWidth)
    const boxLeft = Math.max(0, Math.min(safeW - boxWidth, rawLeft - (boxWidth - rawWidth) / 2))
    const insideBox = xPx >= boxLeft && xPx <= boxLeft + boxWidth
    return {
        kind: insideBox ? 'overview-viewport' : 'overview-track',
        timeS,
    }
}

export type ReadoutPosition = {
    readonly x: number
    readonly y: number
}

/**
 * Positions a floating drag/hover readout pill so touch thumbs never obscure transients
 * (`40 px` above finger on touch/pen) while staying clamped inside the canvas bounds.
 */
export const computeReadoutPosition = (
    anchorX: number,
    anchorY: number,
    pillWidth: number,
    pillHeight: number,
    viewport: Pick<TimingViewport, 'widthPx' | 'heightPx'>,
    pointerType: PointerKind,
): ReadoutPosition => {
    const pad = 4
    const maxX = Math.max(pad, viewport.widthPx - pillWidth - pad)
    const maxY = Math.max(pad, viewport.heightPx - pillHeight - pad)
    if (pointerType !== 'mouse') {
        const x = Math.max(pad, Math.min(maxX, anchorX - pillWidth / 2))
        const y = Math.max(pad, Math.min(maxY, anchorY - TOUCH_READOUT_OFFSET_Y_PX - pillHeight))
        return { x, y }
    }
    const preferRight = anchorX + 12 + pillWidth + pad <= viewport.widthPx
    const x = preferRight ? Math.min(maxX, anchorX + 12) : Math.max(pad, anchorX - 12 - pillWidth)
    const y = Math.max(pad, Math.min(maxY, anchorY - pillHeight - 10))
    return { x, y }
}
