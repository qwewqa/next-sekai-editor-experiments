import type {
    ReaderV2ChangeCandidate,
    ReaderV2Fallback,
    ReaderV2Join,
    ReaderV2Result,
    ReaderV2Section,
    ReaderV2TempoAlternative,
    ReaderV2Warning,
    ReaderV2WeakRegion,
} from '../types'
import * as B from './bars'
import {
    type CalibrationOverride,
    DEFAULT_CALIBRATION,
    DEFAULT_FROZEN_BEAT_A,
    DEFAULT_FROZEN_BEAT_B,
    DEFAULT_FROZEN_BEAT_THRESHOLD,
    DEFAULT_FROZEN_LATENCY_S,
    FROZEN_READER_CODE_SHA256,
    HOLD_LOGIT_CUT_EQUIV,
    type ModelCalibration,
    READER_VERSION,
    resolveCalibration,
    SCHEMA_VERSION,
} from './calibration'
import * as F from './fit'
import {
    findPeaks,
    findPeaksRawLogit,
    formatHalfBeats,
    FPS,
    maxNear,
    modInt,
    type Peaks,
    Platt,
    type ReaderV2Input,
    roundDecimals,
    roundHalfUp,
    sanitizeInputs,
    searchSorted,
    sigmoidSafe,
    tempoHead125Hz,
    TIE_EPS,
} from './primitives'
import * as S from './segment'
import * as TM from './tempo'

export const JOIN_LIMIT = 0.05
export const SNAP_MARGIN = 0.5

export type ReaderV2Config = {
    readonly barTrackPrice: number
    readonly barTrackSteadyMinBars: number
    readonly barTrackChangingMinBars: number
    readonly barTrackContrastGap: number
    readonly meterGapMargin: number
    readonly viterbiPenalty: number
    readonly residualLimitS: number
    readonly jsConfirm: number
    readonly thConfirmMin: number
    readonly thConfirmRate: number
    readonly phaseBreakMinOffset: number
    readonly refineBonus: number
}

export const DEFAULT_READER_CONFIG: ReaderV2Config = {
    barTrackPrice: 10.0,
    barTrackSteadyMinBars: 8,
    barTrackChangingMinBars: 4,
    barTrackContrastGap: 5.5,
    meterGapMargin: 1.5,
    viterbiPenalty: 18.0,
    residualLimitS: 0.025,
    jsConfirm: 0.2,
    thConfirmMin: 36.0,
    thConfirmRate: 3.0,
    phaseBreakMinOffset: 0.1,
    refineBonus: 2.0,
}

type MutableSection = {
    start_s: number
    end_s: number
    bpm: number
    beats_per_bar: string
    bar_starts_s: number[]
    join_from_previous:
        | { readonly kind: 'exact_beats'; readonly beats: string }
        | { readonly kind: 'by_time'; readonly beats: number }
        | null
    join_to_next: ReaderV2Join | null
    bar_alt: number | null
    bar_margin: number
    change_kind: string | null
    pickup_beats: number
    first_bar_s: number | null
    confidence: number
    bar_confidence: number
    bar_phase_candidates: readonly ReaderV2Section['bar_phase_candidates'][number][]
    tempo_alternatives: readonly ReaderV2TempoAlternative[]
}

function detectWeakRegions(
    beatLogits: Float64Array,
    pkTimes: Float64Array,
    sections: readonly MutableSection[],
    cal: Platt,
    latencyS: number,
): ReaderV2WeakRegion[] {
    const regions: ReaderV2WeakRegion[] = []
    for (const sec of sections) {
        const startS = sec.start_s
        const endS = sec.end_s
        const per = 60.0 / sec.bpm
        const nB = Math.floor((endS - startS) / per + 1e-9)
        if (nB < 8) continue

        const grid = new Float64Array(nB)
        for (let k = 0; k < nB; k++) grid[k] = startS + per * k
        const zNear = maxNear(beatLogits, grid, latencyS, 2)
        const pNear = cal.prob(zNear)
        const hit = new Float64Array(nB)
        if (pkTimes.length > 0) {
            const pkLen = pkTimes.length
            for (let k = 0; k < nB; k++) {
                const gk = grid[k] ?? 0
                const j = searchSorted(pkTimes, gk)
                const jLo = Math.max(0, Math.min(j - 1, pkLen - 1))
                const jHi = Math.max(0, Math.min(j, pkLen - 1))
                const lo = Math.abs(gk - (pkTimes[jLo] ?? 0))
                const hi = Math.abs(gk - (pkTimes[jHi] ?? 0))
                hit[k] = Math.min(lo, hi) <= 0.07 ? 1.0 : 0.0
            }
        }

        const cp = new Float64Array(nB + 1)
        const ch = new Float64Array(nB + 1)
        for (let k = 0; k < nB; k++) {
            cp[k + 1] = (cp[k] ?? 0) + (pNear[k] ?? 0)
            ch[k + 1] = (ch[k] ?? 0) + (hit[k] ?? 0)
        }

        const weak = new Uint8Array(nB)
        for (let k = 0; k < nB; k++) {
            let a = Math.max(0, k - 3)
            const b = Math.min(nB, a + 8)
            a = Math.max(0, b - 8)
            const wlen = Math.max(b - a, 1)
            const mp = ((cp[b] ?? 0) - (cp[a] ?? 0)) / wlen
            const mh = ((ch[b] ?? 0) - (ch[a] ?? 0)) / wlen
            if (mp < 0.65 || mh < 0.7) weak[k] = 1
        }

        const spans: [number, number][] = []
        let i = 0
        while (i < nB) {
            if (!weak[i]) {
                i++
                continue
            }
            let j = i
            while (j < nB && weak[j]) j++
            const prev = spans[spans.length - 1]
            if (prev && i - prev[1] <= 2) {
                prev[1] = j
            } else {
                spans.push([i, j])
            }
            i = j
        }

        for (const [a, b] of spans) {
            if (b - a >= 6) {
                const len = b - a
                const meanP = ((cp[b] ?? 0) - (cp[a] ?? 0)) / len
                const meanH = ((ch[b] ?? 0) - (ch[a] ?? 0)) / len
                const reason: ReaderV2WeakRegion['reason'] =
                    meanH < 0.5
                        ? 'carried_grid'
                        : meanP < 0.55
                          ? 'quiet_passage'
                          : 'low_beat_salience'
                regions.push({
                    start_s: grid[a] ?? startS,
                    end_s: Math.min(endS, (grid[b - 1] ?? startS) + per),
                    reason,
                    confidence: roundDecimals(
                        Math.max(0.0, Math.min(1.0, 0.5 * meanP + 0.5 * meanH)),
                        4,
                    ),
                })
            }
        }
    }
    return regions
}

function tempoAlternativesForLine(
    beatLogits: Float64Array,
    line: F.Line,
    bpm: number,
    cal: Platt,
    latencyS: number,
): ReaderV2TempoAlternative[] {
    const baseLine: F.Line = {
        origin: line.origin,
        period: 60.0 / bpm,
        sigma: line.sigma,
        kept: line.kept,
        coverage: line.coverage,
        cost: line.cost,
        lo: line.lo,
        hi: line.hi,
    }
    const [e1] = TM.levelEvidence(beatLogits, baseLine, 1.0, cal, latencyS)
    const [eh] = TM.levelEvidence(beatLogits, baseLine, 0.5, cal, latencyS)
    const [ed] = TM.levelEvidence(beatLogits, baseLine, 2.0, cal, latencyS)
    const nB = Math.max(1.0, (line.hi - line.lo) / (60.0 / bpm))
    const raw = [e1 / nB, eh / nB, ed / nB]
    const vals = raw.map((v) => (Number.isFinite(v) ? v : -30.0))
    const mx = Math.max(vals[0] ?? -30.0, vals[1] ?? -30.0, vals[2] ?? -30.0)
    const ex = vals.map((v) => Math.exp(Math.max(-30.0, Math.min(0.0, v - mx))))
    const sumEx = Math.max((ex[0] ?? 0) + (ex[1] ?? 0) + (ex[2] ?? 0), 1e-12)
    return [
        {
            bpm: bpm * 0.5,
            relation: 'half',
            factor: 0.5,
            score: roundDecimals((ex[1] ?? 0) / sumEx, 4),
        },
        {
            bpm: bpm * 2.0,
            relation: 'double',
            factor: 2.0,
            score: roundDecimals((ex[2] ?? 0) / sumEx, 4),
        },
    ]
}

function concatArrays(a: Float64Array, b: Float64Array): Float64Array {
    const out = new Float64Array(a.length + b.length)
    out.set(a, 0)
    out.set(b, a.length)
    return out
}

export class ReaderV2 {
    readonly cal: ModelCalibration
    readonly cfg: ReaderV2Config
    readonly beatCal: Platt
    readonly beatThreshold: number
    readonly latencyS: number
    readonly barCal: Platt
    readonly barThreshold: number

    constructor(
        cal: ModelCalibration = DEFAULT_CALIBRATION,
        cfg: ReaderV2Config = DEFAULT_READER_CONFIG,
    ) {
        this.cal = cal
        this.cfg = cfg
        this.beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)
        this.beatThreshold = DEFAULT_FROZEN_BEAT_THRESHOLD
        this.latencyS = DEFAULT_FROZEN_LATENCY_S
        this.barCal = cal.barPlatt
        this.barThreshold = 0.5
    }

    read(arrays: ReaderV2Input): ReaderV2Result {
        return this.decodeImpl(arrays, true)
    }

    readNoTempo(arrays: Pick<ReaderV2Input, 'beat' | 'bar'>): ReaderV2Result {
        return this.decodeImpl(arrays, false)
    }

    private makeHeader(modeLabel: 'full' | 'no_tempo'): ReaderV2Result['reader'] {
        return {
            name: 'reader_v2',
            version: READER_VERSION,
            code_sha256: FROZEN_READER_CODE_SHA256,
            model: this.cal.model,
            calibration_sha256: this.cal.calibrationSha256,
            mode: modeLabel,
        }
    }

    private emitFallback(
        beat: Float64Array,
        bar: Float64Array,
        q: Float64Array | null,
        mCount: number,
        pk: Peaks,
        bk: Peaks,
        lineIn: F.Line | null,
        reason: ReaderV2Fallback['reason'],
        modeLabel: 'full' | 'no_tempo',
        ledger: readonly S.CandidateRecord[],
    ): ReaderV2Result {
        const nFrames = beat.length
        const durS = nFrames / FPS
        let line: F.Line
        let bpm: number
        let startS: number
        let per: number

        if (!lineIn) {
            const [modalBpm] = TM.tempoHeadModalBpm(q, mCount)
            bpm = modalBpm ?? 120.0
            startS = 0.0
            per = 60.0 / bpm
            line = {
                origin: startS,
                period: per,
                sigma: 0.05,
                kept: 0,
                coverage: 0.0,
                cost: 0.0,
                lo: 0.0,
                hi: durS,
            }
        } else {
            line = lineIn
            const { ks, ts, ws } = F.kept(pk.times, pk.probs, line.origin, line.period)
            let origin: number
            if (ks.length >= 2) {
                ;[bpm, origin] = F.snapFree(line, ks, ts, ws, false, SNAP_MARGIN)
            } else {
                bpm = F.lineBpm(line)
                origin = line.origin
            }
            per = 60.0 / bpm
            const refT = pk.times.length > 0 ? (pk.times[0] ?? 0) : Math.max(0.0, line.lo)
            startS = origin + roundHalfUp((refT - origin) / per) * per
            if (startS < 0.0) {
                startS += Math.ceil(-startS / per) * per
            }
            if (durS > 0.0 && startS >= durS) {
                startS = 0.0
            }
        }

        const endS = Math.max(startS, durS)
        const totalBeats = Math.max(0.0, (endS - startS) / per)

        let barStarts: number[]
        let beatsList: number[]
        let barAlt: number | null
        let barMargin: number
        let barConf: number
        let phaseCands: readonly ReaderV2Section['bar_phase_candidates'][number][]
        let cMeter: number
        let pickupBeats: number
        let firstBarS: number | null

        if (durS <= 1e-6) {
            barStarts = []
            beatsList = []
            barAlt = null
            barMargin = 0.0
            barConf = 0.0
            phaseCands = []
            cMeter = 4
            pickupBeats = 0
            firstBarS = null
        } else {
            const [pieces] = B.decodeSectionBars(
                bar,
                bk,
                startS,
                per,
                Math.max(totalBeats, 1.0),
                endS,
                this.latencyS,
                this.barCal,
                false,
                this.cfg,
            )
            const p0 = pieces[0]
            cMeter = p0?.barBeats ?? 4
            barStarts = []
            if (p0) {
                for (const r of p0.relBarBeats) {
                    const t = startS + r * per
                    if (t < endS - 1e-6) barStarts.push(t)
                }
            }
            if (barStarts.length === 0 && endS - startS > 1e-6) {
                barStarts = [startS]
            }
            const altCandidate = p0 && p0.barAltRel !== null ? startS + p0.barAltRel * per : null
            barAlt = altCandidate !== null && altCandidate < endS - 1e-6 ? altCandidate : null
            barMargin = p0?.barMargin ?? 0.0
            barConf = roundDecimals(Math.min(0.35, p0?.barConfidence ?? 0.0), 4)
            phaseCands = p0?.phaseCandidates ?? []
            firstBarS = barStarts[0] ?? null
            pickupBeats = firstBarS !== null ? roundHalfUp((firstBarS - startS) / per) : 0
            beatsList = []
            let k = 0
            while (startS + k * per < endS - 1e-9 && k < 100000) {
                beatsList.push(startS + k * per)
                k++
            }
        }

        const tAlts: ReaderV2TempoAlternative[] =
            durS >= 1.0
                ? tempoAlternativesForLine(beat, line, bpm, this.beatCal, this.latencyS)
                : [
                      { bpm: bpm * 0.5, relation: 'half', factor: 0.5, score: 0.25 },
                      { bpm: bpm * 2.0, relation: 'double', factor: 2.0, score: 0.25 },
                  ]
        const secConf = roundDecimals(Math.min(0.35, Math.max(0.05, 0.5 * line.coverage)), 4)

        const secDoc: ReaderV2Section = {
            start_s: startS,
            end_s: endS,
            bpm,
            beats_per_bar: String(Math.trunc(cMeter)),
            bar_starts_s: barStarts,
            join_from_previous: null,
            bar_alt: barAlt,
            bar_margin: barMargin,
            join_to_next: null,
            change_kind: 'initial',
            pickup_beats: Math.max(0, pickupBeats),
            first_bar_s: firstBarS,
            confidence: secConf,
            bar_confidence: barConf,
            bar_phase_candidates: phaseCands,
            tempo_alternatives: tAlts,
        }

        const downbeats = [...barStarts].sort((a, b) => a - b)
        const changeCandidates: ReaderV2ChangeCandidate[] = ledger.map((c) => ({
            t_s: c.t_s,
            old_bpm: c.old_bpm,
            new_bpm: c.new_bpm,
            score: roundDecimals(c.score, 4),
            accepted: c.accepted,
            kind: c.kind,
            window_s: [c.window_s[0], c.window_s[1]],
        }))

        const weakRegions: ReaderV2WeakRegion[] =
            endS > startS
                ? [
                      {
                          start_s: startS,
                          end_s: endS,
                          reason: reason === 'silent' ? 'quiet_passage' : 'low_beat_salience',
                          confidence: secConf,
                      },
                  ]
                : []

        return {
            schema: SCHEMA_VERSION,
            reader: this.makeHeader(modeLabel),
            refused: false,
            reason: null,
            fallback: { reason, low_confidence: true },
            confidence: roundDecimals(0.5 * secConf, 4),
            tempo_alternatives: tAlts,
            sections: [secDoc],
            beats: beatsList,
            downbeats,
            warnings: [],
            change_candidates: changeCandidates,
            weak_regions: weakRegions,
        }
    }

    private decodePass(
        beat: Float64Array,
        bar: Float64Array,
        q: Float64Array | null,
        mCount: number,
        tCenters: Float64Array | null,
        changing: boolean,
        forcedLevelFn: ((t: number) => number) | null,
        modeLabel: 'full' | 'no_tempo',
    ): readonly [ReaderV2Result, TM.RawSectionForHalve[], number] {
        const nFrames = beat.length
        const ledger: S.CandidateRecord[] = []
        const emptyPk: Peaks = {
            times: new Float64Array(0),
            probs: new Float64Array(0),
            logits: new Float64Array(0),
        }

        if (nFrames < 50) {
            return [
                this.emitFallback(
                    beat,
                    bar,
                    q,
                    mCount,
                    emptyPk,
                    emptyPk,
                    null,
                    'short_audio',
                    modeLabel,
                    ledger,
                ),
                [],
                0.0,
            ]
        }

        const sigBeat = sigmoidSafe(beat)
        let maxSig = 0.0
        for (const v of sigBeat) {
            if (v > maxSig) maxSig = v
        }
        if (maxSig < 0.05) {
            return [
                this.emitFallback(
                    beat,
                    bar,
                    q,
                    mCount,
                    emptyPk,
                    emptyPk,
                    null,
                    'silent',
                    modeLabel,
                    ledger,
                ),
                [],
                0.0,
            ]
        }

        const pk = findPeaks(beat, this.beatCal, this.beatThreshold, this.latencyS, 'centroid')
        const bk = findPeaks(bar, this.barCal, this.barThreshold, this.latencyS, 'parabola')

        if (pk.times.length < S.MIN_FIT_BEATS) {
            let pkLow = findPeaksRawLogit(beat, this.beatCal, 0.5, this.latencyS, 'centroid')
            if (pkLow.times.length < 4) {
                pkLow = findPeaksRawLogit(beat, this.beatCal, 0.0, this.latencyS, 'centroid')
            }
            if (pkLow.times.length >= 4) {
                const ln =
                    pkLow.times.length >= S.MIN_FIT_BEATS
                        ? F.fitGrown(pkLow.times, pkLow.probs)
                        : F.fitQuick(pkLow.times, pkLow.probs, null, null, 4)
                return [
                    this.emitFallback(
                        beat,
                        bar,
                        q,
                        mCount,
                        pkLow,
                        bk,
                        ln,
                        'few_beats',
                        modeLabel,
                        ledger,
                    ),
                    [],
                    0.0,
                ]
            }
            const [, modalC] = TM.tempoHeadModalBpm(q, mCount)
            const acLine = F.autocorrFallbackLine(beat, this.latencyS, modalC)
            return [
                this.emitFallback(
                    beat,
                    bar,
                    q,
                    mCount,
                    pkLow,
                    bk,
                    acLine,
                    'few_beats',
                    modeLabel,
                    ledger,
                ),
                [],
                0.0,
            ]
        }

        const [runs, gaps] = S.splitRuns(beat, pk, this.latencyS, HOLD_LOGIT_CUT_EQUIV)
        const viterbiTimes =
            q && tCenters && mCount >= 2
                ? TM.viterbiTempoJumps(q, mCount, tCenters, this.cfg.viterbiPenalty)
                : []

        let segs: S.Seg[] = []
        for (let rIdx = 0; rIdx < runs.length; rIdx++) {
            const run = runs[rIdx]
            if (!run) continue
            segs.push(...S.proposeCutsForRun(pk, run[0], run[1], rIdx, viterbiTimes))
        }
        S.fitSegments(pk, segs)
        segs = S.refineBoundaries(pk, bk, segs, this.cfg.refineBonus)

        segs = S.acceptPass(pk, segs, changing, q, mCount, tCenters, this.cfg, ledger)

        if (changing) {
            segs = S.residualResplitPass(
                pk,
                bk,
                segs,
                changing,
                q,
                mCount,
                tCenters,
                this.cfg,
                ledger,
            )
        }

        segs = S.restartMerges(pk, segs, 32, 0.67, this.cfg.phaseBreakMinOffset)
        segs = S.refineBoundaries(
            pk,
            bk,
            S.refineBoundaries(pk, bk, segs, this.cfg.refineBonus),
            this.cfg.refineBonus,
        )

        const preUsableLines: F.Line[] = []
        for (const s of segs) {
            if (s.line) preUsableLines.push(s.line)
        }
        for (const s of segs) {
            if (s.line && !S.usable(s.line)) s.line = null
        }

        const fittedSegs = segs.filter((s) => s.line !== null)
        if (fittedSegs.length === 0) {
            const globalLine = F.fitGrown(pk.times, pk.probs)
            const pool: F.Line[] = [...(globalLine ? [globalLine] : []), ...preUsableLines]
            let bestLn: F.Line | null = null
            let bestScore = -1e18
            for (const ln of pool) {
                const baseBpm = F.lineBpm(ln)
                const filtered = [0.5, 1.0, 2.0].filter(
                    (fv) => baseBpm * fv >= 50.0 && baseBpm * fv <= 240.0,
                )
                const validF = filtered.length > 0 ? filtered : [1.0]
                for (const fVal of validF) {
                    const [eVal, oVal] = TM.levelEvidence(
                        beat,
                        ln,
                        fVal,
                        this.beatCal,
                        this.latencyS,
                    )
                    const candLn =
                        Math.abs(fVal - 1.0) <= 1e-9
                            ? ln
                            : (F.fitAt(
                                  pk.times,
                                  pk.probs,
                                  oVal,
                                  ln.period / fVal,
                                  ln.lo,
                                  ln.hi,
                              ) ?? {
                                  origin: oVal,
                                  period: ln.period / fVal,
                                  sigma: ln.sigma,
                                  kept: ln.kept,
                                  coverage: ln.coverage,
                                  cost: ln.cost,
                                  lo: ln.lo,
                                  hi: ln.hi,
                              })
                    if (eVal > bestScore + TIE_EPS) {
                        bestScore = eVal
                        bestLn = candLn
                    }
                }
            }
            return [
                this.emitFallback(
                    beat,
                    bar,
                    q,
                    mCount,
                    pk,
                    bk,
                    bestLn,
                    'low_coverage',
                    modeLabel,
                    ledger,
                ),
                [],
                0.0,
            ]
        }

        let gMargin = 0.0
        if (forcedLevelFn) {
            for (const s of fittedSegs) {
                if (!s.line) continue
                const want = forcedLevelFn(0.5 * (s.line.lo + s.line.hi))
                const kPow = Math.max(
                    -2,
                    Math.min(2, roundHalfUp(Math.log2(want / F.lineBpm(s.line)))),
                )
                s.factor = 2.0 ** kPow
            }
        } else {
            const fittedLines = fittedSegs
                .map((s) => s.line)
                .filter((ln): ln is F.Line => ln !== null)
            const [factors, margins, , gm] = TM.levelPathDp(
                beat,
                fittedLines,
                bk.times,
                this.beatCal,
                this.latencyS,
            )
            gMargin = gm
            for (let i = 0; i < fittedSegs.length; i++) {
                const seg = fittedSegs[i]
                if (!seg) continue
                seg.factor = factors[i] ?? 1.0
                seg.margin = margins[i] ?? 0.0
            }
        }

        for (const s of fittedSegs) {
            if (Math.abs(s.factor - 1.0) > 1e-9 && s.line) {
                const [, oNew] = TM.levelEvidence(
                    beat,
                    s.line,
                    s.factor,
                    this.beatCal,
                    this.latencyS,
                )
                const pt = pk.times.subarray(s.i0, s.i1)
                const pw = pk.probs.subarray(s.i0, s.i1)
                s.line =
                    F.fitAt(pt, pw, oNew, s.line.period / s.factor, s.line.lo, s.line.hi) ?? s.line
                s.factor = 1.0
            }
        }

        segs = S.mergeSame(pk, segs)
        const fittedIdx: number[] = []
        for (let i = 0; i < segs.length; i++) {
            if (segs[i]?.line) fittedIdx.push(i)
        }
        if (fittedIdx.length === 0) {
            return [
                this.emitFallback(
                    beat,
                    bar,
                    q,
                    mCount,
                    pk,
                    bk,
                    preUsableLines[0] ?? null,
                    'low_coverage',
                    modeLabel,
                    ledger,
                ),
                [],
                0.0,
            ]
        }
        const firstFitted = fittedIdx[0] ?? 0
        const lastFitted = fittedIdx[fittedIdx.length - 1] ?? 0
        segs = segs.slice(firstFitted, lastFitted + 1)

        const [doc, rawSecs] = this.buildTimeline(
            beat,
            bar,
            q,
            mCount,
            tCenters,
            pk,
            bk,
            segs,
            gaps,
            changing,
            gMargin,
            modeLabel,
            ledger,
        )
        return [doc, rawSecs, gMargin]
    }

    private buildTimeline(
        beat: Float64Array,
        bar: Float64Array,
        q: Float64Array | null,
        mCount: number,
        tCenters: Float64Array | null,
        pk: Peaks,
        bk: Peaks,
        segs: readonly S.Seg[],
        gaps: readonly (readonly [number, number])[],
        changing: boolean,
        gMargin: number,
        modeLabel: 'full' | 'no_tempo',
        ledger: readonly S.CandidateRecord[],
    ): readonly [ReaderV2Result, TM.RawSectionForHalve[]] {
        const durS = beat.length / FPS
        const warnings: ReaderV2Warning[] = []

        const secs: {
            readonly seg: S.Seg
            readonly line: F.Line
            readonly between: S.Seg | null
        }[] = []
        let pending: S.Seg | null = null
        for (const sg of segs) {
            if (!sg.line) {
                pending = pending
                    ? {
                          i0: pending.i0,
                          i1: sg.i1,
                          line: null,
                          run: sg.run,
                          rejectedGain: 0.0,
                          factor: 1.0,
                          margin: 0.0,
                      }
                    : sg
                continue
            }
            secs.push({ seg: sg, line: sg.line, between: pending })
            pending = null
        }

        const gapIn = (t0: number, t1: number): boolean =>
            gaps.some((g) => g[0] >= t0 - 1e-9 && g[1] <= t1 + 1e-9)

        type TimelineItem = {
            seg: S.Seg
            line: F.Line
            join: 'first' | 'held' | 'time'
            changeKind: string
            warn?: ReaderV2Warning
        }

        const firstSec = secs[0]
        if (!firstSec) {
            throw new Error('Expected at least one fitted section')
        }
        const items: TimelineItem[] = [
            { seg: firstSec.seg, line: firstSec.line, join: 'first', changeKind: 'initial' },
        ]

        for (let si = 1; si < secs.length; si++) {
            const cur = secs[si]
            const prev = items[items.length - 1]
            if (!cur || !prev) continue
            const A = prev.line
            const BLn = cur.line
            const aLast = pk.times[prev.seg.i1 - 1] ?? 0
            const bFirst = pk.times[cur.seg.i0] ?? 0
            const between = cur.between

            if (gapIn(aLast, bFirst) && !between) {
                const x =
                    (BLn.origin +
                        roundHalfUp(F.lineBeatIndex(BLn, bFirst)) * BLn.period -
                        A.origin) /
                    A.period
                if (
                    Math.abs(A.period / BLn.period - 1.0) <= S.REACQ_TEMPO &&
                    Math.abs(x - roundHalfUp(x)) <= S.REACQ_BEATS
                ) {
                    const ptCat = concatArrays(
                        pk.times.subarray(prev.seg.i0, prev.seg.i1),
                        pk.times.subarray(cur.seg.i0, cur.seg.i1),
                    )
                    const pwCat = concatArrays(
                        pk.probs.subarray(prev.seg.i0, prev.seg.i1),
                        pk.probs.subarray(cur.seg.i0, cur.seg.i1),
                    )
                    const both = F.fitAt(ptCat, pwCat, A.origin, A.period, A.lo, BLn.hi)
                    if (both) {
                        prev.line = both
                        prev.seg = {
                            i0: prev.seg.i0,
                            i1: cur.seg.i1,
                            line: both,
                            run: prev.seg.run,
                            rejectedGain: Math.max(prev.seg.rejectedGain, cur.seg.rejectedGain),
                            factor: 1.0,
                            margin: Math.min(prev.seg.margin, cur.seg.margin),
                        }
                        continue
                    }
                }
                items.push({
                    seg: cur.seg,
                    line: BLn,
                    join: 'time',
                    changeKind: 'gap',
                    warn: {
                        kind: 'timing',
                        start_s: aLast,
                        end_s: bFirst,
                        reason: 'beat count across this gap is uncertain',
                        scope: 'placed',
                    },
                })
                continue
            }

            if (between) {
                const ramp = S.isRamp(pk, between, q, mCount, tCenters)
                items.push({
                    seg: cur.seg,
                    line: BLn,
                    join: 'time',
                    changeKind: ramp ? 'ramp' : 'gap',
                    warn: {
                        kind: ramp ? 'tempo' : 'timing',
                        start_s: aLast,
                        end_s: bFirst,
                        reason: ramp
                            ? 'the tempo moves here'
                            : 'beat count across this gap is uncertain',
                        scope: 'placed',
                    },
                })
                continue
            }

            const ck =
                Math.abs(A.period / BLn.period - 1.0) <= S.MIN_PERIOD_DIFF ? 'restart' : 'step'
            items.push({ seg: cur.seg, line: BLn, join: 'held', changeKind: ck })
        }

        type EmittedRec = {
            readonly line: F.Line
            readonly seg: S.Seg
            readonly changeKind: string
            start: number
            Q: number
            bpm: number
            countKind?: 'exact_beats' | 'by_time'
            countHalfBeats?: number | null
            countVal?: number
        }

        const em: EmittedRec[] = []
        for (const it of items) {
            const line = it.line
            const sg = it.seg
            const pt = pk.times.subarray(sg.i0, sg.i1)
            const pw = pk.probs.subarray(sg.i0, sg.i1)
            const { ks, ts, ws } = F.kept(pt, pw, line.origin, line.period)
            const tol = Math.min(F.SNAP_BEATS * line.period, F.SNAP_S)
            const snapTol = SNAP_MARGIN * tol
            let warn = it.warn

            if (it.join === 'held') {
                const prev = em[em.length - 1]
                if (prev) {
                    const n0Half = 2 * roundHalfUp(((pt[0] ?? 0) - prev.start) / prev.Q)
                    let chosen: readonly [number, number, number, number, number] | null = null
                    for (const dh of [0, -2, -1, 1, 2]) {
                        const nh = n0Half + dh
                        if (nh <= 0) continue
                        const anchor = prev.start + nh * 0.5 * prev.Q
                        const held = F.fitHeld(pt, pw, anchor, line.period, line.lo, line.hi)
                        if (!held) continue
                        const limit = line.cost + JOIN_LIMIT * F.CLIP * Math.max(pt.length, 1)
                        if (!(
                            held.cost <= limit && Math.abs(held.period / line.period - 1.0) < 0.02
                        )) {
                            continue
                        }
                        const bSnap = F.snapHeld(line, ks, anchor, snapTol)
                        const qPer = bSnap !== null ? 60.0 / bSnap : held.period
                        if (F.gridDev(anchor, qPer, line, ks) <= tol + TIE_EPS) {
                            chosen = [nh, dh, anchor, qPer, bSnap ?? 60.0 / held.period]
                            break
                        }
                    }
                    if (chosen) {
                        const [nh, dh, anchor, qPer, bpm] = chosen
                        prev.countKind = 'exact_beats'
                        prev.countHalfBeats = Math.trunc(nh)
                        prev.countVal = nh * 0.5
                        if (modInt(dh, 2) !== 0) {
                            warnings.push({
                                kind: 'timing',
                                start_s: anchor - 2.0 * prev.Q,
                                end_s: anchor + 2.0 * qPer,
                                reason: 'the beat count was adjusted here',
                                scope: 'placed',
                            })
                        }
                        em.push({
                            line,
                            seg: sg,
                            changeKind: it.changeKind,
                            start: anchor,
                            Q: qPer,
                            bpm,
                        })
                        continue
                    }
                    warn = {
                        kind: 'timing',
                        start_s: (pt[0] ?? 0) - 2.0 * line.period,
                        end_s: (pt[0] ?? 0) + 2.0 * line.period,
                        reason: 'the beat grid restarts here',
                        scope: 'placed',
                    }
                }
            }

            const [bpm, origin] = F.snapFree(line, ks, ts, ws, false, SNAP_MARGIN)
            const qPer = 60.0 / bpm
            let start = origin + roundHalfUp(((pt[0] ?? 0) - origin) / qPer) * qPer
            if (warn) warnings.push(warn)
            const prev = em[em.length - 1]
            if (prev) {
                const beatsVal = Math.max(1e-3, (start - prev.start) / prev.Q)
                prev.countKind = 'by_time'
                prev.countHalfBeats = null
                prev.countVal = beatsVal
                start = prev.start + prev.countVal * prev.Q
            }
            em.push({ line, seg: sg, changeKind: it.changeKind, start, Q: qPer, bpm })
        }

        const finalSecs: MutableSection[] = []
        const rawSecsForHalve: TM.RawSectionForHalve[] = []
        let curStart = em[0]?.start ?? 0.0

        for (let secI = 0; secI < em.length; secI++) {
            const sec = em[secI]
            if (!sec) continue
            const line = sec.line
            const P = sec.Q
            const bpm = sec.bpm
            const hasNext = secI + 1 < em.length
            const countKind = sec.countKind
            const countHb = sec.countHalfBeats ?? null
            const countVal = hasNext ? (sec.countVal ?? null) : null
            const nxtT =
                countVal !== null ? curStart + countVal * P : Math.max(durS, line.hi + 0.5 * P)
            const totalBeats = Math.max(1.0, (nxtT - curStart) / P)

            const [barPieces, barWarns] = B.decodeSectionBars(
                bar,
                bk,
                curStart,
                P,
                totalBeats,
                hasNext ? nxtT : durS,
                this.latencyS,
                this.barCal,
                changing,
                this.cfg,
            )
            warnings.push(...barWarns)

            for (let pi = 0; pi < barPieces.length; pi++) {
                const bp = barPieces[pi]
                if (!bp) continue
                const isLastPieceOfSec = pi + 1 === barPieces.length
                const pStart = curStart + bp.startBeat * P
                let pCntKind: 'exact_beats' | 'by_time' | null
                let pCntHb: number | null
                let pCntVal: number | null
                let pEnd: number

                if (!isLastPieceOfSec) {
                    pCntKind = 'exact_beats'
                    pCntHb = 2 * (bp.endBeat - bp.startBeat)
                    pCntVal = bp.endBeat - bp.startBeat
                    pEnd = pStart + pCntVal * P
                } else if (!hasNext) {
                    pCntKind = null
                    pCntHb = null
                    pCntVal = null
                    pEnd = Math.max(pStart, durS)
                } else {
                    if (countKind === 'exact_beats' && countHb !== null) {
                        const remHb = Math.trunc(countHb) - 2 * bp.startBeat
                        if (remHb > 0) {
                            pCntKind = 'exact_beats'
                            pCntHb = remHb
                            pCntVal = remHb * 0.5
                        } else {
                            pCntKind = 'by_time'
                            pCntHb = null
                            pCntVal = Math.max(1e-3, (countVal ?? 0) - bp.startBeat)
                        }
                    } else {
                        pCntKind = 'by_time'
                        pCntHb = null
                        pCntVal = Math.max(1e-3, (countVal ?? 0) - bp.startBeat)
                    }
                    pEnd = pStart + pCntVal * P
                }

                const bStarts: number[] = []
                for (const r of bp.relBarBeats) {
                    const bt = pStart + r * P
                    if (bt < pEnd - 1e-6) bStarts.push(bt)
                }
                const bAltCand = bp.barAltRel !== null ? pStart + bp.barAltRel * P : null
                const bAlt = bAltCand !== null && bAltCand < pEnd - 1e-6 ? bAltCand : null
                const firstBarS = bStarts[0] ?? null
                const pickupBeats =
                    firstBarS !== null ? Math.max(0, roundHalfUp((firstBarS - pStart) / P)) : 0

                const gridN = Math.max(1, Math.floor((pEnd - pStart) / P + 1e-9))
                const sampleN = Math.min(gridN, 20000)
                const gridT = new Float64Array(sampleN)
                for (let gi = 0; gi < sampleN; gi++) gridT[gi] = pStart + P * gi
                let meanP = 0.0
                if (sampleN > 0) {
                    const probs = this.beatCal.prob(maxNear(beat, gridT, this.latencyS, 2))
                    for (const p of probs) meanP += p
                    meanP /= probs.length
                }
                const cCov = Math.max(0.0, Math.min(1.0, (line.coverage - 0.3) / 0.6))
                const cSig = Math.max(0.0, Math.min(1.0, 1.0 - (line.sigma * 1000.0 - 4.0) / 20.0))
                const cProb = Math.max(0.0, Math.min(1.0, meanP))
                const cErr = TM.sectionTempoAgreement(q, mCount, tCenters, pStart, pEnd, bpm)
                const cTempo = Math.max(0.0, 1.0 - cErr / 3.0)
                const secConf = roundDecimals(
                    0.4 * cCov + 0.25 * cProb + 0.2 * cSig + 0.15 * cTempo,
                    4,
                )

                let jPrev: MutableSection['join_from_previous']
                let jNext: ReaderV2Join | null
                if (pCntKind === null) {
                    jPrev = null
                    jNext = null
                } else if (pCntKind === 'exact_beats' && pCntHb !== null) {
                    const hbStr = formatHalfBeats(pCntHb)
                    jPrev = { kind: 'exact_beats', beats: hbStr }
                    jNext = { kind: 'exact_beats', beats: hbStr, half_beats: Math.trunc(pCntHb) }
                } else {
                    const cv = pCntVal ?? 0
                    jPrev = { kind: 'by_time', beats: cv }
                    jNext = { kind: 'by_time', beats: cv }
                }

                const ck = bp.changeKindOverride ?? (pi === 0 ? sec.changeKind : 'odd_bar')
                const tAlts = tempoAlternativesForLine(beat, line, bpm, this.beatCal, this.latencyS)
                const barBeatsVal = bp.barBeats ?? 4

                finalSecs.push({
                    start_s: pStart,
                    end_s: pEnd,
                    bpm,
                    beats_per_bar: String(Math.trunc(barBeatsVal)),
                    bar_starts_s: bStarts,
                    join_from_previous: jPrev,
                    bar_alt: bAlt,
                    bar_margin: bAlt !== null ? bp.barMargin : 0.0,
                    join_to_next: jNext,
                    change_kind: ck,
                    pickup_beats: pickupBeats,
                    first_bar_s: firstBarS,
                    confidence: secConf,
                    bar_confidence: bp.barConfidence,
                    bar_phase_candidates: bp.phaseCandidates,
                    tempo_alternatives: tAlts,
                })
                rawSecsForHalve.push({
                    start_s: pStart,
                    end_s: pEnd,
                    bpm,
                    bar_beats_half: bp.barBeats !== null ? Math.trunc(bp.barBeats) * 2 : null,
                    bar_starts: bStarts,
                })
            }

            if (hasNext && countVal !== null) {
                curStart += countVal * P
            }
        }

        // Exact chain invariant on finalSecs
        for (let i = 0; i < finalSecs.length - 1; i++) {
            const sa = finalSecs[i]
            const sb = finalSecs[i + 1]
            if (!sa || !sb) continue
            const j = sa.join_to_next
            const cntV =
                j !== null && j.kind === 'exact_beats' ? j.half_beats * 0.5 : (j?.beats ?? 0)
            sb.start_s = sa.start_s + cntV * (60.0 / sa.bpm)
            sa.end_s = sb.start_s
        }
        const lastSec = finalSecs[finalSecs.length - 1]
        if (lastSec) {
            lastSec.join_from_previous = null
            lastSec.join_to_next = null
        }

        const beatsAll: number[] = []
        const downbeatsAll: number[] = []
        for (const s of finalSecs) {
            const per = 60.0 / s.bpm
            let k = 0
            while (s.start_s + k * per < s.end_s - 1e-9 && k < 100000) {
                beatsAll.push(s.start_s + k * per)
                k++
            }
            for (const bt of s.bar_starts_s) downbeatsAll.push(bt)
        }
        downbeatsAll.sort((a, b) => a - b)

        let totalDur = 0.0
        let weightedConf = 0.0
        let longestSec = finalSecs[0]
        let longestDur = -1.0
        for (const s of finalSecs) {
            const d = Math.max(0.0, s.end_s - s.start_s)
            totalDur += d
            weightedConf += d * s.confidence
            if (d > longestDur + TIE_EPS) {
                longestDur = d
                longestSec = s
            }
        }
        const rawConf = weightedConf / Math.max(totalDur, 1e-9)
        const marginScale = 0.85 + 0.15 * Math.max(0.0, Math.min(1.0, gMargin / 0.25))
        const songConf = roundDecimals(Math.max(0.0, Math.min(1.0, rawConf * marginScale)), 4)

        const ledgerSorted = [...ledger].sort((a, b) => {
            if (a.t_s !== b.t_s) return a.t_s - b.t_s
            const aa = a.accepted ? 0 : 1
            const ba = b.accepted ? 0 : 1
            if (aa !== ba) return aa - ba
            return b.score - a.score
        })
        const dedupCands: ReaderV2ChangeCandidate[] = []
        for (const c of ledgerSorted) {
            const prev = dedupCands[dedupCands.length - 1]
            if (prev && Math.abs(c.t_s - prev.t_s) <= 0.5) {
                if (c.accepted && !prev.accepted) {
                    dedupCands[dedupCands.length - 1] = {
                        t_s: c.t_s,
                        old_bpm: c.old_bpm,
                        new_bpm: c.new_bpm,
                        score: roundDecimals(c.score, 4),
                        accepted: true,
                        kind: c.kind,
                        window_s: [c.window_s[0], c.window_s[1]],
                    }
                }
                continue
            }
            dedupCands.push({
                t_s: c.t_s,
                old_bpm: c.old_bpm,
                new_bpm: c.new_bpm,
                score: roundDecimals(c.score, 4),
                accepted: c.accepted,
                kind: c.kind,
                window_s: [c.window_s[0], c.window_s[1]],
            })
        }

        const weakRegions = detectWeakRegions(
            beat,
            pk.times,
            finalSecs,
            this.beatCal,
            this.latencyS,
        )

        const doc: ReaderV2Result = {
            schema: SCHEMA_VERSION,
            reader: this.makeHeader(modeLabel),
            refused: false,
            reason: null,
            fallback: null,
            confidence: songConf,
            tempo_alternatives: [...(longestSec?.tempo_alternatives ?? [])],
            sections: finalSecs,
            beats: beatsAll,
            downbeats: downbeatsAll,
            warnings,
            change_candidates: dedupCands,
            weak_regions: weakRegions,
        }
        return [doc, rawSecsForHalve]
    }

    private dominantBarHalf(rawSecs: readonly TM.RawSectionForHalve[]): number | null {
        const span = new Map<number | null, number>()
        for (const s of rawSecs) {
            const endS = s.end_s ?? s.start_s
            const d = Math.max(0.0, endS - s.start_s)
            const k = s.bar_beats_half
            span.set(k, (span.get(k) ?? 0.0) + d)
        }
        if (span.size === 0) return null
        let bestK: number | null = null
        let bestV = -1.0
        for (const [k, v] of span) {
            const curTie = k === null ? -1 : -k
            const bestTie = bestK === null ? -1 : -bestK
            if (v > bestV || (v === bestV && curTie > bestTie)) {
                bestV = v
                bestK = k
            }
        }
        return bestK
    }

    private decodeImpl(arrays: ReaderV2Input, allowTempo: boolean): ReaderV2Result {
        const { beat, bar, tempo } = sanitizeInputs(arrays)
        let q: Float64Array | null = null
        let mCount = 0
        let tCenters: Float64Array | null = null
        let hasTempo = allowTempo && tempo !== null
        if (hasTempo && tempo) {
            const th = tempoHead125Hz(tempo, this.latencyS)
            if (th.mCount >= 2) {
                q = th.q
                mCount = th.mCount
                tCenters = th.tCenters
            } else {
                hasTempo = false
            }
        }

        let changing = false
        let modeLabel: 'full' | 'no_tempo' = 'no_tempo'
        if (hasTempo && q) {
            const modeCut = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B).logitCut(
                DEFAULT_FROZEN_BEAT_THRESHOLD,
            )
            const [offM] = TM.offModeScore(q, mCount, beat, modeCut)
            changing = offM > this.cal.changeModeThreshold
            modeLabel = 'full'
        }

        const [doc, rawSecs] = this.decodePass(
            beat,
            bar,
            q,
            mCount,
            tCenters,
            changing,
            null,
            modeLabel,
        )
        if (doc.fallback !== null || rawSecs.length === 0) return doc

        const domHb = this.dominantBarHalf(rawSecs)
        let shouldHalve = false
        if (domHb === 16) {
            const signs = TM.doubledSignsForHalve(rawSecs, beat, bar, this.latencyS, 32)
            if (signs && signs[0] <= -2.5 && signs[1] <= -2.0) {
                shouldHalve = true
            }
        }
        if (!shouldHalve) return doc

        const halfLevel = (t: number): number => {
            let cur = rawSecs[0]
            for (const s of rawSecs) {
                if (s.start_s <= t + 1e-9) cur = s
            }
            return (cur?.bpm ?? 120.0) * 0.5
        }

        const [doc2] = this.decodePass(
            beat,
            bar,
            q,
            mCount,
            tCenters,
            changing,
            halfLevel,
            modeLabel,
        )
        return doc2
    }
}

export type ReadTempoMapOptions = {
    readonly calibration?: ModelCalibration | CalibrationOverride | null
    readonly config?: Partial<ReaderV2Config>
    readonly allowTempo?: boolean
}

export function readTempoMap(arrays: ReaderV2Input, options?: ReadTempoMapOptions): ReaderV2Result {
    const cal = resolveCalibration(options?.calibration)
    const cfg: ReaderV2Config = options?.config
        ? { ...DEFAULT_READER_CONFIG, ...options.config }
        : DEFAULT_READER_CONFIG
    const reader = new ReaderV2(cal, cfg)
    return options?.allowTempo === false ? reader.readNoTempo(arrays) : reader.read(arrays)
}

export function readTempoMapNoTempo(
    arrays: Pick<ReaderV2Input, 'beat' | 'bar'>,
    options?: Omit<ReadTempoMapOptions, 'allowTempo'>,
): ReaderV2Result {
    return readTempoMap(arrays, { ...options, allowTempo: false })
}
