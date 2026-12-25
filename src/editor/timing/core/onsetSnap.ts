import { sortedMedian } from '../../../tempoDetect/reader/primitives'

export const ONSET_SEARCH_RADIUS_S = 0.05
export const ONSET_FLUX_HOP_S = 0.005
export const ONSET_FFT_SIZE = 256
export const ONSET_MEDIAN_GATE = 1.5
export const ONSET_PCM_EDGE_RADIUS_S = 0.012

const ONSET_MIN_FLUX = 0.02
const ONSET_MIN_RELATIVE_FLUX = 0.05
const ONSET_LOG_GAMMA = 10
const ONSET_WINDOW_PAD_S = 0.05

// Precomputed N=256 Hann window and radix-2 twiddle tables.
const hannWindow = Float64Array.from(
    { length: ONSET_FFT_SIZE },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / ONSET_FFT_SIZE),
)
const cosTable = Float64Array.from({ length: ONSET_FFT_SIZE / 2 }, (_, i) =>
    Math.cos((-2 * Math.PI * i) / ONSET_FFT_SIZE),
)
const sinTable = Float64Array.from({ length: ONSET_FFT_SIZE / 2 }, (_, i) =>
    Math.sin((-2 * Math.PI * i) / ONSET_FFT_SIZE),
)
const bitReversed = Uint16Array.from({ length: ONSET_FFT_SIZE }, (_, i) => {
    let v = 0
    let x = i
    for (let bit = 0; bit < 8; bit++) {
        v = (v << 1) | (x & 1)
        x >>= 1
    }
    return v
})

export type PcmAudioSource = {
    readonly sampleRate: number
    readonly length: number
    readonly duration: number
    readonly numberOfChannels: number
    getChannelData(channel: number): Float32Array
}

export type OnsetSnapResult = {
    readonly timeS: number
    readonly strength: number
    readonly deltaS: number
}

export type OnsetSnapOptions = {
    /** Capture radius around `timeS` in seconds (default `0.05` = ±50 ms). */
    readonly radiusS?: number
}

const fftInPlace = (real: Float64Array, imag: Float64Array): void => {
    for (let length = 2; length <= ONSET_FFT_SIZE; length *= 2) {
        const half = length >>> 1
        const step = ONSET_FFT_SIZE / length
        for (let first = 0; first < ONSET_FFT_SIZE; first += length) {
            for (let i = 0; i < half; i++) {
                const even = first + i
                const odd = even + half
                const angle = i * step
                const cos = cosTable[angle] ?? 0
                const sin = sinTable[angle] ?? 0
                const oddRe = (real[odd] ?? 0) * cos - (imag[odd] ?? 0) * sin
                const oddIm = (real[odd] ?? 0) * sin + (imag[odd] ?? 0) * cos
                const evenRe = real[even] ?? 0
                const evenIm = imag[even] ?? 0
                real[even] = evenRe + oddRe
                imag[even] = evenIm + oddIm
                real[odd] = evenRe - oddRe
                imag[odd] = evenIm - oddIm
            }
        }
    }
}

const readMonoSlice = (
    buffer: PcmAudioSource,
    startSample: number,
    count: number,
): Float32Array => {
    const out = new Float32Array(count)
    const chCount = buffer.numberOfChannels
    if (chCount <= 0 || count <= 0) return out
    const invCh = 1 / chCount
    const totalLen = buffer.length

    for (let ch = 0; ch < chCount; ch++) {
        const data = buffer.getChannelData(ch)
        const srcStart = Math.max(0, startSample)
        const srcEnd = Math.min(totalLen, startSample + count)
        for (let src = srcStart; src < srcEnd; src++) {
            const v = data[src] ?? 0
            if (Number.isFinite(v)) {
                out[src - startSample] = (out[src - startSample] ?? 0) + v * invCh
            }
        }
    }
    return out
}

const parabolicShift = (y0: number, y1: number, y2: number): number => {
    const denom = y0 - 2 * y1 + y2
    if (!(denom < -1e-12)) return 0
    const shift = (0.5 * (y0 - y2)) / denom
    return Math.max(-0.5, Math.min(0.5, shift))
}

/**
 * Refines an onset timestamp directly on raw mono PCM within `±12 ms` by locating
 * the sharpest positive short-window energy rise (0.5 ms stride, 2 ms centered RMS).
 */
const refineTransientEdgePcm = (
    mono: Float32Array,
    sliceStartSample: number,
    sampleRate: number,
    coarseTimeS: number,
): number => {
    const strideS = 0.0005
    const halfWinSamples = Math.max(1, Math.round(0.001 * sampleRate))
    const steps = Math.round((2 * ONSET_PCM_EDGE_RADIUS_S) / strideS)
    const env = new Float64Array(steps + 1)

    let maxEnv = 0
    for (let i = 0; i <= steps; i++) {
        const t = coarseTimeS - ONSET_PCM_EDGE_RADIUS_S + i * strideS
        const center = Math.round(t * sampleRate) - sliceStartSample
        const lo = Math.max(0, center - halfWinSamples)
        const hi = Math.min(mono.length, center + halfWinSamples)
        if (hi <= lo) continue
        let sumSq = 0
        for (let s = lo; s < hi; s++) {
            const v = mono[s] ?? 0
            sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / (hi - lo))
        env[i] = rms
        if (rms > maxEnv) maxEnv = rms
    }

    if (maxEnv <= 1e-5) return coarseTimeS

    const attack = new Float64Array(steps + 1)
    let bestIdx = -1
    let bestAttack = 0
    for (let i = 1; i < steps; i++) {
        const d = Math.max(0, (env[i + 1] ?? 0) - (env[i - 1] ?? 0))
        attack[i] = d
        if (d > bestAttack) {
            bestAttack = d
            bestIdx = i
        }
    }

    if (bestIdx < 1 || bestAttack < maxEnv * 0.1) return coarseTimeS

    const shift = parabolicShift(
        attack[bestIdx - 1] ?? 0,
        attack[bestIdx] ?? 0,
        attack[bestIdx + 1] ?? 0,
    )
    return coarseTimeS - ONSET_PCM_EDGE_RADIUS_S + (bestIdx + shift) * strideS
}

/**
 * PCM-direct, model-free onset snap (`< 0.5 ms` on demand, independent of spectrum tiles).
 * Computes 200 Hz half-wave-rectified log-spectral flux in a tight local window around `timeS`,
 * gates peaks at `1.5×` local median flux, refines with parabolic interpolation, and snaps to
 * the raw PCM transient edge within `±12 ms`.
 */
export const snapTimeToOnset = (
    buffer: PcmAudioSource,
    timeS: number,
    options?: OnsetSnapOptions,
): OnsetSnapResult | null => {
    if (
        !Number.isFinite(timeS) ||
        !(buffer.sampleRate > 0) ||
        !(buffer.duration > 0) ||
        buffer.length <= 0
    ) {
        return null
    }

    const radiusS = Math.max(0.005, options?.radiusS ?? ONSET_SEARCH_RADIUS_S)
    const clampedTimeS = Math.max(0, Math.min(buffer.duration, timeS))
    const sr = buffer.sampleRate
    const halfFft = ONSET_FFT_SIZE >>> 1

    const winStartS = clampedTimeS - radiusS - ONSET_WINDOW_PAD_S
    const winEndS = clampedTimeS + radiusS + ONSET_WINDOW_PAD_S
    const sliceStartSample = Math.floor(winStartS * sr) - halfFft
    const sliceEndSample = Math.ceil(winEndS * sr) + halfFft
    const sliceCount = sliceEndSample - sliceStartSample
    if (sliceCount <= ONSET_FFT_SIZE) return null

    const mono = readMonoSlice(buffer, sliceStartSample, sliceCount)

    const nFrames = Math.floor((winEndS - winStartS) / ONSET_FLUX_HOP_S) + 1
    if (nFrames < 5) return null

    const real = new Float64Array(ONSET_FFT_SIZE)
    const imag = new Float64Array(ONSET_FFT_SIZE)
    const prevLogMag = new Float64Array(halfFft + 1)
    const flux = new Float64Array(nFrames)
    const frameTimes = new Float64Array(nFrames)
    let spectralSumTotal = 0

    for (let f = 0; f < nFrames; f++) {
        const t = winStartS + f * ONSET_FLUX_HOP_S
        frameTimes[f] = t
        const centerLocal = Math.round(t * sr) - sliceStartSample
        const startLocal = centerLocal - halfFft

        real.fill(0)
        imag.fill(0)
        for (let i = 0; i < ONSET_FFT_SIZE; i++) {
            const sample = mono[startLocal + i] ?? 0
            real[bitReversed[i] ?? 0] = sample * (hannWindow[i] ?? 0)
        }
        fftInPlace(real, imag)

        let sumFlux = 0
        let sumLogMag = 0
        for (let k = 1; k <= halfFft; k++) {
            const re = real[k] ?? 0
            const im = imag[k] ?? 0
            const mag = Math.hypot(re, im) / halfFft
            const logMag = Math.log1p(ONSET_LOG_GAMMA * mag)
            sumLogMag += logMag
            if (f > 0) {
                const diff = logMag - (prevLogMag[k] ?? 0)
                if (diff > 0) sumFlux += diff
            }
            prevLogMag[k] = logMag
        }
        flux[f] = sumFlux
        if (f > 0) spectralSumTotal += sumLogMag
    }

    const medianFlux = sortedMedian(flux.subarray(1))
    const meanSpectralSum = spectralSumTotal / Math.max(1, nFrames - 1)
    const threshold = Math.max(
        ONSET_MIN_FLUX,
        ONSET_MEDIAN_GATE * medianFlux,
        ONSET_MIN_RELATIVE_FLUX * meanSpectralSum,
    )

    let bestFrame = -1
    let bestScore = -1
    for (let f = 2; f < nFrames - 1; f++) {
        const tf = frameTimes[f] ?? 0
        const dist = Math.abs(tf - clampedTimeS)
        if (dist > radiusS + 1e-9) continue
        const vf = flux[f] ?? 0
        if (vf < threshold) continue
        if (vf < (flux[f - 1] ?? 0) || vf < (flux[f + 1] ?? 0)) continue
        const score = vf * (1 - 0.35 * (dist / radiusS))
        if (score > bestScore) {
            bestScore = score
            bestFrame = f
        }
    }

    if (bestFrame < 0) return null

    const shift = parabolicShift(
        flux[bestFrame - 1] ?? 0,
        flux[bestFrame] ?? 0,
        flux[bestFrame + 1] ?? 0,
    )
    const coarseTimeS = (frameTimes[bestFrame] ?? clampedTimeS) + shift * ONSET_FLUX_HOP_S
    const refinedTimeS = Math.max(
        0,
        Math.min(buffer.duration, refineTransientEdgePcm(mono, sliceStartSample, sr, coarseTimeS)),
    )

    if (Math.abs(refinedTimeS - clampedTimeS) > radiusS + ONSET_PCM_EDGE_RADIUS_S) {
        return null
    }

    return {
        timeS: refinedTimeS,
        strength: flux[bestFrame] ?? 0,
        deltaS: refinedTimeS - timeS,
    }
}
