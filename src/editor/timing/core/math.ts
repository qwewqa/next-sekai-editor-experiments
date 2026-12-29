import { maxBeat, maxMeter } from '../../../chart/limits'
import type { State } from '../../../state'
import type { BpmEntity } from '../../../state/entities/bpm'
import {
    beatToTime,
    calculateBpms,
    toBpmIntegral,
    type BpmIntegral,
} from '../../../state/integrals/bpms'
import {
    generatePreviewBeats,
    MIN_LOOP_DURATION_S,
    planBpmPreviewClicks,
    type PreviewBeat,
    type PreviewClickWatermark,
    type ScheduledPreviewClick,
} from '../../../timingClicks'
import { formatNumber } from '../../../utils/formatNumber'
import { interpolateRaw } from '../../../utils/interpolate'
import { formatTenths } from '../../../utils/size'
import { toDisplayedBeat } from '../../beatDisplay'
import type { TimingAnchor, TimingDraft, TimingLoopRange, TimingShift } from '../types'

export {
    MIN_LOOP_DURATION_S,
    planBpmPreviewClicks,
    type PreviewClickWatermark,
    type ScheduledPreviewClick,
}

export const MIN_TIMING_BPM = 1
export const MAX_TIMING_BPM = 10000

const BEAT_EPS = 1e-9

export const isValidTimingBpm = (value: number): boolean =>
    Number.isFinite(value) && value >= MIN_TIMING_BPM && value <= MAX_TIMING_BPM

export const isValidTimingMeter = (value: number): boolean =>
    Number.isFinite(value) && value > 0 && value <= maxMeter

export const normalizeOffset = (seconds: number): number => {
    if (!Number.isFinite(seconds) || seconds === 0) return 0
    return seconds
}

/**
 * Parses a decimal string accepting either `.` or `,` as the decimal separator,
 * while rejecting strings that mix both separators or contain trailing garbage.
 */
export const parseDecimalInput = (raw: string): number | null => {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.includes('.') && trimmed.includes(',')) return null
    if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(trimmed)) return null
    const parsed = Number(trimmed.replace(',', '.'))
    return Number.isFinite(parsed) ? parsed : null
}

/**
 * Parses a section audio time string accepting decimal seconds (`87.429`, `87,429`, `-1.25`)
 * as well as `mm:ss.mmm` or `hh:mm:ss.mmm` forms (with `.` or `,` fractional separator).
 */
export const parseTimeInput = (raw: string): number | null => {
    const normalized = raw.trim().replace(/^\u2212/, '-')
    if (!normalized) return null
    if (!normalized.includes(':')) {
        const parsed = parseDecimalInput(normalized)
        return parsed === null ? null : normalizeOffset(parsed)
    }

    let sign = 1
    let body = normalized
    if (body.startsWith('-')) {
        sign = -1
        body = body.slice(1)
    } else if (body.startsWith('+')) {
        body = body.slice(1)
    }

    const parts = body.split(':')
    if (parts.length !== 2 && parts.length !== 3) return null

    const secPart = parts[parts.length - 1] ?? ''
    if (secPart.includes('.') && secPart.includes(',')) return null
    if (!/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(secPart)) return null
    const seconds = Number(secPart.replace(',', '.'))
    if (!Number.isFinite(seconds) || seconds < 0 || seconds >= 60) return null

    const minPart = parts[parts.length - 2] ?? ''
    if (!/^\d+$/.test(minPart)) return null
    const minutes = Number(minPart)
    if (!Number.isFinite(minutes)) return null

    let hours = 0
    if (parts.length === 3) {
        if (minutes >= 60) return null
        const hourPart = parts[0] ?? ''
        if (!/^\d+$/.test(hourPart)) return null
        hours = Number(hourPart)
        if (!Number.isFinite(hours)) return null
    }

    const total = sign * (hours * 3600 + minutes * 60 + seconds)
    return Number.isFinite(total) ? normalizeOffset(total) : null
}

export const formatOffsetMs = (offsetS: number): string => {
    const ms = Number((offsetS * 1000).toPrecision(12))
    return Number.isInteger(ms) ? String(ms) : String(Math.round(ms * 100) / 100)
}

// Under Times, dragging a marker can shift a later beat by less than 0.0001.
const formatTimingNumber = (value: number) => {
    const text = formatNumber(value)
    return Number.isInteger(Number(text)) ? String(Number(value.toFixed(6))) : text
}

export const formatSectionBeat = (chartBeat: number) =>
    formatTimingNumber(toDisplayedBeat(chartBeat))
export const formatSectionBpm = formatTimingNumber

export const formatTimingMeter = (meter: number, template: string) =>
    interpolateRaw(template, formatNumber(meter))

export const formatSignedMs = (ms: number): string => {
    const magnitude = Math.round(Math.abs(ms) * 10) / 10
    const sign = magnitude === 0 ? '' : ms > 0 ? '+' : '−'
    return `${sign}${formatTenths(magnitude)} ms`
}

export const draftToBpmIntegrals = (draft: TimingDraft): BpmIntegral[] =>
    calculateBpms(
        draft.anchors.map((anchor) =>
            toBpmIntegral({
                beat: anchor.beat,
                bpm: anchor.bpm,
                meter: anchor.meter,
            }),
        ),
    )

/**
 * Maps a chart beat to audio time in seconds, extrapolating linearly backwards
 * using the initial BPM when `beat < 0` instead of throwing.
 */
export const beatToAudioSSafe = (
    integrals: readonly BpmIntegral[],
    offset: number,
    beat: number,
): number => {
    const first = integrals[0]
    if (!first) return offset
    if (beat < first.x) {
        return offset + first.y + (beat - first.x) * first.s
    }
    return beatToTime(integrals as BpmIntegral[], beat) + offset
}

export const draftBeatToAudioS = (
    draft: TimingDraft,
    beat: number,
    anchorTimes: readonly number[] = getAnchorTimesS(draft),
): number => {
    const first = draft.anchors[0]
    if (!first) return draft.offset
    if (beat <= first.beat) {
        return first.bpm > 0 ? draft.offset + ((beat - first.beat) * 60) / first.bpm : draft.offset
    }
    let lo = 0
    let hi = draft.anchors.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        const midAnchor = draft.anchors[mid]
        if (midAnchor && midAnchor.beat <= beat) lo = mid
        else hi = mid - 1
    }
    const anchor = draft.anchors[lo] ?? first
    const startT = anchorTimes[lo] ?? draft.offset
    return anchor.bpm > 0 ? startT + ((beat - anchor.beat) * 60) / anchor.bpm : startT
}

export const draftAudioSToBeat = (
    draft: TimingDraft,
    audioS: number,
    anchorTimes: readonly number[] = getAnchorTimesS(draft),
): number => {
    const first = draft.anchors[0]
    if (!first) return 0
    if (audioS <= draft.offset) {
        return first.beat + ((audioS - draft.offset) * first.bpm) / 60
    }
    const lo = findSectionIndexAtAudioS(draft, audioS, anchorTimes)
    const anchor = draft.anchors[lo] ?? first
    const startT = anchorTimes[lo] ?? draft.offset
    // Two ways of reaching the same marker can round its time in opposite directions.
    // Once the new section starts, its beat cannot belong to the previous bar.
    return anchor.beat + (Math.max(0, audioS - startT) * anchor.bpm) / 60
}

/** Returns the audio timestamp (seconds) for each anchor in `draft.anchors`. */
export const getAnchorTimesS = (draft: TimingDraft): number[] => {
    const anchors = draft.anchors
    const times: number[] = []
    if (anchors.length === 0) return times
    let curTime = draft.offset
    times.push(curTime)
    for (let i = 1; i < anchors.length; i++) {
        const prev = anchors[i - 1]
        const cur = anchors[i]
        if (!prev || !cur) break
        if (prev.bpm > 0) {
            curTime += ((cur.beat - prev.beat) * 60) / prev.bpm
        }
        times.push(curTime)
    }
    return times
}

export const getSectionEndTimeS = (
    draft: TimingDraft,
    sectionIndex: number,
    durationS: number,
): number => {
    const times = getAnchorTimesS(draft)
    const nextTime = times[sectionIndex + 1]
    if (nextTime !== undefined) return nextTime
    const startTime = times[sectionIndex] ?? draft.offset
    return Math.max(startTime, Number.isFinite(durationS) && durationS > 0 ? durationS : 0)
}

export const findSectionIndexAtAudioS = (
    draft: TimingDraft,
    audioS: number,
    times: readonly number[] = getAnchorTimesS(draft),
): number => {
    let lo = 0
    let hi = times.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if ((times[mid] ?? draft.offset) <= audioS + 1e-9) lo = mid
        else hi = mid - 1
    }
    return lo
}

export const findSectionIndexAtBeat = (draft: TimingDraft, beat: number): number => {
    const anchors = draft.anchors
    if (anchors.length <= 1) return 0
    for (let i = anchors.length - 1; i >= 0; i--) {
        if ((anchors[i]?.beat ?? 0) <= beat + BEAT_EPS) return i
    }
    return 0
}

export const generateDraftPreviewBeats = (draft: TimingDraft, durationS: number): PreviewBeat[] => {
    const integrals = draftToBpmIntegrals(draft)
    const lastSectionS = (integrals.at(-1)?.y ?? 0) + draft.offset
    return generatePreviewBeats(
        integrals,
        draft.offset,
        Math.max(Number.isFinite(durationS) ? durationS : 0, lastSectionS, 0),
    )
}

/**
 * Computes a clamped 2-bar loop range in `[0, durationS]` around the selected
 * section (or current barline near `playheadS`), returning `null` if `< 0.1 s` remains.
 */
export const computeLoopRangeForAnchor = (
    draft: TimingDraft,
    sectionIndex: number,
    durationS: number,
    playheadS?: number,
    times: readonly number[] = getAnchorTimesS(draft),
): TimingLoopRange | null => {
    if (!Number.isFinite(durationS) || durationS < MIN_LOOP_DURATION_S) return null
    if (playheadS !== undefined && playheadS >= durationS) return null
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) return null
    const secStartS = times[sectionIndex] ?? draft.offset
    const secEndS = times[sectionIndex + 1] ?? durationS
    const barDurationS = (anchor.meter * 60) / anchor.bpm
    if (!(barDurationS > 0) || !Number.isFinite(barDurationS)) return null

    let rawStartS = secStartS
    if (
        playheadS !== undefined &&
        Number.isFinite(playheadS) &&
        playheadS >= secStartS - 1e-6 &&
        playheadS < secEndS
    ) {
        const barIdx = Math.max(0, Math.floor((playheadS - secStartS + 1e-9) / barDurationS))
        rawStartS = secStartS + barIdx * barDurationS
    }
    if (rawStartS < 0) {
        const skipBars = Math.ceil(-rawStartS / barDurationS - 1e-9)
        rawStartS += skipBars * barDurationS
    }

    // A section boundary ends the current bar, including a pickup.
    const startS = Math.max(0, Math.min(durationS, rawStartS, secEndS))
    let endS = startS
    let index = sectionIndex
    for (let bar = 0; bar < 2; bar++) {
        if (endS >= (times[index + 1] ?? Infinity) - 1e-9) index++
        const section = draft.anchors[index]
        if (!section) break
        const barS = (section.meter * 60) / section.bpm
        endS = Math.min(endS + barS, times[index + 1] ?? durationS, durationS)
    }
    if (endS - startS < MIN_LOOP_DURATION_S) return null
    return { startS, endS }
}

export const collectBpmEntities = (state: Pick<State, 'store'>): BpmEntity[] => {
    const entities = new Set<BpmEntity>()
    for (const bucket of state.store.grid.bpm.values()) {
        for (const entity of bucket) entities.add(entity)
    }
    return [...entities]
}

/**
 * Imports the live chart's `bgm.offset` and BPM entities into a normalized `TimingDraft`.
 * Deduplicates entries sharing the exact same beat (keeping the last effective one),
 * while preserving distinct-beat entries that share the same BPM value.
 */
export const importChartToTimingDraft = (
    state: Pick<State, 'bgm' | 'store' | 'bpms'>,
    entities = collectBpmEntities(state),
): TimingDraft => {
    const changes = entities.length
        ? entities
        : state.bpms.map(({ x, s, meter }) => ({
              beat: x,
              bpm: s > 0 ? 60 / s : 60,
              meter,
          }))
    const byBeat = new Map(changes.map((item) => [item.beat, item]))
    const ordered = [...byBeat.values()].sort((a, b) => a.beat - b.beat)
    const first = ordered[0]
    if (!first || first.beat > 0)
        ordered.unshift({ beat: 0, bpm: first?.bpm ?? 60, meter: first?.meter ?? 4 })

    return createTimingDraft(state.bgm.offset, ordered)
}

export const createTimingDraft = (
    offset: number,
    changes: readonly Omit<TimingAnchor, 'id'>[],
): TimingDraft => ({
    offset: normalizeOffset(offset),
    anchors: changes.map(({ beat, bpm, meter }, i) => ({ id: `anchor-${i}`, beat, bpm, meter })),
})

export const validateTimingDraft = (draft: TimingDraft, original?: TimingDraft): string | null => {
    if (!Number.isFinite(draft.offset)) return 'invalidOffset'
    if (draft.anchors.length === 0) return 'missingInitialBpm'
    if (draft.anchors[0]?.beat !== 0) return 'missingInitialBpm'

    for (let i = 0; i < draft.anchors.length; i++) {
        const anchor = draft.anchors[i]
        if (!anchor) continue
        if (!Number.isFinite(anchor.beat) || anchor.beat < 0 || anchor.beat > maxBeat) {
            return 'invalidBeat'
        }
        if (i > 0) {
            const prev = draft.anchors[i - 1]
            if (prev && !(anchor.beat > prev.beat)) return 'nonMonotonicBeat'
        }
        // Moving an imported marker can keep a tempo outside the input range.
        if (
            !isValidTimingBpm(anchor.bpm) &&
            (!Number.isFinite(anchor.bpm) ||
                anchor.bpm <= 0 ||
                !original?.anchors.some((a) => a.id === anchor.id && a.bpm === anchor.bpm))
        )
            return 'invalidBpm'
        if (!isValidTimingMeter(anchor.meter)) return 'invalidMeter'
    }
    return null
}

export const isTimingDraftEqual = (a: TimingDraft, b: TimingDraft): boolean => {
    if (normalizeOffset(a.offset) !== normalizeOffset(b.offset)) return false
    if (a.anchors.length !== b.anchors.length) return false
    for (let i = 0; i < a.anchors.length; i++) {
        const aa = a.anchors[i]
        const bb = b.anchors[i]
        if (!aa || !bb) return false
        if (aa.beat !== bb.beat || aa.bpm !== bb.bpm || aa.meter !== bb.meter) return false
    }
    return true
}

// Each note, time scale and event joint occupies one bucket. Connections span many.
const timedGrids = (state: Pick<State, 'store'>) =>
    Object.entries(state.store.grid).filter(
        ([type]) => type === 'note' || type === 'timeScale' || type.endsWith('EventJoint'),
    )

// A chart can have events before the author places the first note.
export const hasNotesOrEvents = (state: Pick<State, 'store'>): boolean =>
    timedGrids(state).some(([, grid]) => grid.size > 0)

/** Returns sorted unique note beats in the chart for read-only timeline tick rendering. */
export const collectChartNoteBeats = (state: Pick<State, 'store'>): number[] => {
    const beats = new Set<number>()
    for (const notes of state.store.slides.note.values()) {
        for (const note of notes) beats.add(note.beat)
    }
    return [...beats].sort((a, b) => a - b)
}

// Count each object once, even when several share a beat.
export const computeTimingShift = (
    state: Pick<State, 'bpms' | 'store'> & { bgm: { offset: number } },
    draft: TimingDraft,
    thresholdMs = 0.5,
): TimingShift => {
    const draftIntegrals = draftToBpmIntegrals(draft)
    let notesOnly = true
    let affectedCount = 0
    let minShiftMs = Infinity
    let maxShiftMs = -Infinity

    for (const [type, grid] of timedGrids(state)) {
        for (const bucket of grid.values()) {
            for (const { beat } of bucket) {
                const oldTimeS = beatToAudioSSafe(state.bpms, state.bgm.offset, beat)
                const newTimeS = beatToAudioSSafe(draftIntegrals, draft.offset, beat)
                const shiftMs = (newTimeS - oldTimeS) * 1000
                // Subtracting two song times can put an exact half millisecond over the limit.
                if (Math.abs(shiftMs) > thresholdMs + 1e-6) {
                    minShiftMs = Math.min(minShiftMs, shiftMs)
                    maxShiftMs = Math.max(maxShiftMs, shiftMs)
                    affectedCount++
                    if (type !== 'note') notesOnly = false
                }
            }
        }
    }

    return {
        affectedCount,
        minShiftMs: affectedCount ? minShiftMs : 0,
        maxShiftMs: affectedCount ? maxShiftMs : 0,
        notesOnly,
    }
}
