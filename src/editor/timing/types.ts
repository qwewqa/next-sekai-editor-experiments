import type { InferenceBackend, ReaderV2Result } from '../../tempoDetect/types'

export type TimingAnchor = {
    readonly id: string
    /** Strictly increasing beat; `anchors[0].beat === 0`; `<= maxBeat`. */
    readonly beat: number
    /** Full IEEE 754 double, finite within `[1, 10000]`. */
    readonly bpm: number
    /** Finite within `(0, maxMeter]`. */
    readonly meter: number
}

export type TimingDraft = {
    /** BGM offset in seconds (full IEEE 754 double, normalized against `-0`). */
    readonly offset: number
    /** Non-empty anchor list sorted by strictly increasing beat with `anchors[0].beat === 0`. */
    readonly anchors: readonly TimingAnchor[]
}

export type TimingHistorySnapshot = {
    readonly draft: TimingDraft
    readonly selectedId: string
}

export type CachedTimingModel = {
    readonly result: ReaderV2Result
    readonly backend: InferenceBackend
    readonly elapsedMs: number
    /** 50 fps beat logits (`length === frames`). */
    readonly beat: Float32Array
    /** 50 fps bar (downbeat) logits (`length === frames`). */
    readonly bar: Float32Array
    /** 12.5 Hz coarse 24-bin octave-folded tempo logits (`length === tempoFrames * 24`). */
    readonly tempo: Float32Array
    readonly frames: number
    readonly tempoFrames: number
    /** Calibrated beat peak timestamps in audio seconds (latency-compensated). */
    readonly beatPeakTimes: Float64Array
    /** Calibrated beat peak probabilities in `(0, 1)`. */
    readonly beatPeakProbs: Float64Array
    /** Calibrated downbeat peak timestamps in audio seconds (latency-compensated). */
    readonly barPeakTimes: Float64Array
    /** Calibrated downbeat peak probabilities in `(0, 1)`. */
    readonly barPeakProbs: Float64Array
}

export type FitSectionKind = 'single' | 'last' | 'interior'

export type FitSectionSummary = {
    readonly kind: FitSectionKind
    readonly sectionIndex: number
    /** Updated draft when fit succeeded; omitted for check-only calls. */
    readonly updatedDraft?: TimingDraft
    /** Matched beat count used to compute residuals. */
    readonly matchedBeats: number
    /** Median absolute timing residual in milliseconds, or `null` when too few peaks matched. */
    readonly medianErrorMs: number | null
    /** Worst absolute timing residual in milliseconds. */
    readonly worstErrorMs: number | null
    /** Audio timestamp in seconds of the worst residual beat for "Jump to worst". */
    readonly worstErrorTimeS: number | null
    /** True when `worstErrorMs` exceeds the 50 fps click-track noise floor. */
    readonly showWorstError: boolean
}

export type FitPreview = {
    readonly kind: FitSectionKind
    readonly sectionIndex: number
    /** Candidate draft used to draw the dashed preview grid and applied on confirmation. */
    readonly previewDraft: TimingDraft
    readonly fittedBpm: number
    readonly fittedOffsetS?: number
    /** Start shift in milliseconds for section 1 offset changes, or 0 for later sections. */
    readonly startDeltaMs: number
    readonly matchedBeats: number
    readonly medianErrorMs: number | null
    readonly worstErrorMs: number | null
    readonly worstErrorTimeS: number | null
    readonly showWorstError: boolean
}

export type TimingSuggestionSource = 'section' | 'candidate'

export type TimingSuggestion = {
    readonly id: string
    readonly source: TimingSuggestionSource
    readonly timeS: number
    readonly bpm: number
    readonly meter: number
    readonly previousBpm?: number
    readonly confidence: number
    /** Set when this suggestion updates an existing section instead of inserting a new one. */
    readonly updatesSectionIndex?: number
}

export type SnapDivision = 1 | 2 | 3 | 4 | 6 | 8

export const SNAP_DIVISIONS: readonly SnapDivision[] = [1, 2, 3, 4, 6, 8]

export type SnapConfig = {
    readonly enabled: boolean
    readonly division: SnapDivision
}

export type SnapKind = 'none' | 'grid' | 'sound' | 'detectedBeat'

export type SnapResult = {
    readonly timeS: number
    readonly kind: SnapKind
    readonly beat?: number
    readonly offBeat: boolean
}

export type TimingRoundingMode = 'clean' | 'exact'

export type TimingEditFailureReason =
    'previousSection' | 'nextSection' | 'bpmRange' | 'beatRange' | 'firstSection' | 'sameBeat'

export type TimingLaterImpact = {
    readonly count: number
    readonly deltaS: number
    readonly deltaBeats: number
}

export type TimingEditResult =
    | {
          readonly ok: true
          readonly draft: TimingDraft
          readonly selectedId: string
          readonly later: TimingLaterImpact
      }
    | {
          readonly ok: false
          readonly reason: TimingEditFailureReason
      }

export type TimingStatusKind =
    | 'fieldError'
    | 'analyzing'
    | 'analysisError'
    | 'playbackError'
    | 'tapping'
    | 'fitPreview'
    | 'suggestions'
    | 'noteShift'
    | 'weakRegion'
    | 'hint'

export type TimingStatusState = {
    readonly kind: TimingStatusKind
    readonly message: string
    readonly actionLabel?: string
    readonly severity?: 'error' | 'warning'
    readonly progressPercent?: number
}

export type TimingLayoutForm = 'two' | 'one' | 'land' | 'short'

export type TimingPlaybackSpeed = 0.5 | 0.75 | 1

export type TimingLoopRange = {
    readonly startS: number
    readonly endS: number
}

export type TimingViewport = {
    /** Left edge of the visible timeline in audio seconds (may be `< 0` for pre-zero padding). */
    readonly startS: number
    /** Horizontal scale in CSS pixels per audio second. */
    readonly pxPerSecond: number
    /** Canvas CSS width in pixels. */
    readonly widthPx: number
    /** Canvas CSS height in pixels. */
    readonly heightPx: number
}

export type TimingHitTarget =
    | {
          readonly kind: 'flag'
          readonly anchorId: string
          readonly index: number
          readonly timeS: number
          readonly part?: 'label' | 'line'
      }
    | {
          readonly kind: 'barline'
          readonly sectionIndex: number
          readonly beat: number
          readonly timeS: number
      }
    | {
          readonly kind: 'candidate'
          readonly index: number
          readonly timeS: number
          readonly newBpm: number
      }
    | {
          readonly kind: 'suggestion'
          readonly suggestionId: string
          readonly timeS: number
          readonly bpm: number
      }
    | {
          readonly kind: 'loop-handle'
          readonly edge: 'start' | 'end'
          readonly timeS: number
      }
    | {
          readonly kind: 'playhead'
          readonly timeS: number
      }

export type TimingSelection =
    | { readonly kind: 'flag'; readonly anchorId: string }
    | { readonly kind: 'barline'; readonly sectionIndex: number; readonly beat: number }
    | {
          readonly kind: 'suggestion'
          readonly suggestionId: string
          readonly sectionIndex: number
          readonly beat: number
      }

export type NoteShiftSummary = {
    readonly affectedCount: number
    readonly maxShiftMs: number
}
