import { barCountsFromPeaks, rankBarPhases, sampleBeatBars } from '../../../tempoDetect/reader/bars'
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
    fitHeld,
    fitQuick,
    kept,
    lineBpm,
    SNAP_BEATS,
    SNAP_S,
    snapFree,
    snapHeld,
    type Line,
} from '../../../tempoDetect/reader/fit'
import {
    findPeaksRawLogit,
    Platt,
    roundHalfUp,
    sanitizeInputs,
    searchSorted,
    sortedMedian,
    TIE_EPS,
} from '../../../tempoDetect/reader/primitives'
import { levelEvidence } from '../../../tempoDetect/reader/tempo'
import type { ReaderV2ChangeCandidate } from '../../../tempoDetect/types'
import type { CachedTimingModel, FitSectionKind, FitSectionSummary, TimingDraft } from '../types'
import { setFlagBpm, splitAtAudioS } from './draft'
import {
    getAnchorTimesS,
    getSectionEndTimeS,
    isValidTimingBpm,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    normalizeOffset,
} from './math'

/**
 * Click-track noise floor at 50 fps (20 ms frame spacing). Worst-error callouts
 * at or below this threshold are hidden so routine 1-frame jitter is not flagged.
 */
export const WORST_ERROR_NOISE_FLOOR_MS = 25

const MAX_LEAD_PAD_S = 0.15
const MAX_MATCH_WINDOW_S = 0.15
const CANDIDATE_DUP_TOL_S = 0.5

const beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)
const barCal = DEFAULT_CALIBRATION.barPlatt
const latencyS = DEFAULT_FROZEN_LATENCY_S

const clampBpm = (bpm: number): number => Math.min(MAX_TIMING_BPM, Math.max(MIN_TIMING_BPM, bpm))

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

const getSectionFitKind = (draft: TimingDraft, sectionIndex: number): FitSectionKind => {
    if (draft.anchors.length <= 1) return 'single'
    return sectionIndex === draft.anchors.length - 1 ? 'last' : 'interior'
}

type ResidualStats = {
    readonly matchedBeats: number
    readonly medianErrorMs: number | null
    readonly worstErrorMs: number | null
    readonly worstErrorTimeS: number | null
    readonly showWorstError: boolean
}

const evaluateSectionResiduals = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
): ResidualStats => {
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) {
        return {
            matchedBeats: 0,
            medianErrorMs: null,
            worstErrorMs: null,
            worstErrorTimeS: null,
            showWorstError: false,
        }
    }

    const times = getAnchorTimesS(draft)
    const startS = times[sectionIndex] ?? draft.offset
    const endS = getSectionEndTimeS(draft, sectionIndex, durationS)
    const period = 60 / anchor.bpm
    const peakTimes = model.beatPeakTimes
    const peakCount = peakTimes.length

    if (peakCount === 0 || !(period > 0) || endS <= startS) {
        return {
            matchedBeats: 0,
            medianErrorMs: null,
            worstErrorMs: null,
            worstErrorTimeS: null,
            showWorstError: false,
        }
    }

    const matchTol = Math.min(0.25 * period, MAX_MATCH_WINDOW_S)
    const kStart = startS < 0 ? Math.ceil(-startS / period - 1e-9) : 0
    const maxBeats = Math.min(20000, Math.floor((endS - startS) / period + 1e-9))

    const errorsMs: number[] = []
    let worstErrorMs = -1
    let worstErrorTimeS: number | null = null

    for (let k = kStart; k <= maxBeats; k++) {
        const gridT = startS + k * period
        if (gridT > endS + 1e-6) break
        if (gridT < -1e-6) continue

        const idx = searchSorted(peakTimes, gridT)
        let bestDist = Number.POSITIVE_INFINITY
        if (idx < peakCount) {
            bestDist = Math.min(bestDist, Math.abs((peakTimes[idx] ?? 0) - gridT))
        }
        if (idx > 0) {
            bestDist = Math.min(bestDist, Math.abs((peakTimes[idx - 1] ?? 0) - gridT))
        }
        if (bestDist <= matchTol) {
            const errMs = bestDist * 1000
            errorsMs.push(errMs)
            if (errMs > worstErrorMs) {
                worstErrorMs = errMs
                worstErrorTimeS = gridT
            }
        }
    }

    if (errorsMs.length === 0) {
        return {
            matchedBeats: 0,
            medianErrorMs: null,
            worstErrorMs: null,
            worstErrorTimeS: null,
            showWorstError: false,
        }
    }

    const medianErrorMs = Math.round(sortedMedian(Float64Array.from(errorsMs)) * 10) / 10
    const roundedWorst = Math.round(worstErrorMs * 10) / 10
    return {
        matchedBeats: errorsMs.length,
        medianErrorMs,
        worstErrorMs: roundedWorst,
        worstErrorTimeS,
        showWorstError: roundedWorst > WORST_ERROR_NOISE_FLOOR_MS,
    }
}

/**
 * Evaluates beat-grid timing residuals against cached model peaks without mutating `draft`.
 */
export const checkFitWithModel = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
): FitSectionSummary => {
    const kind = getSectionFitKind(draft, sectionIndex)
    const stats = evaluateSectionResiduals(draft, sectionIndex, model, durationS)
    return {
        kind,
        sectionIndex,
        ...stats,
    }
}

const chooseBestLevelLine = (
    beatF64: Float64Array,
    pt: Float64Array,
    pw: Float64Array,
    line: Line,
): Line => {
    const baseBpm = lineBpm(line)
    const candidates = [0.5, 1.0, 2.0].filter((f) => {
        const scaled = baseBpm * f
        return scaled >= 50 && scaled <= 240
    })
    const factors = candidates.length > 0 ? candidates : [1.0]

    let bestScore = Number.NEGATIVE_INFINITY
    let bestLine = line
    for (const f of factors) {
        const [ev, origin] = levelEvidence(beatF64, line, f, beatCal, latencyS)
        const cand =
            Math.abs(f - 1.0) <= 1e-9
                ? line
                : (fitAt(pt, pw, origin, line.period / f, line.lo, line.hi) ?? {
                      origin,
                      period: line.period / f,
                      sigma: line.sigma,
                      kept: line.kept,
                      coverage: line.coverage,
                      cost: line.cost,
                      lo: line.lo,
                      hi: line.hi,
                  })
        if (ev > bestScore + TIE_EPS) {
            bestScore = ev
            bestLine = cand
        }
    }
    return bestLine
}

const solveAlignedSingleOffset = (
    barF64: Float64Array,
    model: CachedTimingModel,
    origin: number,
    bpm: number,
    meter: number,
    durationS: number,
): number => {
    const period = 60 / bpm
    const safeMeter = Number.isInteger(meter) && meter >= 2 && meter <= 16 ? meter : 4
    const barS = safeMeter * period
    const refT = model.beatPeakTimes[0] ?? 0
    let startS = origin + roundHalfUp((refT - origin) / period) * period
    if (startS < 0) startS += Math.ceil(-startS / period) * period
    if (durationS > 0 && startS >= durationS) startS = 0

    const nBeats = Math.max(1, Math.min(20000, Math.ceil((durationS - startS) / period)))
    let firstBarS = startS
    if (barF64.length > 0 && nBeats >= safeMeter) {
        const [zBar, pBar] = sampleBeatBars(barF64, startS, period, nBeats, latencyS, barCal)
        const [bi, bw] = barCountsFromPeaks(
            {
                times: model.barPeakTimes,
                probs: model.barPeakProbs,
                logits: new Float64Array(model.barPeakTimes.length),
            },
            startS,
            period,
            durationS,
        )
        const votes = new Float64Array(safeMeter)
        let voteSum = 0
        for (let i = 0; i < bi.length; i++) {
            const k = bi[i] ?? 0
            if (k >= 0 && k < nBeats) {
                const r = ((k % safeMeter) + safeMeter) % safeMeter
                const w = bw[i] ?? 0
                votes[r] = (votes[r] ?? 0) + w
                voteSum += w
            }
        }
        if (voteSum <= 0) {
            for (let k = 0; k < Math.min(nBeats, pBar.length); k++) {
                const r = k % safeMeter
                votes[r] = (votes[r] ?? 0) + (pBar[k] ?? 0)
            }
        }
        let bestPhase = 0
        for (let r = 1; r < safeMeter; r++) {
            if ((votes[r] ?? 0) > (votes[bestPhase] ?? 0) + TIE_EPS) bestPhase = r
        }
        const [, , , phaseCands] = rankBarPhases(
            zBar,
            pBar,
            bi,
            bw,
            safeMeter,
            0,
            nBeats,
            startS,
            period,
            durationS,
            bestPhase,
        )
        const primary = phaseCands[0]
        if (primary?.first_bar_s !== null && primary?.first_bar_s !== undefined) {
            firstBarS = primary.first_bar_s
        }
    }

    if (firstBarS <= MAX_LEAD_PAD_S) {
        return normalizeOffset(firstBarS)
    }
    const kBars = Math.max(0, Math.ceil(firstBarS / barS - 1e-9))
    return normalizeOffset(firstBarS - kBars * barS)
}

/**
 * Interactive cached-logits model fit (`< 5 ms`, zero worker re-inference):
 * - Single-flag chart (`anchors.length === 1`): fits both `offset` and `bpm_0`.
 * - Last flag in a multi-flag chart: holds `t_last` fixed and fits `bpm_last`.
 * - Interior flag: both endpoints & beats are already constrained, so returns check-only residuals.
 */
export const fitSectionWithModel = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
): FitSectionSummary => {
    const kind = getSectionFitKind(draft, sectionIndex)
    const anchor = draft.anchors[sectionIndex]
    if (!anchor || kind === 'interior') {
        return checkFitWithModel(draft, sectionIndex, model, durationS)
    }

    const safeDur = Math.max(0, Number.isFinite(durationS) ? durationS : model.frames / 50)
    const { beat: beatF64, bar: barF64 } = sanitizeInputs({
        beat: model.beat,
        bar: model.bar,
    })

    if (kind === 'single') {
        let [pt, pw] = slicePeaks(model.beatPeakTimes, model.beatPeakProbs, 0, safeDur)
        if (pt.length < 4) {
            const soft = findPeaksRawLogit(beatF64, beatCal, 0.0, latencyS, 'centroid')
            ;[pt, pw] = slicePeaks(soft.times, soft.probs, 0, safeDur)
        }
        const baseLine = fitGrown(pt, pw, 0, safeDur) ?? fitQuick(pt, pw, 0, safeDur, 4)
        if (!baseLine) {
            return checkFitWithModel(draft, sectionIndex, model, safeDur)
        }
        const leveled = chooseBestLevelLine(beatF64, pt, pw, baseLine)
        const { ks, ts, ws } = kept(pt, pw, leveled.origin, leveled.period)
        const [rawBpm, origin] =
            ks.length >= 2
                ? snapFree(leveled, ks, ts, ws, false, SNAP_MARGIN)
                : [lineBpm(leveled), leveled.origin]
        const fittedBpm = clampBpm(rawBpm)
        const fittedOffset = solveAlignedSingleOffset(
            barF64,
            model,
            origin,
            fittedBpm,
            anchor.meter,
            safeDur,
        )
        const updatedDraft: TimingDraft = {
            offset: fittedOffset,
            anchors: [{ ...anchor, bpm: fittedBpm }],
        }
        const stats = evaluateSectionResiduals(updatedDraft, 0, model, safeDur)
        return {
            kind: 'single',
            sectionIndex: 0,
            updatedDraft,
            ...stats,
        }
    }

    // Last flag in multi-flag chart: hold anchor timestamp fixed, solve BPM only.
    const times = getAnchorTimesS(draft)
    const anchorT = times[sectionIndex] ?? draft.offset
    const endS = Math.max(anchorT, safeDur)
    let [pt, pw] = slicePeaks(model.beatPeakTimes, model.beatPeakProbs, anchorT - 0.1, endS)
    if (pt.length < 2) {
        const soft = findPeaksRawLogit(beatF64, beatCal, 0.0, latencyS, 'centroid')
        ;[pt, pw] = slicePeaks(soft.times, soft.probs, anchorT - 0.1, endS)
    }
    if (pt.length < 2) {
        return checkFitWithModel(draft, sectionIndex, model, safeDur)
    }

    const freeLine = fitGrown(pt, pw, anchorT, endS) ?? fitQuick(pt, pw, anchorT, endS, 4)
    const p0 = freeLine ? freeLine.period : 60 / anchor.bpm
    const held = fitHeld(pt, pw, anchorT, p0, anchorT, endS)
    if (!held) {
        return checkFitWithModel(draft, sectionIndex, model, safeDur)
    }

    const { ks } = kept(pt, pw, held.origin, held.period)
    const snapTol = SNAP_MARGIN * Math.min(SNAP_BEATS * held.period, SNAP_S)
    const snapped = snapHeld(held, ks, anchorT, snapTol)
    const fittedBpm = clampBpm(snapped ?? lineBpm(held))

    const nextAnchors = draft.anchors.slice()
    nextAnchors[sectionIndex] = { ...anchor, bpm: fittedBpm }
    const updatedDraft: TimingDraft = {
        offset: draft.offset,
        anchors: nextAnchors,
    }
    const stats = evaluateSectionResiduals(updatedDraft, sectionIndex, model, safeDur)
    return {
        kind: 'last',
        sectionIndex,
        updatedDraft,
        ...stats,
    }
}

/**
 * Returns model-detected tempo-change candidates that are not already represented
 * by a flag within `minDistanceS` of their timestamp in `draft`.
 */
export const getVisibleChangeCandidates = (
    model: CachedTimingModel,
    draft: TimingDraft,
    minDistanceS = CANDIDATE_DUP_TOL_S,
): ReaderV2ChangeCandidate[] => {
    const anchorTimes = getAnchorTimesS(draft)
    return model.result.change_candidates.filter(
        (candidate) =>
            Number.isFinite(candidate.t_s) &&
            isValidTimingBpm(candidate.new_bpm) &&
            !anchorTimes.some((t) => Math.abs(t - candidate.t_s) <= minDistanceS),
    )
}

export type AcceptCandidateResult = {
    readonly draft: TimingDraft
    readonly anchorId: string
}

/**
 * Accepts a hollow-tick change candidate by inserting a normal undoable flag at
 * the nearest beat to `candidate.t_s` and applying `candidate.new_bpm`.
 */
export const acceptChangeCandidate = (
    draft: TimingDraft,
    candidate: ReaderV2ChangeCandidate,
): AcceptCandidateResult | null => {
    if (!isValidTimingBpm(candidate.new_bpm)) return null
    const split = splitAtAudioS(draft, candidate.t_s)
    if (split.kind === 'invalid') return null
    const idx = split.draft.anchors.findIndex((a) => a.id === split.anchorId)
    if (idx < 0) return null
    const updated = setFlagBpm(split.draft, idx, candidate.new_bpm)
    if (!updated) return null
    return { draft: updated, anchorId: split.anchorId }
}
