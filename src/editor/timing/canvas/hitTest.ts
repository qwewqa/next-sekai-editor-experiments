import type { ReaderV2ChangeCandidate } from '../../../tempoDetect/types'
import type { TimingDraft, TimingHitTarget, TimingSelection, TimingViewport } from '../types'

export const TIMELINE_RULER_HEIGHT = 36
export const TIMELINE_NOTE_STRIP_HEIGHT = 10
export const WAVEFORM_RATIO = 0.35
export const TOUCH_HIT_RADIUS_PX = 22
export const MOUSE_FLAG_HIT_RADIUS_PX = 10
export const MOUSE_BARLINE_HIT_RADIUS_PX = 8
export const TOUCH_READOUT_OFFSET_Y_PX = 40
export const MIN_OVERVIEW_BOX_WIDTH_PX = 10

export type TimelineLayout = {
    readonly widthPx: number
    readonly heightPx: number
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
}

export const computeTimelineLayout = (
    viewport: Pick<TimingViewport, 'widthPx' | 'heightPx'>,
    hasNotes: boolean,
): TimelineLayout => {
    const rulerHeight = Math.min(TIMELINE_RULER_HEIGHT, Math.max(0, viewport.heightPx))
    const noteStripHeight = hasNotes
        ? Math.min(TIMELINE_NOTE_STRIP_HEIGHT, Math.max(0, viewport.heightPx - rulerHeight))
        : 0
    const audioTop = rulerHeight + noteStripHeight
    const audioHeight = Math.max(0, viewport.heightPx - audioTop)
    const waveformHeight = Math.round(audioHeight * WAVEFORM_RATIO)
    const scalogramTop = audioTop + waveformHeight
    const scalogramHeight = Math.max(0, audioHeight - waveformHeight)

    return {
        widthPx: viewport.widthPx,
        heightPx: viewport.heightPx,
        rulerTop: 0,
        rulerHeight,
        noteStripTop: rulerHeight,
        noteStripHeight,
        audioTop,
        audioHeight,
        waveformTop: audioTop,
        waveformHeight,
        scalogramTop,
        scalogramHeight,
    }
}

export const timeToX = (timeS: number, viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond'>) =>
    (timeS - viewport.startS) * viewport.pxPerSecond

export const xToTime = (xPx: number, viewport: Pick<TimingViewport, 'startS' | 'pxPerSecond'>) =>
    viewport.pxPerSecond > 0 ? viewport.startS + xPx / viewport.pxPerSecond : viewport.startS

/** Computes scroll bounds with pre-zero padding so Flag 0 stays reachable and clears iOS back-swipe. */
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

/** Computes audio start timestamp in seconds for each anchor in `draft`. */
export const computeAnchorTimes = (draft: TimingDraft): number[] => {
    const times: number[] = []
    let t = draft.offset
    for (let i = 0; i < draft.anchors.length; i++) {
        if (i > 0) {
            const prev = draft.anchors[i - 1]
            const cur = draft.anchors[i]
            if (prev && cur && prev.bpm > 0) {
                t += ((cur.beat - prev.beat) * 60) / prev.bpm
            }
        }
        times.push(t)
    }
    return times
}

/** Converts a beat number to audio seconds using `draft`, extrapolating linearly before beat 0. */
export const draftBeatToAudioS = (
    draft: TimingDraft,
    beat: number,
    anchorTimes: readonly number[] = computeAnchorTimes(draft),
): number => {
    const first = draft.anchors[0]
    if (!first) return draft.offset
    if (beat <= first.beat) {
        return draft.offset + ((beat - first.beat) * 60) / first.bpm
    }
    let lo = 0
    let hi = draft.anchors.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        const midAnchor = draft.anchors[mid]
        if (midAnchor && midAnchor.beat <= beat) lo = mid
        else hi = mid - 1
    }
    const anchor = draft.anchors[lo] ?? first
    const startT = anchorTimes[lo] ?? draft.offset
    return startT + ((beat - anchor.beat) * 60) / anchor.bpm
}

/** Converts an audio timestamp in seconds to a beat number using `draft` (safe for `timeS < offset`). */
export const draftAudioSToBeat = (
    draft: TimingDraft,
    timeS: number,
    anchorTimes: readonly number[] = computeAnchorTimes(draft),
): number => {
    const first = draft.anchors[0]
    if (!first) return 0
    if (timeS <= draft.offset) {
        return first.beat + ((timeS - draft.offset) * first.bpm) / 60
    }
    let lo = 0
    let hi = draft.anchors.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if ((anchorTimes[mid] ?? draft.offset) <= timeS) lo = mid
        else hi = mid - 1
    }
    const anchor = draft.anchors[lo] ?? first
    const startT = anchorTimes[lo] ?? draft.offset
    return anchor.beat + ((timeS - startT) * anchor.bpm) / 60
}

export type VisibleBarline = {
    readonly sectionIndex: number
    readonly beat: number
    readonly barNumber: number
    readonly timeS: number
}

/** Enumerates non-flag interior barlines visible inside `[minS, maxS]`. */
export const collectVisibleBarlines = (
    draft: TimingDraft,
    minS: number,
    maxS: number,
    anchorTimes: readonly number[] = computeAnchorTimes(draft),
): VisibleBarline[] => {
    const out: VisibleBarline[] = []
    let barOffset = 0
    for (let s = 0; s < draft.anchors.length; s++) {
        const anchor = draft.anchors[s]
        if (!anchor || !(anchor.bpm > 0)) continue
        const nextAnchor = draft.anchors[s + 1]
        const startT = anchorTimes[s] ?? draft.offset
        const endT = nextAnchor ? (anchorTimes[s + 1] ?? Infinity) : maxS + 1
        const meter = anchor.meter > 0 ? anchor.meter : 4
        const barDur = (meter * 60) / anchor.bpm

        if (endT >= minS && startT <= maxS && barDur > 1e-6) {
            const firstK = Math.max(1, Math.floor((minS - startT) / barDur))
            const maxK = nextAnchor
                ? Math.ceil((nextAnchor.beat - anchor.beat) / meter - 1e-9) - 1
                : Math.ceil((maxS - startT) / barDur)
            for (let k = firstK; k <= maxK; k++) {
                const beat = anchor.beat + k * meter
                if (nextAnchor && beat >= nextAnchor.beat - 1e-9) break
                const timeS = startT + k * barDur
                if (timeS < minS - 1e-6) continue
                if (timeS > maxS + 1e-6) break
                out.push({
                    sectionIndex: s,
                    beat,
                    barNumber: barOffset + k + 1,
                    timeS,
                })
            }
        }

        if (nextAnchor) {
            barOffset += Math.max(1, Math.ceil((nextAnchor.beat - anchor.beat) / meter - 1e-9))
        }
    }
    return out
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
    readonly hasNotes: boolean
    readonly selection?: TimingSelection
    readonly candidates?: readonly ReaderV2ChangeCandidate[]
}

/**
 * Conflict-free pointer/touch hit-testing across ruler flags, hollow-tick candidates,
 * active 44px touch grips, barline warp targets, and body pan/seek.
 */
export const hitTestTimeline = (input: TimelineHitTestInput): TimelineHitResult => {
    const { xPx, yPx, pointerType, mode, viewport, draft, hasNotes, selection, candidates } = input
    const layout = computeTimelineLayout(viewport, hasNotes)
    const isCoarse = pointerType !== 'mouse'
    const flagRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_FLAG_HIT_RADIUS_PX
    const barRadius = isCoarse ? TOUCH_HIT_RADIUS_PX : MOUSE_BARLINE_HIT_RADIUS_PX
    const anchorTimes = computeAnchorTimes(draft)
    const timeS = xToTime(xPx, viewport)

    const inRuler = yPx < layout.rulerHeight

    // 1. Active selected grip (44 px target on touch) gets priority when dragging or tapping near it.
    if (selection && yPx >= layout.rulerHeight - 6) {
        if (selection.kind === 'flag') {
            const idx = draft.anchors.findIndex((a) => a.id === selection.anchorId)
            const selectedAnchor = idx >= 0 ? draft.anchors[idx] : undefined
            if (selectedAnchor) {
                const flagTime = anchorTimes[idx] ?? draft.offset
                const flagX = timeToX(flagTime, viewport)
                const gripY = layout.audioTop + Math.min(28, layout.audioHeight * 0.5)
                const onGrip =
                    Math.abs(xPx - flagX) <= flagRadius &&
                    (!isCoarse || Math.abs(yPx - gripY) <= TOUCH_HIT_RADIUS_PX)
                if (onGrip) {
                    return {
                        kind: 'flag',
                        anchorId: selectedAnchor.id,
                        index: idx,
                        timeS: flagTime,
                    }
                }
            }
        } else {
            const barTime = draftBeatToAudioS(draft, selection.beat, anchorTimes)
            const barX = timeToX(barTime, viewport)
            const gripY = layout.audioTop + Math.min(28, layout.audioHeight * 0.5)
            const onGrip =
                Math.abs(xPx - barX) <= barRadius &&
                (!isCoarse || Math.abs(yPx - gripY) <= TOUCH_HIT_RADIUS_PX)
            if (onGrip) {
                return {
                    kind: 'barline',
                    sectionIndex: selection.sectionIndex,
                    beat: selection.beat,
                    timeS: barTime,
                }
            }
        }
    }

    // 2. Top ruler & flag gutter: flags first, then unaccepted candidates, then ruler seek.
    if (inRuler) {
        let bestFlag: { readonly index: number; readonly dist: number } | undefined
        for (let i = 0; i < draft.anchors.length; i++) {
            const anchor = draft.anchors[i]
            if (!anchor) continue
            const fx = timeToX(anchorTimes[i] ?? draft.offset, viewport)
            const dist = Math.abs(xPx - fx)
            if (dist > flagRadius) continue
            const isSelected = selection?.kind === 'flag' && selection.anchorId === anchor.id
            if (
                !bestFlag ||
                dist < bestFlag.dist - 0.5 ||
                (Math.abs(dist - bestFlag.dist) <= 0.5 && isSelected)
            ) {
                bestFlag = { index: i, dist }
            }
        }
        if (bestFlag) {
            const anchor = draft.anchors[bestFlag.index]
            if (anchor) {
                return {
                    kind: 'flag',
                    anchorId: anchor.id,
                    index: bestFlag.index,
                    timeS: anchorTimes[bestFlag.index] ?? draft.offset,
                }
            }
        }

        if (candidates && candidates.length > 0) {
            let bestCand: { readonly index: number; readonly dist: number } | undefined
            for (let i = 0; i < candidates.length; i++) {
                const cand = candidates[i]
                if (!cand || cand.accepted) continue
                const cx = timeToX(cand.t_s, viewport)
                const dist = Math.abs(xPx - cx)
                if (dist <= flagRadius && (!bestCand || dist < bestCand.dist)) {
                    bestCand = { index: i, dist }
                }
            }
            if (bestCand) {
                const cand = candidates[bestCand.index]
                if (cand) {
                    return {
                        kind: 'candidate',
                        index: bestCand.index,
                        timeS: cand.t_s,
                        newBpm: cand.new_bpm,
                    }
                }
            }
        }

        return { kind: 'playhead', timeS }
    }

    // 3. Touch drag on main audio lane body ALWAYS pans (never edits).
    if (isCoarse && mode === 'drag') {
        return { kind: 'pan', timeS }
    }

    // 4. Main audio lane: mouse drag or tap selects nearest flag, then nearest barline.
    let bestFlag: { readonly index: number; readonly dist: number } | undefined
    for (let i = 0; i < draft.anchors.length; i++) {
        const fx = timeToX(anchorTimes[i] ?? draft.offset, viewport)
        const dist = Math.abs(xPx - fx)
        if (dist <= flagRadius && (!bestFlag || dist < bestFlag.dist)) {
            bestFlag = { index: i, dist }
        }
    }
    if (bestFlag) {
        const anchor = draft.anchors[bestFlag.index]
        if (anchor) {
            return {
                kind: 'flag',
                anchorId: anchor.id,
                index: bestFlag.index,
                timeS: anchorTimes[bestFlag.index] ?? draft.offset,
            }
        }
    }

    const searchPadS = viewport.pxPerSecond > 0 ? barRadius / viewport.pxPerSecond : 0.25
    const barlines = collectVisibleBarlines(
        draft,
        timeS - searchPadS,
        timeS + searchPadS,
        anchorTimes,
    )
    let bestBar: { readonly bar: VisibleBarline; readonly dist: number } | undefined
    for (const bar of barlines) {
        const dist = Math.abs(xPx - timeToX(bar.timeS, viewport))
        if (dist <= barRadius && (!bestBar || dist < bestBar.dist)) {
            bestBar = { bar, dist }
        }
    }
    if (bestBar) {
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
