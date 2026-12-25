import type { CSSProperties } from 'vue'
import { FFT_OPACITY } from './waveform/fft'
import { createWaveformTileBlob } from './waveform/png'
import {
    acquireSpectrumTiles,
    releaseSpectrumTileUrl,
    retainSpectrumTileUrl,
    SPECTRUM_TILE_DURATION,
} from './waveform/queue'
import {
    createWaveformTilePixels,
    releaseWaveformTilePixels,
    retainWaveformTilePixels,
} from './waveform/tiles'

export type Waveform = {
    /** What the setting drew it as. */
    kind: 'fft' | 'volume'
    images: string[]
    style: CSSProperties
    /** Drawing opacity; the renderer's default when absent. */
    opacity?: number
}

export const waveformDuration = SPECTRUM_TILE_DURATION

const createdUrls = new Set<string>()
let generation = 0

export const createWaveform = async (
    buffer: AudioBuffer,
    type: 'off' | 'fft' | 'volume',
    signal?: AbortSignal,
): Promise<Waveform | undefined> => {
    const currentGeneration = generation
    const checkCancelled = () => {
        if (signal?.aborted || currentGeneration !== generation) {
            throw new DOMException('Waveform generation canceled', 'AbortError')
        }
    }
    checkCancelled()
    if (type === 'off') return

    const images: string[] = []
    const style: CSSProperties = { imageRendering: 'pixelated' }

    if (type === 'fft') {
        const consumer = acquireSpectrumTiles(buffer, { priority: 'normal' })
        try {
            for (let i = 0; i < consumer.tileCount; i++) {
                checkCancelled()
                const tile = await consumer.waitForTile(i, signal)
                checkCancelled()
                const blob = await createWaveformTileBlob(tile, checkCancelled)
                checkCancelled()
                const url = URL.createObjectURL(blob)
                images.push(url)
                retainWaveformTilePixels(url, tile)
                retainSpectrumTileUrl(buffer, url)
            }
        } catch (error) {
            for (const url of images) {
                URL.revokeObjectURL(url)
                releaseWaveformTilePixels(url)
                releaseSpectrumTileUrl(url)
            }
            throw error
        } finally {
            consumer.release()
        }

        for (const url of images) createdUrls.add(url)
        return {
            kind: 'fft',
            images,
            style,
            opacity: FFT_OPACITY,
        }
    }

    const { pps, w, h, pixels } = createPixelsVolume(buffer)
    checkCancelled()

    const tileHeight = waveformDuration * pps
    const count = Math.ceil(h / tileHeight)
    try {
        for (let i = 0; i < count; i++) {
            checkCancelled()
            const tile = createWaveformTilePixels(pixels, w, tileHeight, i)
            const blob = await createWaveformTileBlob(tile, checkCancelled)
            checkCancelled()
            const url = URL.createObjectURL(blob)
            images.push(url)
            retainWaveformTilePixels(url, tile)
        }
    } catch (error) {
        for (const url of images) {
            URL.revokeObjectURL(url)
            releaseWaveformTilePixels(url)
        }
        throw error
    }

    for (const url of images) createdUrls.add(url)

    return {
        kind: type,
        images,
        style,
    }
}

/** The waveforms chart history holds: kept until the chart is reset, however often reused. */
const committed = new WeakSet<Waveform>()

/** Marks a waveform as chart history's, so no draft release frees it. */
export const commitWaveform = (waveform: Waveform | undefined) => {
    if (waveform) committed.add(waveform)
}

// Only drafts owned by the importing modal are released individually. Committed
// waveforms remain available to undo history until the chart is reset.
export const releaseWaveform = (waveform: Waveform | undefined) => {
    if (waveform && committed.has(waveform)) return
    for (const url of waveform?.images ?? []) {
        if (createdUrls.delete(url)) {
            URL.revokeObjectURL(url)
            releaseWaveformTilePixels(url)
            releaseSpectrumTileUrl(url)
        }
    }
}

export const cleanupWaveform = () => {
    generation++
    for (const url of createdUrls) {
        URL.revokeObjectURL(url)
        releaseWaveformTilePixels(url)
        releaseSpectrumTileUrl(url)
    }

    createdUrls.clear()
}

const createPixelsVolume = (buffer: AudioBuffer) => {
    const pps = 200

    const w = 50
    const h = Math.floor(buffer.duration * pps) + 1

    const pixels = new Uint8Array(w * h)

    let maxValue = 0
    const channels = [...Array(buffer.numberOfChannels).keys()].map((i) => buffer.getChannelData(i))
    const values = [...Array(h).keys()].map((y) => {
        let count = 0
        let sum = 0

        const min = Math.floor((y / pps) * buffer.sampleRate)
        const max = Math.floor(((y + 1) / pps) * buffer.sampleRate)

        for (const channel of channels) {
            for (let i = min; i < max; i++) {
                count++
                sum += Math.abs(channel[i] ?? 0)
            }
        }

        const value = sum / count
        if (value > maxValue) maxValue = value

        return value
    })

    for (const [y, value] of values.entries()) {
        const length = (value / maxValue) * w
        for (let x = 0; x < length; x++) {
            pixels[x + y * w] = 255
        }
    }

    return {
        pps,
        w,
        h,
        pixels,
        style: {
            imageRendering: 'pixelated',
        } satisfies CSSProperties,
    }
}
