import fc from 'fast-check'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
    DEFAULT_CALIBRATION,
    DEFAULT_READER_CONFIG,
    foldedClass,
    formatHalfBeats,
    FPS,
    HEAD_STRIDE,
    js2Divergence,
    READER_CODE_SHA256,
    READER_VERSION,
    readTempoMap,
    readTempoMapNoTempo,
    roundHalfUp,
    sigmoidScalar,
    TEMPO_CLASSES,
} from '../../src/tempoDetect/reader'
import { kept } from '../../src/tempoDetect/reader/fit'
import { bestPath, globalSegments, refitPath } from '../../src/tempoDetect/reader/globalPath'
import type { Peaks } from '../../src/tempoDetect/reader/primitives'
import { sortedMedian } from '../../src/tempoDetect/reader/primitives'
import {
    fitSegments,
    mergeSame,
    refineBoundaries,
    usable,
} from '../../src/tempoDetect/reader/segment'
import type { ReaderV2Result } from '../../src/tempoDetect/types'

type ParityCase = {
    readonly name: string
    readonly duration_s: number
    readonly inputs: {
        readonly beat: readonly number[]
        readonly bar: readonly number[]
        readonly tempo: readonly (readonly number[])[]
    }
    readonly expected: ReaderV2Result
}

type ParityBundle = {
    readonly schema: string
    readonly fps: number
    readonly code_sha256: string
    readonly calibration_sha256: string
    readonly calibration: {
        readonly model: string
        readonly bar_platt: { readonly bar_a: number; readonly bar_b: number }
        readonly change_mode_threshold: { readonly threshold: number }
    }
    readonly cases: readonly ParityCase[]
}

const fixturePath = new URL(
    '../fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz',
    import.meta.url,
)

const bundle = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString('utf8')) as ParityBundle

const PARITY_TOL = 1e-9

function assertParity(actual: unknown, expected: unknown, path: string): void {
    if (typeof expected === 'number') {
        assert.ok(
            typeof actual === 'number' && Number.isFinite(actual),
            `Invalid number at ${path}`,
        )
        assert.ok(
            Math.abs(actual - expected) <= PARITY_TOL,
            `${path} expected ${expected}, got ${actual}`,
        )
        return
    }
    if (expected === null || typeof expected !== 'object') {
        assert.equal(actual, expected, path)
        return
    }
    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), `Expected array at ${path}`)
        assert.equal(actual.length, expected.length, `${path}.length`)
        for (let i = 0; i < expected.length; i++)
            assertParity(actual[i], expected[i], `${path}[${i}]`)
        return
    }
    assert.ok(
        actual && typeof actual === 'object' && !Array.isArray(actual),
        `Expected object at ${path}`,
    )
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `Keys at ${path}`)
    const fields = actual as Record<string, unknown>
    for (const [key, value] of Object.entries(expected))
        assertParity(fields[key], value, `${path}.${key}`)
}

function assertAllFiniteJson(doc: ReaderV2Result): void {
    // Check each number before JSON.stringify turns NaN and Infinity into null.
    JSON.stringify(doc, (key, value: unknown) => {
        if (typeof value === 'number') assert.ok(Number.isFinite(value), `Non-finite ${key}`)
        return value
    })
    assert.equal(doc.schema, 'reader-v2/1')
    assert.equal(doc.refused, false)
    assert.equal(doc.reason, null)
    assert.ok(doc.sections.length >= 1)
    assert.ok(doc.confidence >= 0 && doc.confidence <= 1)
    for (const sec of doc.sections) {
        assert.ok(Number.isFinite(sec.bpm) && sec.bpm > 0)
        assert.ok(Number.isFinite(sec.start_s))
        assert.ok(Number.isFinite(sec.end_s) && sec.end_s >= sec.start_s - 1e-6)
        assert.ok(sec.confidence >= 0 && sec.confidence <= 1)
        assert.ok(sec.bar_confidence >= 0 && sec.bar_confidence <= 1)
    }
}

test('the default calibration matches the reference fixtures', () => {
    const { model, bar_platt, change_mode_threshold } = bundle.calibration
    assert.equal(DEFAULT_CALIBRATION.model, model)
    assert.equal(DEFAULT_CALIBRATION.barPlatt.a, bar_platt.bar_a)
    assert.equal(DEFAULT_CALIBRATION.barPlatt.b, bar_platt.bar_b)
    assert.equal(DEFAULT_CALIBRATION.changeModeThreshold, change_mode_threshold.threshold)
    assert.equal(DEFAULT_CALIBRATION.calibrationSha256, bundle.calibration_sha256)
})

// The reference reports local candidate windows. On changing tracks we now
// report the actual joins. Keep the reference timing and confidence checks.
function expectedResult(item: ParityCase): ReaderV2Result {
    const { reader, sections, change_candidates } = item.expected
    const changed = item.name === 'parity_step_120_150' || item.name === 'parity_multi_3sec'
    const candidates = changed
        ? change_candidates.map((c, i) => {
              const before = sections[i]!
              const after = sections[i + 1]!
              return {
                  ...c,
                  old_bpm: before.bpm,
                  new_bpm: after.bpm,
                  t_s: after.start_s,
                  score: Math.min(before.confidence, after.confidence),
                  window_s: [after.start_s, after.start_s] as const,
              }
          })
        : change_candidates
    return {
        ...item.expected,
        reader: { ...reader, version: READER_VERSION, code_sha256: READER_CODE_SHA256 },
        change_candidates: candidates,
    }
}

test('reference timing and confidence match all eight fixtures within 1e-9', () => {
    assert.equal(bundle.schema, 'reader-v2-parity-fixtures/1')
    assert.equal(bundle.fps, FPS)
    assert.equal(bundle.cases.length, 8)
    assert.equal(
        bundle.code_sha256,
        'abec35e7a33c545b8c34ca9b59677c520b865861c5ed6b9e8fa313010ee65d4c',
    )

    for (const item of bundle.cases) {
        const beat = Float32Array.from(item.inputs.beat)
        const bar = Float32Array.from(item.inputs.bar)
        const actual2d = readTempoMap(
            { beat, bar, tempo: item.inputs.tempo },
            {
                calibration: {
                    ...bundle.calibration,
                    calibration_sha256: bundle.calibration_sha256,
                },
            },
        )
        assertParity(actual2d, expectedResult(item), item.name)

        // A frame for every beat logit, or one for each worker stride.
        for (const stride of [1, HEAD_STRIDE]) {
            const frames = Math.ceil(beat.length / stride)
            const tempo = new Float32Array(frames * TEMPO_CLASSES)
            for (let i = 0; i < frames; i++) {
                const row = item.inputs.tempo[i * stride]
                if (row) tempo.set(row, i * TEMPO_CLASSES)
            }
            const actual =
                stride === 1
                    ? readTempoMap({ beat, bar, tempo })
                    : readTempoMap({ beat, bar, tempo, tempoFrames: frames })
            assertParity(actual, expectedResult(item), `${item.name} [stride ${stride}]`)
        }
    }
})

test('empty and sub-second clips get a low-confidence timing map', () => {
    for (const n of [0, 1, 2, 3, 25]) {
        const beat = new Float32Array(n).fill(n === 25 ? -4 : -5)
        if (n === 25) beat[12] = 5
        const bar = new Float32Array(n).fill(n === 25 ? -4 : -5)
        const tempo = new Float32Array(n * TEMPO_CLASSES)
        for (const doc of [
            readTempoMap({ beat, bar, tempo }),
            readTempoMapNoTempo({ beat, bar }),
        ]) {
            assertAllFiniteJson(doc)
            assert.equal(doc.fallback?.reason, 'short_audio', `${n} frames, ${doc.reader.mode}`)
            assert.equal(doc.fallback?.low_confidence, true)
            if (n === 0) {
                assert.deepEqual(doc.beats, [])
                assert.deepEqual(doc.downbeats, [])
            }
        }
    }
})

test('silence produces a low-confidence fallback', () => {
    const n = 20 * FPS
    const beat = new Float32Array(n).fill(-10)
    const bar = new Float32Array(n).fill(-10)
    const tempo = new Float32Array(n * TEMPO_CLASSES)
    const doc = readTempoMap({ beat, bar, tempo })
    assertAllFiniteJson(doc)
    assert.equal(doc.fallback?.reason, 'silent')
    assert.ok(doc.confidence <= 0.5)
})

test('non-finite inputs still produce finite timing', () => {
    const n = 10 * FPS
    const beat = new Float32Array(n).fill(Number.NaN)
    const bar = new Float32Array(n).fill(Number.POSITIVE_INFINITY)
    const tempo = new Float32Array(n * TEMPO_CLASSES).fill(Number.NEGATIVE_INFINITY)
    beat[0] = Number.POSITIVE_INFINITY
    beat[1] = Number.NEGATIVE_INFINITY
    const doc = readTempoMap({ beat, bar, tempo })
    assertAllFiniteJson(doc)
    assert.equal(doc.fallback?.low_confidence, true)
})

test('a few invalid frames leave the 128 BPM tempo intact', () => {
    const steady = bundle.cases[0]
    assert.ok(steady)
    const beat = Float32Array.from(steady.inputs.beat)
    const bar = Float32Array.from(steady.inputs.bar)
    const tempo = steady.inputs.tempo.map((row) => [...row])
    beat[10] = Number.NaN
    beat[15] = Number.POSITIVE_INFINITY
    beat[20] = Number.NEGATIVE_INFINITY
    bar[12] = Number.POSITIVE_INFINITY
    bar[18] = Number.NEGATIVE_INFINITY
    bar[22] = Number.NaN
    const row8 = tempo[8]
    if (row8) row8[3] = Number.NaN
    const doc = readTempoMap({ beat, bar, tempo })
    assertAllFiniteJson(doc)
    const bpm = doc.sections[0]?.bpm ?? 0
    assert.ok(Math.abs(bpm - 128) <= 2, `Expected ~128 BPM, got ${bpm}`)
})

test('weak periodic pulses recover a multiple of 120 BPM without tempo input', () => {
    const n = 18 * FPS
    const beat = new Float32Array(n).fill(-6)
    const bar = new Float32Array(n).fill(-6)
    const period = 0.5 // 120 BPM
    for (let k = 0; k < 32; k++) {
        const f0 = (1.0 + k * period) * FPS
        for (
            let f = Math.max(0, Math.floor(f0) - 3);
            f <= Math.min(n - 1, Math.ceil(f0) + 3);
            f++
        ) {
            const df = f - f0
            const val = -6 + 4.5 * Math.exp((-0.5 * df * df) / (0.85 * 0.85))
            if (val > (beat[f] ?? -6)) beat[f] = val
        }
    }
    const doc = readTempoMapNoTempo({ beat, bar })
    assertAllFiniteJson(doc)
    assert.equal(doc.reader.mode, 'no_tempo')
    assert.equal(doc.fallback?.reason, 'few_beats')
    const bpm = doc.sections[0]?.bpm ?? 0
    assert.ok(
        [0.5, 1, 2].some((f) => Math.abs(bpm - 120 * f) / (120 * f) < 0.05),
        `Expected octave-consistent 120 BPM, got ${bpm}`,
    )
})

test('weak offbeats alone do not double a 50 BPM pulse', () => {
    const beat = new Float32Array(510).fill(-6)
    const bar = new Float32Array(510).fill(-6)
    for (let i = 30; i < beat.length; i += 60) {
        beat[i] = 3
        beat[i + 30] = 0.5
    }
    assert.equal(readTempoMapNoTempo({ beat, bar }).sections[0]?.bpm, 50)

    // A bar every two pulses can also fit four beats at 100 BPM.
    for (let i = 30; i < bar.length; i += 120) bar[i] = 5
    assert.equal(readTempoMapNoTempo({ beat, bar }).sections[0]?.bpm, 100)
})

test('a steady opening sets the tempo despite later offbeats', () => {
    const beat = new Float32Array(300).fill(-8)
    const bar = new Float32Array(300).fill(-8)
    // Eight beats at 120 BPM, then a missing beat and four peaks a third of a beat late.
    for (let i = 0; i < 12; i++) {
        if (i !== 8) beat[5 + 25 * i] = 5
        if (i >= 8) beat[13 + 25 * i] = 5
    }
    const result = readTempoMapNoTempo({ beat, bar })
    assert.equal(result.sections[0]?.bpm, 120)
    assert.ok(!result.fallback)
})

test('determinism and readTempoMapNoTempo mode', () => {
    const stepCase = bundle.cases[2]
    assert.ok(stepCase)
    const input = {
        beat: Float32Array.from(stepCase.inputs.beat),
        bar: Float32Array.from(stepCase.inputs.bar),
        tempo: stepCase.inputs.tempo,
    }
    assert.equal(JSON.stringify(readTempoMap(input)), JSON.stringify(readTempoMap(input)))

    const nt = readTempoMapNoTempo({ beat: input.beat, bar: input.bar })
    assertAllFiniteJson(nt)
    assert.equal(nt.reader.mode, 'no_tempo')
})

test('math primitives obey roundHalfUp, overflow-safe sigmoid, and 0*log(0)-safe JS2', () => {
    assert.equal(roundHalfUp(0.5), 1)
    assert.equal(roundHalfUp(1.5), 2)
    assert.equal(roundHalfUp(2.5), 3)
    assert.equal(roundHalfUp(-0.5), 0)

    assert.equal(sigmoidScalar(1000), 1)
    assert.equal(sigmoidScalar(-1000), 0)
    assert.equal(sigmoidScalar(0), 0.5)

    assert.equal(js2Divergence(Float64Array.from([0, 0]), Float64Array.from([1, 0])), 0)
    assert.equal(js2Divergence(Float64Array.from([1, 0]), Float64Array.from([1, 0])), 0)
    assert.ok(
        Math.abs(js2Divergence(Float64Array.from([1, 0]), Float64Array.from([0, 1])) - 1) <= 1e-12,
    )

    assert.equal(formatHalfBeats(80), '40')
    assert.equal(formatHalfBeats(81), '81/2')
})

test('a beat keeps the closest peak and the first one on a tie', () => {
    const times = Float64Array.of(0.93, 0.98, 1.2, 1.95, 2.05, 2.3, 3)
    const weights = Float64Array.of(1, 2, 3, 4, 5, 6, 7)
    const { ks, ts, ws } = kept(times, weights, 2, 1)
    assert.deepEqual([...ks], [-1, 0, 1])
    assert.deepEqual([...ts], [0.98, 1.95, 3])
    assert.deepEqual([...ws], [2, 4, 7])
})

test('the median matches a full sort without reordering the residuals', () => {
    fc.assert(
        fc.property(
            fc.array(fc.integer({ min: -100, max: 100 }), { minLength: 25, maxLength: 1000 }),
            (values) => {
                const residuals = Float64Array.from(values)
                const sorted = residuals.slice().sort()
                const mid = sorted.length >>> 1
                const expected = (sorted[mid]! + sorted[(sorted.length - 1) >>> 1]!) / 2
                assert.equal(sortedMedian(residuals), expected)
                assert.deepEqual([...residuals], values)
            },
        ),
    )
})

function pulseStep(from: number, to: number, beatsAfter: number, leadS = 0, drop = 0) {
    const cut = 0.5 + (32 * 60) / from
    const n = Math.ceil((cut + (beatsAfter * 60) / to) * FPS)
    const beat = new Float32Array(n).fill(-8)
    const bar = beat.slice()
    const tempo = new Float32Array(n * TEMPO_CLASSES).fill(-5)
    for (let k = -32; k < beatsAfter; k++) {
        if (k < 0 && k >= -drop) continue
        const frame = Math.round((cut + (k * 60) / (k < 0 ? from : to)) * FPS)
        beat[frame] = 7
        if (k % 4 === 0) bar[frame] = 8
    }
    for (let i = 0; i < n; i++) {
        const period = 60 / (i / FPS < cut - leadS ? from : to)
        tempo[i * TEMPO_CLASSES + foldedClass(period)] = 5
    }
    return { beat, bar, tempo, cut }
}

test('a short 150 to 225 change survives when the tempo estimate leads the pulse', () => {
    const input = pulseStep(150, 225, 16, 2)
    // Keep the pulse just above the calibrated beat threshold.
    for (let i = 0; i < input.beat.length; i++) {
        if (input.beat[i] === 7) input.beat[i] = 1.5
    }
    const result = readTempoMap(input)
    assertAllFiniteJson(result)
    assert.deepEqual(
        result.sections.map((s) => s.bpm),
        [150, 225],
    )
    assert.ok(Math.abs(result.sections[1]!.start_s - input.cut) < 0.02)
    assert.deepEqual(readTempoMap(input), result)
})

test('the reader keeps 3:2 changes across a gap in either direction', () => {
    for (const [from, to] of [
        [120, 180],
        [180, 120],
    ] as const) {
        const input = pulseStep(from, to, 32, 0, 2)
        const result = readTempoMap(input)
        assert.deepEqual(
            result.sections.map((s) => s.bpm),
            [from, to],
        )
        assert.ok(Math.abs(result.sections[1]!.start_s - input.cut) < 0.02)
    }
})

test('triplet fills and octave changes keep a single pulse', () => {
    const fill = pulseStep(120, 120, 32)
    for (let k = 0; k < 16; k++) {
        for (const f of [1 / 3, 2 / 3]) {
            fill.beat[Math.round((fill.cut + (k + f) * 0.5) * FPS)] = 4
        }
    }
    assert.deepEqual(
        readTempoMap(fill).sections.map((s) => s.bpm),
        [120],
    )
    for (const input of [pulseStep(90, 180, 32), pulseStep(180, 90, 32)]) {
        assert.equal(readTempoMap(input).sections.length, 1)
    }
})

test('the reader identifies the decoder sources', () => {
    const hash = createHash('sha256')
    for (const name of [
        'bars',
        'calibration',
        'decode',
        'fit',
        'globalPath',
        'primitives',
        'segment',
        'tempo',
    ]) {
        const file = name + '.ts'
        const source = readFileSync(
            new URL('../../src/tempoDetect/reader/' + file, import.meta.url),
            'utf8',
        )
        hash.update(file + '\0')
        hash.update(source.replaceAll('\r\n', '\n').replace(READER_CODE_SHA256, '<digest>'))
    }
    assert.equal(READER_CODE_SHA256, hash.digest('hex'))
})

test('on changing tracks a downbeat can place the join after two missing beats', () => {
    const cut = 1 + (32 * 60) / 140
    const pk = gridPeaks([
        ...Array.from({ length: 30 }, (_, i) => 1 + (i * 60) / 140 + (i === 29 ? 0.02 : 0)),
        ...Array.from({ length: 32 }, (_, i) => cut + (i * 60) / 190),
    ])
    const bars = gridPeaks([cut])
    const split = (bonus: number) => refineBoundaries(pk, bars, spans(pk, [0, 30]), bonus)[1]?.i0
    assert.equal(split(DEFAULT_READER_CONFIG.refineBonus), 29)
    assert.equal(split(DEFAULT_READER_CONFIG.changingRefineBonus), 30)
})

test('a triplet fill on a changing track keeps the later tempo change', () => {
    const input = pulseStep(120, 180, 32)
    for (const beats of [8, 16]) {
        for (let k = -8 - beats; k < -8; k++) {
            for (const f of [1 / 3, 2 / 3]) {
                input.beat[Math.round((input.cut + (k + f) * 0.5) * FPS)] = 4
            }
        }
        const result = readTempoMap(input)
        // A long fill can already produce a third section at triple tempo in the baseline.
        assert.ok(result.sections.length <= (beats === 8 ? 2 : 3))
        if (beats === 8)
            assert.deepEqual(
                result.sections.map((s) => s.bpm),
                [120, 180],
            )
        assert.ok(Math.abs(result.sections.at(-1)!.start_s - input.cut) < 0.02)
    }
})

test('global segmentation scores the same path as exhaustive interval search', () => {
    const grids = [
        { origin: 0, period: 0.4 },
        { origin: 4, period: 0.3 },
        { origin: 7, period: 0.5 },
    ]
    const bars = Float64Array.of(4.02, 7)
    for (const offset of [0, 0.025, -0.04]) {
        const times = Float64Array.from({ length: 31 }, (_, i) =>
            i < 10 ? i * 0.4 : i < 20 ? 4 + (i - 10) * 0.3 + offset : 7 + (i - 20) * 0.5,
        )
        const weights = times.map((_, i) => (i % 4 === 0 ? 0.72 : 0.99))
        const got = bestPath(times, weights, bars, grids)
        assert.ok(got)
        // Evaluate every legal span with every grid directly, without prefix sums.
        function span(start: number, end: number) {
            return Math.max(
                ...grids.map(({ origin, period }) => {
                    function match(i: number) {
                        const t = times[i]!
                        const near = origin + period * Math.round((t - origin) / period)
                        return Math.max(0, 1 - ((near - t) / 0.035) ** 2)
                    }
                    let score = 0
                    if (start > 0) score -= 2 * (1 - match(start))
                    if (end < times.length) {
                        score -= 6 + 1.6 * (1 - match(end))
                        if (bars.some((t) => Math.abs(t - times[end]!) <= 0.07)) score += 1.5
                    }
                    for (let j = start; j < end; j++) score += weights[j]! * match(j)
                    return score
                }),
            )
        }
        function exhaustive(j: number): number {
            let high = span(j, times.length)
            for (let end = j + 8; end <= times.length - 8; end++)
                high = Math.max(high, span(j, end) + exhaustive(end))
            return high
        }
        const score = got.starts.reduce(
            (total, j, i) => total + span(j, got.starts[i + 1] ?? times.length),
            0,
        )
        assert.ok(Math.abs(score - exhaustive(0)) < 1e-8)
        assert.ok(Math.abs(score - got.score) < 1e-8)
        if (offset === 0) assert.deepEqual(got.starts, [0, 10, 20])
    }
})

test('the reader publishes the chosen tempo changes and leaves beat-only calls alone', () => {
    for (const [from, to, drop] of [
        [150, 225, 0],
        [180, 120, 2],
    ] as const) {
        const input = pulseStep(from, to, 32, 0, drop)
        const result = readTempoMap(input)
        assertAllFiniteJson(result)
        assert.equal(result.reader.version, '2.2.0')
        assert.equal(result.reader.code_sha256, READER_CODE_SHA256)
        assert.deepEqual(
            result.sections.map((s) => s.bpm),
            [from, to],
        )
        assert.ok(Math.abs(result.sections[1]!.start_s - input.cut) < 0.02)
        assert.deepEqual(
            result.change_candidates.map((c) => [c.t_s, c.old_bpm, c.new_bpm, c.accepted]),
            [[result.sections[1]!.start_s, from, to, true]],
        )
        assert.deepEqual(readTempoMap(input), result)
        const beatOnly = readTempoMapNoTempo(input)
        assert.deepEqual(beatOnly, readTempoMap({ beat: input.beat, bar: input.bar }))
    }
})

test('global segmentation keeps the local run if capped, too short or missing usable fits', () => {
    for (const n of [15, 32, 1801]) {
        const times = Float64Array.from({ length: n }, (_, i) => i * 0.01)
        const peaks = { times, probs: times.map(() => 1), logits: times.map(() => 7) }
        const base = { i0: 0, i1: n, run: 0, line: null, rejectedGain: 1, margin: 0, factor: 1 }
        const result = globalSegments(peaks, peaks, [[0, n]], [base])
        assert.equal(result.length, 1)
        assert.equal(result[0], base)
    }
})

test('the peak before a join can support both grids but earns credit only once', () => {
    const times = Float64Array.from({ length: 40 }, (_, i) =>
        i < 20 ? i * 0.4 : 8 + (i - 20) * 0.42,
    )
    const path = bestPath(
        times,
        times.map(() => 1),
        Float64Array.of(8),
        [
            { origin: 0, period: 0.4 },
            { origin: 8, period: 0.42 },
        ],
    )
    assert.deepEqual(path?.starts, [0, 20])
    assert.equal(path?.score, 40 - 6 + 1.5)
})

function gridPeaks(times: number[]) {
    const t = Float64Array.from(times)
    return { times: t, probs: t.map(() => 1), logits: t.map(() => 7) }
}

function spans(pk: Peaks, starts: number[]) {
    return fitSegments(
        pk,
        starts.map((i0, i) => ({
            i0,
            i1: starts[i + 1] ?? pk.times.length,
            run: 0,
            line: null,
            margin: 0,
            rejectedGain: 0,
            factor: 1,
        })),
    )
}

test('a short fit can use the next peak without losing the next section', () => {
    const pk = gridPeaks([
        ...Array.from({ length: 7 }, (_, i) => i * 0.5),
        3.25,
        3.5,
        ...Array.from({ length: 16 }, (_, i) => 4 + i * 0.4),
    ])
    const parts = spans(pk, [0, 8])
    assert.equal(usable(parts[0]!.line), false)
    const base = spans(pk, [0])
    const result = refitPath(pk, parts, base)
    assert.deepEqual(
        result.map((s) => s.i0),
        [0, 9],
    )
    assert.ok(result.every((s) => usable(s.line)))
    assert.deepEqual(
        base.map((s) => s.i0),
        [0],
    )
})

test('a partial refit keeps shared boundaries without adding sections', () => {
    const pk = gridPeaks([
        ...Array.from({ length: 16 }, (_, i) => i * 0.5),
        ...Array.from({ length: 16 }, (_, i) => 8 + i * 0.4),
        14.4,
        14.76,
        15.35,
        15.82,
        16.41,
        17.1,
        17.33,
        18.48,
    ])
    const parts = spans(pk, [0, 16, 32])
    assert.equal(usable(parts[2]!.line), false)
    const simpler = spans(pk, [0, 32])
    assert.equal(refitPath(pk, spans(pk, [0, 16, 32]), simpler), simpler)
    const base = spans(pk, [0, 8, 32])
    const result = refitPath(pk, parts, base)
    assert.deepEqual(
        result.map((s) => s.i0),
        [0, 16, 32],
    )
    assert.equal(result.at(-1), base.at(-1))
})

test('merging nearby tempos must preserve the timing of both sections', () => {
    const pk = gridPeaks([
        ...Array.from({ length: 48 }, (_, i) => i * 0.4),
        ...Array.from({ length: 48 }, (_, i) => 19.2 + i * 0.4018),
    ])
    assert.equal(mergeSame(pk, spans(pk, [0, 48]), true).length, 2)
    const same = gridPeaks(Array.from({ length: 96 }, (_, i) => i * 0.4))
    assert.equal(mergeSame(same, spans(same, [0, 48]), true).length, 1)
})
