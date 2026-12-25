import { maxBeat } from '../../../chart/limits'
import type { State } from '../../../state'
import { SNAP_STEPS } from '../../../tempoDetect/reader/fit'
import { roundHalfUp } from '../../../tempoDetect/reader/primitives'
import type {
    TimingAnchor,
    TimingDraft,
    TimingEditResult,
    TimingHistorySnapshot,
    TimingRoundingMode,
} from '../types'
import {
    draftAudioSToBeat,
    draftBeatToAudioS,
    findSectionIndexAtBeat,
    getAnchorTimesS,
    isTimingDraftEqual,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    normalizeOffset,
} from './math'

const BEAT_EPS = 1e-9
const TIME_EPS = 1e-12
const DEFAULT_HISTORY_LIMIT = 100

export const MIN_SECTION_BEAT_GAP = 1 / 48
export const MIN_SECTION_TIME_GAP_S = 0.001
export const CLEAN_BPM_ROUND_TOL_S = 0.002
export const WHOLE_BEAT_SNAP_DRAG_TOL_S = 0.002
export const WHOLE_BEAT_SNAP_MODEL_TOL_S = 0.01

const ROUND_BPM_STEPS: readonly number[] = [...SNAP_STEPS, 0.001]

let nextAnchorSeq = 1

export const createTimingAnchorId = (): string => `anchor-u${nextAnchorSeq++}`

const clamp = (value: number, min: number, max: number): number =>
    Math.min(max, Math.max(min, value))

export type TimeBounds = {
    readonly minTimeS: number
    readonly maxTimeS: number
}

/**
 * Picks the coarsest clean BPM step (`1`, `0.5`, `0.25`, `0.1`, `0.01`, `0.001`) whose
 * duration over `beats` stays within `tolS` of `spanS`, falling back to `exact`.
 */
export const roundStretchedBpm = (
    exact: number,
    beats: number,
    spanS: number,
    tolS = CLEAN_BPM_ROUND_TOL_S,
): number => {
    if (!Number.isFinite(exact) || !(beats > 0) || !(spanS > 0)) return exact
    for (const step of ROUND_BPM_STEPS) {
        const bpm = Number((roundHalfUp(exact / step) * step).toFixed(3))
        if (!isValidTimingBpm(bpm)) continue
        if (Math.abs((beats * 60) / bpm - spanS) <= tolS + TIME_EPS) return bpm
    }
    return exact
}

/**
 * Valid audio-time bounds for dragging section `index` from a gesture-start snapshot `baseDraft`,
 * respecting `[1, 10000]` BPM limits, minimum 1 ms section separation, and `lockLaterSections`.
 * Returns `null` when unconstrained (section 0 with `lockLaterSections = false` or single section).
 */
export const getSectionTimeBounds = (
    baseDraft: TimingDraft,
    index: number,
    lockLaterSections: boolean,
): TimeBounds | null => {
    const anchors = baseDraft.anchors
    const cur = anchors[index]
    if (!cur) return null
    const times = getAnchorTimesS(baseDraft)
    const tStart = times[index] ?? baseDraft.offset

    if (index === 0) {
        const next = anchors[1]
        const tNext = times[1]
        if (!lockLaterSections || !next || tNext === undefined) return null
        const dBeatNext = next.beat - cur.beat
        let minTimeS = tNext - (60 * dBeatNext) / MIN_TIMING_BPM
        let maxTimeS = Math.min(
            tNext - MIN_SECTION_TIME_GAP_S,
            tNext - (60 * dBeatNext) / MAX_TIMING_BPM,
        )
        if (minTimeS > maxTimeS) {
            minTimeS = tStart
            maxTimeS = tStart
        } else {
            minTimeS = Math.min(minTimeS, tStart)
            maxTimeS = Math.max(maxTimeS, tStart)
        }
        return { minTimeS, maxTimeS }
    }

    const prev = anchors[index - 1]
    const tPrev = times[index - 1]
    if (!prev || tPrev === undefined) return null
    const dBeatPrev = cur.beat - prev.beat

    let minTimeS = Math.max(
        tPrev + MIN_SECTION_TIME_GAP_S,
        tPrev + (60 * dBeatPrev) / MAX_TIMING_BPM,
    )
    let maxTimeS = tPrev + (60 * dBeatPrev) / MIN_TIMING_BPM

    const next = anchors[index + 1]
    const tNext = times[index + 1]
    if (lockLaterSections && next && tNext !== undefined) {
        const dBeatNext = next.beat - cur.beat
        const minFromNext = tNext - (60 * dBeatNext) / MIN_TIMING_BPM
        const maxFromNext = Math.min(
            tNext - MIN_SECTION_TIME_GAP_S,
            tNext - (60 * dBeatNext) / MAX_TIMING_BPM,
        )
        minTimeS = Math.max(minTimeS, minFromNext)
        maxTimeS = Math.min(maxTimeS, maxFromNext)
    }

    if (minTimeS > maxTimeS) {
        minTimeS = tStart
        maxTimeS = tStart
    } else {
        minTimeS = Math.min(minTimeS, tStart)
        maxTimeS = Math.max(maxTimeS, tStart)
    }

    return { minTimeS, maxTimeS }
}

/**
 * Valid audio-time bounds for dragging an interior barline `beat` in `sectionIndex`
 * from gesture-start snapshot `baseDraft`, solving `bpm` without inserting a new section.
 */
export const getBarlineTimeBounds = (
    baseDraft: TimingDraft,
    sectionIndex: number,
    beat: number,
    lockLaterSections: boolean,
): TimeBounds | null => {
    const anchors = baseDraft.anchors
    const sec = anchors[sectionIndex]
    if (!sec || !Number.isFinite(beat) || beat <= sec.beat + BEAT_EPS || beat > maxBeat) {
        return null
    }
    const next = anchors[sectionIndex + 1]
    if (next && beat >= next.beat - BEAT_EPS) return null

    const times = getAnchorTimesS(baseDraft)
    const tSec = times[sectionIndex] ?? baseDraft.offset
    const tBeatStart = tSec + ((beat - sec.beat) * 60) / sec.bpm
    const dBeat = beat - sec.beat

    let minTimeS = Math.max(tSec + MIN_SECTION_TIME_GAP_S, tSec + (60 * dBeat) / MAX_TIMING_BPM)
    let maxTimeS = tSec + (60 * dBeat) / MIN_TIMING_BPM

    if (lockLaterSections && next) {
        const tNext = times[sectionIndex + 1]
        const last = anchors[anchors.length - 1]
        if (tNext !== undefined && last) {
            const spanS = tNext - tSec
            if (spanS > 0) {
                const maxAllowedNextBeat = Math.min(maxBeat, next.beat + (maxBeat - last.beat))
                const maxBpmFromMaxBeat = (60 * (maxAllowedNextBeat - sec.beat)) / spanS
                const minBpmFromGap = (60 * MIN_SECTION_BEAT_GAP) / spanS
                const effMaxBpm = Math.min(MAX_TIMING_BPM, maxBpmFromMaxBeat)
                const effMinBpm = Math.max(MIN_TIMING_BPM, minBpmFromGap)
                if (effMaxBpm > 0) {
                    minTimeS = Math.max(minTimeS, tSec + (60 * dBeat) / effMaxBpm)
                }
                if (effMinBpm > 0) {
                    maxTimeS = Math.min(maxTimeS, tSec + (60 * dBeat) / effMinBpm)
                }
            }
        }
    }

    if (minTimeS > maxTimeS) {
        minTimeS = tBeatStart
        maxTimeS = tBeatStart
    } else {
        minTimeS = Math.min(minTimeS, tBeatStart)
        maxTimeS = Math.max(maxTimeS, tBeatStart)
    }
    return { minTimeS, maxTimeS }
}

/**
 * Edits section `index`'s audio start time while keeping every section's beat fixed.
 * - Section 0: updates offset; when `lockLaterSections` is on, re-solves section 0 BPM to hold `t_1`.
 * - Section `i > 0`: re-solves `bpm_{i-1}` (with optional clean rounding); when `lockLaterSections` is on
 *   and section `i` is interior, re-solves `bpm_i` to hold `t_{i+1}`.
 */
export const setTime = (
    draft: TimingDraft,
    index: number,
    timeS: number,
    lockLaterSections: boolean,
    rounding: TimingRoundingMode = 'exact',
): TimingEditResult => {
    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur || !Number.isFinite(timeS)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const times = getAnchorTimesS(draft)
    const curTime = times[index] ?? draft.offset
    const laterCount = Math.max(0, anchors.length - 1 - index)

    if (index === 0) {
        const next = anchors[1]
        const tNext = times[1]
        if (!lockLaterSections || !next || tNext === undefined) {
            const nextOffset = normalizeOffset(timeS)
            return {
                ok: true,
                draft: { offset: nextOffset, anchors },
                selectedId: cur.id,
                later: {
                    count: laterCount,
                    deltaS: laterCount > 0 ? nextOffset - curTime : 0,
                    deltaBeats: 0,
                },
            }
        }

        const dt = tNext - timeS
        if (dt < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
            return { ok: false, reason: 'nextSection' }
        }
        const dBeat = next.beat - cur.beat
        const exactBpm = (60 * dBeat) / dt
        if (!isValidTimingBpm(exactBpm)) {
            return { ok: false, reason: 'bpmRange' }
        }
        const resolvedBpm = rounding === 'clean' ? roundStretchedBpm(exactBpm, dBeat, dt) : exactBpm
        const resolvedOffset =
            rounding === 'clean'
                ? normalizeOffset(tNext - (60 * dBeat) / resolvedBpm)
                : normalizeOffset(timeS)
        if (tNext - resolvedOffset < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
            return { ok: false, reason: 'nextSection' }
        }

        const nextAnchors = anchors.slice()
        nextAnchors[0] = { ...cur, bpm: resolvedBpm }
        return {
            ok: true,
            draft: { offset: resolvedOffset, anchors: nextAnchors },
            selectedId: cur.id,
            later: { count: laterCount, deltaS: 0, deltaBeats: 0 },
        }
    }

    const prev = anchors[index - 1]
    const tPrev = times[index - 1]
    if (!prev || tPrev === undefined) {
        return { ok: false, reason: 'previousSection' }
    }

    const dtPrev = timeS - tPrev
    if (dtPrev < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'previousSection' }
    }

    const dBeatPrev = cur.beat - prev.beat
    const exactPrevBpm = (60 * dBeatPrev) / dtPrev
    if (!isValidTimingBpm(exactPrevBpm)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const prevBpm =
        rounding === 'clean' ? roundStretchedBpm(exactPrevBpm, dBeatPrev, dtPrev) : exactPrevBpm
    const resolvedTime = rounding === 'clean' ? tPrev + (60 * dBeatPrev) / prevBpm : timeS

    const nextAnchors = anchors.slice()
    nextAnchors[index - 1] = { ...prev, bpm: prevBpm }

    const next = anchors[index + 1]
    const tNext = times[index + 1]
    if (lockLaterSections && next && tNext !== undefined) {
        const dtNext = tNext - resolvedTime
        if (dtNext < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
            return { ok: false, reason: 'nextSection' }
        }
        const curBpm = (60 * (next.beat - cur.beat)) / dtNext
        if (!isValidTimingBpm(curBpm)) {
            return { ok: false, reason: 'bpmRange' }
        }
        nextAnchors[index] = { ...cur, bpm: curBpm }
        return {
            ok: true,
            draft: { offset: draft.offset, anchors: nextAnchors },
            selectedId: cur.id,
            later: { count: laterCount, deltaS: 0, deltaBeats: 0 },
        }
    }

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: cur.id,
        later: {
            count: laterCount,
            deltaS: laterCount > 0 ? resolvedTime - curTime : 0,
            deltaBeats: 0,
        },
    }
}

/**
 * Exact millisecond nudge on section `index` (always unrounded).
 */
export const nudgeSectionByMs = (
    draft: TimingDraft,
    index: number,
    deltaMs: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const cur = draft.anchors[index]
    if (!cur || !Number.isFinite(deltaMs)) {
        return { ok: false, reason: 'bpmRange' }
    }
    if (deltaMs === 0) {
        return {
            ok: true,
            draft,
            selectedId: cur.id,
            later: {
                count: Math.max(0, draft.anchors.length - 1 - index),
                deltaS: 0,
                deltaBeats: 0,
            },
        }
    }
    if (index === 0) {
        const nextMs = Number((draft.offset * 1000 + deltaMs).toPrecision(15))
        const targetS = Number((nextMs / 1000).toPrecision(15))
        return setTime(draft, 0, targetS, lockLaterSections, 'exact')
    }
    const times = getAnchorTimesS(draft)
    const curTime = times[index]
    if (curTime === undefined) return { ok: false, reason: 'previousSection' }
    return setTime(draft, index, curTime + deltaMs / 1000, lockLaterSections, 'exact')
}

/**
 * Edits section `index`'s beat while keeping every section's BPM unchanged.
 * - `lockLaterSections = false`: later sections keep their beats and their audio times shift.
 * - `lockLaterSections = true`: later sections keep their audio times and their beats shift together.
 */
export const setBeat = (
    draft: TimingDraft,
    index: number,
    beat: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    if (index === 0) return { ok: false, reason: 'firstSection' }
    const anchors = draft.anchors
    const cur = anchors[index]
    const prev = anchors[index - 1]
    if (!cur || !prev) return { ok: false, reason: 'previousSection' }
    if (!Number.isFinite(beat) || beat < 0 || beat > maxBeat) {
        return { ok: false, reason: 'beatRange' }
    }
    if (beat < prev.beat + MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'previousSection' }
    }

    const times = getAnchorTimesS(draft)
    const tPrev = times[index - 1] ?? draft.offset
    const tCur = times[index] ?? tPrev
    const deltaS = (60 * (beat - cur.beat)) / prev.bpm
    const newTi = tCur + deltaS

    if (newTi - tPrev < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'previousSection' }
    }

    const next = anchors[index + 1]
    const laterCount = Math.max(0, anchors.length - 1 - index)

    if (!lockLaterSections || !next) {
        if (next) {
            if (next.beat - beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
                return { ok: false, reason: 'nextSection' }
            }
            const nextSpanS = (60 * (next.beat - beat)) / cur.bpm
            if (nextSpanS < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
                return { ok: false, reason: 'nextSection' }
            }
        }

        const nextAnchors = anchors.slice()
        nextAnchors[index] = { ...cur, beat }
        const laterDeltaS = next ? deltaS * (1 - prev.bpm / cur.bpm) : 0
        return {
            ok: true,
            draft: { offset: draft.offset, anchors: nextAnchors },
            selectedId: cur.id,
            later: { count: laterCount, deltaS: laterDeltaS, deltaBeats: 0 },
        }
    }

    const tNext = times[index + 1]
    if (tNext === undefined || tNext - newTi < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'nextSection' }
    }

    const deltaBeats = (deltaS * (prev.bpm - cur.bpm)) / 60
    const nextNewBeat = next.beat + deltaBeats
    if (nextNewBeat - beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }
    const last = anchors[anchors.length - 1]
    if (last && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors = anchors.map((anchor, j) => {
        if (j === index) return { ...anchor, beat }
        if (j > index) return { ...anchor, beat: anchor.beat + deltaBeats }
        return anchor
    })

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: cur.id,
        later: { count: laterCount, deltaS: 0, deltaBeats },
    }
}

export type SetBpmOptions = {
    /**
     * When `lockLaterSections` is true and the next section lands within this tolerance
     * (in seconds) of a whole beat, snaps the next section to that whole beat and re-solves BPM.
     */
    readonly snapWholeBeatTolS?: number
}

/**
 * Edits section `index`'s BPM while keeping its start time and start beat fixed.
 * - `lockLaterSections = false`: later sections keep their beats and their audio times follow.
 * - `lockLaterSections = true`: later sections keep their audio times and their beats shift.
 */
export const setBpm = (
    draft: TimingDraft,
    index: number,
    bpm: number,
    lockLaterSections: boolean,
    options?: SetBpmOptions,
): TimingEditResult => {
    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur || !isValidTimingBpm(bpm)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const next = anchors[index + 1]
    const laterCount = Math.max(0, anchors.length - 1 - index)

    if (!lockLaterSections || !next) {
        const nextAnchors = anchors.slice()
        nextAnchors[index] = { ...cur, bpm }
        const laterDeltaS = next ? (next.beat - cur.beat) * (60 / bpm - 60 / cur.bpm) : 0
        return {
            ok: true,
            draft: { offset: draft.offset, anchors: nextAnchors },
            selectedId: cur.id,
            later: { count: laterCount, deltaS: laterDeltaS, deltaBeats: 0 },
        }
    }

    const times = getAnchorTimesS(draft)
    const tCur = times[index] ?? draft.offset
    const tNext = times[index + 1]
    if (tNext === undefined || tNext <= tCur) {
        return { ok: false, reason: 'nextSection' }
    }

    const spanS = tNext - tCur
    let resolvedBpm = bpm
    let deltaBeats = (spanS * (bpm - cur.bpm)) / 60

    const snapTolS = options?.snapWholeBeatTolS
    if (snapTolS !== undefined && snapTolS > 0) {
        const rawNextBeat = cur.beat + (spanS * bpm) / 60
        const nearestWhole = Math.round(rawNextBeat)
        if (nearestWhole >= cur.beat + MIN_SECTION_BEAT_GAP - BEAT_EPS && nearestWhole <= maxBeat) {
            const errS = Math.abs(rawNextBeat - nearestWhole) * (60 / bpm)
            if (errS <= snapTolS + TIME_EPS) {
                const candidateBpm = (60 * (nearestWhole - cur.beat)) / spanS
                if (isValidTimingBpm(candidateBpm)) {
                    resolvedBpm = candidateBpm
                    deltaBeats = nearestWhole - next.beat
                }
            }
        }
    }

    if (next.beat + deltaBeats - cur.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }
    const last = anchors[anchors.length - 1]
    if (last && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors = anchors.map((anchor, j) => {
        if (j === index) return { ...anchor, bpm: resolvedBpm }
        if (j > index) return { ...anchor, beat: anchor.beat + deltaBeats }
        return anchor
    })

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: cur.id,
        later: { count: laterCount, deltaS: 0, deltaBeats },
    }
}

/**
 * Solves `sectionIndex`'s BPM so interior barline `beat` lands at `targetTimeS`,
 * without ever inserting a new section. Applies clean BPM rounding when `rounding === 'clean'`.
 */
export const dragBarline = (
    draft: TimingDraft,
    sectionIndex: number,
    beat: number,
    targetTimeS: number,
    lockLaterSections: boolean,
    rounding: TimingRoundingMode = 'clean',
): TimingEditResult => {
    const anchors = draft.anchors
    const sec = anchors[sectionIndex]
    if (!sec || !Number.isFinite(beat) || !Number.isFinite(targetTimeS)) {
        return { ok: false, reason: 'bpmRange' }
    }
    if (beat <= sec.beat + BEAT_EPS || beat > maxBeat) {
        return { ok: false, reason: 'beatRange' }
    }
    const next = anchors[sectionIndex + 1]
    if (next && beat >= next.beat - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }

    const times = getAnchorTimesS(draft)
    const tSec = times[sectionIndex] ?? draft.offset
    const dt = targetTimeS - tSec
    if (dt < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'previousSection' }
    }

    const dBeat = beat - sec.beat
    const exactBpm = (60 * dBeat) / dt
    if (!isValidTimingBpm(exactBpm)) {
        return { ok: false, reason: 'bpmRange' }
    }

    let finalBpm = rounding === 'clean' ? roundStretchedBpm(exactBpm, dBeat, dt) : exactBpm

    if (lockLaterSections && next && rounding === 'clean') {
        const tNext = times[sectionIndex + 1]
        if (tNext !== undefined && tNext > tSec) {
            const spanS = tNext - tSec
            const rawNextBeat = sec.beat + (spanS * finalBpm) / 60
            const nearestWhole = Math.round(rawNextBeat)
            if (
                nearestWhole >= sec.beat + MIN_SECTION_BEAT_GAP - BEAT_EPS &&
                nearestWhole <= maxBeat
            ) {
                const wholeBpm = (60 * (nearestWhole - sec.beat)) / spanS
                if (isValidTimingBpm(wholeBpm)) {
                    const barlineTimeAtWhole = tSec + (dBeat * 60) / wholeBpm
                    if (
                        Math.abs(barlineTimeAtWhole - targetTimeS) <=
                        WHOLE_BEAT_SNAP_DRAG_TOL_S + TIME_EPS
                    ) {
                        finalBpm = wholeBpm
                    }
                }
            }
        }
    }

    return setBpm(draft, sectionIndex, finalBpm, lockLaterSections)
}

/**
 * Shifts section `sectionIndex`'s start time by the gap from its nearest barline to `timeS`.
 */
export const alignBar = (
    draft: TimingDraft,
    sectionIndex: number,
    timeS: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const sec = draft.anchors[sectionIndex]
    if (!sec || !Number.isFinite(timeS)) {
        return { ok: false, reason: 'bpmRange' }
    }
    const times = getAnchorTimesS(draft)
    const tSec = times[sectionIndex] ?? draft.offset
    const barDur = (sec.meter * 60) / sec.bpm
    if (!(barDur > 0)) return { ok: false, reason: 'bpmRange' }

    const k = Math.round((timeS - tSec) / barDur)
    const nearestBarT = tSec + k * barDur
    const gap = timeS - nearestBarT
    return setTime(draft, sectionIndex, tSec + gap, lockLaterSections, 'exact')
}

/** Sets typed meter on section `index` (never changes any audio timestamp). */
export const setMeter = (draft: TimingDraft, index: number, meter: number): TimingEditResult => {
    const cur = draft.anchors[index]
    if (!cur || !isValidTimingMeter(meter)) {
        return { ok: false, reason: 'beatRange' }
    }
    const nextAnchors = draft.anchors.slice()
    nextAnchors[index] = { ...cur, meter }
    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: cur.id,
        later: { count: 0, deltaS: 0, deltaBeats: 0 },
    }
}

/**
 * Inserts a new section at `beat` copying the enclosing section's BPM and meter.
 * Enforces minimum beat (1/48 beat) and time (1 ms) separation from neighbors.
 */
export const addSection = (draft: TimingDraft, beat: number): TimingEditResult => {
    if (!Number.isFinite(beat) || beat <= 0 || beat > maxBeat) {
        return { ok: false, reason: 'beatRange' }
    }

    const anchors = draft.anchors
    for (const anchor of anchors) {
        if (Math.abs(anchor.beat - beat) < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
            return { ok: false, reason: 'sameBeat' }
        }
    }

    const insertAfter = findSectionIndexAtBeat(draft, beat)
    const prev = anchors[insertAfter]
    if (!prev || beat <= prev.beat + BEAT_EPS) {
        return { ok: false, reason: 'previousSection' }
    }
    const next = anchors[insertAfter + 1]
    if (next && beat >= next.beat - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }

    const times = getAnchorTimesS(draft)
    const newTimeS = draftBeatToAudioS(draft, beat, times)
    const tPrev = times[insertAfter] ?? draft.offset
    if (newTimeS - tPrev < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'previousSection' }
    }
    const tNext = times[insertAfter + 1]
    if (tNext !== undefined && tNext - newTimeS < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'nextSection' }
    }

    const newId = createTimingAnchorId()
    const nextAnchors = anchors.slice()
    nextAnchors.splice(insertAfter + 1, 0, {
        id: newId,
        beat,
        bpm: prev.bpm,
        meter: prev.meter,
    })

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: newId,
        later: { count: 0, deltaS: 0, deltaBeats: 0 },
    }
}

/**
 * Starts a fresh bar at `beat` without shifting any existing note's audio time:
 * - Already on a barline: returns `sameBeat`.
 * - Section 0 on a chart without notes: shifts offset by the shortest phase delta and adjusts later beats.
 * - Interior pickup section matching prior BPM and meter within its first bar: moves that section cleanly.
 * - Otherwise inserts a section copying the enclosing BPM and meter.
 */
export const startBar = (draft: TimingDraft, beat: number, hasNotes: boolean): TimingEditResult => {
    if (!Number.isFinite(beat) || beat < 0 || beat > maxBeat) {
        return { ok: false, reason: 'beatRange' }
    }

    const anchors = draft.anchors
    const sectionIndex = findSectionIndexAtBeat(draft, beat)
    const sec = anchors[sectionIndex]
    if (!sec) return { ok: false, reason: 'beatRange' }

    const rel = beat - sec.beat
    const rem = ((rel % sec.meter) + sec.meter) % sec.meter
    if (rem <= BEAT_EPS || sec.meter - rem <= BEAT_EPS) {
        return { ok: false, reason: 'sameBeat' }
    }

    if (sectionIndex === 0 && !hasNotes) {
        const k = rem > sec.meter / 2 ? rem - sec.meter : rem
        const firstLater = anchors[1]
        const last = anchors[anchors.length - 1]
        const canShiftLater =
            !firstLater ||
            (firstLater.beat - k >= MIN_SECTION_BEAT_GAP - BEAT_EPS &&
                (last?.beat ?? 0) - k <= maxBeat + BEAT_EPS)

        if (canShiftLater) {
            const nextOffset = normalizeOffset(draft.offset + (60 * k) / sec.bpm)
            const nextAnchors = anchors.map((anchor, j) =>
                j === 0 ? anchor : { ...anchor, beat: anchor.beat - k },
            )
            return {
                ok: true,
                draft: { offset: nextOffset, anchors: nextAnchors },
                selectedId: sec.id,
                later: {
                    count: Math.max(0, anchors.length - 1),
                    deltaS: 0,
                    deltaBeats: anchors.length > 1 ? -k : 0,
                },
            }
        }
    }

    if (sectionIndex > 0) {
        const prev = anchors[sectionIndex - 1]
        if (
            prev &&
            Math.abs(sec.bpm - prev.bpm) <= BEAT_EPS &&
            Math.abs(sec.meter - prev.meter) <= BEAT_EPS &&
            rel < sec.meter - BEAT_EPS
        ) {
            return setBeat(draft, sectionIndex, beat, false)
        }
    }

    return addSection(draft, beat)
}

/**
 * Deletes section `index > 0` while preserving `bpm_{index - 1}` cleanly.
 * - `lockLaterSections = false`: later sections keep their beats and their times shift.
 * - `lockLaterSections = true`: later sections keep their audio times and their beats shift.
 */
export const deleteSection = (
    draft: TimingDraft,
    index: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const anchors = draft.anchors
    if (index <= 0 || index >= anchors.length) {
        return { ok: false, reason: 'firstSection' }
    }

    const prev = anchors[index - 1]
    const cur = anchors[index]
    if (!prev || !cur) return { ok: false, reason: 'previousSection' }

    const next = anchors[index + 1]
    const laterCount = Math.max(0, anchors.length - 1 - index)

    if (!lockLaterSections || !next) {
        const nextAnchors = anchors.slice()
        nextAnchors.splice(index, 1)
        const laterDeltaS = next ? (next.beat - cur.beat) * (60 / prev.bpm - 60 / cur.bpm) : 0
        return {
            ok: true,
            draft: { offset: draft.offset, anchors: nextAnchors },
            selectedId: prev.id,
            later: { count: laterCount, deltaS: laterDeltaS, deltaBeats: 0 },
        }
    }

    const times = getAnchorTimesS(draft)
    const tCur = times[index] ?? draft.offset
    const tNext = times[index + 1]
    if (tNext === undefined) return { ok: false, reason: 'nextSection' }

    const spanS = tNext - tCur
    const deltaBeats = (spanS * (prev.bpm - cur.bpm)) / 60
    if (next.beat + deltaBeats - prev.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'previousSection' }
    }
    const last = anchors[anchors.length - 1]
    if (last && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors: TimingAnchor[] = []
    for (let j = 0; j < anchors.length; j++) {
        if (j === index) continue
        const anchor = anchors[j]
        if (!anchor) continue
        nextAnchors.push(j > index ? { ...anchor, beat: anchor.beat + deltaBeats } : anchor)
    }

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: prev.id,
        later: { count: laterCount, deltaS: 0, deltaBeats },
    }
}

/**
 * Scales section `index`'s BPM by `0.5` or `2` and shifts later section beats so all
 * downstream audio timestamps stay invariant. Fractional beats are preserved cleanly.
 */
export const scaleSection = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
): TimingEditResult => {
    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur) return { ok: false, reason: 'bpmRange' }

    const nextBpm = cur.bpm * factor
    if (!isValidTimingBpm(nextBpm)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const next = anchors[index + 1]
    const deltaBeats = next ? (factor - 1) * (next.beat - cur.beat) : 0
    if (next && next.beat + deltaBeats - cur.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }
    const last = anchors[anchors.length - 1]
    if (last && index < anchors.length - 1 && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors = anchors.map((anchor, j) => ({
        ...anchor,
        beat: j > index ? anchor.beat + deltaBeats : anchor.beat,
        bpm: j === index ? nextBpm : anchor.bpm,
    }))

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: cur.id,
        later: {
            count: Math.max(0, anchors.length - 1 - index),
            deltaS: 0,
            deltaBeats,
        },
    }
}

/**
 * Scales every section's BPM and beat coordinate by `0.5` or `2`, keeping every
 * section at its exact original audio timestamp.
 */
export const scaleSong = (draft: TimingDraft, factor: 0.5 | 2): TimingEditResult => {
    const anchors = draft.anchors
    const first = anchors[0]
    if (!first) return { ok: false, reason: 'bpmRange' }

    for (let i = 0; i < anchors.length; i++) {
        const anchor = anchors[i]
        if (!anchor) continue
        if (!isValidTimingBpm(anchor.bpm * factor)) {
            return { ok: false, reason: 'bpmRange' }
        }
        const scaledBeat = anchor.beat * factor
        if (scaledBeat < 0 || scaledBeat > maxBeat + BEAT_EPS) {
            return { ok: false, reason: 'beatRange' }
        }
        if (i > 0) {
            const prev = anchors[i - 1]
            if (prev && scaledBeat - prev.beat * factor < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
                return { ok: false, reason: 'beatRange' }
            }
        }
    }

    const nextAnchors = anchors.map((anchor) => ({
        ...anchor,
        beat: anchor.beat * factor,
        bpm: anchor.bpm * factor,
    }))

    return {
        ok: true,
        draft: { offset: draft.offset, anchors: nextAnchors },
        selectedId: first.id,
        later: {
            count: Math.max(0, anchors.length - 1),
            deltaS: 0,
            deltaBeats: 0,
        },
    }
}

// --- Legacy compatibility wrappers retained until UI components migrate ---

export const getFlagDragTimeBounds = (baseDraft: TimingDraft, index: number): TimeBounds | null => {
    if (index <= 0) return null
    return getSectionTimeBounds(baseDraft, index, true)
}

export const moveFlagToAudioS = (
    baseDraft: TimingDraft,
    index: number,
    targetTimeS: number,
): TimingDraft => {
    if (!Number.isFinite(targetTimeS)) return baseDraft
    if (index === 0) {
        return { offset: normalizeOffset(targetTimeS), anchors: baseDraft.anchors }
    }
    const bounds = getFlagDragTimeBounds(baseDraft, index)
    if (!bounds) return baseDraft
    const clampedT = clamp(targetTimeS, bounds.minTimeS, bounds.maxTimeS)
    const res = setTime(baseDraft, index, clampedT, true, 'exact')
    return res.ok ? res.draft : baseDraft
}

export const nudgeFlagByMs = (
    baseDraft: TimingDraft,
    index: number,
    deltaMs: number,
): TimingDraft => {
    const res = nudgeSectionByMs(baseDraft, index, deltaMs, index > 0)
    return res.ok ? res.draft : baseDraft
}

export const getBarlineWarpTimeBounds = (
    baseDraft: TimingDraft,
    sectionIndex: number,
    beat: number,
): TimeBounds | null => getBarlineTimeBounds(baseDraft, sectionIndex, beat, false)

export type BarlineWarpResult = {
    readonly draft: TimingDraft
    readonly insertedAnchorId?: string
}

export const warpBarlineToAudioS = (
    baseDraft: TimingDraft,
    sectionIndex: number,
    beat: number,
    targetTimeS: number,
    insertedAnchorId?: string,
): BarlineWarpResult => {
    void insertedAnchorId
    const bounds = getBarlineTimeBounds(baseDraft, sectionIndex, beat, false)
    if (!bounds) return { draft: baseDraft }
    const clampedT = clamp(targetTimeS, bounds.minTimeS, bounds.maxTimeS)
    const res = dragBarline(baseDraft, sectionIndex, beat, clampedT, false, 'exact')
    return { draft: res.ok ? res.draft : baseDraft }
}

export type SplitResult =
    | { readonly kind: 'inserted'; readonly anchorId: string; readonly draft: TimingDraft }
    | { readonly kind: 'existing'; readonly anchorId: string; readonly draft: TimingDraft }
    | { readonly kind: 'invalid' }

export const splitAtAudioS = (draft: TimingDraft, audioS: number): SplitResult => {
    if (!Number.isFinite(audioS)) return { kind: 'invalid' }
    const rawBeat = draftAudioSToBeat(draft, audioS)
    const targetBeat = Math.round(rawBeat)
    if (targetBeat < 0 || targetBeat > maxBeat) return { kind: 'invalid' }

    const existing = draft.anchors.find((anchor) => Math.abs(anchor.beat - targetBeat) <= BEAT_EPS)
    if (existing) {
        return { kind: 'existing', anchorId: existing.id, draft }
    }

    const res = addSection(draft, targetBeat)
    if (!res.ok) return { kind: 'invalid' }
    return { kind: 'inserted', anchorId: res.selectedId, draft: res.draft }
}

export const canSplitAtAudioS = (draft: TimingDraft, audioS: number): boolean =>
    splitAtAudioS(draft, audioS).kind !== 'invalid'

export const canDeleteFlag = (draft: TimingDraft, index: number): boolean =>
    index > 0 && index < draft.anchors.length

export const deleteFlag = (draft: TimingDraft, index: number): TimingDraft | null => {
    const res = deleteSection(draft, index, false)
    return res.ok ? res.draft : null
}

export const setFlagBpm = (draft: TimingDraft, index: number, bpm: number): TimingDraft | null => {
    const res = setBpm(draft, index, bpm, false)
    return res.ok ? res.draft : null
}

export const setFlagMeter = (
    draft: TimingDraft,
    index: number,
    meter: number,
): TimingDraft | null => {
    const res = setMeter(draft, index, meter)
    return res.ok ? res.draft : null
}

export const shiftSingleFlagPhaseBeats = (
    draft: TimingDraft,
    deltaBeats: number,
): TimingDraft | null => {
    if (draft.anchors.length !== 1 || !Number.isFinite(deltaBeats) || deltaBeats === 0) return null
    const first = draft.anchors[0]
    if (!first) return null
    return {
        offset: normalizeOffset(draft.offset + (deltaBeats * 60) / first.bpm),
        anchors: draft.anchors,
    }
}

export type ScaleEligibility =
    | { readonly allowed: true }
    | {
          readonly allowed: false
          readonly reason: 'has_entities' | 'non_integer_beat' | 'beat_limit' | 'bpm_limit'
      }

export const checkScaleSectionEligibility = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): ScaleEligibility => {
    void state
    const res = scaleSection(draft, index, factor)
    if (res.ok) return { allowed: true }
    return { allowed: false, reason: res.reason === 'bpmRange' ? 'bpm_limit' : 'beat_limit' }
}

export const scaleSectionBpm = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): TimingDraft | null => {
    void state
    const res = scaleSection(draft, index, factor)
    return res.ok ? res.draft : null
}

export const checkScaleWholeSongEligibility = (
    draft: TimingDraft,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): ScaleEligibility => {
    void state
    const res = scaleSong(draft, factor)
    if (res.ok) return { allowed: true }
    return { allowed: false, reason: res.reason === 'bpmRange' ? 'bpm_limit' : 'beat_limit' }
}

export const scaleWholeSongBpm = (
    draft: TimingDraft,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): TimingDraft | null => {
    void state
    const res = scaleSong(draft, factor)
    return res.ok ? res.draft : null
}

const resolveSelectionAfterTransition = (
    from: TimingHistorySnapshot,
    targetDraft: TimingDraft,
    preferredId: string,
): string => {
    if (targetDraft.anchors.some((a) => a.id === preferredId)) return preferredId
    const prevAnchor = from.draft.anchors.find((a) => a.id === from.selectedId)
    if (prevAnchor) {
        let best = targetDraft.anchors[0]
        for (const anchor of targetDraft.anchors) {
            if (anchor.beat <= prevAnchor.beat + BEAT_EPS) best = anchor
            else break
        }
        if (best) return best.id
    }
    return targetDraft.anchors[0]?.id ?? preferredId
}

export type TimingDraftHistory = {
    readonly current: () => TimingHistorySnapshot
    readonly canUndo: () => boolean
    readonly canRedo: () => boolean
    readonly commit: (draft: TimingDraft, selectedId?: string) => boolean
    readonly replaceTop: (draft: TimingDraft, selectedId?: string) => void
    readonly undo: () => TimingHistorySnapshot | null
    readonly redo: () => TimingHistorySnapshot | null
    readonly reset: (draft: TimingDraft, selectedId?: string) => void
    readonly size: () => number
}

/**
 * Draft-local immutable undo/redo stack (capped at `maxEntries`, default 100).
 * Supports gesture-start snapshots via `commit()` and single-step session collapsing via `replaceTop()`.
 */
export const createTimingDraftHistory = (
    initialDraft: TimingDraft,
    initialSelectedId = initialDraft.anchors[0]?.id ?? 'anchor-0',
    maxEntries = DEFAULT_HISTORY_LIMIT,
): TimingDraftHistory => {
    const cap = Math.max(2, Math.trunc(maxEntries))
    let entries: TimingHistorySnapshot[] = [{ draft: initialDraft, selectedId: initialSelectedId }]
    let cursor = 0

    const current = (): TimingHistorySnapshot => {
        const snap = entries[cursor]
        if (!snap) throw new Error('Timing history is empty')
        return snap
    }

    return {
        current,
        canUndo: () => cursor > 0,
        canRedo: () => cursor < entries.length - 1,
        commit(draft: TimingDraft, selectedId?: string): boolean {
            const cur = current()
            if (isTimingDraftEqual(draft, cur.draft)) return false
            const resolvedId = resolveSelectionAfterTransition(
                cur,
                draft,
                selectedId ?? cur.selectedId,
            )
            entries = entries.slice(0, cursor + 1)
            entries.push({ draft, selectedId: resolvedId })
            if (entries.length > cap) {
                entries.shift()
            }
            cursor = entries.length - 1
            return true
        },
        replaceTop(draft: TimingDraft, selectedId?: string): void {
            const cur = current()
            const resolvedId = resolveSelectionAfterTransition(
                cur,
                draft,
                selectedId ?? cur.selectedId,
            )
            entries[cursor] = { draft, selectedId: resolvedId }
        },
        undo(): TimingHistorySnapshot | null {
            if (cursor <= 0) return null
            const from = current()
            cursor--
            const target = current()
            const resolvedId = resolveSelectionAfterTransition(
                from,
                target.draft,
                target.selectedId,
            )
            const snap: TimingHistorySnapshot = { draft: target.draft, selectedId: resolvedId }
            entries[cursor] = snap
            return snap
        },
        redo(): TimingHistorySnapshot | null {
            if (cursor >= entries.length - 1) return null
            const from = current()
            cursor++
            const target = current()
            const resolvedId = resolveSelectionAfterTransition(
                from,
                target.draft,
                target.selectedId,
            )
            const snap: TimingHistorySnapshot = { draft: target.draft, selectedId: resolvedId }
            entries[cursor] = snap
            return snap
        },
        reset(draft: TimingDraft, selectedId?: string): void {
            const resolvedId =
                selectedId && draft.anchors.some((a) => a.id === selectedId)
                    ? selectedId
                    : (draft.anchors[0]?.id ?? 'anchor-0')
            entries = [{ draft, selectedId: resolvedId }]
            cursor = 0
        },
        size: () => entries.length,
    }
}
