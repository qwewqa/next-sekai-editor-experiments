import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanupWaveform, createWaveform } from '../../src/waveform'
import {
    createSpectrumSampler,
    FFT_BINS,
    FFT_CONTRAST,
    FFT_CROSSOVER_HIGH_HZ,
    FFT_CROSSOVER_LOW_HZ,
    FFT_FREQUENCY_BINS,
    FFT_ONSET_BINS,
    FFT_OPACITY,
    FFT_ROWS_PER_SECOND,
    FFT_SIZE,
    FFT_TREBLE_SIZE,
} from '../../src/waveform/fft'
import { acquireSpectrumTiles } from '../../src/waveform/queue'
import { getWaveformTilePixels } from '../../src/waveform/tiles'

const sampleRate = 44100
const tone = (frequency: number, amplitude = 0.2, length = FFT_SIZE * 4) =>
    Float32Array.from(
        { length },
        (_, i) => amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate),
    )

const sample = (channels: readonly Float32Array[], frame = FFT_SIZE * 2, rate = sampleRate) => {
    const output = new Uint8Array(FFT_BINS)
    createSpectrumSampler(channels, rate)(frame, output)
    return output
}

const spectrum = (output: Uint8Array) => output.subarray(FFT_ONSET_BINS)
const energy = (output: Uint8Array) => spectrum(output).reduce((sum, value) => sum + value, 0)
const strongestBand = (output: Uint8Array) => {
    const bands = spectrum(output)
    return bands.indexOf(Math.max(...bands))
}

test('silence, missing channels, and windows outside the audio stay silent', () => {
    const silence = new Uint8Array(FFT_BINS)
    assert.deepEqual(sample([new Float32Array(FFT_SIZE * 4)]), silence)
    assert.deepEqual(sample([]), silence)
    assert.deepEqual(sample([new Float32Array()]), silence)
    assert.deepEqual(sample([tone(1000)], -FFT_SIZE), silence)
    assert.deepEqual(sample([tone(1000)], FFT_SIZE * 5), silence)
})

test('logarithmic bands distinguish bass, midrange, and treble at their expected frequencies', () => {
    const frequencies = [8, 32, 128].map((bin) => (bin * sampleRate) / FFT_SIZE)
    const peaks = frequencies.map((frequency) => {
        const output = sample([tone(frequency)])
        const peak = strongestBand(output)
        const expected =
            (Math.log(frequency / 50) / Math.log(16000 / 50)) * (FFT_BINS - FFT_ONSET_BINS - 1)
        assert.ok(energy(output) > 0, `tone ${frequency} Hz must remain visible`)
        assert.ok(Math.abs(peak - expected) <= 4, `tone ${frequency} Hz peaks in band ${peak}`)
        return peak
    })
    assert.ok(peaks[0]! < peaks[1]! && peaks[1]! < peaks[2]!)
    assert.ok(Math.abs(peaks[1]! - peaks[0]! - (peaks[2]! - peaks[1]!)) <= 3)
})

test('frequency placement follows the decoded sample rate', () => {
    const rate = 48000
    const frequency = 1500
    const input = Float32Array.from(
        { length: FFT_SIZE * 4 },
        (_, i) => 0.2 * Math.sin((2 * Math.PI * frequency * i) / rate),
    )
    const at48k = strongestBand(sample([input], FFT_SIZE * 2, rate))
    const at44k = strongestBand(sample([tone(frequency)]))
    assert.ok(Math.abs(at48k - at44k) <= 1)
})

test('low sample rates limit the frequency display to Nyquist', () => {
    const rate = 8000
    const frequency = 2000
    const input = Float32Array.from(
        { length: FFT_SIZE * 4 },
        (_, i) => 0.2 * Math.sin((2 * Math.PI * frequency * i) / rate),
    )
    const peak = strongestBand(sample([input], FFT_SIZE * 2, rate))
    const expected =
        (Math.log(frequency / 50) / Math.log(rate / 2 / 50)) * (FFT_BINS - FFT_ONSET_BINS - 1)
    assert.ok(Math.abs(peak - expected) <= 2)
})

test('an isolated impulse is centered on its time without a trailing smoothing history', () => {
    const input = new Float32Array(FFT_SIZE * 4)
    const center = FFT_SIZE * 2
    input[center] = 1
    const peak = sample([input], center)
    assert.ok(energy(peak) > 0)
    assert.ok(energy(peak) > energy(sample([input], center - FFT_SIZE / 4)))
    assert.ok(energy(peak) > energy(sample([input], center + FFT_SIZE / 4)))
    assert.deepEqual(sample([input], center - FFT_SIZE), new Uint8Array(FFT_BINS))
    assert.deepEqual(sample([input], center + FFT_SIZE), new Uint8Array(FFT_BINS))

    const sampler = createSpectrumSampler([input], sampleRate)
    const output = new Uint8Array(FFT_BINS)
    sampler(center, output)
    assert.deepEqual(output, peak)
    sampler(center + FFT_SIZE, output)
    assert.deepEqual(output, new Uint8Array(FFT_BINS))
})

test('the amplitude strip preserves a narrow attack while frequency bands span the FFT window', () => {
    const input = new Float32Array(FFT_SIZE * 4)
    const center = FFT_SIZE * 2
    input[center] = 1
    const attack = sample([input], center)
    assert.ok(attack.subarray(0, FFT_ONSET_BINS).some((value) => value > 0))
    const nearby = sample([input], center + Math.round(sampleRate * 0.005))
    assert.deepEqual(nearby.subarray(0, FFT_ONSET_BINS), new Uint8Array(FFT_ONSET_BINS))
    assert.ok(energy(nearby) > 0)
})

test('a transient between the old disjoint 64-sample windows remains visible', () => {
    const input = new Float32Array(FFT_SIZE * 2)
    input[220] = 1
    // At 100 rows/second, old windows ending at frames 0 and 441 missed frame 220.
    assert.ok(energy(sample([input], 441)) > 0)
})

test('zero padding preserves transients at both ends of the audio', () => {
    const input = new Float32Array(FFT_SIZE * 2)
    input[0] = 1
    input[input.length - 1] = 1
    assert.ok(energy(sample([input], 0)) > 0)
    assert.ok(energy(sample([input], input.length - 1)) > 0)
})

test('opposite stereo phases retain the same spectral power as identical channels', () => {
    const input = tone((32 * sampleRate) / FFT_SIZE)
    const opposite = input.map((value) => -value)
    assert.deepEqual(sample([input, input]), sample([input]))
    assert.deepEqual(sample([input, opposite]), sample([input, input]))

    const leftOnly = sample([input, new Float32Array(input.length)])
    assert.ok(energy(leftOnly) > 0)
    assert.equal(strongestBand(leftOnly), strongestBand(sample([input])))
    assert.ok(energy(leftOnly) < energy(sample([input, input])))
})

// Independent scalar DFT: each real channel is transformed separately without
// complex packing, bit reversal, butterflies, or precomputed trigonometry.
const directMeanPower = (
    channels: readonly Float32Array[],
    center: number,
    bin: number,
    fftSize: number,
) => {
    let total = 0
    for (const samples of channels) {
        let real = 0
        let imaginary = 0
        for (let i = 0; i < fftSize; i++) {
            const value =
                (samples[Math.round(center) - fftSize / 2 + i] ?? 0) *
                (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / fftSize))
            const angle = (2 * Math.PI * bin * i) / fftSize
            real += value * Math.cos(angle)
            imaginary -= value * Math.sin(angle)
        }
        total += real * real + imaginary * imaginary
    }
    return total / channels.length
}

const directBandPower = (
    channels: readonly Float32Array[],
    center: number,
    low: number,
    high: number,
    frequency: number,
    fftSize: number,
) => {
    const resolution = sampleRate / fftSize
    let power = 0
    if (high - low < resolution) {
        const position = frequency / resolution
        const first = Math.max(0, Math.min(fftSize / 2 - 1, Math.floor(position)))
        const fraction = Math.max(0, Math.min(1, position - first))
        power =
            directMeanPower(channels, center, first, fftSize) * (1 - fraction) +
            directMeanPower(channels, center, first + 1, fftSize) * fraction
    } else {
        for (let bin = 0; bin <= fftSize / 2; bin++) {
            const overlap =
                Math.min(high, (bin + 0.5) * resolution) - Math.max(low, (bin - 0.5) * resolution)
            if (overlap > 0) {
                power += (directMeanPower(channels, center, bin, fftSize) * overlap) / (high - low)
            }
        }
    }
    return power
}

const directBandByte = (channels: readonly Float32Array[], center: number, band: number) => {
    const interval = Math.log(16000 / 50) / (FFT_BINS - FFT_ONSET_BINS - 1)
    const frequency = 50 * Math.exp(interval * band)
    const low = frequency * Math.exp(-interval / 2)
    const high = frequency * Math.exp(interval / 2)
    const lowNorm = (4 / FFT_SIZE) ** 2
    const highNorm = lowNorm * (FFT_SIZE / FFT_TREBLE_SIZE) * 0.5
    const trebleOffset = (sampleRate / FFT_ROWS_PER_SECOND) * 0.25

    let highWeight = 0
    if (frequency >= FFT_CROSSOVER_HIGH_HZ) highWeight = 1
    else if (frequency > FFT_CROSSOVER_LOW_HZ) {
        const u =
            Math.log(frequency / FFT_CROSSOVER_LOW_HZ) /
            Math.log(FFT_CROSSOVER_HIGH_HZ / FFT_CROSSOVER_LOW_HZ)
        highWeight = 0.5 - 0.5 * Math.cos(Math.PI * u)
    }

    const pLow = directBandPower(channels, center, low, high, frequency, FFT_SIZE) * lowNorm
    const pHigh =
        highWeight > 0
            ? (directBandPower(
                  channels,
                  center - trebleOffset,
                  low,
                  high,
                  frequency,
                  FFT_TREBLE_SIZE,
              ) +
                  directBandPower(
                      channels,
                      center + trebleOffset,
                      low,
                      high,
                      frequency,
                      FFT_TREBLE_SIZE,
                  )) *
              highNorm
            : 0
    const power = (1 - highWeight) * pLow + highWeight * pHigh
    return Math.floor(Math.max(0, Math.min(255, ((10 * Math.log10(power) + 72) / 60) * 255)))
}

test('packed channel transforms match an independent DFT for different stereo and odd channel inputs', () => {
    const signals = [
        (i: number) =>
            0.018 * Math.sin(0.0187 * i + 0.3) +
            0.025 * Math.cos(0.1489 * i - 0.2) +
            0.011 * Math.sin(0.799 * i + 0.7),
        (i: number) =>
            0.028 * Math.cos(0.0203 * i - 0.9) -
            0.009 * Math.sin(0.1581 * i + 0.3) +
            0.02 * Math.cos(0.781 * i - 0.6),
        (i: number) =>
            0.02 * Math.sin(0.0162 * i + 0.6) +
            0.012 * Math.cos(0.1402 * i + 0.8) +
            0.017 * Math.sin(0.761 * i + 0.1),
    ].map((signal) => Float32Array.from({ length: FFT_SIZE * 4 }, (_, i) => signal(i)))

    for (const count of [2, 3]) {
        const channels = signals.slice(0, count)
        for (const center of [FFT_SIZE * 1.25 + 0.25, FFT_SIZE * 2.75]) {
            const output = sample(channels, center)
            for (const band of [20, 65, 100]) {
                const expected = directBandByte(channels, center, band)
                assert.ok(expected > 0 && expected < 255, 'oracle must exercise unclipped power')
                assert.ok(
                    Math.abs(output[FFT_ONSET_BINS + band]! - expected) <= 1,
                    `${count} channels, center ${center}, band ${band}: expected ${expected}, received ${output[FFT_ONSET_BINS + band]}`,
                )
            }
        }
    }
})

test('frames are independent of traversal order and overwrite reused output bytes', () => {
    const input = tone((17 * sampleRate) / FFT_SIZE)
    input.fill(0, FFT_SIZE * 2)
    const sampler = createSpectrumSampler([input], sampleRate)
    const output = new Uint8Array(FFT_BINS)
    for (const frame of [FFT_SIZE, FFT_SIZE * 3, 0, FFT_SIZE * 2, FFT_SIZE, FFT_SIZE]) {
        output.fill(255)
        sampler(frame, output)
        assert.deepEqual(output, sample([input], frame), `frame ${frame}`)
    }
})

test('fractional sample positions retain the spectrum between decoded audio frames', () => {
    const input = tone((23 * sampleRate) / FFT_SIZE)
    const integerFrame = sample([input], FFT_SIZE * 2)
    const fractionalFrame = sample([input], FFT_SIZE * 2 + 0.25)
    assert.ok(energy(fractionalFrame) > 0)
    assert.equal(strongestBand(fractionalFrame), strongestBand(integerFrame))
})

test('nonfinite audio samples cannot poison neighboring valid samples', () => {
    const input = tone((19 * sampleRate) / FFT_SIZE)
    const sanitized = input.slice()
    for (const [offset, value] of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
    ].entries()) {
        input[FFT_SIZE * 2 + offset] = value
        sanitized[FFT_SIZE * 2 + offset] = 0
    }
    assert.deepEqual(sample([input]), sample([sanitized]))
    assert.ok(energy(sample([input])) > 0)
})

test('the FFT contrast table follows 0.25 b + 0.20 b^3 and never dims a level below 0.25 b', () => {
    const step = FFT_OPACITY / 255
    for (let i = 0; i < 256; i++) {
        const b = i / 255
        const drawn = (FFT_CONTRAST[i]! / 255) * FFT_OPACITY
        const curve = 0.25 * b + 0.2 * b ** 3
        assert.ok(drawn >= 0.25 * b - 1e-12, `level ${i} is at least as visible as before`)
        assert.ok(drawn >= curve - 1e-12 && drawn < curve + step, `level ${i} follows the curve`)
        if (i) assert.ok(FFT_CONTRAST[i]! >= FFT_CONTRAST[i - 1]!, `level ${i} is monotonic`)
    }
    assert.equal(FFT_CONTRAST[0], 0, 'silence stays transparent')
    assert.equal(FFT_CONTRAST[255], 255, 'full scale draws at the full FFT opacity')
})

test('FFT tiles store raw dB bytes and attach FFT_CONTRAST for main-chart rasterization', async () => {
    // A tone rising from silence to full scale covers quiet and loud levels.
    // An odd rate catches half-frame rounding at the end of a partial block.
    const sampleRate = 44_101
    const length = Math.round(sampleRate * 1.5)
    const left = Float32Array.from(
        { length },
        (_, i) => (i / length) ** 2 * Math.sin((2 * Math.PI * 1000 * i) / sampleRate),
    )
    const right = Float32Array.from({ length }, (_, i) => 0.5 * (left[i] ?? 0))
    left[length - 1] = 1
    const channels = [left, right]
    const buffer = {
        length,
        sampleRate,
        duration: length / sampleRate,
        numberOfChannels: channels.length,
        copyFromChannel: (out: Float32Array, channel: number, start: number) =>
            out.set(channels[channel]!.subarray(start, start + out.length)),
    } as unknown as AudioBuffer
    const waveform = (await createWaveform(buffer, 'fft'))!
    try {
        assert.equal(waveform.opacity, FFT_OPACITY)
        const tile = getWaveformTilePixels(waveform.images[0]!)!
        assert.equal(tile.contrast, FFT_CONTRAST)
        const sampler = createSpectrumSampler(channels, sampleRate)
        const spectrum = new Uint8Array(FFT_BINS)
        let contrastChanged = 0
        const rows = Math.ceil((length * FFT_ROWS_PER_SECOND) / sampleRate)
        for (let y = 0; y < rows; y++) {
            sampler(((y + 0.5) * sampleRate) / FFT_ROWS_PER_SECOND, spectrum)
            const stored = tile.alpha.subarray(
                (tile.height - 1 - y) * FFT_BINS,
                (tile.height - y) * FFT_BINS,
            )
            assert.deepEqual(stored, spectrum, `row ${y}`)
            for (let x = 0; x < FFT_BINS; x++) {
                if (FFT_CONTRAST[spectrum[x]!] !== spectrum[x]) contrastChanged++
            }
        }
        assert.ok(contrastChanged > 1000, 'contrast LUT meaningfully maps stored raw bytes')
    } finally {
        cleanupWaveform()
    }
})

const byteToLinearPower = (byte: number) => 10 ** (((byte / 255) * 60 - 72) / 10)

const bandIndexForHz = (hz: number, rate: number) => {
    const maximum = Math.min(16000, rate / 2)
    const minimum = Math.min(50, maximum)
    return Math.round(
        (Math.log(hz / minimum) / Math.log(maximum / minimum)) * (FFT_FREQUENCY_BINS - 1),
    )
}

test('2-band scalogram aligns clicks with 0 ms skew and keeps treble FWHM under 6 ms', () => {
    for (const rate of [44_100, 48_000]) {
        const rowStep = rate / FFT_ROWS_PER_SECOND
        const targetRow = 40
        const clickSample = Math.round((targetRow + 0.5) * rowStep)
        const input = new Float32Array(rate)
        input[clickSample] = 1

        const sampler = createSpectrumSampler([input], rate)
        const lowBand = bandIndexForHz(800, rate)
        const trebleBand = bandIndexForHz(9000, rate)

        let peakLowRow = -1
        let peakLowVal = -1
        let peakTrebleRow = -1
        let peakTrebleVal = -1
        const treblePowers: number[] = []
        const startRow = targetRow - 10
        const endRow = targetRow + 10
        const row = new Uint8Array(FFT_BINS)

        for (let r = startRow; r <= endRow; r++) {
            sampler((r + 0.5) * rowStep, row)
            const lv = row[FFT_ONSET_BINS + lowBand]!
            const tv = row[FFT_ONSET_BINS + trebleBand]!
            if (lv > peakLowVal) {
                peakLowVal = lv
                peakLowRow = r
            }
            if (tv > peakTrebleVal) {
                peakTrebleVal = tv
                peakTrebleRow = r
            }
            treblePowers.push(byteToLinearPower(tv))
        }

        // Click peaks at the exact same row in both low/mid and treble bands (0.0 ms skew).
        assert.equal(peakLowRow, targetRow, `low band click peak at ${rate} Hz`)
        assert.equal(peakTrebleRow, targetRow, `treble band click peak at ${rate} Hz`)

        // Treble impulse FWHM stays crisp (< 6 ms: at most 1 row above half power).
        const halfPeak = byteToLinearPower(peakTrebleVal) * 0.5
        const aboveHalfRows = treblePowers.filter((p) => p >= halfPeak).length
        assert.ok(
            aboveHalfRows * (1000 / FFT_ROWS_PER_SECOND) <= 6,
            `treble FWHM at ${rate} Hz was ${aboveHalfRows * 5} ms`,
        )
    }
})

test('400 fps pair-averaged treble avoids inter-frame Hann click dropout across sub-row phases', () => {
    const rate = 48_000
    const rowStep = rate / FFT_ROWS_PER_SECOND
    const trebleBand = bandIndexForHz(8000, rate)
    const baseRow = 40
    const row = new Uint8Array(FFT_BINS)
    const peakDbs: number[] = []

    for (const phase of [0.0, 0.25, 0.5, 0.75]) {
        const input = new Float32Array(rate)
        input[Math.round((baseRow + phase) * rowStep)] = 1
        const sampler = createSpectrumSampler([input], rate)
        let bestByte = 0
        for (let r = baseRow - 2; r <= baseRow + 2; r++) {
            sampler((r + 0.5) * rowStep, row)
            bestByte = Math.max(bestByte, row[FFT_ONSET_BINS + trebleBand]!)
        }
        assert.ok(bestByte > 0, `phase ${phase} impulse must remain visible`)
        peakDbs.push((bestByte / 255) * 60 - 72)
    }

    const spreadDb = Math.max(...peakDbs) - Math.min(...peakDbs)
    assert.ok(
        spreadDb <= 6.5,
        `sub-row treble impulse spread ${spreadDb.toFixed(2)} dB must be <= 6.5 dB`,
    )
})

test('white-noise mean linear power stays within ±1 dB across the 3.5–5.0 kHz crossover', () => {
    const rate = 48_000
    const durationS = 10
    const length = rate * durationS
    const noise = new Float32Array(length)
    let seed = 0x12345678
    for (let i = 0; i < length; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0
        noise[i] = ((seed / 0xffffffff) * 2 - 1) * 0.25
    }

    const sampler = createSpectrumSampler([noise], rate)
    const rowStep = rate / FFT_ROWS_PER_SECOND
    const lowRefBand = bandIndexForHz(2500, rate)
    const midCrossBand = bandIndexForHz(4200, rate)
    const highRefBand = bandIndexForHz(7000, rate)
    const row = new Uint8Array(FFT_BINS)

    let sumLow = 0
    let sumMid = 0
    let sumHigh = 0
    let count = 0
    // Sample every 2nd row across the 10 s span (1,000 independent frames).
    for (let r = 10; r < durationS * FFT_ROWS_PER_SECOND - 10; r += 2) {
        sampler((r + 0.5) * rowStep, row)
        sumLow += byteToLinearPower(row[FFT_ONSET_BINS + lowRefBand]!)
        sumMid += byteToLinearPower(row[FFT_ONSET_BINS + midCrossBand]!)
        sumHigh += byteToLinearPower(row[FFT_ONSET_BINS + highRefBand]!)
        count++
    }

    const lowDb = 10 * Math.log10(sumLow / count)
    const midDb = 10 * Math.log10(sumMid / count)
    const highDb = 10 * Math.log10(sumHigh / count)
    assert.ok(
        Math.abs(highDb - lowDb) <= 1.0,
        `white-noise crossover step ${highDb - lowDb} dB exceeds ±1 dB`,
    )
    assert.ok(
        Math.abs(midDb - lowDb) <= 1.0,
        `white-noise mid-crossover ${midDb - lowDb} dB exceeds ±1 dB`,
    )
})

test('opposite stereo phases stay invariant in treble, low sample rates render cleanly, and tile parity holds', async () => {
    // Opposite-phase stereo invariance above 5 kHz.
    const trebleTone = tone(8000, 0.2, FFT_SIZE * 4)
    const opposite = trebleTone.map((v) => -v)
    assert.deepEqual(sample([trebleTone, opposite]), sample([trebleTone, trebleTone]))

    // 22.05 kHz (with treble) and 6 kHz (no treble above 3.5 kHz) both render cleanly.
    for (const rate of [22_050, 6_000]) {
        const buf = Float32Array.from(
            { length: FFT_SIZE * 4 },
            (_, i) => 0.2 * Math.sin((2 * Math.PI * 1500 * i) / rate),
        )
        const out = sample([buf], FFT_SIZE * 2, rate)
        assert.ok(energy(out) > 0, `rate ${rate} Hz renders cleanly`)
    }

    // Single prioritized tile matches full-song createWaveform byte-for-byte.
    const rate = 22_050
    const length = rate * 12 // 2 tiles (tile 0 and tile 1)
    const mono = Float32Array.from(
        { length },
        (_, i) =>
            0.2 * Math.sin((2 * Math.PI * 6000 * i) / rate) +
            0.2 * Math.sin((2 * Math.PI * 400 * i) / rate),
    )
    const bufferA = {
        length,
        sampleRate: rate,
        duration: 12,
        numberOfChannels: 1,
        copyFromChannel: (out: Float32Array, _: number, start: number) =>
            out.set(mono.subarray(start, start + out.length)),
    } as unknown as AudioBuffer
    const bufferB = { ...bufferA }

    const fullWaveform = (await createWaveform(bufferA, 'fft'))!
    const singleConsumer = acquireSpectrumTiles(bufferB, { priority: 'high' })
    try {
        singleConsumer.prioritize([1])
        const tile1Standalone = await singleConsumer.waitForTile(1)
        const tile1Full = getWaveformTilePixels(fullWaveform.images[1]!)!
        assert.deepEqual(tile1Standalone.alpha, tile1Full.alpha)
    } finally {
        singleConsumer.release()
        cleanupWaveform()
    }
})
