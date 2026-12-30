import * as F from './fit'
import {
    diffArray,
    FPS,
    modInt,
    type Peaks,
    roundHalfUp,
    searchSorted,
    sigmoidScalar,
    sortedMedian,
    TEMPO_CLASSES,
    TIE_EPS,
} from './primitives'
import { segmentTempoFeatures } from './tempo'

export const MIN_FIT_BEATS = 8
export const MIN_COVERAGE = 0.6
export const MIN_PERIOD_DIFF = 0.005
export const OCTAVE_TOL = 0.02
export const METRIC_RATIOS: readonly number[] = [1.5, 2.0 / 3.0, 4.0 / 3.0, 0.75, 3.0, 1.0 / 3.0]
export const REACQ_TEMPO = 0.005
export const REACQ_BEATS = 0.15
export const HOLD_MIN_BEATS = 1.5
export const STEP = 4
export const PROPOSE_RATE = 3.0
export const PROPOSE_MIN = 30.0
export const LOCAL_WINDOW = 16
export const LOCAL_OFF = 0.015
export const REFINE_WINDOW = 16
export const REFINE_REACH = 12
export const REFINE_TIE = 1e-6
export const TEMPO_WINDOW = 8
export const RESTART_TEMPO = 0.005
export const RAMP_MIN_S = 2.0
export const RAMP_CLASSES = 3

export type Seg = {
    i0: number
    i1: number
    line: F.Line | null
    run: number
    rejectedGain: number
    factor: number
    margin: number
}

export type CandidateRecord = {
    readonly t_s: number
    readonly old_bpm: number
    readonly new_bpm: number
    readonly score: number
    accepted: boolean
    readonly kind: string
    readonly window_s: readonly [number, number]
}

export type SegmentConfig = {
    readonly jsConfirm: number
    readonly thConfirmMin: number
    readonly thConfirmRate: number
    readonly phaseBreakMinOffset: number
    readonly residualLimitS: number
    readonly refineBonus: number
}

function makeSeg(i0: number, i1: number, run = 0, rejectedGain = 0.0): Seg {
    return { i0, i1, line: null, run, rejectedGain, factor: 1.0, margin: 0.0 }
}

export function octaveOrMetric(r: number, metricTol = 0.01): boolean {
    const octaves = [0.5, 2.0, 0.25, 4.0]
    if (octaves.some((m) => Math.abs(r / m - 1.0) <= OCTAVE_TOL)) return true
    return METRIC_RATIOS.some((m) => Math.abs(r / m - 1.0) <= metricTol)
}

export function localPeriods(pt: Float64Array): Float64Array {
    const d = diffArray(pt)
    const n = pt.length
    if (d.length === 0) return new Float64Array(n)
    const h = TEMPO_WINDOW >>> 1
    const out = new Float64Array(n)
    const allMed = sortedMedian(d)
    for (let i = 0; i < n; i++) {
        const a = Math.max(0, i - h)
        const b = Math.min(d.length, i + h)
        out[i] = b > a ? sortedMedian(d.subarray(a, b)) : allMed
    }
    return out
}

export function splitRuns(
    beatLogits: Float64Array,
    pk: Peaks,
    latencyS: number,
    holdLogitCut: number,
): readonly [(readonly [number, number])[], (readonly [number, number])[]] {
    const pt = pk.times
    const n = pt.length
    if (n === 0) return [[], []]
    const per = localPeriods(pt)
    const runs: (readonly [number, number])[] = []
    const gaps: (readonly [number, number])[] = []
    let start = 0
    const nFrames = beatLogits.length

    for (let i = 0; i < n - 1; i++) {
        const tCur = pt[i] ?? 0
        const tNext = pt[i + 1] ?? 0
        const gap = tNext - tCur
        if (gap < HOLD_MIN_BEATS * (per[i] ?? 0)) continue
        const f0 = Math.ceil((tCur + latencyS) * FPS) + 2
        const f1 = Math.floor((tNext + latencyS) * FPS) - 2
        const lo = Math.max(f0, 0)
        const hi = Math.min(Math.max(f1, 0), nFrames)
        if (hi > lo) {
            let maxVal = beatLogits[lo] ?? Number.NEGATIVE_INFINITY
            for (let f = lo + 1; f < hi; f++) {
                const v = beatLogits[f] ?? Number.NEGATIVE_INFINITY
                if (v > maxVal) maxVal = v
            }
            if (maxVal >= holdLogitCut) continue
        }
        runs.push([start, i + 1])
        gaps.push([tCur, tNext])
        start = i + 1
    }
    runs.push([start, n])
    return [runs, gaps]
}

export function bestSplit(
    pt: Float64Array,
    pw: Float64Array,
    i0: number,
    i1: number,
    step = STEP,
): readonly [number | null, number, F.Line | null, F.Line | null] {
    const subT = pt.subarray(i0, i1)
    const subW = pw.subarray(i0, i1)
    const whole = F.fitQuick(subT, subW)
    let wholeCost: number
    if (whole) {
        wholeCost = whole.cost
    } else {
        let sumW = 0.0
        for (const w of subW) sumW += w
        wholeCost = F.CLIP * sumW
    }

    let bestK: number | null = null
    let bestGain = -1e18
    let bestA: F.Line | null = null
    let bestB: F.Line | null = null
    for (let k = i0 + MIN_FIT_BEATS; k <= i1 - MIN_FIT_BEATS; k += step) {
        const a = F.fitQuick(pt.subarray(i0, k), pw.subarray(i0, k))
        const b = F.fitQuick(pt.subarray(k, i1), pw.subarray(k, i1))
        if (!a || !b) continue
        const gain = wholeCost - (a.cost + b.cost)
        if (gain > bestGain + TIE_EPS) {
            bestK = k
            bestGain = gain
            bestA = a
            bestB = b
        }
    }
    return [bestK, bestGain, bestA, bestB]
}

export function binarySegment(
    pt: Float64Array,
    pw: Float64Array,
    i0: number,
    i1: number,
    depth = 0,
): Seg[] {
    if (i1 - i0 < 2 * MIN_FIT_BEATS || depth > 12) return [makeSeg(i0, i1)]
    const [k, gain, a, b] = bestSplit(pt, pw, i0, i1, STEP)
    if (k !== null && a && b) {
        const nMin = Math.max(Math.min(a.kept, b.kept), 1)
        if (gain >= PROPOSE_MIN && gain / nMin >= PROPOSE_RATE) {
            return [
                ...binarySegment(pt, pw, i0, k, depth + 1),
                ...binarySegment(pt, pw, k, i1, depth + 1),
            ]
        }
    }
    const seg = makeSeg(i0, i1)
    if (k !== null && a && b) {
        seg.rejectedGain = Math.max(gain, 0.0) / Math.max(Math.min(a.kept, b.kept), 1)
    }
    return [seg]
}

export function localCandidates(pt: Float64Array, i0: number, i1: number): number[] {
    if (i1 - i0 < 2 * LOCAL_WINDOW) return []
    const m = sortedMedian(diffArray(pt.subarray(i0, i1)))
    if (!(m > 0.0)) return []
    const flags: (readonly [number, boolean])[] = []
    const octaves = [0.5, 2.0, 0.25, 4.0]
    for (let k = i0; k < i1 - LOCAL_WINDOW; k += STEP) {
        const r = sortedMedian(diffArray(pt.subarray(k, k + LOCAL_WINDOW))) / m
        const octave = octaves.some((x) => Math.abs(r / x - 1.0) <= 0.03)
        flags.push([k, Math.abs(r - 1.0) > LOCAL_OFF && !octave])
    }
    const out: number[] = []
    const half = LOCAL_WINDOW >>> 1
    for (let j = 0; j < flags.length; j++) {
        const cur = flags[j]
        if (!cur) continue
        const [k, off] = cur
        const prev = j > 0 ? (flags[j - 1]?.[1] ?? false) : false
        if (off && !prev) out.push(k + half)
        if (prev && !off) out.push((flags[j - 1]?.[0] ?? 0) + half)
    }
    return out.filter((c) => c >= i0 + MIN_FIT_BEATS && c <= i1 - MIN_FIT_BEATS)
}

export function cutAt(segs: Seg[], cuts: readonly number[]): Seg[] {
    const out: Seg[] = []
    for (const sg of segs) {
        const innerSet = new Set<number>()
        for (const c of cuts) {
            if (c >= sg.i0 + MIN_FIT_BEATS && c <= sg.i1 - MIN_FIT_BEATS) innerSet.add(c)
        }
        const innerRaw = Array.from(innerSet).sort((a, b) => a - b)
        const inner: number[] = []
        let last = sg.i0
        for (const c of innerRaw) {
            if (c - last >= MIN_FIT_BEATS && sg.i1 - c >= MIN_FIT_BEATS) {
                inner.push(c)
                last = c
            }
        }
        const bounds = [sg.i0, ...inner, sg.i1]
        for (let bi = 0; bi < bounds.length - 1; bi++) {
            out.push(makeSeg(bounds[bi] ?? 0, bounds[bi + 1] ?? 0, sg.run, sg.rejectedGain))
        }
    }
    return out
}

// Try the pulse at either end when the longer windows miss beats or peaks.
// Keep fitGrown for merge tests. A short run on one side of a change can
// make the combined section look steadier than it is.
function fitSection(pt: Float64Array, pw: Float64Array): F.Line | null {
    let best = F.fitGrown(pt, pw)
    if (!best || F.coversPulse(best)) return best
    for (const size of [F.MIN_PEAKS, 2 * F.MIN_PEAKS]) {
        if (size >= pt.length) break
        for (const start of [0, pt.length - size]) {
            const end = start + size
            const local = F.fitQuick(pt.subarray(start, end), pw.subarray(start, end))
            if (!local || !F.coversPulse(local)) continue
            const line = F.fitAt(pt, pw, local.origin, local.period, best.lo, best.hi)
            if (
                line &&
                line.kept >= best.kept &&
                line.coverage >= best.coverage &&
                line.cost < best.cost - TIE_EPS
            ) {
                best = line
            }
        }
    }
    return best
}

export function fitSegments(pk: Peaks, segs: Seg[]): Seg[] {
    for (const s of segs) {
        const pt = pk.times.subarray(s.i0, s.i1)
        const pw = pk.probs.subarray(s.i0, s.i1)
        s.line = fitSection(pt, pw)
    }
    return segs
}

export function usable(line: F.Line | null): line is F.Line {
    return line !== null && line.kept >= MIN_FIT_BEATS && line.coverage >= MIN_COVERAGE
}

export function localLines(
    pk: Peaks,
    a: Seg,
    b: Seg,
    n: number,
): readonly [F.Line | null, F.Line | null] {
    const one = (s: Seg, last: boolean): F.Line | null => {
        if (!s.line) return null
        const pt = pk.times.subarray(s.i0, s.i1)
        const pw = pk.probs.subarray(s.i0, s.i1)
        const { ts, ws } = F.kept(pt, pw, s.line.origin, s.line.period)
        if (ts.length < n) return null
        const start = last ? ts.length - n : 0
        const end = last ? ts.length : n
        return F.fitQuick(ts.subarray(start, end), ws.subarray(start, end))
    }
    return [one(a, true), one(b, false)]
}

export function boundaryStands(
    pk: Peaks,
    a: Seg,
    b: Seg,
    one: F.Line | null,
    changing: boolean,
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
    cfg: SegmentConfig,
): readonly [boolean, CandidateRecord | null] {
    if (!a.line || !b.line) return [!usable(one), null]

    const gain = (one ? one.cost : Number.POSITIVE_INFINITY) - (a.line.cost + b.line.cost)
    const nMin = Math.min(a.line.kept, b.line.kept)
    const rate = gain / Math.max(nMin, 1)
    const r = a.line.period / b.line.period
    const tCut = pk.times[b.i0] ?? 0
    const thf = segmentTempoFeatures(q, mCount, tCenters, a.line, b.line, tCut)

    const isTempoStep = Math.abs(r - 1.0) > MIN_PERIOD_DIFF
    let stands = false
    const kind = isTempoStep ? 'step' : 'restart'

    if (isTempoStep) {
        // A displaced boundary mixes the two tempos in the confirmation window.
        // A strong fit can stand on its own. The coverage test still needs confirmation.
        const confirmed = changing && thf.hasTempoLocal && thf.js >= cfg.jsConfirm && thf.thAgrees
        const rateReq = changing ? cfg.thConfirmRate : 7
        const minReq = changing ? cfg.thConfirmMin : 60
        if (nMin >= MIN_FIT_BEATS && gain >= minReq && rate >= rateReq) {
            stands = true
        }
        if (!stands && confirmed) {
            if (
                nMin >= MIN_FIT_BEATS &&
                Math.max(a.line.sigma, b.line.sigma) <= 0.015 &&
                Math.min(a.line.coverage, b.line.coverage) >= 0.65
            ) {
                stands = true
            }
        }
        if (!stands) {
            const [la, lb] = localLines(pk, a, b, 16)
            if (
                la &&
                lb &&
                Math.min(la.kept, lb.kept) >= 12 &&
                Math.max(la.sigma, lb.sigma) <= 0.015
            ) {
                const lr = la.period / lb.period
                if (Math.abs(lr - 1.0) > 0.03 && !octaveOrMetric(lr, 0.01)) {
                    stands = true
                }
            }
        }
    } else {
        const rateReq = changing ? 4.0 : 7.0
        const xb = b.line.origin + roundHalfUp(F.lineBeatIndex(b.line, tCut)) * b.line.period
        const xOff = F.lineBeatIndex(a.line, xb)
        const phaseOff = Math.abs(xOff - roundHalfUp(xOff))
        if (
            nMin >= MIN_FIT_BEATS &&
            gain >= 60.0 &&
            rate >= rateReq &&
            phaseOff >= cfg.phaseBreakMinOffset
        ) {
            stands = true
        }
    }

    let cand: CandidateRecord | null = null
    if (stands || gain >= 25.0 || (thf.hasTempoLocal && thf.js >= 0.15)) {
        const score = sigmoidScalar(0.5 * (Math.min(rate, 20.0) - 4.0) + 3.0 * thf.js)
        const halfW = Math.min(2.0 * Math.max(a.line.period, b.line.period), 2.0)
        cand = {
            t_s: tCut,
            old_bpm: F.lineBpm(a.line),
            new_bpm: F.lineBpm(b.line),
            score,
            accepted: stands,
            kind,
            window_s: [Math.max(0.0, tCut - halfW), tCut + halfW],
        }
    }
    return [stands, cand]
}

export function acceptPass(
    pk: Peaks,
    segs: Seg[],
    changing: boolean,
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
    cfg: SegmentConfig,
    ledger: CandidateRecord[] | null,
): Seg[] {
    let changed = true
    while (changed) {
        changed = false
        for (let j = 0; j < segs.length - 1; j++) {
            const a = segs[j]
            const b = segs[j + 1]
            if (!a || a.run !== b?.run) continue
            const both = makeSeg(a.i0, b.i1, a.run)
            const one = F.fitGrown(
                pk.times.subarray(both.i0, both.i1),
                pk.probs.subarray(both.i0, both.i1),
            )
            const [stands, cand] = boundaryStands(pk, a, b, one, changing, q, mCount, tCenters, cfg)
            if (!stands) {
                if (cand) ledger?.push(cand)
                both.line = one
                both.rejectedGain = Math.max(a.rejectedGain, b.rejectedGain)
                segs.splice(j, 2, both)
                changed = true
                break
            }
        }
    }

    if (!ledger) return segs
    for (let j = 0; j < segs.length - 1; j++) {
        const a = segs[j]
        const b = segs[j + 1]
        if (!a?.line || !b?.line || a.run !== b.run) continue
        const one = F.fitGrown(pk.times.subarray(a.i0, b.i1), pk.probs.subarray(a.i0, b.i1))
        const [, cand] = boundaryStands(pk, a, b, one, changing, q, mCount, tCenters, cfg)
        if (cand) {
            cand.accepted = true
            ledger.push(cand)
        }
    }
    return segs
}

export function driftRuns(
    pt: Float64Array,
    line: F.Line,
    limitS = 0.025,
): (readonly [number, number])[] {
    const n = pt.length
    if (n === 0) return []
    const tol = Math.max(limitS, F.KEEP_TOL * line.period)
    const d = new Float64Array(n)
    const side = new Float64Array(n)
    const off = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
        const x = ((pt[i] ?? 0) - line.origin) / line.period
        const diff = x - Math.floor(x + 0.5)
        side[i] = Math.sign(diff)
        const di = Math.abs(diff) * line.period
        d[i] = di
        if (di > tol) off[i] = 1
    }
    const raw: [number, number][] = []
    let i = 0
    while (i < n) {
        if (!off[i]) {
            i++
            continue
        }
        let j = i
        while (j < n && off[j]) j++
        const prev = raw[raw.length - 1]
        if (prev && i - prev[1] < MIN_FIT_BEATS) {
            prev[1] = j
        } else {
            raw.push([i, j])
        }
        i = j
    }
    const runs: (readonly [number, number])[] = []
    for (const [a, b] of raw) {
        const before = d.subarray(Math.max(0, a - MIN_FIT_BEATS), a)
        const after = d.subarray(b, b + MIN_FIT_BEATS)
        const held =
            before.length === MIN_FIT_BEATS &&
            after.length === MIN_FIT_BEATS &&
            sortedMedian(before) <= tol &&
            sortedMedian(after) <= tol &&
            (side[a] ?? 0) === (side[b - 1] ?? 0)
        if (!held) runs.push([a, b])
    }
    return runs
}

export function residualResplitPass(
    pk: Peaks,
    bk: Peaks,
    segs: Seg[],
    changing: boolean,
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
    cfg: SegmentConfig,
    ledger: CandidateRecord[] | null,
): Seg[] {
    const newCuts: number[] = []
    for (const s of segs) {
        if (!s.line || s.i1 - s.i0 < 2 * MIN_FIT_BEATS) continue
        const pt = pk.times.subarray(s.i0, s.i1)
        const runs = driftRuns(pt, s.line, cfg.residualLimitS)
        let added = 0
        for (const [ra, rb] of runs) {
            if (rb - ra < MIN_FIT_BEATS) continue
            const w0 = Math.max(s.i0, s.i0 + ra - 16)
            const w1 = Math.min(s.i1, s.i0 + rb + 16)
            if (w1 - w0 < 2 * MIN_FIT_BEATS) continue
            const [k, gain, aLn, bLn] = bestSplit(pk.times, pk.probs, w0, w1, 2)
            if (k !== null && aLn && bLn) {
                const nMin = Math.max(Math.min(aLn.kept, bLn.kept), 1)
                if (gain >= PROPOSE_MIN && gain / nMin >= PROPOSE_RATE) {
                    newCuts.push(k)
                    added++
                    if (added >= 2) break
                }
            }
        }
    }
    if (newCuts.length === 0) return segs
    let segs2 = cutAt(segs, newCuts)
    fitSegments(pk, segs2)
    segs2 = refineBoundaries(pk, bk, segs2, cfg.refineBonus)
    segs2 = acceptPass(pk, segs2, changing, q, mCount, tCenters, cfg, ledger)
    return segs2
}

function holdsPhase(
    pk: Peaks,
    s: Seg,
    own: F.Line,
    other: F.Line,
    after: boolean,
    n: number,
    share: number,
): boolean {
    const pt = pk.times.subarray(s.i0, s.i1)
    const pw = pk.probs.subarray(s.i0, s.i1)
    const pOwn = own.period
    let ks0: number
    let ks1: number
    let reach: number
    if (after) {
        const k0 = roundHalfUp(F.lineBeatIndex(own, pt[0] ?? 0))
        ks0 = k0
        ks1 = k0 + n - 1
        reach = ((pt[pt.length - 1] ?? 0) - (own.origin + k0 * pOwn)) / pOwn + 1.0
    } else {
        const k1 = roundHalfUp(F.lineBeatIndex(own, pt[pt.length - 1] ?? 0))
        ks0 = k1 - n + 1
        ks1 = k1
        reach = (own.origin + k1 * pOwn - (pt[0] ?? 0)) / pOwn + 1.0
    }
    const lo = own.origin + (ks0 - 0.5) * pOwn
    const hi = own.origin + (ks1 + 0.5) * pOwn
    let wo = 0.0
    let wx = 0.0
    for (let i = 0; i < pt.length; i++) {
        const t = pt[i] ?? 0
        if (t < lo || t >= hi) continue
        const w = pw[i] ?? 0
        const xo = (t - own.origin) / pOwn
        const xx = (t - other.origin) / other.period
        const dOwn = Math.abs(xo - Math.floor(xo + 0.5))
        const dOth = Math.abs(xx - Math.floor(xx + 0.5))
        if (dOwn <= F.KEEP_TOL && dOwn <= dOth) wo += w
        if (dOth <= F.KEEP_TOL && dOth < dOwn) wx += w
    }
    return reach >= n - 1e-9 && wo > 0.0 && wo >= share * (wo + wx)
}

export function restartMerges(
    pk: Peaks,
    segs: Seg[],
    holdBeats: number,
    holdShare = 0.67,
    minOffset = 0.1,
): Seg[] {
    if (holdBeats <= 0) return segs
    let j = 0
    while (j < segs.length - 1) {
        const a = segs[j]
        const b = segs[j + 1]
        if (!a?.line || !b?.line || a.run !== b.run) {
            j++
            continue
        }
        if (Math.abs(a.line.period / b.line.period - 1.0) > RESTART_TEMPO) {
            j++
            continue
        }
        const xb =
            b.line.origin +
            roundHalfUp(F.lineBeatIndex(b.line, pk.times[b.i0] ?? 0)) * b.line.period
        const x = F.lineBeatIndex(a.line, xb)
        const off = Math.abs(x - roundHalfUp(x))
        if (
            off < minOffset ||
            (holdsPhase(pk, a, a.line, b.line, false, holdBeats, holdShare) &&
                holdsPhase(pk, b, b.line, a.line, true, holdBeats, holdShare))
        ) {
            j++
            continue
        }
        const both = makeSeg(a.i0, b.i1, a.run, Math.max(a.rejectedGain, b.rejectedGain))
        both.line = F.fitGrown(
            pk.times.subarray(both.i0, both.i1),
            pk.probs.subarray(both.i0, both.i1),
        )
        if (!usable(both.line)) {
            j++
            continue
        }
        segs.splice(j, 2, both)
        j = Math.max(j - 1, 0)
    }
    return segs
}

function localCost(pt: Float64Array, pw: Float64Array, line: F.Line): number {
    const n = pt.length
    if (n === 0) return 0.0
    let sum = 0.0
    for (let i = 0; i < n; i++) {
        const x = ((pt[i] ?? 0) - line.origin) / line.period
        const r = ((x - Math.floor(x + 0.5)) * line.period) / F.SCALE
        const r2 = r * r
        sum += (pw[i] ?? 0) * (r2 < F.CLIP ? r2 : F.CLIP)
    }
    return sum
}

export function refineBoundaries(
    pk: Peaks,
    bk: Peaks,
    segs: Seg[],
    refineBonus = 0.75,
    reach = REFINE_REACH,
): Seg[] {
    const pt = pk.times
    const pw = pk.probs
    for (let j = 0; j < segs.length - 1; j++) {
        const a = segs[j]
        const b = segs[j + 1]
        if (!a?.line || !b?.line || a.run !== b.run) continue
        const A = a.line
        const B = b.line
        const k0 = roundHalfUp(F.lineBeatIndex(A, pt[b.i0] ?? 0))
        let bestCost = Number.POSITIVE_INFINITY
        let bestCut: number | null = null
        for (let d = -reach; d <= reach; d++) {
            const tb = A.origin + (k0 + d) * A.period
            const cut = searchSorted(pt, tb - 0.25 * A.period)
            if (cut - a.i0 < MIN_FIT_BEATS || b.i1 - cut < MIN_FIT_BEATS) continue
            const lo = Math.max(searchSorted(pt, tb - REFINE_WINDOW * A.period), a.i0)
            const hi = Math.min(searchSorted(pt, tb + REFINE_WINDOW * B.period), b.i1)
            let cost =
                localCost(pt.subarray(lo, cut), pw.subarray(lo, cut), A) +
                localCost(pt.subarray(cut, hi), pw.subarray(cut, hi), B)
            if (refineBonus > 0.0 && bk.times.length > 0) {
                let minBarDist = Number.POSITIVE_INFINITY
                for (const bt of bk.times) {
                    const dist = Math.abs(bt - tb)
                    if (dist < minBarDist) minBarDist = dist
                }
                if (minBarDist <= 0.07) cost -= refineBonus
            }
            if (cost < bestCost - REFINE_TIE) {
                bestCost = cost
                bestCut = cut
            }
        }
        if (bestCut !== null && bestCut !== b.i0) {
            a.i1 = bestCut
            b.i0 = bestCut
            a.line = fitSection(pt.subarray(a.i0, a.i1), pw.subarray(a.i0, a.i1))
            b.line = fitSection(pt.subarray(b.i0, b.i1), pw.subarray(b.i0, b.i1))
        }
    }
    return segs
}

export function mergeSame(pk: Peaks, segs: Seg[], changing: boolean): Seg[] {
    let j = 0
    while (j < segs.length - 1) {
        const a = segs[j]
        const b = segs[j + 1]
        if (a?.line && b?.line && a.run === b.run) {
            const bFirst =
                b.line.origin + roundHalfUp(F.lineBeatIndex(b.line, b.line.lo)) * b.line.period
            const x = F.lineBeatIndex(a.line, bFirst)
            if (
                Math.abs(a.line.period / b.line.period - 1.0) <= REACQ_TEMPO &&
                Math.abs(x - roundHalfUp(x)) <= REACQ_BEATS
            ) {
                const both = makeSeg(a.i0, b.i1, a.run, Math.max(a.rejectedGain, b.rejectedGain))
                both.margin = Math.min(a.margin, b.margin)
                const pt = pk.times.subarray(both.i0, both.i1)
                const pw = pk.probs.subarray(both.i0, both.i1)
                const cands = [
                    F.fitAt(pt, pw, a.line.origin, a.line.period, a.line.lo, b.line.hi),
                    F.fitAt(pt, pw, b.line.origin, b.line.period, a.line.lo, b.line.hi),
                    F.fitGrown(pt, pw),
                ].filter((f): f is F.Line => f !== null)
                const firstCand = cands[0]
                if (firstCand) {
                    let best = firstCand
                    for (let ci = 1; ci < cands.length; ci++) {
                        const cand = cands[ci]
                        if (cand && cand.cost < best.cost - TIE_EPS) best = cand
                    }
                    // Nearly equal rates can still drift apart over a long section.
                    // Allow at most the cost of one fully weighted outlier.
                    if (
                        !changing ||
                        (usable(best) && best.cost <= a.line.cost + b.line.cost + F.CLIP)
                    ) {
                        both.line = best
                        segs.splice(j, 2, both)
                        continue
                    }
                }
            }
        }
        j++
    }
    return segs
}

export function isRamp(
    pk: Peaks,
    seg: Seg,
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
): boolean {
    const pt = pk.times.subarray(seg.i0, seg.i1)
    if (pt.length < 2 || (pt[pt.length - 1] ?? 0) - (pt[0] ?? 0) < RAMP_MIN_S) return false
    const tFirst = pt[0] ?? 0
    const tLast = pt[pt.length - 1] ?? 0
    let cls: Int32Array
    if (q && tCenters && mCount >= 2) {
        const clsList: number[] = []
        for (let m = 0; m < mCount; m++) {
            const tc = tCenters[m] ?? 0
            if (tc < tFirst || tc > tLast) continue
            const base = m * TEMPO_CLASSES
            let rowMax = q[base] ?? 0
            for (let c = 1; c < TEMPO_CLASSES; c++) {
                const v = q[base + c] ?? 0
                if (v > rowMax) rowMax = v
            }
            const thresh = rowMax - TIE_EPS
            let bestC = 0
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                if ((q[base + c] ?? 0) >= thresh) {
                    bestC = c
                    break
                }
            }
            clsList.push(bestC)
        }
        if (clsList.length < 2) return false
        cls = Int32Array.from(clsList)
    } else if (pt.length < 4) {
        return false
    } else {
        const lp = localPeriods(pt)
        cls = new Int32Array(lp.length)
        for (let i = 0; i < lp.length; i++) {
            const raw = Math.log2(60.0 / Math.max(lp[i] ?? 0, 1e-6))
            const frac = ((raw % 1.0) + 1.0) % 1.0
            cls[i] = modInt(Math.floor(frac * TEMPO_CLASSES), TEMPO_CLASSES)
        }
    }

    let total = 0
    let allNonNeg = true
    let allNonPos = true
    for (let i = 0; i < cls.length - 1; i++) {
        const step = modInt((cls[i + 1] ?? 0) - (cls[i] ?? 0) + 12, 24) - 12
        total += step
        if (step < 0) allNonNeg = false
        if (step > 0) allNonPos = false
    }
    return (allNonNeg || allNonPos) && Math.abs(total) >= RAMP_CLASSES
}

export function proposeCutsForRun(
    pk: Peaks,
    i0: number,
    i1: number,
    runIdx: number,
    viterbiTimes: readonly number[],
): Seg[] {
    let runSegs = binarySegment(pk.times, pk.probs, i0, i1)
    for (const s of runSegs) s.run = runIdx
    if (viterbiTimes.length > 0) {
        const vitCuts: number[] = []
        const tLo = pk.times[i0] ?? 0
        const tHi = pk.times[i1 - 1] ?? 0
        for (const tv of viterbiTimes) {
            if (tv >= tLo && tv <= tHi) {
                const idx = searchSorted(pk.times, tv - 0.035)
                if (idx >= i0 + MIN_FIT_BEATS && idx <= i1 - MIN_FIT_BEATS) {
                    vitCuts.push(idx)
                }
            }
        }
        if (vitCuts.length > 0) runSegs = cutAt(runSegs, vitCuts)
    }
    const locCuts: number[] = []
    for (const s of runSegs) {
        locCuts.push(...localCandidates(pk.times, s.i0, s.i1))
    }
    if (locCuts.length > 0) runSegs = cutAt(runSegs, locCuts)
    return runSegs
}
