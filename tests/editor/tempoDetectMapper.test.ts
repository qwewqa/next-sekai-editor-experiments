import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type { Chart } from '../../src/chart'
import { maxBeat } from '../../src/chart/limits'
import { validateChart } from '../../src/chart/validate'
import { beatToTime, calculateBpms, toBpmIntegral } from '../../src/state/integrals/bpms'
import {
    defaultTempoDetectAdjustments,
    mapReaderResultToChart,
    readTempoMap,
} from '../../src/tempoDetect/reader'
import type { MappedTempoChart, ReaderV2Result, ReaderV2Section } from '../../src/tempoDetect/types'
import { groupId, stageA } from './chartFixture'

function validateMappedChart(mapped: MappedTempoChart): void {
    assert.equal(mapped.bpms.length, mapped.sections.length)
    assert.ok(mapped.bpms.length >= 1)
    assert.equal(mapped.bpms[0]?.beat, 0)
    assert.ok(Number.isFinite(mapped.offset))
    // Verify offset is ms-rounded
    assert.ok(Math.abs(mapped.offset * 1000 - Math.round(mapped.offset * 1000)) < 1e-9)
    // Verify strictly increasing beats within [0, maxBeat]
    for (let i = 1; i < mapped.bpms.length; i++) {
        const prev = mapped.bpms[i - 1]
        const cur = mapped.bpms[i]
        assert.ok(prev && cur)
        assert.ok(cur.beat > prev.beat, `Non-monotonic beat: ${cur.beat} <= ${prev.beat}`)
        assert.ok(cur.beat <= maxBeat, `Beat exceeded maxBeat: ${cur.beat}`)
    }
    const chart: Chart = {
        initialLife: 1000,
        isDynamicStages: false,
        bpms: mapped.bpms.map((b) => ({ beat: b.beat, bpm: b.bpm, meter: b.meter })),
        groups: new Map([[groupId, { name: 'Default' }]]),
        stages: new Map([
            [
                stageA,
                { name: 'A', isFromStart: true, isUntilEnd: true, generateSimLines: 'global' },
            ],
        ]),
        cameraEvents: [],
        stageMaskEvents: [],
        stagePivotEvents: [],
        stageStyleEvents: [],
        stageTransformEvents: [],
        timeScales: [],
        slides: [],
    }
    validateChart(chart)
}

function makeSection(overrides: Partial<ReaderV2Section> = {}): ReaderV2Section {
    const startS = overrides.start_s ?? 0
    const endS = overrides.end_s ?? 32
    const bpm = overrides.bpm ?? 120
    const firstBarS = overrides.first_bar_s !== undefined ? overrides.first_bar_s : startS
    return {
        start_s: startS,
        end_s: endS,
        bpm,
        beats_per_bar: '4',
        bar_starts_s: firstBarS !== null ? [firstBarS] : [],
        join_from_previous: null,
        join_to_next: null,
        bar_alt: null,
        bar_margin: 1,
        change_kind: 'initial',
        pickup_beats: 0,
        first_bar_s: firstBarS,
        confidence: 0.95,
        bar_confidence: 0.95,
        bar_phase_candidates: [],
        tempo_alternatives: [],
        ...overrides,
    }
}

function makeResult(sections: readonly ReaderV2Section[]): ReaderV2Result {
    return {
        schema: 'reader-v2/1',
        reader: {
            name: 'reader_v2',
            version: '2.0.0',
            code_sha256: '5a6cecda100d84922fef4bba9efb73033a28a2c30dd37c318336db942b7d250e',
            model: 'ship_rall_s1',
            calibration_sha256: 'c0ea207e9f8138d74e03e07630d00c1134e9da1562bbd882342547bb0fd08650',
            mode: 'full',
        },
        refused: false,
        reason: null,
        fallback: null,
        confidence: 0.95,
        tempo_alternatives: [],
        sections,
        beats: [],
        downbeats: [],
        warnings: [],
        change_candidates: [],
        weak_regions: [],
    }
}

test('offset sign convention: <= 150 ms leading pad keeps positive offset without prepending a bar', () => {
    const result = makeResult([
        makeSection({ start_s: 0.0824, end_s: 30, bpm: 120, first_bar_s: 0.0824, pickup_beats: 0 }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 30)
    validateMappedChart(mapped)

    assert.equal(mapped.offset, 0.082)
    assert.equal(mapped.bpms[0]?.bpm, 120)
    // t_audio = t_chart + offset -> beat 0 plays at 0.082 s
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    assert.ok(Math.abs(beatToTime(integrals, 0) + mapped.offset - 0.082) < 1e-9)
    // First preview beat is downbeat at 0.082 s
    assert.equal(mapped.previewBeats[0]?.isDownbeat, true)
    assert.ok(Math.abs((mapped.previewBeats[0]?.timeS ?? 0) - 0.082) < 1e-6)
})

test('offset sign convention: > 150 ms intro back-steps whole bars so Measure k+1 Beat 1 lands on first_bar_s', () => {
    // 120 BPM, 4/4 -> barS = 2.0 s. first_bar_s = 1.0 s -> k = 1 -> tBeat0 = -1.0 s.
    const result = makeResult([
        makeSection({ start_s: 1.0, end_s: 31.0, bpm: 120, first_bar_s: 1.0, pickup_beats: 0 }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 31)
    validateMappedChart(mapped)

    assert.equal(mapped.offset, -1)
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    // Beat 4 (Measure 2 Beat 1) lands at t_audio = 2.0 + (-1.0) = 1.0 s
    assert.ok(Math.abs(beatToTime(integrals, 4) + mapped.offset - 1.0) < 1e-9)
    // Preview beats only include non-negative audio times; beat 2 = 0.0 s (not downbeat), beat 4 = 1.0 s (downbeat)
    const atOne = mapped.previewBeats.find((b) => Math.abs(b.timeS - 1.0) < 1e-6)
    assert.ok(atOne)
    assert.equal(atOne.isDownbeat, true)
})

test('offset sign convention: pickup beats always back-step so Measure 2 Beat 1 lands on first_bar_s', () => {
    // 120 BPM, 4/4 -> P = 0.5 s, barS = 2.0 s. start_s = 1.0, pickup_beats = 2 -> first_bar_s = 2.0 -> offset = 0.
    const result = makeResult([
        makeSection({ start_s: 1.0, end_s: 31.0, bpm: 120, first_bar_s: 2.0, pickup_beats: 2 }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 31)
    validateMappedChart(mapped)

    assert.equal(mapped.offset, 0)
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    assert.ok(Math.abs(beatToTime(integrals, 4) + mapped.offset - 2.0) < 1e-9)
})

test('exact_beats multi-section join aligns cleanly with zero drift across sections', () => {
    // Section 0: 120 BPM, start 1.0, 40 beats (20 s) -> end 21.0
    // Section 1: 150 BPM, start 21.0, 40 beats (16 s) -> end 37.0
    const result = makeResult([
        makeSection({
            start_s: 1.0,
            end_s: 21.0,
            bpm: 120,
            first_bar_s: 1.0,
            join_from_previous: { kind: 'exact_beats', beats: '40' },
            join_to_next: { kind: 'exact_beats', beats: '40', half_beats: 80 },
        }),
        makeSection({
            start_s: 21.0,
            end_s: 37.0,
            bpm: 150,
            first_bar_s: 21.0,
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 38)
    validateMappedChart(mapped)

    assert.equal(mapped.offset, -1)
    assert.equal(mapped.bpms.length, 2)
    // 4 beats from -1.0 to 1.0, plus 40 beats = beat 44
    assert.equal(mapped.bpms[1]?.beat, 44)
    assert.equal(mapped.bpms[1]?.bpm, 150)
    assert.equal(mapped.sections[1]?.isByTimeJoin, false)

    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    assert.ok(Math.abs(beatToTime(integrals, 44) + mapped.offset - 21.0) < 1e-6)
    // 40 beats into section 1 (beat 84) lands at 37.0 s
    assert.ok(Math.abs(beatToTime(integrals, 84) + mapped.offset - 37.0) < 1e-6)
})

test('fractional by_time join keeps previewBeats strictly on-grid per integral segment (integral.x = 64.3125)', () => {
    // Section 0: 120 BPM, first_bar_s = 0, offset = 0, ends at t = 64.3125 * 0.5 = 32.15625 s (by_time)
    // Section 1: 120 BPM, starts at t = 32.15625 s -> beat 64.3125
    const tSplit = 64.3125 * 0.5
    const result = makeResult([
        makeSection({
            start_s: 0,
            end_s: tSplit,
            bpm: 120,
            first_bar_s: 0,
            join_from_previous: { kind: 'by_time', beats: 64.3125 },
            join_to_next: { kind: 'by_time', beats: 64.3125 },
        }),
        makeSection({
            start_s: tSplit,
            end_s: tSplit + 8.0,
            bpm: 120,
            first_bar_s: tSplit,
            change_kind: 'restart',
        }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), tSplit + 8)
    validateMappedChart(mapped)

    assert.equal(mapped.offset, 0)
    assert.equal(mapped.bpms[1]?.beat, 64.3125)
    assert.equal(mapped.sections[1]?.isByTimeJoin, true)

    // Verify previewBeats after the split align exactly with tSplit + k * 0.5 and mark downbeats every 4 beats!
    const afterSplit = mapped.previewBeats.filter((b) => b.timeS >= tSplit - 1e-6)
    assert.ok(afterSplit.length >= 16)
    for (let k = 0; k < 16; k++) {
        const beat = afterSplit[k]
        assert.ok(beat)
        const expectedT = tSplit + k * 0.5
        assert.ok(
            Math.abs(beat.timeS - expectedT) < 1e-6,
            `Preview beat ${k} drifted: got ${beat.timeS}, expected ${expectedT}`,
        )
        assert.equal(beat.isDownbeat, k % 4 === 0, `Downbeat mismatch at k=${k}`)
    }
})

test('tempoScale 0.5x and 2x scale BPMs while keeping section timestamps aligned and meter preserved', () => {
    const result = makeResult([
        makeSection({
            start_s: 1.0,
            end_s: 21.0,
            bpm: 120,
            beats_per_bar: '4',
            first_bar_s: 1.0,
            join_from_previous: { kind: 'exact_beats', beats: '40' },
            join_to_next: { kind: 'exact_beats', beats: '40', half_beats: 80 },
        }),
        makeSection({
            start_s: 21.0,
            end_s: 37.0,
            bpm: 150,
            beats_per_bar: '3',
            first_bar_s: 21.0,
            change_kind: 'step',
        }),
    ])

    const half = mapReaderResultToChart(
        result,
        { ...defaultTempoDetectAdjustments(), tempoScale: 0.5 },
        37,
    )
    validateMappedChart(half)
    assert.equal(half.bpms[0]?.bpm, 60)
    assert.equal(half.bpms[0]?.meter, 4)
    assert.equal(half.bpms[1]?.bpm, 75)
    assert.equal(half.bpms[1]?.meter, 3)
    const halfInt = calculateBpms(half.bpms.map(toBpmIntegral))
    assert.ok(Math.abs(beatToTime(halfInt, half.bpms[1]?.beat ?? 0) + half.offset - 21.0) < 1e-3)

    const dbl = mapReaderResultToChart(
        result,
        { ...defaultTempoDetectAdjustments(), tempoScale: 2 },
        37,
    )
    validateMappedChart(dbl)
    assert.equal(dbl.bpms[0]?.bpm, 240)
    assert.equal(dbl.bpms[0]?.meter, 4)
    assert.equal(dbl.bpms[1]?.bpm, 300)
    assert.equal(dbl.bpms[1]?.meter, 3)
    const dblInt = calculateBpms(dbl.bpms.map(toBpmIntegral))
    assert.ok(Math.abs(beatToTime(dblInt, dbl.bpms[1]?.beat ?? 0) + dbl.offset - 21.0) < 1e-3)
})

test('barPhaseOffsetBeats shifts downbeat alignment cleanly', () => {
    // 120 BPM, 4/4, first_bar_s = 0.08 s. Shifting by +2 beats moves downbeat to 1.08 s -> offset = -0.92 s.
    const result = makeResult([
        makeSection({ start_s: 0.08, end_s: 20, bpm: 120, first_bar_s: 0.08 }),
    ])
    const mapped = mapReaderResultToChart(
        result,
        { ...defaultTempoDetectAdjustments(), barPhaseOffsetBeats: 2 },
        20,
    )
    validateMappedChart(mapped)
    assert.equal(mapped.offset, -0.92)
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    // Beat 4 (Measure 2 Beat 1) lands at 2.0 - 0.92 = 1.08 s (half-bar shifted!)
    assert.ok(Math.abs(beatToTime(integrals, 4) + mapped.offset - 1.08) < 1e-9)
})

test('singleTempo collapses multi-section track to dominant section BPM and meter', () => {
    const result = makeResult([
        makeSection({
            start_s: 1.0,
            end_s: 11.0,
            bpm: 100,
            beats_per_bar: '3',
            first_bar_s: 1.0,
            join_from_previous: { kind: 'by_time', beats: 16.6667 },
            join_to_next: { kind: 'by_time', beats: 16.6667 },
        }),
        makeSection({
            start_s: 11.0,
            end_s: 51.0,
            bpm: 140,
            beats_per_bar: '4',
            first_bar_s: 11.0,
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(
        result,
        { ...defaultTempoDetectAdjustments(), singleTempo: true },
        51,
    )
    validateMappedChart(mapped)
    assert.equal(mapped.bpms.length, 1)
    assert.equal(mapped.sections.length, 1)
    assert.equal(mapped.bpms[0]?.bpm, 140)
    assert.equal(mapped.bpms[0]?.meter, 4)

    // User BPM/meter edits at index 0 apply even when the dominant section is not index 0.
    const edited = mapReaderResultToChart(
        result,
        {
            ...defaultTempoDetectAdjustments(),
            singleTempo: true,
            sectionEdits: [{ index: 0, bpm: 138, meter: 3 }],
        },
        51,
    )
    validateMappedChart(edited)
    assert.equal(edited.bpms.length, 1)
    assert.equal(edited.bpms[0]?.bpm, 138)
    assert.equal(edited.bpms[0]?.meter, 3)
})

test('sectionEdits apply BPM/meter edits and merge removed boundaries', () => {
    const result = makeResult([
        makeSection({
            start_s: 0,
            end_s: 16,
            bpm: 120,
            first_bar_s: 0,
            join_from_previous: { kind: 'exact_beats', beats: '32' },
            join_to_next: { kind: 'exact_beats', beats: '32', half_beats: 64 },
        }),
        makeSection({
            start_s: 16,
            end_s: 32,
            bpm: 130,
            first_bar_s: 16,
            change_kind: 'step',
            join_from_previous: { kind: 'by_time', beats: 34.6667 },
            join_to_next: { kind: 'by_time', beats: 34.6667 },
        }),
        makeSection({
            start_s: 32,
            end_s: 48,
            bpm: 150,
            first_bar_s: 32,
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(
        result,
        {
            ...defaultTempoDetectAdjustments(),
            sectionEdits: [
                { index: 0, bpm: 125, meter: 3 },
                { index: 1, removed: true },
                { index: 2, meter: 6 },
            ],
        },
        48,
    )
    validateMappedChart(mapped)
    assert.equal(mapped.bpms.length, 2)
    assert.equal(mapped.bpms[0]?.bpm, 125)
    assert.equal(mapped.bpms[0]?.meter, 3)
    assert.equal(mapped.bpms[1]?.bpm, 150)
    assert.equal(mapped.bpms[1]?.meter, 6)
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    assert.ok(
        Math.abs(beatToTime(integrals, mapped.bpms[1]?.beat ?? 0) + mapped.offset - 32.0) < 1e-3,
    )
})

test('acceptedCandidates splice into enclosing section and snap within 50 ms', () => {
    const result = makeResult([makeSection({ start_s: 0, end_s: 40, bpm: 120, first_bar_s: 0 })])
    const mapped = mapReaderResultToChart(
        result,
        {
            ...defaultTempoDetectAdjustments(),
            acceptedCandidates: [
                { t_s: 10.02, new_bpm: 144 }, // within 50 ms of beat 20 (10.0 s) -> snaps cleanly, inherits meter 4
                { t_s: 20.15, new_bpm: 160, meter: 3 }, // off-grid by > 50 ms -> by_time, explicit meter 3
            ],
        },
        40,
    )
    validateMappedChart(mapped)
    assert.equal(mapped.bpms.length, 3)
    assert.equal(mapped.bpms[1]?.beat, 20)
    assert.equal(mapped.bpms[1]?.bpm, 144)
    assert.equal(mapped.bpms[1]?.meter, 4)
    assert.equal(mapped.sections[1]?.isByTimeJoin, false)
    assert.equal(mapped.bpms[2]?.bpm, 160)
    assert.equal(mapped.bpms[2]?.meter, 3)
    assert.equal(mapped.sections[2]?.isByTimeJoin, true)
    const integrals = calculateBpms(mapped.bpms.map(toBpmIntegral))
    assert.ok(
        Math.abs(beatToTime(integrals, mapped.bpms[2]?.beat ?? 0) + mapped.offset - 20.15) < 1e-3,
    )
})

test('maxBeat guard stops emitting sections past maxBeat without duplicate clamping', () => {
    // At 6000 BPM (100 beats/s), t = 1200 s is beat 120000 > maxBeat (100000).
    const result = makeResult([
        makeSection({
            start_s: 0,
            end_s: 500,
            bpm: 6000,
            first_bar_s: 0,
            join_from_previous: { kind: 'by_time', beats: 50000 },
            join_to_next: { kind: 'by_time', beats: 50000 },
        }),
        makeSection({
            start_s: 500,
            end_s: 1200,
            bpm: 6000,
            first_bar_s: 500,
            change_kind: 'step',
            join_from_previous: { kind: 'by_time', beats: 70000 },
            join_to_next: { kind: 'by_time', beats: 70000 },
        }),
        makeSection({
            start_s: 1200,
            end_s: 1500,
            bpm: 6500,
            first_bar_s: 1200,
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 1500)
    validateMappedChart(mapped)
    // Section 0 (beat 0) and Section 1 (beat 50000) fit; Section 2 (beat 120000) is stopped.
    assert.equal(mapped.bpms.length, 2)
    assert.equal(mapped.bpms[0]?.beat, 0)
    assert.equal(mapped.bpms[1]?.beat, 50000)
})

test('every synthetic parity fixture output maps cleanly and passes validateChart()', () => {
    const fixturePath = fileURLToPath(
        new URL('../fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz', import.meta.url),
    )
    const bundle = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString('utf8')) as {
        cases: {
            name: string
            duration_s: number
            inputs: { beat: number[]; bar: number[]; tempo: number[][] }
        }[]
    }
    for (const item of bundle.cases) {
        const res = readTempoMap({
            beat: Float32Array.from(item.inputs.beat),
            bar: Float32Array.from(item.inputs.bar),
            tempo: item.inputs.tempo,
        })
        const mapped = mapReaderResultToChart(res, defaultTempoDetectAdjustments(), item.duration_s)
        validateMappedChart(mapped)
    }
})

test('later sections with pickup_beats / first_bar_s emit aligned downbeats on first_bar_s', () => {
    // Section 0: 120 BPM (0..16 s, 32 beats).
    // Section 1: 150 BPM starting at 16.0 s with 2 pickup beats (0.8 s) -> first_bar_s = 16.8 s.
    const result = makeResult([
        makeSection({
            start_s: 0,
            end_s: 16,
            bpm: 120,
            first_bar_s: 0,
            join_from_previous: { kind: 'exact_beats', beats: '32' },
            join_to_next: { kind: 'exact_beats', beats: '32', half_beats: 64 },
        }),
        makeSection({
            start_s: 16,
            end_s: 32.8,
            bpm: 150,
            pickup_beats: 2,
            first_bar_s: 16.8,
            bar_starts_s: [16.8, 18.4, 20.0],
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), 33)
    validateMappedChart(mapped)

    assert.equal(mapped.bpms.length, 3)
    assert.equal(mapped.bpms[1]?.beat, 32)
    assert.equal(mapped.bpms[1]?.bpm, 150)
    assert.equal(mapped.bpms[2]?.beat, 34)
    assert.equal(mapped.bpms[2]?.bpm, 150)

    const atFirstBar = mapped.previewBeats.find((b) => Math.abs(b.timeS - 16.8) < 1e-6)
    assert.ok(atFirstBar)
    assert.equal(atFirstBar.isDownbeat, true)
    const atSecondBar = mapped.previewBeats.find((b) => Math.abs(b.timeS - 18.4) < 1e-6)
    assert.ok(atSecondBar)
    assert.equal(atSecondBar.isDownbeat, true)
    const atMidBar = mapped.previewBeats.find((b) => Math.abs(b.timeS - 17.6) < 1e-6)
    assert.ok(atMidBar)
    assert.equal(atMidBar.isDownbeat, false)
})

test('long unsnapped exact_beats join stays snapped despite 0.001 BPM rounding drift', () => {
    // 600 beats at 120.0004 BPM -> exact duration = 299.9990000033... s; rounded BPM = 120 -> 300.0 s (1 ms drift).
    const rawBpm = 120.0004
    const tSplit = (600 * 60) / rawBpm
    const result = makeResult([
        makeSection({
            start_s: 0,
            end_s: tSplit,
            bpm: rawBpm,
            first_bar_s: 0,
            join_from_previous: { kind: 'exact_beats', beats: '600' },
            join_to_next: { kind: 'exact_beats', beats: '600', half_beats: 1200 },
        }),
        makeSection({
            start_s: tSplit,
            end_s: tSplit + 20,
            bpm: 140,
            first_bar_s: tSplit,
            change_kind: 'step',
        }),
    ])
    const mapped = mapReaderResultToChart(result, defaultTempoDetectAdjustments(), tSplit + 20)
    validateMappedChart(mapped)
    assert.equal(mapped.bpms[1]?.beat, 600)
    assert.equal(mapped.sections[1]?.isByTimeJoin, false)
})
