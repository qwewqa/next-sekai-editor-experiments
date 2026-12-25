/**
 * Deterministic float64 math primitives for Reader v2.
 * All rounding uses roundHalfUp (Math.floor(x + 0.5)) and TIE_EPS = 1e-12 tie-breaking.
 */

export const FPS = 50.0
export const HEAD_STRIDE = 4
export const TEMPO_CLASSES = 24
export const PEAK_RADIUS = 3
export const TIE_EPS = 1e-12
export const LOGIT_CLIP = 50.0
export const LO_CLIP = 0.99

export type Peaks = {
    readonly times: Float64Array
    readonly probs: Float64Array
    readonly logits: Float64Array
}

export type ReaderV2Input = {
    readonly beat: ArrayLike<number>
    readonly bar: ArrayLike<number>
    /**
     * Optional 24-class tempo logits supplied as:
     * - 2D array of shape [T, 24] at 50 fps,
     * - flat numeric array of length T * 24 at 50 fps, or
     * - flat numeric array of length tempoFrames * 24 at 12.5 Hz (4-frame stride blocks).
     */
    readonly tempo?: ArrayLike<number> | readonly (readonly number[])[] | null
    readonly tempoFrames?: number
}

export function modInt(a: number, m: number): number {
    return ((a % m) + m) % m
}

export function roundHalfUp(x: number): number {
    return Math.floor(x + 0.5)
}

export function roundDecimals(x: number, decimals: number): number {
    const scale = 10 ** decimals
    return Math.floor(x * scale + 0.5) / scale
}

export function sigmoidScalar(x: number): number {
    if (x >= 0) return 1.0 / (1.0 + Math.exp(-x))
    const ez = Math.exp(x)
    return ez / (1.0 + ez)
}

export function sigmoidSafe(x: Float64Array): Float64Array {
    const n = x.length
    const out = new Float64Array(n)
    for (let i = 0; i < n; i++) {
        out[i] = sigmoidScalar(x[i] ?? 0)
    }
    return out
}

export class Platt {
    constructor(
        readonly a: number,
        readonly b: number,
    ) {}

    probScalar(z: number): number {
        return sigmoidScalar(this.a * z + this.b)
    }

    prob(z: Float64Array): Float64Array {
        const n = z.length
        const out = new Float64Array(n)
        const a = this.a
        const b = this.b
        for (let i = 0; i < n; i++) {
            out[i] = sigmoidScalar(a * (z[i] ?? 0) + b)
        }
        return out
    }

    logOdds(z: Float64Array, clip = LO_CLIP): Float64Array {
        const n = z.length
        const out = new Float64Array(n)
        const lo = 1.0 - clip
        const a = this.a
        const b = this.b
        for (let i = 0; i < n; i++) {
            let p = sigmoidScalar(a * (z[i] ?? 0) + b)
            if (p < lo) p = lo
            else if (p > clip) p = clip
            out[i] = Math.log(p / (1.0 - p))
        }
        return out
    }

    logitCut(probThreshold: number): number {
        const lt = Math.log(probThreshold / (1.0 - probThreshold))
        return (lt - this.b) / this.a
    }
}

export function js2Divergence(p: Float64Array, q: Float64Array): number {
    const n = p.length
    let sa = 0
    let sb = 0
    for (let i = 0; i < n; i++) {
        sa += p[i] ?? 0
        sb += q[i] ?? 0
    }
    if (sa <= 1e-15 || sb <= 1e-15) return 0.0
    let total = 0.0
    for (let i = 0; i < n; i++) {
        const pi = (p[i] ?? 0) / sa
        const qi = (q[i] ?? 0) / sb
        const mi = 0.5 * (pi + qi)
        if (pi > 1e-15 && mi > 1e-15) {
            total += 0.5 * pi * Math.log2(pi / mi)
        }
        if (qi > 1e-15 && mi > 1e-15) {
            total += 0.5 * qi * Math.log2(qi / mi)
        }
    }
    return Math.max(0.0, Math.min(1.0, total))
}

export function foldedClass(period: number): number {
    const raw = Math.log2(60.0 / period)
    const frac = ((raw % 1.0) + 1.0) % 1.0
    return modInt(Math.floor(frac * TEMPO_CLASSES), TEMPO_CLASSES)
}

export function circDist(c1: number, c2: number, k = TEMPO_CLASSES): number {
    const d = Math.abs(c1 - c2) % k
    return Math.min(d, k - d)
}

export function searchSorted(arr: Float64Array, target: number): number {
    let lo = 0
    let hi = arr.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if ((arr[mid] ?? 0) < target) {
            lo = mid + 1
        } else {
            hi = mid
        }
    }
    return lo
}

export function sortedMedian(vals: Float64Array): number {
    const n = vals.length
    if (n === 0) return 0.0
    const s = new Float64Array(vals)
    s.sort()
    const mid = n >>> 1
    if ((n & 1) === 1) return s[mid] ?? 0
    return 0.5 * ((s[mid - 1] ?? 0) + (s[mid] ?? 0))
}

export function sortedMedianList(vals: readonly number[]): number {
    const n = vals.length
    if (n === 0) return 0.0
    const s = new Float64Array(vals)
    s.sort()
    const mid = n >>> 1
    if ((n & 1) === 1) return s[mid] ?? 0
    return 0.5 * ((s[mid - 1] ?? 0) + (s[mid] ?? 0))
}

export function diffArray(arr: Float64Array): Float64Array {
    const n = arr.length
    if (n < 2) return new Float64Array(0)
    const out = new Float64Array(n - 1)
    for (let i = 0; i < n - 1; i++) {
        out[i] = (arr[i + 1] ?? 0) - (arr[i] ?? 0)
    }
    return out
}

function clampLogit(v: number): number {
    if (!Number.isFinite(v)) return -LOGIT_CLIP
    if (v < -LOGIT_CLIP) return -LOGIT_CLIP
    if (v > LOGIT_CLIP) return LOGIT_CLIP
    return v
}

function clampTempoVal(v: number): number {
    if (v < -LOGIT_CLIP) return -LOGIT_CLIP
    if (v > LOGIT_CLIP) return LOGIT_CLIP
    return v
}

function isNestedTempo(
    tempo: ArrayLike<number> | readonly (readonly number[])[],
): tempo is readonly (readonly number[])[] {
    if (!Array.isArray(tempo)) return false
    if (tempo.length === 0) return true
    return Array.isArray(tempo[0])
}

export function sanitizeInputs(arrays: ReaderV2Input): {
    readonly beat: Float64Array
    readonly bar: Float64Array
    readonly tempo: Float64Array | null
} {
    const n = arrays.beat.length
    if (n !== arrays.bar.length) {
        throw new Error(`beat and bar differ in length: ${n} vs ${arrays.bar.length}`)
    }
    const beat = new Float64Array(n)
    const bar = new Float64Array(n)
    for (let i = 0; i < n; i++) {
        beat[i] = clampLogit(arrays.beat[i] ?? Number.NaN)
        bar[i] = clampLogit(arrays.bar[i] ?? Number.NaN)
    }

    const tempoRaw = arrays.tempo
    if (tempoRaw == null) {
        return { beat, bar, tempo: null }
    }

    if (isNestedTempo(tempoRaw)) {
        if (tempoRaw.length !== n) {
            throw new Error(
                `tempo must have shape (${n}, ${TEMPO_CLASSES}), got ${tempoRaw.length}`,
            )
        }
        for (let t = 0; t < n; t++) {
            const row = tempoRaw[t]
            if (row?.length !== TEMPO_CLASSES) {
                throw new Error(`tempo row ${t} must have ${TEMPO_CLASSES} classes`)
            }
        }
        if (n < HEAD_STRIDE) {
            return { beat, bar, tempo: null }
        }
        const tempo = new Float64Array(n * TEMPO_CLASSES)
        for (let t = 0; t < n; t++) {
            const row = tempoRaw[t]
            if (!row) continue
            let allFinite = true
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                if (!Number.isFinite(row[c] ?? Number.NaN)) {
                    allFinite = false
                    break
                }
            }
            if (!allFinite) continue
            const base = t * TEMPO_CLASSES
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                tempo[base + c] = clampTempoVal(row[c] ?? 0)
            }
        }
        return { beat, bar, tempo }
    }

    // Flat numeric array: either 50 fps (n * 24) or 12.5 Hz coarse (tempoFrames * 24).
    const flatLen = tempoRaw.length
    if (n === 0 && flatLen === 0) {
        return { beat, bar, tempo: null }
    }
    if (flatLen === n * TEMPO_CLASSES) {
        if (n < HEAD_STRIDE) {
            return { beat, bar, tempo: null }
        }
        const tempo = new Float64Array(n * TEMPO_CLASSES)
        for (let t = 0; t < n; t++) {
            const base = t * TEMPO_CLASSES
            let allFinite = true
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                if (!Number.isFinite(tempoRaw[base + c] ?? Number.NaN)) {
                    allFinite = false
                    break
                }
            }
            if (!allFinite) continue
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                tempo[base + c] = clampTempoVal(tempoRaw[base + c] ?? 0)
            }
        }
        return { beat, bar, tempo }
    }

    const expectedCeil = Math.ceil(n / HEAD_STRIDE)
    const expectedFloor = Math.floor(n / HEAD_STRIDE)
    const coarseRows =
        arrays.tempoFrames !== undefined && flatLen === arrays.tempoFrames * TEMPO_CLASSES
            ? arrays.tempoFrames
            : flatLen === expectedCeil * TEMPO_CLASSES
              ? expectedCeil
              : flatLen === expectedFloor * TEMPO_CLASSES
                ? expectedFloor
                : -1
    if (coarseRows >= expectedFloor && coarseRows >= 0) {
        if (n < HEAD_STRIDE) {
            return { beat, bar, tempo: null }
        }
        const tempo = new Float64Array(n * TEMPO_CLASSES)
        for (let m = 0; m < expectedFloor; m++) {
            const srcBase = m * TEMPO_CLASSES
            let allFinite = true
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                if (!Number.isFinite(tempoRaw[srcBase + c] ?? Number.NaN)) {
                    allFinite = false
                    break
                }
            }
            if (!allFinite) continue
            for (let sub = 0; sub < HEAD_STRIDE; sub++) {
                const dstBase = (m * HEAD_STRIDE + sub) * TEMPO_CLASSES
                for (let c = 0; c < TEMPO_CLASSES; c++) {
                    tempo[dstBase + c] = clampTempoVal(tempoRaw[srcBase + c] ?? 0)
                }
            }
        }
        return { beat, bar, tempo }
    }

    throw new Error(
        `tempo must have length ${n * TEMPO_CLASSES} (50 fps) or ${expectedCeil * TEMPO_CLASSES} (12.5 Hz), got ${flatLen}`,
    )
}

export type TempoHead125Hz = {
    /** Row-major (mCount * 24) averaged softmax probabilities. */
    readonly q: Float64Array
    readonly mCount: number
    readonly tCenters: Float64Array
}

export function tempoHead125Hz(tempoLogits: Float64Array, latencyS: number): TempoHead125Hz {
    const nFrames = Math.floor(tempoLogits.length / TEMPO_CLASSES)
    const mCount = Math.floor(nFrames / HEAD_STRIDE)
    if (mCount <= 0) {
        return { q: new Float64Array(0), mCount: 0, tCenters: new Float64Array(0) }
    }
    const q = new Float64Array(mCount * TEMPO_CLASSES)
    const tCenters = new Float64Array(mCount)
    const rowExp = new Float64Array(TEMPO_CLASSES)
    for (let m = 0; m < mCount; m++) {
        const qBase = m * TEMPO_CLASSES
        for (let sub = 0; sub < HEAD_STRIDE; sub++) {
            const fBase = (m * HEAD_STRIDE + sub) * TEMPO_CLASSES
            let xmax = tempoLogits[fBase] ?? 0
            for (let c = 1; c < TEMPO_CLASSES; c++) {
                const v = tempoLogits[fBase + c] ?? 0
                if (v > xmax) xmax = v
            }
            let sumExp = 0
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                const e = Math.exp((tempoLogits[fBase + c] ?? 0) - xmax)
                rowExp[c] = e
                sumExp += e
            }
            const invSum = 1.0 / sumExp
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                q[qBase + c] = (q[qBase + c] ?? 0) + (rowExp[c] ?? 0) * invSum
            }
        }
        const invStride = 1.0 / HEAD_STRIDE
        for (let c = 0; c < TEMPO_CLASSES; c++) {
            q[qBase + c] = (q[qBase + c] ?? 0) * invStride
        }
        tCenters[m] = (HEAD_STRIDE * m + 1.5) / FPS - latencyS
    }
    return { q, mCount, tCenters }
}

export function maxima(z: Float64Array, radius = PEAK_RADIUS): Int32Array {
    const n = z.length
    if (n < 3) return new Int32Array(0)
    const found: number[] = []
    for (let i = 1; i <= n - 2; i++) {
        const zi = z[i] ?? 0
        let lmax = Number.NEGATIVE_INFINITY
        const lStart = Math.max(0, i - radius)
        for (let l = lStart; l < i; l++) {
            const v = z[l] ?? 0
            if (v > lmax) lmax = v
        }
        if (!(lmax < zi - TIE_EPS)) continue
        let rmax = Number.NEGATIVE_INFINITY
        const rEnd = Math.min(n - 1, i + radius)
        for (let r = i + 1; r <= rEnd; r++) {
            const v = z[r] ?? 0
            if (v > rmax) rmax = v
        }
        if (rmax <= zi + TIE_EPS) {
            found.push(i)
        }
    }
    return Int32Array.from(found)
}

export function subframeCentroid(z: Float64Array, idx: Int32Array): Float64Array {
    const n = z.length
    const m = idx.length
    if (m === 0) return new Float64Array(0)
    const p = sigmoidSafe(z)
    const out = new Float64Array(m)
    for (let j = 0; j < m; j++) {
        const k = idx[j] ?? 0
        const lo = Math.max(0, k - 2)
        const hi = Math.min(n - 1, k + 2)
        let num = 0.0
        let den = 0.0
        for (let f = lo; f <= hi; f++) {
            const w = p[f] ?? 0
            num += f * w
            den += w
        }
        out[j] = den > 1e-15 ? num / den : k
    }
    return out
}

export function subframeParabola(z: Float64Array, idx: Int32Array): Float64Array {
    const m = idx.length
    if (m === 0) return new Float64Array(0)
    const out = new Float64Array(m)
    for (let j = 0; j < m; j++) {
        const k = idx[j] ?? 0
        const y0 = z[k - 1] ?? 0
        const y1 = z[k] ?? 0
        const y2 = z[k + 1] ?? 0
        const den = y0 - 2.0 * y1 + y2
        let shift = 0.0
        if (den < -1e-12) {
            shift = (0.5 * (y0 - y2)) / den
            if (shift < -0.5) shift = -0.5
            else if (shift > 0.5) shift = 0.5
        }
        out[j] = k + shift
    }
    return out
}

export function findPeaks(
    z: Float64Array,
    cal: Platt,
    threshold: number,
    latencyS: number,
    readout: 'centroid' | 'parabola' = 'centroid',
): Peaks {
    const idx = maxima(z, PEAK_RADIUS)
    if (idx.length === 0) {
        const empty = new Float64Array(0)
        return { times: empty, probs: empty, logits: empty }
    }
    const selIdx: number[] = []
    const selProbs: number[] = []
    const selLogits: number[] = []
    for (const k of idx) {
        const zk = z[k] ?? 0
        const pk = cal.probScalar(zk)
        if (pk > threshold) {
            selIdx.push(k)
            selProbs.push(pk)
            selLogits.push(zk)
        }
    }
    if (selIdx.length === 0) {
        const empty = new Float64Array(0)
        return { times: empty, probs: empty, logits: empty }
    }
    const idxArr = Int32Array.from(selIdx)
    const pos = readout === 'centroid' ? subframeCentroid(z, idxArr) : subframeParabola(z, idxArr)
    const times = new Float64Array(pos.length)
    for (let i = 0; i < pos.length; i++) {
        times[i] = (pos[i] ?? 0) / FPS - latencyS
    }
    return {
        times,
        probs: Float64Array.from(selProbs),
        logits: Float64Array.from(selLogits),
    }
}

export function findPeaksRawLogit(
    z: Float64Array,
    cal: Platt,
    logitCut: number,
    latencyS: number,
    readout: 'centroid' | 'parabola' = 'centroid',
): Peaks {
    const idx = maxima(z, PEAK_RADIUS)
    if (idx.length === 0) {
        const empty = new Float64Array(0)
        return { times: empty, probs: empty, logits: empty }
    }
    const selIdx: number[] = []
    const selProbs: number[] = []
    const selLogits: number[] = []
    for (const k of idx) {
        const zk = z[k] ?? 0
        if (zk > logitCut) {
            selIdx.push(k)
            selProbs.push(cal.probScalar(zk))
            selLogits.push(zk)
        }
    }
    if (selIdx.length === 0) {
        const empty = new Float64Array(0)
        return { times: empty, probs: empty, logits: empty }
    }
    const idxArr = Int32Array.from(selIdx)
    const pos = readout === 'centroid' ? subframeCentroid(z, idxArr) : subframeParabola(z, idxArr)
    const times = new Float64Array(pos.length)
    for (let i = 0; i < pos.length; i++) {
        times[i] = (pos[i] ?? 0) / FPS - latencyS
    }
    return {
        times,
        probs: Float64Array.from(selProbs),
        logits: Float64Array.from(selLogits),
    }
}

export function maxNear(
    z: Float64Array,
    times: Float64Array,
    latencyS: number,
    radius = 2,
): Float64Array {
    const n = z.length
    const m = times.length
    if (m === 0) return new Float64Array(0)
    let floorVal = -10.0
    if (n > 0) {
        floorVal = z[0] ?? -10.0
        for (let i = 1; i < n; i++) {
            const v = z[i] ?? 0
            if (v < floorVal) floorVal = v
        }
    }
    const out = new Float64Array(m)
    for (let i = 0; i < m; i++) {
        const f = roundHalfUp(((times[i] ?? 0) + latencyS) * FPS)
        let best = Number.NEGATIVE_INFINITY
        for (let d = -radius; d <= radius; d++) {
            const g = f + d
            if (g >= 0 && g < n) {
                const v = z[g] ?? 0
                if (v > best) best = v
            }
        }
        out[i] = Number.isFinite(best) ? best : floorVal
    }
    return out
}

export function formatHalfBeats(halfBeats: number): string {
    const hb = Math.trunc(halfBeats)
    if (modInt(hb, 2) === 0) return String(hb / 2)
    return `${hb}/2`
}
