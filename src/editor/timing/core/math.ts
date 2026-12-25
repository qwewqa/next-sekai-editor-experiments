import { maxBeat, maxMeter } from '../../../chart/limits'
import type { State } from '../../../state'
import type { BpmEntity } from '../../../state/entities/bpm'
import {
    beatToTime,
    calculateBpms,
    timeToBeat,
    toBpmIntegral,
    type BpmIntegral,
} from '../../../state/integrals/bpms'
import type { MappedTempoChart, MappedTempoSection, PreviewBeat } from '../../../tempoDetect/types'
import type { NoteShiftSummary, TimingAnchor, TimingDraft, TimingLoopRange } from '../types'

export const MIN_TIMING_BPM = 1
export const MAX_TIMING_BPM = 10000
export const MIN_LOOP_DURATION_S = 0.1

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

/** Formats an audio time in seconds as `mm:ss.mmm` with a leading minus when negative. */
export const formatSectionTimeS = (seconds: number): string => {
    if (!Number.isFinite(seconds)) return '00:00.000'
    const totalMs = Math.round(Math.abs(seconds) * 1000)
    const sign = seconds < 0 && totalMs > 0 ? '-' : ''
    const ms = totalMs % 1000
    const totalSec = (totalMs - ms) / 1000
    const sec = totalSec % 60
    const mins = (totalSec - sec) / 60
    return `${sign}${String(mins).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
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

/**
 * Maps an audio timestamp in seconds to a chart beat, extrapolating linearly
 * backwards using the initial BPM when `audioS < offset` instead of throwing.
 */
export const audioSToBeatSafe = (
    integrals: readonly BpmIntegral[],
    offset: number,
    audioS: number,
): number => {
    const first = integrals[0]
    if (!first) return 0
    const chartTime = audioS - offset
    if (chartTime < first.y) {
        return first.x + (chartTime - first.y) / first.s
    }
    return timeToBeat(integrals as BpmIntegral[], chartTime)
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
    let lo = 0
    let hi = draft.anchors.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if ((anchorTimes[mid] ?? draft.offset) <= audioS) lo = mid
        else hi = mid - 1
    }
    const anchor = draft.anchors[lo] ?? first
    const startT = anchorTimes[lo] ?? draft.offset
    return anchor.beat + ((audioS - startT) * anchor.bpm) / 60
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

export const findSectionIndexAtAudioS = (draft: TimingDraft, audioS: number): number => {
    const times = getAnchorTimesS(draft)
    if (times.length <= 1) return 0
    for (let i = times.length - 1; i >= 0; i--) {
        if ((times[i] ?? 0) <= audioS + 1e-9) return i
    }
    return 0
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
    const times = getAnchorTimesS(draft)
    const lastAnchorTime = times[times.length - 1] ?? 0
    const effectiveDuration = Math.max(
        Number.isFinite(durationS) && durationS > 0 ? durationS : 0,
        lastAnchorTime,
    )
    const previewBeats: PreviewBeat[] = []

    for (let idx = 0; idx < integrals.length; idx++) {
        const integral = integrals[idx]
        if (!integral) continue
        const segStartBeat = integral.x
        const segEndBeat = integrals[idx + 1]?.x ?? Number.POSITIVE_INFINITY
        const segStartTimeS = integral.y + draft.offset
        const meter = integral.meter
        const isIntMeter = Number.isInteger(meter)
        const period = integral.s
        const kStart =
            segStartTimeS < -1e-6 && period > 0
                ? Math.max(0, Math.floor((-segStartTimeS - 1e-6) / period))
                : 0

        for (let k = kStart; k < maxBeat; k++) {
            const beat = segStartBeat + k
            if (beat >= segEndBeat - 1e-6) break
            const timeS = segStartTimeS + k * period
            if (timeS > effectiveDuration + 1e-6) break
            if (timeS >= -1e-6) {
                const isDownbeat = isIntMeter
                    ? k % meter === 0
                    : Math.abs(k - Math.round(k / meter) * meter) < 1e-9
                previewBeats.push({ timeS: Math.max(0, timeS), isDownbeat })
            }
        }
    }

    return previewBeats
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
): TimingLoopRange | null => {
    if (!Number.isFinite(durationS) || durationS < MIN_LOOP_DURATION_S) return null
    const anchor = draft.anchors[sectionIndex]
    if (!anchor) return null
    const times = getAnchorTimesS(draft)
    const secStartS = times[sectionIndex] ?? draft.offset
    const secEndS = times[sectionIndex + 1] ?? durationS
    const barDurationS = (anchor.meter * 60) / anchor.bpm
    if (!(barDurationS > 0) || !Number.isFinite(barDurationS)) return null

    let rawStartS = secStartS
    if (
        playheadS !== undefined &&
        Number.isFinite(playheadS) &&
        playheadS >= secStartS - 1e-6 &&
        playheadS < secEndS - 1e-6
    ) {
        const barIdx = Math.max(0, Math.floor((playheadS - secStartS + 1e-9) / barDurationS))
        rawStartS = secStartS + barIdx * barDurationS
    }
    if (rawStartS < 0) {
        const skipBars = Math.ceil(-rawStartS / barDurationS - 1e-9)
        rawStartS += skipBars * barDurationS
    }

    const startS = Math.max(0, Math.min(durationS, rawStartS))
    const endS = Math.max(startS, Math.min(durationS, startS + 2 * barDurationS))
    if (endS - startS < MIN_LOOP_DURATION_S) return null
    return { startS, endS }
}

/**
 * Imports the live chart's `bgm.offset` and BPM entities into a normalized `TimingDraft`.
 * Deduplicates entries sharing the exact same beat (keeping the last effective one),
 * while preserving distinct-beat entries that share the same BPM value.
 */
export const importChartToTimingDraft = (
    state: Pick<State, 'bgm' | 'store' | 'bpms'>,
): TimingDraft => {
    const collected = new Set<BpmEntity>()
    for (const bucket of state.store.grid.bpm.values()) {
        for (const entity of bucket) collected.add(entity)
    }

    const ordered =
        collected.size > 0
            ? [...collected].sort((a, b) => a.beat - b.beat)
            : state.bpms.map((integral) => ({
                  beat: integral.x,
                  bpm: integral.s > 0 ? 60 / integral.s : 60,
                  meter: integral.meter,
              }))

    const deduped: { beat: number; bpm: number; meter: number }[] = []
    for (const item of ordered) {
        const last = deduped[deduped.length - 1]
        if (last?.beat === item.beat) {
            deduped[deduped.length - 1] = {
                beat: item.beat,
                bpm: item.bpm,
                meter: item.meter,
            }
        } else {
            deduped.push({
                beat: item.beat,
                bpm: item.bpm,
                meter: item.meter,
            })
        }
    }

    if (deduped.length === 0) {
        deduped.push({ beat: 0, bpm: 60, meter: 4 })
    } else if ((deduped[0]?.beat ?? 0) > 0) {
        const first = deduped[0]
        deduped.unshift({
            beat: 0,
            bpm: first?.bpm ?? 60,
            meter: first?.meter ?? 4,
        })
    }

    const anchors: TimingAnchor[] = deduped.map((entry, idx) => ({
        id: `anchor-${idx}`,
        beat: entry.beat,
        bpm: entry.bpm,
        meter: entry.meter,
    }))

    return {
        offset: normalizeOffset(state.bgm.offset),
        anchors,
    }
}

export const importMappedChartToTimingDraft = (mapped: MappedTempoChart): TimingDraft => {
    const anchors: TimingAnchor[] = []
    for (let i = 0; i < mapped.bpms.length; i++) {
        const entry = mapped.bpms[i]
        if (!entry) continue
        const prev = anchors[anchors.length - 1]
        if (prev && entry.beat <= prev.beat) continue
        anchors.push({
            id: `anchor-${i}`,
            beat: entry.beat,
            bpm: entry.bpm,
            meter: entry.meter,
        })
    }
    if (anchors.length === 0 || (anchors[0]?.beat ?? 0) !== 0) {
        const first = anchors[0]
        anchors.unshift({
            id: 'anchor-0',
            beat: 0,
            bpm: first?.bpm ?? 120,
            meter: first?.meter ?? 4,
        })
    }
    return {
        offset: normalizeOffset(mapped.offset),
        anchors,
    }
}

export const validateTimingDraft = (draft: TimingDraft): string | null => {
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
        if (!isValidTimingBpm(anchor.bpm)) return 'invalidBpm'
        if (!isValidTimingMeter(anchor.meter)) return 'invalidMeter'
    }
    return null
}

export const exportTimingDraftToChart = (
    draft: TimingDraft,
    durationS: number,
): MappedTempoChart => {
    const error = validateTimingDraft(draft)
    if (error) throw new RangeError(`Invalid timing draft: ${error}`)

    const offset = normalizeOffset(draft.offset)
    const times = getAnchorTimesS(draft)
    const safeDuration = Number.isFinite(durationS) && durationS > 0 ? durationS : 0
    const bpms = draft.anchors.map((anchor) => ({
        beat: anchor.beat,
        bpm: anchor.bpm,
        meter: anchor.meter,
    }))
    const sections: MappedTempoSection[] = draft.anchors.map((anchor, index) => {
        const startTimeS = Math.max(0, times[index] ?? offset)
        const nextTimeS = times[index + 1]
        const endTimeS =
            nextTimeS !== undefined
                ? Math.max(startTimeS, nextTimeS)
                : Math.max(startTimeS, safeDuration)
        return {
            startBeat: anchor.beat,
            startTimeS,
            endTimeS,
            bpm: anchor.bpm,
            meter: anchor.meter,
            changeKind: index === 0 ? 'initial' : 'step',
            confidence: 1,
            isByTimeJoin: !Number.isInteger(anchor.beat * 2),
        }
    })

    return {
        offset,
        bpms,
        sections,
        previewBeats: generateDraftPreviewBeats(draft, safeDuration),
    }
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

/**
 * Returns true if the live chart store contains any non-BPM entity strictly past `beat`.
 */
export const hasNonBpmEntitiesAfterBeat = (state: Pick<State, 'store'>, beat: number): boolean => {
    for (const [type, map] of Object.entries(state.store.grid)) {
        if (type === 'bpm') continue
        for (const bucket of map.values()) {
            for (const entity of bucket) {
                if (entity.beat > beat + BEAT_EPS) return true
            }
        }
    }
    return false
}

/** Returns sorted unique note beats in the chart for read-only timeline tick rendering. */
export const collectChartNoteBeats = (state: Pick<State, 'store'>): number[] => {
    const beats = new Set<number>()
    for (const notes of state.store.slides.note.values()) {
        for (const note of notes) beats.add(note.beat)
    }
    return [...beats].sort((a, b) => a - b)
}

/**
 * Computes how many existing chart notes shift in audio time by more than `thresholdMs`
 * between the live chart state and a candidate `TimingDraft`, plus the maximum shift in ms.
 */
export const computeNoteShiftSummary = (
    state: Pick<State, 'bgm' | 'bpms' | 'store'>,
    draft: TimingDraft,
    thresholdMs = 0.5,
): NoteShiftSummary => {
    const draftIntegrals = draftToBpmIntegrals(draft)
    let affectedCount = 0
    let maxShiftMs = 0

    for (const notes of state.store.slides.note.values()) {
        for (const note of notes) {
            const oldTimeS = beatToAudioSSafe(state.bpms, state.bgm.offset, note.beat)
            const newTimeS = beatToAudioSSafe(draftIntegrals, draft.offset, note.beat)
            const shiftMs = Math.abs(newTimeS - oldTimeS) * 1000
            if (shiftMs > maxShiftMs) maxShiftMs = shiftMs
            if (shiftMs > thresholdMs) affectedCount++
        }
    }

    return { affectedCount, maxShiftMs }
}

export type ScheduledPreviewClick = {
    readonly when: number
    readonly isDownbeat: boolean
    readonly lap: number
    readonly beatIndex: number
}

export type PreviewClickWatermark = {
    lap: number
    beatIndex: number
}

const lowerBoundBeats = (beats: readonly { readonly timeS: number }[], targetS: number): number => {
    let lo = 0
    let hi = beats.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if ((beats[mid]?.timeS ?? 0) < targetS) lo = mid + 1
        else hi = mid
    }
    return lo
}

/**
 * Pure look-ahead beat-index click planner shared by `startBpmPreviewPlayer` and unit tests.
 * Uses half-open `[loop.startS, loop.endS)` per lap so loop wraps never double-click.
 */
export const planBpmPreviewClicks = (params: {
    readonly beats: readonly { readonly timeS: number; readonly isDownbeat: boolean }[]
    readonly epochContextStart: number
    readonly epochAudioStart: number
    readonly rate: number
    readonly loop: TimingLoopRange | null
    readonly windowStartCtx: number
    readonly windowEndCtx: number
    readonly watermark: PreviewClickWatermark
}): ScheduledPreviewClick[] => {
    const {
        beats,
        epochContextStart,
        epochAudioStart,
        rate,
        loop,
        windowStartCtx,
        windowEndCtx,
        watermark,
    } = params
    if (beats.length === 0 || !(rate > 0) || windowEndCtx <= windowStartCtx) return []

    const elapsedStart = Math.max(0, windowStartCtx - epochContextStart) * rate
    const elapsedEnd = Math.max(0, windowEndCtx - epochContextStart) * rate
    if (elapsedEnd <= elapsedStart) return []

    const out: ScheduledPreviewClick[] = []

    if (!loop) {
        const fromA = epochAudioStart + elapsedStart
        const toA = epochAudioStart + elapsedEnd
        const loIdx = lowerBoundBeats(beats, fromA - 1e-6)
        const hiIdx = lowerBoundBeats(beats, toA - 1e-6)
        const firstIdx = watermark.lap === 0 ? Math.max(loIdx, watermark.beatIndex + 1) : loIdx
        for (let idx = firstIdx; idx < hiIdx; idx++) {
            const beat = beats[idx]
            if (!beat) continue
            const when = epochContextStart + (beat.timeS - epochAudioStart) / rate
            out.push({ when, isDownbeat: beat.isDownbeat, lap: 0, beatIndex: idx })
            watermark.lap = 0
            watermark.beatIndex = idx
        }
        return out
    }

    const loopLen = loop.endS - loop.startS
    if (!(loopLen > 0)) return []

    const loopBeatStart = lowerBoundBeats(beats, loop.startS - 1e-6)
    const loopBeatEnd = lowerBoundBeats(beats, loop.endS - 1e-6)
    if (loopBeatEnd <= loopBeatStart) return []

    const startOffsetInLoop = epochAudioStart - loop.startS
    const totalStart = startOffsetInLoop + elapsedStart
    const totalEnd = startOffsetInLoop + elapsedEnd
    const startLap = Math.max(0, Math.floor(totalStart / loopLen))
    const endLap = Math.max(startLap, Math.floor((totalEnd - 1e-9) / loopLen))

    for (let lap = startLap; lap <= endLap; lap++) {
        if (lap < watermark.lap) continue
        const lapOriginElapsed = lap * loopLen - startOffsetInLoop
        const segStartA =
            lap === startLap ? loop.startS + Math.max(0, totalStart - lap * loopLen) : loop.startS
        const segEndA =
            lap === endLap ? loop.startS + Math.min(loopLen, totalEnd - lap * loopLen) : loop.endS
        if (segEndA <= segStartA) continue

        const loIdx = Math.max(loopBeatStart, lowerBoundBeats(beats, segStartA - 1e-6))
        const hiIdx = Math.min(loopBeatEnd, lowerBoundBeats(beats, segEndA - 1e-6))
        const firstIdx = lap === watermark.lap ? Math.max(loIdx, watermark.beatIndex + 1) : loIdx

        for (let idx = firstIdx; idx < hiIdx; idx++) {
            const beat = beats[idx]
            if (!beat) continue
            const beatElapsed = lapOriginElapsed + (beat.timeS - loop.startS)
            const when = epochContextStart + beatElapsed / rate
            out.push({ when, isDownbeat: beat.isDownbeat, lap, beatIndex: idx })
            watermark.lap = lap
            watermark.beatIndex = idx
        }
    }

    return out
}
