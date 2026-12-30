export type ReaderV2Join =
    | { readonly kind: 'exact_beats'; readonly beats: string; readonly half_beats: number }
    | { readonly kind: 'by_time'; readonly beats: number }

export type ReaderV2BarPhaseCandidate = {
    readonly offset_beats: number
    readonly first_bar_s: number | null
    readonly mean_logit: number
    readonly score: number
    readonly label: 'primary' | 'half_bar' | 'runner_up' | 'beat_shift'
}

export type ReaderV2TempoAlternative = {
    readonly bpm: number
    readonly relation: 'half' | 'double'
    readonly factor: 0.5 | 2.0
    readonly score: number
}

export type ReaderV2Section = {
    readonly start_s: number
    readonly end_s: number
    readonly bpm: number
    readonly beats_per_bar: string
    readonly bar_starts_s: readonly number[]
    readonly join_from_previous:
        | { readonly kind: 'exact_beats'; readonly beats: string }
        | { readonly kind: 'by_time'; readonly beats: number }
        | null
    readonly join_to_next: ReaderV2Join | null
    readonly bar_alt: number | null
    readonly bar_margin: number
    readonly change_kind: string | null
    readonly pickup_beats: number
    readonly first_bar_s: number | null
    readonly confidence: number
    readonly bar_confidence: number
    readonly bar_phase_candidates: readonly ReaderV2BarPhaseCandidate[]
    readonly tempo_alternatives: readonly ReaderV2TempoAlternative[]
}

export type ReaderV2ChangeCandidate = {
    readonly t_s: number
    readonly old_bpm: number
    readonly new_bpm: number
    readonly score: number
    readonly accepted: boolean
    readonly kind: string
    readonly window_s: readonly [number, number]
}

export type ReaderV2WeakRegion = {
    readonly start_s: number
    readonly end_s: number
    readonly reason: 'carried_grid' | 'quiet_passage' | 'low_beat_salience'
    readonly confidence: number
}

export type ReaderV2Warning = {
    readonly kind: string
    readonly start_s: number
    readonly end_s: number
    readonly reason: string
    readonly scope: string
}

export type ReaderV2Fallback = {
    readonly reason: 'low_coverage' | 'few_beats' | 'silent' | 'short_audio'
    readonly low_confidence: true
}

export type ReaderV2Result = {
    readonly schema: 'reader-v2/1'
    readonly reader: {
        readonly name: 'reader_v2'
        readonly version: string
        readonly code_sha256: string
        readonly model: string
        readonly calibration_sha256: string
        readonly mode: 'full' | 'no_tempo'
    }
    readonly refused: false
    readonly reason: null
    readonly fallback: ReaderV2Fallback | null
    readonly confidence: number
    readonly tempo_alternatives: readonly ReaderV2TempoAlternative[]
    readonly sections: readonly ReaderV2Section[]
    readonly beats: readonly number[]
    readonly downbeats: readonly number[]
    readonly warnings: readonly ReaderV2Warning[]
    readonly change_candidates: readonly ReaderV2ChangeCandidate[]
    readonly weak_regions: readonly ReaderV2WeakRegion[]
}

export type InferenceBackend = 'webgl2' | 'wasm'
export type InferencePhase = 'fetch' | 'decompress' | 'mel' | 'infer' | 'decode'
export type InferenceErrorCode =
    'offline' | 'fetchFailed' | 'corruptAsset' | 'aborted' | 'runtimeError'

export type InferenceProgress = {
    readonly phase: InferencePhase
    readonly backend?: InferenceBackend
    /** Known fraction in [0, 1], or undefined for indeterminate stages. */
    readonly fraction?: number
}

export type InferenceLogits = {
    /** 50 fps beat logits (length = frames). */
    readonly beat: Float32Array
    /** 50 fps bar (downbeat) logits (length = frames). */
    readonly bar: Float32Array
    /** Flat row-major 50 fps tempo logits (frames * 24). */
    readonly tempo: Float32Array
    readonly frames: number
}

export type InferenceOutput = {
    readonly result: ReaderV2Result
    readonly backend: InferenceBackend
    readonly elapsedMs: number
    readonly logits: Pick<InferenceLogits, 'beat' | 'bar'>
    /** Row-major 12.5 Hz tempo probabilities, 24 classes per row. */
    readonly tempoProbabilities: Float32Array
}

export class TempoDetectError extends Error {
    constructor(
        readonly code: InferenceErrorCode,
        message: string,
        options?: { cause?: unknown },
    ) {
        super(message, options)
        this.name = 'TempoDetectError'
    }
}

export type DetectTempoOptions = {
    readonly signal: AbortSignal
    readonly onProgress?: (progress: InferenceProgress) => void
}
