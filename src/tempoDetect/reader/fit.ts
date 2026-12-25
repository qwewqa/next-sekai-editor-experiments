import {
    diffArray,
    FPS,
    modInt,
    roundHalfUp,
    searchSorted,
    sigmoidSafe,
    sortedMedian,
    TEMPO_CLASSES,
    TIE_EPS,
} from './primitives'

export const HUBER = 1.5
export const MIN_SIGMA = 0.002
export const KEEP_TOL = 0.15
export const SEED_S = 10.0
export const SEED_CANDIDATES = 3
export const GROW_S = 5.0
export const MIN_PEAKS = 8
export const SEED_COMB_S = 0.015
export const SCALE = 0.01
export const CLIP = 9.0
export const SNAP_STEPS: readonly number[] = [1.0, 0.5, 0.25, 0.1, 0.01]
export const SNAP_BEATS = 0.25
export const SNAP_S = 0.02

export type Line = {
    readonly origin: number
    readonly period: number
    readonly sigma: number
    readonly kept: number
    readonly coverage: number
    readonly cost: number
    readonly lo: number
    readonly hi: number
}

export function lineBpm(line: Line): number {
    return 60.0 / line.period
}

export function lineBeatIndex(line: Line, t: number): number {
    return (t - line.origin) / line.period
}

export type KeptPeaks = {
    readonly ks: Int32Array
    readonly ts: Float64Array
    readonly ws: Float64Array
}

export function robustLine(
    ks: Int32Array,
    ts: Float64Array,
    start: readonly [number, number] | null = null,
    prior: Float64Array | null = null,
): readonly [number, number, number] {
    const n = ks.length
    let origin = start ? start[0] : 0.0
    let period = start ? start[1] : 0.0
    let sigma: number
    const nIters = start !== null ? 4 : 5
    const res = new Float64Array(n)
    const w = new Float64Array(n)

    for (let it = 0; it < nIters; it++) {
        if (start !== null || it > 0) {
            for (let i = 0; i < n; i++) {
                res[i] = Math.abs((ts[i] ?? 0) - origin - period * (ks[i] ?? 0))
            }
            sigma = Math.max(MIN_SIGMA, 1.4826 * sortedMedian(res))
            const c = HUBER * sigma
            for (let i = 0; i < n; i++) {
                const ri = res[i] ?? 0
                const pr = prior ? (prior[i] ?? 1.0) : 1.0
                w[i] = (ri <= c ? 1.0 : c / Math.max(ri, 1e-12)) * pr
            }
        } else {
            for (let i = 0; i < n; i++) {
                w[i] = prior ? (prior[i] ?? 1.0) : 1.0
            }
        }
        let s0 = 0.0
        let s1 = 0.0
        let s2 = 0.0
        let t1 = 0.0
        let t2 = 0.0
        for (let i = 0; i < n; i++) {
            const wi = w[i] ?? 0
            const ki = ks[i] ?? 0
            const ti = ts[i] ?? 0
            s0 += wi
            s1 += wi * ki
            s2 += wi * ki * ki
            t1 += wi * ti
            t2 += wi * ki * ti
        }
        const det = s0 * s2 - s1 * s1
        if (det <= 1e-12) break
        period = (s0 * t2 - s1 * t1) / det
        origin = (t1 - period * s1) / s0
    }

    if (n > 0) {
        for (let i = 0; i < n; i++) {
            res[i] = Math.abs((ts[i] ?? 0) - origin - period * (ks[i] ?? 0))
        }
        sigma = Math.max(MIN_SIGMA, 1.4826 * sortedMedian(res))
    } else {
        sigma = MIN_SIGMA
    }
    return [origin, period, sigma]
}

export function kept(
    pt: Float64Array,
    pw: Float64Array,
    origin: number,
    period: number,
): KeptPeaks {
    const n = pt.length
    if (n === 0 || !(period > 0.0)) {
        return { ks: new Int32Array(0), ts: new Float64Array(0), ws: new Float64Array(0) }
    }
    const selIdx: number[] = []
    const selK: number[] = []
    const selDQ: number[] = []
    for (let i = 0; i < n; i++) {
        const x = ((pt[i] ?? 0) - origin) / period
        const k = Math.floor(x + 0.5)
        const d = Math.abs(x - k)
        if (d <= KEEP_TOL) {
            selIdx.push(i)
            selK.push(k)
            selDQ.push(Math.floor(d / TIE_EPS + 0.5))
        }
    }
    const m = selIdx.length
    if (m === 0) {
        return { ks: new Int32Array(0), ts: new Float64Array(0), ws: new Float64Array(0) }
    }
    const order = Array.from({ length: m }, (_, i) => i)
    order.sort((a, b) => {
        const ka = selK[a] ?? 0
        const kb = selK[b] ?? 0
        if (ka !== kb) return ka - kb
        const da = selDQ[a] ?? 0
        const db = selDQ[b] ?? 0
        if (da !== db) return da - db
        return (selIdx[a] ?? 0) - (selIdx[b] ?? 0)
    })

    const keptEntries: { readonly idx: number; readonly k: number }[] = []
    let prevK = Number.NaN
    for (let i = 0; i < m; i++) {
        const o = order[i] ?? 0
        const k = selK[o] ?? 0
        if (i === 0 || k !== prevK) {
            keptEntries.push({ idx: selIdx[o] ?? 0, k })
            prevK = k
        }
    }
    keptEntries.sort((a, b) => a.idx - b.idx)

    const outLen = keptEntries.length
    const ksOut = new Int32Array(outLen)
    const tsOut = new Float64Array(outLen)
    const wsOut = new Float64Array(outLen)
    for (let i = 0; i < outLen; i++) {
        const entry = keptEntries[i]
        if (!entry) continue
        ksOut[i] = entry.k
        tsOut[i] = pt[entry.idx] ?? 0
        wsOut[i] = pw[entry.idx] ?? 0
    }
    return { ks: ksOut, ts: tsOut, ws: wsOut }
}

export function finishLine(
    pt: Float64Array,
    pw: Float64Array,
    origin: number,
    period: number,
    sigma: number,
    lo: number,
    hi: number,
): Line {
    const { ks, ts, ws } = kept(pt, pw, origin, period)
    let cost = 0.0
    if (pt.length > 0) {
        let keptCost = 0.0
        let wsSum = 0.0
        for (let i = 0; i < ks.length; i++) {
            const r = ((ts[i] ?? 0) - origin - period * (ks[i] ?? 0)) / SCALE
            const r2 = r * r
            const wi = ws[i] ?? 0
            keptCost += wi * (r2 < CLIP ? r2 : CLIP)
            wsSum += wi
        }
        let pwSum = 0.0
        for (const v of pw) pwSum += v
        cost = keptCost + CLIP * (pwSum - wsSum)
    }
    const first = Math.ceil((lo - origin) / period - 1e-9)
    const last = Math.floor((hi - origin) / period + 1e-9)
    const total = last - first + 1
    let inSpan = 0
    for (const k of ks) {
        if (k >= first && k <= last) inSpan++
    }
    const cov = total > 0 ? inSpan / total : 0.0
    return {
        origin,
        period,
        sigma,
        kept: ks.length,
        coverage: cov,
        cost,
        lo,
        hi,
    }
}

function seedMedian(pt: Float64Array, pw: Float64Array): readonly [number, number] | null {
    if (pt.length < 2) return null
    const period = sortedMedian(diffArray(pt))
    if (!(period > 0.0)) return null
    let bestO = pt[0] ?? 0
    let bestW = -1.0
    const limit = Math.min(16, pt.length)
    for (let i = 0; i < limit; i++) {
        const o = pt[i] ?? 0
        const { ws } = kept(pt, pw, o, period)
        let w = 0.0
        for (const v of ws) w += v
        if (w > bestW + TIE_EPS) {
            bestW = w
            bestO = o
        }
    }
    return [bestO, period]
}

function seedScan(pt: Float64Array, pw: Float64Array): readonly [number, number] | null {
    const n = pt.length
    if (n < 2) return null
    const m = sortedMedian(diffArray(pt))
    if (!(m > 0.0)) return null
    const maxLag = 4.5 * 1.4 * m
    const lagList: number[] = []
    const wwList: number[] = []
    for (let i = 0; i < n; i++) {
        const pti = pt[i] ?? 0
        const pwi = pw[i] ?? 0
        for (let j = i + 1; j < n; j++) {
            const lg = (pt[j] ?? 0) - pti
            if (lg <= maxLag) {
                lagList.push(lg)
                wwList.push(pwi * (pw[j] ?? 0))
            }
        }
    }
    const lagLen = lagList.length
    if (lagLen === 0) return seedMedian(pt, pw)

    const logLo = Math.log(0.7)
    const logHi = Math.log(1.4)
    const logStep = Math.log(1.005)
    const nPeriods = Math.ceil((logHi - logLo) / logStep)
    const invSig = 1.0 / SEED_COMB_S
    let bestV = -1.0
    let bestP = m

    for (let pi = 0; pi < nPeriods; pi++) {
        const period = m * Math.exp(logLo + pi * logStep)
        let v = 0.0
        for (let idx = 0; idx < lagLen; idx++) {
            const lg = lagList[idx] ?? 0
            let sc = 0.0
            for (let mult = 1; mult <= 4; mult++) {
                const z = (lg - mult * period) * invSig
                const e = Math.exp(-0.5 * z * z)
                if (e > sc) sc = e
            }
            v += (wwList[idx] ?? 0) * sc
        }
        if (v > bestV + TIE_EPS) {
            bestV = v
            bestP = period
        }
    }

    let bestO = pt[0] ?? 0
    let bestW = -1.0
    const limit = Math.min(16, n)
    for (let i = 0; i < limit; i++) {
        const o = pt[i] ?? 0
        const { ws } = kept(pt, pw, o, bestP)
        let w = 0.0
        for (const v of ws) w += v
        if (w > bestW + TIE_EPS) {
            bestW = w
            bestO = o
        }
    }
    return [bestO, bestP]
}

export function fitQuick(
    pt: Float64Array,
    pw: Float64Array,
    lo: number | null = null,
    hi: number | null = null,
    minPeaks = MIN_PEAKS,
): Line | null {
    if (pt.length < minPeaks) return null
    const loF = lo ?? pt[0] ?? 0
    const hiF = hi ?? pt[pt.length - 1] ?? 0
    const s = seedMedian(pt, pw)
    if (!s) return null
    let [origin, period] = s
    let sigma = MIN_SIGMA
    for (let iter = 0; iter < 3; iter++) {
        const { ks, ts, ws } = kept(pt, pw, origin, period)
        if (ks.length < 2) return null
        ;[origin, period, sigma] = robustLine(ks, ts, [origin, period], ws)
        if (!(period > 0.0)) return null
    }
    return finishLine(pt, pw, origin, period, sigma, loF, hiF)
}

export function seedWindows(pt: Float64Array, n = SEED_CANDIDATES): number[] {
    const len = pt.length
    if (len < MIN_PEAKS) return []
    const rows: { readonly share: number; readonly start: number; readonly m: number }[] = []
    for (let i = 0; i < len; i++) {
        const pti = pt[i] ?? 0
        const e = searchSorted(pt, pti + SEED_S)
        if (e - i < MIN_PEAKS) continue
        const d = diffArray(pt.subarray(i, e))
        const m = sortedMedian(d)
        if (!(m > 0.0)) continue
        let okCount = 0
        for (const v of d) {
            if (Math.abs(v / m - 1.0) <= 0.05) okCount++
        }
        const share = okCount / d.length
        rows.push({ share, start: pti, m })
    }
    if (rows.length === 0) return []
    const highShare = rows.filter((r) => r.share >= 0.8)
    const good = highShare.length > 0 ? highShare : rows
    const logStep = Math.log(1.01)
    const bins = good.map((r) => roundHalfUp(Math.log(r.m) / logStep))
    const counts = new Map<number, number>()
    for (const b of bins) {
        counts.set(b, (counts.get(b) ?? 0) + 1)
    }
    let bestBin = bins[0] ?? 0
    let bestCnt = -1
    for (const [b, cnt] of counts) {
        if (cnt > bestCnt || (cnt === bestCnt && b < bestBin)) {
            bestCnt = cnt
            bestBin = b
        }
    }
    const pool = good.filter((_, idx) => Math.abs((bins[idx] ?? 0) - bestBin) <= 1)
    pool.sort((a, b) => {
        if (b.share !== a.share) return b.share - a.share
        return a.start - b.start
    })
    const out: number[] = []
    for (const row of pool) {
        if (out.every((prev) => Math.abs(row.start - prev) >= SEED_S)) {
            out.push(row.start)
        }
        if (out.length === n) break
    }
    return out
}

function sliceRange(
    pt: Float64Array,
    pw: Float64Array,
    a: number,
    b: number,
): readonly [Float64Array, Float64Array] {
    let count = 0
    for (const t of pt) {
        if (t >= a && t <= b) count++
    }
    const tOut = new Float64Array(count)
    const wOut = new Float64Array(count)
    let k = 0
    for (let i = 0; i < pt.length; i++) {
        const t = pt[i] ?? 0
        if (t >= a && t <= b) {
            tOut[k] = t
            wOut[k] = pw[i] ?? 0
            k++
        }
    }
    return [tOut, wOut]
}

function grow(
    pt: Float64Array,
    pw: Float64Array,
    aInit: number,
    bInit: number,
    lo: number,
    hi: number,
): Line | null {
    const [inT, inW] = sliceRange(pt, pw, aInit, bInit)
    const s = seedScan(inT, inW)
    if (!s) return null
    let [origin, period] = s
    let sigma = MIN_SIGMA

    const refit = (
        wa: number,
        wb: number,
        o: number,
        p: number,
        sg: number,
    ): readonly [number, number, number] => {
        const [st, sw] = sliceRange(pt, pw, wa, wb)
        const { ks, ts, ws } = kept(st, sw, o, p)
        if (ks.length < 2) return [o, p, sg]
        return robustLine(ks, ts, [o, p], ws)
    }

    let a = aInit
    let b = bInit
    ;[origin, period, sigma] = refit(a, b, origin, period, sigma)
    const ptFirst = pt[0] ?? 0
    const ptLast = pt[pt.length - 1] ?? 0
    while (a > ptFirst || b < ptLast) {
        a -= GROW_S
        b += GROW_S
        ;[origin, period, sigma] = refit(a, b, origin, period, sigma)
        if (!(period > 0.0)) return null
    }
    ;[origin, period, sigma] = refit(a, b, origin, period, sigma)
    if (!(period > 0.0)) return null
    return finishLine(pt, pw, origin, period, sigma, lo, hi)
}

export function fitGrown(
    pt: Float64Array,
    pw: Float64Array,
    lo: number | null = null,
    hi: number | null = null,
): Line | null {
    if (pt.length < MIN_PEAKS) return null
    const loF = lo ?? pt[0] ?? 0
    const hiF = hi ?? pt[pt.length - 1] ?? 0
    const windows = seedWindows(pt)
    const spans: readonly (readonly [number, number])[] =
        windows.length > 0
            ? windows.map((w) => [w, w + SEED_S] as const)
            : [[pt[0] ?? 0, pt[pt.length - 1] ?? 0] as const]
    let best: Line | null = null
    for (const [a, b] of spans) {
        const line = grow(pt, pw, a, b, loF, hiF)
        if (!line) continue
        if (!best) {
            best = line
        } else if (
            line.cost < best.cost - TIE_EPS ||
            (Math.abs(line.cost - best.cost) <= TIE_EPS && line.kept > best.kept)
        ) {
            best = line
        }
    }
    return best
}

export function fitAt(
    pt: Float64Array,
    pw: Float64Array,
    originInit: number,
    periodInit: number,
    lo: number,
    hi: number,
): Line | null {
    let origin = originInit
    let period = periodInit
    let sigma = MIN_SIGMA
    for (let iter = 0; iter < 3; iter++) {
        const { ks, ts, ws } = kept(pt, pw, origin, period)
        if (ks.length < 2) return null
        ;[origin, period, sigma] = robustLine(ks, ts, [origin, period], ws)
        if (!(period > 0.0)) return null
    }
    return finishLine(pt, pw, origin, period, sigma, lo, hi)
}

export function fitHeld(
    pt: Float64Array,
    pw: Float64Array,
    anchor: number,
    period0: number,
    lo: number | null = null,
    hi: number | null = null,
): Line | null {
    if (pt.length < 2 || !(period0 > 0.0)) return null
    const loF = lo ?? anchor
    const hiF = hi ?? pt[pt.length - 1] ?? 0
    let period = period0
    let sigma = MIN_SIGMA
    for (let outer = 0; outer < 3; outer++) {
        const { ks, ts, ws } = kept(pt, pw, anchor, period)
        const m = ks.length
        if (m < 2) return null
        const y = new Float64Array(m)
        const res = new Float64Array(m)
        for (let i = 0; i < m; i++) y[i] = (ts[i] ?? 0) - anchor
        for (let inner = 0; inner < 4; inner++) {
            for (let i = 0; i < m; i++) {
                res[i] = Math.abs((y[i] ?? 0) - period * (ks[i] ?? 0))
            }
            sigma = Math.max(MIN_SIGMA, 1.4826 * sortedMedian(res))
            const c = HUBER * sigma
            let num = 0.0
            let den = 0.0
            for (let i = 0; i < m; i++) {
                const ri = res[i] ?? 0
                const wi = (ri <= c ? 1.0 : c / Math.max(ri, 1e-12)) * (ws[i] ?? 0)
                const ki = ks[i] ?? 0
                num += wi * ki * (y[i] ?? 0)
                den += wi * ki * ki
            }
            if (den <= 1e-12) break
            period = num / den
        }
    }
    if (!(period > 0.0)) return null
    return finishLine(pt, pw, anchor, period, sigma, loF, hiF)
}

export function snapFree(
    line: Line,
    ks: Int32Array,
    ts: Float64Array,
    ws: Float64Array,
    anchored = false,
    margin = 0.5,
): readonly [number, number] {
    const pOrig = line.period
    const free = 60.0 / pOrig
    if (ks.length === 0) return [free, line.origin]
    let wSum = 0.0
    let kLo = ks[0] ?? 0
    let kHi = ks[0] ?? 0
    for (let i = 0; i < ks.length; i++) {
        wSum += ws[i] ?? 0
        const k = ks[i] ?? 0
        if (k < kLo) kLo = k
        if (k > kHi) kHi = k
    }
    if (wSum <= 0.0) return [free, line.origin]
    const tol = margin * Math.min(SNAP_BEATS * pOrig, SNAP_S)
    for (const step of SNAP_STEPS) {
        const b = roundHalfUp(roundHalfUp(free / step) * step * 100.0) / 100.0
        if (b <= 0.0) continue
        const q = 60.0 / b
        let origin = line.origin
        if (!anchored) {
            let num = 0.0
            for (let i = 0; i < ks.length; i++) {
                num += (ws[i] ?? 0) * ((ts[i] ?? 0) - (ks[i] ?? 0) * q)
            }
            origin = num / wSum
        }
        const devLo = Math.abs(origin + kLo * q - (line.origin + kLo * pOrig))
        const devHi = Math.abs(origin + kHi * q - (line.origin + kHi * pOrig))
        const dev = Math.max(devLo, devHi)
        if (dev <= tol + TIE_EPS) return [b, origin]
    }
    return [free, line.origin]
}

export function gridDev(start: number, q: number, line: Line, ks: Int32Array): number {
    if (ks.length === 0) return 0.0
    const k0 = ks[0] ?? 0
    const kLast = ks[ks.length - 1] ?? 0
    const tFirst = line.origin + k0 * line.period
    const tLast = line.origin + kLast * line.period
    const j = roundHalfUp((tFirst - start) / q)
    const eFirst = start + j * q
    const eLast = eFirst + (kLast - k0) * q
    return Math.max(Math.abs(eFirst - tFirst), Math.abs(eLast - tLast))
}

export function snapHeld(line: Line, ks: Int32Array, start: number, tol: number): number | null {
    const free = lineBpm(line)
    for (const step of SNAP_STEPS) {
        const b = roundHalfUp(roundHalfUp(free / step) * step * 100.0) / 100.0
        if (b > 0.0 && gridDev(start, 60.0 / b, line, ks) <= tol + TIE_EPS) {
            return b
        }
    }
    return null
}

export function autocorrFallbackLine(
    beatLogits: Float64Array,
    latencyS: number,
    modalTempoClass: number | null = null,
): Line {
    const n = beatLogits.length
    const dur = n / FPS
    const p = sigmoidSafe(beatLogits)
    let meanP = 0.0
    for (let i = 0; i < n; i++) meanP += p[i] ?? 0
    if (n > 0) meanP /= n
    const pCentered = new Float64Array(n)
    for (let i = 0; i < n; i++) pCentered[i] = (p[i] ?? 0) - meanP

    let bestLag = 25
    let bestScore = -1e18
    for (let lag = 15; lag <= 50; lag++) {
        if (lag >= n) break
        let dot = 0.0
        const count = n - lag
        for (let i = 0; i < count; i++) {
            dot += (pCentered[i] ?? 0) * (pCentered[i + lag] ?? 0)
        }
        let ac = dot / Math.max(count, 1)
        if (modalTempoClass !== null) {
            const per = lag / FPS
            const raw = Math.log2(60.0 / per)
            const frac = ((raw % 1.0) + 1.0) % 1.0
            const cLag = modInt(Math.floor(frac * TEMPO_CLASSES), TEMPO_CLASSES)
            const diff = Math.abs(cLag - modalTempoClass)
            const d = Math.min(diff, TEMPO_CLASSES - diff)
            if (d <= 1) ac *= 1.05
        }
        if (ac > bestScore + TIE_EPS) {
            bestScore = ac
            bestLag = lag
        }
    }

    const period = bestLag / FPS
    let bestPhase = 0
    let bestPhVal = -1e18
    for (let ph = 0; ph < bestLag; ph++) {
        let val = 0.0
        if (ph < n) {
            let sum = 0.0
            let cnt = 0
            for (let i = ph; i < n; i += bestLag) {
                sum += p[i] ?? 0
                cnt++
            }
            val = cnt > 0 ? sum / cnt : 0.0
        }
        if (val > bestPhVal + TIE_EPS) {
            bestPhVal = val
            bestPhase = ph
        }
    }
    const origin = Math.max(0.0, bestPhase / FPS - latencyS)
    return {
        origin,
        period,
        sigma: 0.025,
        kept: 0,
        coverage: 0.0,
        cost: 0.0,
        lo: origin,
        hi: Math.max(origin, dur),
    }
}
