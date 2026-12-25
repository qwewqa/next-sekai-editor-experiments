import type { InferenceErrorCode, InferenceOutput, InferenceProgress } from '../types'

export type TestBackendMode = 'auto' | 'webgl2' | 'wasm' | 'webgl2-fail'

export type ToDetectWorker =
    | {
          readonly type: 'detect'
          readonly id: number
          readonly baseUrl: string
          readonly channels: readonly Float32Array[]
          readonly sampleRate: number
          readonly backendMode: TestBackendMode
          readonly includeLogits: boolean
      }
    | {
          readonly type: 'cancel'
          readonly id: number
      }
    | {
          readonly type: 'dispose'
      }

export type FromDetectWorker =
    | {
          readonly type: 'progress'
          readonly id: number
          readonly progress: InferenceProgress
      }
    | {
          readonly type: 'result'
          readonly id: number
          readonly output: InferenceOutput
      }
    | {
          readonly type: 'error'
          readonly id: number
          readonly code: InferenceErrorCode
          readonly message: string
      }
