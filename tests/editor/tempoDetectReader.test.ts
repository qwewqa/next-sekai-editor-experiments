import fc from 'fast-check'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
    DEFAULT_CALIBRATION,
    formatHalfBeats,
    FPS,
    FROZEN_READER_CODE_SHA256,
    HEAD_STRIDE,
    js2Divergence,
    readTempoMap,
    readTempoMapNoTempo,
    roundHalfUp,
    sigmoidScalar,
    TEMPO_CLASSES,
} from '../../src/tempoDetect/reader'
import { kept } from '../../src/tempoDetect/reader/fit'
import { sortedMedian } from '../../src/tempoDetect/reader/primitives'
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

test('Reader v2 achieves exact structural and <= 1e-9 float parity across all 8 synthetic fixtures', () => {
    assert.equal(bundle.schema, 'reader-v2-parity-fixtures/1')
    assert.equal(bundle.fps, FPS)
    assert.equal(bundle.cases.length, 8)
    assert.equal(bundle.code_sha256, FROZEN_READER_CODE_SHA256)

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
        assertParity(actual2d, item.expected, item.name)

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
            assertParity(actual, item.expected, `${item.name} [stride ${stride}]`)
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
