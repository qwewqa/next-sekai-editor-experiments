import { maxBeat } from '../../../chart/limits'
import { orderEvents } from '../../../local/records/extract'
import type { State } from '../../../state'
import { beatToTime, timeToBeat, type BpmIntegral } from '../../../state/integrals/bpms'
import { floorGridBeat, isBeatOnGrid, snapBeat, toBeatGrid } from '../../../state/integrals/grid'
import type { EditableEntity } from '../../../state/operations/editable'
import { alignFraction, nearlyEqual } from '../../../utils/math'
import type { TimingDraft } from '../types'
import { draftBeatToAudioS, draftToBpmIntegrals } from './math'

type TimedEntity = Exclude<EditableEntity, { type: 'bpm' }>

/** Everything placed together shares one audio time. Only Quantize changes it. */
type TimingPosition = {
    readonly objects: readonly TimedEntity[]
    readonly originalBeat: number
    /** Exact beat when the dialog opened or at the last Quantize. */
    readonly beat: number
    readonly timeS: number
}

export type TimingPositions = readonly TimingPosition[]

export const readTimingPositions = (state: State): TimingPositions => {
    const groups = new Map<number, TimedEntity[]>()
    const collect = (object: TimedEntity) => {
        const group = groups.get(object.beat)
        if (group) group.push(object)
        else groups.set(object.beat, [object])
    }
    for (const slide of state.store.slides.note.values()) for (const note of slide) collect(note)
    // Same-beat events play in chain order. Bucket order can differ.
    for (const kind of [
        'timeScales',
        'cameraEvents',
        'stageMaskEvents',
        'stagePivotEvents',
        'stageStyleEvents',
        'stageTransformEvents',
    ] as const)
        for (const { entity } of orderEvents(state.store, kind)) collect(entity)

    return [...groups]
        .sort(([a], [b]) => a - b)
        .map(([beat, objects]) => ({
            objects,
            originalBeat: beat,
            beat,
            timeS: beatToTime(state.bpms, beat) + state.bgm.offset,
        }))
}

export const summarizePositions = (positions: TimingPositions) => {
    const notes = new Set<number>()
    let firstS = Infinity
    let lastS = -Infinity
    for (const { objects, timeS } of positions) {
        if (objects.some((object) => object.type === 'note')) notes.add(timeS)
        firstS = Math.min(firstS, timeS)
        lastS = Math.max(lastS, timeS)
    }
    return { firstS, lastS, noteTimesS: [...notes].sort((a, b) => a - b) }
}

export const timingRangeError = (
    { firstS, lastS }: ReturnType<typeof summarizePositions>,
    draft: TimingDraft,
) => {
    // Two ways of reaching the same endpoint can differ by a rounding error.
    if (firstS < draft.offset - 1e-9) return 'beforeStart'
    if (lastS > draftBeatToAudioS(draft, maxBeat) + 1e-9) return 'pastEnd'
}

// Keep exact grid fractions when the beat still falls at the same time.
export const beatAtPosition = (
    { beat, timeS }: TimingPosition,
    bpms: BpmIntegral[],
    offset: number,
) =>
    nearlyEqual(beatToTime(bpms, beat) + offset, timeS, 1e-12)
        ? beat
        : Math.min(maxBeat, alignFraction(timeToBeat(bpms, Math.max(0, timeS - offset))))

export type QuantizeResult = { positions: TimingPositions; count: number }

export const quantize = (
    positions: TimingPositions,
    originalBpms: BpmIntegral[],
    draft: TimingDraft,
    {
        division,
        section,
        includeOffGrid,
    }: { division: number; section?: number; includeOffGrid?: boolean },
): QuantizeResult => {
    const originalGrid = toBeatGrid(originalBpms)
    const bpms = draftToBpmIntegrals(draft)
    const grid = toBeatGrid(bpms)
    const start = section === undefined ? 0 : (bpms[section]?.x ?? 0)
    const end = section === undefined ? Infinity : (bpms[section + 1]?.x ?? Infinity)
    let count = 0
    const next = positions.map((position) => {
        const beat = beatAtPosition(position, bpms, draft.offset)
        if (beat < start - 1e-9 || beat >= end - 1e-9) return position
        if (!includeOffGrid && !isBeatOnGrid(originalGrid, position.originalBeat, division))
            return position
        let target = snapBeat(grid, beat, division)
        if (target > maxBeat) target = floorGridBeat(grid, maxBeat, division)
        if (nearlyEqual(target, beat, 1e-11)) return position
        count += position.objects.length
        return { ...position, beat: target, timeS: beatToTime(bpms, target) + draft.offset }
    })
    return { positions: count ? next : positions, count }
}
