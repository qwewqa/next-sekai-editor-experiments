import type { BpmObject } from '../../chart/bpm'
import { maxBeat, maxMeter } from '../../chart/limits'
import { beatToTime, calculateBpms, toBpmIntegral } from '../../state/integrals/bpms'
import type {
    MappedTempoChart,
    MappedTempoSection,
    PreviewBeat,
    ReaderV2Join,
    ReaderV2Result,
    TempoDetectAdjustments,
} from '../types'

const MAX_LEAD_PAD_S = 0.15
const CANDIDATE_SNAP_TOL_S = 0.05
const EXACT_JOIN_SNAP_TOL_S = 1e-3

export function defaultTempoDetectAdjustments(): TempoDetectAdjustments {
    return {
        tempoScale: 1,
        barPhaseOffsetBeats: 0,
        singleTempo: false,
        sectionEdits: [],
        acceptedCandidates: [],
    }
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
    return clampMeter(value)
}

function clampMeter(meter: number): number {
    if (!Number.isFinite(meter) || meter <= 0) return 4
    return Math.min(meter, maxMeter)
}

function clampBpm(bpm: number): number {
    if (!Number.isFinite(bpm) || bpm < 1) return 120
    return bpm
}

function roundBpm(bpm: number): number {
    return Math.round(clampBpm(bpm) * 1000) / 1000
}

function quantizeOffsetMs(seconds: number): number {
    const ms = Math.round(seconds * 1000)
    return ms === 0 ? 0 : ms / 1000
}

type WorkingSection = {
    startS: number
    endS: number
    bpm: number
    meter: number
    firstBarS: number | null
    pickupBeats: number
    changeKind: string | null
    confidence: number
    joinToNext: ReaderV2Join | null
    bpmEdited: boolean
    boundaryModified: boolean
}

function buildWorkingSections(
    result: ReaderV2Result,
    adjustments: TempoDetectAdjustments,
    durationS: number,
): WorkingSection[] {
    const rawSections = result.sections
    const safeDuration = Number.isFinite(durationS) && durationS > 0 ? durationS : 0

    if (rawSections.length === 0) {
        return [
            {
                startS: 0,
                endS: safeDuration,
                bpm: 120,
                meter: 4,
                firstBarS: 0,
                pickupBeats: 0,
                changeKind: 'initial',
                confidence: 0,
                joinToNext: null,
                bpmEdited: false,
                boundaryModified: false,
            },
        ]
    }

    const editMap = new Map(adjustments.sectionEdits.map((e) => [e.index, e]))

    if (adjustments.singleTempo) {
        let dominant = rawSections[0]
        let longestDur = -1
        for (const sec of rawSections) {
            const dur = Math.max(0, sec.end_s - sec.start_s)
            if (dur > longestDur) {
                longestDur = dur
                dominant = sec
            }
        }
        const first = rawSections[0]
        const last = rawSections[rawSections.length - 1]
        if (!dominant || !first || !last) return []
        const edit0 = editMap.get(0)
        const bpm =
            edit0?.bpm !== undefined && Number.isFinite(edit0.bpm) && edit0.bpm >= 1
                ? edit0.bpm
                : clampBpm(dominant.bpm)
        const meter =
            edit0?.meter !== undefined && Number.isFinite(edit0.meter) && edit0.meter > 0
                ? clampMeter(edit0.meter)
                : parseMeterString(dominant.beats_per_bar)
        return [
            {
                startS: first.start_s,
                endS: Math.max(first.start_s, last.end_s, safeDuration),
                bpm,
                meter,
                firstBarS: dominant.first_bar_s ?? first.first_bar_s ?? first.start_s,
                pickupBeats: dominant.pickup_beats,
                changeKind: 'initial',
                confidence: dominant.confidence,
                joinToNext: null,
                bpmEdited: edit0?.bpm !== undefined,
                boundaryModified: false,
            },
        ]
    }

    const working: WorkingSection[] = []
    for (let i = 0; i < rawSections.length; i++) {
        const sec = rawSections[i]
        if (!sec) continue
        const edit = editMap.get(i)
        if (edit?.removed && i > 0 && working.length > 0) {
            const prev = working[working.length - 1]
            if (prev) {
                prev.endS = Math.max(prev.endS, sec.end_s)
                prev.joinToNext = sec.join_to_next
                prev.boundaryModified = true
            }
            continue
        }
        const bpmEdited = edit?.bpm !== undefined && Number.isFinite(edit.bpm) && edit.bpm >= 1
        const bpm = bpmEdited ? (edit.bpm ?? sec.bpm) : clampBpm(sec.bpm)
        const meter =
            edit?.meter !== undefined && Number.isFinite(edit.meter) && edit.meter > 0
                ? clampMeter(edit.meter)
                : parseMeterString(sec.beats_per_bar)
        working.push({
            startS: sec.start_s,
            endS: sec.end_s,
            bpm,
            meter,
            firstBarS: sec.first_bar_s,
            pickupBeats: sec.pickup_beats,
            changeKind: sec.change_kind,
            confidence: sec.confidence,
            joinToNext: sec.join_to_next,
            bpmEdited,
            boundaryModified: false,
        })
    }

    // Splice accepted change candidates into enclosing sections.
    const candidates = [...adjustments.acceptedCandidates]
        .filter((c) => Number.isFinite(c.t_s) && Number.isFinite(c.new_bpm) && c.new_bpm >= 1)
        .sort((a, b) => a.t_s - b.t_s)

    for (const cand of candidates) {
        const idx = working.findIndex((s) => cand.t_s > s.startS + 1e-3 && cand.t_s < s.endS - 1e-3)
        if (idx < 0) continue
        const sec = working[idx]
        if (!sec) continue
        const period = 60 / sec.bpm
        const hb = Math.round(((cand.t_s - sec.startS) / period) * 2)
        const snappedT = sec.startS + hb * 0.5 * period
        let splitT: number
        let splitJoin: ReaderV2Join
        if (
            hb > 0 &&
            Math.abs(snappedT - cand.t_s) <= CANDIDATE_SNAP_TOL_S &&
            snappedT > sec.startS + 1e-3 &&
            snappedT < sec.endS - 1e-3
        ) {
            splitT = snappedT
            splitJoin = {
                kind: 'exact_beats',
                beats: hb % 2 === 0 ? String(hb / 2) : `${hb}/2`,
                half_beats: hb,
            }
        } else {
            splitT = cand.t_s
            splitJoin = {
                kind: 'by_time',
                beats: Math.max(1e-3, (splitT - sec.startS) / period),
            }
        }

        const rightSec: WorkingSection = {
            startS: splitT,
            endS: sec.endS,
            bpm: clampBpm(cand.new_bpm),
            meter:
                cand.meter !== undefined && Number.isFinite(cand.meter) && cand.meter > 0
                    ? clampMeter(cand.meter)
                    : sec.meter,
            firstBarS: splitT,
            pickupBeats: 0,
            changeKind: 'step',
            confidence: sec.confidence,
            joinToNext: sec.joinToNext,
            bpmEdited: false,
            boundaryModified: true,
        }
        sec.endS = splitT
        sec.joinToNext = splitJoin
        sec.boundaryModified = false
        working.splice(idx + 1, 0, rightSec)
    }

    return working
}

export function mapReaderResultToChart(
    result: ReaderV2Result,
    adjustments: TempoDetectAdjustments,
    durationS: number,
): MappedTempoChart {
    const scale =
        adjustments.tempoScale === 0.5 || adjustments.tempoScale === 2 ? adjustments.tempoScale : 1
    const working = buildWorkingSections(result, adjustments, durationS)
    const sec0 = working[0]
    if (!sec0) {
        return {
            offset: 0,
            bpms: [{ beat: 0, bpm: 120, meter: 4 }],
            sections: [
                {
                    startBeat: 0,
                    startTimeS: 0,
                    endTimeS: Math.max(0, durationS),
                    bpm: 120,
                    meter: 4,
                    changeKind: 'initial',
                    confidence: 0,
                    isByTimeJoin: false,
                },
            ],
            previewBeats: [],
        }
    }

    // Apply tempoScale to every section's BPM while preserving detected bar length (meter).
    const scaledBpms = working.map((s) => roundBpm(s.bpm * scale))
    const bpm0 = scaledBpms[0] ?? 120
    const meter0 = clampMeter(sec0.meter)
    const period0 = 60 / bpm0
    const barS = meter0 * period0

    const phaseOffset = Number.isFinite(adjustments.barPhaseOffsetBeats)
        ? adjustments.barPhaseOffsetBeats
        : 0
    const effectiveFirstBarS = (sec0.firstBarS ?? sec0.startS) + phaseOffset * period0

    let tBeat0: number
    if (effectiveFirstBarS <= MAX_LEAD_PAD_S && sec0.pickupBeats === 0 && phaseOffset === 0) {
        tBeat0 = effectiveFirstBarS
    } else {
        const k = Math.max(0, Math.ceil(effectiveFirstBarS / barS - 1e-9))
        tBeat0 = effectiveFirstBarS - k * barS
    }
    const offset = quantizeOffsetMs(tBeat0)

    const bpms: (BpmObject & { readonly meter: number })[] = [{ beat: 0, bpm: bpm0, meter: meter0 }]
    const sections: MappedTempoSection[] = [
        {
            startBeat: 0,
            startTimeS: Math.max(0, sec0.startS),
            endTimeS: Math.max(Math.max(0, sec0.startS), sec0.endS),
            bpm: bpm0,
            meter: meter0,
            changeKind: sec0.changeKind ?? 'initial',
            confidence: sec0.confidence,
            isByTimeJoin: false,
        },
    ]

    let curBeat = 0
    let curAudioS = offset
    let prevPeriod = period0

    for (let i = 1; i < working.length; i++) {
        const prevSec = working[i - 1]
        const curSec = working[i]
        if (!prevSec || !curSec) continue

        const targetAudioS = curSec.startS
        const rawDeltaBeats = (targetAudioS - curAudioS) / prevPeriod
        const rawNextBeat = curBeat + rawDeltaBeats

        const isCleanExactJoin =
            prevSec.joinToNext?.kind === 'exact_beats' &&
            !prevSec.bpmEdited &&
            !prevSec.boundaryModified

        let nextBeat: number
        let isByTimeJoin: boolean
        if (isCleanExactJoin) {
            const snappedHalf = Math.round(rawNextBeat * 2) / 2
            const snappedAudioS = curAudioS + (snappedHalf - curBeat) * prevPeriod
            const prevExactPeriod = 60 / (clampBpm(prevSec.bpm) * scale)
            const roundingDriftS =
                Math.abs(snappedHalf - curBeat) * Math.abs(prevPeriod - prevExactPeriod)
            if (
                Math.abs(snappedAudioS - targetAudioS) <=
                EXACT_JOIN_SNAP_TOL_S + roundingDriftS + 1e-6
            ) {
                nextBeat = snappedHalf
                isByTimeJoin = false
            } else {
                nextBeat = Math.round(rawNextBeat * 1e6) / 1e6
                isByTimeJoin = true
            }
        } else {
            nextBeat = Math.round(rawNextBeat * 1e6) / 1e6
            isByTimeJoin = true
        }

        if (nextBeat <= curBeat + 1e-6) {
            // Degenerate or collapsed boundary: merge into previous emitted section.
            const prevOut = sections[sections.length - 1]
            if (prevOut) {
                sections[sections.length - 1] = {
                    ...prevOut,
                    endTimeS: Math.max(prevOut.endTimeS, curSec.endS),
                }
            }
            continue
        }

        if (nextBeat > maxBeat) {
            // Never clamp two BPM changes onto maxBeat; stop emitting further sections.
            break
        }

        const nextBpm = scaledBpms[i] ?? 120
        const nextMeter = clampMeter(curSec.meter)
        const nextAudioS = curAudioS + (nextBeat - curBeat) * prevPeriod
        const nextPeriod = 60 / nextBpm
        const prevEmittedBpm = bpms[bpms.length - 1]?.bpm ?? nextBpm

        const rawFirstBarS =
            curSec.firstBarS !== null &&
            Number.isFinite(curSec.firstBarS) &&
            curSec.firstBarS > curSec.startS + 1e-3 &&
            curSec.firstBarS < curSec.endS - 1e-3
                ? curSec.firstBarS
                : null

        if (rawFirstBarS !== null) {
            const rawPickupBeats = (rawFirstBarS - nextAudioS) / nextPeriod
            const expectedPickup = curSec.pickupBeats > 0 ? curSec.pickupBeats * scale : null
            let pickupDeltaBeats: number
            if (
                expectedPickup !== null &&
                Math.abs(rawPickupBeats - expectedPickup) * nextPeriod <=
                    EXACT_JOIN_SNAP_TOL_S + 0.01
            ) {
                pickupDeltaBeats = expectedPickup
            } else {
                const snappedHalf = Math.round(rawPickupBeats * 2) / 2
                if (
                    snappedHalf > 0 &&
                    Math.abs(snappedHalf - rawPickupBeats) * nextPeriod <= EXACT_JOIN_SNAP_TOL_S
                ) {
                    pickupDeltaBeats = snappedHalf
                } else {
                    pickupDeltaBeats = Math.round(rawPickupBeats * 1e6) / 1e6
                }
            }

            const firstBarBeat = nextBeat + pickupDeltaBeats
            const firstBarAudioS = nextAudioS + pickupDeltaBeats * nextPeriod

            if (
                pickupDeltaBeats > 1e-6 &&
                firstBarBeat <= maxBeat &&
                firstBarAudioS < curSec.endS - 1e-3
            ) {
                if (Math.abs(nextBpm - prevEmittedBpm) < 1e-9) {
                    const prevOut = sections[sections.length - 1]
                    if (prevOut) {
                        sections[sections.length - 1] = {
                            ...prevOut,
                            endTimeS: Math.max(prevOut.endTimeS, firstBarAudioS),
                        }
                    }
                    bpms.push({ beat: firstBarBeat, bpm: nextBpm, meter: nextMeter })
                    sections.push({
                        startBeat: firstBarBeat,
                        startTimeS: Math.max(0, firstBarAudioS),
                        endTimeS: Math.max(Math.max(0, firstBarAudioS), curSec.endS),
                        bpm: nextBpm,
                        meter: nextMeter,
                        changeKind: curSec.changeKind,
                        confidence: curSec.confidence,
                        isByTimeJoin: isByTimeJoin || !Number.isInteger(firstBarBeat * 2),
                    })
                    curBeat = firstBarBeat
                    curAudioS = firstBarAudioS
                    prevPeriod = nextPeriod
                    continue
                }

                bpms.push({ beat: nextBeat, bpm: nextBpm, meter: nextMeter })
                sections.push({
                    startBeat: nextBeat,
                    startTimeS: Math.max(0, nextAudioS),
                    endTimeS: Math.max(Math.max(0, nextAudioS), firstBarAudioS),
                    bpm: nextBpm,
                    meter: nextMeter,
                    changeKind: curSec.changeKind,
                    confidence: curSec.confidence,
                    isByTimeJoin,
                })
                bpms.push({ beat: firstBarBeat, bpm: nextBpm, meter: nextMeter })
                sections.push({
                    startBeat: firstBarBeat,
                    startTimeS: Math.max(0, firstBarAudioS),
                    endTimeS: Math.max(Math.max(0, firstBarAudioS), curSec.endS),
                    bpm: nextBpm,
                    meter: nextMeter,
                    changeKind: 'pickup',
                    confidence: curSec.confidence,
                    isByTimeJoin: !Number.isInteger(firstBarBeat * 2),
                })
                curBeat = firstBarBeat
                curAudioS = firstBarAudioS
                prevPeriod = nextPeriod
                continue
            }
        }

        bpms.push({ beat: nextBeat, bpm: nextBpm, meter: nextMeter })
        sections.push({
            startBeat: nextBeat,
            startTimeS: Math.max(0, nextAudioS),
            endTimeS: Math.max(Math.max(0, nextAudioS), curSec.endS),
            bpm: nextBpm,
            meter: nextMeter,
            changeKind: curSec.changeKind,
            confidence: curSec.confidence,
            isByTimeJoin,
        })

        curBeat = nextBeat
        curAudioS = nextAudioS
        prevPeriod = nextPeriod
    }

    // Generate per-integral previewBeats aligned directly to calculateBpms + offset.
    const integrals = calculateBpms(bpms.map(toBpmIntegral))
    const lastSecEnd = sections[sections.length - 1]?.endTimeS ?? 0
    const effectiveDuration = Math.max(
        Number.isFinite(durationS) && durationS > 0 ? durationS : 0,
        lastSecEnd,
    )
    const previewBeats: PreviewBeat[] = []

    for (let idx = 0; idx < integrals.length; idx++) {
        const integral = integrals[idx]
        if (!integral) continue
        const segStart = integral.x
        const segEnd = integrals[idx + 1]?.x ?? Number.POSITIVE_INFINITY
        const meter = integral.meter
        const isIntMeter = Number.isInteger(meter)

        for (let k = 0; k < maxBeat; k++) {
            const beat = segStart + k
            if (beat >= segEnd - 1e-6) break
            const timeS = beatToTime(integrals, beat) + offset
            if (timeS > effectiveDuration + 1e-6) break
            if (timeS >= -1e-6) {
                const isDownbeat = isIntMeter
                    ? k % meter === 0
                    : Math.abs(k - Math.round(k / meter) * meter) < 1e-9
                previewBeats.push({ timeS: Math.max(0, timeS), isDownbeat })
            }
        }
    }

    return {
        offset,
        bpms,
        sections,
        previewBeats,
    }
}
