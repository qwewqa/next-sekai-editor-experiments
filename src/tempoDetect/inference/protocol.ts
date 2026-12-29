import type { InferenceErrorCode, InferenceOutput, InferenceProgress } from '../types'
import { STRIDE, TEMPO_CLASSES } from './windows'

export type TestBackendMode = 'auto' | 'webgl2' | 'wasm' | 'webgl2-fail'

export type ToDetectWorker = {
    readonly baseUrl: string
    readonly mono: Float32Array
    readonly sampleRate: number
    readonly backendMode: TestBackendMode
}

export type FromDetectWorker =
    | {
          readonly type: 'progress'
          readonly progress: InferenceProgress
      }
    | {
          readonly type: 'result'
          readonly output: InferenceOutput
      }
    | {
          readonly type: 'error'
          readonly code: InferenceErrorCode
          readonly message: string
      }

/** Downsamples flat 50 fps tempo logits (frames * 24) to 12.5 Hz coarse blocks (tempoFrames * 24). */
export function downsampleTempoTo125Hz(
    tempo50: Float32Array,
    tempoFrames: number,
): Float32Array<ArrayBuffer> {
    if (tempoFrames <= 0) return new Float32Array(0)
    const out = new Float32Array(tempoFrames * TEMPO_CLASSES)
    const invStride = 1 / STRIDE
    for (let m = 0; m < tempoFrames; m++) {
        const dstBase = m * TEMPO_CLASSES
        for (let sub = 0; sub < STRIDE; sub++) {
            const srcBase = (m * STRIDE + sub) * TEMPO_CLASSES
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                out[dstBase + c] = (out[dstBase + c] ?? 0) + (tempo50[srcBase + c] ?? 0)
            }
        }
        for (let c = 0; c < TEMPO_CLASSES; c++) {
            out[dstBase + c] = (out[dstBase + c] ?? 0) * invStride
        }
    }
    return out
}
