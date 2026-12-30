import type { InferenceErrorCode, InferenceOutput, InferenceProgress } from '../types'

export type TestBackendMode = 'auto' | 'webgl2' | 'wasm'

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
