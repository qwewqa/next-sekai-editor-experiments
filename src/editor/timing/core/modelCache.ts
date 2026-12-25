import {
    DEFAULT_CALIBRATION,
    DEFAULT_FROZEN_BEAT_A,
    DEFAULT_FROZEN_BEAT_B,
    DEFAULT_FROZEN_BEAT_THRESHOLD,
    DEFAULT_FROZEN_LATENCY_S,
} from '../../../tempoDetect/reader/calibration'
import {
    findPeaks,
    HEAD_STRIDE,
    Platt,
    sanitizeInputs,
    TEMPO_CLASSES,
} from '../../../tempoDetect/reader/primitives'
import type { InferenceOutput } from '../../../tempoDetect/types'
import type { CachedTimingModel } from '../types'

const modelCache = new WeakMap<AudioBuffer, CachedTimingModel>()

const beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)

const ensureCoarseTempo125Hz = (
    tempo: Float32Array,
    frames: number,
    tempoFrames: number,
): { readonly tempo: Float32Array; readonly tempoFrames: number } => {
    const expectedCoarse = tempoFrames * TEMPO_CLASSES
    if (tempo.length === expectedCoarse) {
        return { tempo, tempoFrames }
    }
    const mCount = Math.floor(frames / HEAD_STRIDE)
    if (tempo.length === frames * TEMPO_CLASSES && mCount > 0) {
        const coarse = new Float32Array(mCount * TEMPO_CLASSES)
        const invStride = 1 / HEAD_STRIDE
        for (let m = 0; m < mCount; m++) {
            const dstBase = m * TEMPO_CLASSES
            for (let sub = 0; sub < HEAD_STRIDE; sub++) {
                const srcBase = (m * HEAD_STRIDE + sub) * TEMPO_CLASSES
                for (let c = 0; c < TEMPO_CLASSES; c++) {
                    coarse[dstBase + c] =
                        (coarse[dstBase + c] ?? 0) + (tempo[srcBase + c] ?? 0) * invStride
                }
            }
        }
        return { tempo: coarse, tempoFrames: mCount }
    }
    return { tempo: new Float32Array(0), tempoFrames: 0 }
}

/**
 * Builds a compact, immutable `CachedTimingModel` (50 fps beat/bar logits, 12.5 Hz tempo logits,
 * and pre-extracted calibrated beat/downbeat peaks) from an `InferenceOutput` with `logits`.
 */
export const buildCachedTimingModel = (output: InferenceOutput): CachedTimingModel | null => {
    const logits = output.logits
    if (!logits) return null

    const { beat: beatF64, bar: barF64 } = sanitizeInputs({
        beat: logits.beat,
        bar: logits.bar,
    })

    const beatPeaks = findPeaks(
        beatF64,
        beatCal,
        DEFAULT_FROZEN_BEAT_THRESHOLD,
        DEFAULT_FROZEN_LATENCY_S,
        'centroid',
    )
    const barPeaks = findPeaks(
        barF64,
        DEFAULT_CALIBRATION.barPlatt,
        0.5,
        DEFAULT_FROZEN_LATENCY_S,
        'parabola',
    )
    const coarse = ensureCoarseTempo125Hz(logits.tempo, logits.frames, logits.tempoFrames)

    return {
        result: output.result,
        backend: output.backend,
        elapsedMs: output.elapsedMs,
        beat: logits.beat,
        bar: logits.bar,
        tempo: coarse.tempo,
        frames: logits.frames,
        tempoFrames: coarse.tempoFrames,
        beatPeakTimes: beatPeaks.times,
        beatPeakProbs: beatPeaks.probs,
        barPeakTimes: barPeaks.times,
        barPeakProbs: barPeaks.probs,
    }
}

export const getCachedTimingModel = (
    buffer: AudioBuffer | undefined,
): CachedTimingModel | undefined => (buffer ? modelCache.get(buffer) : undefined)

export const hasCachedTimingModel = (buffer: AudioBuffer | undefined): boolean =>
    buffer ? modelCache.has(buffer) : false

export const setCachedTimingModel = (buffer: AudioBuffer, model: CachedTimingModel): void => {
    modelCache.set(buffer, model)
}

export const clearCachedTimingModel = (buffer: AudioBuffer | undefined): void => {
    if (buffer) modelCache.delete(buffer)
}
