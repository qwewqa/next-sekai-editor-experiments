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

const buildBaseLevel = (
    channels: readonly Float32Array[],
    length: number,
): WaveformPyramidLevel => {
    const bucketCount = Math.ceil(length / PYRAMID_BASE_BUCKET)
    const min = new Float32Array(bucketCount)
    const max = new Float32Array(bucketCount)
    const rms = new Float32Array(bucketCount)
    if (bucketCount === 0 || channels.length === 0) {
        return { samplesPerBucket: PYRAMID_BASE_BUCKET, bucketCount, min, max, rms }
    }

    const chCount = channels.length
    const ch0 = channels[0]
    const ch1 = channels[1]
    const invCh = 1 / chCount

    for (let b = 0; b < bucketCount; b++) {
        const start = b * PYRAMID_BASE_BUCKET
        const end = Math.min(length, start + PYRAMID_BASE_BUCKET)
        let bMin = 1
        let bMax = -1
        let sumSq = 0
        let count = 0

        if (chCount === 1 && ch0) {
            for (let i = start; i < end; i++) {
                const raw = ch0[i] ?? 0
                const v = Number.isFinite(raw) ? raw : 0
                if (v < bMin) bMin = v
                if (v > bMax) bMax = v
                sumSq += v * v
                count++
            }
        } else if (chCount === 2 && ch0 && ch1) {
            for (let i = start; i < end; i++) {
                const a = ch0[i] ?? 0
                const c = ch1[i] ?? 0
                const v = 0.5 * ((Number.isFinite(a) ? a : 0) + (Number.isFinite(c) ? c : 0))
                if (v < bMin) bMin = v
                if (v > bMax) bMax = v
                sumSq += v * v
                count++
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
                count++
            }
        }

        if (count > 0) {
            min[b] = bMin
            max[b] = bMax
            rms[b] = Math.sqrt(sumSq / count)
        }
    }

    return { samplesPerBucket: PYRAMID_BASE_BUCKET, bucketCount, min, max, rms }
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

/**
 * Builds a multi-level 256-sample min/max/RMS waveform pyramid from `AudioBuffer.getChannelData`
 * without copying the samples, plus on-demand sample-exact PCM reads below 2 samples/px.
 */
export const createWaveformPyramid = (buffer: AudioBuffer): WaveformPyramid => {
    const sampleRate = buffer.sampleRate
    const length = buffer.length
    const durationS = sampleRate > 0 ? length / sampleRate : 0
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) =>
        buffer.getChannelData(i),
    )

    const levels: WaveformPyramidLevel[] = [buildBaseLevel(channels, length)]
    while (levels.length < MAX_LEVELS) {
        const prev = levels[levels.length - 1]
        if (!prev || prev.bucketCount <= 64) break
        levels.push(reduceLevel(prev))
    }

    const isSampleExactZoom = (pxPerSecond: number): boolean =>
        pxPerSecond > 0 && sampleRate > 0 && sampleRate / pxPerSecond < 2

    const sampleColumns = (startS: number, endS: number, columnCount: number): WaveformColumns => {
        const count = Math.max(0, Math.floor(columnCount))
        const outMin = new Float32Array(count)
        const outMax = new Float32Array(count)
        const outRms = new Float32Array(count)
        if (count === 0 || length === 0 || !(endS > startS) || sampleRate <= 0) {
            return { count, min: outMin, max: outMax, rms: outRms }
        }

        const spanSamples = (endS - startS) * sampleRate
        const samplesPerCol = spanSamples / count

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
        const startSample = startS * sampleRate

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
        if (length === 0 || channels.length === 0 || sampleRate <= 0 || !(endS > startS)) {
            return { startSample: 0, sampleRate, samples: new Float32Array(0) }
        }
        const first = Math.max(0, Math.floor(startS * sampleRate) - 1)
        const last = Math.min(length - 1, Math.ceil(endS * sampleRate) + 1)
        if (last < first) {
            return { startSample: first, sampleRate, samples: new Float32Array(0) }
        }
        const count = last - first + 1
        const out = new Float32Array(count)
        const chCount = channels.length
        const ch0 = channels[0]
        const ch1 = channels[1]

        if (chCount === 1 && ch0) {
            for (let i = 0; i < count; i++) {
                const v = ch0[first + i] ?? 0
                out[i] = Number.isFinite(v) ? v : 0
            }
        } else if (chCount === 2 && ch0 && ch1) {
            for (let i = 0; i < count; i++) {
                const a = ch0[first + i] ?? 0
                const b = ch1[first + i] ?? 0
                out[i] = 0.5 * ((Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0))
            }
        } else {
            const inv = 1 / chCount
            for (let i = 0; i < count; i++) {
                let acc = 0
                for (let ch = 0; ch < chCount; ch++) {
                    const s = channels[ch]?.[first + i] ?? 0
                    if (Number.isFinite(s)) acc += s
                }
                out[i] = acc * inv
            }
        }
        return { startSample: first, sampleRate, samples: out }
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
