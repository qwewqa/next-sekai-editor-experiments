import type { ReaderV2Result } from '../../tempoDetect/types'
import type { TimingLoopRange } from '../../timingClicks'

export type { TimingLoopRange }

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
    /** IDs of automatic adjustments that Use or Fit can still replace in this draft. */
    readonly bridges?: ReadonlySet<string>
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
    /** Beat and downbeat logits at 50 fps, sanitized once for Fit. */
    readonly beat: Float64Array
    readonly bar: Float64Array
    /** Calibrated beat peak timestamps in audio seconds (latency-compensated). */
    readonly beatPeakTimes: Float64Array
    /** Calibrated beat peak probabilities in `(0, 1)`. */
    readonly beatPeakProbs: Float64Array
    /** Calibrated downbeat peak timestamps in audio seconds (latency-compensated). */
    readonly barPeakTimes: Float64Array
    /** Calibrated downbeat peak probabilities in `(0, 1)`. */
    readonly barPeakProbs: Float64Array
}

export type FitSectionSummary = {
    /** Each matched pair uses one click and one detected beat. */
    readonly matchedBeats: number
    readonly clickCount: number
    readonly peakCount: number
    /** Median absolute timing residual in milliseconds, or `null` if there were no matches. */
    readonly medianErrorMs: number | null
    readonly downbeatMismatch: boolean
}

export type FitPreview = FitSectionSummary & {
    readonly sectionIndex: number
    readonly previewDraft: TimingDraft
    readonly fittedBpm: number
}

export type FitResult =
    | (FitPreview & { readonly ok: true })
    | { readonly ok: false; readonly reason: TimingEditFailureReason | 'noPeaks' | 'offBeat' }

export type TimingSuggestion = {
    readonly id: string
    readonly timeS: number
    readonly bpm: number
    readonly meter: number
    readonly meterChanged: boolean
    /** Set when this suggestion updates an existing section instead of inserting a new one. */
    readonly updatesSectionIndex?: number
}

export type ActiveFitPreview = FitPreview & {
    readonly kind: 'fit'
    readonly adjusted?: boolean
}

export type SuggestionPreview = {
    readonly kind: 'suggestion'
    readonly suggestion: TimingSuggestion
    readonly previewDraft: TimingDraft
    readonly sectionIndex: number
}
export type TimingPreview = ActiveFitPreview | SuggestionPreview

export type SnapDivision = 1 | 2 | 3 | 4 | 6 | 8

export const SNAP_DIVISIONS: readonly SnapDivision[] = [1, 2, 3, 4, 6, 8]

export type SnapTarget = SnapDivision | 'detected'

export type SnapConfig = {
    readonly enabled: boolean
    readonly target: SnapTarget
}

export type TimingEditFailureReason =
    | 'previousSection'
    | 'nextSection'
    | 'bpmRange'
    | 'beatRange'
    | 'firstSection'
    | 'sameBeat'
    | 'alreadyBarStart'

export type TimingEditResult =
    | {
          readonly ok: true
          readonly draft: TimingDraft
          readonly selectedId: string
      }
    | {
          readonly ok: false
          readonly reason: TimingEditFailureReason
      }

export type TimingStatusKind =
    | 'fieldError'
    | 'analyzing'
    | 'analysisError'
    | 'tapping'
    | 'fitPreview'
    | 'suggestionPreview'
    | 'suggestions'
    | 'timingShift'
    | 'feedback'

export type TimingStatusState = {
    readonly kind: TimingStatusKind
    readonly message: string
    readonly actionLabel?: string
    readonly severity?: 'error' | 'warning'
    readonly progressPercent?: number
}

export type InspectorField = 'time' | 'beat' | 'bpm' | 'meter'

export type TimingLayoutForm = 'two' | 'one' | 'land' | 'short'

export type TimingPlayhead = {
    readonly timeS: number
    readonly beat: number
    readonly bar: number
    readonly onTick: boolean
}

export type TimingPlaybackSpeed = 0.5 | 0.75 | 1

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
    | { readonly kind: 'tick'; readonly timeS: number }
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

export type CanvasContextMenuRequest = {
    readonly clientX: number
    readonly clientY: number
    readonly touch: boolean
    readonly beside: 'left' | 'right'
    readonly target:
        | Extract<TimingHitTarget, { kind: 'flag' | 'suggestion' | 'playhead' }>
        | {
              kind: 'time' | 'barline'
              beat: number
              beatTimeS: number
              timeS: number
              snap: boolean
          }
}

export type TimingSelection =
    | { readonly kind: 'flag'; readonly anchorId: string }
    | { readonly kind: 'barline'; readonly sectionIndex: number; readonly beat: number }

export type TimingShift = {
    readonly notesOnly: boolean
    readonly affectedCount: number
    readonly minShiftMs: number
    readonly maxShiftMs: number
}
