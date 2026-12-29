import assert from 'node:assert/strict'
import test from 'node:test'
import { inflate } from 'pako'
import { FFT_CONTRAST } from '../../src/waveform/fft'
import { createWaveformTileBlob } from '../../src/waveform/png'
import { acquireSpectrumTiles } from '../../src/waveform/queue'
import { createWaveformTilePixels, reduceWaveformTilePixels } from '../../src/waveform/tiles'

const decodeIndexedPngAlpha = async (blob: Blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 8
    let width = 0
    let height = 0
    let trns = new Uint8Array(0)
    const idatParts: Uint8Array[] = []
    while (offset < bytes.byteLength) {
        const length = view.getUint32(offset)
        const type = String.fromCharCode(
            bytes[offset + 4] ?? 0,
            bytes[offset + 5] ?? 0,
            bytes[offset + 6] ?? 0,
            bytes[offset + 7] ?? 0,
        )
        const data = bytes.subarray(offset + 8, offset + 8 + length)
        if (type === 'IHDR') {
            const ihdr = new DataView(data.buffer, data.byteOffset, data.byteLength)
            width = ihdr.getUint32(0)
            height = ihdr.getUint32(4)
        } else if (type === 'tRNS') {
            trns = data
        } else if (type === 'IDAT') {
            idatParts.push(data)
        }
        offset += 12 + length
    }
    const idatTotal = idatParts.reduce((sum, part) => sum + part.byteLength, 0)
    const idat = new Uint8Array(idatTotal)
    let pos = 0
    for (const part of idatParts) {
        idat.set(part, pos)
        pos += part.byteLength
    }
    const raw = inflate(idat)
    const indices = new Uint8Array(width * height)
    const decodedAlpha = new Uint8Array(width * height)
    const stride = width + 1
    for (let y = 0; y < height; y++) {
        assert.equal(raw[y * stride], 1, 'PNG Sub filter')
        let prev = 0
        for (let x = 0; x < width; x++) {
            const idx = (prev + (raw[y * stride + 1 + x] ?? 0)) & 255
            prev = idx
            indices[y * width + x] = idx
            decodedAlpha[y * width + x] = trns[idx] ?? 255
        }
    }
    return { width, height, trns, indices, decodedAlpha }
}

test('waveform tiles reverse time rows and pad only after the audio endpoint', () => {
    const samples = Uint8Array.from([10, 11, 20, 21, 30, 31, 40, 41, 50, 51])
    assert.deepEqual(createWaveformTilePixels(samples, 2, 3, 0), {
        width: 2,
        height: 3,
        alpha: Uint8Array.from([30, 31, 20, 21, 10, 11]),
    })
    assert.deepEqual(createWaveformTilePixels(samples, 2, 3, 1), {
        width: 2,
        height: 3,
        alpha: Uint8Array.from([0, 0, 50, 51, 40, 41]),
    })
    assert.deepEqual([...samples], [10, 11, 20, 21, 30, 31, 40, 41, 50, 51])
})

test('peak reductions preserve attacks in either row and in an unpaired final row', () => {
    const original = { width: 2, height: 3, alpha: Uint8Array.from([255, 0, 0, 128, 64, 32]) }
    const reduced = reduceWaveformTilePixels(original)
    assert.deepEqual(reduced, {
        width: 2,
        height: 2,
        alpha: Uint8Array.from([255, 128, 64, 32]),
    })
    assert.deepEqual(reduceWaveformTilePixels(reduced), {
        width: 2,
        height: 1,
        alpha: Uint8Array.from([255, 128]),
    })
    assert.deepEqual([...original.alpha], [255, 0, 0, 128, 64, 32])
})

test('raw dB tiles with tRNS FFT_CONTRAST decode pixel-identically to pre-contrasted PNGs', async () => {
    const width = 16
    const height = 16
    const raw = Uint8Array.from({ length: width * height }, (_, i) => i)
    const preContrasted = Uint8Array.from(raw, (v) => FFT_CONTRAST[v]!)

    const rawBlob = await createWaveformTileBlob(
        { width, height, alpha: raw, contrast: FFT_CONTRAST },
        () => {},
    )
    const preBlob = await createWaveformTileBlob({ width, height, alpha: preContrasted }, () => {})

    const decodedRaw = await decodeIndexedPngAlpha(rawBlob)
    const decodedPre = await decodeIndexedPngAlpha(preBlob)
    assert.deepEqual(decodedRaw.trns, FFT_CONTRAST)
    assert.deepEqual(decodedRaw.indices, raw)
    assert.deepEqual(decodedRaw.decodedAlpha, decodedPre.decodedAlpha)

    // Monotonic contrast commutes with max-pooling reduction.
    const reducedRaw = reduceWaveformTilePixels({
        width,
        height,
        alpha: raw,
        contrast: FFT_CONTRAST,
    })
    const reducedPre = reduceWaveformTilePixels({ width, height, alpha: preContrasted })
    assert.equal(reducedRaw.contrast, FFT_CONTRAST)
    assert.deepEqual(
        Uint8Array.from(reducedRaw.alpha, (v) => FFT_CONTRAST[v]!),
        reducedPre.alpha,
    )
})

test('the spectrum queue shares the requested tile first and reads the audio on either side', async () => {
    const sampleRate = 8000
    const durationS = 25 // 3 tiles: 0, 1, 2
    // Silence in the middle makes a repeated first tile visible.
    const samples = new Float32Array(sampleRate * durationS)
    samples[sampleRate] = 1
    samples[21 * sampleRate] = 1
    const buffer = {
        length: samples.length,
        sampleRate,
        duration: durationS,
        numberOfChannels: 1,
        copyFromChannel: (out: Float32Array, _: number, start: number) => {
            assert.ok(out.length < samples.length)
            out.set(samples.subarray(start, start + out.length))
        },
    } as unknown as AudioBuffer

    const completed: number[] = []
    const normalConsumer = acquireSpectrumTiles(buffer, { priority: 'normal' })
    const highConsumer = acquireSpectrumTiles(buffer, { priority: 'high' })
    const unsub = highConsumer.onTile((index) => completed.push(index))
    try {
        assert.equal(normalConsumer.tileCount, 3)
        normalConsumer.prioritize([0, 1, 2])
        highConsumer.prioritize([1])

        const tile1 = await highConsumer.waitForTile(1)
        assert.equal(completed[0], 1, 'high-priority viewport tile completes first')
        assert.ok(!tile1.alpha.some(Boolean))
        assert.equal(normalConsumer.getTile(1), tile1, 'consumers share exact tile instance')

        // Releasing high-priority consumer does not cancel normal consumer's remaining tiles.
        unsub()
        highConsumer.release()
        const tile0 = await normalConsumer.waitForTile(0)
        assert.equal(tile0.contrast, FFT_CONTRAST)
        assert.ok(tile0.alpha.some(Boolean))
        const tile2 = await normalConsumer.waitForTile(2)
        assert.ok(tile2.alpha.some(Boolean))
    } finally {
        unsub()
        highConsumer.release()
        normalConsumer.release()
    }

    // After all consumers release with zero retained URLs, cached tiles are freed.
    const reopened = acquireSpectrumTiles(buffer, { priority: 'high' })
    try {
        assert.equal(reopened.getTile(0), undefined)
        assert.equal(reopened.getTile(2), undefined)
    } finally {
        reopened.release()
    }
})

test('closing a view can cancel its spectrum request before the first sample', async () => {
    let reads = 0
    const buffer = {
        length: 8000,
        sampleRate: 8000,
        duration: 1,
        numberOfChannels: 1,
        copyFromChannel: () => {
            reads++
        },
    } as unknown as AudioBuffer
    const consumer = acquireSpectrumTiles(buffer)
    consumer.prioritize([0])
    consumer.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(reads, 0)
})
