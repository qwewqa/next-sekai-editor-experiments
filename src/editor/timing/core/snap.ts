import { searchSorted } from '../../../tempoDetect/reader/primitives'
import type { CachedTimingModel, SnapConfig, SnapDivision, SnapResult, TimingDraft } from '../types'
import { findSectionIndexAtAudioS, getAnchorTimesS } from './math'
import { snapTimeToOnset, type PcmAudioSource } from './onsetSnap'

export const SNAP_RADIUS_MOUSE_PX = 10
export const SNAP_RADIUS_TOUCH_PX = 16
export const SNAP_MAX_RADIUS_S = 0.05
export const SNAP_SOUND_GRID_SEP_MOUSE_PX = 8
export const SNAP_SOUND_GRID_SEP_TOUCH_PX = 12
export const SNAP_DETECTED_BEAT_ONSET_REFINE_S = 0.03
export const SUGGESTION_HALF_BEAT_TOL_S = 0.05

export const GRID_MIN_DIVISION_PX = 16
export const GRID_MIN_BEAT_PX = 8
export const GRID_MIN_BAR_PX = 10
const TIME_EPS = 1e-12

export type SnapPointerType = 'mouse' | 'touch' | 'pen'

export type SoundSnapModel = Pick<CachedTimingModel, 'beatPeakTimes' | 'barPeakTimes'>

export const computeSnapRadiusS = (pxPerSecond: number, pointerType: SnapPointerType): number => {
    const radiusPx = pointerType === 'mouse' ? SNAP_RADIUS_MOUSE_PX : SNAP_RADIUS_TOUCH_PX
    return pxPerSecond > 0 ? Math.min(radiusPx / pxPerSecond, SNAP_MAX_RADIUS_S) : SNAP_MAX_RADIUS_S
}

/**
 * Resolves the finest active beat grid step (in beats) at the current horizontal zoom,
 * honoring `division` when `beatPx / division >= GRID_MIN_DIVISION_PX`, then whole beats
 * (`>= GRID_MIN_BEAT_PX`), and finally strided barlines (`>= GRID_MIN_BAR_PX`).
 */
export const computeActiveGridStepBeats = (
    bpm: number,
    meter: number,
    division: SnapDivision,
    pxPerSecond: number,
): number => {
    const safeBpm = bpm > 0 ? bpm : 120
    const safeMeter = meter > 0 ? meter : 4
    const beatPx = pxPerSecond > 0 ? (60 / safeBpm) * pxPerSecond : 0
    const divStep = 1 / division
    if (beatPx * divStep >= GRID_MIN_DIVISION_PX) return divStep
    if (beatPx >= GRID_MIN_BEAT_PX) return 1
    const barPx = beatPx * safeMeter
    if (barPx >= GRID_MIN_BAR_PX) return safeMeter
    const stride = barPx > 0 ? Math.ceil(GRID_MIN_BAR_PX / barPx) : 1
    return stride * safeMeter
}

export type GridPoint = {
    readonly timeS: number
    readonly beat: number
    readonly stepBeats: number
}

/**
 * Finds the nearest grid point using `sectionIndex`'s BPM and meter (extended past section end).
 */
export const findNearestGridPoint = (
    draft: TimingDraft,
    sectionIndex: number,
    timeS: number,
    division: SnapDivision,
    pxPerSecond: number,
    anchorTimes: readonly number[] = getAnchorTimesS(draft),
): GridPoint => {
    const safeIdx = Math.max(0, Math.min(draft.anchors.length - 1, sectionIndex))
    const sec = draft.anchors[safeIdx]
    if (!sec || !(sec.bpm > 0)) {
        return { timeS, beat: 0, stepBeats: 1 }
    }
    const tSec = anchorTimes[safeIdx] ?? draft.offset
    const stepBeats = computeActiveGridStepBeats(sec.bpm, sec.meter, division, pxPerSecond)
    const rawOffsetBeats = ((timeS - tSec) * sec.bpm) / 60
    const snappedOffsetBeats = Math.round(rawOffsetBeats / stepBeats) * stepBeats
    const beat = Number((sec.beat + snappedOffsetBeats).toFixed(9))
    const gridTimeS = tSec + (snappedOffsetBeats * 60) / sec.bpm
    return { timeS: gridTimeS, beat, stepBeats }
}

export type SoundCandidate = {
    readonly timeS: number
    readonly kind: 'sound' | 'detectedBeat'
}

/**
 * Finds the nearest audio target within `radiusS` of `timeS`:
 * tries cached model beat peaks first (refined to a local PCM onset within 30 ms),
 * falling back to direct PCM onset detection, and strictly discarding results past `radiusS`.
 */
export const findNearestSoundS = (params: {
    readonly timeS: number
    readonly radiusS: number
    readonly buffer?: PcmAudioSource
    readonly model?: SoundSnapModel
}): SoundCandidate | null => {
    const { timeS, radiusS, buffer, model } = params
    if (!Number.isFinite(timeS) || !(radiusS > 0)) return null

    if (model && model.beatPeakTimes.length > 0) {
        const peaks = model.beatPeakTimes
        const idx = searchSorted(peaks, timeS)
        let bestPeakT: number | undefined
        let bestDist = Number.POSITIVE_INFINITY
        if (idx < peaks.length) {
            const t = peaks[idx]
            if (t !== undefined) {
                const d = Math.abs(t - timeS)
                if (d < bestDist) {
                    bestDist = d
                    bestPeakT = t
                }
            }
        }
        if (idx > 0) {
            const t = peaks[idx - 1]
            if (t !== undefined) {
                const d = Math.abs(t - timeS)
                if (d < bestDist) {
                    bestDist = d
                    bestPeakT = t
                }
            }
        }
        if (bestPeakT !== undefined && bestDist <= radiusS + TIME_EPS) {
            if (buffer) {
                const refined = snapTimeToOnset(buffer, bestPeakT, {
                    radiusS: SNAP_DETECTED_BEAT_ONSET_REFINE_S,
                })
                if (refined && Math.abs(refined.timeS - timeS) <= radiusS + TIME_EPS) {
                    return { timeS: refined.timeS, kind: 'detectedBeat' }
                }
            }
            return { timeS: bestPeakT, kind: 'detectedBeat' }
        }
    }

    if (buffer) {
        const onset = snapTimeToOnset(buffer, timeS, { radiusS })
        if (onset && Math.abs(onset.timeS - timeS) <= radiusS + TIME_EPS) {
            return { timeS: onset.timeS, kind: 'sound' }
        }
    }

    return null
}

/**
 * Snapping for time and BPM edits (section line drag, offset drag, barline drag, Align Bar, Set Offset):
 * snaps to the nearest sound target within the pixel/time radius, otherwise stays free.
 */
export const snapForTimeEdit = (params: {
    readonly timeS: number
    readonly config: SnapConfig
    readonly pxPerSecond: number
    readonly pointerType: SnapPointerType
    readonly bypass?: boolean
    readonly fixedRadiusS?: number
    readonly buffer?: PcmAudioSource
    readonly model?: SoundSnapModel
}): SnapResult => {
    const { timeS, config, pxPerSecond, pointerType, bypass, fixedRadiusS, buffer, model } = params
    if (!config.enabled || bypass) {
        return { timeS, kind: 'none', offBeat: false }
    }
    const radiusS = fixedRadiusS ?? computeSnapRadiusS(pxPerSecond, pointerType)
    const sound = findNearestSoundS({ timeS, radiusS, buffer, model })
    if (sound) {
        return { timeS: sound.timeS, kind: sound.kind, offBeat: false }
    }
    return { timeS, kind: 'none', offBeat: false }
}

/**
 * Screen-space snapping for beat edits (section label drag, Add Section):
 * a sound competes with the beat grid only when separated by at least 8 px (12 px on touch/pen)
 * from its nearest grid line; whichever target is closer to the pointer wins.
 */
export const snapForBeatEdit = (params: {
    readonly draft: TimingDraft
    readonly timeS: number
    readonly config: SnapConfig
    readonly pxPerSecond: number
    readonly pointerType: SnapPointerType
    /** Section whose grid defines the beat lines (for moving section `i > 0`, pass `i - 1`). */
    readonly gridSectionIndex?: number
    readonly bypass?: boolean
    readonly fixedRadiusS?: number
    readonly buffer?: PcmAudioSource
    readonly model?: SoundSnapModel
    readonly anchorTimes?: readonly number[]
}): SnapResult => {
    const {
        draft,
        timeS,
        config,
        pxPerSecond,
        pointerType,
        gridSectionIndex,
        bypass,
        fixedRadiusS,
        buffer,
        model,
    } = params
    const times = params.anchorTimes ?? getAnchorTimesS(draft)
    const secIdx = gridSectionIndex ?? findSectionIndexAtAudioS(draft, timeS)
    const sec = draft.anchors[secIdx]
    if (!sec || !(sec.bpm > 0)) {
        return { timeS, kind: 'none', offBeat: false }
    }
    const tSec = times[secIdx] ?? draft.offset

    if (!config.enabled || bypass) {
        const beat = sec.beat + ((timeS - tSec) * sec.bpm) / 60
        return { timeS, kind: 'none', beat, offBeat: true }
    }

    const radiusS = fixedRadiusS ?? computeSnapRadiusS(pxPerSecond, pointerType)
    const grid = findNearestGridPoint(draft, secIdx, timeS, config.division, pxPerSecond, times)
    const sound = findNearestSoundS({ timeS, radiusS, buffer, model })

    if (sound) {
        const gridNearSound = findNearestGridPoint(
            draft,
            secIdx,
            sound.timeS,
            config.division,
            pxPerSecond,
            times,
        )
        const sepPx = Math.abs(sound.timeS - gridNearSound.timeS) * pxPerSecond
        const minSepPx =
            pointerType === 'mouse' ? SNAP_SOUND_GRID_SEP_MOUSE_PX : SNAP_SOUND_GRID_SEP_TOUCH_PX
        if (
            sepPx >= minSepPx - 1e-9 &&
            Math.abs(sound.timeS - timeS) < Math.abs(grid.timeS - timeS)
        ) {
            const beatAtSound = sec.beat + ((sound.timeS - tSec) * sec.bpm) / 60
            return {
                timeS: sound.timeS,
                kind: sound.kind,
                beat: beatAtSound,
                offBeat: true,
            }
        }
    }

    return {
        timeS: grid.timeS,
        kind: 'grid',
        beat: grid.beat,
        offBeat: false,
    }
}

/**
 * Snapping for loop handles: snaps to the nearest drawn beat grid line when Snap is enabled.
 */
export const snapForLoopHandle = (params: {
    readonly draft: TimingDraft
    readonly timeS: number
    readonly config: SnapConfig
    readonly pxPerSecond: number
    readonly bypass?: boolean
    readonly anchorTimes?: readonly number[]
}): SnapResult => {
    const { draft, timeS, config, pxPerSecond, bypass } = params
    if (!config.enabled || bypass) {
        return { timeS, kind: 'none', offBeat: false }
    }
    const times = params.anchorTimes ?? getAnchorTimesS(draft)
    const secIdx = findSectionIndexAtAudioS(draft, timeS)
    const grid = findNearestGridPoint(draft, secIdx, timeS, config.division, pxPerSecond, times)
    return {
        timeS: grid.timeS,
        kind: 'grid',
        beat: grid.beat,
        offBeat: false,
    }
}

export type SuggestionBeatPlacement = {
    readonly beat: number
    readonly timeS: number
    readonly snappedToHalfBeat: boolean
}

/**
 * Computes beat placement for an accepted model suggestion: snaps to the nearest half-beat
 * relative to its enclosing section if within `tolS` (50 ms), otherwise keeps exact audio beat.
 */
export const snapSuggestionBeat = (
    draft: TimingDraft,
    targetTimeS: number,
    tolS = SUGGESTION_HALF_BEAT_TOL_S,
    anchorTimes: readonly number[] = getAnchorTimesS(draft),
): SuggestionBeatPlacement => {
    const secIdx = findSectionIndexAtAudioS(draft, targetTimeS)
    const sec = draft.anchors[secIdx]
    if (!sec || !(sec.bpm > 0)) {
        return { beat: 0, timeS: targetTimeS, snappedToHalfBeat: false }
    }
    const tSec = anchorTimes[secIdx] ?? draft.offset
    const period = 60 / sec.bpm
    const rawBeat = sec.beat + (targetTimeS - tSec) / period
    const hb = Math.round(((targetTimeS - tSec) / period) * 2)
    const snappedT = tSec + hb * 0.5 * period
    if (hb > 0 && Math.abs(snappedT - targetTimeS) <= tolS + TIME_EPS) {
        return {
            beat: sec.beat + hb * 0.5,
            timeS: snappedT,
            snappedToHalfBeat: true,
        }
    }
    return {
        beat: rawBeat,
        timeS: targetTimeS,
        snappedToHalfBeat: false,
    }
}
