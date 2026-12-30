import { maxBeat } from '../../../chart/limits'
import { roundBoundary } from '../../../state/integrals/bpms'
import { addDecimal } from '../../../utils/math'
import {
    SNAP_DIVISIONS,
    type TimingAnchor,
    type TimingDraft,
    type TimingEditResult,
} from '../types'
import {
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
import type { TimingPositions } from './positions'
import { BEAT_MATCH_WINDOW_S } from './snap'

const BEAT_EPS = 1e-9
const TIME_EPS = 1e-12
const DEFAULT_HISTORY_LIMIT = 100

/** Clamps floating-point overshoot in `(maxBeat, maxBeat + BEAT_EPS]` onto `maxBeat`. */
const clampMaxBeat = (beat: number): number =>
    beat > maxBeat && beat <= maxBeat + BEAT_EPS ? maxBeat : beat

// Subtracting timestamps at a drag limit can give 0.9999999999999999 BPM.
const bpmFromSpan = (beats: number, seconds: number) => {
    const bpm = (60 * beats) / seconds
    const limit = Math.min(MAX_TIMING_BPM, Math.max(MIN_TIMING_BPM, bpm))
    return Math.abs((60 * beats) / limit - seconds) <= TIME_EPS ? limit : bpm
}

export const MIN_SECTION_BEAT_GAP = 1 / 48
export const MIN_SECTION_TIME_GAP_S = 0.001

let nextAnchorSeq = 1

export const createTimingAnchorId = (): string => `anchor-u${nextAnchorSeq++}`

export type TimeBounds = {
    readonly minTimeS: number
    readonly maxTimeS: number
}

const edited = (draft: TimingDraft, selectedId: string): TimingEditResult => ({
    ok: true,
    draft,
    selectedId,
})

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
                maxTimeS = Math.min(maxTimeS, tNext - MIN_SECTION_TIME_GAP_S)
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
 * Changing the offset shifts the entire chart. Moving a later section in time
 * adjusts the preceding BPM to keep its beat. With Times, also adjust the
 * selected section's BPM to keep the following start at its original time.
 */
export const setTime = (
    draft: TimingDraft,
    index: number,
    timeS: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur || !Number.isFinite(timeS)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const times = index === 0 ? [] : getAnchorTimesS(draft)
    const curTime = times[index] ?? draft.offset

    if (Math.abs(timeS - curTime) <= TIME_EPS) return edited(draft, cur.id)
    if (index === 0) {
        return edited({ ...draft, offset: normalizeOffset(timeS) }, cur.id)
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

    const prevBpm = bpmFromSpan(cur.beat - prev.beat, dtPrev)
    if (!isValidTimingBpm(prevBpm)) return { ok: false, reason: 'bpmRange' }

    const nextAnchors = anchors.slice()
    nextAnchors[index - 1] = { ...prev, bpm: prevBpm }

    const next = anchors[index + 1]
    const tNext = times[index + 1]
    if (lockLaterSections && next && tNext !== undefined) {
        const dtNext = tNext - timeS
        if (dtNext < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
            return { ok: false, reason: 'nextSection' }
        }
        const curBpm = bpmFromSpan(next.beat - cur.beat, dtNext)
        if (!isValidTimingBpm(curBpm)) {
            return { ok: false, reason: 'bpmRange' }
        }
        nextAnchors[index] = { ...cur, bpm: curBpm }
    }

    return edited({ offset: draft.offset, anchors: nextAnchors }, cur.id)
}

export const nudgeSectionByMs = (
    draft: TimingDraft,
    index: number,
    deltaMs: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const timeS = index === 0 ? draft.offset : getAnchorTimesS(draft)[index]
    if (timeS === undefined) return { ok: false, reason: 'previousSection' }
    return setTime(draft, index, addDecimal(timeS, deltaMs / 1000), lockLaterSections)
}

const minSectionBeats = (bpm: number) =>
    Math.max(MIN_SECTION_BEAT_GAP, (MIN_SECTION_TIME_GAP_S * bpm) / 60)

// Apply the same displacement to each later marker. A sum like 8.2 + (4 - 4.2)
// should land exactly on beat 8.
const shiftLaterBeats = (draft: TimingDraft, index: number, delta: number) => {
    const anchors = draft.anchors.slice()
    if (delta !== 0) {
        for (let i = index + 1; i < anchors.length; i++) {
            const anchor = anchors[i]
            if (anchor)
                anchors[i] = { ...anchor, beat: roundBoundary(clampMaxBeat(anchor.beat + delta)) }
        }
    }
    return anchors
}

/** Moving a section keeps both tempos. A drag stops at the first limit, a field reports it. */
export const setBeat = (
    draft: TimingDraft,
    index: number,
    beat: number,
    lockLaterSections: boolean,
    limit: 'reject' | 'clamp' = 'reject',
): TimingEditResult => {
    if (index === 0) return { ok: false, reason: 'firstSection' }
    const anchors = draft.anchors
    const cur = anchors[index]
    const prev = anchors[index - 1]
    if (!cur || !prev) return { ok: false, reason: 'previousSection' }
    if (!Number.isFinite(beat) || (limit === 'reject' && (beat < 0 || beat > maxBeat))) {
        return { ok: false, reason: 'beatRange' }
    }

    const next = anchors[index + 1]
    const lastBeat = anchors.at(-1)?.beat ?? cur.beat
    const locked = lockLaterSections && !!next
    // Under Lock Later, advancing this beat by one shortens the next span
    // by the same number of seconds, measured at the new tempo.
    const ratio = locked ? cur.bpm / prev.bpm : 1
    const min = prev.beat + minSectionBeats(prev.bpm)
    const max = next
        ? cur.beat + (next.beat - cur.beat - minSectionBeats(cur.bpm)) / ratio
        : maxBeat
    if (limit === 'clamp') {
        // An imported section may already be shorter than the drag limit.
        beat =
            beat < cur.beat
                ? Math.min(cur.beat, Math.max(min, beat))
                : Math.max(cur.beat, Math.min(max, beat))
        const room = maxBeat - lastBeat
        if ((beat - cur.beat) * (1 - ratio) > room) beat = cur.beat + room / (1 - ratio)
    }
    if (Math.abs(beat - cur.beat) <= BEAT_EPS) return edited(draft, cur.id)
    if (beat < min - BEAT_EPS) return { ok: false, reason: 'previousSection' }
    if (beat > max + BEAT_EPS) return { ok: false, reason: 'nextSection' }

    const deltaS = (60 * (beat - cur.beat)) / prev.bpm
    const deltaBeats = locked ? (deltaS * (prev.bpm - cur.bpm)) / 60 : 0
    if (lastBeat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }
    const nextAnchors = shiftLaterBeats(draft, index, deltaBeats)
    nextAnchors[index] = { ...cur, beat }
    return edited({ offset: draft.offset, anchors: nextAnchors }, cur.id)
}

// Keep an exact half beat after converting between beats and seconds.
const beatsInSpan = (seconds: number, bpm: number) => {
    const beats = (seconds * bpm) / 60
    const half = Math.round(beats * 2) / 2
    return Math.abs((half * 60) / bpm - seconds) <= TIME_EPS ? half : beats
}

// A manual BPM is exact. Times moves later markers together to keep their audio times.
export const setBpm = (
    draft: TimingDraft,
    index: number,
    bpm: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const { anchors, offset } = draft
    const cur = anchors[index]
    if (!cur || !isValidTimingBpm(bpm)) return { ok: false, reason: 'bpmRange' }

    const next = anchors[index + 1]
    if (!lockLaterSections || !next) {
        const nextAnchors = anchors.slice()
        nextAnchors[index] = { ...cur, bpm }
        return edited({ offset, anchors: nextAnchors }, cur.id)
    }

    // Scaling by 0.5 or 2 should round-trip fractional beats.
    const beats = next.beat - cur.beat
    const ratio = bpm / cur.bpm
    const nextBeat =
        ratio === 1 || ratio === 0.5 || ratio === 2
            ? next.beat + (ratio - 1) * beats
            : cur.beat + beatsInSpan((beats * 60) / cur.bpm, bpm)
    return withNextBeat(draft, index, { ...cur, bpm }, nextBeat)
}

// Move all later sections by the same number of beats so the intervals between them stay fixed.
const withNextBeat = (
    draft: TimingDraft,
    index: number,
    cur: TimingAnchor,
    nextBeat: number,
): TimingEditResult => {
    const { offset, anchors } = draft
    const next = anchors[index + 1]
    const last = anchors[anchors.length - 1]
    if (!next) return { ok: false, reason: 'nextSection' }
    const deltaBeats = nextBeat - next.beat
    if (nextBeat - cur.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }
    if (last && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors = shiftLaterBeats(draft, index + 1, deltaBeats)
    nextAnchors[index] = cur
    nextAnchors[index + 1] = { ...next, beat: clampMaxBeat(nextBeat) }

    return edited({ offset, anchors: nextAnchors }, cur.id)
}

/** Keep this marker's time, changing the preceding BPM by the least amount. */
export const alignWholeBeat = (
    draft: TimingDraft,
    index: number,
    lockLaterSections: boolean,
): TimingEditResult => {
    const prev = draft.anchors[index - 1]
    const cur = draft.anchors[index]
    if (!prev || !cur) return { ok: false, reason: 'firstSection' }
    const position = roundBoundary(cur.beat * 2) / 2
    if (Number.isInteger(position)) return edited(draft, cur.id)

    const spanS = ((cur.beat - prev.beat) * 60) / prev.bpm
    const next = draft.anchors[index + 1]
    const last = draft.anchors.at(-1) ?? cur
    // The marker keeps its time. The preceding tempo determines which whole
    // beats it can land on, along with the space before the next marker.
    const min = Math.ceil(
        prev.beat + Math.max(MIN_SECTION_BEAT_GAP, (spanS * MIN_TIMING_BPM) / 60) - BEAT_EPS,
    )
    const room = lockLaterSections
        ? cur.beat + (maxBeat - last.beat)
        : next
          ? next.beat - minSectionBeats(cur.bpm)
          : maxBeat
    if (min > room + BEAT_EPS)
        return { ok: false, reason: !lockLaterSections && next ? 'nextSection' : 'beatRange' }
    const max = Math.floor(Math.min(room, prev.beat + (spanS * MAX_TIMING_BPM) / 60) + BEAT_EPS)
    if (min > max) return { ok: false, reason: 'bpmRange' }

    const beat = Math.max(min, Math.min(max, Math.round(position)))
    const bpm = bpmFromSpan(beat - prev.beat, spanS)
    if (!isValidTimingBpm(bpm)) return { ok: false, reason: 'bpmRange' }
    const anchors = shiftLaterBeats(draft, index, lockLaterSections ? beat - cur.beat : 0)
    anchors[index - 1] = { ...prev, bpm }
    anchors[index] = { ...cur, beat }
    return edited({ offset: draft.offset, anchors }, cur.id)
}

/** Stretch the section to put the barline at the target time. */
export const dragBarline = (
    draft: TimingDraft,
    sectionIndex: number,
    beat: number,
    targetTimeS: number,
    lockLaterSections: boolean,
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
    const dBeat = beat - sec.beat
    const initialTimeS = tSec + (60 * dBeat) / sec.bpm
    if (Math.abs(targetTimeS - initialTimeS) <= TIME_EPS) return edited(draft, sec.id)
    if (dt < MIN_SECTION_TIME_GAP_S - TIME_EPS) return { ok: false, reason: 'previousSection' }

    const tNext = times[sectionIndex + 1]
    if (
        lockLaterSections &&
        tNext !== undefined &&
        targetTimeS > initialTimeS &&
        tNext - targetTimeS < MIN_SECTION_TIME_GAP_S - TIME_EPS
    ) {
        return { ok: false, reason: 'nextSection' }
    }
    return setBpm(draft, sectionIndex, bpmFromSpan(dBeat, dt), lockLaterSections)
}

/** Move the nearest barline to the target time and keep the section's tempo. */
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
    if (!(barDur > 0) || !Number.isFinite(barDur)) return { ok: false, reason: 'bpmRange' }

    const k = Math.max(0, Math.round((timeS - tSec) / barDur))
    const bar = tSec + k * barDur
    const next = draft.anchors[sectionIndex + 1]
    const tNext = times[sectionIndex + 1]
    // The last bar can end early. Count an exact multiple of the meter
    // as the next section's start even if the times round differently.
    const atNext =
        next !== undefined &&
        tNext !== undefined &&
        (sec.beat + k * sec.meter >= next.beat - BEAT_EPS ||
            Math.abs(tNext - timeS) < Math.abs(bar - timeS))
    const index = atNext ? sectionIndex + 1 : sectionIndex
    const start = atNext ? timeS : timeS - k * barDur
    const moved = setTime(draft, index, start, false)
    const end = times[index + 1]
    if (!moved.ok || moved.draft === draft || !lockLaterSections || end === undefined) return moved
    if (timeS > (atNext ? tNext : bar) && end - timeS < MIN_SECTION_TIME_GAP_S - TIME_EPS)
        return { ok: false, reason: 'nextSection' }

    // Hold the following start by changing its beat. Stretching back from
    // a fixed end can amplify a tiny correction near the last bar.
    const aligned = atNext ? next : sec
    const nextBeat = aligned.beat + beatsInSpan(end - start, aligned.bpm)
    return withNextBeat(moved.draft, index, aligned, nextBeat)
}

/** Sets typed meter on section `index` (never changes any audio timestamp). */
export const setMeter = (draft: TimingDraft, index: number, meter: number): TimingEditResult => {
    const cur = draft.anchors[index]
    if (!cur || !isValidTimingMeter(meter)) {
        return { ok: false, reason: 'beatRange' }
    }
    const nextAnchors = draft.anchors.slice()
    nextAnchors[index] = { ...cur, meter }
    return edited({ offset: draft.offset, anchors: nextAnchors }, cur.id)
}

/**
 * Inserts a new section at `beat` copying the enclosing section's BPM and meter.
 * Enforces minimum beat (1/48 beat) and time (1 ms) separation from neighbors.
 */
export const addSection = (draft: TimingDraft, beat: number): TimingEditResult => {
    beat = roundBoundary(beat)
    if (!Number.isFinite(beat) || beat < 0 || beat > maxBeat) {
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

    return edited({ ...draft, anchors: nextAnchors }, newId)
}

// Reset the accent without changing when any notes, events or later sections play.
export const startBar = (
    draft: TimingDraft,
    beat: number,
    { hasContent, snap = true }: { hasContent: boolean; snap?: boolean },
): TimingEditResult => {
    const anchors = draft.anchors
    const sectionIndex = findSectionIndexAtBeat(draft, beat)
    const sec = anchors[sectionIndex]
    if (!sec || !Number.isFinite(beat) || beat > maxBeat) return { ok: false, reason: 'beatRange' }

    // A tick just past a barline can add a whole bar to the count and cut a loop short.
    // Leave room for the finest subdivision, even at high tempos.
    const tolerance = snap
        ? Math.min(
              (BEAT_MATCH_WINDOW_S * sec.bpm) / 60,
              Math.min(1, sec.meter) / (2 * Math.max(...SNAP_DIVISIONS)),
          )
        : 0
    if (beat < -tolerance - BEAT_EPS) return { ok: false, reason: 'beatRange' }
    const rel = beat - sec.beat
    const rem = ((rel % sec.meter) + sec.meter) % sec.meter
    const gap = Math.min(rem, sec.meter - rem, (anchors[sectionIndex + 1]?.beat ?? Infinity) - beat)
    if (gap <= tolerance + BEAT_EPS) {
        return { ok: false, reason: 'alreadyBarStart' }
    }

    const firstPlayable = Math.max(0, (-draft.offset * sec.bpm) / 60)
    if (sectionIndex === 0 && !hasContent && beat < firstPlayable + sec.meter - BEAT_EPS) {
        // Keep full bars of lead-in. Move forward only through the part
        // of a bar before the audio, so there is room for a pickup.
        const lead = (firstPlayable + BEAT_EPS) % sec.meter
        const shift = rem <= lead ? rem : rem - sec.meter
        const gap = (anchors[1]?.beat ?? Infinity) - shift
        const lastBeat = anchors.at(-1)?.beat ?? 0
        if (gap >= minSectionBeats(sec.bpm) - BEAT_EPS && lastBeat - shift <= maxBeat + BEAT_EPS) {
            const offset = draft.offset + (shift * 60) / sec.bpm
            const nextAnchors = anchors.map((anchor, j) =>
                j === 0 ? anchor : { ...anchor, beat: clampMaxBeat(anchor.beat - shift) },
            )
            return edited(
                { offset: Math.abs(offset) <= TIME_EPS ? 0 : offset, anchors: nextAnchors },
                sec.id,
            )
        }
    }

    const prev = anchors[sectionIndex - 1]
    if (
        prev &&
        Math.abs(sec.bpm - prev.bpm) <= BEAT_EPS &&
        Math.abs(sec.meter - prev.meter) <= BEAT_EPS &&
        rel < sec.meter - BEAT_EPS
    ) {
        // Reuse a marker only if the preceding grid already supplies its beats.
        // A fractional meter restarts the pulse at each bar.
        const step = Number.isInteger(sec.meter) ? 1 : sec.meter
        const span = sec.beat - prev.beat
        if (Math.abs(span - Math.round(span / step) * step) <= BEAT_EPS) {
            return setBeat(draft, sectionIndex, beat, false)
        }
    }

    return addSection(draft, beat)
}

/**
 * Deletes section `index > 0` while preserving `bpm_{index - 1}`.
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

    if (!lockLaterSections || !next) {
        const nextAnchors = anchors.slice()
        nextAnchors.splice(index, 1)
        return edited({ offset: draft.offset, anchors: nextAnchors }, prev.id)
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
        nextAnchors.push(
            j > index ? { ...anchor, beat: clampMaxBeat(anchor.beat + deltaBeats) } : anchor,
        )
    }

    return edited({ offset: draft.offset, anchors: nextAnchors }, prev.id)
}

export const scaleSection = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
    lockLaterSections: boolean,
): TimingEditResult =>
    setBpm(draft, index, (draft.anchors[index]?.bpm ?? 0) * factor, lockLaterSections)

/**
 * Scales every section's BPM and beat coordinate by `0.5` or `2`, keeping every
 * section at its exact original audio timestamp.
 */
export const scaleSong = (
    draft: TimingDraft,
    factor: 0.5 | 2,
    selectedIndex = 0,
): TimingEditResult => {
    const anchors = draft.anchors
    const selected = anchors[selectedIndex]
    if (!selected) return { ok: false, reason: 'bpmRange' }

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
        beat: clampMaxBeat(anchor.beat * factor),
        bpm: anchor.bpm * factor,
    }))

    return edited({ offset: draft.offset, anchors: nextAnchors }, selected.id)
}

// Moving between sections does not create an edit. A step remembers both
// selections so Undo and Redo show the section the user just changed.
export const createTimingDraftHistory = (
    draft: TimingDraft,
    initialPositions: TimingPositions = [],
    selectedId = draft.anchors[0]?.id ?? 'anchor-0',
    maxEntries = DEFAULT_HISTORY_LIMIT,
) => {
    type Snapshot = {
        readonly draft: TimingDraft
        readonly positions: TimingPositions
        readonly selectedId: string
    }

    type Step = { before: Snapshot; after: Snapshot }
    const steps: Step[] = []
    const original = new Map(draft.anchors.map((anchor) => [anchor.id, anchor]))
    const limit = Math.max(1, Math.trunc(maxEntries) - 1)
    let cursor = 0
    let current: Snapshot = { draft, selectedId, positions: initialPositions }

    return {
        current: () => current,
        canUndo: () => cursor > 0,
        canRedo: () => cursor < steps.length,
        commit(
            next: TimingDraft,
            selectedId: string,
            beforeId = current.selectedId,
            positions = current.positions,
        ) {
            // Reversing a nudge or a change to Time can leave a rounding error.
            // Apply needs the exact original beat and BPM to keep a stack there.
            const anchors = next.anchors.map((anchor, i, all) => {
                const initial = original.get(anchor.id)
                if (
                    !initial ||
                    initial === anchor ||
                    Math.abs(initial.beat - anchor.beat) > BEAT_EPS ||
                    initial.beat <= (all[i - 1]?.beat ?? -Infinity) ||
                    initial.beat >= (all[i + 1]?.beat ?? Infinity)
                )
                    return anchor
                const end = all[i + 1]
                const beats = end ? end.beat - anchor.beat : 1
                const drift = beats * (60 / initial.bpm - 60 / anchor.bpm)
                if (initial.meter === anchor.meter && Math.abs(drift) <= TIME_EPS) return initial
                return initial.beat === anchor.beat ? anchor : { ...anchor, beat: initial.beat }
            })
            const offset =
                Math.abs(next.offset - draft.offset) <= TIME_EPS ? draft.offset : next.offset
            const restored = { ...next, offset, anchors }
            if (
                positions !== initialPositions &&
                isTimingDraftEqual(restored, draft) &&
                positions.every((point, i) => point.timeS === initialPositions[i]?.timeS)
            )
                positions = initialPositions
            if (positions === current.positions && isTimingDraftEqual(restored, current.draft))
                return false
            steps.length = cursor
            const before = { ...current, selectedId: beforeId }
            current = { draft: restored, selectedId, positions }
            steps.push({ before, after: current })
            if (steps.length > limit) steps.shift()
            cursor = steps.length
            return true
        },
        undo() {
            const step = steps[cursor - 1]
            if (!step) return null
            cursor--
            current = step.before
            return current
        },
        redo() {
            const step = steps[cursor]
            if (!step) return null
            cursor++
            current = step.after
            return current
        },
    }
}
