import { copyChannelRange, pcmBlockFrames } from '../../../utils/pcm'

export const PYRAMID_BASE_BUCKET = 256
const LEVEL_FACTOR = 4
const MAX_LEVELS = 5

export type WaveformPyramidLevel = {
    readonly samplesPerBucket: number
    readonly bucketCount: number
    readonly min: Float32Array
    readonly max: Float32Array
    readonly rms: Float32Array
}

export type WaveformColumns = {
    readonly count: number
    readonly min: Float32Array
    readonly max: Float32Array
    readonly rms: Float32Array
}

export type SampleExactSlice = {
    readonly startSample: number
    readonly sampleRate: number
    readonly samples: Float32Array
}

export type WaveformPyramid = {
    readonly sampleRate: number
    readonly length: number
    readonly durationS: number
    readonly levels: readonly WaveformPyramidLevel[]
    /** True when zoomed deeper than 2 samples per CSS pixel (draw exact PCM polyline). */
    isSampleExactZoom(pxPerSecond: number): boolean
    /** Aggregates min/max/RMS into `columnCount` horizontal bins covering `[startS, endS]`. */
    sampleColumns(startS: number, endS: number, columnCount: number): WaveformColumns
    /** Reads visible mono samples directly from the live AudioBuffer without full-song cloning. */
    sampleExact(startS: number, endS: number): SampleExactSlice
}

const samplePcmColumns = (
    buffer: AudioBuffer,
    firstSample: number,
    samplesPerColumn: number,
    bucketCount: number,
    scratch: Float32Array<ArrayBuffer>[],
): WaveformColumns => {
    const min = new Float32Array(bucketCount)
    const max = new Float32Array(bucketCount)
    const rms = new Float32Array(bucketCount)
    const chCount = buffer.numberOfChannels
    const invCh = 1 / chCount
    // Round away sub-sample error at exact boundaries. Clip both ends to the audio.
    const boundary = (column: number) =>
        Math.min(
            buffer.length,
            Math.max(0, Math.ceil(firstSample + column * samplesPerColumn - 1e-6)),
        )

    // The base level spans the whole song. Reuse the same storage for each block.
    const block = Math.max(1, Math.floor(pcmBlockFrames(buffer) / samplesPerColumn))
    for (let from = 0; from < bucketCount; from += block) {
        const to = Math.min(bucketCount, from + block)
        const offset = boundary(from)
        const size = boundary(to) - offset
        if (!size) continue
        const channels = copyChannelRange(buffer, offset, size, scratch)
        const [ch0, ch1] = channels
        for (let b = from; b < to; b++) {
            const start = boundary(b) - offset
            const end = boundary(b + 1) - offset
            if (end === start) continue
            let bMin = Infinity
            let bMax = -Infinity
            let sumSq = 0

            if (chCount === 1 && ch0) {
                for (let i = start; i < end; i++) {
                    const raw = ch0[i] ?? 0
                    const v = Number.isFinite(raw) ? raw : 0
                    if (v < bMin) bMin = v
                    if (v > bMax) bMax = v
                    sumSq += v * v
                }
            } else if (chCount === 2 && ch0 && ch1) {
                for (let i = start; i < end; i++) {
                    const a = ch0[i] ?? 0
                    const c = ch1[i] ?? 0
                    const v = 0.5 * ((Number.isFinite(a) ? a : 0) + (Number.isFinite(c) ? c : 0))
                    if (v < bMin) bMin = v
                    if (v > bMax) bMax = v
                    sumSq += v * v
                }
            } else {
                for (let i = start; i < end; i++) {
                    let acc = 0
                    for (let ch = 0; ch < chCount; ch++) {
                        const s = channels[ch]?.[i] ?? 0
                        if (Number.isFinite(s)) acc += s
                    }
                    const v = acc * invCh
                    if (v < bMin) bMin = v
                    if (v > bMax) bMax = v
                    sumSq += v * v
                }
            }

            min[b] = bMin
            max[b] = bMax
            rms[b] = Math.sqrt(sumSq / (end - start))
        }
    }
    return { count: bucketCount, min, max, rms }
}

const reduceLevel = (prev: WaveformPyramidLevel): WaveformPyramidLevel => {
    const bucketCount = Math.ceil(prev.bucketCount / LEVEL_FACTOR)
    const min = new Float32Array(bucketCount)
    const max = new Float32Array(bucketCount)
    const rms = new Float32Array(bucketCount)

    for (let b = 0; b < bucketCount; b++) {
        const start = b * LEVEL_FACTOR
        const end = Math.min(prev.bucketCount, start + LEVEL_FACTOR)
        let bMin = Infinity
        let bMax = -Infinity
        let sumSq = 0
        let count = 0
        for (let i = start; i < end; i++) {
            const lo = prev.min[i] ?? 0
            const hi = prev.max[i] ?? 0
            const r = prev.rms[i] ?? 0
            if (lo < bMin) bMin = lo
            if (hi > bMax) bMax = hi
            sumSq += r * r
            count++
        }
        if (count > 0) {
            min[b] = bMin
            max[b] = bMax
            rms[b] = Math.sqrt(sumSq / count)
        }
    }

    return {
        samplesPerBucket: prev.samplesPerBucket * LEVEL_FACTOR,
        bucketCount,
        min,
        max,
        rms,
    }
}

/** Use the pyramid for wide views, then read individual samples as the user zooms in. */
export const createWaveformPyramid = (buffer: AudioBuffer): WaveformPyramid => {
    const sampleRate = buffer.sampleRate
    const length = buffer.length
    const durationS = sampleRate > 0 ? length / sampleRate : 0
    const bucketCount = Math.ceil(length / PYRAMID_BASE_BUCKET)
    const scratch: Float32Array<ArrayBuffer>[] = []
    const base = samplePcmColumns(buffer, 0, PYRAMID_BASE_BUCKET, bucketCount, scratch)
    const levels: WaveformPyramidLevel[] = [
        {
            samplesPerBucket: PYRAMID_BASE_BUCKET,
            bucketCount,
            min: base.min,
            max: base.max,
            rms: base.rms,
        },
    ]
    while (levels.length < MAX_LEVELS) {
        const prev = levels[levels.length - 1]
        if (!prev || prev.bucketCount <= 64) break
        levels.push(reduceLevel(prev))
    }

    const isSampleExactZoom = (pxPerSecond: number): boolean =>
        pxPerSecond > 0 && sampleRate > 0 && sampleRate / pxPerSecond < 2

    const sampleColumns = (startS: number, endS: number, columnCount: number): WaveformColumns => {
        const count = Math.max(0, Math.floor(columnCount))
        const startSample = startS * sampleRate
        const samplesPerCol = ((endS - startS) * sampleRate) / count
        // At high zoom a single base bucket can span dozens of pixels in the waveform or loupe.
        if (samplesPerCol > 0 && samplesPerCol < PYRAMID_BASE_BUCKET) {
            return samplePcmColumns(buffer, startSample, samplesPerCol, count, scratch)
        }
        const outMin = new Float32Array(count)
        const outMax = new Float32Array(count)
        const outRms = new Float32Array(count)
        if (count === 0 || length === 0 || !(endS > startS) || sampleRate <= 0) {
            return { count, min: outMin, max: outMax, rms: outRms }
        }

        // Pick coarsest mip level whose bucket width does not exceed the column width.
        let level = levels[0]
        if (!level) return { count, min: outMin, max: outMax, rms: outRms }
        for (let l = 1; l < levels.length; l++) {
            const candidate = levels[l]
            if (candidate && candidate.samplesPerBucket <= samplesPerCol) {
                level = candidate
            } else {
                break
            }
        }

        const step = level.samplesPerBucket
        const buckets = level.bucketCount
        const levelMin = level.min
        const levelMax = level.max
        const levelRms = level.rms
        for (let col = 0; col < count; col++) {
            const s0 = startSample + col * samplesPerCol
            const s1 = startSample + (col + 1) * samplesPerCol
            if (s1 <= 0 || s0 >= length) continue

            const b0 = Math.max(0, Math.floor(s0 / step))
            const b1 = Math.min(buckets - 1, Math.max(b0, Math.floor((s1 - 1e-6) / step)))
            let lo = Infinity
            let hi = -Infinity
            let sumSq = 0
            let cnt = 0
            for (let b = b0; b <= b1; b++) {
                const vLo = levelMin[b] ?? 0
                const vHi = levelMax[b] ?? 0
                const vRms = levelRms[b] ?? 0
                if (vLo < lo) lo = vLo
                if (vHi > hi) hi = vHi
                sumSq += vRms * vRms
                cnt++
            }
            if (cnt > 0) {
                outMin[col] = lo
                outMax[col] = hi
                outRms[col] = Math.sqrt(sumSq / cnt)
            }
        }

        return { count, min: outMin, max: outMax, rms: outRms }
    }

    const sampleExact = (startS: number, endS: number): SampleExactSlice => {
        if (length === 0 || buffer.numberOfChannels === 0 || sampleRate <= 0 || !(endS > startS)) {
            return { startSample: 0, sampleRate, samples: new Float32Array(0) }
        }
        const first = Math.max(0, Math.floor(startS * sampleRate) - 1)
        const last = Math.min(length - 1, Math.ceil(endS * sampleRate) + 1)
        if (last < first) {
            return { startSample: first, sampleRate, samples: new Float32Array(0) }
        }
        const count = last - first + 1
        const channels = copyChannelRange(buffer, first, count, scratch)
        const samples = new Float32Array(count)
        const scale = 1 / channels.length
        for (let i = 0; i < count; i++) {
            let sum = 0
            for (const channel of channels) {
                const v = channel[i] ?? 0
                if (Number.isFinite(v)) sum += v
            }
            samples[i] = sum * scale
        }
        return { startSample: first, sampleRate, samples }
    }

    return {
        sampleRate,
        length,
        durationS,
        levels,
        isSampleExactZoom,
        sampleColumns,
        sampleExact,
    }
}
