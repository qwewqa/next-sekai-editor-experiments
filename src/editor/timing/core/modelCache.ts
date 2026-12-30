import {
    DEFAULT_CALIBRATION,
    DEFAULT_FROZEN_BEAT_A,
    DEFAULT_FROZEN_BEAT_B,
    DEFAULT_FROZEN_BEAT_THRESHOLD,
    DEFAULT_FROZEN_LATENCY_S,
} from '../../../tempoDetect/reader/calibration'
import { findPeaks, Platt, sanitizeInputs } from '../../../tempoDetect/reader/primitives'
import type { InferenceOutput } from '../../../tempoDetect/types'
import type { CachedTimingModel } from '../types'

const modelCache = new WeakMap<AudioBuffer, CachedTimingModel>()

const beatCal = new Platt(DEFAULT_FROZEN_BEAT_A, DEFAULT_FROZEN_BEAT_B)

export const modelProbabilities = (model: CachedTimingModel) => ({
    beat: beatCal.prob(model.beat),
    downbeat: DEFAULT_CALIBRATION.barPlatt.prob(model.bar),
    tempo: model.tempoProbabilities,
})

export const buildCachedTimingModel = (output: InferenceOutput): CachedTimingModel => {
    const logits = output.logits

    const { beat, bar } = sanitizeInputs({
        beat: logits.beat,
        bar: logits.bar,
    })

    const beatPeaks = findPeaks(
        beat,
        beatCal,
        DEFAULT_FROZEN_BEAT_THRESHOLD,
        DEFAULT_FROZEN_LATENCY_S,
        'centroid',
    )
    const barPeaks = findPeaks(
        bar,
        DEFAULT_CALIBRATION.barPlatt,
        0.5,
        DEFAULT_FROZEN_LATENCY_S,
        'parabola',
    )

    return {
        result: output.result,
        tempoProbabilities: output.tempoProbabilities,
        beat,
        bar,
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
