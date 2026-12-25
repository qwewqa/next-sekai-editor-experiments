import { maxBeat } from '../../../chart/limits'
import { defaultTempoDetectAdjustments, mapReaderResultToChart } from '../../../tempoDetect/reader'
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
import type { ReaderV2Result, ReaderV2WeakRegion } from '../../../tempoDetect/types'
import type {
    CachedTimingModel,
    FitPreview,
    FitSectionKind,
    FitSectionSummary,
    TimingDraft,
    TimingEditResult,
    TimingSuggestion,
} from '../types'
import {
    addSection,
    MIN_SECTION_BEAT_GAP,
    MIN_SECTION_TIME_GAP_S,
    setBpm,
    setMeter,
    WHOLE_BEAT_SNAP_MODEL_TOL_S,
} from './draft'
import {
    findSectionIndexAtAudioS,
    getAnchorTimesS,
    getSectionEndTimeS,
    importMappedChartToTimingDraft,
    isTimingDraftEqual,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    normalizeOffset,
} from './math'
import { snapSuggestionBeat, SUGGESTION_HALF_BEAT_TOL_S } from './snap'

/**
 * Click-track noise floor at 50 fps (20 ms frame spacing). Worst-error callouts
 * at or below this threshold are hidden so routine 1-frame jitter is not flagged.
 */
export const WORST_ERROR_NOISE_FLOOR_MS = 25
export const SUGGESTION_MATCH_TIME_TOL_S = 0.05
export const SUGGESTION_MATCH_BPM_REL_TOL = 0.0005
export const WEAK_REGION_THRESHOLD = 0.5

const MAX_LEAD_PAD_S = 0.15
const MAX_MATCH_WINDOW_S = 0.15
const CANDIDATE_DUP_TOL_S = 0.5
const BEAT_EPS = 1e-9
const TIME_EPS = 1e-12

const beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)
const barCal = DEFAULT_CALIBRATION.barPlatt
const latencyS = DEFAULT_FROZEN_LATENCY_S

const clampBpm = (bpm: number): number => Math.min(MAX_TIMING_BPM, Math.max(MIN_TIMING_BPM, bpm))

const clampMaxBeat = (beat: number): number =>
    beat > maxBeat && beat <= maxBeat + BEAT_EPS ? maxBeat : beat

type CachedDetectedAnchors = {
    readonly anchors: readonly TimingDraft['anchors'][number][]
    readonly times: readonly number[]
    readonly confidences: readonly number[]
}

const detectedAnchorsCache = new WeakMap<ReaderV2Result, Map<number, CachedDetectedAnchors>>()

const getDetectedAnchors = (model: CachedTimingModel, safeDur: number): CachedDetectedAnchors => {
    const durKey = Math.round(safeDur * 1000)
    let byDur = detectedAnchorsCache.get(model.result)
    if (!byDur) {
        byDur = new Map()
        detectedAnchorsCache.set(model.result, byDur)
    }
    const cached = byDur.get(durKey)
    if (cached) return cached

    const mapped = mapReaderResultToChart(model.result, defaultTempoDetectAdjustments(), safeDur)
    const detectedDraft = importMappedChartToTimingDraft(mapped)
    const entry: CachedDetectedAnchors = {
        anchors: detectedDraft.anchors,
        times: getAnchorTimesS(detectedDraft),
        confidences: mapped.sections.map((section) => section.confidence),
    }
    byDur.set(durKey, entry)
    return entry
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
    referenceOffsetS?: number,
    maxOffsetS?: number,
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

    if (referenceOffsetS !== undefined && Number.isFinite(referenceOffsetS)) {
        const kBars = Math.round((referenceOffsetS - firstBarS) / barS)
        let aligned = firstBarS + kBars * barS
        if (maxOffsetS !== undefined && aligned >= maxOffsetS) {
            const back = Math.ceil((aligned - maxOffsetS) / barS)
            aligned -= back * barS
        }
        return normalizeOffset(aligned)
    }

    if (firstBarS <= MAX_LEAD_PAD_S) {
        return normalizeOffset(firstBarS)
    }
    const kBars = Math.max(0, Math.ceil(firstBarS / barS - 1e-9))
    return normalizeOffset(firstBarS - kBars * barS)
}

/**
 * Updates section 0's offset, BPM, and optional meter while optionally locking later section times.
 */
const applySectionZeroUpdate = (
    draft: TimingDraft,
    nextOffsetS: number,
    nextBpm: number,
    nextMeter: number | undefined,
    lockLaterSections: boolean,
): TimingEditResult => {
    const first = draft.anchors[0]
    if (!first || !isValidTimingBpm(nextBpm) || !Number.isFinite(nextOffsetS)) {
        return { ok: false, reason: 'bpmRange' }
    }
    const resolvedMeter =
        nextMeter !== undefined && isValidTimingMeter(nextMeter) ? nextMeter : first.meter
    const normOffset = normalizeOffset(nextOffsetS)

    if (draft.anchors.length === 1 || !lockLaterSections) {
        const times = getAnchorTimesS(draft)
        const nextAnchors = draft.anchors.slice()
        nextAnchors[0] = { ...first, bpm: nextBpm, meter: resolvedMeter }
        const nextDraft: TimingDraft = { offset: normOffset, anchors: nextAnchors }
        const nextTimes = getAnchorTimesS(nextDraft)
        const laterCount = Math.max(0, draft.anchors.length - 1)
        const deltaS = laterCount > 0 ? (nextTimes[1] ?? 0) - (times[1] ?? 0) : 0
        return {
            ok: true,
            draft: nextDraft,
            selectedId: first.id,
            later: { count: laterCount, deltaS, deltaBeats: 0 },
        }
    }

    const times = getAnchorTimesS(draft)
    const second = draft.anchors[1]
    const t1 = times[1]
    if (!second || t1 === undefined) {
        return { ok: false, reason: 'nextSection' }
    }
    const spanS = t1 - normOffset
    if (spanS < MIN_SECTION_TIME_GAP_S - TIME_EPS) {
        return { ok: false, reason: 'nextSection' }
    }

    let resolvedBpm = nextBpm
    let newB1 = (spanS * nextBpm) / 60
    const nearestWhole = Math.round(newB1)
    if (nearestWhole >= MIN_SECTION_BEAT_GAP && nearestWhole <= maxBeat) {
        const errS = Math.abs(newB1 - nearestWhole) * (60 / nextBpm)
        if (errS <= WHOLE_BEAT_SNAP_MODEL_TOL_S + TIME_EPS) {
            const snappedBpm = (60 * nearestWhole) / spanS
            if (isValidTimingBpm(snappedBpm)) {
                resolvedBpm = snappedBpm
                newB1 = nearestWhole
            }
        }
    }

    const deltaBeats = newB1 - second.beat
    if (newB1 < MIN_SECTION_BEAT_GAP - BEAT_EPS) {
        return { ok: false, reason: 'nextSection' }
    }
    const last = draft.anchors[draft.anchors.length - 1]
    if (last && last.beat + deltaBeats > maxBeat + BEAT_EPS) {
        return { ok: false, reason: 'beatRange' }
    }

    const nextAnchors = draft.anchors.map((anchor, j) => {
        if (j === 0) return { ...anchor, bpm: resolvedBpm, meter: resolvedMeter }
        return { ...anchor, beat: clampMaxBeat(anchor.beat + deltaBeats) }
    })

    return {
        ok: true,
        draft: { offset: normOffset, anchors: nextAnchors },
        selectedId: first.id,
        later: { count: draft.anchors.length - 1, deltaS: 0, deltaBeats },
    }
}

/**
 * Preview-first cached-logits model fit (`< 5 ms`, zero worker re-inference) supporting
 * all sections:
 * - Section 0: fits both offset and BPM (respecting `lockLaterSections` on multi-section charts).
 * - Section `i > 0` (interior and last): holds `t_i` fixed, fits BPM via `fitHeld`, and applies
 *   it respecting `lockLaterSections` (with 10 ms whole-beat snap when locked).
 * Returns `null` when too few peaks exist to compute a fit.
 */
export const previewFitSectionWithModel = (
    draft: TimingDraft,
    sectionIndex: number,
    model: CachedTimingModel,
    durationS: number,
    lockLaterSections = false,
): FitPreview | null => {
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) return null

    const kind = getSectionFitKind(draft, sectionIndex)
    const safeDur = Math.max(0, Number.isFinite(durationS) ? durationS : model.frames / 50)
    const { beat: beatF64, bar: barF64 } = sanitizeInputs({
        beat: model.beat,
        bar: model.bar,
    })

    if (sectionIndex === 0) {
        const endS = getSectionEndTimeS(draft, 0, safeDur)
        let [pt, pw] = slicePeaks(model.beatPeakTimes, model.beatPeakProbs, 0, endS)
        if (pt.length < 4) {
            const soft = findPeaksRawLogit(beatF64, beatCal, 0.0, latencyS, 'centroid')
            ;[pt, pw] = slicePeaks(soft.times, soft.probs, 0, endS)
        }
        const baseLine = fitGrown(pt, pw, 0, endS) ?? fitQuick(pt, pw, 0, endS, 4)
        if (!baseLine) return null

        const leveled = chooseBestLevelLine(beatF64, pt, pw, baseLine)
        const { ks, ts, ws } = kept(pt, pw, leveled.origin, leveled.period)
        const [rawBpm, origin] =
            ks.length >= 2
                ? snapFree(leveled, ks, ts, ws, false, SNAP_MARGIN)
                : [lineBpm(leveled), leveled.origin]
        const fittedBpm = clampBpm(rawBpm)
        const nextSectionTime = lockLaterSections ? getAnchorTimesS(draft)[1] : undefined
        const maxOffsetS =
            nextSectionTime !== undefined ? nextSectionTime - MIN_SECTION_TIME_GAP_S : undefined
        const fittedOffset = solveAlignedSingleOffset(
            barF64,
            model,
            origin,
            fittedBpm,
            anchor.meter,
            endS,
            draft.offset,
            maxOffsetS,
        )

        const applied = applySectionZeroUpdate(
            draft,
            fittedOffset,
            fittedBpm,
            anchor.meter,
            lockLaterSections,
        )
        if (!applied.ok) return null

        const stats = evaluateSectionResiduals(applied.draft, 0, model, safeDur)
        const resolvedBpm = applied.draft.anchors[0]?.bpm ?? fittedBpm
        return {
            kind,
            sectionIndex: 0,
            previewDraft: applied.draft,
            fittedBpm: resolvedBpm,
            fittedOffsetS: applied.draft.offset,
            startDeltaMs: (applied.draft.offset - draft.offset) * 1000,
            ...stats,
        }
    }

    const times = getAnchorTimesS(draft)
    const anchorT = times[sectionIndex] ?? draft.offset
    const endS = getSectionEndTimeS(draft, sectionIndex, safeDur)
    if (endS <= anchorT) return null

    let [pt, pw] = slicePeaks(model.beatPeakTimes, model.beatPeakProbs, anchorT - 0.1, endS)
    if (pt.length < 2) {
        const soft = findPeaksRawLogit(beatF64, beatCal, 0.0, latencyS, 'centroid')
        ;[pt, pw] = slicePeaks(soft.times, soft.probs, anchorT - 0.1, endS)
    }
    if (pt.length < 2) return null

    const freeLine = fitGrown(pt, pw, anchorT, endS) ?? fitQuick(pt, pw, anchorT, endS, 4)
    const p0 = freeLine ? freeLine.period : 60 / anchor.bpm
    const held = fitHeld(pt, pw, anchorT, p0, anchorT, endS)
    if (!held) return null

    const { ks } = kept(pt, pw, held.origin, held.period)
    const snapTol = SNAP_MARGIN * Math.min(SNAP_BEATS * held.period, SNAP_S)
    const snapped = snapHeld(held, ks, anchorT, snapTol)
    const fittedBpm = clampBpm(snapped ?? lineBpm(held))

    const applied = setBpm(draft, sectionIndex, fittedBpm, lockLaterSections, {
        snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
    })
    if (!applied.ok) return null

    const stats = evaluateSectionResiduals(applied.draft, sectionIndex, model, safeDur)
    const resolvedBpm = applied.draft.anchors[sectionIndex]?.bpm ?? fittedBpm
    return {
        kind,
        sectionIndex,
        previewDraft: applied.draft,
        fittedBpm: resolvedBpm,
        startDeltaMs: 0,
        ...stats,
    }
}

/**
 * Returns true when running Detect may directly replace `draft` without losing manual work:
 * either the chart has no notes and a single section, or `draft` matches the last Detect result.
 */
export const canAutoReplaceDraftOnDetect = (
    draft: TimingDraft,
    hasNotes: boolean,
    lastDetectedDraft?: TimingDraft | null,
): boolean => {
    if (!hasNotes && draft.anchors.length === 1) return true
    if (lastDetectedDraft && isTimingDraftEqual(draft, lastDetectedDraft)) return true
    return false
}

/**
 * Builds the unified sorted list of model suggestions for an edited draft:
 * - Detected sections that do not already match an existing section within 50 ms and 0.05% BPM
 *   (anchoring Section 1 modulo its bar duration near `draft.offset`, and reconciling short-section
 *   10 ms whole-beat lock-snap span drift so accepted suggestions disappear cleanly).
 * - Unmatched `change_candidates` more than 0.5 s from any existing section or emitted section suggestion.
 * Filters out any suggestion IDs present in `dismissedIds`.
 */
export const buildTimingSuggestions = (
    model: CachedTimingModel,
    draft: TimingDraft,
    durationS: number,
    dismissedIds?: ReadonlySet<string>,
): TimingSuggestion[] => {
    const safeDur = Math.max(0, Number.isFinite(durationS) ? durationS : model.frames / 50)
    const detected = getDetectedAnchors(model, safeDur)
    const detectedTimes = detected.times
    const draftTimes = getAnchorTimesS(draft)

    const out: TimingSuggestion[] = []
    const emittedTimes: number[] = []

    for (let k = 0; k < detected.anchors.length; k++) {
        const detAnchor = detected.anchors[k]
        const detTimeS = detectedTimes[k]
        if (!detAnchor || detTimeS === undefined || !isValidTimingBpm(detAnchor.bpm)) continue

        let targetTimeS = detTimeS
        if (k === 0 && Number.isFinite(draft.offset)) {
            const detBarS = (detAnchor.meter * 60) / detAnchor.bpm
            if (detBarS > 0) {
                const shiftBars = Math.round((draft.offset - detTimeS) / detBarS)
                targetTimeS = normalizeOffset(detTimeS + shiftBars * detBarS)
                const nextDraftT = draftTimes[1]
                if (
                    nextDraftT !== undefined &&
                    targetTimeS >= nextDraftT - MIN_SECTION_TIME_GAP_S
                ) {
                    const back = Math.ceil(
                        (targetTimeS - (nextDraftT - MIN_SECTION_TIME_GAP_S)) / detBarS,
                    )
                    targetTimeS = normalizeOffset(targetTimeS - back * detBarS)
                }
            }
        }

        const alreadyPresent = draft.anchors.some((existing, j) => {
            const t = draftTimes[j]
            if (t === undefined) return false
            if (Math.abs(t - targetTimeS) > SUGGESTION_MATCH_TIME_TOL_S) return false
            const relBpm = Math.abs(existing.bpm - detAnchor.bpm) / Math.max(1e-6, existing.bpm)
            if (relBpm <= SUGGESTION_MATCH_BPM_REL_TOL) return true
            const nextT = draftTimes[j + 1]
            if (nextT !== undefined) {
                const spanS = nextT - t
                if (spanS > 0 && relBpm <= 0.02) {
                    const spanDriftS =
                        Math.abs(spanS * (existing.bpm - detAnchor.bpm)) / detAnchor.bpm
                    if (spanDriftS <= WHOLE_BEAT_SNAP_MODEL_TOL_S + 1e-6) return true
                }
            }
            return false
        })
        if (alreadyPresent) continue

        let updatesSectionIndex: number | undefined
        if (k === 0) {
            updatesSectionIndex = 0
        } else {
            let bestDist = SUGGESTION_MATCH_TIME_TOL_S
            for (let j = 0; j < draftTimes.length; j++) {
                const d = Math.abs((draftTimes[j] ?? 0) - targetTimeS)
                if (d <= bestDist) {
                    bestDist = d
                    updatesSectionIndex = j
                }
            }
        }

        const id = `sec-${k}-${Math.round(detTimeS * 1000)}`
        emittedTimes.push(targetTimeS)
        if (dismissedIds?.has(id)) continue

        out.push({
            id,
            source: 'section',
            timeS: targetTimeS,
            bpm: Number(detAnchor.bpm.toFixed(3)),
            meter: detAnchor.meter,
            confidence: detected.confidences[k] ?? model.result.confidence,
            updatesSectionIndex,
        })
    }

    for (const candidate of model.result.change_candidates) {
        if (!Number.isFinite(candidate.t_s) || !isValidTimingBpm(candidate.new_bpm)) continue
        if (draftTimes.some((t) => Math.abs(t - candidate.t_s) <= CANDIDATE_DUP_TOL_S)) continue
        if (emittedTimes.some((t) => Math.abs(t - candidate.t_s) <= CANDIDATE_DUP_TOL_S)) continue

        const id = `cand-${Math.round(candidate.t_s * 1000)}-${Math.round(candidate.new_bpm * 10)}`
        if (dismissedIds?.has(id)) continue

        const enclosingIdx = findSectionIndexAtAudioS(draft, candidate.t_s)
        const enclosing = draft.anchors[enclosingIdx]
        const meter = enclosing?.meter ?? 4

        out.push({
            id,
            source: 'candidate',
            timeS: candidate.t_s,
            bpm: Number(candidate.new_bpm.toFixed(3)),
            meter,
            previousBpm: candidate.old_bpm,
            confidence: candidate.score,
        })
    }

    out.sort((a, b) => a.timeS - b.timeS)
    return out
}

/**
 * Applies a model suggestion while always locking later section audio times, so accepting
 * multiple suggestions in any order yields consistent downstream audio alignment.
 */
export const useTimingSuggestion = (
    draft: TimingDraft,
    suggestion: TimingSuggestion,
): TimingEditResult => {
    const cleanBpm = Number(suggestion.bpm.toFixed(3))
    if (!isValidTimingBpm(cleanBpm) || !Number.isFinite(suggestion.timeS)) {
        return { ok: false, reason: 'bpmRange' }
    }

    const times = getAnchorTimesS(draft)

    // Check if this updates section 0 or an existing section within 50 ms.
    let targetIdx: number | undefined
    if (
        suggestion.updatesSectionIndex !== undefined &&
        suggestion.updatesSectionIndex >= 0 &&
        suggestion.updatesSectionIndex < draft.anchors.length
    ) {
        const idx = suggestion.updatesSectionIndex
        if (
            idx === 0 ||
            Math.abs((times[idx] ?? 0) - suggestion.timeS) <= SUGGESTION_MATCH_TIME_TOL_S
        ) {
            targetIdx = idx
        }
    }
    if (targetIdx === undefined) {
        let bestDist = SUGGESTION_MATCH_TIME_TOL_S
        for (let j = 0; j < times.length; j++) {
            const d = Math.abs((times[j] ?? 0) - suggestion.timeS)
            if (d <= bestDist) {
                bestDist = d
                targetIdx = j
            }
        }
    }

    if (targetIdx === 0) {
        return applySectionZeroUpdate(draft, suggestion.timeS, cleanBpm, suggestion.meter, true)
    }

    if (targetIdx !== undefined) {
        let working = draft
        if (isValidTimingMeter(suggestion.meter)) {
            const meterRes = setMeter(working, targetIdx, suggestion.meter)
            if (meterRes.ok) working = meterRes.draft
        }
        return setBpm(working, targetIdx, cleanBpm, true, {
            snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
        })
    }

    const placement = snapSuggestionBeat(draft, suggestion.timeS, SUGGESTION_HALF_BEAT_TOL_S, times)
    const added = addSection(draft, placement.beat)
    if (!added.ok) {
        if (added.reason === 'sameBeat') {
            const existingIdx = draft.anchors.findIndex(
                (a) => Math.abs(a.beat - placement.beat) < MIN_SECTION_BEAT_GAP,
            )
            if (existingIdx === 0) {
                return applySectionZeroUpdate(
                    draft,
                    suggestion.timeS,
                    cleanBpm,
                    suggestion.meter,
                    true,
                )
            }
            if (existingIdx > 0) {
                let working = draft
                if (isValidTimingMeter(suggestion.meter)) {
                    const meterRes = setMeter(working, existingIdx, suggestion.meter)
                    if (meterRes.ok) working = meterRes.draft
                }
                return setBpm(working, existingIdx, cleanBpm, true, {
                    snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
                })
            }
        }
        return added
    }

    const newIdx = added.draft.anchors.findIndex((a) => a.id === added.selectedId)
    if (newIdx < 0) return { ok: false, reason: 'beatRange' }

    let working = added.draft
    if (isValidTimingMeter(suggestion.meter)) {
        const meterRes = setMeter(working, newIdx, suggestion.meter)
        if (meterRes.ok) working = meterRes.draft
    }
    return setBpm(working, newIdx, cleanBpm, true, {
        snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
    })
}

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

    const clipped: [number, number][] = []
    for (const region of weakRegions) {
        const lo = Math.max(startS, region.start_s)
        const hi = Math.min(endS, region.end_s)
        if (hi > lo) clipped.push([lo, hi])
    }
    if (clipped.length === 0) return false

    clipped.sort((a, b) => a[0] - b[0])
    let covered = 0
    let curLo = clipped[0]?.[0] ?? 0
    let curHi = clipped[0]?.[1] ?? 0
    for (let i = 1; i < clipped.length; i++) {
        const nextLo = clipped[i]?.[0] ?? 0
        const nextHi = clipped[i]?.[1] ?? 0
        if (nextLo <= curHi) {
            curHi = Math.max(curHi, nextHi)
        } else {
            covered += curHi - curLo
            curLo = nextLo
            curHi = nextHi
        }
    }
    covered += curHi - curLo
    return covered / spanS >= minFraction - 1e-9
}
