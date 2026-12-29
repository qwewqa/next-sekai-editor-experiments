import { coversPulse, type Line, lineBpm } from './fit'
import {
    circDist,
    diffArray,
    foldedClass,
    FPS,
    HEAD_STRIDE,
    js2Divergence,
    LO_CLIP,
    maxima,
    maxNear,
    modInt,
    PEAK_RADIUS,
    type Platt,
    roundHalfUp,
    searchSorted,
    sortedMedian,
    TEMPO_CLASSES,
    TIE_EPS,
} from './primitives'

export const SPAN_TRIM_S = 2.0
export const MIN_MODE_SECONDS = 10
export const EV_RADIUS = 2
export const CONT_LO = 0.71
export const CONT_HI = 1.41
export const EXACT_TWO = 0.02
const BAR_DURATION_TOLERANCE = 0.1
export const BAR_MIN_FOR_DUR = 3
export const FACTORS: readonly number[] = [0.5, 1.0, 2.0]
export const ALL_FACTORS: readonly number[] = [0.25, 0.5, 1.0, 2.0, 4.0]

export type TempoBoundaryFeatures = {
    readonly hasTempoLocal: boolean
    readonly js: number
    readonly classDiff: number
    readonly thAgrees: boolean
    readonly massPre: number
    readonly massPost: number
}

export type RawSectionForHalve = {
    readonly start_s: number
    readonly end_s: number | null
    readonly bpm: number
    readonly bar_beats_half: number | null
    readonly bar_starts: readonly number[]
}

export function beatSpanSeconds(
    beatLogits: Float64Array,
    logitCut: number,
): readonly [number, number] | null {
    const idx = maxima(beatLogits, PEAK_RADIUS)
    let first = -1
    let last = -1
    let count = 0
    for (const k of idx) {
        if ((beatLogits[k] ?? 0) > logitCut) {
            if (first < 0) first = k
            last = k
            count++
        }
    }
    if (count < 2) return null
    return [first / FPS + SPAN_TRIM_S, last / FPS - SPAN_TRIM_S]
}

export function offModeScore(
    q: Float64Array,
    mCount: number,
    beatLogits: Float64Array,
    logitCut: number,
): readonly [number, number] {
    const sp = beatSpanSeconds(beatLogits, logitCut)
    if (!sp || mCount === 0) return [0.0, 0]
    const sec = new Int32Array(mCount)
    for (let m = 0; m < mCount; m++) {
        sec[m] = Math.floor((m * HEAD_STRIDE + 1.5) / FPS)
    }
    const nSec = (sec[mCount - 1] ?? 0) + 1
    const sums = new Float64Array(nSec * TEMPO_CLASSES)
    for (let m = 0; m < mCount; m++) {
        const s = sec[m] ?? 0
        const dstBase = s * TEMPO_CLASSES
        const srcBase = m * TEMPO_CLASSES
        for (let c = 0; c < TEMPO_CLASSES; c++) {
            sums[dstBase + c] = (sums[dstBase + c] ?? 0) + (q[srcBase + c] ?? 0)
        }
    }
    const keptSec: number[] = []
    for (let s = 0; s < nSec; s++) {
        if (s >= sp[0] && s + 1.0 <= sp[1]) keptSec.push(s)
    }
    const counted = keptSec.length
    if (counted < MIN_MODE_SECONDS) return [0.0, counted]

    const top = new Int32Array(counted)
    const counts = new Int32Array(TEMPO_CLASSES)
    for (let i = 0; i < counted; i++) {
        const base = (keptSec[i] ?? 0) * TEMPO_CLASSES
        let bestC = 0
        let bestV = sums[base] ?? 0
        for (let c = 1; c < TEMPO_CLASSES; c++) {
            const v = sums[base + c] ?? 0
            if (v > bestV + TIE_EPS) {
                bestV = v
                bestC = c
            }
        }
        top[i] = bestC
        counts[bestC] = (counts[bestC] ?? 0) + 1
    }
    let modeC = 0
    let modeCnt = counts[0] ?? 0
    for (let c = 1; c < TEMPO_CLASSES; c++) {
        const cnt = counts[c] ?? 0
        if (cnt > modeCnt) {
            modeCnt = cnt
            modeC = c
        }
    }
    let off = 0
    for (let i = 0; i < counted; i++) {
        if (circDist(top[i] ?? 0, modeC) > 1) off++
    }
    return [off / counted, counted]
}

export function viterbiTempoJumps(
    q: Float64Array,
    mCount: number,
    tCenters: Float64Array,
    switchPenalty = 18.0,
    adjPenalty = 1.5,
    dedupS = 1.5,
): number[] {
    if (mCount < 2) return []
    const logq = new Float64Array(mCount * TEMPO_CLASSES)
    for (let i = 0; i < logq.length; i++) {
        const v = q[i] ?? 0
        logq[i] = Math.log(v > 1e-6 ? v : 1e-6)
    }
    const trans = new Float64Array(TEMPO_CLASSES * TEMPO_CLASSES)
    for (let i = 0; i < TEMPO_CLASSES; i++) {
        for (let j = 0; j < TEMPO_CLASSES; j++) {
            const d = circDist(i, j)
            trans[i * TEMPO_CLASSES + j] = d === 0 ? 0.0 : d === 1 ? -adjPenalty : -switchPenalty
        }
    }

    const dp = new Float64Array(mCount * TEMPO_CLASSES)
    const back = new Int32Array(mCount * TEMPO_CLASSES)
    for (let c = 0; c < TEMPO_CLASSES; c++) {
        dp[c] = logq[c] ?? 0
    }
    const colScores = new Float64Array(TEMPO_CLASSES)

    for (let t = 1; t < mCount; t++) {
        const prevBase = (t - 1) * TEMPO_CLASSES
        const curBase = t * TEMPO_CLASSES
        for (let cur = 0; cur < TEMPO_CLASSES; cur++) {
            let maxS = Number.NEGATIVE_INFINITY
            for (let prev = 0; prev < TEMPO_CLASSES; prev++) {
                const sc = (dp[prevBase + prev] ?? 0) + (trans[prev * TEMPO_CLASSES + cur] ?? 0)
                colScores[prev] = sc
                if (sc > maxS) maxS = sc
            }
            const thresh = maxS - TIE_EPS
            let bestP = 0
            for (let prev = 0; prev < TEMPO_CLASSES; prev++) {
                if ((colScores[prev] ?? 0) >= thresh) {
                    bestP = prev
                    break
                }
            }
            dp[curBase + cur] = (colScores[bestP] ?? 0) + (logq[curBase + cur] ?? 0)
            back[curBase + cur] = bestP
        }
    }

    const path = new Int32Array(mCount)
    const lastBase = (mCount - 1) * TEMPO_CLASSES
    let bestLast = 0
    let bestLastS = dp[lastBase] ?? 0
    for (let c = 1; c < TEMPO_CLASSES; c++) {
        const sc = dp[lastBase + c] ?? 0
        if (sc > bestLastS + TIE_EPS) {
            bestLastS = sc
            bestLast = c
        }
    }
    path[mCount - 1] = bestLast
    for (let t = mCount - 2; t >= 0; t--) {
        path[t] = back[(t + 1) * TEMPO_CLASSES + (path[t + 1] ?? 0)] ?? 0
    }

    const jumps: number[] = []
    for (let t = 1; t < mCount; t++) {
        if (circDist(path[t] ?? 0, path[t - 1] ?? 0) >= 2) {
            const tj = tCenters[t] ?? 0
            const lastJump = jumps[jumps.length - 1]
            if (lastJump === undefined || tj - lastJump >= dedupS) {
                jumps.push(tj)
            }
        }
    }
    return jumps
}

export function massNear(p: Float64Array, c: number): number {
    return (
        (p[modInt(c - 1, TEMPO_CLASSES)] ?? 0) +
        (p[modInt(c, TEMPO_CLASSES)] ?? 0) +
        (p[modInt(c + 1, TEMPO_CLASSES)] ?? 0)
    )
}

export function segmentTempoFeatures(
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
    aLine: Line,
    bLine: Line,
    tCut: number,
    winS = 4.0,
    gapS = 0.25,
): TempoBoundaryFeatures {
    if (!q || !tCenters || mCount < 4) {
        return {
            hasTempoLocal: false,
            js: 0.0,
            classDiff: 0,
            thAgrees: false,
            massPre: 0.0,
            massPost: 0.0,
        }
    }
    const preLo = Math.max(aLine.lo, tCut - winS)
    const preHi = tCut - gapS
    const postLo = tCut + gapS
    const postHi = Math.min(bLine.hi, tCut + winS)
    if (preHi <= preLo || postHi <= postLo) {
        return {
            hasTempoLocal: false,
            js: 0.0,
            classDiff: 0,
            thAgrees: false,
            massPre: 0.0,
            massPost: 0.0,
        }
    }

    const pa = new Float64Array(TEMPO_CLASSES)
    const pb = new Float64Array(TEMPO_CLASSES)
    let preCnt = 0
    let postCnt = 0
    for (let m = 0; m < mCount; m++) {
        const tc = tCenters[m] ?? 0
        if (tc >= preLo - 1e-9 && tc <= preHi + 1e-9) {
            preCnt++
            const base = m * TEMPO_CLASSES
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                pa[c] = (pa[c] ?? 0) + (q[base + c] ?? 0)
            }
        }
        if (tc >= postLo - 1e-9 && tc <= postHi + 1e-9) {
            postCnt++
            const base = m * TEMPO_CLASSES
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                pb[c] = (pb[c] ?? 0) + (q[base + c] ?? 0)
            }
        }
    }
    if (preCnt < 2 || postCnt < 2) {
        return {
            hasTempoLocal: false,
            js: 0.0,
            classDiff: 0,
            thAgrees: false,
            massPre: 0.0,
            massPost: 0.0,
        }
    }

    let sumA = 0.0
    let sumB = 0.0
    for (let c = 0; c < TEMPO_CLASSES; c++) {
        pa[c] = (pa[c] ?? 0) / preCnt
        pb[c] = (pb[c] ?? 0) / postCnt
        sumA += pa[c] ?? 0
        sumB += pb[c] ?? 0
    }
    const denA = Math.max(sumA, 1e-12)
    const denB = Math.max(sumB, 1e-12)
    for (let c = 0; c < TEMPO_CLASSES; c++) {
        pa[c] = (pa[c] ?? 0) / denA
        pb[c] = (pb[c] ?? 0) / denB
    }

    const js = js2Divergence(pa, pb)
    let topA = 0
    let topB = 0
    for (let c = 1; c < TEMPO_CLASSES; c++) {
        if ((pa[c] ?? 0) > (pa[topA] ?? 0) + TIE_EPS) topA = c
        if ((pb[c] ?? 0) > (pb[topB] ?? 0) + TIE_EPS) topB = c
    }
    const cd = circDist(topA, topB)
    const ca = foldedClass(aLine.period)
    const cb = foldedClass(bLine.period)
    const maA = massNear(pa, ca)
    const maB = massNear(pa, cb)
    const mbB = massNear(pb, cb)
    const mbA = massNear(pb, ca)
    const thAgrees =
        circDist(ca, cb) >= 1 &&
        maA >= 0.45 &&
        mbB >= 0.45 &&
        maA >= maB + 0.15 &&
        mbB >= mbA + 0.15
    return {
        hasTempoLocal: true,
        js,
        classDiff: cd,
        thAgrees,
        massPre: maA,
        massPost: mbB,
    }
}

export function tempoHeadModalBpm(
    q: Float64Array | null,
    mCount: number,
): readonly [number | null, number | null] {
    if (!q || mCount === 0) return [null, null]
    const meanQ = new Float64Array(TEMPO_CLASSES)
    for (let m = 0; m < mCount; m++) {
        const base = m * TEMPO_CLASSES
        for (let c = 0; c < TEMPO_CLASSES; c++) {
            meanQ[c] = (meanQ[c] ?? 0) + (q[base + c] ?? 0)
        }
    }
    let sumQ = 0.0
    for (let c = 0; c < TEMPO_CLASSES; c++) {
        meanQ[c] = (meanQ[c] ?? 0) / mCount
        sumQ += meanQ[c] ?? 0
    }
    const den = Math.max(sumQ, 1e-12)
    let ent = 0.0
    let bestC = 0
    for (let c = 0; c < TEMPO_CLASSES; c++) {
        const v = (meanQ[c] ?? 0) / den
        meanQ[c] = v
        if (v > 1e-15) ent -= v * Math.log2(v)
        if (c > 0 && v > (meanQ[bestC] ?? 0) + TIE_EPS) bestC = c
    }
    if (ent >= 3.5) return [null, bestC]
    let bpm = 2.0 ** ((bestC + 0.5) / TEMPO_CLASSES)
    while (bpm < 80.0) bpm *= 2.0
    while (bpm > 160.0) bpm *= 0.5
    return [bpm, bestC]
}

export function sectionTempoAgreement(
    q: Float64Array | null,
    mCount: number,
    tCenters: Float64Array | null,
    startS: number,
    endS: number,
    bpm: number,
): number {
    if (!q || !tCenters || mCount === 0) return 0.0
    const meanQ = new Float64Array(TEMPO_CLASSES)
    let cnt = 0
    for (let m = 0; m < mCount; m++) {
        const tc = tCenters[m] ?? 0
        if (tc >= startS && tc <= endS) {
            cnt++
            const base = m * TEMPO_CLASSES
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                meanQ[c] = (meanQ[c] ?? 0) + (q[base + c] ?? 0)
            }
        }
    }
    if (cnt === 0) return 0.0
    for (let c = 0; c < TEMPO_CLASSES; c++) meanQ[c] = (meanQ[c] ?? 0) / cnt
    let bestC = 0
    for (let c = 1; c < TEMPO_CLASSES; c++) {
        if ((meanQ[c] ?? 0) > (meanQ[bestC] ?? 0) + TIE_EPS) bestC = c
    }
    const cSec = foldedClass(60.0 / bpm)
    return circDist(bestC, cSec)
}

export function levelEvidence(
    beatLogits: Float64Array,
    line: Line,
    factor: number,
    cal: Platt,
    latencyS: number,
): readonly [number, number] {
    const period = line.period / factor
    const nBeats = Math.max(1.0, (line.hi - line.lo) / line.period)
    const nPhases = factor < 1.0 ? Math.max(1, roundHalfUp(1.0 / factor)) : 1
    let bestE = -1e18
    let bestO = line.origin
    for (let ph = 0; ph < nPhases; ph++) {
        const o = line.origin + ph * line.period
        const k0 = Math.ceil((line.lo - o) / period - 1e-9)
        const k1 = Math.floor((line.hi - o) / period + 1e-9)
        if (k1 < k0) continue
        const lenG = k1 - k0 + 1
        const g = new Float64Array(lenG)
        for (let i = 0; i < lenG; i++) g[i] = o + period * (k0 + i)
        const loG = cal.logOdds(maxNear(beatLogits, g, latencyS, EV_RADIUS), LO_CLIP)
        let sumG = 0.0
        for (let i = 0; i < lenG; i++) sumG += loG[i] ?? 0
        const eg = sumG / lenG

        let eh = 0.0
        if (lenG > 1) {
            const lenH = lenG - 1
            const h = new Float64Array(lenH)
            for (let i = 0; i < lenH; i++) h[i] = (g[i] ?? 0) + 0.5 * period
            const loH = cal.logOdds(maxNear(beatLogits, h, latencyS, EV_RADIUS), LO_CLIP)
            let sumH = 0.0
            for (let i = 0; i < lenH; i++) sumH += loH[i] ?? 0
            eh = sumH / lenH
        }
        const e = nBeats * (eg - eh)
        if (e > bestE + TIE_EPS) {
            bestE = e
            bestO = o
        }
    }
    return [bestE > -1e17 ? bestE : Number.NEGATIVE_INFINITY, bestO]
}

/** The median interval between downbeats in the given part of a sorted track. */
export function barDurationIn(
    barTimes: Float64Array,
    { lo, hi }: Pick<Line, 'lo' | 'hi'>,
): number | null {
    const first = searchSorted(barTimes, lo)
    let end = first
    while (end < barTimes.length && (barTimes[end] ?? Infinity) <= hi) end++
    if (end - first < BAR_MIN_FOR_DUR + 1) return null
    return sortedMedian(diffArray(barTimes.subarray(first, end)))
}

export function levelPathDp(
    beatLogits: Float64Array,
    lines: readonly Line[],
    barTimes: Float64Array,
    cal: Platt,
    latencyS: number,
    jumpPrice = 20.0,
    switchPrice = 4000.0,
): readonly [number[], number[], number, number] {
    const n = lines.length
    if (n === 0) return [[], [], 1.0, 0.0]

    const ev: Map<number, number>[] = []
    const bdur: (number | null)[] = []
    for (const ln of lines) {
        const map = new Map<number, number>()
        for (const f of ALL_FACTORS) {
            map.set(f, levelEvidence(beatLogits, ln, f, cal, latencyS)[0])
        }
        const bar = barDurationIn(barTimes, ln)
        const twoBeats =
            bar !== null && Math.abs(bar / (2 * ln.period) - 1) <= BAR_DURATION_TOLERANCE + TIE_EPS
        if (lineBpm(ln) >= 50 - TIE_EPS && coversPulse(ln) && !twoBeats) {
            // Weak offbeats can favor double tempo. Let a faster grid win only
            // if it fits the neighboring sections better.
            const pulse = map.get(1) ?? 0
            for (const [factor, score] of map) {
                if (factor > 1 && score > pulse) map.set(factor, pulse)
            }
        }
        ev.push(map)
        bdur.push(bar)
    }

    const trans = (i: number, fa: number, fb: number): number => {
        const a = lines[i]
        const b = lines[i + 1]
        if (!a || !b) return 0.0
        const rho = (lineBpm(a) * fa) / (lineBpm(b) * fb)
        let c = 0.0
        if (!(rho >= CONT_LO && rho <= CONT_HI)) c += jumpPrice
        const mults = [2.0, 0.5, 4.0, 0.25]
        if (mults.some((m) => Math.abs(rho / m - 1.0) <= EXACT_TWO)) {
            const da = bdur[i] ?? null
            const db = bdur[i + 1] ?? null
            const changes =
                da !== null && db !== null && Math.abs(da / db - 1.0) > BAR_DURATION_TOLERANCE
            if (!changes) c += switchPrice
        }
        return c
    }

    const cost: Map<number, number>[] = []
    const back: Map<number, number>[] = [new Map<number, number>()]
    const c0 = new Map<number, number>()
    for (const f of FACTORS) c0.set(f, -(ev[0]?.get(f) ?? 0))
    cost.push(c0)

    for (let i = 1; i < n; i++) {
        const prevCost = cost[i - 1]
        const cRow = new Map<number, number>()
        const bRow = new Map<number, number>()
        for (const fb of FACTORS) {
            let bestFa = FACTORS[0] ?? 0.5
            let bestV = (prevCost?.get(bestFa) ?? 0) + trans(i - 1, bestFa, fb)
            for (let fi = 1; fi < FACTORS.length; fi++) {
                const fa = FACTORS[fi] ?? 1.0
                const v = (prevCost?.get(fa) ?? 0) + trans(i - 1, fa, fb)
                if (v < bestV - TIE_EPS) {
                    bestV = v
                    bestFa = fa
                }
            }
            cRow.set(fb, bestV - (ev[i]?.get(fb) ?? 0))
            bRow.set(fb, bestFa)
        }
        cost.push(cRow)
        back.push(bRow)
    }

    const lastCost = cost[n - 1]
    let fEnd = FACTORS[0] ?? 0.5
    let bestEnd = lastCost?.get(fEnd) ?? 0
    for (let fi = 1; fi < FACTORS.length; fi++) {
        const f = FACTORS[fi] ?? 1.0
        const v = lastCost?.get(f) ?? 0
        if (v < bestEnd - TIE_EPS) {
            bestEnd = v
            fEnd = f
        }
    }
    const path: number[] = [fEnd]
    for (let i = n - 1; i >= 1; i--) {
        fEnd = back[i]?.get(fEnd) ?? 1.0
        path.push(fEnd)
    }
    path.reverse()

    const totals = new Map<number, number>()
    for (const g of FACTORS) {
        const prods = path.map((fs) => fs * g)
        if (prods.every((x) => x >= 0.25 - 1e-9 && x <= 4.0 + 1e-9)) {
            let sum = 0.0
            for (let i = 0; i < n; i++) {
                sum += ev[i]?.get(prods[i] ?? 1.0) ?? 0
            }
            totals.set(g, sum)
        }
    }

    const ranked = Array.from(totals.keys()).sort((a, b) => {
        const va = totals.get(a) ?? 0
        const vb = totals.get(b) ?? 0
        if (vb !== va) return vb - va
        return a - b
    })
    const gBest = ranked[0] ?? 1.0
    let gMargin = 0.0
    if (ranked.length > 1) {
        const r1 = ranked[1] ?? 1.0
        const top = totals.get(gBest) ?? 0
        const second = totals.get(r1) ?? 0
        gMargin = (top - second) / Math.max(Math.abs(top), 1e-9)
    }

    const factorsOut = path.map((p) => p * gBest)
    const marginsOut: number[] = []
    for (let i = 0; i < n; i++) {
        const vals = Array.from(ev[i]?.values() ?? []).sort((a, b) => b - a)
        const v0 = vals[0] ?? 0
        const v1 = vals[1] ?? 0
        const m = vals.length > 1 ? (v0 - v1) / Math.max(Math.abs(v0), 1e-9) : 0.0
        marginsOut.push(m)
    }
    return [factorsOut, marginsOut, gBest, gMargin]
}

export function doubledSignsForHalve(
    sections: readonly RawSectionForHalve[],
    beatLogits: Float64Array,
    barLogits: Float64Array,
    latencyS: number,
    minBeats = 32,
): readonly [number, number] | null {
    const n = beatLogits.length
    const evenV: number[] = []
    const oddV: number[] = []
    const bar0V: number[] = []
    const bar4V: number[] = []

    for (const s of sections) {
        if (s.bar_beats_half !== 16) continue
        if (s.bar_starts.length === 0) continue
        const per = 60.0 / s.bpm
        const endT = s.end_s ?? n / FPS - latencyS
        const t0 = s.bar_starts[0] ?? 0
        let k = Math.ceil((s.start_s - t0) / per - 1e-6)
        while (true) {
            const t = t0 + k * per
            if (t >= endT) break
            const f = roundHalfUp((t + latencyS) * FPS)
            if (f >= 2 && f < n - 2) {
                let bmax = beatLogits[f - 2] ?? 0
                for (let d = -1; d <= 2; d++) {
                    const v = beatLogits[f + d] ?? 0
                    if (v > bmax) bmax = v
                }
                if (modInt(k, 2) === 0) evenV.push(bmax)
                else oddV.push(bmax)

                const kMod8 = modInt(k, 8)
                if (kMod8 === 0 || kMod8 === 4) {
                    let barMax = barLogits[f - 2] ?? 0
                    for (let d = -1; d <= 2; d++) {
                        const v = barLogits[f + d] ?? 0
                        if (v > barMax) barMax = v
                    }
                    if (kMod8 === 0) bar0V.push(barMax)
                    else bar4V.push(barMax)
                }
            }
            k++
        }
    }
    if (evenV.length + oddV.length < minBeats || bar0V.length === 0 || bar4V.length === 0) {
        return null
    }
    const beatGap = sortedMedian(oddV) - sortedMedian(evenV)
    const barGap = sortedMedian(bar4V) - sortedMedian(bar0V)
    return [beatGap, barGap]
}
