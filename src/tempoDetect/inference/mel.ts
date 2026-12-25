import { MELS } from './windows'

export const TARGET_SAMPLE_RATE = 22_050
export const N_FFT = 1024
export const HOP_LENGTH = 441
export const N_FREQ_BINS = N_FFT / 2 + 1
const LOG_MULTIPLIER = 1000.0
const FRAME_NORM = Math.sqrt(N_FFT)
const F_MIN = 30.0
const F_MAX = 11_000.0

// Kaiser-windowed sinc resampler parameters matching the model's training frontend.
const RESAMPLE_PASSBAND = 0.9136
const RESAMPLE_STOPBAND = 1.0
const RESAMPLE_ATTENUATION_DB = 130.0

/** Zeroth-order modified Bessel function of the first kind (double precision). */
function modifiedBesselZero(x: number): number {
    const ax = Math.abs(x)
    if (ax < 3.75) {
        const y = (ax / 3.75) * (ax / 3.75)
        return (
            1.0 +
            y *
                (3.5156229 +
                    y *
                        (3.0899424 +
                            y * (1.2067492 + y * (0.2659732 + y * (0.0360768 + y * 0.0045813)))))
        )
    }
    const y = 3.75 / ax
    return (
        (Math.exp(ax) / Math.sqrt(ax)) *
        (0.39894228 +
            y *
                (0.01328592 +
                    y *
                        (0.00225319 +
                            y *
                                (-0.00157565 +
                                    y *
                                        (0.00916281 +
                                            y *
                                                (-0.02057706 +
                                                    y *
                                                        (0.02635537 +
                                                            y *
                                                                (-0.01647633 +
                                                                    y * 0.00392377))))))))
    )
}

function kaiserBeta(attenuationDb: number): number {
    if (attenuationDb > 50) return 0.1102 * (attenuationDb - 8.7)
    if (attenuationDb >= 21)
        return 0.5842 * (attenuationDb - 21) ** 0.4 + 0.07886 * (attenuationDb - 21)
    return 0.0
}

function gcd(a: number, b: number): number {
    let x = Math.abs(Math.round(a))
    let y = Math.abs(Math.round(b))
    while (y !== 0) {
        const t = x % y
        x = y
        y = t
    }
    return x || 1
}

function sinc(t: number): number {
    if (t === 0) return 1.0
    const pt = Math.PI * t
    return Math.sin(pt) / pt
}

const finiteSample = (v: number | undefined): number =>
    v !== undefined && Number.isFinite(v) ? v : 0

/** Downmixes planar audio channels to mono in float64, matching (L + R) / 2 for stereo. */
export function downmixToMono(channels: readonly Float32Array[]): Float32Array {
    if (channels.length === 0) return new Float32Array(0)
    const first = channels[0]
    if (!first) return new Float32Array(0)
    if (channels.length === 1) {
        let hasNonFinite = false
        for (const v of first) {
            if (!Number.isFinite(v)) {
                hasNonFinite = true
                break
            }
        }
        if (!hasNonFinite) return first
        const clean = new Float32Array(first.length)
        for (let i = 0; i < first.length; i++) clean[i] = finiteSample(first[i])
        return clean
    }
    const len = first.length
    const out = new Float32Array(len)
    if (channels.length === 2) {
        const second = channels[1]
        if (!second) return downmixToMono([first])
        for (let i = 0; i < len; i++) {
            out[i] = 0.5 * (finiteSample(first[i]) + finiteSample(second[i]))
        }
        return out
    }
    const inv = 1.0 / channels.length
    for (let i = 0; i < len; i++) {
        let sum = 0
        for (const ch of channels) sum += finiteSample(ch[i])
        out[i] = sum * inv
    }
    return out
}

/**
 * Polyphase Kaiser-windowed sinc resampler to `outRate` (default 22,050 Hz).
 * Computes taps per polyphase branch so memory stays small even for odd sample rates.
 */
export function kaiserSincResample(
    input: Float32Array,
    inRate: number,
    outRate = TARGET_SAMPLE_RATE,
    checkAborted?: () => void,
): Float32Array {
    const nIn = input.length
    if (nIn === 0) return new Float32Array(0)
    const rateIn = Math.round(inRate)
    const rateOut = Math.round(outRate)
    if (rateIn <= 0 || rateOut <= 0) return new Float32Array(0)
    if (rateIn === rateOut) {
        const copy = new Float32Array(nIn)
        for (let i = 0; i < nIn; i++) copy[i] = finiteSample(input[i])
        return copy
    }

    const g = gcd(rateOut, rateIn)
    const up = rateOut / g
    const down = rateIn / g
    const filterRate = down * rateOut
    const nyquist = Math.min(rateIn, rateOut) / 2
    const fp = RESAMPLE_PASSBAND * nyquist
    const fs = RESAMPLE_STOPBAND * nyquist
    const fc = 0.5 * (fp + fs)
    const halfLen = Math.ceil(
        ((RESAMPLE_ATTENUATION_DB - 7.95) * filterRate) / (2.285 * 4 * Math.PI * (fs - fp)),
    )
    const beta = kaiserBeta(RESAMPLE_ATTENUATION_DB)
    const invBesselBeta = 1.0 / modifiedBesselZero(beta)
    const scale = up * ((2 * fc) / filterRate)
    const freqStep = (2 * fc) / filterRate

    const nOut = Math.ceil((nIn * up) / down)
    const out = new Float32Array(nOut)
    const jHi = Math.floor(halfLen / up)
    const jLo = -Math.ceil(halfLen / up)
    const tapCount = jHi - jLo + 1

    // Precompute phase tap tables when total taps fit comfortably in memory.
    const cachePhases = up <= 512
    const cachedTaps: Float64Array[] | null = cachePhases ? new Array<Float64Array>(up) : null
    const computePhaseTaps = (phase: number, target: Float64Array): void => {
        for (let idx = 0; idx < tapCount; idx++) {
            const j = jHi - idx
            const n = j * up + phase
            if (Math.abs(n) > halfLen) {
                target[idx] = 0
                continue
            }
            const r = n / halfLen
            const radical = 1.0 - r * r
            const w =
                modifiedBesselZero(beta * Math.sqrt(radical > 0 ? radical : 0)) * invBesselBeta
            target[idx] = scale * sinc(freqStep * n) * w
        }
    }

    if (cachedTaps) {
        for (let p = 0; p < up; p++) {
            const branch = new Float64Array(tapCount)
            computePhaseTaps(p, branch)
            cachedTaps[p] = branch
        }
    }
    const scratchTaps = new Float64Array(tapCount)

    // Evaluate y[k] = sum_{j = jLo..jHi} h[j * up + phase] * x[q - j], where k * down = q * up + phase.
    const abortCheckStride = 16_384
    for (let k = 0; k < nOut; k++) {
        if (checkAborted && (k & (abortCheckStride - 1)) === 0) checkAborted()
        const km = k * down
        const phase = km % up
        const q = (km - phase) / up
        let taps: Float64Array
        if (cachedTaps) {
            taps = cachedTaps[phase] ?? scratchTaps
        } else {
            computePhaseTaps(phase, scratchTaps)
            taps = scratchTaps
        }
        // Row starts at x[q - jHi] and steps +1 per tap index up to x[q - jLo].
        const base = q - jHi
        let acc = 0
        if (base >= 0 && base + tapCount <= nIn) {
            for (let idx = 0; idx < tapCount; idx++) {
                acc += (taps[idx] ?? 0) * finiteSample(input[base + idx])
            }
        } else {
            const lo = Math.max(0, -base)
            const hi = Math.min(tapCount, nIn - base)
            for (let idx = lo; idx < hi; idx++) {
                acc += (taps[idx] ?? 0) * finiteSample(input[base + idx])
            }
        }
        out[k] = acc
    }
    return out
}

// Precomputed 1024-point radix-2 FFT tables and periodic Hann window.
const BIT_REV = new Uint16Array(N_FFT)
const TWIDDLE_RE = new Float64Array(N_FFT / 2)
const TWIDDLE_IM = new Float64Array(N_FFT / 2)
const HANN_WINDOW = new Float64Array(N_FFT)

{
    const bits = Math.round(Math.log2(N_FFT))
    for (let i = 0; i < N_FFT; i++) {
        let rev = 0
        let x = i
        for (let b = 0; b < bits; b++) {
            rev = (rev << 1) | (x & 1)
            x >>= 1
        }
        BIT_REV[i] = rev
        HANN_WINDOW[i] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / N_FFT))
    }
    for (let i = 0; i < N_FFT / 2; i++) {
        const angle = (-2.0 * Math.PI * i) / N_FFT
        TWIDDLE_RE[i] = Math.cos(angle)
        TWIDDLE_IM[i] = Math.sin(angle)
    }
}

function fft1024InPlace(re: Float64Array, im: Float64Array): void {
    for (let i = 0; i < N_FFT; i++) {
        const j = BIT_REV[i] ?? 0
        if (j > i) {
            const tr = re[i] ?? 0
            re[i] = re[j] ?? 0
            re[j] = tr
            const ti = im[i] ?? 0
            im[i] = im[j] ?? 0
            im[j] = ti
        }
    }
    for (let size = 2; size <= N_FFT; size <<= 1) {
        const half = size >> 1
        const step = N_FFT / size
        for (let start = 0; start < N_FFT; start += size) {
            for (let k = 0; k < half; k++) {
                const tw = k * step
                const wr = TWIDDLE_RE[tw] ?? 1
                const wi = TWIDDLE_IM[tw] ?? 0
                const i0 = start + k
                const i1 = i0 + half
                const r1 = re[i1] ?? 0
                const m1 = im[i1] ?? 0
                const tr = wr * r1 - wi * m1
                const ti = wr * m1 + wi * r1
                const r0 = re[i0] ?? 0
                const m0 = im[i0] ?? 0
                re[i0] = r0 + tr
                im[i0] = m0 + ti
                re[i1] = r0 - tr
                im[i1] = m0 - ti
            }
        }
    }
}

function hzToMelSlaney(freq: number): number {
    const fSp = 200.0 / 3.0
    const minLogHz = 1000.0
    const minLogMel = minLogHz / fSp
    const logStep = Math.log(6.4) / 27.0
    return freq >= minLogHz ? minLogMel + Math.log(freq / minLogHz) / logStep : freq / fSp
}

function melToHzSlaney(mel: number): number {
    const fSp = 200.0 / 3.0
    const minLogHz = 1000.0
    const minLogMel = minLogHz / fSp
    const logStep = Math.log(6.4) / 27.0
    return mel >= minLogMel ? minLogHz * Math.exp(logStep * (mel - minLogMel)) : fSp * mel
}

type SparseMelBand = {
    readonly startBin: number
    readonly weights: Float64Array
}

function buildSlaneyMelFilterbank(): readonly SparseMelBand[] {
    const allFreqs = new Float64Array(N_FREQ_BINS)
    const nyquist = Math.floor(TARGET_SAMPLE_RATE / 2)
    for (let i = 0; i < N_FREQ_BINS; i++) {
        allFreqs[i] = (nyquist * i) / (N_FREQ_BINS - 1)
    }
    const mMin = hzToMelSlaney(F_MIN)
    const mMax = hzToMelSlaney(F_MAX)
    const fPts = new Float64Array(MELS + 2)
    for (let i = 0; i < MELS + 2; i++) {
        const m = mMin + ((mMax - mMin) * i) / (MELS + 1)
        fPts[i] = melToHzSlaney(m)
    }

    const bands: SparseMelBand[] = []
    for (let m = 0; m < MELS; m++) {
        const fLeft = fPts[m] ?? 0
        const fMid = fPts[m + 1] ?? 0
        const fRight = fPts[m + 2] ?? 0
        const dLeft = fMid - fLeft
        const dRight = fRight - fMid
        let start = N_FREQ_BINS
        let end = -1
        const dense = new Float64Array(N_FREQ_BINS)
        for (let k = 0; k < N_FREQ_BINS; k++) {
            const fk = allFreqs[k] ?? 0
            const downSlope = (fk - fLeft) / dLeft
            const upSlope = (fRight - fk) / dRight
            const w = Math.max(0.0, Math.min(downSlope, upSlope))
            if (w > 0) {
                dense[k] = w
                if (k < start) start = k
                if (k > end) end = k
            }
        }
        if (end >= start) {
            bands.push({ startBin: start, weights: dense.slice(start, end + 1) })
        } else {
            bands.push({ startBin: 0, weights: new Float64Array(0) })
        }
    }
    return bands
}

const SLANEY_MEL_BANDS = buildSlaneyMelFilterbank()

// Exact IEEE-754 binary16 round-to-nearest-even conversion (float32 -> float16 -> float32).
const f32View = new Float32Array(1)
const u32View = new Uint32Array(f32View.buffer)

export function float16BitsToFloat32(bits: number): number {
    const sign = (bits & 0x8000) << 16
    const exp = (bits >>> 10) & 0x1f
    const mant = bits & 0x03ff
    let outBits: number
    if (exp === 0) {
        if (mant === 0) {
            outBits = sign
        } else {
            let e = -14
            let m = mant
            while ((m & 0x0400) === 0) {
                m <<= 1
                e--
            }
            m &= 0x03ff
            outBits = sign | ((e + 127) << 23) | (m << 13)
        }
    } else if (exp === 31) {
        outBits = sign | 0x7f800000 | (mant << 13)
    } else {
        outBits = sign | ((exp - 15 + 127) << 23) | (mant << 13)
    }
    u32View[0] = outBits >>> 0
    return f32View[0] ?? 0
}

export function float32ToFloat16Bits(value: number): number {
    f32View[0] = value
    const bits = u32View[0] ?? 0
    const sign = (bits >>> 16) & 0x8000
    const exp = (bits >>> 23) & 0xff
    const mant = bits & 0x7fffff
    if (exp === 255) {
        return mant !== 0 ? sign | 0x7e00 : sign | 0x7c00
    }
    const unbiased = exp - 127
    if (unbiased > 15) return sign | 0x7c00
    if (unbiased < -24) return sign
    if (unbiased < -14) {
        const shift = -14 - unbiased
        const fullMant = 0x800000 | mant
        const halfMant = fullMant >>> (shift + 13)
        const roundBit = (fullMant >>> (shift + 12)) & 1
        const sticky = (fullMant & ((1 << (shift + 12)) - 1)) !== 0 ? 1 : 0
        return sign | (halfMant + (roundBit & (sticky | (halfMant & 1))))
    }
    const hExp = unbiased + 15
    const roundBit = (mant >>> 12) & 1
    const sticky = (mant & 0xfff) !== 0 ? 1 : 0
    const hMant = (mant >>> 13) + (roundBit & (sticky | ((mant >>> 13) & 1)))
    if (hMant === 0x400) {
        return hExp + 1 >= 31 ? sign | 0x7c00 : sign | ((hExp + 1) << 10)
    }
    return sign | (hExp << 10) | hMant
}

export function roundToFloat16(value: number): number {
    return float16BitsToFloat32(float32ToFloat16Bits(value))
}

function reflectIndex(idx: number, length: number): number {
    if (length <= 1) return 0
    let i = idx
    const period = 2 * (length - 1)
    i = ((i % period) + period) % period
    return i >= length ? period - i : i
}

export type LogMelResult = {
    readonly mel: Float32Array
    readonly frames: number
    readonly durationS: number
}

/**
 * Computes the 128-bin 50 fps Slaney log-mel spectrogram from a 22,050 Hz mono waveform.
 * Matches torchaudio MelSpectrogram(n_fft=1024, hop=441, center=True, pad_mode='reflect',
 * normalized='frame_length', power=1, n_mels=128, f_min=30, f_max=11000, mel_scale='slaney')
 * followed by log1p(1000 * x) and optional float16 round-trip.
 */
export function logMelFrom22050(
    mono22050: Float32Array,
    options?: {
        readonly roundF16?: boolean
        readonly onProgress?: (fraction: number) => void
        readonly checkAborted?: () => void
    },
): Float32Array {
    const nSamples = mono22050.length
    const frames = 1 + Math.floor(nSamples / HOP_LENGTH)
    const mel = new Float32Array(frames * MELS)
    if (nSamples === 0) return mel

    const pad = N_FFT / 2
    const re = new Float64Array(N_FFT)
    const im = new Float64Array(N_FFT)
    const mag = new Float64Array(N_FREQ_BINS)
    const roundF16 = options?.roundF16 ?? true
    const invNorm = 1.0 / FRAME_NORM

    for (let t = 0; t < frames; t++) {
        if (options?.checkAborted && (t & 255) === 0) options.checkAborted()
        if (options?.onProgress && (t & 511) === 0) options.onProgress(t / frames)

        const start = t * HOP_LENGTH - pad
        if (start >= 0 && start + N_FFT <= nSamples) {
            for (let i = 0; i < N_FFT; i++) {
                re[i] = finiteSample(mono22050[start + i]) * (HANN_WINDOW[i] ?? 0)
                im[i] = 0
            }
        } else {
            for (let i = 0; i < N_FFT; i++) {
                const sample = finiteSample(mono22050[reflectIndex(start + i, nSamples)])
                re[i] = sample * (HANN_WINDOW[i] ?? 0)
                im[i] = 0
            }
        }

        fft1024InPlace(re, im)
        for (let k = 0; k < N_FREQ_BINS; k++) {
            const r = re[k] ?? 0
            const m = im[k] ?? 0
            mag[k] = Math.hypot(r, m) * invNorm
        }

        const outBase = t * MELS
        for (let b = 0; b < MELS; b++) {
            const band = SLANEY_MEL_BANDS[b]
            if (!band) continue
            let sum = 0
            const { startBin, weights } = band
            for (let j = 0; j < weights.length; j++) {
                sum += (mag[startBin + j] ?? 0) * (weights[j] ?? 0)
            }
            const val = Math.log1p(LOG_MULTIPLIER * sum)
            mel[outBase + b] = roundF16 ? roundToFloat16(val) : val
        }
    }
    options?.onProgress?.(1)
    return mel
}

export function computeLogMel(
    channels: readonly Float32Array[],
    sampleRate: number,
    options?: {
        readonly roundF16?: boolean
        readonly onProgress?: (fraction: number) => void
        readonly checkAborted?: () => void
    },
): LogMelResult {
    const mono = downmixToMono(channels)
    const durationS = sampleRate > 0 ? mono.length / sampleRate : 0
    options?.checkAborted?.()
    options?.onProgress?.(0.05)
    const resampled = kaiserSincResample(
        mono,
        sampleRate,
        TARGET_SAMPLE_RATE,
        options?.checkAborted,
    )
    options?.onProgress?.(0.45)
    const mel = logMelFrom22050(resampled, {
        roundF16: options?.roundF16 ?? true,
        checkAborted: options?.checkAborted,
        onProgress: options?.onProgress
            ? (f) => {
                  options.onProgress?.(0.45 + 0.55 * f)
              }
            : undefined,
    })
    return {
        mel,
        frames: mel.length / MELS,
        durationS,
    }
}
