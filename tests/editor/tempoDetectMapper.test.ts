import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { validateChart } from '../../src/chart/validate'
import {
    buildTimingSuggestions,
    draftToBpmIntegrals,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    mapDetectedTiming,
    scaleSong,
    validateTimingDraft,
} from '../../src/editor/timing/core'
import type { TimingDraft } from '../../src/editor/timing/types'
import { beatToTime } from '../../src/state/integrals/bpms'
import { readTempoMap } from '../../src/tempoDetect/reader'
import type { ReaderV2Result } from '../../src/tempoDetect/types'
import { makeCandidate, makeResult, makeSection } from '../helpers/tempoFixture'
import { makeChart } from './chartFixture'

function mapResult(result: ReaderV2Result, durationS: number) {
    const barPeakTimes = Float64Array.from(result.downbeats)
    const detected = mapDetectedTiming({ result, barPeakTimes }, durationS)
    const { draft, events } = detected
    const { anchors, offset } = draft
    assert.equal(validateTimingDraft(draft), null)
    assert.equal(new Set(anchors.map(({ id }) => id)).size, anchors.length)
    assert.ok(anchors.every(({ beat }) => Number.isInteger(beat)))
    assert.ok(Math.abs(offset * 1000 - Math.round(offset * 1000)) < 1e-9)
    validateChart(
        makeChart({ bpms: anchors.map(({ beat, bpm, meter }) => ({ beat, bpm, meter })) }),
    )
    return { ...detected, bars: events.map((e) => e.bars) }
}

const exact = (beats: number) =>
    ({ kind: 'exact_beats', beats: String(beats), half_beats: 2 * beats }) as const

const audioTime = (draft: TimingDraft, beat: number) =>
    beatToTime(draftToBpmIntegrals(draft), beat) + draft.offset

test('an empty result still gives the chart one starting tempo', () => {
    const { draft } = mapResult(makeResult([]), 8)
    assert.equal(draft.offset, 0)
    assert.deepEqual(
        draft.anchors.map(({ bpm, meter }) => [bpm, meter]),
        [[120, 4]],
    )
})

test('a collapsed boundary keeps the earlier tempo and extends its downbeat window', () => {
    const result = makeResult([
        makeSection({ end_s: 0.0000001 }),
        makeSection({ start_s: 0.0000001, end_s: 8, bpm: 150 }),
    ])
    const { draft, bars } = mapResult({ ...result, downbeats: [0, 2, 4, 6] }, 8)
    assert.deepEqual(
        draft.anchors.map((a) => a.bpm),
        [120],
    )
    assert.deepEqual(bars, [{ firstS: 0, durationS: 2, consistent: true }])
})

test('a short intro keeps a positive offset rounded to milliseconds', () => {
    const { draft } = mapResult(makeResult([makeSection({ start_s: 0.0824, end_s: 30 })]), 30)
    assert.equal(draft.offset, 0.082)
    assert.equal(draft.anchors[0]?.bpm, 120)
    assert.equal(audioTime(draft, 0), 0.082)
    assert.deepEqual(generateDraftPreviewBeats(draft, 30)[0], { timeS: 0.082, kind: 'section' })
})

test('an intro over 150 ms or a pickup counts back whole bars from the first downbeat', () => {
    for (const [pickup, firstBar, offset] of [
        [0, 1, -1],
        [2, 2, 0],
    ] as const) {
        const section = makeSection({
            start_s: 1,
            end_s: 31,
            pickup_beats: pickup,
            first_bar_s: firstBar,
        })
        const { draft } = mapResult(makeResult([section]), 31)
        assert.equal(draft.offset, offset)
        assert.equal(audioTime(draft, 4), firstBar)
        const clicks = generateDraftPreviewBeats(draft, 31)
        assert.equal(clicks[0]?.timeS, 0)
        assert.equal(clicks.find((click) => click.timeS === firstBar)?.kind, 'bar')
    }
})

test('an exact tempo and meter change stays at 21 s when scaling the mapped song', () => {
    const result = makeResult([
        makeSection({ start_s: 1, end_s: 21, join_to_next: exact(40) }),
        makeSection({ start_s: 21, end_s: 37, bpm: 150, beats_per_bar: '3', change_kind: 'step' }),
    ])
    const { draft } = mapResult(result, 38)
    assert.equal(draft.offset, -1)
    assert.equal(draft.anchors.length, 2)
    assert.equal(draft.anchors[1]?.beat, 44)
    assert.equal(draft.anchors[1]?.bpm, 150)
    assert.equal(audioTime(draft, 44), 21)
    assert.equal(audioTime(draft, 84), 37)

    for (const factor of [0.5, 2] as const) {
        const scaled = scaleSong(draft, factor)
        assert.ok(scaled.ok)
        assert.deepEqual(
            scaled.draft.anchors.map(({ bpm, meter }) => [bpm, meter]),
            [
                [120 * factor, 4],
                [150 * factor, 3],
            ],
        )
        assert.equal(audioTime(scaled.draft, 44 * factor), 21)
    }
})

test('a restart between beats keeps its time and starts a new click grid', () => {
    const split = 64.3125 * 0.5
    const result = makeResult([
        makeSection({ end_s: split, join_to_next: { kind: 'by_time', beats: 64.3125 } }),
        makeSection({ start_s: split, end_s: split + 8, change_kind: 'restart' }),
    ])
    const { draft } = mapResult(result, split + 8)
    assert.equal(draft.offset, 0)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 63, 64],
    )
    assert.equal(audioTime(draft, 64), split)
    const clicks = generateDraftPreviewBeats(draft, split + 8).filter((b) => b.timeS >= split)
    for (let i = 0; i < 16; i++) {
        assert.deepEqual(clicks[i], {
            timeS: split + i * 0.5,
            kind: i === 0 ? 'section' : i % 4 === 0 ? 'bar' : 'beat',
        })
    }
})

test('rejected steps and restarts stay out of the map and its suggestions', () => {
    const result = makeResult([makeSection({ end_s: 40 })])
    const rejected = [makeCandidate(10.02, 144), makeCandidate(20.15, 160, { kind: 'restart' })]
    const detected = mapResult({ ...result, change_candidates: rejected }, 40)
    assert.deepEqual(
        detected.draft.anchors.map(({ beat, bpm, meter }) => [beat, bpm, meter]),
        [[0, 120, 4]],
    )
    assert.deepEqual(buildTimingSuggestions(detected, detected.draft), [])
})

test('changes past the beat limit are dropped', () => {
    const result = makeResult([
        makeSection({ end_s: 500, bpm: 6000, join_to_next: { kind: 'by_time', beats: 50000 } }),
        makeSection({
            start_s: 500,
            end_s: 1200,
            bpm: 6000,
            join_to_next: { kind: 'by_time', beats: 70000 },
        }),
        makeSection({ start_s: 1200, end_s: 1500, bpm: 6500 }),
    ])
    const { draft } = mapResult(result, 1500)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 50000],
    )
})

test('every synthetic parity fixture output maps cleanly and passes validateChart()', () => {
    const fixturePath = new URL(
        '../fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz',
        import.meta.url,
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
        assert.doesNotThrow(() => mapResult(res, item.duration_s), item.name)
    }
})

test('a tempo change with two pickup beats accents the first full bar', () => {
    const result = makeResult([
        makeSection({ end_s: 16, join_to_next: exact(32) }),
        makeSection({
            start_s: 16,
            end_s: 32.8,
            bpm: 150,
            pickup_beats: 2,
            first_bar_s: 16.8,
            bar_starts_s: [16.8, 18.4, 20],
            change_kind: 'step',
        }),
    ])
    const { draft } = mapResult(result, 33)
    assert.deepEqual(
        draft.anchors.map(({ beat, bpm }) => [beat, bpm]),
        [
            [0, 120],
            [32, 150],
            [34, 150],
        ],
    )
    const clicks = generateDraftPreviewBeats(draft, 33)
    for (const [time, kind] of [
        [16.8, 'section'],
        [17.6, 'beat'],
        [18.4, 'bar'],
    ] as const) {
        assert.equal(clicks.find((b) => Math.abs(b.timeS - time) < 1e-6)?.kind, kind)
    }
})

test('rounding 120.0004 BPM preserves both exact and timed joins', () => {
    const bpm = 120.0004
    const split = (600 * 60) / bpm
    for (const join of [exact(600), { kind: 'by_time', beats: 600 }] as const) {
        const result = makeResult([
            makeSection({ end_s: split, bpm, join_to_next: join }),
            makeSection({ start_s: split, end_s: split + 20, bpm: 140, change_kind: 'step' }),
        ])
        const { draft } = mapResult(result, split + 20)
        assert.equal(draft.anchors[0]?.bpm, 120)
        assert.equal(draft.anchors.at(-1)?.beat, 600)
        assert.equal(draft.anchors.length, join.kind === 'exact_beats' ? 2 : 3)
        const expected = join.kind === 'exact_beats' ? 300 : split
        assert.ok(Math.abs(audioTime(draft, 600) - expected) < 1e-10)
    }
})

test('a same-tempo restart between beats keeps the pickup and resets the click phase', () => {
    const result = makeResult([
        makeSection({ end_s: 8.125, join_to_next: { kind: 'by_time', beats: 16.25 } }),
        makeSection({
            start_s: 8.125,
            end_s: 16.125,
            pickup_beats: 1,
            first_bar_s: 8.625,
            change_kind: 'restart',
            join_to_next: exact(16),
        }),
        makeSection({ start_s: 16.125, bpm: 150, change_kind: 'step' }),
    ])
    const { draft } = mapResult(result, 32)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 15, 16, 17, 32],
    )
    assert.deepEqual(getAnchorTimesS(draft).slice(2), [8.125, 8.625, 16.125])
    const clicks = generateDraftPreviewBeats(draft, 32)
    assert.deepEqual(
        clicks.filter((b) => b.timeS > 8 && b.timeS < 9).map((b) => b.timeS),
        [8.125, 8.625],
    )
})

test('an aligned pickup extends the previous grid up to the first full bar', () => {
    const result = makeResult([
        makeSection({ end_s: 8, join_to_next: exact(16) }),
        makeSection({ start_s: 8, pickup_beats: 1, first_bar_s: 8.5 }),
    ])
    // The downbeat at 8 s completes a third measured bar before the new marker.
    const downbeats = [2, 4, 6, 8, 8.5, 10.5, 12.5, 14.5]
    const { draft, bars } = mapResult({ ...result, downbeats }, 32)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 17],
    )
    assert.deepEqual(bars, [
        { firstS: 2, durationS: 2, consistent: true },
        { firstS: 8.5, durationS: 2, consistent: true },
    ])
})

test('an exact pickup after a fractional restart needs only the full bar marker', () => {
    const result = makeResult([
        makeSection({ end_s: 8.15, join_to_next: { kind: 'by_time', beats: 16.3 } }),
        makeSection({ start_s: 8.15, end_s: 16.15, join_to_next: exact(16) }),
        makeSection({ start_s: 16.15, pickup_beats: 1, first_bar_s: 16.65 }),
    ])
    const { draft } = mapResult(result, 32)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 15, 16, 33],
    )
})

test('BPM rounding in a previous section does not turn a later exact join into a time join', () => {
    const t1 = (800 * 60) / 120.0004
    const t2 = t1 + (200 * 60) / 130.0004
    const result = makeResult([
        makeSection({ bpm: 120.0004, end_s: t1, join_to_next: exact(800) }),
        makeSection({ bpm: 130.0004, start_s: t1, end_s: t2, join_to_next: exact(200) }),
        makeSection({ bpm: 140, start_s: t2, end_s: t2 + 4 }),
    ])
    const { draft } = mapResult(result, t2 + 4)
    assert.deepEqual(
        draft.anchors.map((a) => a.beat),
        [0, 800, 1000],
    )
})
