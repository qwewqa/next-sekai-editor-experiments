import { maxBeat } from '../../../chart/limits'
import type { State } from '../../../state'
import type { TimingAnchor, TimingDraft, TimingHistorySnapshot } from '../types'
import {
    draftAudioSToBeat,
    findSectionIndexAtAudioS,
    getAnchorTimesS,
    hasNonBpmEntitiesAfterBeat,
    isTimingDraftEqual,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    normalizeOffset,
} from './math'

const BEAT_EPS = 1e-9
const DEFAULT_HISTORY_LIMIT = 100

let nextAnchorSeq = 1

export const createTimingAnchorId = (): string => `anchor-u${nextAnchorSeq++}`

const clamp = (value: number, min: number, max: number): number =>
    Math.min(max, Math.max(min, value))

const isNearInteger = (value: number): boolean => Math.abs(value - Math.round(value)) <= BEAT_EPS

export type TimeBounds = {
    readonly minTimeS: number
    readonly maxTimeS: number
}

/**
 * Exact BPM-derived valid audio-time bounds for dragging or nudging Flag `index > 0`
 * from a gesture-start snapshot `baseDraft`, keeping `t_{index - 1}` and (when interior)
 * `t_{index + 1}` fixed within `[1, 10000]` BPM. Always includes the gesture's starting `t_index`.
 */
export const getFlagDragTimeBounds = (baseDraft: TimingDraft, index: number): TimeBounds | null => {
    const anchors = baseDraft.anchors
    const cur = anchors[index]
    if (!cur || index <= 0) return null
    const prev = anchors[index - 1]
    if (!prev) return null

    const times = getAnchorTimesS(baseDraft)
    const tPrev = times[index - 1] ?? baseDraft.offset
    const tStart = times[index] ?? tPrev
    const dBeatPrev = cur.beat - prev.beat

    const minFromPrev = tPrev + (60 * dBeatPrev) / MAX_TIMING_BPM
    const maxFromPrev = tPrev + (60 * dBeatPrev) / MIN_TIMING_BPM

    let minTimeS = minFromPrev
    let maxTimeS = maxFromPrev

    const next = anchors[index + 1]
    const tNext = times[index + 1]
    if (next && tNext !== undefined) {
        const dBeatNext = next.beat - cur.beat
        const minFromNext = tNext - (60 * dBeatNext) / MIN_TIMING_BPM
        const maxFromNext = tNext - (60 * dBeatNext) / MAX_TIMING_BPM
        minTimeS = Math.max(minTimeS, minFromNext)
        maxTimeS = Math.min(maxTimeS, maxFromNext)
    }

    if (minTimeS > maxTimeS) {
        minTimeS = tStart
        maxTimeS = tStart
    } else {
        minTimeS = Math.min(minTimeS, tStart)
        maxTimeS = Math.max(maxTimeS, tStart)
    }

    return { minTimeS, maxTimeS }
}

/**
 * Moves Flag `index` to `targetTimeS` computed from a gesture-start snapshot `baseDraft`.
 * - Flag 0 shifts `offset` (moving all downstream flags together).
 * - Interior Flag `i` holds `t_{i-1}` and `t_{i+1}` fixed, re-solving `bpm_{i-1}` and `bpm_i`.
 * - Last Flag `i > 0` holds `t_{i-1}` fixed, re-solving `bpm_{i-1}` while its open tail moves.
 * Applies the exact BPM-derived time clamp after any caller snap.
 */
export const moveFlagToAudioS = (
    baseDraft: TimingDraft,
    index: number,
    targetTimeS: number,
): TimingDraft => {
    if (!Number.isFinite(targetTimeS)) return baseDraft
    const anchors = baseDraft.anchors
    const cur = anchors[index]
    if (!cur) return baseDraft

    if (index === 0) {
        return {
            offset: normalizeOffset(targetTimeS),
            anchors: baseDraft.anchors,
        }
    }

    const prev = anchors[index - 1]
    const bounds = getFlagDragTimeBounds(baseDraft, index)
    if (!prev || !bounds) return baseDraft

    const times = getAnchorTimesS(baseDraft)
    const tPrev = times[index - 1] ?? baseDraft.offset
    const clampedT = clamp(targetTimeS, bounds.minTimeS, bounds.maxTimeS)
    const dtPrev = clampedT - tPrev
    if (!(dtPrev > 0)) return baseDraft

    const prevBpm = clamp((60 * (cur.beat - prev.beat)) / dtPrev, MIN_TIMING_BPM, MAX_TIMING_BPM)
    const nextAnchors = anchors.slice()
    nextAnchors[index - 1] = { ...prev, bpm: prevBpm }

    const next = anchors[index + 1]
    const tNext = times[index + 1]
    if (next && tNext !== undefined) {
        const dtNext = tNext - clampedT
        if (!(dtNext > 0)) return baseDraft
        const curBpm = clamp((60 * (next.beat - cur.beat)) / dtNext, MIN_TIMING_BPM, MAX_TIMING_BPM)
        nextAnchors[index] = { ...cur, bpm: curBpm }
    }

    return {
        offset: baseDraft.offset,
        anchors: nextAnchors,
    }
}

/**
 * Directional millisecond nudge for ANY flag (never snaps).
 * Uses `moveFlagToAudioS` so Flag 0 shifts `offset` and Flag `i > 0` holds `t_{i+1}` fixed.
 */
export const nudgeFlagByMs = (
    baseDraft: TimingDraft,
    index: number,
    deltaMs: number,
): TimingDraft => {
    if (!Number.isFinite(deltaMs) || deltaMs === 0) return baseDraft
    if (index === 0) {
        const nextMs = Number((baseDraft.offset * 1000 + deltaMs).toPrecision(15))
        return {
            offset: normalizeOffset(Number((nextMs / 1000).toPrecision(15))),
            anchors: baseDraft.anchors,
        }
    }
    const times = getAnchorTimesS(baseDraft)
    const curTime = times[index]
    if (curTime === undefined) return baseDraft
    return moveFlagToAudioS(baseDraft, index, curTime + deltaMs / 1000)
}

/**
 * Exact BPM-derived valid audio-time bounds for warping an interior barline `beat`
 * inside `sectionIndex` from gesture-start snapshot `baseDraft`.
 */
export const getBarlineWarpTimeBounds = (
    baseDraft: TimingDraft,
    sectionIndex: number,
    beat: number,
): TimeBounds | null => {
    const anchors = baseDraft.anchors
    const sec = anchors[sectionIndex]
    if (!sec || !Number.isFinite(beat) || beat <= sec.beat + BEAT_EPS || beat > maxBeat) {
        return null
    }

    const next = anchors[sectionIndex + 1]
    if (next && beat >= next.beat - BEAT_EPS) return null

    const times = getAnchorTimesS(baseDraft)
    const tSec = times[sectionIndex] ?? baseDraft.offset
    const tBeatStart = tSec + ((beat - sec.beat) * 60) / sec.bpm

    const dBeatLeft = beat - sec.beat
    let minTimeS = tSec + (60 * dBeatLeft) / MAX_TIMING_BPM
    let maxTimeS = tSec + (60 * dBeatLeft) / MIN_TIMING_BPM

    const tNext = times[sectionIndex + 1]
    if (next && tNext !== undefined) {
        const dBeatRight = next.beat - beat
        const minFromRight = tNext - (60 * dBeatRight) / MIN_TIMING_BPM
        const maxFromRight = tNext - (60 * dBeatRight) / MAX_TIMING_BPM
        minTimeS = Math.max(minTimeS, minFromRight)
        maxTimeS = Math.min(maxTimeS, maxFromRight)
    }

    if (minTimeS > maxTimeS) {
        minTimeS = tBeatStart
        maxTimeS = tBeatStart
    } else {
        minTimeS = Math.min(minTimeS, tBeatStart)
        maxTimeS = Math.max(maxTimeS, tBeatStart)
    }

    return { minTimeS, maxTimeS }
}

export type BarlineWarpResult = {
    readonly draft: TimingDraft
    readonly insertedAnchorId?: string
}

/**
 * Warps a barline `beat` in `sectionIndex` to `targetTimeS` computed from gesture-start `baseDraft`.
 * - Last section: solves `bpm_last` directly without inserting a new flag.
 * - Earlier section: inserts a flag at `beat` solving left and right BPMs so `t_{sectionIndex + 1}` stays fixed.
 * Caller should enforce a pointer movement threshold before calling this so clicks never leave stray flags.
 */
export const warpBarlineToAudioS = (
    baseDraft: TimingDraft,
    sectionIndex: number,
    beat: number,
    targetTimeS: number,
    insertedAnchorId?: string,
): BarlineWarpResult => {
    if (!Number.isFinite(targetTimeS)) return { draft: baseDraft }
    const anchors = baseDraft.anchors
    const sec = anchors[sectionIndex]
    const bounds = getBarlineWarpTimeBounds(baseDraft, sectionIndex, beat)
    if (!sec || !bounds) return { draft: baseDraft }

    const times = getAnchorTimesS(baseDraft)
    const tSec = times[sectionIndex] ?? baseDraft.offset
    const clampedT = clamp(targetTimeS, bounds.minTimeS, bounds.maxTimeS)
    const dtLeft = clampedT - tSec
    if (!(dtLeft > 0)) return { draft: baseDraft }

    const leftBpm = clamp((60 * (beat - sec.beat)) / dtLeft, MIN_TIMING_BPM, MAX_TIMING_BPM)
    const next = anchors[sectionIndex + 1]
    const tNext = times[sectionIndex + 1]

    if (!next || tNext === undefined) {
        const nextAnchors = anchors.slice()
        nextAnchors[sectionIndex] = { ...sec, bpm: leftBpm }
        return {
            draft: {
                offset: baseDraft.offset,
                anchors: nextAnchors,
            },
        }
    }

    const dtRight = tNext - clampedT
    if (!(dtRight > 0)) return { draft: baseDraft }
    const rightBpm = clamp((60 * (next.beat - beat)) / dtRight, MIN_TIMING_BPM, MAX_TIMING_BPM)
    const newId = insertedAnchorId ?? createTimingAnchorId()
    const nextAnchors = anchors.slice()
    nextAnchors[sectionIndex] = { ...sec, bpm: leftBpm }
    nextAnchors.splice(sectionIndex + 1, 0, {
        id: newId,
        beat,
        bpm: rightBpm,
        meter: sec.meter,
    })

    return {
        draft: {
            offset: baseDraft.offset,
            anchors: nextAnchors,
        },
        insertedAnchorId: newId,
    }
}

export type SplitResult =
    | { readonly kind: 'inserted'; readonly anchorId: string; readonly draft: TimingDraft }
    | { readonly kind: 'existing'; readonly anchorId: string; readonly draft: TimingDraft }
    | { readonly kind: 'invalid' }

/**
 * Splits the enclosing section at the nearest whole beat to `audioS`.
 * If `audioS` snaps onto an existing flag's beat, returns `'existing'` with that flag's ID
 * instead of inserting a duplicate.
 */
export const splitAtAudioS = (draft: TimingDraft, audioS: number): SplitResult => {
    if (!Number.isFinite(audioS)) return { kind: 'invalid' }
    const rawBeat = draftAudioSToBeat(draft, audioS)
    const targetBeat = Math.round(rawBeat)
    if (targetBeat < 0 || targetBeat > maxBeat) return { kind: 'invalid' }

    const existing = draft.anchors.find((anchor) => Math.abs(anchor.beat - targetBeat) <= BEAT_EPS)
    if (existing) {
        return { kind: 'existing', anchorId: existing.id, draft }
    }

    const sectionIndex = findSectionIndexAtAudioS(draft, audioS)
    let insertAfter = sectionIndex
    while (insertAfter > 0 && (draft.anchors[insertAfter]?.beat ?? 0) >= targetBeat - BEAT_EPS) {
        insertAfter--
    }
    while (
        insertAfter + 1 < draft.anchors.length &&
        (draft.anchors[insertAfter + 1]?.beat ?? Number.POSITIVE_INFINITY) <= targetBeat + BEAT_EPS
    ) {
        insertAfter++
    }

    const prev = draft.anchors[insertAfter]
    if (!prev || targetBeat <= prev.beat + BEAT_EPS) return { kind: 'invalid' }
    const next = draft.anchors[insertAfter + 1]
    if (next && targetBeat >= next.beat - BEAT_EPS) return { kind: 'invalid' }

    const anchorId = createTimingAnchorId()
    const nextAnchors = draft.anchors.slice()
    nextAnchors.splice(insertAfter + 1, 0, {
        id: anchorId,
        beat: targetBeat,
        bpm: prev.bpm,
        meter: prev.meter,
    })

    return {
        kind: 'inserted',
        anchorId,
        draft: {
            offset: draft.offset,
            anchors: nextAnchors,
        },
    }
}

export const canSplitAtAudioS = (draft: TimingDraft, audioS: number): boolean =>
    splitAtAudioS(draft, audioS).kind !== 'invalid'

export const canDeleteFlag = (draft: TimingDraft, index: number): boolean => {
    if (index <= 0 || index >= draft.anchors.length) return false
    if (index === draft.anchors.length - 1) return true
    const prev = draft.anchors[index - 1]
    const next = draft.anchors[index + 1]
    if (!prev || !next) return false
    const times = getAnchorTimesS(draft)
    const tPrev = times[index - 1]
    const tNext = times[index + 1]
    if (tPrev === undefined || tNext === undefined || !(tNext > tPrev)) return false
    const bridgedBpm = (60 * (next.beat - prev.beat)) / (tNext - tPrev)
    return isValidTimingBpm(bridgedBpm)
}

/**
 * Deletes Flag `index > 0`. If interior, re-solves `bpm_{index - 1}` to keep `t_{index + 1}`
 * and all downstream flags fixed; if last, extends `bpm_{index - 1}` over the open tail.
 */
export const deleteFlag = (draft: TimingDraft, index: number): TimingDraft | null => {
    if (!canDeleteFlag(draft, index)) return null
    const anchors = draft.anchors
    const nextAnchors = anchors.slice()

    if (index < anchors.length - 1) {
        const prev = anchors[index - 1]
        const next = anchors[index + 1]
        const times = getAnchorTimesS(draft)
        const tPrev = times[index - 1]
        const tNext = times[index + 1]
        if (!prev || !next || tPrev === undefined || tNext === undefined) return null
        const bridgedBpm = (60 * (next.beat - prev.beat)) / (tNext - tPrev)
        if (!isValidTimingBpm(bridgedBpm)) return null
        nextAnchors[index - 1] = { ...prev, bpm: bridgedBpm }
    }

    nextAnchors.splice(index, 1)
    return {
        offset: draft.offset,
        anchors: nextAnchors,
    }
}

/** Sets typed BPM on Flag `index` (shifts downstream audio times). */
export const setFlagBpm = (draft: TimingDraft, index: number, bpm: number): TimingDraft | null => {
    const anchor = draft.anchors[index]
    if (!anchor || !isValidTimingBpm(bpm)) return null
    const nextAnchors = draft.anchors.slice()
    nextAnchors[index] = { ...anchor, bpm }
    return {
        offset: draft.offset,
        anchors: nextAnchors,
    }
}

/** Sets typed meter on Flag `index` (never changes any audio timestamp). */
export const setFlagMeter = (
    draft: TimingDraft,
    index: number,
    meter: number,
): TimingDraft | null => {
    const anchor = draft.anchors[index]
    if (!anchor || !isValidTimingMeter(meter)) return null
    const nextAnchors = draft.anchors.slice()
    nextAnchors[index] = { ...anchor, meter }
    return {
        offset: draft.offset,
        anchors: nextAnchors,
    }
}

/**
 * Shifts Flag 0's downbeat phase by `deltaBeats` (typically `-1`, `+1`, or `+2` beats).
 * Only enabled for single-flag charts (`anchors.length === 1`).
 */
export const shiftSingleFlagPhaseBeats = (
    draft: TimingDraft,
    deltaBeats: number,
): TimingDraft | null => {
    if (draft.anchors.length !== 1 || !Number.isFinite(deltaBeats) || deltaBeats === 0) return null
    const first = draft.anchors[0]
    if (!first) return null
    return {
        offset: normalizeOffset(draft.offset + (deltaBeats * 60) / first.bpm),
        anchors: draft.anchors,
    }
}

export type ScaleEligibility =
    | { readonly allowed: true }
    | {
          readonly allowed: false
          readonly reason: 'has_entities' | 'non_integer_beat' | 'beat_limit' | 'bpm_limit'
      }

export const checkScaleSectionEligibility = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): ScaleEligibility => {
    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur) return { allowed: false, reason: 'bpm_limit' }

    if (state && hasNonBpmEntitiesAfterBeat(state, cur.beat)) {
        return { allowed: false, reason: 'has_entities' }
    }

    const nextBpm = cur.bpm * factor
    if (!isValidTimingBpm(nextBpm)) return { allowed: false, reason: 'bpm_limit' }

    const next = anchors[index + 1]
    const deltaBeat = next ? (factor - 1) * (next.beat - cur.beat) : 0

    for (let i = 0; i < anchors.length; i++) {
        const anchor = anchors[i]
        if (!anchor) continue
        const candidateBeat = i > index ? anchor.beat + deltaBeat : anchor.beat
        if (!isNearInteger(candidateBeat)) {
            return { allowed: false, reason: 'non_integer_beat' }
        }
        const rounded = Math.round(candidateBeat)
        if (rounded < 0 || rounded > maxBeat) {
            return { allowed: false, reason: 'beat_limit' }
        }
    }

    return { allowed: true }
}

/**
 * Scales section `index` BPM by `0.5` or `2` while shifting downstream anchor beats
 * so downstream audio timestamps remain invariant.
 */
export const scaleSectionBpm = (
    draft: TimingDraft,
    index: number,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): TimingDraft | null => {
    const check = checkScaleSectionEligibility(draft, index, factor, state)
    if (!check.allowed) return null

    const anchors = draft.anchors
    const cur = anchors[index]
    if (!cur) return null
    const next = anchors[index + 1]
    const deltaBeat = next ? (factor - 1) * (next.beat - cur.beat) : 0

    const nextAnchors: TimingAnchor[] = anchors.map((anchor, i) => {
        const beat = Math.round(i > index ? anchor.beat + deltaBeat : anchor.beat)
        const bpm = i === index ? anchor.bpm * factor : anchor.bpm
        return { ...anchor, beat, bpm }
    })

    return {
        offset: draft.offset,
        anchors: nextAnchors,
    }
}

export const checkScaleWholeSongEligibility = (
    draft: TimingDraft,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): ScaleEligibility => {
    if (state && hasNonBpmEntitiesAfterBeat(state, 0)) {
        return { allowed: false, reason: 'has_entities' }
    }

    for (const anchor of draft.anchors) {
        if (!isValidTimingBpm(anchor.bpm * factor)) {
            return { allowed: false, reason: 'bpm_limit' }
        }
        const scaledBeat = anchor.beat * factor
        if (!isNearInteger(scaledBeat)) {
            return { allowed: false, reason: 'non_integer_beat' }
        }
        const rounded = Math.round(scaledBeat)
        if (rounded < 0 || rounded > maxBeat) {
            return { allowed: false, reason: 'beat_limit' }
        }
    }

    return { allowed: true }
}

/**
 * Scales every section's BPM and beat coordinates by `0.5` or `2`, keeping every
 * flag at its exact original audio timestamp.
 */
export const scaleWholeSongBpm = (
    draft: TimingDraft,
    factor: 0.5 | 2,
    state?: Pick<State, 'store'>,
): TimingDraft | null => {
    const check = checkScaleWholeSongEligibility(draft, factor, state)
    if (!check.allowed) return null

    const nextAnchors: TimingAnchor[] = draft.anchors.map((anchor) => ({
        ...anchor,
        beat: Math.round(anchor.beat * factor),
        bpm: anchor.bpm * factor,
    }))

    return {
        offset: draft.offset,
        anchors: nextAnchors,
    }
}

const resolveSelectionAfterTransition = (
    from: TimingHistorySnapshot,
    targetDraft: TimingDraft,
    preferredId: string,
): string => {
    if (targetDraft.anchors.some((a) => a.id === preferredId)) return preferredId
    const prevAnchor = from.draft.anchors.find((a) => a.id === from.selectedId)
    if (prevAnchor) {
        let best = targetDraft.anchors[0]
        for (const anchor of targetDraft.anchors) {
            if (anchor.beat <= prevAnchor.beat + BEAT_EPS) best = anchor
            else break
        }
        if (best) return best.id
    }
    return targetDraft.anchors[0]?.id ?? preferredId
}

export type TimingDraftHistory = {
    readonly current: () => TimingHistorySnapshot
    readonly canUndo: () => boolean
    readonly canRedo: () => boolean
    readonly commit: (draft: TimingDraft, selectedId?: string) => boolean
    readonly replaceTop: (draft: TimingDraft, selectedId?: string) => void
    readonly undo: () => TimingHistorySnapshot | null
    readonly redo: () => TimingHistorySnapshot | null
    readonly reset: (draft: TimingDraft, selectedId?: string) => void
    readonly size: () => number
}

/**
 * Draft-local immutable undo/redo stack (capped at `maxEntries`, default 100).
 * Supports gesture-start snapshots via `commit()` and single-step session collapsing via `replaceTop()`.
 */
export const createTimingDraftHistory = (
    initialDraft: TimingDraft,
    initialSelectedId = initialDraft.anchors[0]?.id ?? 'anchor-0',
    maxEntries = DEFAULT_HISTORY_LIMIT,
): TimingDraftHistory => {
    const cap = Math.max(2, Math.trunc(maxEntries))
    let entries: TimingHistorySnapshot[] = [{ draft: initialDraft, selectedId: initialSelectedId }]
    let cursor = 0

    const current = (): TimingHistorySnapshot => {
        const snap = entries[cursor]
        if (!snap) throw new Error('Timing history is empty')
        return snap
    }

    return {
        current,
        canUndo: () => cursor > 0,
        canRedo: () => cursor < entries.length - 1,
        commit(draft: TimingDraft, selectedId?: string): boolean {
            const cur = current()
            if (isTimingDraftEqual(draft, cur.draft)) return false
            const resolvedId = resolveSelectionAfterTransition(
                cur,
                draft,
                selectedId ?? cur.selectedId,
            )
            entries = entries.slice(0, cursor + 1)
            entries.push({ draft, selectedId: resolvedId })
            if (entries.length > cap) {
                entries.shift()
            }
            cursor = entries.length - 1
            return true
        },
        replaceTop(draft: TimingDraft, selectedId?: string): void {
            const cur = current()
            const resolvedId = resolveSelectionAfterTransition(
                cur,
                draft,
                selectedId ?? cur.selectedId,
            )
            entries[cursor] = { draft, selectedId: resolvedId }
        },
        undo(): TimingHistorySnapshot | null {
            if (cursor <= 0) return null
            const from = current()
            cursor--
            const target = current()
            const resolvedId = resolveSelectionAfterTransition(
                from,
                target.draft,
                target.selectedId,
            )
            const snap: TimingHistorySnapshot = { draft: target.draft, selectedId: resolvedId }
            entries[cursor] = snap
            return snap
        },
        redo(): TimingHistorySnapshot | null {
            if (cursor >= entries.length - 1) return null
            const from = current()
            cursor++
            const target = current()
            const resolvedId = resolveSelectionAfterTransition(
                from,
                target.draft,
                target.selectedId,
            )
            const snap: TimingHistorySnapshot = { draft: target.draft, selectedId: resolvedId }
            entries[cursor] = snap
            return snap
        },
        reset(draft: TimingDraft, selectedId?: string): void {
            const resolvedId =
                selectedId && draft.anchors.some((a) => a.id === selectedId)
                    ? selectedId
                    : (draft.anchors[0]?.id ?? 'anchor-0')
            entries = [{ draft, selectedId: resolvedId }]
            cursor = 0
        },
        size: () => entries.length,
    }
}
