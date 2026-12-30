import assert from 'node:assert/strict'
import test from 'node:test'
import { maxBeat } from '../../src/chart/limits'
import { validateChart } from '../../src/chart/validate'
import { sampleModel } from '../../src/editor/timing/canvas/modelOutputs'
import {
    addSection,
    alignBar,
    alignWholeBeat,
    buildCachedTimingModel,
    buildTimingSuggestions,
    canAutoReplaceDraftOnDetect,
    checkFitWithModel,
    clearCachedTimingModel,
    computeActiveGridStepBeats,
    computeLoopRangeForAnchor,
    computeTapClickReturnDelayS,
    computeTapTempoEstimate,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteSection,
    draftAudioSToBeat,
    draftBeatToAudioS,
    draftToBpmIntegrals,
    dragBarline,
    findNearestGridPoint,
    formatSignedMs,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getBarlineTimeBounds,
    getCachedTimingModel,
    hasCachedTimingModel,
    importChartToTimingDraft,
    mapDetectedTiming,
    MIN_SECTION_BEAT_GAP,
    nudgeSectionByMs,
    parseDecimalInput,
    parseTimeInput,
    planBpmPreviewClicks,
    planFit,
    previewFitSectionWithModel,
    scaleSection,
    scaleSong,
    setBeat,
    setBpm,
    setCachedTimingModel,
    setMeter,
    setTime,
    snapForBeatEdit,
    snapForTimeEdit,
    startBar,
    useTimingSuggestion,
    validateTimingDraft,
    type DetectedTiming,
    type PreviewClickWatermark,
} from '../../src/editor/timing/core'
import { modelProbabilities } from '../../src/editor/timing/core/modelCache'
import { readTimingPositions, summarizePositions } from '../../src/editor/timing/core/positions'
import type { TimingDraft, TimingEditResult } from '../../src/editor/timing/types'
import { createState } from '../../src/state'
import { ReaderV2 } from '../../src/tempoDetect/reader'
import { DEFAULT_FROZEN_LATENCY_S } from '../../src/tempoDetect/reader/calibration'
import { FPS, TEMPO_CLASSES } from '../../src/tempoDetect/reader/primitives'
import type { InferenceOutput, ReaderV2Result } from '../../src/tempoDetect/types'
import { makeCandidate, makeResult, makeSection } from '../helpers/tempoFixture'
import { chartState, makeChart, note } from './chartFixture'

function makeDraft(
    offset: number,
    ...sections: [beat: number, bpm: number, meter?: number][]
): TimingDraft {
    return {
        offset,
        anchors: sections.map(([beat, bpm, meter = 4], i) => ({ id: `a${i}`, beat, bpm, meter })),
    }
}

const singleSection = (offset: number, bpm: number, meter = 4) => makeDraft(offset, [0, bpm, meter])

function edited(result: TimingEditResult): TimingDraft {
    if (!result.ok) assert.fail(result.reason)
    return result.draft
}

// Mapping tests only need downbeat times. Fit below goes through the full peak extraction.
function mapResult(result: ReaderV2Result, bars: readonly number[] = result.downbeats) {
    const barPeakTimes = Float64Array.from(bars)
    return mapDetectedTiming({ result, barPeakTimes }, result.sections.at(-1)?.end_s ?? 0)
}

function acceptBoth(detected: DetectedTiming, draft: TimingDraft, first: number) {
    const order = `row ${first + 1} first at ${draft.anchors[0]?.bpm} BPM`
    const initial = buildTimingSuggestions(detected, draft)
    assert.equal(initial.length, 2, order)
    const one = edited(useTimingSuggestion(draft, initial[first]!))
    const remaining = buildTimingSuggestions(detected, one)
    assert.equal(remaining.length, 1, order)
    const done = edited(useTimingSuggestion(one, remaining[0]!))
    assert.equal(validateTimingDraft(done), null)
    assert.deepEqual(buildTimingSuggestions(detected, done), [], order)
    return done
}

const makeReferenceDraft = () => makeDraft(1.2, [0, 140], [64, 150], [128, 140])

const pulses = (count: number, start: number, step: number) =>
    Array.from({ length: count }, (_, i) => start + i * step)

const downbeats = (beats: readonly number[], every = 4) => beats.filter((_, i) => i % every === 0)

function makeSyntheticLogits(
    durationS: number,
    beatTimesS: readonly number[],
    barTimesS: readonly number[],
    overrides: Partial<ReaderV2Result> = {},
): InferenceOutput {
    const frames = Math.round(durationS * FPS)
    const tempoFrames = Math.floor(frames / 4)
    const beat = new Float32Array(frames).fill(-6)
    const bar = new Float32Array(frames).fill(-6)
    const tempoProbabilities = new Float32Array(tempoFrames * TEMPO_CLASSES).fill(1 / TEMPO_CLASSES)

    const stamp = (arr: Float32Array, times: readonly number[], peakVal: number) => {
        for (const t of times) {
            const center = (t + DEFAULT_FROZEN_LATENCY_S) * FPS
            const lo = Math.max(0, Math.floor(center) - 3)
            const hi = Math.min(frames - 1, Math.ceil(center) + 3)
            for (let f = lo; f <= hi; f++) {
                const d = f - center
                const val = peakVal - 5 * d * d
                if (val > (arr[f] ?? -6)) arr[f] = val
            }
        }
    }
    stamp(beat, beatTimesS, 6)
    stamp(bar, barTimesS, 7)

    return {
        result: { ...makeResult([]), beats: beatTimesS, downbeats: barTimesS, ...overrides },
        backend: 'wasm',
        elapsedMs: 12,
        logits: { beat, bar },
        tempoProbabilities,
    }
}

function makeModel(...args: Parameters<typeof makeSyntheticLogits>) {
    return buildCachedTimingModel(makeSyntheticLogits(...args))
}

function assertClose(actual: number, expected: number, tol = 1e-5, label = ''): void {
    assert.ok(
        Math.abs(actual - expected) <= tol,
        `${label ? `${label}: ` : ''}expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
    )
}

test('audio times extrapolate before beat zero and land on the exact beat at a marker', () => {
    const draft = singleSection(0.5, 120)
    assert.equal(draftBeatToAudioS(draft, -1), 0)
    assert.equal(draftAudioSToBeat(draft, 0.5), 0)
    assert.equal(draftAudioSToBeat(draft, 0), -1)
    assert.equal(draftAudioSToBeat(draft, -0.5), -2)

    const split = makeDraft(0.15, [0, 150], [3, 120])
    const starts = draftToBpmIntegrals(split).map((bpm) => bpm.y + split.offset)
    assert.equal(draftAudioSToBeat(split, getAnchorTimesS(split)[1]!, starts), 3)

    const grid = singleSection(0.3, 125)
    const addedBeat = (time: number) =>
        edited(addSection(grid, draftAudioSToBeat(grid, time))).anchors[1]?.beat
    assert.equal(addedBeat(2.22), 4)
    assert.notEqual(addedBeat(2.221), 4)
})

test('parseDecimalInput and parseTimeInput accept decimal, comma, and mm:ss.mmm forms', () => {
    assert.equal(parseDecimalInput('174.25'), 174.25)
    assert.equal(parseDecimalInput('174,25'), 174.25)
    assert.equal(parseDecimalInput(' -12,5 '), -12.5)
    assert.equal(parseDecimalInput('.5'), 0.5)
    for (const text of ['1,234.5', '1.234,5', '', '120bpm', '7/8'])
        assert.equal(parseDecimalInput(text), null, text)

    for (const text of ['01:27.429', '1:27.429', '1:27,429', '87.429', '87,429'])
        assertClose(parseTimeInput(text) ?? NaN, 87.429, 1e-9, text)
    assertClose(parseTimeInput('-0:01.250') ?? NaN, -1.25, 1e-9)
    assertClose(parseTimeInput('\u22121,5') ?? NaN, -1.5, 1e-9)
    assertClose(parseTimeInput('1:02:03.5') ?? NaN, 3723.5, 1e-9)
    for (const text of ['1:60.000', '1:27.4,2', '1:2:3:4', 'abc'])
        assert.equal(parseTimeInput(text), null, text)
    assert.equal(formatSignedMs(0.05), '+0.1 ms')
    assert.equal(formatSignedMs(-0.05), '−0.1 ms')
    assert.equal(formatSignedMs(-0.049), '0.0 ms')
})

test('importChartToTimingDraft deduplicates equal-beat BPMs, preserves distinct-beat duplicates and double precision', () => {
    const chart = makeChart({
        bpms: [
            { beat: 0, bpm: 100, meter: 4 },
            { beat: 0, bpm: 174.2134, meter: 4 },
            { beat: 8, bpm: 174.2134, meter: 3 },
            { beat: 16, bpm: 174.2134, meter: 4 },
        ],
    })
    const state = createState(chart, 0.0041)
    const draft = importChartToTimingDraft(state)

    assert.equal(draft.offset, 0.0041)
    assert.equal(draft.anchors.length, 3)
    assert.equal(draft.anchors[0]?.bpm, 174.2134)
    assert.equal(draft.anchors[1]?.beat, 8)
    assert.equal(draft.anchors[1]?.meter, 3)
    assert.equal(draft.anchors[2]?.beat, 16)

    assert.equal(validateTimingDraft(draft), null)
    validateChart(
        makeChart({ bpms: draft.anchors.map(({ beat, bpm, meter }) => ({ beat, bpm, meter })) }),
    )
})

test('a draft needs a valid tempo at beat zero and cannot exceed the last beat', () => {
    assert.equal(validateTimingDraft(singleSection(0, 120)), null)
    assert.equal(validateTimingDraft(makeDraft(0, [1, 120])), 'missingInitialBpm')
    assert.equal(validateTimingDraft(makeDraft(0, [0, 120], [maxBeat + 1, 120])), 'invalidBeat')
    assert.equal(validateTimingDraft(singleSection(0, 0.5)), 'invalidBpm')
})

test('nudges and Time keep the beat in both modes', () => {
    const base = makeReferenceDraft()
    const times = getAnchorTimesS(base)
    assertClose(times[1]!, 28.628571, 1e-6)
    assertClose(times[2]!, 54.228571, 1e-6)

    for (const lock of [false, true]) {
        const offset = edited(setTime(base, 0, 1.21, lock))
        assert.deepEqual(offset, { ...base, offset: 1.21 })
        assert.deepEqual(edited(nudgeSectionByMs(base, 0, 10, lock)), offset)
        assertClose(getAnchorTimesS(offset)[1]!, 28.638571, 1e-6)
        assertClose(getAnchorTimesS(offset)[2]!, 54.238571, 1e-6)

        const precise = edited(setTime(base, 1, 28.64, lock))
        const nudged = edited(nudgeSectionByMs(base, 1, 1, lock))
        assertClose(getAnchorTimesS(precise)[1]!, 28.64, 1e-12)
        assertClose(getAnchorTimesS(nudged)[1]!, times[1]! + 0.001, 1e-12)
        assert.deepEqual(
            precise.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
        assert.deepEqual(
            nudged.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
        assertClose(precise.anchors[0]!.bpm, 139.941691)
        if (lock) {
            assertClose(precise.anchors[1]!.bpm, 150.067, 1e-3)
            assertClose(getAnchorTimesS(precise)[2]!, times[2]!, 1e-12)
            assertClose(getAnchorTimesS(nudged)[2]!, times[2]!, 1e-12)
        } else {
            assertClose(getAnchorTimesS(precise)[2]!, 54.24, 1e-6)
            assertClose(getAnchorTimesS(nudged)[2]!, times[2]! + 0.001, 1e-12)
        }
    }
})

test('Fit keeps a half-beat section when correcting an earlier tempo under Times', () => {
    const original = makeDraft(0, [0, 120], [16, 150], [16.5, 140])
    const rough = edited(setBpm(original, 0, 123, true))
    const corrected = planFit(rough, 0, 0, 120, true)
    assert.ok(corrected.ok)
    assert.deepEqual(corrected.draft.anchors, original.anchors)
})

test('Lock Later preserves later section times through beat, BPM, drag and delete edits', () => {
    const base = makeReferenceDraft()
    const last = getAnchorTimesS(base)[2]!
    const target = draftBeatToAudioS(base, 96) + 0.01
    for (const lock of [false, true]) {
        const beat = edited(setBeat(base, 1, 65, lock))
        const bpm = edited(setBpm(base, 1, 151, lock))
        const dragged = edited(dragBarline(base, 1, 96, target, lock))
        const deleted = edited(deleteSection(base, 1, lock))
        const result = planFit(base, 1, getAnchorTimesS(base)[1]!, 150.05, lock)
        assert.ok(result.ok)
        const fit = result.draft
        const bpms = beat.anchors.map((a) => a.bpm)
        assert.deepEqual(bpms, [140, 150, 140])
        assert.equal(dragged.anchors.length, 3)
        assertClose(draftBeatToAudioS(dragged, 96), target, 1e-12)
        assert.equal(deleted.anchors.length, 2)
        assert.equal(deleted.anchors[0]?.bpm, 140)
        assertClose(fit.anchors[1]!.bpm, lock ? 150 : 150.05)
        if (lock) {
            for (const draft of [beat, bpm, dragged, deleted])
                assertClose(getAnchorTimesS(draft).at(-1)!, last, 1e-6)
            assertClose(beat.anchors[2]!.beat, 127.928571, 1e-6)
            assertClose(bpm.anchors[2]!.beat, 128.426667, 1e-6)
            assertClose(dragged.anchors[2]!.beat, 64 + (64 * 12.8) / 12.81, 1e-12)
            assertClose(deleted.anchors[1]!.beat, 123.733333, 1e-6)
            assert.equal(fit.anchors[2]?.beat, 128)
        } else {
            assertClose(getAnchorTimesS(beat)[1]!, 29.057143, 1e-6)
            assertClose(getAnchorTimesS(beat)[2]!, 54.257143, 1e-6)
            assertClose(getAnchorTimesS(bpm)[2]!, 54.059035, 1e-6)
            assertClose(getAnchorTimesS(dragged)[2]!, last + 0.02, 1e-12)
            assertClose(getAnchorTimesS(deleted)[1]!, 56.057143, 1e-6)
        }
    }
})

test('a half-beat restart lands on the same whole beat in either review order', () => {
    const at = 0.1 + (6.5 * 60) / 137
    const draft = singleSection(0.1, 119, 3.5)
    const map = mapResult(
        makeResult([
            makeSection({ start_s: 0.1, end_s: at, bpm: 137 }),
            makeSection({ start_s: at, bpm: 168, change_kind: 'step' }),
        ]),
    )
    for (const order of [0, 1]) {
        const done = acceptBoth(map, draft, order)
        assert.deepEqual(
            done.anchors.map((a) => a.beat),
            [0, 6, 7],
        )
        assertClose(getAnchorTimesS(done).at(-1)!, at)
    }
})

test('section scaling follows the lock and song scaling keeps later times', () => {
    const base = makeReferenceDraft()
    for (const [factor, bpm, beat] of [
        [2, 300, 192],
        [0.5, 75, 96],
    ] as const) {
        const byBeat = edited(scaleSection(base, 1, factor, false))
        assert.equal(byBeat.anchors[1]?.bpm, bpm)
        assert.equal(byBeat.anchors[2]?.beat, base.anchors[2]?.beat)
        const scaled = edited(scaleSection(base, 1, factor, true))
        assert.equal(scaled.anchors[1]?.bpm, bpm)
        assert.equal(scaled.anchors[2]?.beat, beat)
        assertClose(getAnchorTimesS(scaled)[2]!, getAnchorTimesS(base)[2]!, 1e-6)
    }
    const fractional = makeDraft(0, [0, 137], [7.25, 120])
    const slower = edited(scaleSection(fractional, 0, 0.5, true))
    assert.equal(slower.anchors[1]?.beat, 3.625)
    assert.deepEqual(edited(scaleSection(slower, 0, 2, true)), fractional)
    const odd = makeDraft(0, [0, 120], [13, 150])
    const half = edited(scaleSong(odd, 0.5))
    assert.equal(half.anchors[0]?.bpm, 60)
    assert.equal(half.anchors[1]?.beat, 6.5)
    assertClose(getAnchorTimesS(half)[1]!, getAnchorTimesS(odd)[1]!, 1e-6)
})

test('Start Bar keeps pickups, lead-in bars and later timing', () => {
    for (const [offset, beat, expected] of [
        [8.5, 1, 7],
        [-1.7, 5, -1.2],
        [-5.52, 11, -4.02], // The beat nearest the start of the audio is 20 ms early.
    ] as const) {
        const next = edited(startBar(singleSection(offset, 120), beat, { hasContent: false }))
        assertClose(next.offset, expected)
        assert.equal(next.anchors.length, 1)
    }
    assert.equal(edited(startBar(singleSection(-1.7, 60), 1.7, { hasContent: false })).offset, 0)

    const base = makeReferenceDraft()
    const empty = edited(startBar(base, 3, { hasContent: false }))
    assertClose(empty.offset, 0.771429, 1e-6)
    assert.equal(empty.anchors[1]?.beat, 65)
    assert.equal(empty.anchors[2]?.beat, 129)
    assertClose(getAnchorTimesS(empty)[1]!, getAnchorTimesS(base)[1]!, 1e-6)

    const later = edited(startBar(base, 13, { hasContent: false }))
    assert.equal(later.offset, base.offset)
    assert.deepEqual(
        later.anchors.map((a) => a.beat),
        [0, 13, 64, 128],
    )

    const pickup = edited(startBar(base, 3, { hasContent: true }))
    assert.equal(pickup.offset, base.offset)
    assert.equal(pickup.anchors.length, 4)
    assert.equal(pickup.anchors[1]?.beat, 3)
    assert.equal(pickup.anchors[1]?.bpm, 140)
    assertClose(draftBeatToAudioS(pickup, 10), draftBeatToAudioS(base, 10), 1e-9)
    const moved = edited(startBar(pickup, 5, { hasContent: true }))
    assert.equal(moved.anchors.length, 4)
    assert.equal(moved.anchors[1]?.beat, 5)
    // Moving this marker would put the first two clicks after the break half a beat late.
    const restart = makeDraft(0, [0, 120], [34.5, 120])
    const accented = edited(startBar(restart, 36.5, { hasContent: false }))
    assert.deepEqual(
        accented.anchors.map((a) => a.beat),
        [0, 34.5, 36.5],
    )
    // A detected beat a few milliseconds late must not create a tiny extra bar.
    const here = { ok: false, reason: 'alreadyBarStart' }
    assert.deepEqual(startBar(base, 4, { hasContent: false }), here)
    assert.deepEqual(startBar(base, 0.008, { hasContent: false }), here)
    assert.deepEqual(startBar(base, -0.002, { hasContent: false }), here)
    assert.deepEqual(startBar(base, 8.008, { hasContent: true }), here)
    assert.equal(
        edited(startBar(base, 8.008, { hasContent: true, snap: false })).anchors[1]?.beat,
        8.008,
    )
})

test('Align to Whole Beat keeps the marker time and changes only the preceding BPM', () => {
    const draft = makeDraft(0.15625, [0, 120], [3.5, 105], [4.2, 150], [8.2, 180])
    const times = getAnchorTimesS(draft)
    for (const lock of [false, true]) {
        const result = edited(alignWholeBeat(draft, 2, lock))
        const after = getAnchorTimesS(result)
        assertClose(after[2]!, times[2]!)
        assertClose(after[3]!, times[3]! + (lock ? 0 : 0.08))
        assert.deepEqual(
            result.anchors.map((a) => a.beat),
            [0, 3.5, 4, lock ? 8 : 8.2],
        )
        assertClose(result.anchors[1]!.bpm, 75)
        assert.equal(result.anchors[2]!.bpm, 150)
    }
})

test('Align to Whole Beat uses the closest beat with room for the marker', () => {
    const short = makeDraft(0, [0, 120], [8, 120], [8.2, 150], [9, 90])
    const aligned = edited(alignWholeBeat(short, 2, true))
    assert.deepEqual(
        aligned.anchors.map((a) => a.beat),
        [0, 8, 9, 9.8],
    )
    assertClose(aligned.anchors[1]!.bpm, 600)
    assertClose(getAnchorTimesS(aligned)[2]!, getAnchorTimesS(short)[2]!)
    assert.equal(alignWholeBeat(short, 2, false).ok, false)

    const close = makeDraft(0, [0, 120], [7.99, 120], [8.15, 150])
    assert.equal(edited(alignWholeBeat(close, 2, false)).anchors[2]?.beat, 9)
    const before = makeDraft(0, [0, 120], [7.8, 150], [8, 90])
    assert.equal(edited(alignWholeBeat(before, 1, false)).anchors[1]?.beat, 7)

    const tiny = makeDraft(0, [0, 120], [4.99, 60], [4.999, 150])
    assert.equal(edited(alignWholeBeat(tiny, 2, false)).anchors[2]?.beat, 6)
    const end = makeDraft(0, [0, 120], [maxBeat - 0.02, 60], [maxBeat - 0.01, 150])
    assert.equal(alignWholeBeat(end, 2, false).ok, false)
    assert.deepEqual(alignWholeBeat(makeDraft(0, [0, 9000], [0.6, 150]), 1, false), {
        ok: false,
        reason: 'bpmRange',
    })
})

test('Align Bar moves the nearest barline to the playhead and keeps every beat', () => {
    const base = makeReferenceDraft()
    const target = draftBeatToAudioS(base, 4) + 0.015
    const aligned = edited(alignBar(base, 0, target, false))
    assertClose(draftBeatToAudioS(aligned, 4), target, 1e-9)
    const beats = aligned.anchors.map((a) => a.beat)
    assert.deepEqual(beats, [0, 64, 128])
})

test('Align Bar moves the section by the requested amount and keeps later start times', () => {
    const draft = makeDraft(0, [0, 120], [16, 120], [32, 120])
    for (const index of [0, 1]) {
        for (const bar of [0, 1, 3]) {
            const target = 8 * index + 2 * bar + 0.1
            const aligned = edited(alignBar(draft, index, target, true))
            assertClose(draftBeatToAudioS(aligned, 16 * index + 4 * bar), target)
            assertClose(getAnchorTimesS(aligned)[index]!, 8 * index + 0.1)
            assertClose(aligned.anchors[index]!.bpm, 120)
            assertClose(aligned.anchors[index + 1]!.beat, 16 * (index + 1) - 0.2)
            assertClose(getAnchorTimesS(aligned)[index + 1]!, 8 * (index + 1))
            assertClose(getAnchorTimesS(aligned)[2]!, 16)
        }
    }
})

test('Align Bar includes section starts before the first bar and after a short bar', () => {
    const draft = makeDraft(3, [0, 120], [5, 150], [21, 150])
    const first = edited(alignBar(draft, 0, 0.5, false))
    assertClose(first.offset, 0.5)
    const next = edited(alignBar(draft, 0, 5.49, true))
    assertClose(next.offset, 3)
    assertClose(getAnchorTimesS(next)[1]!, 5.49)
    assertClose(next.anchors[0]!.bpm, 300 / 2.49)
    assertClose(next.anchors[1]!.bpm, 150)
    assertClose(getAnchorTimesS(next)[2]!, 11.9)
})

test('dragging the last barline stops 1 ms before the next locked start', () => {
    const draft = makeDraft(0, [0, 120], [8, 140])
    const end = getBarlineTimeBounds(draft, 0, 4, true)!.maxTimeS
    assert.equal(end, 3.999)
    const next = edited(dragBarline(draft, 0, 4, end, true))
    assertClose(draftBeatToAudioS(next, 4), end)
    assert.ok(next.anchors[1]!.beat > 4)
    assertClose(getAnchorTimesS(next)[1]!, 4)
})

test('a 1 ms barline drag stretches the section even near a whole beat', () => {
    const draft = makeDraft(0, [0, 120], [8, 140])
    const next = edited(dragBarline(draft, 0, 4, 2.001, true))
    assertClose(draftBeatToAudioS(next, 4), 2.001, 1e-12)
    assertClose(getAnchorTimesS(next)[1]!, 4, 1e-12)
    assert.ok(next.anchors[1]!.beat < 8)
})

test('edit limits and bounds reject invalid edits cleanly', () => {
    const base = makeReferenceDraft()
    assert.deepEqual(deleteSection(base, 0, false), { ok: false, reason: 'firstSection' })
    assert.deepEqual(setBeat(base, 0, 1, false), { ok: false, reason: 'firstSection' })
    assert.deepEqual(setBeat(base, 1, 0, false), { ok: false, reason: 'previousSection' })
    assert.deepEqual(setBeat(base, 1, 128, false), { ok: false, reason: 'nextSection' })
    assert.deepEqual(setBpm(base, 0, 0.5, false), { ok: false, reason: 'bpmRange' })
    assert.deepEqual(addSection(base, 64), { ok: false, reason: 'sameBeat' })
    assert.deepEqual(addSection(base, 0), { ok: false, reason: 'sameBeat' })
    assert.deepEqual(addSection(base, -1), { ok: false, reason: 'beatRange' })
    assert.deepEqual(setTime(base, 1, 1.2, false), { ok: false, reason: 'previousSection' })
    assert.deepEqual(setMeter(base, 0, 0), { ok: false, reason: 'beatRange' })

    const end = getAnchorTimesS(base)[2]!
    assert.deepEqual(setTime(base, 1, end, true), { ok: false, reason: 'nextSection' })
    assert.deepEqual(dragBarline(base, 1, 96, end, true), { ok: false, reason: 'nextSection' })
})

const twoChanges = mapResult(
    makeResult([
        makeSection({ end_s: 20 }),
        makeSection({ start_s: 20, end_s: 40, bpm: 150, change_kind: 'step' }),
        makeSection({ start_s: 40, end_s: 60, bpm: 180, change_kind: 'step' }),
    ]),
)

test('two tempo changes can be accepted in either order without moving the next section', () => {
    const base = makeDraft(0, [0, 120], [120, 120])
    for (const first of [0, 1]) {
        const done = acceptBoth(twoChanges, base, first)
        const times = getAnchorTimesS(done)
        assert.equal(times.length, 4)
        for (const [i, bpm] of [120, 150, 180, 120].entries())
            assertClose(done.anchors[i]!.bpm, bpm, 1e-6)
        for (const [i, time] of [0, 20, 40, 60].entries()) assertClose(times[i]!, time, 1e-6)
    }
})

test('a rough starting tempo does not change the beat count between two marked times', () => {
    const base = makeDraft(0, [0, 100], [(20.002 * 100) / 60, 100], [(39.998 * 100) / 60, 180])
    for (const first of [0, 1]) {
        const done = acceptBoth(twoChanges, base, first)
        assert.deepEqual(
            done.anchors.map((a) => a.beat),
            [0, 40, 90],
        )
        const times = getAnchorTimesS(done)
        assertClose(times[1]!, 20.002)
        assertClose(times[2]!, 39.998)
    }
})

test('dragging from between beats never moves the marker against the pointer', () => {
    const draft = makeDraft(0, [0, 120], [8.04, 150])
    const drag = { pointerType: 'mouse', pxPerSecond: 100, startTimeS: 4.02 } as const
    for (const target of [1, 'detected'] as const) {
        const input = {
            draft,
            drag,
            gridSectionIndex: 0,
            config: { enabled: true, target },
            beatPeakTimes: Float64Array.of(4, 4.16, 4.5),
        }
        let previous = -Infinity
        for (let x = -15; x <= 60; x++) {
            const timeS = drag.startTimeS + x / drag.pxPerSecond
            const moved = snapForBeatEdit({ ...input, timeS })
            assert.ok(moved.timeS >= previous)
            assertClose(moved.beat, moved.timeS * 2)
            if (x === 0) assert.equal(moved.timeS, drag.startTimeS)
            if (x === 12) assertClose(moved.timeS, target === 'detected' ? 4.16 : 4.14)
            if (x === 21) assertClose(moved.timeS, 4.23)
            if (x === 45) assertClose(moved.timeS, 4.5)
            previous = moved.timeS
        }
    }
})

test('Add uses only the selected targets and keeps a restart between them', () => {
    const input = {
        draft: singleSection(0, 120),
        timeS: 1.26,
        config: { enabled: true, target: 2 },
        beatPeakTimes: Float64Array.of(1.29),
    } as const
    assert.equal(snapForBeatEdit(input).beat, 2.5)
    assert.equal(snapForBeatEdit({ ...input, timeS: 1.32 }).beat, 2.64)
    assert.equal(snapForTimeEdit(input), input.timeS)
    const detected = { ...input, config: { enabled: true, target: 'detected' } } as const
    assert.equal(snapForBeatEdit(detected).beat, 2.58)
    assert.equal(snapForTimeEdit(detected), 1.29)
    assert.equal(snapForBeatEdit({ ...detected, timeS: 1.5 }).beat, 3)
    assert.equal(snapForBeatEdit({ ...detected, bypass: true }).timeS, input.timeS)
})

test('the note strip shows chords once at their original audio times', () => {
    const state = chartState([[note(0), note(4)], [note(4)]], {
        bpms: [{ beat: 0, bpm: 120, meter: 4 }],
    })
    state.bgm.offset = 0.2
    assert.deepEqual(summarizePositions(readTimingPositions(state)).noteTimesS, [0.2, 2.2])
})

test('Undo and Redo select the affected section, even after a selection change', () => {
    const d0 = singleSection(0, 120)
    const history = createTimingDraftHistory(d0, [], 'a0', 3)
    const added = addSection(d0, 8)
    assert.ok(added.ok)
    const id = added.selectedId
    assert.equal(history.commit(added.draft, id), true)
    assert.equal(history.commit(added.draft, id), false)
    const faster = edited(setBpm(added.draft, 0, 140, false))
    history.commit(faster, 'a0', 'a0')
    assert.deepEqual(history.undo(), { draft: added.draft, selectedId: 'a0', positions: [] })
    assert.deepEqual(history.undo(), { draft: d0, selectedId: 'a0', positions: [] })
    assert.equal(history.canUndo(), false)
    assert.deepEqual(history.redo(), { draft: added.draft, selectedId: id, positions: [] })
    assert.deepEqual(history.redo(), { draft: faster, selectedId: 'a0', positions: [] })
    const slow = edited(setBpm(faster, 1, 100, false))
    history.commit(slow, id, id)
    assert.equal(history.undo()?.selectedId, id)
    assert.equal(history.undo()?.selectedId, 'a0')
    assert.equal(history.undo(), null)
    history.commit(faster, 'a0')
    assert.equal(history.canRedo(), false)
})

test('Tap estimates BPM and sets the delay before clicks resume', () => {
    const taps = [0, 0.402, 0.799, 1.601, 2.0, 2.398, 2.801]
    const est = computeTapTempoEstimate(taps)
    assert.ok(est)
    assertClose(est.bpm, 150, 0.5)
    assert.equal(est.snappedBpm, 150)

    assert.equal(computeTapClickReturnDelayS([]), 1.5)
    assertClose(computeTapClickReturnDelayS([60 / 140, 60 / 140]), (2.5 * 60) / 140, 1e-6)
    assert.equal(computeTapClickReturnDelayS([0.1, 0.1]), 0.6)
    assert.equal(computeTapClickReturnDelayS([1.5, 1.5]), 2.4)

    const session = createTapTempoSession()
    const first = session.tap({ wallTimeS: 1.0, unwrappedAudioS: 0.5 })
    assert.equal(first.isNewSession, true)
    assert.equal(first.clickReturnDelayS, 1.5)

    const second = session.tap({ wallTimeS: 1.5, unwrappedAudioS: 1.0 })
    assert.equal(second.isNewSession, false)
    assertClose(second.clickReturnDelayS, 1.25, 1e-6)

    session.reset()
    assert.equal(session.isActive(), false)
})

test('Tap keeps 80 BPM at quarter speed and uses wall time while paused', () => {
    const session = createTapTempoSession()
    const tap = (wallTimeS: number, playing = true) =>
        session.tap({
            wallTimeS,
            unwrappedAudioS: playing ? wallTimeS / 4 : null,
            playbackRate: 0.25,
        })

    const first = tap(0)
    assert.equal(first.clickReturnDelayS, 6)
    assert.equal(first.resetDelayS, 10)
    const second = tap(3)
    assert.equal(second.estimate?.snappedBpm, 80)
    assert.equal(second.clickReturnDelayS, 7.5)
    assert.equal(tap(6).tapCount, 3)
    assert.equal(tap(17).isNewSession, true)

    const paused = tap(18, false)
    assert.equal(paused.isNewSession, true)
    assert.equal(paused.clickReturnDelayS, 1.5)
    assert.equal(paused.resetDelayS, 2.5)
    assert.equal(tap(18.5, false).estimate?.snappedBpm, 120)
    assert.equal(tap(21.5, false).isNewSession, true)

    assert.equal(computeTapClickReturnDelayS([0.04], 0.25), 0.6)
    assert.equal(computeTapClickReturnDelayS([1.5], 0.25), 9.6)
})

// 120 BPM for 24 beats followed by 150 BPM for 30 beats.
const changeBeats = [...pulses(24, 0.1, 0.5), ...pulses(30, 12.1, 0.4)]
const changeBars = downbeats(changeBeats)
const changeJoin = { kind: 'exact_beats', beats: '24' } as const
const changeResult = {
    ...makeResult([
        makeSection({
            start_s: 0.1,
            end_s: 12.1,
            bar_starts_s: changeBars.slice(0, 6),
            join_to_next: { ...changeJoin, half_beats: 48 },
        }),
        makeSection({
            start_s: 12.1,
            end_s: 24,
            bpm: 150,
            bar_starts_s: changeBars.slice(6),
            join_from_previous: changeJoin,
            change_kind: 'step',
        }),
    ]),
    beats: changeBeats,
    downbeats: changeBars,
}
const detectedChange = mapResult(changeResult)

test('the cache releases the analysis for an audio buffer when cleared', () => {
    const model = makeModel(24, changeBeats, changeBars)
    assert.ok(model.beatPeakTimes.length >= 45)

    const fakeAudioBuffer = {} as AudioBuffer
    assert.equal(hasCachedTimingModel(fakeAudioBuffer), false)
    setCachedTimingModel(fakeAudioBuffer, model)
    assert.equal(getCachedTimingModel(fakeAudioBuffer), model)
    clearCachedTimingModel(fakeAudioBuffer)
    assert.equal(hasCachedTimingModel(fakeAudioBuffer), false)
})

const singleDraft = singleSection(0, 100)
const twoSecDraft = makeDraft(0.1, [0, 120], [24, 120])

test('Detect fills a blank chart or a draft that still matches the previous detection', () => {
    const blank = singleSection(0, 60)
    assert.equal(canAutoReplaceDraftOnDetect(blank, false), true)
    assert.equal(canAutoReplaceDraftOnDetect({ ...blank, offset: 0.1 }, false), false)
    assert.equal(canAutoReplaceDraftOnDetect(singleDraft, false), false)
    assert.equal(canAutoReplaceDraftOnDetect(singleDraft, true), false)
    assert.equal(canAutoReplaceDraftOnDetect(twoSecDraft, false), false)
    assert.equal(canAutoReplaceDraftOnDetect(twoSecDraft, true, twoSecDraft), true)
})

test('a meter correction keeps the section time and disappears after use', () => {
    const wrongMeter = makeDraft(0.1, [0, 120], [24, 150, 3])
    const correction = buildTimingSuggestions(detectedChange, wrongMeter).find(
        (s) => s.updatesSectionIndex === 1,
    )
    assert.ok(correction)
    assert.equal(correction.meter, 4)
    const changed = edited(useTimingSuggestion(wrongMeter, correction))
    assert.deepEqual(changed.anchors[1], { id: 'a1', beat: 24, bpm: 150, meter: 4 })
    assert.ok(!buildTimingSuggestions(detectedChange, changed).some((s) => s.id === correction.id))
})

test('a suggestion keeps the existing meter if the section has no downbeat peaks', () => {
    // Without downbeat peaks in section 2, keep the three beats per bar already there.
    const weakMap = mapResult(changeResult, changeBars.slice(0, 6))
    const authored = makeDraft(0.1, [0, 120, 3], [24, 150, 3])
    const corrections = buildTimingSuggestions(weakMap, authored)
    assert.deepEqual(
        corrections.map((s) => s.updatesSectionIndex),
        [0],
    )
    const drift = makeDraft(0.1, [0, 120], [24, 149, 3])
    const tempo = buildTimingSuggestions(weakMap, drift).find((s) => s.updatesSectionIndex === 1)
    assert.equal(tempo?.bpm, 150)
    assert.equal(tempo?.meter, 3)
    assert.equal(tempo?.meterChanged, false)

    // A new section can use four beats per bar even when we take it first.
    const initial = singleSection(0.1, 120, 3)
    const [firstRow, secondRow] = buildTimingSuggestions(weakMap, initial)
    assert.ok(firstRow && secondRow)
    const dismissedIds = new Set([firstRow.id])
    assert.deepEqual(buildTimingSuggestions(weakMap, initial, { dismissedIds }), [secondRow])
    for (const first of [0, 1]) {
        const done = acceptBoth(weakMap, initial, first)
        assert.deepEqual(
            done.anchors.map((a) => a.meter),
            [4, 4],
        )
    }
})

test('Detect keeps an entered meter until it can measure three bars', () => {
    const draft = singleSection(0.1, 118, 5)
    for (const count of [1, 2, 3, 4]) {
        const map = mapResult(changeResult, changeBars.slice(0, count))
        const [first] = buildTimingSuggestions(map, draft)
        assert.equal(first?.meter, count < 4 ? 5 : 4, `${count} downbeats`)
    }
    // Alternating bars of three and five beats, with and without a single bar of four.
    for (const bars of [
        [0.1, 1.6, 4.1, 5.6, 8.1],
        [0.1, 1.6, 4.1, 6.1, 7.6, 10.1],
    ]) {
        assert.equal(buildTimingSuggestions(mapResult(changeResult, bars), draft)[0]?.meter, 5)
    }
})

test('Detect keeps 3.5 beats per bar and aligns the offset to the nearest beat', () => {
    const draft = singleSection(1.9, 118, 3.5)
    for (const map of [mapResult(changeResult, []), detectedChange]) {
        const [first] = buildTimingSuggestions(map, draft)
        assert.ok(first)
        assert.equal(first.meter, 3.5)
        assertClose(first.timeS, 2.1, 0.001)
    }
})

test('with too few downbeats, Fit and Detect keep the beat nearest the entered offset', () => {
    const draft = singleSection(0.57, 118)
    for (const marks of [[], changeBars.slice(0, 3)]) {
        const model = makeModel(12, changeBeats.slice(0, 24), marks, changeResult)
        const fit = previewFitSectionWithModel(draft, 0, model, 12)
        assert.ok(fit.ok)
        assertClose(fit.previewDraft.offset, 0.6, 0.005)
        const [first] = buildTimingSuggestions(mapDetectedTiming(model, 12), draft)
        assert.ok(first)
        assertClose(first.timeS, 0.6, 0.005)
    }
})

test('Detect does not offer a change twice when a pickup moves the section start', () => {
    const shifted = {
        ...changeResult,
        change_candidates: [makeCandidate(11.1, 150, { accepted: true })],
    }
    const rows = buildTimingSuggestions(mapResult(shifted), twoSecDraft)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.updatesSectionIndex, 1)
    assert.equal(rows[0]?.timeS, 12.1)
})

test('Fit adjusts the first offset and preserves locked section times', () => {
    const steadyModel = makeModel(12, changeBeats.slice(0, 24), changeBars.slice(0, 6))
    const singlePreview = previewFitSectionWithModel(singleDraft, 0, steadyModel, 12)
    assert.ok(singlePreview.ok)
    assertClose(singlePreview.fittedBpm, 120, 0.5)
    assertClose(singlePreview.previewDraft.offset, 0.1, 0.025)
    assert.equal(singlePreview.matchedBeats, 24)

    const threeSecDraft = makeDraft(0.1, [0, 120], [24, 135], [45.6, 150])
    const model = makeModel(24, changeBeats, changeBars)
    const interiorPreview = previewFitSectionWithModel(threeSecDraft, 1, model, 24, {
        lockLaterSections: true,
    })
    assert.ok(interiorPreview.ok)
    assert.equal(interiorPreview.sectionIndex, 1)
    assertClose(interiorPreview.fittedBpm, 150, 0.6)
    assertClose(getAnchorTimesS(interiorPreview.previewDraft).at(-1)!, 21.7, 1e-6)
    assert.equal(interiorPreview.previewDraft.anchors[2]?.beat, 48)
})

test('Fit and Use recover the same pulse after marking a change under a rough tempo', () => {
    const beats = [...pulses(16, 0.1, 0.5), ...pulses(20, 8.1, 0.4)]
    const result = makeResult([
        makeSection({ start_s: 0.1, end_s: 8.1 }),
        makeSection({ start_s: 8.1, end_s: 16.1, bpm: 150, change_kind: 'step' }),
    ])
    const model = makeModel(16.1, beats, downbeats(beats), result)
    const map = mapDetectedTiming(model, 16.1)
    const rough = singleSection(0.1, 100)
    const later = buildTimingSuggestions(map, rough).at(-1)!
    const manual = edited(addSection(rough, draftAudioSToBeat(rough, 8.1)))
    for (const draft of [manual, edited(useTimingSuggestion(rough, later))]) {
        const first = buildTimingSuggestions(map, draft)[0]!
        const fit = previewFitSectionWithModel(draft, 0, model, 16.1, { lockLaterSections: true })
        assert.ok(fit.ok)
        for (const next of [fit.previewDraft, edited(useTimingSuggestion(draft, first))]) {
            assert.deepEqual(
                next.anchors.map((a) => a.beat),
                [0, 16],
            )
            assert.deepEqual(
                generateDraftPreviewBeats(next, 8.1).map((b) => b.timeS),
                beats.slice(0, 17),
            )
        }
    }
})

test('Fit counts missed clicks and unused peaks when the tempo is wrong', () => {
    const beats = pulses(16, 0.1, 0.5)
    const model = makeModel(8, beats, [])
    for (const [bpm, clicks, matches] of [
        [60, 8, 8],
        [120, 16, 16],
        [240, 32, 16],
    ] as const) {
        const draft = singleSection(0.1, bpm)
        const fit = checkFitWithModel(draft, 0, model, 8)
        assert.equal(fit.matchedBeats, matches)
        assert.ok(fit.medianErrorMs !== null && fit.medianErrorMs < 1)
        assert.equal(fit.clickCount, clicks)
        assert.equal(fit.peakCount, 16)
    }

    // At 117.5 BPM each click falls another 10.6 ms behind the 120 BPM track.
    const drifting = checkFitWithModel(singleSection(0.1, 117.5), 0, model, 8)
    assert.equal(drifting.matchedBeats, 5)
    assertClose(drifting.medianErrorMs ?? 0, 21.3, 1)
})

test('a beat 80 ms late does not count as a click that lines up', () => {
    const beats = Array.from({ length: 16 }, (_, i) => 0.1 + i * 0.5 + (i >= 8 ? 0.08 : 0))
    const model = makeModel(8, beats, [])
    const draft = singleSection(0.1, 120)
    assert.equal(checkFitWithModel(draft, 0, model, 8).matchedBeats, 8)
})

test('two nearby clicks cannot both match the same peak or borrow one from the next section', () => {
    const draft = makeDraft(0.1, [0, 120, 0.25], [2, 120])
    const model = makeModel(2, [0.2, 0.7, 1.1, 1.6], [])
    const fit = checkFitWithModel(draft, 0, model, 2)
    assert.equal(fit.matchedBeats, 2)
    assert.equal(fit.clickCount, 8)
    assert.equal(fit.peakCount, 2)
    assertClose(fit.medianErrorMs ?? 0, 25, 1)
})

test('Fit keeps a slow tempo when the peaks and the entered BPM agree', () => {
    const beats = pulses(16, 0.1, 1)
    const output = makeSyntheticLogits(16, beats, [])
    // The weaker sounds halfway between beats fall below the peak threshold.
    const offbeats = makeSyntheticLogits(
        16,
        beats.map((t) => t + 0.5),
        [],
    )
    const strong = output.logits.beat
    const weak = offbeats.logits.beat
    for (let i = 0; i < strong.length; i++) strong[i] = Math.max(strong[i]!, weak[i]! - 5)
    const model = buildCachedTimingModel(output)
    assert.equal(model.beatPeakTimes.length, beats.length)
    const draft = singleSection(0.1, 59.4)
    const fit = previewFitSectionWithModel(draft, 0, model, 16)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 60, 0.02)
})

test('suggestions skip the matching section and keep only the undismissed changes', () => {
    const draft = singleSection(0, 120)
    const rows = buildTimingSuggestions(twoChanges, draft)
    assert.deepEqual(
        rows.map((row) => row.timeS),
        [20, 40],
    )
    const dismissed = new Set([rows[0]!.id])
    assert.deepEqual(buildTimingSuggestions(twoChanges, draft, { dismissedIds: dismissed }), [
        rows[1],
    ])
})

test('Detect checks the opening offset and the drift at the end of the section', () => {
    const entered = singleSection(0.19, 119.95)
    const map = (end_s: number) => mapResult(makeResult([makeSection({ start_s: 0.15, end_s })]))
    const short = map(8)
    assert.deepEqual(buildTimingSuggestions(short, singleSection(0.17, 120)), [])
    assert.equal(buildTimingSuggestions(short, singleSection(0.19, 120))[0]?.timeS, 0.15)

    const withNotes = { ...short, firstObjectS: 1 }
    assert.deepEqual(buildTimingSuggestions(withNotes, entered), [])
    const long = { ...map(180), firstObjectS: 1 }
    const [fix] = buildTimingSuggestions(long, entered)
    assert.ok(fix)
    const accepted = edited(useTimingSuggestion(entered, fix))
    assertClose(draftBeatToAudioS(accepted, 358), 179.15)
    assert.deepEqual(buildTimingSuggestions(long, accepted), [])
})

test('Detect skips changes before beat zero until the offset moves earlier', () => {
    const changes = (offset: number) =>
        buildTimingSuggestions(twoChanges, singleSection(offset, 120))
            .filter((suggestion) => suggestion.updatesSectionIndex !== 0)
            .map((suggestion) => suggestion.timeS)
    assert.deepEqual(changes(45), [])
    assert.deepEqual(changes(25), [40])
    assert.deepEqual(changes(0), [20, 40])
})

test('a step or restart keeps its time and 3.5 beats per bar in either review order', () => {
    for (const [bpm, time, kind] of [
        [60, 7, 'step'],
        [119.2, 6, 'step'],
        [119.9, 6, 'step'],
        [119.8, 1, 'step'],
        [119.2, 8.008, 'restart'],
    ] as const) {
        const result = makeResult([
            makeSection({ end_s: time }),
            makeSection({ start_s: time, end_s: 12, bpm: 144, change_kind: kind }),
        ])
        const detected = mapResult(result, [0, 2, 4, 6, 8, 10])
        const draft = singleSection(0, bpm, 3.5)
        const rows = buildTimingSuggestions(detected, draft)
        assert.deepEqual(
            rows.map((row) => row.timeS),
            [0, time],
            `${bpm} BPM, ${time} s`,
        )
        for (const index of [0, 1]) {
            const done = acceptBoth(detected, draft, index)
            assertClose(getAnchorTimesS(done).at(-1)!, time, 1e-5, `${bpm} BPM, row ${index} first`)
            assertClose(done.anchors[0]!.bpm, 120)
            assertClose(done.anchors.at(-1)!.bpm, 144)
            assert.ok(done.anchors.every((a) => a.meter === 3.5 && Number.isInteger(a.beat)))
        }
    }
})

test('Fit replaces the short adjustment on either side of a detected change', () => {
    const beats = [...pulses(16, 0, 0.5), ...pulses(20, 8, 0.4)]
    const model = makeModel(16, beats, downbeats(beats))
    // Either the opening tempo is off or the change starts late.
    for (const [bpm, start, index] of [
        [121.5, 8, 0],
        [120, 8.09, 2],
    ] as const) {
        const { draft } = mapResult(
            makeResult([
                makeSection({ bpm, end_s: start }),
                makeSection({ start_s: start, bpm: 150, change_kind: 'step' }),
            ]),
        )
        assert.equal(draft.anchors.length, 3)
        const fit = previewFitSectionWithModel(draft, index, model, 16, { lockLaterSections: true })
        assert.ok(fit.ok)
        assert.deepEqual(
            fit.previewDraft.anchors.map((a) => a.beat),
            [0, 16],
        )
        assertClose(getAnchorTimesS(fit.previewDraft)[1]!, 8)
    }
})

test('a small tempo adjustment keeps the last bar of a 3.5-beat grid in phase', () => {
    const map = mapResult(
        makeResult([
            makeSection({ end_s: 7.015 }),
            makeSection({ start_s: 7.015, bpm: 150, change_kind: 'step' }),
        ]),
    )
    const draft = singleSection(0, 120, 3.5)
    const [change] = buildTimingSuggestions(map, draft)
    assert.ok(change)
    const used = edited(useTimingSuggestion(draft, change))
    const clicks = generateDraftPreviewBeats(used, 7.015).slice(-5)
    for (const [i, t] of [5.25, 5.75, 6.25, 6.75, 7.015].entries())
        assertClose(clicks[i]!.timeS, t, 0.015)
})

test('a pickup and the first full 3.5-beat bar share the same tempo', () => {
    const result = makeResult([
        makeSection({ end_s: 8 }),
        makeSection({
            start_s: 8,
            bpm: 240,
            beats_per_bar: '7',
            pickup_beats: 2,
            first_bar_s: 8.5,
            change_kind: 'step',
        }),
    ])
    const detected = mapResult(result, [8.5, 10.25, 12, 13.75])
    const draft = singleSection(0, 120, 3.5)
    assert.deepEqual(
        buildTimingSuggestions(detected, draft).map(({ timeS, bpm }) => [timeS, bpm]),
        [
            [8, 120],
            [8.5, 120],
        ],
    )
})

test('Use keeps a restart 40 ms after the half beat', () => {
    const join = { kind: 'by_time', beats: 16.58 } as const
    const result = makeResult([
        makeSection({ start_s: 0.1, end_s: 8.39, join_to_next: join }),
        makeSection({ start_s: 8.39, end_s: 24, join_from_previous: join, change_kind: 'restart' }),
    ])
    const detected = mapResult(result, changeBars)
    const draft = singleSection(0.1, 120)
    const [restart] = buildTimingSuggestions(detected, draft)
    assert.ok(restart)
    assertClose(restart.timeS, 8.39)
    const used = edited(useTimingSuggestion(draft, restart))
    assert.deepEqual(
        used.anchors.map((a) => a.beat),
        [0, 16, 17],
    )
    assertClose(getAnchorTimesS(used).at(-1)!, restart.timeS)
    assert.deepEqual(buildTimingSuggestions(detected, used), [])
})

test('a tempo correction shows and keeps a hand-aligned boundary in fractional meter', () => {
    const draft = makeDraft(0.1, [0, 120], [24.08, 148, 3.5])
    const [correction] = buildTimingSuggestions(detectedChange, draft)
    assert.ok(correction)
    assertClose(correction.timeS, 12.14)
    const used = edited(useTimingSuggestion(draft, correction))
    assert.deepEqual(used.anchors[1], { ...draft.anchors[1], bpm: 150 })
    assertClose(getAnchorTimesS(used)[1]!, 12.14)
})

test('a chart that skips the intro uses the tempo at beat zero', () => {
    const draft = singleSection(18.5, 148)
    const rows = buildTimingSuggestions(detectedChange, draft)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.bpm, 150)
    const used = edited(useTimingSuggestion(draft, rows[0]!))
    assertClose(used.offset, 18.5)
    assert.deepEqual(buildTimingSuggestions(detectedChange, used), [])
})

test('a pickup just before a tempo change keeps its offset', () => {
    const draft = singleSection(11.9, 118)
    const [first] = buildTimingSuggestions(detectedChange, draft)
    assert.ok(first)
    assert.equal(first.updatesSectionIndex, 0)
    assert.equal(first.timeS, draft.offset)
    const used = edited(useTimingSuggestion(draft, first))
    assert.equal(used.offset, draft.offset)
    assert.equal(used.anchors[0]?.bpm, 120)
})

test('Use skips an incompatible BPM when there is no room before a locked marker', () => {
    const draft = makeDraft(0.1, [0, 120], [24, 148], [24 + (0.409 * 148) / 60, 120])
    assert.deepEqual(buildTimingSuggestions(detectedChange, draft), [])
})

test('Detect skips changes that would move a locked section past the last beat', () => {
    const draft = makeDraft(0.1, [0, 100], [maxBeat, 120])
    assert.deepEqual(buildTimingSuggestions(detectedChange, draft), [])
})

test('Add stops at the next section, but moving it extends the previous grid', () => {
    const draft = makeDraft(0, [0, 120], [3.75, 60])
    const input = { draft, timeS: 1.86, config: { enabled: true, target: 1 } } as const
    assert.equal(snapForBeatEdit(input).beat, 3.75)
    const moved = snapForBeatEdit({ ...input, timeS: 1.98, gridSectionIndex: 0 })
    assert.equal(moved.beat, 4)
    assert.equal(moved.timeS, 2)
})

test('a two-bar loop follows the tempo and meter across a section boundary', () => {
    const draft = makeDraft(0, [0, 120], [4, 180, 3], [10, 120])
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 12), { startS: 0, endS: 3 })
    const pickup = {
        ...draft,
        offset: -0.25,
        anchors: [draft.anchors[0]!, { ...draft.anchors[1]!, beat: 1.5 }],
    }
    assert.deepEqual(computeLoopRangeForAnchor(pickup, 0, 12), { startS: 0.5, endS: 2.5 })
})

test('computeLoopRangeForAnchor clamps strictly to [0, durationS] and disables below 0.1 s', () => {
    const draft = singleSection(0, 120)
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 10, 2.5), { startS: 2, endS: 6 })
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 3, 0.2), { startS: 0, endS: 3 })
    assert.equal(computeLoopRangeForAnchor(draft, 0, 0.05, 0), null)
    assert.equal(computeLoopRangeForAnchor(draft, 0, 8, 8), null)
})

test('overlapping scheduler windows play each click once across three laps', () => {
    const beats = generateDraftPreviewBeats(singleSection(0, 120), 10)
    beats.splice(12, 0, { timeS: 5.985, kind: 'beat' })
    for (const rate of [0.25, 1]) {
        const watermark = { lap: -1, beatIndex: -1 }
        const end = 10 + 12 / rate
        const clicks = []
        for (let t = 10; t < end; t += 0.03) {
            clicks.push(
                ...planBpmPreviewClicks({
                    beats,
                    durationS: 10,
                    epochContextStart: 10,
                    epochAudioStart: 2,
                    rate,
                    loop: { startS: 2, endS: 6 },
                    windowStartCtx: t,
                    windowEndCtx: Math.min(end, t + 0.12),
                    watermark,
                }),
            )
        }

        // At quarter speed the last click sounds 60 ms before the loop repeats.
        const perLap = rate === 1 ? 8 : 9
        assert.equal(clicks.length, perLap * 3, `${rate}×`)
        for (const [i, click] of clicks.entries()) {
            const lap = Math.floor(i / perLap)
            const position = i % perLap
            const offset = position === 8 ? 3.985 : position * 0.5
            assertClose(click.when, 10 + (lap * 4 + offset) / rate, 1e-6)
            assert.equal(click.lap, lap)
            assert.equal(click.kind, position === 0 || position === 4 ? 'bar' : 'beat')
        }
    }
})

test('resetting the scheduler resumes clicks after halving the tempo during playback', () => {
    const watermark: PreviewClickWatermark = { lap: -1, beatIndex: -1 }
    const schedule = (bpm: number, windowStartCtx: number, windowEndCtx: number) =>
        planBpmPreviewClicks({
            beats: generateDraftPreviewBeats(singleSection(0, bpm), 70),
            durationS: 70,
            epochContextStart: 0,
            epochAudioStart: 0,
            rate: 1,
            loop: null,
            windowStartCtx,
            windowEndCtx,
            watermark,
        })
    assert.equal(schedule(180, 59.95, 60.5).length, 2)
    assert.equal(schedule(90, 60.5, 62).length, 0)

    watermark.lap = -1
    watermark.beatIndex = -1
    const resumed = schedule(90, 60.5, 62)
    assert.equal(resumed.length, 2)
    assertClose(resumed[0]!.when, 60 + 2 / 3)
    assertClose(resumed[1]!.when, 60 + 4 / 3)
})

test('zooming out reduces subdivisions to beats, bars and then every second bar', () => {
    // At 120 BPM each second contains two beats.
    assert.equal(computeActiveGridStepBeats(120, 4, 2, 80), 0.5)
    assert.equal(computeActiveGridStepBeats(120, 4, 4, 80), 1)
    assert.equal(computeActiveGridStepBeats(120, 4, 1, 80), 1)
    const steps = [64, 63, 16, 15, 5, 4].map((zoom) => computeActiveGridStepBeats(120, 4, 2, zoom))
    assert.deepEqual(steps, [0.5, 1, 1, 4, 4, 8])
})

test('the model view samples calibrated probabilities at the nearest frame and its tempo row', () => {
    const output = makeSyntheticLogits(0.18, [0.06], [0.08])
    const { beat, bar } = output.logits
    const remaining = 0.25 / (TEMPO_CLASSES - 1)
    output.tempoProbabilities.fill(remaining, TEMPO_CLASSES)
    output.tempoProbabilities[TEMPO_CLASSES + 12] = 0.75
    const reader = new ReaderV2()
    const data = modelProbabilities(buildCachedTimingModel(output))
    const first = sampleModel(data, 0.06)
    assert.equal(first?.bucket, 0)
    assert.equal(first.beat, reader.beatCal.probScalar(beat[3]!))
    const next = sampleModel(data, 0.08)
    assert.equal(next?.bucket, 12)
    assert.equal(next.tempo, 0.75)
    assert.equal(next.downbeat, reader.barCal.probScalar(bar[4]!))
    assertClose(sampleModel(data, 0.08, 0)!.tempo!, remaining)
    assert.equal(sampleModel(data, -0.001), undefined)
    assert.equal(sampleModel(data, 0.16)?.tempo, undefined)
})

test('Fit needs the beats shown in the timeline', () => {
    const beats = pulses(12, 0.5, 0.5)
    const output = makeSyntheticLogits(7, beats, downbeats(beats))
    // The raw predictions have a regular pulse, but none pass the beat threshold.
    const logits = output.logits
    logits.beat.set(logits.beat.map((value) => value - 5.5))
    const model = buildCachedTimingModel(output)
    assert.equal(model.beatPeakTimes.length, 0)
    assert.deepEqual(previewFitSectionWithModel(singleSection(0, 135), 0, model, 7), {
        ok: false,
        reason: 'noPeaks',
    })
})

test('Fit ignores the count-in before beat zero', () => {
    const intro = pulses(32, 0.1, 0.5)
    const draft = singleSection(16.1, 118)
    const silent = makeModel(24, intro, downbeats(intro))
    assert.deepEqual(previewFitSectionWithModel(draft, 0, silent, 24), {
        ok: false,
        reason: 'noPeaks',
    })
    const beats = [...intro, ...pulses(20, 16.1, 0.4)]
    const fit = previewFitSectionWithModel(draft, 0, makeModel(24, beats, downbeats(beats)), 24)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 150, 0.1)
    assertClose(fit.previewDraft.offset, 16.1, 0.005)
})

test('Fit and Detect keep the pickup of a chart with notes', () => {
    const beats = pulses(44, 1, 0.5)
    const bars = downbeats(beats)
    const model = makeModel(24, beats, bars, {
        sections: [makeSection({ start_s: 1, end_s: 23, bar_starts_s: bars })],
    })

    // A note on Beat 1 must not push the offset back a beat over a rounding error.
    const alignedDraft = singleSection(8.9997, 120)
    const firstObjectS = alignedDraft.offset
    const fit = previewFitSectionWithModel(alignedDraft, 0, model, 24, { firstObjectS })
    assert.ok(fit.ok)
    assert.equal(fit.previewDraft.offset, alignedDraft.offset)
    assert.deepEqual(
        buildTimingSuggestions(mapDetectedTiming(model, 24, firstObjectS), alignedDraft),
        [],
    )

    const pickup = previewFitSectionWithModel(singleSection(8.53, 120), 0, model, 24)
    assert.ok(pickup.ok)
    assert.equal(pickup.previewDraft.offset, 8.5)

    const map = mapDetectedTiming(model, 24)
    assert.deepEqual(buildTimingSuggestions(map, alignedDraft), [])

    const late = singleSection(8.58, 120)
    const [blank] = buildTimingSuggestions(map, late)
    const withNotes = mapDetectedTiming(model, 24, 10)
    const [populated] = buildTimingSuggestions(withNotes, late)
    assert.ok(blank && populated)
    assertClose(blank.timeS, 9)
    assertClose(populated.timeS, 8.5)
    const used = edited(useTimingSuggestion(late, populated))
    assert.deepEqual(buildTimingSuggestions(withNotes, used), [])
})

test('Fit leaves room for a pickup and checks the accent after a change', () => {
    const beats = pulses(25, 0.08, 0.5)
    const model = makeModel(12.5, beats, downbeats(beats.slice(1)), {
        sections: [makeSection({ start_s: 0.08, first_bar_s: 0.58, pickup_beats: 1, end_s: 12.5 })],
    })
    const single = singleSection(0, 118)
    const fit = previewFitSectionWithModel(single, 0, model, 12.5)
    assert.ok(fit.ok)
    assertClose(fit.previewDraft.offset, -1.42, 0.005)
    assert.equal(fit.matchedBeats, 25)
    assert.equal(fit.downbeatMismatch, false)

    const again = previewFitSectionWithModel(fit.previewDraft, 0, model, 12.5)
    assert.ok(again.ok)
    assert.deepEqual(again.previewDraft, fit.previewDraft)

    const map = mapDetectedTiming(model, 12.5)
    const [suggestion] = buildTimingSuggestions(map, single)
    assert.ok(suggestion)
    assertClose(suggestion.timeS, -1.42)
    assert.deepEqual(
        buildTimingSuggestions(map, edited(useTimingSuggestion(single, suggestion))),
        [],
    )

    const withNotes = previewFitSectionWithModel(single, 0, model, 12.5, { firstObjectS: 1 })
    assert.ok(withNotes.ok)
    assertClose(withNotes.previewDraft.offset, 0.08, 0.005)

    // A note at the start needs the earlier beat. Replace All keeps the downbeat too.
    const early = previewFitSectionWithModel(single, 0, model, 12.5, { firstObjectS: 0 })
    assert.ok(early.ok)
    assertClose(early.previewDraft.offset, -0.42, 0.005)
    const detected = mapDetectedTiming(model, 12.5, 0)
    assertClose(detected.draft.offset, -1.42)
    const [first] = buildTimingSuggestions(detected, single)
    assert.ok(first)
    assertClose(first.timeS, -0.42)

    const later = checkFitWithModel(makeDraft(0.08, [0, 120], [4, 120]), 1, model, 12.5)
    assert.equal(later.matchedBeats, later.clickCount)
    assert.ok(later.downbeatMismatch)
})

test('a correction keeps 16 beats to the hand-placed end and disappears after use', () => {
    const result = makeResult([
        makeSection({
            end_s: 8,
            join_to_next: { kind: 'exact_beats', beats: '16', half_beats: 32 },
        }),
        makeSection({ start_s: 8, end_s: 16, bpm: 150, change_kind: 'step' }),
    ])
    const bars = [...pulses(4, 0, 2), ...pulses(5, 8, 1.6)]
    const detected = mapResult(result, bars)
    const draft = makeDraft(0, [0, (12 * 60) / 8.008], [12, 150])
    const [sec0Sug] = buildTimingSuggestions(detected, draft)
    assert.ok(sec0Sug)
    assert.equal(sec0Sug.updatesSectionIndex, 0)
    assertClose(sec0Sug.bpm, (16 * 60) / 8.008)

    const applied = edited(useTimingSuggestion(draft, sec0Sug))
    assert.equal(applied.anchors[1]?.beat, 16)
    assertClose(getAnchorTimesS(applied)[1]!, 8.008)
    assert.deepEqual(buildTimingSuggestions(detected, applied), [])

    // Rounding the gap past 10 ms used to offer a second correction after Use.
    const step = mapResult(
        makeResult([makeSection({ end_s: 4 }), makeSection({ start_s: 4, bpm: 150 })]),
    )
    const early = makeDraft(0, [0, (7 * 60) / 3.99], [7, 150])
    const [offer] = buildTimingSuggestions(step, early)
    assert.ok(offer)
    const aligned = edited(useTimingSuggestion(early, offer))
    assert.equal(aligned.anchors[1]?.beat, 8)
    assert.deepEqual(buildTimingSuggestions(step, aligned), [])

    // At exactly 50 ms, converting between beats and seconds can round the gap up.
    const edge = makeDraft(0, [0, 100], [(8.05 * 100) / 60, 146])
    for (const first of [0, 1]) {
        const done = acceptBoth(detected, edge, first)
        assertClose(getAnchorTimesS(done).at(-1)!, 8.05)
    }

    // Inserting a section by hand at 6 s changes which end the first correction targets.
    const split = (base: TimingDraft) => {
        const added = edited(addSection(base, draftAudioSToBeat(base, 6)))
        return edited(setBpm(added, 1, 144, true))
    }
    const before = split(draft)
    const [correction] = buildTimingSuggestions(detected, before)
    assert.ok(correction)
    for (const [both, bpm] of [
        [split(applied), sec0Sug.bpm],
        [edited(useTimingSuggestion(before, correction)), 120],
    ] as const) {
        assertClose(both.anchors[0]!.bpm, bpm)
        assert.ok(getAnchorTimesS(both).some((t) => Math.abs(t - 6) < 1e-9))
        assertClose(getAnchorTimesS(both).at(-1)!, 8.008)
        assert.deepEqual(buildTimingSuggestions(detected, both), [])
    }
})

test('beat-shifting edits clamp maxBeat + BEAT_EPS overshoot and enforce MIN_SECTION_TIME_GAP_S', () => {
    // 1. maxBeat + 0.5e-9 overshoot via setBpm (locked) must clamp cleanly to maxBeat.
    const nearMax = makeDraft(0, [0, 120], [maxBeat - 1e-9, 120])
    const spanS = ((maxBeat - 1e-9) * 60) / 120
    const tinyBumpBpm = (60 * (maxBeat + 0.5e-9)) / spanS
    const bumped = edited(setBpm(nearMax, 0, tinyBumpBpm, true))
    assert.equal(bumped.anchors[1]?.beat, maxBeat)
    assert.equal(validateTimingDraft(bumped), null)

    // With room for the pickup, the next section moves to beat 4.1.
    // Moving the offset forward instead would leave only 0.6 ms.
    const highBpm = makeDraft(0, [0, 10000], [1.1, 10000])
    assertClose(edited(startBar(highBpm, 1, { hasContent: false })).anchors[1]!.beat, 4.1)
    assert.deepEqual(startBar({ ...highBpm, offset: -0.006 }, 1, { hasContent: false }), {
        ok: false,
        reason: 'nextSection',
    })

    const closeHighBpm = makeDraft(0, [0, 5000], [0.10001, 120])
    const moved = edited(setTime(closeHighBpm, 1, 0.00100001, false))
    assertClose(getAnchorTimesS(moved)[1]!, 0.00100001, 1e-12)
    assert.equal(setTime(closeHighBpm, 1, 0.00099999, false).ok, false)
})

test('the click track and snapping restart on each fractional bar', () => {
    const draft = singleSection(0, 120, 3.5)
    const clicks = generateDraftPreviewBeats(draft, 3.5)
    assert.deepEqual(
        clicks.map((click) => click.timeS),
        [0, 0.5, 1, 1.5, 1.75, 2.25, 2.75, 3.25, 3.5],
    )
    assert.deepEqual(
        clicks.filter((click) => click.kind !== 'beat').map((click) => click.timeS),
        [0, 1.75, 3.5],
    )
    assert.equal(findNearestGridPoint(draft, 0, 1.74, 1, 100).beat, 3.5)
    assert.equal(findNearestGridPoint(draft, 0, 2.27, 1, 100).beat, 4.5)
})

const fractionalBarClicks = (bars: readonly number[]) =>
    bars.flatMap((t) => [t, t + 0.5, t + 1, t + 1.5])

test('Fit and Detect keep a measured downbeat after a pickup in fractional meter', () => {
    const bars = pulses(12, 0.3, 1.75)
    const beats = fractionalBarClicks(bars)
    const draft = singleSection(2.07, 121, 3.5)
    // The reader can default to four beats or count seven at twice the tempo.
    for (const [bpm, beats_per_bar] of [
        [120, '4'],
        [240, '7'],
    ] as const) {
        const section = makeSection({
            start_s: 0.3,
            end_s: 21.3,
            bpm,
            beats_per_bar,
            bar_starts_s: bars,
        })
        const detected = mapResult(makeResult([section]), bars)
        const [change] = buildTimingSuggestions(detected, draft)
        assert.ok(change)
        assertClose(change.timeS, 2.05, 0.005)
        assert.equal(change.bpm, 120)
        assert.equal(change.meter, 3.5)
        assert.deepEqual(
            buildTimingSuggestions(detected, edited(useTimingSuggestion(draft, change))),
            [],
        )
    }
    const fit = previewFitSectionWithModel(draft, 0, makeModel(21.3, beats, bars), 21.3)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 120, 0.1)
    assertClose(fit.previewDraft.offset, 2.05, 0.005)
    assert.equal(fit.matchedBeats, 44)
    assert.ok(fit.medianErrorMs !== null && fit.medianErrorMs < 1)
})

test('Fit keeps 3.5-beat bars near the entered tempo without downbeats or across a break', () => {
    const draft = singleSection(0, 118.8, 3.5)
    const opening = pulses(8, 0.15, 1.75)
    for (const restart of [14.15, 16]) {
        const bars = [...opening, ...pulses(8, restart, 1.75)]
        const duration = restart + 14
        const model = makeModel(duration, fractionalBarClicks(bars), restart === 16 ? bars : [])
        const fit = previewFitSectionWithModel(draft, 0, model, duration)
        assert.ok(fit.ok)
        assertClose(fit.fittedBpm, 120, 0.1)
        assertClose(fit.previewDraft.offset, 0.15, 0.005)
    }
})

test('without confirmed downbeats, Fit keeps a nearby bar start after a pickup', () => {
    const beats = fractionalBarClicks(pulses(12, 0.15, 1.75))
    const model = makeModel(21.15, beats, [])
    for (const start of [0.65, 1.15, 1.9]) {
        const draft = singleSection(start + 0.01, 119, 3.5)
        const fit = previewFitSectionWithModel(draft, 0, model, 21.15)
        assert.ok(fit.ok)
        assertClose(fit.previewDraft.offset, start, 0.005)
    }
})

test('Fit reports the beat limit when a locked section cannot move any farther', () => {
    const model = makeModel(24, changeBeats, changeBars)
    const draft = makeDraft(0.1, [0, 120], [24, 120], [44, 120], [maxBeat, 120])
    assert.deepEqual(previewFitSectionWithModel(draft, 1, model, 24, { lockLaterSections: true }), {
        ok: false,
        reason: 'beatRange',
    })
})

test('Fit finds 250 BPM from an entered 249 BPM or an inherited 120 BPM', () => {
    const beats = pulses(68, 0.1, 0.24)
    const model = makeModel(16.3, beats, downbeats(beats))
    const entered = singleSection(0.12, 249)
    const inherited = makeDraft(0.1, [0, 120], [12, 120])
    for (const draft of [entered, inherited]) {
        const fit = previewFitSectionWithModel(draft, draft.anchors.length - 1, model, 16.3)
        assert.ok(fit.ok)
        assertClose(fit.fittedBpm, 250, 0.1)
    }
})

test('Fit keeps the opening tempo across a break and counts the missed beats after it', () => {
    const beats = [...pulses(32, 0.15, 0.5), ...pulses(32, 17.4, 0.5)]
    const model = makeModel(33.4, beats, downbeats(beats))
    const fit = previewFitSectionWithModel(singleSection(0, 126), 0, model, 33.4)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 120, 0.1)
    const first = generateDraftPreviewBeats(fit.previewDraft, 33.4)[0]!
    assertClose(first.timeS, 0.15, 0.002)
    assert.notEqual(first.kind, 'beat')
    assert.equal(fit.matchedBeats, 32)
    assert.equal(fit.peakCount, 64)
})

test('a second Fit keeps the main pulse after a short intro', () => {
    const beats = [...pulses(8, 0.15, 0.5), ...pulses(64, 5.4, 0.5)]
    const model = makeModel(37.4, beats, downbeats(beats))
    const first = previewFitSectionWithModel(singleSection(0, 60), 0, model, 37.4)
    assert.ok(first.ok)
    assert.equal(first.matchedBeats, 64)
    const again = previewFitSectionWithModel(first.previewDraft, 0, model, 37.4)
    assert.ok(again.ok)
    assert.deepEqual(again.previewDraft, first.previewDraft)
})

test('Fit refines a rough opening tempo and accent before an unmarked change', () => {
    const opening = pulses(16, 0.1, 0.5)
    for (const tail of [pulses(64, 8.35, 1 / 3), pulses(96, 8.35, 1 / 3), pulses(48, 10.6, 0.25)]) {
        const beats = [...opening, ...tail]
        const duration = tail.at(-1)! + 0.25
        const model = makeModel(duration, beats, downbeats(beats))
        const fit = previewFitSectionWithModel(singleSection(0, 117), 0, model, duration)
        assert.ok(fit.ok)
        assertClose(fit.fittedBpm, 120, 0.1)
        assertClose(fit.previewDraft.offset, 0.1, 0.002)
    }
})

test('Fit starts at the new marker even when another tempo lasts longer', () => {
    const start = 4.15
    const beats = pulses(16, start, 0.4)
    const tail = pulses(64, start + 6.4, 0.5)
    const short = [...beats.slice(0, 8), ...pulses(64, start + 3.2, 0.5)]
    const stray = [start + 0.1, start + 0.5]
    for (const peaks of [beats, short, [...beats, ...tail], [...stray, ...beats, ...tail]]) {
        const duration = peaks.at(-1)! + 0.1
        const model = makeModel(duration, peaks, [])
        for (const delta of [-0.04, 0, 0.04]) {
            const draft = makeDraft(start + delta - 4, [0, 120], [8, 120])
            const fit = previewFitSectionWithModel(draft, 1, model, duration)
            assert.ok(fit.ok)
            assertClose(fit.fittedBpm, 150, 0.1)
            assertClose(getAnchorTimesS(fit.previewDraft)[1]!, start + delta)
            if (peaks !== beats) assert.ok(fit.matchedBeats < fit.clickCount * 0.75)
        }
    }
})

test('Fit previews a nearby beat at a tempo change but leaves a midpoint alone', () => {
    const beats = pulses(16, 8.15, 1 / 3)
    const model = makeModel(14, beats, downbeats(beats))
    // The marker is 80 ms early. Its beat comes from the preceding 90 BPM.
    const draft = makeDraft(0.15, [0, 90], [11.88, 178], [23.984, 120])
    for (const lockLaterSections of [true, false]) {
        const fit = previewFitSectionWithModel(draft, 1, model, 14, { lockLaterSections })
        assert.ok(fit.ok)
        assert.equal(fit.previewDraft.anchors[1]?.beat, 12)
        assertClose(fit.fittedBpm, 180, 0.1)
        if (lockLaterSections) assertClose(getAnchorTimesS(fit.previewDraft)[2]!, 12.15)
        else assert.equal(fit.previewDraft.anchors[2]?.beat, 23.984)
    }
    const between = makeDraft(0.15, [0, 90], [12.25, 178])
    assert.deepEqual(previewFitSectionWithModel(between, 1, model, 14), {
        ok: false,
        reason: 'offBeat',
    })
})

test('Fit cannot use the preceding section to make up for a missing second beat', () => {
    const model = makeModel(4.55, [3.94, 4.5], [])
    const draft = makeDraft(0, [0, 120], [8, 119])
    assert.deepEqual(previewFitSectionWithModel(draft, 1, model, 4.55), {
        ok: false,
        reason: 'noPeaks',
    })
})

test('dragging a section back to its start leaves Undo empty', () => {
    const draft = makeDraft(0.1, [0, 120], [8, 240], [16, 90])
    const beat = ((getAnchorTimesS(draft)[1]! - draft.offset) * 120) / 60
    const history = createTimingDraftHistory(draft)
    history.commit(edited(setBeat(draft, 1, beat, true, 'clamp')), 'a1')
    assert.equal(history.canUndo(), false)
})

test('dragging a section stops at the adjacent section while typed beats still fail', () => {
    const draft = makeDraft(0, [0, 120], [8, 240], [16, 90])
    for (const lock of [false, true]) {
        assert.equal(setBeat(draft, 1, -20, lock).ok, false)
        assert.equal(setBeat(draft, 1, 20, lock).ok, false)
        const left = setBeat(draft, 1, -20, lock, 'clamp')
        const right = setBeat(draft, 1, 20, lock, 'clamp')
        assert.ok(left.ok && right.ok)
        assertClose(left.draft.anchors[1]!.beat, MIN_SECTION_BEAT_GAP)
        const [, b, c] = right.draft.anchors
        assertClose(c!.beat - b!.beat, MIN_SECTION_BEAT_GAP)
        if (lock) assertClose(getAnchorTimesS(right.draft)[2]!, 6)
        else assert.equal(c!.beat, 16)
    }
})

test('drag bounds account for the minimum time gap and a locked last beat at the chart limit', () => {
    const draft = makeDraft(0, [0, 6000], [8, 3000], [maxBeat - 1, 120])
    const left = setBeat(draft, 1, 0, true, 'clamp')
    const right = setBeat(draft, 1, 20, true, 'clamp')
    assert.ok(left.ok && right.ok)
    assertClose(getAnchorTimesS(left.draft)[1]!, 0.001)
    assert.equal(right.draft.anchors[1]?.beat, 10)
    assert.equal(right.draft.anchors[2]?.beat, maxBeat)
    assert.equal(setBeat(draft, 1, 20, true).ok, false)
})

test('Fit distinguishes the default BPM from a chart timed at 60', () => {
    const beats = pulses(64, 0.1, 0.5)
    const model = makeModel(32.1, beats, downbeats(beats, 8))
    for (const offset of [0, 0.1]) {
        const draft = singleSection(offset, 60)
        for (const hasContent of [false, true]) {
            const fit = previewFitSectionWithModel(draft, 0, model, 32.1, {
                firstObjectS: hasContent ? 1 : Infinity,
            })
            assert.ok(fit.ok)
            assertClose(fit.fittedBpm, hasContent ? 60 : 120, 0.1)
            assertClose(fit.previewDraft.offset, 0.1, 0.001)
        }
    }
})

test('Detect keeps a correction to 60 BPM when the chart already has notes', () => {
    const map = mapResult(makeResult([makeSection({ bpm: 120 })]), pulses(8, 0, 4))
    const draft = singleSection(0, 59.4)
    const withNotes = { ...map, firstObjectS: 1 }
    const [change] = buildTimingSuggestions(withNotes, draft)
    assert.ok(change)
    assert.equal(change.bpm, 60)
    const accepted = edited(useTimingSuggestion(draft, change))
    assert.deepEqual(buildTimingSuggestions(withNotes, accepted), [])
})

test('an earlier correction keeps the measured meter and leaves the next change alone', () => {
    // 135 BPM is closer to the old tempo, but 90 BPM gives three beats in two seconds.
    const result = makeResult([
        makeSection({ end_s: 10, bpm: 90, beats_per_bar: '3' }),
        makeSection({ start_s: 10, bpm: 80, beats_per_bar: '2', change_kind: 'step' }),
    ])
    const map = mapResult(result, [...pulses(5, 0, 2), ...pulses(8, 10, 1.5)])
    for (const order of [0, 1]) {
        const done = acceptBoth(map, singleSection(0, 120, 3), order)
        assert.deepEqual(
            done.anchors.map((a) => [a.bpm, a.meter]),
            [
                [90, 3],
                [80, 2],
            ],
        )
    }
    const four = mapResult(makeResult([makeSection({ bpm: 90 })]), pulses(8, 0, 8 / 3))
    const [change] = buildTimingSuggestions(four, singleSection(0, 120, 3))
    assert.deepEqual([change?.bpm, change?.meter], [90, 4])
})

test('Fit can match two pulses per bar to three chart beats', () => {
    const beats = pulses(32, 0.1, 0.75)
    const model = makeModel(24, beats, downbeats(beats, 2).slice(1))
    for (const meter of [3, 4]) {
        const fit = previewFitSectionWithModel(singleSection(0.1, 116, meter), 0, model, 24)
        assert.ok(fit.ok)
        assertClose(fit.fittedBpm, meter === 3 ? 120 : 80, 0.1)
        assertClose(fit.previewDraft.offset, 0.1, 0.005)
        if (meter === 3) assert.deepEqual([fit.matchedBeats, fit.clickCount], [16, 48])
    }
    const two = makeSection({ start_s: 0.1, bpm: 80, beats_per_bar: '2' })
    const map = mapResult(makeResult([two]), downbeats(beats, 2))
    assert.deepEqual(buildTimingSuggestions(map, singleSection(0.1, 120, 3)), [])
    // Without bar peaks, either pulse rate can fit an entered BPM.
    for (const spacing of [0.75, 0.375]) {
        const pulse = makeModel(24.1, pulses(24 / spacing, 0.1, spacing), [])
        const fit = previewFitSectionWithModel(singleSection(0.1, 118, 3), 0, pulse, 24.1)
        assert.ok(fit.ok)
        assertClose(fit.fittedBpm, 120, 0.1)
        assertClose(fit.previewDraft.offset, 0.1, 0.005)
    }
})

test('Fit stays near the entered tempo for 3.5-beat bars with every other downbeat missing', () => {
    const model = makeModel(25.35, pulses(84, 0.15, 0.3), pulses(6, 0.15, 4.2))
    const fit = previewFitSectionWithModel(singleSection(0.15, 99, 3.5), 0, model, 25.35)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 100, 0.1)
    // Seven pulses can span one bar at half-beat intervals or two bars at whole beats.
    for (const bpm of [100, 200]) {
        const section = makeSection({ start_s: 0.15, bpm, beats_per_bar: '7' })
        const map = mapResult(makeResult([section]), pulses(6, 0.15, 4.2))
        const [change] = buildTimingSuggestions(map, singleSection(2.27, 99, 3.5))
        assert.ok(change)
        assert.deepEqual([change.bpm, change.meter], [100, 3.5])
        assertClose(change.timeS, 2.25)
    }
})

test('a stray accent before the first 3.5-beat bar does not set the offset', () => {
    const bars = [0.15, ...pulses(8, 0.4, 1.75)]
    const map = mapResult(makeResult([makeSection({ start_s: 0.15 })]), bars)
    const [row] = buildTimingSuggestions(map, singleSection(0.42, 119, 3.5))
    assert.ok(row)
    assertClose(row.timeS, 0.4)
    // The projected downbeat can also fall just before the audio.
    const model = makeModel(26.6, pulses(88, 0.28, 0.3), pulses(12, 0.02, 2.1))
    const fit = previewFitSectionWithModel(singleSection(0, 100, 3.5), 0, model, 26.6)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 100, 0.1)
    assertClose(fit.previewDraft.offset, -0.02, 0.005)
})

test('Fit counts the last half beat of a bar even with few downbeats', () => {
    const bars = pulses(10, 4.1, 1.75)
    const model = makeModel(21.6, fractionalBarClicks(bars), bars.slice(0, 2))
    const fit = previewFitSectionWithModel(makeDraft(0.1, [0, 150], [10, 150, 3.5]), 1, model, 21.6)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 120, 0.1)
    assert.deepEqual([fit.matchedBeats, fit.clickCount, fit.peakCount], [40, 40, 40])
})

test('Fit and Detect keep 120 BPM when the bars confirm a peak every half beat', () => {
    const beats = pulses(64, 0.1, 0.25)
    const model = makeModel(16.1, beats, downbeats(beats, 8))
    const draft = singleSection(0.1, 114)
    const fit = previewFitSectionWithModel(draft, 0, model, 16.1)
    assert.ok(fit.ok)
    assertClose(fit.fittedBpm, 120, 0.1)
    assertClose(fit.previewDraft.offset, 0.1, 0.005)
    const later = makeDraft(0.1, [0, 120], [8, 121])
    const second = previewFitSectionWithModel(later, 1, model, 16.1)
    assert.ok(second.ok)
    assertClose(second.fittedBpm, 120, 0.1)

    // Counting back one 240 BPM bar would put beat zero two beats late at 120 BPM.
    const fast = makeResult([makeSection({ start_s: 0.2, bpm: 240 })])
    const hand = singleSection(0.2, 120)
    const bars = pulses(5, 0.2, 2)
    assert.deepEqual(buildTimingSuggestions(mapResult(fast, bars), hand), [])
    const uneven = bars.map((bar, i) => bar + (i % 2 ? -0.03 : 0.03))
    assert.deepEqual(buildTimingSuggestions(mapResult(fast, uneven), hand), [])
})

test('a short meter snaps to the visible barlines and limits the number of clicks', () => {
    const draft = singleSection(0, 120, 0.5)
    // One bar spans 5 px. Every second bar is visible.
    assert.equal(findNearestGridPoint(draft, 0, 0.28, 1, 20).timeS, 0.5)
    assert.equal(findNearestGridPoint(draft, 0, 0.28, 1, 80).timeS, 0.25)
    assert.deepEqual(
        generateDraftPreviewBeats(draft, 0.5).map((b) => b.timeS),
        [0, 0.25, 0.5],
    )
    for (const meter of [Number.MIN_VALUE, 1e-8]) {
        const tiny = makeDraft(0, [0, 120, meter], [2, 120])
        const clicks = generateDraftPreviewBeats(tiny, 1.5)
        // In the first second, even quarter speed leaves room for at most 200 clicks.
        assert.ok(clicks.length <= 202)
        assert.equal(clicks.at(-1)?.timeS, 1.5)
        assert.ok(Number.isFinite(findNearestGridPoint(tiny, 0, 0.48, 1, 100).timeS))
    }
})

test('Fit preserves existing subdivisions and puts new markers on whole beats', () => {
    const offsetStart = makeDraft(0, [0, 120], [0.5, 110], [0.5 + (3.502 * 110) / 60, 120])
    const model = makeModel(5, pulses(10, 0.25, 0.5), [])
    const fit = previewFitSectionWithModel(offsetStart, 1, model, 5, { lockLaterSections: true })
    assert.ok(fit.ok)
    const { anchors } = fit.previewDraft
    assert.equal(anchors[1]?.beat, 0.5)
    assert.equal(anchors[2]?.beat, 6)
    assert.equal(anchors.at(-1)?.beat, offsetStart.anchors[2]!.beat + 1)
    assertClose(getAnchorTimesS(fit.previewDraft).at(-1)!, 3.752, 1e-6)
    // Manual BPM entries remain exact.
    const manual = edited(setBpm(offsetStart, 1, 120, true))
    assert.equal(manual.anchors[1]?.bpm, 120)
    assertClose(manual.anchors[2]!.beat, 7.504, 1e-9)
})
