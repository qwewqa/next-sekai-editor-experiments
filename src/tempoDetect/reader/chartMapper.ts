import { maxMeter } from '../../chart/limits'
import type { ReaderV2Result, ReaderV2Section } from '../types'

export const MAX_LEAD_PAD_S = 0.15
const PICKUP_SNAP_TOL_S = 1e-3

type ReaderEvent = {
    timeS: number
    bpm: number
    meter: number
    // Window for measuring bars. A pickup shares it with the first full bar.
    measureFromS: number
    measureToS: number
}

function parseMeterString(raw: string | null | undefined): number {
    if (!raw) return 4
    const trimmed = raw.trim()
    const slashIdx = trimmed.indexOf('/')
    let value: number
    if (slashIdx >= 0) {
        const num = Number(trimmed.slice(0, slashIdx))
        const den = Number(trimmed.slice(slashIdx + 1))
        value = den > 0 ? num / den : 4
    } else {
        value = Number(trimmed)
    }
    if (!Number.isFinite(value) || value <= 0) return 4
    return Math.min(value, maxMeter)
}

function clampBpm(bpm: number): number {
    if (!Number.isFinite(bpm) || bpm < 1) return 120
    return bpm
}

function roundBpm(bpm: number): number {
    return Math.round(clampBpm(bpm) * 1000) / 1000
}

// Prefer the reader's pickup count, then the nearest half beat, then the measured interval.
function pickupDurationS(section: ReaderV2Section, barS: number, bpm: number) {
    const span = barS - section.start_s
    const period = 60 / clampBpm(section.bpm)
    const pickup = section.pickup_beats
    if (pickup > 0 && Math.abs(span - pickup * period) <= PICKUP_SNAP_TOL_S + 0.01) {
        return (pickup * 60) / bpm
    }
    const half = Math.round((span / period) * 2) / 2
    if (half > 0 && Math.abs(span - half * period) <= PICKUP_SNAP_TOL_S) return (half * 60) / bpm
    return span
}

export function readerTimingEvents(result: ReaderV2Result, durationS: number, minGapS: number) {
    const first = result.sections[0]
    const bpm0 = roundBpm(first?.bpm ?? 120)
    const meter0 = parseMeterString(first?.beats_per_bar)
    const readerBarS = meter0 * (60 / clampBpm(first?.bpm ?? 120))
    const firstBarS = first?.first_bar_s ?? first?.start_s ?? 0
    const leadS =
        firstBarS > MAX_LEAD_PAD_S || (first?.pickup_beats ?? 0) !== 0
            ? Math.max(0, Math.ceil(firstBarS / readerBarS - 1e-9)) * meter0 * (60 / bpm0)
            : 0
    const offset = Math.round((firstBarS - leadS) * 1000) / 1000 || 0

    const events: ReaderEvent[] = []
    const emit = (timeS: number, bpm: number, meter: number, startS: number, endS: number) => {
        events.push({
            timeS,
            bpm,
            meter,
            measureFromS: Math.max(0, startS),
            measureToS: Math.max(0, startS, endS),
        })
    }
    const duration = Number.isFinite(durationS) && durationS > 0 ? durationS : 0
    emit(offset, bpm0, meter0, first?.start_s ?? 0, first?.end_s ?? duration)

    // Exact joins count from the reader's section start, including any pickup.
    // The chart can start a few bars earlier, with its offset rounded to milliseconds.
    let timeS = offset + leadS - (first ? pickupDurationS(first, firstBarS, bpm0) : 0)
    for (let i = 1; i < result.sections.length; i++) {
        const previous = events.at(-1)
        const prior = result.sections[i - 1]
        const section = result.sections[i]
        if (!previous || !prior || !section) continue

        const join = prior.join_to_next
        timeS =
            join?.kind === 'exact_beats'
                ? timeS + (join.half_beats * 30) / roundBpm(prior.bpm)
                : section.start_s
        if (timeS - previous.timeS < minGapS) {
            previous.measureToS = Math.max(previous.measureToS, section.end_s)
            continue
        }

        const bpm = roundBpm(section.bpm)
        const meter = parseMeterString(section.beats_per_bar)
        const bar = section.first_bar_s
        if (bar !== null && bar > section.start_s + 1e-3 && bar < section.end_s - 1e-3) {
            const barTimeS = timeS + pickupDurationS(section, bar, bpm)
            if (barTimeS - timeS >= minGapS && barTimeS < section.end_s - 1e-3) {
                // Omit the pickup marker only when the previous grid already clicks on its beats.
                const span = ((timeS - previous.timeS) * previous.bpm) / 60
                if (
                    join?.kind === 'exact_beats' &&
                    Math.abs(span - Math.round(span)) < 1e-9 &&
                    previous.bpm === bpm &&
                    Number.isInteger(previous.meter)
                )
                    previous.measureToS = Math.max(previous.measureToS, barTimeS)
                else emit(timeS, bpm, meter, barTimeS, section.end_s)
                emit(barTimeS, bpm, meter, barTimeS, section.end_s)
                continue
            }
        }
        emit(timeS, bpm, meter, timeS, section.end_s)
    }
    return events
}
