import { searchSorted } from '../../../tempoDetect/reader/primitives'
import type { SnapConfig, SnapDivision, TimingDraft } from '../types'
import { draftAudioSToBeat, findSectionIndexAtAudioS, getAnchorTimesS } from './math'

export const GRID_MIN_DIVISION_PX = 16
export const GRID_MIN_BEAT_PX = 8
export const GRID_MIN_BAR_PX = 10
export const BEAT_MATCH_WINDOW_S = 0.05
export const DETECTED_RADIUS_S = 0.1
const TIME_EPS = 1e-12

/**
 * Resolves the finest active beat grid step (in beats) at the current horizontal zoom,
 * honoring `division` when `beatPx / division >= GRID_MIN_DIVISION_PX`, then whole beats
 * (`>= GRID_MIN_BEAT_PX`), and finally strided barlines (`>= GRID_MIN_BAR_PX`).
 */
export const computeActiveGridStepBeats = (
    bpm: number,
    meter: number,
    division: SnapDivision,
    pxPerSecond: number,
): number => {
    const safeBpm = bpm > 0 ? bpm : 120
    const safeMeter = meter > 0 ? meter : 4
    const beatPx = pxPerSecond > 0 ? (60 / safeBpm) * pxPerSecond : 0
    const barPx = beatPx * safeMeter
    if (beatPx >= GRID_MIN_BEAT_PX && barPx >= GRID_MIN_BEAT_PX) {
        const step = beatPx / division >= GRID_MIN_DIVISION_PX ? 1 / division : 1
        return Math.min(step, safeMeter)
    }
    const stride = barPx > 0 ? Math.max(1, Math.ceil(GRID_MIN_BAR_PX / barPx)) : 1
    return Number.isSafeInteger(stride) ? stride * safeMeter : 1
}

export type GridPoint = {
    readonly timeS: number
    readonly beat: number
    readonly stepBeats: number
}

export const nearestGridOffset = (offset: number, meter: number, step = Math.min(1, meter)) => {
    if (step >= meter || Number.isInteger(meter)) return Math.round(offset / step) * step
    // A fractional bar can end before the next full step. Its end is a snap point too.
    const start = Math.floor(offset / meter) * meter
    const end = start + meter
    const inBar = start + Math.round((offset - start) / step) * step
    return end - offset <= Math.abs(inBar - offset) ? end : inBar
}

// Dragging a section marker extends the preceding grid past its original end.
export const findNearestGridPoint = (
    draft: TimingDraft,
    gridSectionIndex: number | undefined,
    timeS: number,
    division: SnapDivision,
    pxPerSecond: number | undefined,
    anchorTimes: readonly number[] = getAnchorTimesS(draft),
): GridPoint => {
    const safeIdx = gridSectionIndex ?? findSectionIndexAtAudioS(draft, timeS, anchorTimes)
    const sec = draft.anchors[safeIdx]
    if (!sec || !(sec.bpm > 0)) {
        return { timeS, beat: 0, stepBeats: 1 }
    }
    const tSec = anchorTimes[safeIdx] ?? draft.offset
    // The playhead can land between visible lines at any zoom.
    const stepBeats =
        pxPerSecond === undefined
            ? Math.min(1 / division, sec.meter)
            : computeActiveGridStepBeats(sec.bpm, sec.meter, division, pxPerSecond)
    const rawOffsetBeats = ((timeS - tSec) * sec.bpm) / 60
    const snappedOffsetBeats = nearestGridOffset(rawOffsetBeats, sec.meter, stepBeats)
    const beat = Number((sec.beat + snappedOffsetBeats).toFixed(9))
    const gridTimeS = tSec + (snappedOffsetBeats * 60) / sec.bpm
    const next = draft.anchors[safeIdx + 1]
    const endS = anchorTimes[safeIdx + 1]
    if (
        gridSectionIndex === undefined &&
        next &&
        endS !== undefined &&
        endS - timeS <= Math.abs(gridTimeS - timeS)
    ) {
        return { timeS: endS, beat: next.beat, stepBeats }
    }
    return { timeS: gridTimeS, beat, stepBeats }
}

export const nearestIndex = (
    times: ArrayLike<number>,
    target: number,
    tolerance: number,
): number | undefined => {
    const after = searchSorted(times, target)
    const earlier = target - (times[after - 1] ?? -Infinity)
    const later = (times[after] ?? Infinity) - target
    if (Math.min(earlier, later) > tolerance) return undefined
    return earlier < later ? after - 1 : after
}

type PointerTime = {
    readonly timeS: number
    readonly beatPeakTimes?: ArrayLike<number>
    readonly drag?: {
        readonly pointerType: 'mouse' | 'touch' | 'pen'
        readonly pxPerSecond: number
        readonly startTimeS?: number
    }
}

type SnapInput = PointerTime & {
    readonly config: SnapConfig
    readonly bypass?: boolean
}

// A drag has one fixed set of targets. Starting off the grid and dragging
// right must never pull the marker left, even on the first move.
const inReach = ({ timeS, drag }: PointerTime, targetS: number, radiusS: number) => {
    if (drag) {
        const start = drag.startTimeS
        if (start !== undefined && Math.abs(targetS - start) > TIME_EPS)
            radiusS = Math.min(radiusS, Math.abs(timeS - start))
        const pixels = drag.pointerType === 'mouse' ? 5 : 8
        radiusS = Math.min(radiusS, pixels / drag.pxPerSecond)
    }
    return Math.abs(targetS - timeS) <= radiusS + TIME_EPS
}

const findDetectedBeat = (input: PointerTime): number | undefined => {
    const { timeS, beatPeakTimes: peaks } = input
    if (!peaks?.length) return undefined
    const i = nearestIndex(peaks, timeS, DETECTED_RADIUS_S + TIME_EPS)
    const target = i === undefined ? undefined : peaks[i]
    return target !== undefined && inReach(input, target, DETECTED_RADIUS_S) ? target : undefined
}

// An offset or barline drag moves the grid itself.
export const snapForTimeEdit = (input: SnapInput): number => {
    if (input.bypass || !input.config.enabled || input.config.target !== 'detected')
        return input.timeS
    return findDetectedBeat(input) ?? input.timeS
}

export const snapForBeatEdit = (
    input: SnapInput & {
        readonly draft: TimingDraft
        readonly gridSectionIndex?: number
        /** The user picked a chart barline. Keep its exact beat unless a detected beat wins. */
        readonly barlineBeat?: number
    },
): { beat: number; timeS: number } => {
    const { draft, config, gridSectionIndex, drag } = input
    const timeS = snapForTimeEdit(input)
    if (input.barlineBeat !== undefined && timeS === input.timeS)
        return { beat: input.barlineBeat, timeS }

    const times = getAnchorTimesS(draft)
    if (config.enabled && !input.bypass && config.target !== 'detected') {
        const grid = findNearestGridPoint(
            draft,
            gridSectionIndex,
            input.timeS,
            config.target,
            drag?.pxPerSecond,
            times,
        )
        if (inReach(input, grid.timeS, BEAT_MATCH_WINDOW_S)) return grid
    }

    const section = gridSectionIndex === undefined ? undefined : draft.anchors[gridSectionIndex]
    const start = gridSectionIndex === undefined ? undefined : times[gridSectionIndex]
    const beat =
        section && start !== undefined
            ? section.beat + ((timeS - start) * section.bpm) / 60
            : draftAudioSToBeat(draft, timeS, times)
    return { beat, timeS }
}
