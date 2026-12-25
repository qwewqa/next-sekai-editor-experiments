import type { BpmObject } from '../chart/bpm'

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

export type TempoScale = 0.5 | 1 | 2

export type SectionUserEdit = {
    readonly index: number
    readonly bpm?: number
    readonly meter?: number
    /** Merges this section boundary into the previous section when index > 0. */
    readonly removed?: boolean
}

export type AcceptedChangeCandidate = {
    readonly t_s: number
    readonly new_bpm: number
    readonly meter?: number
}

export type TempoDetectAdjustments = {
    readonly tempoScale: TempoScale
    /** Bar phase shift in beats applied to the first section's downbeat (0 to meter - 1). */
    readonly barPhaseOffsetBeats: number
    /** Collapses all detected sections into one tempo from the dominant section. */
    readonly singleTempo: boolean
    readonly sectionEdits: readonly SectionUserEdit[]
    readonly acceptedCandidates: readonly AcceptedChangeCandidate[]
}

export type MappedTempoSection = {
    readonly startBeat: number
    readonly startTimeS: number
    readonly endTimeS: number
    readonly bpm: number
    readonly meter: number
    readonly changeKind: string | null
    readonly confidence: number
    readonly isByTimeJoin: boolean
}

export type PreviewBeat = {
    readonly timeS: number
    readonly isDownbeat: boolean
}

export type MappedTempoChart = {
    /** BGM offset in seconds: audio time equals chart time plus offset. */
    readonly offset: number
    /** Strict one-to-one list matching sections (`bpms.length === sections.length`). */
    readonly bpms: readonly (BpmObject & { readonly meter: number })[]
    readonly sections: readonly MappedTempoSection[]
    /** Beat audio timestamps aligned per integral segment to bpms and offset. */
    readonly previewBeats: readonly PreviewBeat[]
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
    /** Flat row-major 12.5 Hz coarse tempo logits (tempoFrames * 24) or 50 fps (frames * 24). */
    readonly tempo: Float32Array
    readonly frames: number
    readonly tempoFrames: number
}

export type InferenceOutput = {
    readonly result: ReaderV2Result
    readonly backend: InferenceBackend
    readonly elapsedMs: number
    /** Present when `includeLogits` is requested (for cached interactive fitting and parity tests). */
    readonly logits?: InferenceLogits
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
    /** Return compact model logits (50 fps beat/bar + 12.5 Hz tempo) alongside decoded sections. */
    readonly includeLogits?: boolean
}

export type TempoDetectClient = {
    detect(buffer: AudioBuffer, options: DetectTempoOptions): Promise<InferenceOutput>
    dispose(): void
}
