export const FFT_SIZE = 1024
export const FFT_TREBLE_SIZE = 256
export const FFT_CROSSOVER_LOW_HZ = 3500
export const FFT_CROSSOVER_HIGH_HZ = 5000
export const FFT_BINS = 128
export const FFT_ONSET_BINS = 4
export const FFT_FREQUENCY_BINS = FFT_BINS - FFT_ONSET_BINS
export const FFT_ROWS_PER_SECOND = 200
export const FFT_OPACITY = 0.45

/**
 * Maps spectrum bytes to tile alpha drawn at FFT_OPACITY. With b the byte as a
 * fraction, the drawn alpha is 0.25 b + 0.20 b^3: quiet levels keep the linear
 * 0.25 b, and loud passages gain contrast, so attacks within them stand out.
 * Rounding up keeps every level at least as visible as 0.25 b.
 */
export const FFT_CONTRAST = Uint8Array.from({ length: 256 }, (_, i) => {
    const b = i / 255
    return Math.min(255, Math.ceil(((0.25 * b + 0.2 * b ** 3) / FFT_OPACITY) * 255))
})

type FftTables = {
    readonly size: number
    readonly spectrumSize: number
    readonly window: Float64Array
    readonly cosine: Float64Array
    readonly sine: Float64Array
    readonly reversed: Uint16Array
}

const createFftTables = (size: number): FftTables => {
    const bits = Math.round(Math.log2(size))
    return {
        size,
        spectrumSize: size / 2 + 1,
        window: Float64Array.from(
            { length: size },
            (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
        ),
        cosine: Float64Array.from({ length: size / 2 }, (_, i) =>
            Math.cos((-2 * Math.PI * i) / size),
        ),
        sine: Float64Array.from({ length: size / 2 }, (_, i) =>
            Math.sin((-2 * Math.PI * i) / size),
        ),
        reversed: Uint16Array.from({ length: size }, (_, i) => {
            let value = 0
            let index = i
            for (let bit = 0; bit < bits; bit++) {
                value = value * 2 + (index & 1)
                index >>= 1
            }
            return value
        }),
    }
}

const LOW_TABLES = createFftTables(FFT_SIZE)
const HIGH_TABLES = createFftTables(FFT_TREBLE_SIZE)

type BandMapping = {
    readonly min: number
    readonly weights: Float64Array
}

const createBandMapping = (
    frequency: number,
    ratio: number,
    sampleRate: number,
    fftSize: number,
): BandMapping => {
    const scale = fftSize / sampleRate
    const center = frequency * scale
    const start = center / Math.sqrt(ratio)
    const end = Math.min(fftSize / 2, center * Math.sqrt(ratio))
    if (end - start < 1) {
        // Narrow display bands interpolate the available FFT bins. They do
        // not imply finer resolution than the analysis window allows.
        const min = Math.max(0, Math.min(fftSize / 2 - 1, Math.floor(center)))
        const fraction = Math.max(0, Math.min(1, center - min))
        return { min, weights: Float64Array.of(1 - fraction, fraction) }
    }

    const min = Math.max(0, Math.floor(start + 0.5))
    const max = Math.min(fftSize / 2, Math.floor(end + 0.5))
    const weights = Float64Array.from(
        { length: max - min + 1 },
        (_, j) =>
            Math.max(0, Math.min(end, min + j + 0.5) - Math.max(start, min + j - 0.5)) /
            (end - start),
    )
    return { min, weights }
}

type ScalogramBand = {
    readonly low: BandMapping
    readonly high: BandMapping
    readonly highWeight: number
}

const createBands = (sampleRate: number): readonly ScalogramBand[] => {
    const maximum = Math.min(16000, sampleRate / 2)
    const minimum = Math.min(50, maximum)
    const ratio = (maximum / minimum) ** (1 / (FFT_FREQUENCY_BINS - 1))
    const crossoverSpan = Math.log(FFT_CROSSOVER_HIGH_HZ / FFT_CROSSOVER_LOW_HZ)

    return Array.from({ length: FFT_FREQUENCY_BINS }, (_, i) => {
        const frequency = minimum * ratio ** i
        let highWeight = 0
        if (frequency >= FFT_CROSSOVER_HIGH_HZ) {
            highWeight = 1
        } else if (frequency > FFT_CROSSOVER_LOW_HZ) {
            const u = Math.log(frequency / FFT_CROSSOVER_LOW_HZ) / crossoverSpan
            highWeight = 0.5 - 0.5 * Math.cos(Math.PI * u)
        }
        return {
            low: createBandMapping(frequency, ratio, sampleRate, FFT_SIZE),
            high: createBandMapping(frequency, ratio, sampleRate, FFT_TREBLE_SIZE),
            highWeight,
        }
    })
}

const accumulatePackedPower = (
    channels: readonly Float32Array[],
    centerFrame: number,
    tables: FftTables,
    real: Float64Array,
    imaginary: Float64Array,
    powers: Float64Array,
) => {
    const { size, spectrumSize, window, cosine, sine, reversed } = tables
    const start = centerFrame - size / 2
    for (let channel = 0; channel < channels.length; channel += 2) {
        const left = channels[channel]
        const right = channels[channel + 1]
        for (let i = 0; i < size; i++) {
            const index = reversed[i] ?? 0
            const a = left?.[start + i] ?? 0
            const b = right?.[start + i] ?? 0
            const w = window[i] ?? 0
            real[index] = Number.isFinite(a) ? a * w : 0
            imaginary[index] = Number.isFinite(b) ? b * w : 0
        }

        for (let length = 2; length <= size; length *= 2) {
            const half = length / 2
            const step = size / length
            for (let first = 0; first < size; first += length) {
                for (let i = 0; i < half; i++) {
                    const even = first + i
                    const odd = even + half
                    const angle = i * step
                    const cos = cosine[angle] ?? 0
                    const sin = sine[angle] ?? 0
                    const oddReal = (real[odd] ?? 0) * cos - (imaginary[odd] ?? 0) * sin
                    const oddImaginary = (real[odd] ?? 0) * sin + (imaginary[odd] ?? 0) * cos
                    const evenReal = real[even] ?? 0
                    const evenImaginary = imaginary[even] ?? 0
                    real[even] = evenReal + oddReal
                    imaginary[even] = evenImaginary + oddImaginary
                    real[odd] = evenReal - oddReal
                    imaginary[odd] = evenImaginary - oddImaginary
                }
            }
        }

        for (let i = 0; i < spectrumSize; i++) {
            const mirror = (size - i) % size
            const a = real[i] ?? 0
            const b = imaginary[i] ?? 0
            const c = real[mirror] ?? 0
            const d = imaginary[mirror] ?? 0
            powers[i] = (powers[i] ?? 0) + (a * a + b * b + c * c + d * d) * 0.5
        }
    }
}

const bandPower = (powers: Float64Array, band: BandMapping) => {
    let power = 0
    for (let j = 0; j < band.weights.length; j++) {
        power += (powers[band.min + j] ?? 0) * (band.weights[j] ?? 0)
    }
    return power
}

const toByte = (power: number, minimumDb: number, rangeDb: number) =>
    Math.max(0, Math.min(255, ((10 * Math.log10(power) - minimumDb) / rangeDb) * 255))

/**
 * Timing-oriented 2-band variable-Q scalogram:
 * - Below ~4 kHz: centered 1024-sample Hann FFT at 200 rows/s (crisp bass/mid without pre-ringing).
 * - Above ~4 kHz: two centered 256-sample Hann FFTs at 400 fps (`center +/- 0.25 row`), power-averaged
 *   back to 200 rows/s for 4x sharper treble transients without inter-frame Hann dropout.
 * - Crossfaded in linear power across 3.5-5.0 kHz with Hann noise-energy matching (so broadband
 *   noise is flat across the crossover; steady pure tones step ~6 dB across the crossover).
 * - Separate 5 ms peak strip in bins `0..3`; zero history smoothing or automatic gain.
 *
 * Stereo channels occupy the real and imaginary inputs of one complex FFT, recovering
 * combined power without phase cancellation or a second transform.
 */
export const createSpectrumSampler = (channels: readonly Float32Array[], sampleRate: number) => {
    if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) {
        throw new RangeError('Invalid spectrum sample rate')
    }
    const bands = createBands(sampleRate)
    const hasHighBands = bands.some((band) => band.highWeight > 0)

    const lowReal = new Float64Array(FFT_SIZE)
    const lowImag = new Float64Array(FFT_SIZE)
    const lowPowers = new Float64Array(LOW_TABLES.spectrumSize)

    const highReal = new Float64Array(FFT_TREBLE_SIZE)
    const highImag = new Float64Array(FFT_TREBLE_SIZE)
    const highPowers = new Float64Array(HIGH_TABLES.spectrumSize)

    const channelScale = 1 / Math.max(1, channels.length)
    // Hann coherent gain is N/2; low normalization matches positive-frequency amplitudes by 4/N.
    // High normalization scales by N_low / N_high so broadband white-noise linear power density
    // is the same on both sides of the 3.5-5.0 kHz crossover (averaging the 2 sub-row frames).
    const lowNorm = (4 / FFT_SIZE) ** 2 * channelScale
    const highNorm = (4 / FFT_SIZE) ** 2 * (FFT_SIZE / FFT_TREBLE_SIZE) * 0.5 * channelScale
    const rowStep = sampleRate / FFT_ROWS_PER_SECOND
    const onsetHalf = rowStep * 0.5
    const trebleOffset = rowStep * 0.25

    // Round in song coordinates first. A fractional row can otherwise shift by one sample.
    return (centerFrame: number, output: Uint8Array, firstFrame = 0): void => {
        lowPowers.fill(0)
        accumulatePackedPower(
            channels,
            Math.round(centerFrame) - firstFrame,
            LOW_TABLES,
            lowReal,
            lowImag,
            lowPowers,
        )

        if (hasHighBands) {
            highPowers.fill(0)
            accumulatePackedPower(
                channels,
                Math.round(centerFrame - trebleOffset) - firstFrame,
                HIGH_TABLES,
                highReal,
                highImag,
                highPowers,
            )
            accumulatePackedPower(
                channels,
                Math.round(centerFrame + trebleOffset) - firstFrame,
                HIGH_TABLES,
                highReal,
                highImag,
                highPowers,
            )
        }

        let peak = 0
        const onsetStart = Math.max(0, Math.round(centerFrame - onsetHalf) - firstFrame)
        const onsetEnd = Math.round(centerFrame + onsetHalf) - firstFrame
        for (const samples of channels) {
            const end = Math.min(samples.length, onsetEnd)
            for (let frame = onsetStart; frame < end; frame++) {
                const value = Math.abs(samples[frame] ?? 0)
                if (Number.isFinite(value) && value > peak) peak = value
            }
        }
        output.fill(toByte(peak * peak, -54, 54), 0, FFT_ONSET_BINS)

        for (let i = 0; i < bands.length; i++) {
            const band = bands[i]
            if (!band) continue
            let power: number
            if (band.highWeight === 0) {
                power = bandPower(lowPowers, band.low) * lowNorm
            } else if (band.highWeight === 1) {
                power = bandPower(highPowers, band.high) * highNorm
            } else {
                const pLow = bandPower(lowPowers, band.low) * lowNorm
                const pHigh = bandPower(highPowers, band.high) * highNorm
                power = (1 - band.highWeight) * pLow + band.highWeight * pHigh
            }
            output[FFT_ONSET_BINS + i] = toByte(power, -72, 60)
        }
    }
}
