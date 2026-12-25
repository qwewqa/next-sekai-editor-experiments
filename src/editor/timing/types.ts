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
    /** Updated draft for `'single'` / `'last'` when fit succeeded; omitted for `'interior'` check-only. */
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
          readonly kind: 'playhead'
          readonly timeS: number
      }

export type TimingSelection =
    | { readonly kind: 'flag'; readonly anchorId: string }
    | { readonly kind: 'barline'; readonly sectionIndex: number; readonly beat: number }

export type NoteShiftSummary = {
    readonly affectedCount: number
    readonly maxShiftMs: number
}
