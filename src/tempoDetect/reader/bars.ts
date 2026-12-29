import type { ReaderV2BarPhaseCandidate, ReaderV2Warning } from '../types'
import {
    maxNear,
    modInt,
    type Peaks,
    type Platt,
    roundDecimals,
    roundHalfUp,
    sigmoidScalar,
    TIE_EPS,
} from './primitives'

export const BAR_AGREE = 2.0 / 3.0
export const BAR_MIN_BARS = 3
export const BAR_FOUR_SHARE = 2.0 / 3.0
export const BAR_EV_RADIUS = 2

export type BarPiece = {
    readonly startBeat: number
    readonly endBeat: number
    readonly barBeats: number | null
    readonly relBarBeats: readonly number[]
    readonly barAltRel: number | null
    readonly barMargin: number
    readonly barConfidence: number
    readonly phaseCandidates: readonly ReaderV2BarPhaseCandidate[]
    readonly meterUncertain: boolean
    readonly changeKindOverride: string | null
}

export type BarsConfig = {
    readonly barTrackPrice: number
    readonly barTrackSteadyMinBars: number
    readonly barTrackChangingMinBars: number
    readonly barTrackContrastGap: number
    readonly meterGapMargin: number
}

export function sampleBeatBars(
    barLogits: Float64Array,
    startS: number,
    period: number,
    nBeats: number,
    latencyS: number,
    barPlatt: Platt,
): readonly [Float64Array, Float64Array] {
    if (nBeats <= 0) {
        return [new Float64Array(0), new Float64Array(0)]
    }
    const times = new Float64Array(nBeats)
    for (let i = 0; i < nBeats; i++) times[i] = startS + period * i
    const zBar = maxNear(barLogits, times, latencyS, BAR_EV_RADIUS)
    const pBar = barPlatt.prob(zBar)
    return [zBar, pBar]
}

export function barCountsFromPeaks(
    bk: Pick<Peaks, 'times' | 'probs'>,
    startS: number,
    period: number,
    endS: number,
): readonly [Int32Array, Float64Array] {
    if (bk.times.length === 0) {
        return [new Int32Array(0), new Float64Array(0)]
    }
    const minT = startS - 0.25 * period
    const raw: { readonly k: number; readonly w: number; readonly order: number }[] = []
    for (let i = 0; i < bk.times.length; i++) {
        const t = bk.times[i] ?? 0
        if (t < minT || t >= endS) continue
        const x = (t - startS) / period
        const k = Math.floor(x + 0.5)
        if (Math.abs(x - k) <= 0.25) {
            raw.push({ k, w: bk.probs[i] ?? 0, order: raw.length })
        }
    }
    if (raw.length === 0) {
        return [new Int32Array(0), new Float64Array(0)]
    }
    // Unique sorted k keeping first occurrence (matches np.unique(..., return_index=True))
    raw.sort((a, b) => (a.k !== b.k ? a.k - b.k : a.order - b.order))
    const uniqIdx: number[] = []
    const uniqW: number[] = []
    for (let i = 0; i < raw.length; i++) {
        const entry = raw[i]
        if (!entry) continue
        if (i === 0 || entry.k !== raw[i - 1]?.k) {
            uniqIdx.push(entry.k)
            uniqW.push(entry.w)
        }
    }
    return [Int32Array.from(uniqIdx), Float64Array.from(uniqW)]
}

function diffInt(arr: Int32Array): Int32Array {
    if (arr.length < 2) return new Int32Array(0)
    const out = new Int32Array(arr.length - 1)
    for (let i = 0; i < arr.length - 1; i++) {
        out[i] = (arr[i + 1] ?? 0) - (arr[i] ?? 0)
    }
    return out
}

export function barCountFromIntervals(intervals: Int32Array): readonly [number | null, number] {
    const iv: number[] = []
    for (const x of intervals) {
        if (x >= 2) iv.push(x)
    }
    if (iv.length < BAR_MIN_BARS) return [null, 0.0]
    const counts = new Map<number, number>()
    for (const v of iv) counts.set(v, (counts.get(v) ?? 0) + 1)
    let bestC = iv[0] ?? 4
    let bestCnt = -1
    for (const [c, cnt] of counts) {
        if (cnt > bestCnt || (cnt === bestCnt && c < bestC)) {
            bestCnt = cnt
            bestC = c
        }
    }
    const agree = bestCnt / iv.length
    return [agree >= BAR_AGREE - TIE_EPS ? bestC : null, agree]
}

export function fourFits(idx: Int32Array, w: Float64Array, share = BAR_FOUR_SHARE): boolean {
    if (idx.length < BAR_MIN_BARS + 1) return false
    for (let i = 0; i < idx.length - 1; i++) {
        if ((idx[i + 1] ?? 0) - (idx[i] ?? 0) <= 0) return false
    }
    const v4 = new Float64Array(4)
    const v3 = new Float64Array(3)
    for (let i = 0; i < idx.length; i++) {
        const k = idx[i] ?? 0
        const x = w[i] ?? 0
        const r4 = modInt(k, 4)
        const r3 = modInt(k, 3)
        v4[r4] = (v4[r4] ?? 0) + x
        v3[r3] = (v3[r3] ?? 0) + x
    }
    let max4 = v4[0] ?? 0
    let sum4 = 0.0
    for (let i = 0; i < 4; i++) {
        const v = v4[i] ?? 0
        if (v > max4) max4 = v
        sum4 += v
    }
    let max3 = v3[0] ?? 0
    let sum3 = 0.0
    for (let i = 0; i < 3; i++) {
        const v = v3[i] ?? 0
        if (v > max3) max3 = v
        sum3 += v
    }
    const s4 = max4 / Math.max(sum4, 1e-12)
    const s3 = max3 / Math.max(sum3, 1e-12)
    return s4 >= share - TIE_EPS && s4 > s3 + TIE_EPS
}

export function runnerUpGap(
    zBar: Float64Array,
    c: number,
    a: number,
    b: number,
): readonly [number, number, number, number[]] {
    const sums = new Float64Array(c)
    const cnts = new Int32Array(c)
    const hi = Math.min(b, zBar.length)
    const lo = Math.max(a, 0)
    for (let k = lo; k < hi; k++) {
        const r = modInt(k, c)
        sums[r] = (sums[r] ?? 0) + (zBar[k] ?? 0)
        cnts[r] = (cnts[r] ?? 0) + 1
    }
    const means: number[] = []
    for (let r = 0; r < c; r++) {
        const cnt = cnts[r] ?? 0
        means.push(cnt > 0 ? (sums[r] ?? 0) / cnt : -50.0)
    }
    if (c <= 1) return [0, 0, 0.0, means]
    let bestR = 0
    for (let r = 1; r < c; r++) {
        if ((means[r] ?? 0) > (means[bestR] ?? 0) + TIE_EPS) bestR = r
    }
    let secR = bestR === 0 ? 1 : 0
    for (let r = 0; r < c; r++) {
        if (r === bestR) continue
        if ((means[r] ?? 0) > (means[secR] ?? 0) + TIE_EPS) secR = r
    }
    return [bestR, secR, (means[bestR] ?? 0) - (means[secR] ?? 0), means]
}

export function meterChangeSplits(
    zBar: Float64Array,
    bi: Int32Array,
    nBeats: number,
    changing: boolean,
    minGapMargin = 1.5,
): (readonly [number, number, number])[] {
    const minBars = changing ? 4 : 6
    if (nBeats < 2 * minBars * 3 || bi.length < 2 * BAR_MIN_BARS) return []
    const iv = diffInt(bi)
    const cuts: (readonly [number, number, number])[] = []
    let startK = 0
    let j = BAR_MIN_BARS
    while (j <= iv.length - BAR_MIN_BARS) {
        const kSplit = bi[j] ?? 0
        if (kSplit - startK < minBars * 3 || nBeats - kSplit < minBars * 3) {
            j++
            continue
        }
        const [leftC, leftAg] = barCountFromIntervals(iv.subarray(0, j))
        const [rightC, rightAg] = barCountFromIntervals(iv.subarray(j))
        if (
            leftC !== null &&
            rightC !== null &&
            leftC !== rightC &&
            Math.max(leftC, rightC) % Math.min(leftC, rightC) !== 0 &&
            (leftC === 3 || leftC === 4 || leftAg >= 0.85) &&
            (rightC === 3 || rightC === 4 || rightAg >= 0.85) &&
            kSplit - startK >= minBars * leftC &&
            nBeats - kSplit >= minBars * rightC
        ) {
            const [, , gLL] = runnerUpGap(zBar, leftC, startK, kSplit)
            const [, , gLR] = runnerUpGap(zBar, rightC, startK, kSplit)
            const [, , gRR] = runnerUpGap(zBar, rightC, kSplit, nBeats)
            const [, , gRL] = runnerUpGap(zBar, leftC, kSplit, nBeats)
            if (gLL >= gLR + minGapMargin && gRR >= gRL + minGapMargin) {
                cuts.push([kSplit, leftC, rightC])
                startK = kSplit
                j += BAR_MIN_BARS
                continue
            }
        }
        j++
    }
    return cuts
}

export function decideMeter(
    bi: Int32Array,
    bw: Float64Array,
    zBar: Float64Array,
    pBar: Float64Array,
    aK: number,
    bK: number,
): readonly [number, number, boolean] {
    const [c, agree] = bi.length > 1 ? barCountFromIntervals(diffInt(bi)) : [null, 0.0]
    if (c !== null) return [c, agree, false]
    if (fourFits(bi, bw, BAR_FOUR_SHARE)) return [4, agree, false]
    const hi = Math.min(bK, pBar.length)
    const lo = Math.max(aK, 0)
    if (hi <= lo) return [4, 0.0, true]
    const v4 = new Float64Array(4)
    const v3 = new Float64Array(3)
    for (let k = lo; k < hi; k++) {
        const pkVal = pBar[k] ?? 0
        const r4 = modInt(k, 4)
        const r3 = modInt(k, 3)
        v4[r4] = (v4[r4] ?? 0) + pkVal
        v3[r3] = (v3[r3] ?? 0) + pkVal
    }
    let max4 = v4[0] ?? 0
    let sum4 = 0.0
    for (let i = 0; i < 4; i++) {
        const v = v4[i] ?? 0
        if (v > max4) max4 = v
        sum4 += v
    }
    let max3 = v3[0] ?? 0
    for (let i = 1; i < 3; i++) {
        const v = v3[i] ?? 0
        if (v > max3) max3 = v
    }
    const tot = Math.max(sum4, 1e-12)
    const s4 = max4 / tot
    const s3 = max3 / tot
    const [, , g4] = runnerUpGap(zBar, 4, lo, hi)
    const [, , g3] = runnerUpGap(zBar, 3, lo, hi)
    if (s3 > s4 + 0.08 && g3 > g4 + 1.0) return [3, agree, true]
    return [4, agree, true]
}

export function barTrackDp(
    evPerBeat: Float64Array,
    zBar: Float64Array,
    c: number,
    k0: number,
    k1: number,
    price: number,
    minBars: number,
    minContrastGap = 5.5,
): (readonly [number, number, number])[] {
    const n = k1 - k0
    const span = minBars * c
    if (c < 2 || n < 2 * span) return []

    const stride = n + 1
    const E = new Float64Array(c * stride)
    for (let j = 0; j < n; j++) {
        const k = k0 + j
        const ek = evPerBeat[j] ?? 0
        for (let r = 0; r < c; r++) {
            const base = r * stride
            E[base + j + 1] = (E[base + j] ?? 0) + (modInt(k - r, c) === 0 ? ek : 0.0)
        }
    }

    const NEG = -1e18
    const Fdp = new Float64Array((n + 1) * c)
    Fdp.fill(NEG)
    const back = new Int32Array((n + 1) * c)
    back.fill(-1)
    const came = new Int32Array((n + 1) * c)
    came.fill(-1)

    const bestH = new Float64Array(c)
    bestH.fill(NEG)
    const bestI = new Int32Array(c)
    bestI.fill(-1)
    const bestR = new Int32Array(c)
    bestR.fill(-1)
    const halfForbid = c >= 6 && c % 2 === 0 ? c >>> 1 : -1

    for (let j = span; j <= n; j++) {
        const i = j - span
        if (i > 0) {
            const r = modInt(k0 + i, c)
            const rowBase = i * c
            let bestCand = NEG
            let rp = -1
            for (let q = 0; q < c; q++) {
                const rowQ = Fdp[rowBase + q] ?? NEG
                if (q === r || modInt(r - q, c) === halfForbid || rowQ <= NEG * 0.5) continue
                const val = rowQ - price
                if (val > bestCand + TIE_EPS) {
                    bestCand = val
                    rp = q
                }
            }
            if (rp >= 0) {
                const h = bestCand - (E[r * stride + i] ?? 0)
                if (h >= (bestH[r] ?? NEG) - TIE_EPS) {
                    bestH[r] = h
                    bestI[r] = i
                    bestR[r] = rp
                }
            }
        }
        const jBase = j * c
        for (let r = 0; r < c; r++) {
            const single = E[r * stride + j] ?? 0
            const switched = (bestI[r] ?? -1) >= 0 ? (bestH[r] ?? NEG) + single : NEG
            if (switched > single + TIE_EPS) {
                Fdp[jBase + r] = switched
                back[jBase + r] = bestI[r] ?? -1
                came[jBase + r] = bestR[r] ?? -1
            } else {
                Fdp[jBase + r] = single
            }
        }
    }

    const nBase = n * c
    let rBest = 0
    for (let q = 1; q < c; q++) {
        if ((Fdp[nBase + q] ?? NEG) > (Fdp[nBase + rBest] ?? NEG) + TIE_EPS) {
            rBest = q
        }
    }
    let singleBest = E[n] ?? 0
    for (let q = 1; q < c; q++) {
        const v = E[q * stride + n] ?? 0
        if (v > singleBest) singleBest = v
    }
    if (!((Fdp[nBase + rBest] ?? NEG) > singleBest + 1e-9)) return []

    const out: (readonly [number, number, number])[] = []
    let j = n
    let r = rBest
    while (true) {
        const i = back[j * c + r] ?? -1
        out.push([k0 + Math.max(i, 0), k0 + j, r])
        if (i < 0) break
        const rPrev = came[j * c + r] ?? 0
        j = i
        r = rPrev
    }
    out.reverse()
    if (out.length <= 1) return []

    for (const [a, b, ph] of out) {
        const vPh = (E[ph * stride + (b - k0)] ?? 0) - (E[ph * stride + (a - k0)] ?? 0)
        for (let q = 0; q < c; q++) {
            if (q === ph) continue
            const vQ = (E[q * stride + (b - k0)] ?? 0) - (E[q * stride + (a - k0)] ?? 0)
            if (!(vPh > vQ + TIE_EPS)) return []
        }
        if (minContrastGap > 0.0) {
            const [, , , meansZ] = runnerUpGap(zBar, c, a, b)
            let otherMax = Number.NEGATIVE_INFINITY
            for (let q = 0; q < c; q++) {
                if (q === ph) continue
                const v = meansZ[q] ?? Number.NEGATIVE_INFINITY
                if (v > otherMax) otherMax = v
            }
            if ((meansZ[ph] ?? 0) - otherMax < minContrastGap - TIE_EPS) return []
        }
    }
    return out
}

// Pick the first beat of the bar from downbeat peaks in [k0, k1).
// With no peaks on the grid, use the probability at each beat.
export function voteBarPhase(
    pidx: Int32Array,
    pw: Float64Array,
    pBar: Float64Array,
    c: number,
    k0: number,
    k1: number,
) {
    const votes = new Float64Array(c)
    let voteSum = 0.0
    for (let i = 0; i < pidx.length; i++) {
        const beat = pidx[i] ?? 0
        if (beat < k0 || beat >= k1) continue
        const r = modInt(beat, c)
        const w = pw[i] ?? 0
        votes[r] = (votes[r] ?? 0) + w
        voteSum += w
    }
    if (voteSum <= 0.0) {
        const lim = Math.min(k1, pBar.length)
        for (let k = k0; k < lim; k++) {
            const r = modInt(k, c)
            votes[r] = (votes[r] ?? 0) + (pBar[k] ?? 0)
        }
    }
    let ph = 0
    for (let r = 1; r < c; r++) {
        if ((votes[r] ?? 0) > (votes[ph] ?? 0) + TIE_EPS) ph = r
    }
    return ph
}

export function rankBarPhases(
    zBar: Float64Array,
    pBar: Float64Array,
    bi: Int32Array,
    bw: Float64Array,
    c: number,
    k0: number,
    k1: number,
    startS: number,
    period: number,
    endS: number | null,
    chosenPhase: number,
    meterUncertain = false,
): readonly [number | null, number, number, ReaderV2BarPhaseCandidate[]] {
    const hi = Math.min(k1, zBar.length)
    const lo = Math.max(k0, 0)
    const [, , , meansZ] = runnerUpGap(zBar, c, lo, hi)
    const pSums = new Float64Array(c)
    const pCnts = new Int32Array(c)
    for (let k = lo; k < hi; k++) {
        const r = modInt(k, c)
        pSums[r] = (pSums[r] ?? 0) + (pBar[k] ?? 0)
        pCnts[r] = (pCnts[r] ?? 0) + 1
    }
    const vPk = new Float64Array(c)
    for (let i = 0; i < bi.length; i++) {
        const ki = bi[i] ?? 0
        if (ki >= k0 && ki < k1) {
            const r = modInt(ki, c)
            vPk[r] = (vPk[r] ?? 0) + (bw[i] ?? 0)
        }
    }

    const others: number[] = []
    for (let r = 0; r < c; r++) {
        if (r !== chosenPhase) others.push(r)
    }
    others.sort((a, b) => {
        const ma = -roundHalfUp((meansZ[a] ?? 0) * 1e9)
        const mb = -roundHalfUp((meansZ[b] ?? 0) * 1e9)
        if (ma !== mb) return ma - mb
        const pa = -roundHalfUp((pSums[a] ?? 0) * 1e9)
        const pb = -roundHalfUp((pSums[b] ?? 0) * 1e9)
        if (pa !== pb) return pa - pb
        return a - b
    })
    const order = [chosenPhase, ...others]

    let maxMz = Number.NEGATIVE_INFINITY
    for (const r of order) {
        const v = meansZ[r] ?? Number.NEGATIVE_INFINITY
        if (v > maxMz) maxMz = v
    }
    const ez = new Float64Array(order.length)
    let ezSum = 0.0
    for (let i = 0; i < order.length; i++) {
        const r = order[i] ?? 0
        let shifted = ((meansZ[r] ?? 0) - maxMz) * 0.5
        if (shifted < -30.0) shifted = -30.0
        else if (shifted > 0.0) shifted = 0.0
        const e = Math.exp(shifted)
        ez[i] = e
        ezSum += e
    }
    const scoreDen = Math.max(ezSum, 1e-12)

    const candidates: ReaderV2BarPhaseCandidate[] = []
    let altRel: number | null = null
    for (let idxOrd = 0; idxOrd < order.length; idxOrd++) {
        const r = order[idxOrd] ?? 0
        let firstK: number | null = null
        const searchEnd = Math.min(k1, k0 + c)
        for (let k = k0; k < searchEnd; k++) {
            if (modInt(k, c) === r) {
                firstK = k
                break
            }
        }
        if (firstK === null) continue
        const rel = firstK - k0
        const tFirst = startS + firstK * period
        const tFirstOut = endS !== null && tFirst >= endS - 1e-6 ? null : tFirst
        if (idxOrd === 1) {
            altRel = tFirstOut !== null ? rel : null
        }
        let label: ReaderV2BarPhaseCandidate['label']
        if (idxOrd === 0) label = 'primary'
        else if (c === 4 && modInt(r - chosenPhase, 4) === 2) label = 'half_bar'
        else if (idxOrd === 1) label = 'runner_up'
        else label = 'beat_shift'
        candidates.push({
            offset_beats: rel,
            first_bar_s: tFirstOut,
            mean_logit: roundDecimals(meansZ[r] ?? 0, 4),
            score: roundDecimals((ez[idxOrd] ?? 0) / scoreDen, 4),
            label,
        })
    }

    let barMargin: number
    let logitGap: number
    if (order.length > 1) {
        const r0 = order[0] ?? 0
        const r1 = order[1] ?? 0
        const vPk0 = vPk[r0] ?? 0
        const vPk1 = vPk[r1] ?? 0
        const pSum0 = pSums[r0] ?? 0
        const pSum1 = pSums[r1] ?? 0
        if (vPk0 > 0.0) {
            barMargin = Math.max(0.0, (vPk0 - vPk1) / vPk0)
        } else if (pSum0 > 0.0) {
            barMargin = Math.max(0.0, (pSum0 - pSum1) / pSum0)
        } else {
            barMargin = 0.0
        }
        logitGap = Math.max(0.0, (meansZ[r0] ?? 0) - (meansZ[r1] ?? 0))
    } else {
        barMargin = 1.0
        logitGap = 10.0
    }

    const meanBestP = (pSums[chosenPhase] ?? 0) / Math.max(pCnts[chosenPhase] ?? 0, 1)
    const pScale = Math.max(0.2, Math.min(1.0, meanBestP / 0.5))
    let barConf = sigmoidScalar(0.35 * (logitGap - 3.0)) * pScale
    if (meterUncertain) barConf *= 0.5
    const barAltT = altRel !== null ? startS + (k0 + altRel) * period : null
    return [barAltT, barMargin, roundDecimals(barConf, 4), candidates]
}

export function decodeSectionBars(
    barLogits: Float64Array,
    bk: Peaks,
    startS: number,
    period: number,
    totalBeats: number,
    endS: number | null,
    latencyS: number,
    barPlatt: Platt,
    changing: boolean,
    cfg: BarsConfig,
): readonly [BarPiece[], ReaderV2Warning[]] {
    const hiK = Math.max(1, Math.ceil(totalBeats - 1e-9))
    const secEnd = endS ?? startS + hiK * period
    const [zBar, pBar] = sampleBeatBars(barLogits, startS, period, hiK, latencyS, barPlatt)
    const [bi, bw] = barCountsFromPeaks(bk, startS, period, secEnd)

    const mCuts = meterChangeSplits(zBar, bi, hiK, changing, cfg.meterGapMargin)
    const cutBeats: number[] = []
    const cutMeters = new Map<number, number>()
    if (mCuts.length > 0) {
        const firstCut = mCuts[0]
        if (firstCut) cutMeters.set(0, firstCut[1])
        for (const [kb, , cr] of mCuts) {
            if (kb > 0 && kb < hiK) cutBeats.push(kb)
            cutMeters.set(kb, cr)
        }
    }

    const pieceStarts = [0, ...cutBeats]
    const pieceEnds = [...cutBeats, hiK]
    const pieces: BarPiece[] = []
    const warnings: ReaderV2Warning[] = []

    for (let pi = 0; pi < pieceStarts.length; pi++) {
        const k0 = pieceStarts[pi] ?? 0
        const k1 = pieceEnds[pi] ?? hiK
        const pidxList: number[] = []
        const pwList: number[] = []
        for (let i = 0; i < bi.length; i++) {
            const k = bi[i] ?? 0
            if (k >= k0 && k < k1) {
                pidxList.push(k)
                pwList.push(bw[i] ?? 0)
            }
        }
        const pidx = Int32Array.from(pidxList)
        const pw = Float64Array.from(pwList)

        let c: number
        let meterUncertain: boolean
        const cutMeter = cutMeters.get(k0)
        if (cutMeter !== undefined) {
            c = cutMeter
            meterUncertain = false
        } else {
            const [decidedC, , unc] = decideMeter(pidx, pw, zBar, pBar, k0, k1)
            c = decidedC
            meterUncertain = unc
        }

        const evArr = new Float64Array(k1 - k0)
        for (let i = 0; i < pidx.length; i++) {
            const offset = (pidx[i] ?? 0) - k0
            evArr[offset] = (evArr[offset] ?? 0) + (pw[i] ?? 0)
        }

        const btMinBars = changing ? cfg.barTrackChangingMinBars : cfg.barTrackSteadyMinBars
        const stretches = meterUncertain
            ? []
            : barTrackDp(
                  evArr,
                  zBar,
                  c,
                  k0,
                  k1,
                  cfg.barTrackPrice,
                  btMinBars,
                  cfg.barTrackContrastGap,
              )

        if (stretches.length > 0) {
            for (let sIdx = 0; sIdx < stretches.length; sIdx++) {
                const stretch = stretches[sIdx]
                if (!stretch) continue
                const [sa, sb, sph] = stretch
                if (sIdx > 0) {
                    const prevStretch = stretches[sIdx - 1]
                    if (prevStretch) {
                        const [prevSa, , oldPh] = prevStretch
                        let lastOld = prevSa
                        for (let k = sa - 1; k >= prevSa; k--) {
                            if (modInt(k - oldPh, c) === 0) {
                                lastOld = k
                                break
                            }
                        }
                        warnings.push({
                            kind: 'bar',
                            start_s: startS + lastOld * period,
                            end_s: startS + sa * period,
                            reason: 'check the bar lines here',
                            scope: 'placed',
                        })
                    }
                }
                const rel: number[] = []
                for (let k = sa; k < sb; k++) {
                    if (modInt(k - sph, c) === 0) rel.push(k - sa)
                }
                const subEnd = sb < hiK ? startS + sb * period : endS
                const [altT, margin, bconf, cands] = rankBarPhases(
                    zBar,
                    pBar,
                    pidx,
                    pw,
                    c,
                    sa,
                    sb,
                    startS,
                    period,
                    subEnd,
                    sph,
                    meterUncertain,
                )
                const altRel =
                    altT !== null ? roundHalfUp((altT - (startS + sa * period)) / period) : null
                const ck = sIdx > 0 ? 'odd_bar' : pi > 0 ? 'meter' : null
                pieces.push({
                    startBeat: sa,
                    endBeat: sb,
                    barBeats: c,
                    relBarBeats: rel,
                    barAltRel: altRel,
                    barMargin: margin,
                    barConfidence: bconf,
                    phaseCandidates: cands,
                    meterUncertain,
                    changeKindOverride: ck,
                })
            }
            continue
        }

        const ph = voteBarPhase(pidx, pw, pBar, c, k0, k1)
        const rel: number[] = []
        for (let k = k0; k < k1; k++) {
            if (modInt(k - ph, c) === 0) rel.push(k - k0)
        }
        const subEnd = k1 < hiK ? startS + k1 * period : endS
        const [altT, margin, bconf, cands] = rankBarPhases(
            zBar,
            pBar,
            pidx,
            pw,
            c,
            k0,
            k1,
            startS,
            period,
            subEnd,
            ph,
            meterUncertain,
        )
        const altRel = altT !== null ? roundHalfUp((altT - (startS + k0 * period)) / period) : null
        pieces.push({
            startBeat: k0,
            endBeat: k1,
            barBeats: c,
            relBarBeats: rel,
            barAltRel: altRel,
            barMargin: margin,
            barConfidence: bconf,
            phaseCandidates: cands,
            meterUncertain,
            changeKindOverride: pi > 0 ? 'meter' : null,
        })
    }
    return [pieces, warnings]
}
