import { maxBeat } from '../../../chart/limits'
import { roundBoundary } from '../../../state/integrals/bpms'
import { searchSorted } from '../../../tempoDetect/reader/primitives'
import { MIN_CLICK_INTERVAL_S } from '../../../timingClicks'
import type { TimingAnchor, TimingDraft, TimingEditResult } from '../types'
import {
    createTimingAnchorId,
    MIN_SECTION_BEAT_GAP,
    MIN_SECTION_TIME_GAP_S,
    setTime,
} from './draft'
import { getAnchorTimesS, isValidTimingBpm, normalizeOffset } from './math'
import { BEAT_MATCH_WINDOW_S, DETECTED_RADIUS_S } from './snap'

const BEAT_EPS = 1e-9
const TIME_EPS = 1e-12
const MAX_PULSE_SHIFT_S = 0.02

// Spread a small error over the section when that puts its end on a whole beat.
export const suggestedBpm = (
    bpm: number,
    startS: number,
    endS: number,
    startBeat = 0,
    toleranceS = 0.01 + TIME_EPS,
) => {
    const spanS = endS - startS
    const beats = Math.round(startBeat + (spanS * bpm) / 60) - startBeat
    const aligned = (60 * beats) / spanS
    const error = Math.abs((beats * 60) / bpm - spanS)
    return error > TIME_EPS &&
        error <= toleranceS &&
        isValidTimingBpm(aligned) &&
        Math.abs(aligned / bpm - 1) <= 0.02
        ? aligned
        : bpm
}

type Section = Omit<TimingAnchor, 'id'>
type Join = { beat: number; bridge?: Section }
export type Plan = {
    proposed: Section
    before?: Section
    following: (TimingAnchor | Section)[]
    end: number
    delta: number
}

// Keep a section's start and tempo. When its last beat misses the next start,
// change the tempo for a short section at the end.
export function join(
    prev: Section,
    start: number,
    end: number,
    peaks?: ArrayLike<number>,
    referenceBeat = 0,
): Join | null {
    const period = 60 / prev.bpm
    const ideal = prev.beat + (end - start) / period
    // A marker placed by time under a rough tempo can land directly on
    // a whole beat at the new BPM. Otherwise keep its subdivision.
    const whole = Math.round(ideal)
    const beat =
        Math.abs(ideal - whole) <= BEAT_EPS
            ? whole
            : referenceBeat + Math.round(ideal - referenceBeat + BEAT_EPS)
    if (
        beat - prev.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS ||
        end - start < MIN_SECTION_TIME_GAP_S - TIME_EPS
    )
        return null
    if (Math.abs(ideal - beat) <= BEAT_EPS) return { beat }

    // Usually only the last beat needs a different tempo.
    const first = Math.ceil(
        prev.beat + Math.max(MIN_SECTION_BEAT_GAP, MIN_SECTION_TIME_GAP_S / period) - BEAT_EPS,
    )
    const last = Math.floor(beat) - 1
    let from = Math.max(first, last)
    if (last > first && prev.meter > 1) {
        const bars = Math.ceil(roundBoundary((beat - prev.beat) / prev.meter)) - 1
        const bar = roundBoundary(prev.beat + bars * prev.meter)
        // A marker starts a bar. Look back up to four bars for a barline
        // on a whole beat, e.g. two bars back in a 3.5-beat meter.
        let aligned = bar
        for (let n = 1; n < 4 && !Number.isInteger(aligned); n++)
            aligned = roundBoundary(prev.beat + (bars - n) * prev.meter)
        // The final pulse moves the most. It can be less than a beat from the end.
        const finalPulse = bar + Math.ceil(roundBoundary(beat - bar)) - 1
        const error = Math.abs(ideal - beat) * period
        if (
            Number.isInteger(aligned) &&
            aligned >= first &&
            aligned <= last &&
            error * (finalPulse - aligned) <= MAX_PULSE_SHIFT_S * (beat - aligned)
        ) {
            from = aligned
        } else if (peaks?.length) {
            // In a gap, use as much of the final bar as the peaks allow.
            const final = peaks[searchSorted(peaks, end - BEAT_MATCH_WINDOW_S) - 1] ?? -Infinity
            const clear = Math.ceil(prev.beat + (final - BEAT_MATCH_WINDOW_S - start) / period)
            from = Math.min(last, Math.max(first, Math.ceil(bar), clear))
        }
    }
    const remaining = end - start - (from - prev.beat) * period
    if (
        beat - from < MIN_SECTION_BEAT_GAP - BEAT_EPS ||
        remaining < MIN_SECTION_TIME_GAP_S - TIME_EPS
    )
        return null
    const bpm = (60 * (beat - from)) / remaining
    if (!isValidTimingBpm(bpm)) return null
    return { beat, bridge: { beat: from, bpm, meter: prev.meter } }
}

function makeBridge(section: Section, bridges: Set<string>): TimingAnchor {
    const id = createTimingAnchorId()
    bridges.add(id)
    return { ...section, id }
}

export function connectSections(
    events: readonly (Omit<Section, 'beat'> & { timeS: number })[],
    peaks?: ArrayLike<number>,
): TimingDraft {
    const anchors: TimingAnchor[] = []
    const bridges = new Set<string>()
    const offset = events[0]?.timeS ?? 0
    let startS = offset
    for (const { timeS, bpm, meter } of events) {
        const prev = anchors.at(-1)
        const end: Join | null = prev ? join(prev, startS, timeS, peaks) : { beat: 0 }
        if (!end) continue
        if (end.beat > maxBeat) break
        if (end.bridge) anchors.push(makeBridge(end.bridge, bridges))
        // Only the offset shares an identity with the chart being replaced.
        const id = prev ? createTimingAnchorId() : 'anchor-0'
        anchors.push({ beat: end.beat, bpm, meter, id })
        startS = timeS
    }
    return { offset: normalizeOffset(offset), anchors, bridges: bridges.size ? bridges : undefined }
}

// A change accepted out of order can make an earlier transition unnecessary.
// Keep the target times while we replace the transition on either side.
export function targets(draft: TimingDraft, keepThrough = -1) {
    const allTimes = getAnchorTimesS(draft)
    if (!draft.bridges?.size || keepThrough >= draft.anchors.length - 1)
        return { times: allTimes, anchors: draft.anchors, indices: undefined }
    const times: number[] = []
    const anchors: TimingAnchor[] = []
    const indices: number[] = []
    draft.anchors.forEach((anchor, i) => {
        if (i > keepThrough && draft.bridges?.has(anchor.id)) return
        times.push(allTimes[i] ?? draft.offset)
        anchors.push(anchor)
        indices.push(i)
    })
    indices.push(draft.anchors.length)
    return { times, anchors, indices }
}

export function completePlan(
    { anchors, times, indices }: ReturnType<typeof targets>,
    index: number,
    start: Join,
    bpm: number,
    meter: number,
    timeS: number,
    peaks?: ArrayLike<number>,
    lockLater = true,
): Plan | 'nextSection' | 'beatRange' {
    if (start.beat > maxBeat) return 'beatRange'
    const proposed = { beat: start.beat, bpm, meter }
    const following: Plan['following'] = []
    const next = anchors[index + 1]
    if (!lockLater && next && next.beat - start.beat < MIN_SECTION_BEAT_GAP - BEAT_EPS)
        return 'nextSection'

    // Keep later times. As soon as an integer shift works, all remaining
    // sections keep their beat intervals without further changes.
    let current = proposed
    let end = index + 1
    let delta = 0
    while (lockLater) {
        const anchor = anchors[end]
        const endS = times[end]
        if (!anchor || endS === undefined) break
        // If a correction puts a fractional marker on a whole beat, carry
        // its shift through later fractions to preserve their spacing.
        // A marker already on a whole beat must stay on a whole beat.
        const beat = roundBoundary(anchor.beat)
        const reference = Number.isInteger(beat) ? beat : roundBoundary(beat + delta)
        const after = join(current, timeS, endS, peaks, reference)
        if (!after) return 'nextSection'
        if (after.beat > maxBeat) return 'beatRange'
        if (after.bridge) following.push(after.bridge)
        delta = roundBoundary(after.beat - anchor.beat)
        if (Number.isInteger(delta)) break
        current = { ...anchor, beat: after.beat }
        following.push(current)
        timeS = endS
        end++
    }
    if ((anchors.at(-1)?.beat ?? 0) + delta > maxBeat) return 'beatRange'
    return { proposed, before: start.bridge, following, end: indices?.[end] ?? end, delta }
}

export const planFit = (
    draft: TimingDraft,
    index: number,
    startS: number,
    bpm: number,
    lockLater: boolean,
    peaks?: ArrayLike<number>,
    exact = false,
): TimingEditResult | { ok: false; reason: 'offBeat' } => {
    const cur = draft.anchors[index]
    const target = targets(draft, lockLater ? index : Infinity)
    const { times } = target
    const next = target.anchors[index + 1]
    const endS = times[index + 1]
    if (!cur || !isValidTimingBpm(bpm)) return { ok: false, reason: 'bpmRange' }
    const originalS = times[index] ?? draft.offset
    let beat = cur.beat
    let start = index
    let before: Section | undefined
    // A move on the preceding grid can fix a misplaced marker directly.
    // Otherwise limit the tempo change to the end of the preceding section.
    if (index > 0 && Math.abs(startS - originalS) > TIME_EPS) {
        // Moving the start also replaces the automatic adjustment leading into it.
        const prior = draft.anchors[index - 1]
        if (prior && draft.bridges?.has(prior.id)) start--
        const prev = draft.anchors[start - 1]
        const prevS = times[start - 1]
        if (!prev || prevS === undefined) return { ok: false, reason: 'previousSection' }
        const spanS = startS - prevS
        const whole = Math.round(prev.beat + (spanS * prev.bpm) / 60 + BEAT_EPS)
        const gridS = prevS + ((whole - prev.beat) * 60) / prev.bpm
        if (
            whole <= maxBeat &&
            whole - prev.beat >= MIN_SECTION_BEAT_GAP - BEAT_EPS &&
            gridS - prevS >= MIN_SECTION_TIME_GAP_S - TIME_EPS &&
            Math.abs(gridS - startS) <= MIN_CLICK_INTERVAL_S &&
            Math.abs(gridS - originalS) <= DETECTED_RADIUS_S
        ) {
            beat = whole
            startS = gridS
        } else {
            const result = join(prev, prevS, startS, peaks, cur.beat)
            if (result?.beat === cur.beat) before = result.bridge
            else if (prior && cur.beat - prior.beat <= 2) {
                const moved = setTime(draft, index, startS, false)
                if (!moved.ok) return moved
                draft = { ...draft, anchors: moved.draft.anchors }
                start = index
            } else return { ok: false, reason: 'offBeat' }
        }
    }
    if (next && endS !== undefined && lockLater && !exact) {
        const tol = Math.min(
            MIN_CLICK_INTERVAL_S,
            (Math.min(1, cur.meter) * 15) / bpm,
            (endS - startS) / 10,
        )
        bpm = suggestedBpm(bpm, startS, endS, beat, tol + TIME_EPS)
    }
    // Rebuilding an unchanged adjustment from its end time can round the BPM differently.
    if (bpm === cur.bpm && Math.abs(startS - originalS) <= TIME_EPS)
        return { ok: true, draft, selectedId: cur.id }
    const plan = completePlan(
        target,
        index,
        { beat, bridge: before },
        bpm,
        cur.meter,
        startS,
        peaks,
        lockLater,
    )
    if (typeof plan === 'string') return { ok: false, reason: plan }
    return applyPlan(draft, plan, start, cur.id, index === 0 ? startS : draft.offset)
}

export function applyPlan(
    draft: TimingDraft,
    plan: Plan,
    start: number,
    selectedId: string,
    offset: number,
) {
    const { end } = plan
    const anchors = draft.anchors.slice(0, start)
    const bridges = new Set(draft.bridges)
    for (const anchor of draft.anchors.slice(start, end)) bridges.delete(anchor.id)
    if (plan.before) anchors.push(makeBridge(plan.before, bridges))
    anchors.push({ ...plan.proposed, id: selectedId })
    for (const marker of plan.following) {
        anchors.push('id' in marker ? marker : makeBridge(marker, bridges))
    }
    for (const anchor of draft.anchors.slice(end)) {
        anchors.push(plan.delta ? { ...anchor, beat: anchor.beat + plan.delta } : anchor)
    }

    return {
        ok: true as const,
        draft: { offset, anchors, bridges: bridges.size ? bridges : undefined },
        selectedId,
    }
}
