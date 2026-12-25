import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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
    SHIP_RALL_S1_BAR_A,
    SHIP_RALL_S1_BAR_B,
    SHIP_RALL_S1_CALIBRATION_SHA256,
    SHIP_RALL_S1_CHANGE_MODE_THRESHOLD,
    sigmoidScalar,
    TEMPO_CLASSES,
} from '../../src/tempoDetect/reader'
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

const fixturePath = fileURLToPath(
    new URL('../fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz', import.meta.url),
)

function loadParityBundle(): ParityBundle {
    const gz = readFileSync(fixturePath)
    return JSON.parse(gunzipSync(gz).toString('utf8')) as ParityBundle
}

const PARITY_TOL = 1e-9

function compareRecursive(actual: unknown, expected: unknown, path: string): number {
    if (expected === null || typeof expected !== 'object') {
        if (typeof expected === 'number') {
            assert.equal(typeof actual, 'number', `Expected number at ${path}`)
            assert.ok(Number.isFinite(actual as number), `Non-finite number at ${path}`)
            const diff = Math.abs((actual as number) - expected)
            assert.ok(
                diff <= PARITY_TOL,
                `Float mismatch at ${path}: actual=${actual as number}, expected=${expected}, diff=${diff}`,
            )
            return diff
        }
        assert.strictEqual(actual, expected, `Value mismatch at ${path}`)
        return 0
    }

    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), `Expected array at ${path}`)
        assert.equal(
            actual.length,
            expected.length,
            `Array length mismatch at ${path}: actual=${actual.length}, expected=${expected.length}`,
        )
        let maxDiff = 0
        for (let i = 0; i < expected.length; i++) {
            const d = compareRecursive(actual[i], expected[i], `${path}[${i}]`)
            if (d > maxDiff) maxDiff = d
        }
        return maxDiff
    }

    assert.ok(
        actual !== null && typeof actual === 'object' && !Array.isArray(actual),
        `Expected object at ${path}`,
    )
    const aObj = actual as Record<string, unknown>
    const eObj = expected as Record<string, unknown>
    const aKeys = Object.keys(aObj).sort()
    const eKeys = Object.keys(eObj).sort()
    assert.deepEqual(aKeys, eKeys, `Object keys mismatch at ${path}`)

    let maxDiff = 0
    for (const key of eKeys) {
        const d = compareRecursive(aObj[key], eObj[key], `${path}.${key}`)
        if (d > maxDiff) maxDiff = d
    }
    return maxDiff
}

function assertAllFiniteJson(doc: ReaderV2Result): void {
    const serialized = JSON.stringify(doc)
    assert.ok(!serialized.includes('NaN'))
    assert.ok(!serialized.includes('Infinity'))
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

test('embedded default calibration matches frozen active model constants', () => {
    assert.equal(DEFAULT_CALIBRATION.model, 'ship_rall_s1')
    assert.equal(DEFAULT_CALIBRATION.barPlatt.a, SHIP_RALL_S1_BAR_A)
    assert.equal(DEFAULT_CALIBRATION.barPlatt.b, SHIP_RALL_S1_BAR_B)
    assert.equal(DEFAULT_CALIBRATION.changeModeThreshold, SHIP_RALL_S1_CHANGE_MODE_THRESHOLD)
    assert.equal(DEFAULT_CALIBRATION.calibrationSha256, SHIP_RALL_S1_CALIBRATION_SHA256)
})

test('Reader v2 achieves exact structural and <= 1e-9 float parity across all 8 synthetic fixtures', () => {
    const bundle = loadParityBundle()
    assert.equal(bundle.schema, 'reader-v2-parity-fixtures/1')
    assert.equal(bundle.cases.length, 8)
    assert.equal(bundle.code_sha256, FROZEN_READER_CODE_SHA256)
    assert.equal(bundle.calibration_sha256, SHIP_RALL_S1_CALIBRATION_SHA256)

    let globalMaxDiff = 0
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
        const caseMaxDiff = compareRecursive(actual2d, item.expected, item.name)
        assert.ok(caseMaxDiff <= PARITY_TOL)
        if (caseMaxDiff > globalMaxDiff) globalMaxDiff = caseMaxDiff

        // Also verify flat 50 fps tempo Float32Array produces identical output.
        const flat50 = new Float32Array(beat.length * TEMPO_CLASSES)
        for (let t = 0; t < beat.length; t++) {
            const row = item.inputs.tempo[t]
            if (!row) continue
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                flat50[t * TEMPO_CLASSES + c] = row[c] ?? 0
            }
        }
        const actualFlat50 = readTempoMap({ beat, bar, tempo: flat50 })
        compareRecursive(actualFlat50, item.expected, `${item.name}[flat50]`)

        // Also verify 12.5 Hz coarse stride-4 tempo Float32Array (inference worker shape).
        const tempoFrames = Math.ceil(beat.length / HEAD_STRIDE)
        const flatCoarse = new Float32Array(tempoFrames * TEMPO_CLASSES)
        for (let m = 0; m < tempoFrames; m++) {
            const row = item.inputs.tempo[m * HEAD_STRIDE]
            if (!row) continue
            for (let c = 0; c < TEMPO_CLASSES; c++) {
                flatCoarse[m * TEMPO_CLASSES + c] = row[c] ?? 0
            }
        }
        const actualCoarse = readTempoMap({ beat, bar, tempo: flatCoarse, tempoFrames })
        compareRecursive(actualCoarse, item.expected, `${item.name}[coarse12.5Hz]`)
    }
    assert.ok(globalMaxDiff <= PARITY_TOL)
})

test('zero-refusal edge cases: T=0, T<4, sub-second, silence, NaN/Inf, weak periodic', () => {
    // T = 0
    for (const doc of [
        readTempoMap({
            beat: new Float32Array(0),
            bar: new Float32Array(0),
            tempo: new Float32Array(0),
        }),
        readTempoMapNoTempo({ beat: new Float32Array(0), bar: new Float32Array(0) }),
    ]) {
        assertAllFiniteJson(doc)
        assert.equal(doc.fallback?.reason, 'short_audio')
        assert.equal(doc.fallback?.low_confidence, true)
        assert.deepEqual(doc.beats, [])
        assert.deepEqual(doc.downbeats, [])
    }

    // T < 4 (1, 2, 3 frames)
    for (const n of [1, 2, 3]) {
        const beat = new Float32Array(n).fill(-5)
        const bar = new Float32Array(n).fill(-5)
        const tempo = new Float32Array(n * TEMPO_CLASSES)
        for (const doc of [
            readTempoMap({ beat, bar, tempo }),
            readTempoMapNoTempo({ beat, bar }),
        ]) {
            assertAllFiniteJson(doc)
            assert.equal(doc.fallback?.reason, 'short_audio')
        }
    }

    // Sub-second clip (0.5 s = 25 frames)
    {
        const beat = new Float32Array(25).fill(-4)
        beat[12] = 5
        const bar = new Float32Array(25).fill(-4)
        const doc = readTempoMap({ beat, bar, tempo: new Float32Array(25 * TEMPO_CLASSES) })
        assertAllFiniteJson(doc)
        assert.equal(doc.fallback?.reason, 'short_audio')
    }

    // Complete silence (20 s)
    {
        const n = 20 * FPS
        const beat = new Float32Array(n).fill(-10)
        const bar = new Float32Array(n).fill(-10)
        const tempo = new Float32Array(n * TEMPO_CLASSES)
        const doc = readTempoMap({ beat, bar, tempo })
        assertAllFiniteJson(doc)
        assert.equal(doc.fallback?.reason, 'silent')
        assert.ok(doc.confidence <= 0.5)
    }

    // All NaN / +/-Inf
    {
        const n = 10 * FPS
        const beat = new Float32Array(n).fill(Number.NaN)
        const bar = new Float32Array(n).fill(Number.POSITIVE_INFINITY)
        const tempo = new Float32Array(n * TEMPO_CLASSES).fill(Number.NEGATIVE_INFINITY)
        beat[0] = Number.POSITIVE_INFINITY
        beat[1] = Number.NEGATIVE_INFINITY
        const doc = readTempoMap({ beat, bar, tempo })
        assertAllFiniteJson(doc)
        assert.equal(doc.fallback?.low_confidence, true)
    }

    // Spikes of NaN/+Inf/-Inf injected into a valid steady track still recover BPM
    {
        const bundle = loadParityBundle()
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
    }

    // Weak periodic pulses strictly below 0.0 logit exercise autocorrelation fallback
    {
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
    }
})

test('determinism and readTempoMapNoTempo mode', () => {
    const bundle = loadParityBundle()
    const stepCase = bundle.cases[2]
    assert.ok(stepCase)
    const input = {
        beat: Float32Array.from(stepCase.inputs.beat),
        bar: Float32Array.from(stepCase.inputs.bar),
        tempo: stepCase.inputs.tempo,
    }
    const a = readTempoMap(input)
    const b = readTempoMap(input)
    assert.equal(JSON.stringify(a), JSON.stringify(b))

    const nt = readTempoMapNoTempo({ beat: input.beat, bar: input.bar })
    assertAllFiniteJson(nt)
    assert.equal(nt.reader.mode, 'no_tempo')
    assert.ok(nt.sections.length >= 1)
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
