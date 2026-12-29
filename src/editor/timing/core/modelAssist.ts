import { defaultBpm } from '../../../chart/bpm'
import { MAX_LEAD_PAD_S, readerTimingEvents } from '../../../tempoDetect/reader'
import {
    BAR_AGREE,
    BAR_MIN_BARS,
    barCountsFromPeaks,
    sampleBeatBars,
    voteBarPhase,
} from '../../../tempoDetect/reader/bars'
import {
    DEFAULT_CALIBRATION,
    DEFAULT_FROZEN_BEAT_A,
    DEFAULT_FROZEN_BEAT_B,
    DEFAULT_FROZEN_LATENCY_S,
} from '../../../tempoDetect/reader/calibration'
import { SNAP_MARGIN } from '../../../tempoDetect/reader/decode'
import {
    fitAt,
    fitGrown,
    fitQuick,
    KEEP_TOL,
    kept,
    lineBpm,
    MIN_PEAKS,
    snapFree,
    type Line,
} from '../../../tempoDetect/reader/fit'
import {
    FPS,
    modInt,
    Platt,
    roundHalfUp,
    searchSorted,
    sortedMedian,
    TIE_EPS,
} from '../../../tempoDetect/reader/primitives'
import { barDurationIn, FACTORS, levelEvidence } from '../../../tempoDetect/reader/tempo'
import type { ReaderV2Result, ReaderV2WeakRegion } from '../../../tempoDetect/types'
import type {
    CachedTimingModel,
    FitResult,
    FitSectionSummary,
    TimingAnchor,
    TimingDraft,
    TimingSuggestion,
} from '../types'
import {
    applyPlan,
    completePlan,
    connectSections,
    join,
    planFit,
    suggestedBpm,
    targets,
    type Plan,
} from './alignment'
import { createTimingAnchorId, MIN_SECTION_TIME_GAP_S } from './draft'
import {
    findSectionIndexAtAudioS,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getSectionEndTimeS,
    isTimingDraftEqual,
    isValidTimingBpm,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    normalizeOffset,
} from './math'
import { BEAT_MATCH_WINDOW_S, DETECTED_RADIUS_S, nearestGridOffset, nearestIndex } from './snap'

export const SUGGESTION_MATCH_BPM_REL_TOL = 0.0005
export const WEAK_REGION_THRESHOLD = 0.5

const LEVEL_MATCH_TOLERANCE = 0.02
export const MIN_FIT_COVERAGE = 0.75
const BEAT_EPS = 1e-9
const TIME_EPS = 1e-12
const SUGGESTION_MATCH_TIME_S = BEAT_MATCH_WINDOW_S + TIME_EPS

const beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)
const latencyS = DEFAULT_FROZEN_LATENCY_S

const clampBpm = (bpm: number): number => Math.min(MAX_TIMING_BPM, Math.max(MIN_TIMING_BPM, bpm))

type MeasuredBars = {
    readonly consistent: boolean
    readonly firstS: number
    readonly durationS: number
}

// A stray accent before the first bar can throw off every later click.
// Prefer a pair within 2% of the median, even if earlier peaks are close.
const measureBars = (peaks: Float64Array, lo: number, hi: number): MeasuredBars | null => {
    const durationS = barDurationIn(peaks, { lo, hi })
    if (durationS === null) return null
    const start = searchSorted(peaks, lo)
    // Allow 50 ms at either end. Cap the total for short bars.
    const tolerance = Math.min(2 * BEAT_MATCH_WINDOW_S, durationS / 10)
    let total = 0
    let matched = 0
    let firstS: number | undefined
    let preciseS: number | undefined
    for (let i = start; i + 1 < peaks.length; i++) {
        const a = peaks[i],
            b = peaks[i + 1]
        if (a === undefined || b === undefined || b > hi) break
        total++
        const error = Math.abs(b - a - durationS)
        if (error > tolerance + TIME_EPS) continue
        matched++
        firstS ??= a
        if (error / durationS <= LEVEL_MATCH_TOLERANCE) preciseS ??= a
    }
    if (firstS === undefined) return null
    return { firstS: preciseS ?? firstS, durationS, consistent: matched * 2 > total }
}

const barsMatch = (bars: MeasuredBars | null, bpm: number, meter: number) =>
    bars !== null && Math.abs((bars.durationS * bpm) / (60 * meter) - 1) <= LEVEL_MATCH_TOLERANCE

type TempoHint = 'default' | 'inherited' | 'entered'

// A rough BPM is closer to this pulse than to a 3:4 or 4:3 alternative.
const nearTempo = (bpm: number, target: number) =>
    Math.abs(Math.log2(bpm / target)) < Math.log2(4 / 3) / 2

const meterFactor = (
    bpm: number,
    { meter, bpm: target }: TimingAnchor,
    bars: MeasuredBars | null,
    hint: TempoHint,
) => {
    const near = (factor: number) => hint !== 'default' && nearTempo(bpm * factor, target)
    const measured = FACTORS.find((factor) => barsMatch(bars, bpm * factor, meter))
    // A pair of pulses can span three chart beats. Require an entered
    // tempo before interpreting them that way.
    if (hint === 'entered' && measured === undefined && meter >= 3 && meter % 1.5 === 0) {
        const dotted = [1.5, 0.75].find(near)
        if (dotted !== undefined) return dotted
    }
    const nearby = FACTORS.find(near)
    if (Number.isInteger(meter)) return nearby === measured ? nearby : undefined

    // An unchanged BPM after Add may belong to the preceding section.
    // At 3.5 beats per bar the model can miss alternate downbeats. Trust an entered
    // BPM over a measured interval twice as long as the bar.
    return hint === 'entered' ? (nearby ?? measured) : (measured ?? nearby)
}

type DetectedEvent = {
    readonly timeS: number
    readonly bpm: number
    readonly meter: number
    readonly bars: MeasuredBars | null
}

export type DetectedTiming = {
    readonly beatPeaks?: ArrayLike<number>
    readonly result: ReaderV2Result
    readonly draft: TimingDraft
    readonly events: readonly DetectedEvent[]
}

export const mapDetectedTiming = (
    {
        result,
        barPeakTimes,
        beatPeakTimes,
    }: Pick<CachedTimingModel, 'result' | 'barPeakTimes'> &
        Partial<Pick<CachedTimingModel, 'beatPeakTimes'>>,
    durationS: number,
): DetectedTiming => {
    const source = readerTimingEvents(result, durationS, 60 / MAX_TIMING_BPM - TIME_EPS)
    const events = source.map(({ timeS, bpm, meter, measureFromS, measureToS }, i) => {
        // A single beat leaves no room for a separate tempo change at the end.
        const spanS = (source[i + 1]?.timeS ?? Infinity) - timeS
        const beats = (spanS * bpm) / 60
        if (
            beats < 1.5 - BEAT_EPS &&
            Math.abs(beats - 1) > BEAT_EPS &&
            spanS <= 60 / MIN_TIMING_BPM
        )
            bpm = Math.min(60 / spanS, MAX_TIMING_BPM)
        return {
            timeS,
            bpm,
            meter,
            bars: measureBars(
                barPeakTimes,
                fitStart(measureFromS),
                measureToS - BEAT_MATCH_WINDOW_S,
            ),
        }
    })
    return {
        result,
        events,
        beatPeaks: beatPeakTimes,
        draft: connectSections(events, beatPeakTimes),
    }
}

const slicePeaks = (
    times: Float64Array,
    probs: Float64Array,
    loS: number,
    hiS: number,
): readonly [Float64Array, Float64Array] => {
    const i0 = searchSorted(times, loS)
    const i1 = searchSorted(times, hiS)
    if (i1 <= i0) return [new Float64Array(0), new Float64Array(0)]
    return [times.subarray(i0, i1), probs.subarray(i0, i1)]
}

const noMatches: FitSectionSummary = {
    matchedBeats: 0,
    peakCount: 0,
    clickCount: 0,
    medianErrorMs: null,
    downbeatMismatch: false,
}

// A pickup can put the accent on another beat even when every click matches.
const downbeatMismatch = (
    model: CachedTimingModel,
    anchor: TimingAnchor,
    offset: number,
    endS: number,
    tolerance: number,
) => {
    const { bpm, meter } = anchor
    if (model.result.fallback || !Number.isInteger(meter) || meter < 2 || meter > 16) return false
    const peaks = model.barPeakTimes
    const lo = fitStart(offset)
    const hi = endS - BEAT_MATCH_WINDOW_S
    const bars = measureBars(peaks, lo, hi)
    if (!bars?.consistent || !barsMatch(bars, bpm, meter)) return false
    const first = searchSorted(peaks, lo)
    const end = searchSorted(peaks, hi)
    if (end - first <= BAR_MIN_BARS) return false

    const period = 60 / bpm
    const votes = new Uint32Array(meter)
    for (let i = first; i < end; i++) {
        const time = (peaks[i] ?? 0) - offset
        const k = Math.round(time / period)
        if (Math.abs(time - k * period) > tolerance) continue
        const phase = modInt(k, meter)
        votes[phase] = (votes[phase] ?? 0) + 1
    }
    return votes.some((count, phase) => phase !== 0 && count >= (end - first) * BAR_AGREE)
}

export const checkFitWithModel = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
    includeTransition = false,
): FitSectionSummary => {
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) return noMatches

    const times = getAnchorTimesS(draft)
    const startS = times[sectionIndex] ?? draft.offset
    const after = draft.anchors[sectionIndex + 1]
    const bridge = includeTransition && after && draft.bridges?.has(after.id) ? after : undefined
    const nextStart = times[sectionIndex + (bridge ? 2 : 1)]
    const endS = Math.min(nextStart ?? durationS, durationS)
    const period = 60 / anchor.bpm
    const peakTimes = model.beatPeakTimes
    if (!(period > 0) || endS <= startS) return noMatches

    const matchTol = Math.min(0.25 * period, BEAT_MATCH_WINDOW_S)
    const anchors = [{ ...anchor, beat: 0 }]
    if (bridge) anchors.push({ ...bridge, beat: bridge.beat - anchor.beat })
    const clicks = generateDraftPreviewBeats({ offset: startS, anchors }, endS)
    const errorsMs: number[] = []

    // Fit allows a section's first beat to fall just before its label.
    const first = searchSorted(peakTimes, startS - matchTol)
    const end = searchSorted(
        peakTimes,
        Math.min(durationS, (nextStart ?? Infinity) - BEAT_MATCH_WINDOW_S),
    )
    const peakCount = Math.max(0, end - first)

    // Walk both sorted lists once. If two clicks share a match window at a
    // fractional bar boundary, leave the peak for the closer click.
    let peak = first
    let clickCount = 0
    for (const { timeS } of clicks) {
        if (timeS >= endS - 1e-6) break
        clickCount++
        if (peak >= end) continue
        let t = peakTimes[peak] ?? Infinity
        while (peak + 1 < end) {
            const later = peakTimes[peak + 1] ?? Infinity
            if (Math.abs(later - timeS) >= Math.abs(t - timeS)) break
            t = later
            peak++
        }
        const distance = Math.abs(t - timeS)
        if (distance > matchTol) continue
        const next = clicks[clickCount]?.timeS
        if (next !== undefined && next < endS - 1e-6 && Math.abs(t - next) < distance) continue
        peak++

        errorsMs.push(distance * 1000)
    }

    return {
        downbeatMismatch: downbeatMismatch(model, anchor, startS, endS, matchTol),
        matchedBeats: errorsMs.length,
        clickCount,
        peakCount,
        medianErrorMs: errorsMs.length ? Math.round(sortedMedian(errorsMs) * 10) / 10 : null,
    }
}

const fitCoverage = ({ matchedBeats, clickCount, peakCount }: FitSectionSummary) =>
    matchedBeats / Math.max(clickCount, peakCount, 1)

const coversPulse = (line: Line, count: number) =>
    line.coverage >= MIN_FIT_COVERAGE && line.kept >= MIN_FIT_COVERAGE * count

const chooseBestLevelLine = (
    model: CachedTimingModel,
    pt: Float64Array,
    pw: Float64Array,
    line: Line,
    anchor: TimingAnchor,
    anchorT: number,
    bars: MeasuredBars | null,
    hint: TempoHint,
): Line => {
    const baseBpm = lineBpm(line)
    const refit = (factor: number, origin: number) => {
        if (factor === 1) return line
        const period = line.period / factor
        return fitAt(pt, pw, origin, period, line.lo, line.hi) ?? { ...line, origin, period }
    }
    const preferred = meterFactor(baseBpm, anchor, bars, hint)
    if (preferred !== undefined) {
        // Only some of the detected pulses land on chart beats.
        const bar = barsMatch(bars, baseBpm * preferred, anchor.meter) ? bars?.firstS : undefined
        const origin = Number.isInteger(preferred)
            ? line.origin
            : alignOffset(line.origin, line.period, bar ?? anchorT)
        return refit(preferred, origin)
    }
    // Weak offbeats can favor double tempo even when the chart and most peaks agree.
    const untimed = hint === 'default'
    const plausible = untimed ? baseBpm >= 50 && baseBpm <= 240 : nearTempo(baseBpm, anchor.bpm)
    if (plausible && coversPulse(line, pt.length)) return line

    let bestScore = Number.NEGATIVE_INFINITY
    let bestDistance = Infinity
    let bestFactor = 1
    let origin = line.origin
    for (const factor of FACTORS) {
        const bpm = baseBpm * factor
        const matchesTempo = !untimed && Math.abs(bpm / anchor.bpm - 1) <= LEVEL_MATCH_TOLERANCE
        // Add copies the previous BPM. A very fast or slow passage can start at the marker.
        const measuredPulse = hint === 'inherited' && factor === 1
        if ((bpm < 50 || bpm > 240) && !matchesTempo && !measuredPulse) continue
        const [score, phase] = levelEvidence(model.beat, line, factor, beatCal, latencyS)
        const distance = Math.abs(Math.log2(untimed ? factor : bpm / anchor.bpm))
        if (
            score > bestScore + TIE_EPS ||
            (Math.abs(score - bestScore) <= TIE_EPS && distance < bestDistance)
        ) {
            bestScore = score
            bestDistance = distance
            bestFactor = factor
            origin = phase
        }
    }
    return refit(bestFactor, origin)
}

// At zero on an empty chart, leave room for a pickup before the first downbeat.
const barLimit = (draft: TimingDraft, hasContent: boolean) =>
    !hasContent && draft.offset === 0 ? MAX_LEAD_PAD_S : Infinity

// Choose the nearest repetition without crossing the limit.
const alignOffset = (origin: number, step: number, reference: number, limit?: number) => {
    let time = origin + Math.round((reference - origin) / step) * step
    if (limit !== undefined && time > limit) time -= Math.ceil((time - limit) / step) * step
    // Counting back by beats and by bars can differ by a rounding error on the second Fit.
    return Math.abs(time - reference) <= TIME_EPS ? reference : normalizeOffset(time)
}

// Allow a beat just before the entered offset, without fitting the count-in.
const fitStart = (timeS: number) => Math.max(0, timeS - BEAT_MATCH_WINDOW_S)

const solveAlignedSingleOffset = (
    model: CachedTimingModel,
    origin: number,
    bpm: number,
    meter: number,
    bars: MeasuredBars | null,
    durationS: number,
    referenceOffsetS: number,
    maxOffsetS?: number,
): number => {
    const period = 60 / bpm
    const barS = meter * period
    if (!(barS > 0)) return referenceOffsetS
    const lo = fitStart(referenceOffsetS)
    const confirmed = barsMatch(bars, bpm, meter)
    const firstBeat = model.beatPeakTimes[searchSorted(model.beatPeakTimes, lo)] ?? origin
    const step = Number.isInteger(meter) ? period : period / 2
    if (!confirmed) {
        // Without a bar phase, use the nearest beat. After a pickup in a
        // half-beat meter, either half of the beat may fit.
        if (Number.isInteger(meter))
            return alignOffset(origin, period, referenceOffsetS, maxOffsetS)
        const i = nearestIndex(model.beatPeakTimes, referenceOffsetS, period / 2)
        const beat = i === undefined ? firstBeat : (model.beatPeakTimes[i] ?? firstBeat)
        const phase = origin + roundHalfUp((beat - origin) / step) * step
        return alignOffset(phase, period, referenceOffsetS, maxOffsetS)
    }
    const rankPhases = Number.isInteger(meter) && meter >= 2 && meter <= 16
    const refT = rankPhases ? firstBeat : (bars?.firstS ?? firstBeat)
    let startS = origin + roundHalfUp((refT - origin) / step) * step
    if (!rankPhases) return alignOffset(startS, barS, referenceOffsetS, maxOffsetS)
    if (startS < 0) startS += Math.ceil(-startS / period) * period
    if (durationS > 0 && startS >= durationS) startS = 0

    const nBeats = Math.max(1, Math.min(20000, Math.ceil((durationS - startS) / period)))
    let firstBarS = startS
    if (model.bar.length > 0 && nBeats >= meter) {
        const barCal = DEFAULT_CALIBRATION.barPlatt
        const [, pBar] = sampleBeatBars(model.bar, startS, period, nBeats, latencyS, barCal)
        const [bi, bw] = barCountsFromPeaks(
            {
                times: model.barPeakTimes,
                probs: model.barPeakProbs,
            },
            startS,
            period,
            durationS,
        )
        const phase = voteBarPhase(bi, bw, pBar, meter, 0, nBeats)
        const candidate = startS + phase * period
        if (candidate < durationS - 1e-6) firstBarS = candidate
    }

    return alignOffset(firstBarS, barS, referenceOffsetS, maxOffsetS)
}

const noPeaks = { ok: false, reason: 'noPeaks' } as const

// The next tempo change may not have a marker yet. Extend the first steady
// pulse while it still explains most peaks and expected beats.
const fitFromMarker = (
    model: CachedTimingModel,
    pt: Float64Array,
    pw: Float64Array,
    anchor: TimingAnchor,
    anchorT: number,
    endS: number,
) => {
    const startS = fitStart(anchorT)
    let run: { line: Line; count: number; followsBars: boolean } | null = null
    for (let size = MIN_PEAKS; (run?.count ?? 0) < pt.length; size *= 2) {
        const times = pt.subarray(0, size)
        const weights = pw.subarray(0, size)
        const hi = pt[size - 1] ?? endS
        let next: Line | null = run
            ? fitAt(times, weights, run.line.origin, run.line.period, startS, hi)
            : fitQuick(times, weights, startS, hi, 4)
        // Stray peaks can distort the first estimate. Retry from scratch with
        // more peaks. Keep the shorter fit if the retry fails.
        if (Number.isInteger(anchor.meter) && (!next || !coversPulse(next, times.length))) {
            if (size === MIN_PEAKS && size < pt.length) continue
            if (run?.count !== MIN_PEAKS) break
            next = fitQuick(times, weights, startS, hi, 4)
        }
        if (!next) break
        const uniform: boolean = coversPulse(next, times.length)
        if (!uniform) {
            if (Number.isInteger(anchor.meter)) break
            // The last beat of a fractional bar is short. Check the clicks that
            // restart at each bar before giving up on this tempo.
            // Only the first section can set the offset from the opening pulse.
            const offset = anchor.beat === 0 ? (times[0] ?? anchorT) : anchorT
            const draft = { offset, anchors: [{ ...anchor, beat: 0, bpm: lineBpm(next) }] }
            const { matchedBeats, peakCount, clickCount } = checkFitWithModel(
                draft,
                0,
                model,
                Math.min(endS, hi + next.period / 4),
            )
            if (matchedBeats < MIN_FIT_COVERAGE * Math.max(peakCount, clickCount)) break
        }
        run = { line: next, count: times.length, followsBars: !uniform }
    }
    return run
}

export const previewFitSectionWithModel = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
    {
        lockLaterSections = false,
        hasContent = false,
    }: { lockLaterSections?: boolean; hasContent?: boolean } = {},
): FitResult => {
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) return noPeaks

    const first = sectionIndex === 0
    const safeDur = Math.max(0, Number.isFinite(durationS) ? durationS : model.beat.length / FPS)
    const { times } = targets(draft, lockLaterSections ? sectionIndex : Infinity)
    const anchorT = times[sectionIndex] ?? draft.offset
    const startS = fitStart(anchorT)
    const endS = Math.min(safeDur, times[sectionIndex + 1] ?? safeDur)
    if (endS <= anchorT) return noPeaks

    let [pt, pw] = slicePeaks(model.beatPeakTimes, model.beatPeakProbs, startS, endS)
    if (pt.length < 2) return noPeaks

    const prev = draft.anchors[sectionIndex - 1]
    const hint =
        first && hasDefaultTempo(draft, hasContent)
            ? 'default'
            : prev?.bpm === anchor.bpm
              ? 'inherited'
              : 'entered'

    // An entered BPM can confirm the opening pulse even when a later tempo
    // lasts longer. Otherwise check for a count-in at half or double tempo.
    const opening = fitFromMarker(model, pt, pw, anchor, anchorT, endS)
    const agrees = opening && hint === 'entered' && nearTempo(lineBpm(opening.line), anchor.bpm)
    const whole =
        opening && (!first || agrees)
            ? null
            : (fitGrown(pt, pw, startS, endS) ?? fitQuick(pt, pw, startS, endS, 4))
    const run = whole && coversPulse(whole, pt.length) ? null : opening
    const base = run?.line ?? whole
    if (run) {
        pt = pt.subarray(0, run.count)
        pw = pw.subarray(0, run.count)
    }
    const bars = measureBars(
        model.barPeakTimes,
        startS,
        run ? run.line.hi : endS - BEAT_MATCH_WINDOW_S,
    )
    let line = base
    if (base && !run?.followsBars) {
        line = chooseBestLevelLine(model, pt, pw, base, anchor, anchorT, bars, hint)
    } else if (!first && !base) {
        line = fitAt(pt, pw, pt[0] ?? anchorT, 60 / anchor.bpm, startS, endS)
    }
    if (!line) return noPeaks
    const { ks, ts, ws } = kept(pt, pw, line.origin, line.period)
    const [bpm, origin] =
        ks.length < 2
            ? [lineBpm(line), line.origin]
            : snapFree(line, ks, ts, ws, false, SNAP_MARGIN)
    const fittedBpm = clampBpm(bpm)
    let newStartS = anchorT
    let offset = draft.offset
    if (first) {
        const next = lockLaterSections ? times[1] : undefined
        const limit = next !== undefined ? next - MIN_SECTION_TIME_GAP_S : Infinity
        offset = solveAlignedSingleOffset(
            model,
            origin,
            fittedBpm,
            anchor.meter,
            // A nonzero offset can mark a pickup. Keep the chosen beat even
            // when the first downbeat is elsewhere. In a fractional meter
            // the bar phase also determines where the short beat falls.
            Number.isInteger(anchor.meter) && (hasContent || anchorT !== 0) ? null : bars,
            run?.line.hi ?? endS,
            anchorT,
            barsMatch(bars, fittedBpm, anchor.meter)
                ? Math.min(limit, barLimit(draft, hasContent))
                : limit,
        )
        // Detect sets the offset in whole milliseconds. Keep an existing fine
        // adjustment when Fit would move it by less than half a millisecond.
        const rounded = normalizeOffset(Math.round(offset * 1000) / 1000)
        if (Math.abs(offset - draft.offset) < 0.0005) offset = draft.offset
        else if (rounded <= limit) offset = rounded
    } else {
        const period = 60 / bpm
        const pulse = base && base.period < line.period ? period / 2 : period
        const tolerance = Math.max(KEEP_TOL * period, BEAT_MATCH_WINDOW_S + TIME_EPS)
        let aligned = alignOffset(origin, pulse, anchorT)
        if (!Number.isInteger(anchor.meter)) {
            const hasPulse = nearestIndex(pt, anchorT, tolerance) !== undefined
            if (bars && barsMatch(bars, bpm, anchor.meter)) {
                const beat = (anchorT - bars.firstS) / period
                // A change between downbeats needs a pulse at the marker.
                const grid = hasPulse ? 1 : anchor.meter
                aligned = bars.firstS + nearestGridOffset(beat, anchor.meter, grid) * period
            } else if (run?.followsBars && hasPulse) {
                // The clicks already matched across the short beat.
                aligned = anchorT
            }
        }
        // A near miss can still give a useful preview. Keep a close marker
        // and leave a choice between two pulses to the author.
        const error = Math.abs(aligned - anchorT)
        const reach = Math.min(DETECTED_RADIUS_S, pulse / 3) + TIME_EPS
        if (prev && error > BEAT_MATCH_WINDOW_S + TIME_EPS && error <= reach) {
            newStartS = aligned
        } else if (error > tolerance) return { ok: false, reason: 'offBeat' }
    }
    const applied = planFit(
        draft,
        sectionIndex,
        first ? offset : newStartS,
        fittedBpm,
        lockLaterSections,
        model.beatPeakTimes,
    )
    if (!applied.ok) return applied
    const index = applied.draft.anchors.findIndex((a) => a.id === anchor.id)
    const proposed = checkFitWithModel(applied.draft, index, model, safeDur, lockLaterSections)
    // An opening can confirm the entered BPM but shift a well-timed section
    // onto a different beat on the second Fit.
    const coverage = fitCoverage(proposed)
    if (hint === 'entered' && coverage < MIN_FIT_COVERAGE) {
        const current = checkFitWithModel(draft, sectionIndex, model, safeDur, lockLaterSections)
        const before = fitCoverage(current)
        const better =
            before > coverage ||
            (before === coverage &&
                current.medianErrorMs !== null &&
                current.medianErrorMs <= (proposed.medianErrorMs ?? Infinity))
        if (before >= MIN_FIT_COVERAGE || (!agrees && better)) {
            return {
                ok: true,
                sectionIndex,
                previewDraft: draft,
                fittedBpm: anchor.bpm,
                ...current,
            }
        }
    }

    return {
        ok: true,
        sectionIndex: index,
        previewDraft: applied.draft,
        fittedBpm: applied.draft.anchors[index]?.bpm ?? fittedBpm,
        ...proposed,
    }
}

export const canAutoReplaceDraftOnDetect = (
    draft: TimingDraft,
    hasContent: boolean,
    lastDetectedDraft?: TimingDraft | null,
): boolean => {
    return (
        (draft.offset === 0 &&
            draft.anchors.length === 1 &&
            hasDefaultTempo(draft, hasContent) &&
            draft.anchors[0]?.meter === defaultBpm.meter) ||
        (!!lastDetectedDraft && isTimingDraftEqual(draft, lastDetectedDraft))
    )
}

export const hasDefaultTempo = (draft: TimingDraft, hasContent: boolean): boolean => {
    // Setting the offset or accepting a later section first says nothing about the opening tempo.
    return !hasContent && draft.anchors[0]?.bpm === defaultBpm.bpm
}

type PlannedSuggestion = TimingSuggestion & {
    readonly plan: Plan
    readonly start: number
    readonly selectedId?: string
}

export const buildTimingSuggestions = (
    detected: DetectedTiming,
    draft: TimingDraft,
    {
        dismissedIds,
        hasContent = false,
    }: { dismissedIds?: ReadonlySet<string>; hasContent?: boolean } = {},
): PlannedSuggestion[] => {
    const { events } = detected
    const target = targets(draft)
    const draftTimes = target.times
    // Allow one frame of offset error until there are notes or events to move.
    const offsetTolerance = hasContent ? SUGGESTION_MATCH_TIME_S : 1 / FPS + TIME_EPS

    const out: PlannedSuggestion[] = []
    let lastTimeS: number | undefined
    let previous: TimingAnchor | undefined

    // The chart can start after one or more tempo changes in the intro.
    let first = 0
    while (
        first + 1 < events.length &&
        (events[first + 1]?.timeS ?? Infinity) <= draft.offset + SUGGESTION_MATCH_TIME_S
    )
        first++
    for (let k = first; k < events.length; k++) {
        const event = events[k]
        if (!event) continue
        const detTimeS = event.timeS
        const nextS = events[k + 1]?.timeS

        // The reader can default to four beats and cannot infer fractional meters.
        const updatesSectionIndex =
            k === first ? 0 : nearestIndex(draftTimes, detTimeS, SUGGESTION_MATCH_TIME_S)
        const index = updatesSectionIndex ?? findSectionIndexAtAudioS(draft, detTimeS, draftTimes)
        const section = target.anchors[index]
        if (!section) continue
        // New sections follow the last proposed meter in this span, in either review order.
        // A marker already in the chart starts with its own meter.
        const existing =
            updatesSectionIndex === undefined && previous?.id === section.id ? previous : section
        const measured = event.bars
        // An inserted change has no tempo of its own yet. Accepting a
        // previous suggestion must not change how we count its beats.
        const hint =
            updatesSectionIndex === undefined ||
            (updatesSectionIndex === 0 && hasDefaultTempo(draft, hasContent))
                ? 'default'
                : 'entered'
        const factor = meterFactor(event.bpm, existing, measured, hint)
        const interpreted = event.bpm * (factor ?? 1)
        // A few downbeats can confirm the existing meter. Require a majority to change it.
        const changeMeter =
            Number.isInteger(existing.meter) &&
            measured?.consistent &&
            barsMatch(measured, event.bpm, event.meter) &&
            !barsMatch(measured, interpreted, existing.meter)
        const detectedBpm = changeMeter ? event.bpm : interpreted
        const meter = changeMeter ? event.meter : existing.meter
        if (!isValidTimingBpm(detectedBpm)) continue
        let targetTimeS = detTimeS
        if (k === first && Number.isFinite(draft.offset)) {
            const confirmed = barsMatch(measured, detectedBpm, meter)
            // Moving beat zero by a whole beat moves every note. In a fractional
            // meter the bar phase also determines where the short beat falls.
            const useBars = confirmed && (!hasContent || !Number.isInteger(meter))
            // Missing alternate downbeats can leave two possible bar starts.
            const half =
                !Number.isInteger(meter) &&
                (factor === 0.5 || barsMatch(measured, detectedBpm, 2 * meter))
            const step = ((useBars ? meter : half ? 0.5 : 1) * 60) / detectedBpm
            // If the bar length changes, count back from the original downbeat.
            const changed = meter !== event.meter || detectedBpm !== event.bpm
            const head = changed && k === 0 ? detected.result.sections[0] : undefined
            let origin = head?.first_bar_s ?? head?.start_s ?? detTimeS
            if (changed && confirmed && measured) {
                const pulse = Math.min(
                    60 / event.bpm,
                    (Number.isInteger(meter) ? 60 : 30) / detectedBpm,
                )
                origin = alignOffset(origin, pulse, measured.firstS)
            }
            const next = Math.min(draftTimes[1] ?? Infinity, nextS ?? Infinity)
            const aligned = alignOffset(
                origin,
                step,
                draft.offset,
                useBars ? barLimit(draft, hasContent) : undefined,
            )
            // A pickup just before a change need not move back an entire bar.
            targetTimeS = aligned < next - SUGGESTION_MATCH_TIME_S ? aligned : draft.offset
        }

        const t = draftTimes[index]
        if (updatesSectionIndex !== undefined && index > 0 && t !== undefined) targetTimeS = t
        // The beat numbers depend on which earlier suggestions were accepted.
        // Count whole beats between the two times, tuning only for an adjacent end.
        const match =
            nextS === undefined
                ? undefined
                : nearestIndex(draftTimes, nextS, SUGGESTION_MATCH_TIME_S)
        const endS = match === undefined ? undefined : draftTimes[match]
        const alignedBpm =
            endS !== undefined && nextS !== undefined && Math.abs(endS - nextS) > TIME_EPS
                ? suggestedBpm(detectedBpm, targetTimeS, endS)
                : detectedBpm
        let bpm = match === index + 1 ? alignedBpm : detectedBpm
        if (updatesSectionIndex !== undefined) {
            if (t === undefined) continue
            // Compare the same beats at both ends. A small tempo difference
            // can put the last click well outside the tolerance of the first.
            const until = Math.min(
                draftTimes[index + 1] ?? Infinity,
                nextS ?? detected.result.sections.at(-1)?.end_s ?? targetTimeS,
            )
            const span = Math.max(0, until - targetTimeS)
            const shift = t - targetTimeS
            const matches = (proposed: number) => {
                const drift = proposed / existing.bpm - 1
                return (
                    Math.abs(drift) <= SUGGESTION_MATCH_BPM_REL_TOL &&
                    Math.abs(shift + span * drift) <= SUGGESTION_MATCH_TIME_S
                )
            }
            if (
                Math.abs(shift) <= offsetTolerance &&
                (matches(detectedBpm) || matches(alignedBpm))
            ) {
                if (existing.meter === meter) continue
                // A meter correction should leave the user's tempo and offset alone.
                bpm = existing.bpm
                targetTimeS = t
            }
        }

        if (t === undefined || lastTimeS === targetTimeS) continue
        const insert = updatesSectionIndex === undefined
        const start = insert
            ? join(section, t, targetTimeS, detected.beatPeaks)
            : { beat: section.beat }
        if (!start) continue
        const plan = completePlan(target, index, start, bpm, meter, targetTimeS, detected.beatPeaks)
        if (typeof plan === 'string') continue
        const id = `sec-${k}-${Math.round(detTimeS * 1000)}`
        lastTimeS = targetTimeS
        // Hiding this row must not change a later suggestion already playing.
        previous = { ...section, bpm, meter }
        if (dismissedIds?.has(id)) continue

        const current = target.indices?.[index] ?? index
        out.push({
            id,
            plan,
            start: insert ? current + 1 : current,
            selectedId: insert ? undefined : section.id,
            timeS: targetTimeS,
            bpm,
            meter,
            updatesSectionIndex: insert ? undefined : current,
        })
    }
    return out
}

// Preview and Use share the placement computed for this draft.
export const useTimingSuggestion = (draft: TimingDraft, suggestion: PlannedSuggestion) =>
    applyPlan(
        draft,
        suggestion.plan,
        suggestion.start,
        suggestion.selectedId ?? createTimingAnchorId(),
        suggestion.updatesSectionIndex === 0 ? suggestion.timeS : draft.offset,
    )

/**
 * Returns true when at least `minFraction` (default 50%) of `sectionIndex`'s audio span
 * is covered by `weakRegions`.
 */
export const isSectionInWeakRegion = (
    draft: TimingDraft,
    sectionIndex: number,
    weakRegions: readonly ReaderV2WeakRegion[],
    durationS: number,
    minFraction = WEAK_REGION_THRESHOLD,
): boolean => {
    if (weakRegions.length === 0 || !draft.anchors[sectionIndex]) return false
    const times = getAnchorTimesS(draft)
    const rawStart = times[sectionIndex] ?? draft.offset
    const rawEnd = getSectionEndTimeS(draft, sectionIndex, durationS)
    const startS = Math.max(0, rawStart)
    const endS = durationS > 0 ? Math.min(durationS, rawEnd) : rawEnd
    const spanS = endS - startS
    if (!(spanS > 0)) return false

    let covered = 0
    let through = startS
    for (const region of [...weakRegions].sort((a, b) => a.start_s - b.start_s)) {
        if (region.start_s >= endS) break
        const lo = Math.max(through, region.start_s)
        const hi = Math.min(endS, region.end_s)
        if (hi <= lo) continue
        covered += hi - lo
        through = hi
    }
    if (!covered) return false
    return covered / spanS >= minFraction - 1e-9
}
