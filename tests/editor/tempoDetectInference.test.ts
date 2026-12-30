import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { unpackModelBundle } from '../../src/tempoDetect/inference/brotli'
import { fetchModelConfig } from '../../src/tempoDetect/inference/fetchAssets'
import {
    TEMPO_DETECT_MANIFEST,
    parseModelConfig,
    sha256Hex,
} from '../../src/tempoDetect/inference/manifest'
import {
    computeLogMel,
    downmixToMono,
    kaiserSincResample,
    logMelFrom22050,
    roundToFloat16,
} from '../../src/tempoDetect/inference/mel'
import {
    extractDownWeights,
    extractEncWeights,
    extractSlidingLayerWeights,
    extractUpWeights,
} from '../../src/tempoDetect/inference/onnxWeights'
import { copyMono } from '../../src/tempoDetect/inference/pcm'
import { WasmInferenceEngine } from '../../src/tempoDetect/inference/wasmEngine'
import {
    MELS,
    STRIDE,
    TEMPO_CLASSES,
    WindowStitcher,
    hannWeights,
    spansOf,
} from '../../src/tempoDetect/inference/windows'
import { ReaderV2 } from '../../src/tempoDetect/reader'
import { TempoDetectError } from '../../src/tempoDetect/types'

const root = fileURLToPath(new URL('../..', import.meta.url))
const assetPath = (file: string) => `${root}/public/${TEMPO_DETECT_MANIFEST.assetDir}/${file}`

function makeSyntheticClickTrack(sampleRate: number, durationS: number, bpm: number): Float32Array {
    const total = Math.round(sampleRate * durationS)
    const pcm = new Float32Array(total)
    const beatPeriod = 60 / bpm
    const clickLen = Math.round(sampleRate * 0.025)
    for (let k = 0; ; k++) {
        const start = Math.round((0.5 + k * beatPeriod) * sampleRate)
        if (start >= total) break
        const isDownbeat = k % 4 === 0
        const freq = isDownbeat ? 120 : 240
        const amp = isDownbeat ? 0.9 : 0.65
        for (let i = 0; i < clickLen && start + i < total; i++) {
            const env = Math.exp((-6 * i) / clickLen)
            const t = i / sampleRate
            const tone =
                Math.sin(2 * Math.PI * freq * t) + 0.5 * Math.sin(2 * Math.PI * freq * 3 * t)
            pcm[start + i] = (pcm[start + i] ?? 0) + amp * env * tone * 0.5
        }
    }
    return pcm
}

let cachedUnpacked: Promise<{
    cfg: ReturnType<typeof parseModelConfig>
    graphs: Map<string, Uint8Array>
}> | null = null

function loadBundledGraphs() {
    cachedUnpacked ??= (async () => {
        const cfgBytes = new Uint8Array(readFileSync(assetPath(TEMPO_DETECT_MANIFEST.configFile)))
        assert.equal(await sha256Hex(cfgBytes), TEMPO_DETECT_MANIFEST.configSha256)
        const cfg = parseModelConfig(JSON.parse(new TextDecoder().decode(cfgBytes)))
        const packed = new Uint8Array(readFileSync(assetPath(TEMPO_DETECT_MANIFEST.bundleFile)))
        const packedHash = await sha256Hex(packed)
        assert.equal(packedHash, TEMPO_DETECT_MANIFEST.bundleSha256)
        const graphs = await unpackModelBundle(packed, cfg, undefined, packedHash)
        return { cfg, graphs }
    })()
    return cachedUnpacked
}

test('Brotli-11 model bundle unpacks and verifies all 17 graph SHA-256 checksums', async () => {
    const { cfg, graphs } = await loadBundledGraphs()
    assert.equal(graphs.size, 17)
    let totalBytes = 0
    for (const name of cfg.graphs) {
        const slice = graphs.get(name)
        assert.ok(slice, `missing graph ${name}`)
        assert.equal(slice.byteLength, cfg.graphBytes[name])
        totalBytes += slice.byteLength
    }
    assert.equal(totalBytes, TEMPO_DETECT_MANIFEST.totalGraphBytes)

    // Tampered compressed bytes fail closed with corruptAsset.
    const tampered = new Uint8Array(readFileSync(assetPath(TEMPO_DETECT_MANIFEST.bundleFile)))
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
    await assert.rejects(
        unpackModelBundle(tampered, cfg),
        (err: unknown) => err instanceof TempoDetectError && err.code === 'corruptAsset',
    )
})

test('ONNX protobuf parser extracts finite weights for all 17 graphs', async () => {
    const { graphs } = await loadBundledGraphs()

    const enc = extractEncWeights(graphs.get('enc')!)
    assert.equal(enc.blocks.length, 3)
    assert.equal(enc.linearWeight.length, 1024 * 256)
    assert.ok(enc.linearWeight.every(Number.isFinite))

    for (let i = 0; i < 7; i++) {
        const lw = extractSlidingLayerWeights(graphs.get(`l${i}`)!, 'local')
        assert.equal(lw.qkvWeight.length, 256 * 768)
        assert.equal(lw.ropeAngles?.length, 384 * 32)
    }
    const l7 = extractSlidingLayerWeights(graphs.get('l7')!, 'localFinal')
    assert.equal(l7.beatBarWeight?.length, 256 * 2)
    assert.equal(l7.beatBarBias?.length, 2)

    const down = extractDownWeights(graphs.get('down')!)
    assert.equal(down.weight.length, 256 * 256 * 8)

    const t0 = extractSlidingLayerWeights(graphs.get('t0')!, 'trunkFirst')
    assert.equal(t0.startVec?.length, 256)
    assert.equal(t0.endVec?.length, 256)
    assert.equal(t0.ropeFreqs?.length, 16)

    for (let i = 1; i <= 4; i++) {
        const ti = extractSlidingLayerWeights(graphs.get(`t${i}`)!, 'trunk')
        assert.equal(ti.ropeFreqs?.length, 16)
    }
    const t5 = extractSlidingLayerWeights(graphs.get('t5')!, 'trunkFinal')
    assert.equal(t5.trunkNormGamma?.length, 256)
    assert.equal(t5.tempoWeight?.length, 256 * 24)

    const up = extractUpWeights(graphs.get('up')!)
    assert.equal(up.weight.length, 256 * 256 * 8)
})

test('audio frontend downmixes, resamples with Kaiser-sinc, and computes Slaney log-mel', () => {
    const left = Float32Array.from([1, -1, 0.5, 0.25])
    const right = Float32Array.from([0, 1, 0.5, -0.25])
    assert.deepEqual([...downmixToMono([left, right])], [0.5, 0, 0.5, 0])

    // 44.1 kHz 440 Hz sine resampled to 22,050 Hz preserves amplitude and length.
    const inRate = 44_100
    const nIn = inRate
    const sine = new Float32Array(nIn)
    for (let i = 0; i < nIn; i++) sine[i] = Math.sin((2 * Math.PI * 440 * i) / inRate)
    const resampled = kaiserSincResample(sine, inRate, 22_050)
    assert.equal(resampled.length, 22_050)
    let maxErr = 0
    for (let i = 500; i < 21_550; i++) {
        const expected = Math.sin((2 * Math.PI * 440 * i) / 22_050)
        maxErr = Math.max(maxErr, Math.abs((resampled[i] ?? 0) - expected))
    }
    assert.ok(maxErr < 1e-4, `Expected resampled sine max error < 1e-4, got ${maxErr}`)

    // 48 kHz -> 22.05 kHz rational polyphase (147/320) output length matches ceil(n * 147 / 320).
    const resampled48 = kaiserSincResample(new Float32Array(48_000), 48_000, 22_050)
    assert.equal(resampled48.length, 22_050)

    // Log-mel on silence is exact zeros with T = 1 + floor(N / 441).
    const silentMel = logMelFrom22050(new Float32Array(22_050))
    assert.equal(silentMel.length, 51 * MELS)
    assert.ok(silentMel.every((v) => v === 0))

    // Float16 round-trip matches IEEE-754 binary16 precision.
    assert.equal(roundToFloat16(0), 0)
    assert.equal(roundToFloat16(1.5), 1.5)
    assert.ok(Math.abs(roundToFloat16(Math.PI) - 3.140625) < 1e-6)

    // Abort guard stops mel computation immediately.
    assert.throws(
        () =>
            computeLogMel([sine], inRate, {
                checkAborted: () => {
                    throw new TempoDetectError('aborted', 'canceled')
                },
            }),
        (err: unknown) => err instanceof TempoDetectError && err.code === 'aborted',
    )
})

test('Detect copies mono and stereo in blocks across playback and stops on cancellation', async (t) => {
    let now = 0
    t.mock.method(performance, 'now', () => (now += 10))
    const length = 524_301
    let channels = [new Float32Array(length).fill(0.5), new Float32Array(length).fill(-0.25)]
    channels[0]![length - 1] = NaN
    const buffer = {
        numberOfChannels: channels.length,
        length,
        getChannelData: () => assert.fail('Expected a bounded read'),
        copyFromChannel(out: Float32Array, index: number, start = 0) {
            assert.ok(out.length < length)
            out.set(channels[index]!.subarray(start, start + out.length))
        },
    }
    const pending = copyMono(buffer, () => true)
    // Playback can take the old views while Detect yields.
    channels = structuredClone(channels, { transfer: channels.map((ch) => ch.buffer) })
    const mono = await pending
    assert.deepEqual(mono, downmixToMono(channels))
    assert.equal(mono?.at(-1), -0.125)
    const single = await copyMono({ ...buffer, numberOfChannels: 1 }, () => true)
    assert.deepEqual(single, channels[0])

    let active = true
    const canceled = copyMono(buffer, () => active)
    active = false
    assert.equal(await canceled, undefined)
})

test('spansOf and WindowStitcher perform exact Hann-blended multi-window stitching', () => {
    assert.deepEqual(spansOf(4751), [[0, 4751]])
    assert.deepEqual(spansOf(15_000), [
        [0, 10_000],
        [5120, 15_000],
    ])
    assert.deepEqual(spansOf(30_000), [
        [0, 12_000],
        [5888, 17_888],
        [11_776, 23_776],
        [18_176, 30_000],
    ])

    const wt = hannWeights(4)
    assert.ok(Math.abs((wt[0] ?? 0) - (wt[3] ?? 0)) < 1e-12)
    assert.ok((wt[1] ?? 0) > (wt[0] ?? 0))

    // Linear ramp signals across a 3-window song stitch back without boundary discontinuities.
    const frames = 20_000
    const spans = spansOf(frames)
    assert.ok(spans.length >= 2)
    const stitcher = new WindowStitcher(frames, spans.length)
    for (const [from, to] of spans) {
        const len = to - from
        const beat = new Float32Array(len)
        const bar = new Float32Array(len)
        const nCoarse = Math.ceil(len / STRIDE)
        const coarse = new Float32Array(nCoarse * TEMPO_CLASSES)
        for (let i = 0; i < len; i++) {
            beat[i] = (from + i) * 0.001
            bar[i] = -2.0 + (from + i) * 0.0005
        }
        for (let p = 0; p < nCoarse; p++) {
            for (let c = 0; c < TEMPO_CLASSES; c++) coarse[p * TEMPO_CLASSES + c] = c * 0.25
        }
        stitcher.addWindow(from, to, { beat, bar, coarse, coarseWidth: TEMPO_CLASSES })
    }
    const stitched = stitcher.finalize()
    let maxBeatErr = 0
    let maxTempoErr = 0
    for (let i = 0; i < frames; i++) {
        maxBeatErr = Math.max(maxBeatErr, Math.abs((stitched.beat[i] ?? 0) - i * 0.001))
        maxTempoErr = Math.max(
            maxTempoErr,
            Math.abs((stitched.tempo[i * TEMPO_CLASSES + 7] ?? 0) - 1.75),
        )
    }
    assert.ok(maxBeatErr < 1e-4, `maxBeatErr=${maxBeatErr}`)
    assert.ok(maxTempoErr < 1e-5, `maxTempoErr=${maxTempoErr}`)
})

test('rten.wasm ABI v2 smoke test executes all 17 graphs on synthetic audio and supports cancellation', async () => {
    const { cfg, graphs } = await loadBundledGraphs()
    const wasmBytes = new Uint8Array(readFileSync(assetPath(TEMPO_DETECT_MANIFEST.wasmFile)))
    assert.equal(await sha256Hex(wasmBytes), TEMPO_DETECT_MANIFEST.wasmSha256)

    const pcm = makeSyntheticClickTrack(22_050, 5.0, 120)
    const { mel, frames } = computeLogMel([pcm], 22_050, { roundF16: true })
    assert.equal(frames, 251)

    const engine = await WasmInferenceEngine.create(wasmBytes)
    const progress: number[] = []
    const logits = engine.runSong(mel, frames, cfg, graphs, {
        onProgress: (f) => progress.push(f),
    })

    assert.equal(logits.frames, frames)
    assert.equal(logits.beat.length, frames)
    assert.equal(logits.bar.length, frames)
    assert.equal(logits.tempo.length, frames * TEMPO_CLASSES)
    assert.ok(logits.beat.every(Number.isFinite))
    assert.ok(logits.bar.every(Number.isFinite))
    assert.ok(logits.tempo.every(Number.isFinite))
    assert.ok(progress.length > 10 && progress.at(-1) === 1)

    // Synthetic 120 BPM clicks should activate positive beat logits.
    let maxBeat = -Infinity
    for (const v of logits.beat) if (v > maxBeat) maxBeat = v
    assert.ok(maxBeat > 0, `Expected positive beat logit on 120 BPM click track, got ${maxBeat}`)

    // Cancellation mid-run aborts cleanly.
    let steps = 0
    assert.throws(
        () =>
            engine.runSong(mel, frames, cfg, graphs, {
                checkAborted: () => {
                    if (++steps > 3) throw new TempoDetectError('aborted', 'canceled')
                },
            }),
        (err: unknown) => err instanceof TempoDetectError && err.code === 'aborted',
    )
})

test('fetchAssets reports fetchFailed, corruptAsset, and aborted errors cleanly', async () => {
    const originalFetch = globalThis.fetch
    try {
        // Pre-aborted signal returns aborted immediately.
        const preAborted = new AbortController()
        preAborted.abort()
        await assert.rejects(
            fetchModelConfig('https://example.test/', preAborted.signal),
            (err: unknown) => err instanceof TempoDetectError && err.code === 'aborted',
        )

        // HTTP 500 returns fetchFailed.
        globalThis.fetch = (async () =>
            new Response('error', { status: 500 })) as typeof globalThis.fetch
        await assert.rejects(
            fetchModelConfig('https://example.test/', new AbortController().signal),
            (err: unknown) => err instanceof TempoDetectError && err.code === 'fetchFailed',
        )

        // Checksum mismatch returns corruptAsset.
        globalThis.fetch = (async () =>
            new Response('{"corrupt":true}', { status: 200 })) as typeof globalThis.fetch
        await assert.rejects(
            fetchModelConfig('https://example.test/', new AbortController().signal),
            (err: unknown) => err instanceof TempoDetectError && err.code === 'corruptAsset',
        )
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('sha256Hex hashes sliced subarrays without reading outside the view', async () => {
    const full = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
    const slice = full.subarray(2, 6)
    const standalone = Uint8Array.from([3, 4, 5, 6])
    assert.equal(await sha256Hex(slice), await sha256Hex(standalone))
    assert.notEqual(await sha256Hex(slice), await sha256Hex(full))
})

test('the tempo display averages probabilities within each complete four-frame block', () => {
    const frames = 2 * STRIDE + 1
    const beat = new Float32Array(frames)
    const bar = new Float32Array(frames)
    const tempo = new Float32Array(frames * TEMPO_CLASSES)
    // The first frame gives class zero half the probability. The next three are uniform.
    tempo[0] = Math.log(TEMPO_CLASSES - 1)
    tempo[STRIDE * TEMPO_CLASSES + 12] = 8
    const reader = new ReaderV2()
    const { tempoProbabilities } = reader.readWithTempo({ beat, bar, tempo })
    assert.equal(tempoProbabilities.length, 2 * TEMPO_CLASSES)
    assert.ok(Math.abs(tempoProbabilities[0]! - (0.5 + 3 / TEMPO_CLASSES) / 4) < 1e-6)
    assert.ok(tempoProbabilities[TEMPO_CLASSES + 12]! > 0.27)
    for (let i = 0; i < tempoProbabilities.length; i += TEMPO_CLASSES) {
        const row = tempoProbabilities.subarray(i, i + TEMPO_CLASSES)
        assert.ok(Math.abs(row.reduce((a, b) => a + b, 0) - 1) < 1e-6)
    }
})

test('audio frontend sanitizes non-finite PCM samples to 0 without propagating NaN/Infinity', () => {
    const left = new Float32Array([
        0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -0.5,
        Number.NEGATIVE_INFINITY,
    ])
    const right = new Float32Array([0.5, 0.25, 0.5, Number.NaN, 0.25])
    const stereo = downmixToMono([left, right])
    assert.ok(stereo.every(Number.isFinite))
    assert.deepEqual([...stereo], [0.5, 0.125, 0.25, -0.25, 0.125])

    const monoClean = downmixToMono([left])
    assert.ok(monoClean.every(Number.isFinite))
    assert.deepEqual([...monoClean], [0.5, 0, 0, -0.5, 0])

    const corrupted = makeSyntheticClickTrack(44_100, 0.5, 120)
    corrupted[100] = Number.NaN
    corrupted[200] = Number.POSITIVE_INFINITY
    corrupted[300] = Number.NEGATIVE_INFINITY
    const resampled = kaiserSincResample(corrupted, 44_100, 22_050)
    assert.ok(resampled.every(Number.isFinite))

    const { mel } = computeLogMel([corrupted], 44_100, { roundF16: true })
    assert.ok(mel.every(Number.isFinite))
})

test('log-mel progress advances throughout resampling', () => {
    const progress: number[] = []
    const pcm = new Float32Array(96_000)
    computeLogMel([pcm], 48_000, { onProgress: (f) => progress.push(f) })
    assert.ok(progress.some((f) => f > 0.05 && f < 0.45))
    assert.equal(progress.at(-1), 1)
    assert.deepEqual(
        progress,
        [...progress].sort((a, b) => a - b),
    )
})
