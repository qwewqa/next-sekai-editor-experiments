import { robustLine } from '../../../tempoDetect/reader/fit'
import { diffArray, roundHalfUp, sortedMedian } from '../../../tempoDetect/reader/primitives'
import { MAX_TIMING_BPM, MIN_TIMING_BPM } from './math'

export const MAX_TAP_SAMPLES = 24
export const TAP_RESET_GAP_S = 2.5
export const TAP_CLICK_RETURN_MIN_S = 0.6
export const TAP_CLICK_RETURN_MAX_S = 2.4
export const TAP_CLICK_RETURN_SINGLE_S = 1.5
export const TAP_CLICK_RETURN_INTERVAL_MULT = 2.5

const TAP_OUTLIER_TOL_BEATS = 0.25
const TAP_SNAP_STEPS: readonly number[] = [1, 0.5, 0.1]
const TAP_SNAP_TOL_S = 0.02

export type TapTimestamp = {
    /** Monotonic wall-clock time in seconds (e.g., `performance.now() / 1000`). */
    readonly wallTimeS: number
    /**
     * Monotonically unwrapped audio time in seconds while playing (advances by
     * `deltaWall * playbackRate` across loop wraps), or `null` when stopped.
     */
    readonly unwrappedAudioS: number | null
    /** Optional pre-tap BPM captured when a new session starts so Escape can restore it. */
    readonly originalBpm?: number
}

export type TapTempoEstimate = {
    /** Regression-fitted BPM clamped to `[1, 10000]`. */
    readonly bpm: number
    /** Clean snapped BPM hint (`1`, `0.5`, or `0.1` step) when consistent with tap residuals. */
    readonly snappedBpm: number
    /** Robust residual spread (`1.4826 * MAD`) in milliseconds. */
    readonly sigmaMs: number
    /** Total taps kept in the current session window. */
    readonly tapCount: number
    /** Number of inlier taps used by Huber IRLS regression. */
    readonly inlierCount: number
}

export type TapTempoResult = {
    readonly estimate: TapTempoEstimate | null
    /** True on the first tap of a new session (including after auto-reset). */
    readonly isNewSession: boolean
    /** Total taps recorded in the active session. */
    readonly tapCount: number
    /** Wall-clock delay in seconds before clicks fade back in after this tap. */
    readonly clickReturnDelayS: number
}

const clampBpm = (bpm: number): number => Math.min(MAX_TIMING_BPM, Math.max(MIN_TIMING_BPM, bpm))

/**
 * Computes the adaptive wall-clock delay before clicks return after tapping stops:
 * `clamp(2.5 * medianInterval, 0.6 s, 2.4 s)`, or `1.5 s` after a single tap.
 */
export const computeTapClickReturnDelayS = (wallIntervals: readonly number[]): number => {
    const pos: number[] = []
    for (const d of wallIntervals) {
        if (Number.isFinite(d) && d > 1e-4) pos.push(d)
    }
    if (pos.length === 0) return TAP_CLICK_RETURN_SINGLE_S
    const med = sortedMedian(Float64Array.from(pos))
    return Math.min(
        TAP_CLICK_RETURN_MAX_S,
        Math.max(TAP_CLICK_RETURN_MIN_S, TAP_CLICK_RETURN_INTERVAL_MULT * med),
    )
}

const snapTapBpmHint = (
    rawBpm: number,
    origin: number,
    ks: Int32Array,
    ts: Float64Array,
    period: number,
): number => {
    if (ks.length < 2) return Math.round(rawBpm * 10) / 10
    const kLo = ks[0] ?? 0
    const kHi = ks[ks.length - 1] ?? 0
    const tol = Math.min(0.15 * period, TAP_SNAP_TOL_S)
    for (const step of TAP_SNAP_STEPS) {
        const cand = Math.round(Math.round(rawBpm / step) * step * 100) / 100
        if (cand < MIN_TIMING_BPM || cand > MAX_TIMING_BPM) continue
        const q = 60 / cand
        let meanOrigin = 0
        for (let i = 0; i < ks.length; i++) {
            meanOrigin += (ts[i] ?? 0) - (ks[i] ?? 0) * q
        }
        meanOrigin /= ks.length
        const devLo = Math.abs(meanOrigin + kLo * q - (origin + kLo * period))
        const devHi = Math.abs(meanOrigin + kHi * q - (origin + kHi * period))
        if (Math.max(devLo, devHi) <= tol) return cand
    }
    return Math.round(rawBpm * 100) / 100
}

/**
 * Pure BPM-only Tap Tempo estimator over monotonic tap timestamps (seconds).
 * Uses median interval seeding + Huber IRLS (`robustLine`) so missed beats and
 * occasional mistaps are cleanly rejected without distorting tempo.
 */
export const computeTapTempoEstimate = (times: readonly number[]): TapTempoEstimate | null => {
    const n = times.length
    if (n < 2) return null

    const ts = Float64Array.from(times)
    const diffs = diffArray(ts)
    const posDiffs: number[] = []
    for (const d of diffs) {
        if (d > 1e-4) posDiffs.push(d)
    }
    if (posDiffs.length === 0) return null

    const p0 = sortedMedian(Float64Array.from(posDiffs))
    if (!(p0 > 0)) return null

    if (n < 4) {
        const bpm = clampBpm(60 / p0)
        const ksSmall = Int32Array.from({ length: n }, (_, i) => i)
        return {
            bpm,
            snappedBpm: snapTapBpmHint(bpm, ts[0] ?? 0, ksSmall, ts, p0),
            sigmaMs: 0,
            tapCount: n,
            inlierCount: n,
        }
    }

    const t0 = ts[0] ?? 0
    const keptKs: number[] = []
    const keptTs: number[] = []
    for (let i = 0; i < n; i++) {
        const ti = ts[i] ?? 0
        const k = roundHalfUp((ti - t0) / p0)
        const residualBeats = Math.abs((ti - t0) / p0 - k)
        if (residualBeats <= TAP_OUTLIER_TOL_BEATS) {
            keptKs.push(k)
            keptTs.push(ti)
        }
    }

    const distinctSpan =
        keptKs.length >= 2 ? (keptKs[keptKs.length - 1] ?? 0) - (keptKs[0] ?? 0) : 0
    if (keptKs.length < 2 || distinctSpan <= 0) {
        const bpm = clampBpm(60 / p0)
        return {
            bpm,
            snappedBpm: Math.round(bpm * 10) / 10,
            sigmaMs: 0,
            tapCount: n,
            inlierCount: keptKs.length,
        }
    }

    const ksArr = Int32Array.from(keptKs)
    const tsArr = Float64Array.from(keptTs)
    const [origin, period, sigma] = robustLine(ksArr, tsArr, [t0, p0])
    if (!(period > 0) || !Number.isFinite(period)) return null

    const bpm = clampBpm(60 / period)
    return {
        bpm,
        snappedBpm: snapTapBpmHint(bpm, origin, ksArr, tsArr, period),
        sigmaMs: Math.round(sigma * 1000 * 10) / 10,
        tapCount: n,
        inlierCount: keptKs.length,
    }
}

export type TapTempoSession = {
    readonly tap: (input: TapTimestamp) => TapTempoResult
    readonly reset: () => void
    /** Resets the session and returns the pre-tap BPM captured on the first tap, or `null`. */
    readonly cancel: () => number | null
    readonly originalBpm: () => number | null
    readonly clickReturnDelayS: () => number
    readonly isActive: () => boolean
    readonly count: () => number
}

/**
 * Stateful BPM-only Tap Tempo session.
 * - Uses `unwrappedAudioS` while playing (invariant to `0.5×`/`0.75×`/`1×` speed and loop wraps),
 *   falling back to `wallTimeS` when stopped.
 * - Automatically resets after a wall-clock pause `> 2.5 s` or a playing/stopped mode switch.
 * - Computes adaptive click-return delay from wall-clock intervals and stores the pre-tap BPM
 *   so Escape can cancel cleanly.
 */
export const createTapTempoSession = (
    maxSamples = MAX_TAP_SAMPLES,
    resetGapS = TAP_RESET_GAP_S,
): TapTempoSession => {
    const cap = Math.max(2, Math.trunc(maxSamples))
    let samples: number[] = []
    let wallSamples: number[] = []
    let lastWallS: number | null = null
    let lastMode: 'audio' | 'wall' | null = null
    let savedOriginalBpm: number | null = null

    const reset = (): void => {
        samples = []
        wallSamples = []
        lastWallS = null
        lastMode = null
        savedOriginalBpm = null
    }

    const currentClickReturnDelayS = (): number => {
        if (wallSamples.length < 2) return TAP_CLICK_RETURN_SINGLE_S
        const intervals: number[] = []
        for (let i = 1; i < wallSamples.length; i++) {
            intervals.push((wallSamples[i] ?? 0) - (wallSamples[i - 1] ?? 0))
        }
        return computeTapClickReturnDelayS(intervals)
    }

    return {
        tap(input: TapTimestamp): TapTempoResult {
            const { wallTimeS, unwrappedAudioS, originalBpm } = input
            if (!Number.isFinite(wallTimeS)) {
                return {
                    estimate: null,
                    isNewSession: false,
                    tapCount: samples.length,
                    clickReturnDelayS: currentClickReturnDelayS(),
                }
            }
            const sampleTime =
                unwrappedAudioS !== null && Number.isFinite(unwrappedAudioS)
                    ? unwrappedAudioS
                    : wallTimeS
            const mode: 'audio' | 'wall' =
                unwrappedAudioS !== null && Number.isFinite(unwrappedAudioS) ? 'audio' : 'wall'

            const timedOut = lastWallS !== null && wallTimeS - lastWallS > resetGapS
            const modeChanged = lastMode !== null && lastMode !== mode
            const nonMonotonic =
                samples.length > 0 && sampleTime <= (samples[samples.length - 1] ?? 0)

            let isNewSession = samples.length === 0
            if (timedOut || modeChanged || nonMonotonic) {
                samples = []
                wallSamples = []
                savedOriginalBpm = null
                isNewSession = true
            }

            if (isNewSession && originalBpm !== undefined && Number.isFinite(originalBpm)) {
                savedOriginalBpm = originalBpm
            }

            samples.push(sampleTime)
            wallSamples.push(wallTimeS)
            if (samples.length > cap) {
                samples.shift()
                wallSamples.shift()
            }
            lastWallS = wallTimeS
            lastMode = mode

            return {
                estimate: computeTapTempoEstimate(samples),
                isNewSession,
                tapCount: samples.length,
                clickReturnDelayS: currentClickReturnDelayS(),
            }
        },
        reset,
        cancel(): number | null {
            const restored = savedOriginalBpm
            reset()
            return restored
        },
        originalBpm: () => savedOriginalBpm,
        clickReturnDelayS: currentClickReturnDelayS,
        isActive: () => samples.length > 0,
        count: () => samples.length,
    }
}
