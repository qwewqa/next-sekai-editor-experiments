import type { Theme } from '../../../themes'
import { FFT_BINS, FFT_ONSET_BINS, FFT_ROWS_PER_SECOND } from '../../../waveform/fft'
import {
    acquireSpectrumTiles,
    SPECTRUM_TILE_DURATION,
    type SpectrumTileConsumer,
} from '../../../waveform/queue'
import { reduceWaveformTilePixels, type WaveformTilePixels } from '../../../waveform/tiles'
import { getScalogramLut } from './palette'

export const SCALOGRAM_BIN_START = FFT_ONSET_BINS
export const SCALOGRAM_BIN_COUNT = FFT_BINS - FFT_ONSET_BINS
export const SCALOGRAM_MAX_CACHE_BYTES = 16 * 1024 * 1024
const MAX_MIP_LEVEL = 4

export type RasterSurface = {
    width: number
    height: number
    readonly canvas: HTMLCanvasElement
    putPixels(rgba: Uint8ClampedArray<ArrayBuffer>, width: number, height: number): void
    dispose(): void
}

export type RasterSurfaceFactory = (width: number, height: number) => RasterSurface

const createDomSurface: RasterSurfaceFactory = (width, height) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    return {
        get width() {
            return canvas.width
        },
        set width(v: number) {
            canvas.width = v
        },
        get height() {
            return canvas.height
        },
        set height(v: number) {
            canvas.height = v
        },
        canvas,
        putPixels(rgba, w, h) {
            if (!ctx) return
            const image = new ImageData(rgba, w, h)
            ctx.putImageData(image, 0, 0)
        },
        dispose() {
            // Zero dimensions immediately releases backing memory on WebKit/iOS Safari.
            canvas.width = 0
            canvas.height = 0
        },
    }
}

/**
 * Rasterizes a raw dB `WaveformTilePixels` (bins `4..127`, hiding onset bins `0..3`)
 * horizontally (left = earliest time, bottom = low frequency, top = high frequency)
 * through a 256-entry RGBA LUT.
 */
export const rasterizeScalogramTile = (
    tile: WaveformTilePixels,
    lut: Uint32Array,
): {
    readonly width: number
    readonly height: number
    readonly rgba: Uint8ClampedArray<ArrayBuffer>
} => {
    const cols = tile.height
    const rows = SCALOGRAM_BIN_COUNT
    const buffer = new ArrayBuffer(cols * rows * 4)
    const rgba = new Uint8ClampedArray(buffer)
    const out32 = new Uint32Array(buffer)
    const src = tile.alpha
    const srcWidth = tile.width
    const maxBin = FFT_BINS - 1

    for (let x = 0; x < cols; x++) {
        // WaveformTilePixels stores time reversed: row (height - 1) is earliest time (x = 0).
        const srcRowOffset = (cols - 1 - x) * srcWidth
        for (let y = 0; y < rows; y++) {
            const bin = maxBin - y
            out32[y * cols + x] = lut[src[srcRowOffset + bin] ?? 0] ?? 0
        }
    }
    return { width: cols, height: rows, rgba }
}

/** Picks the coarsest power-of-2 time mip level that preserves >= 1 column per CSS pixel. */
export const pickScalogramMipLevel = (pxPerSecond: number): number => {
    if (!(pxPerSecond > 0)) return MAX_MIP_LEVEL
    let level = 0
    while (level < MAX_MIP_LEVEL && FFT_ROWS_PER_SECOND / (1 << (level + 1)) >= pxPerSecond) {
        level++
    }
    return level
}

type CachedTile = {
    readonly key: string
    readonly surface: RasterSurface
    readonly bytes: number
}

export type ScalogramTileCache = {
    readonly tileCount: number
    readonly tileDuration: number
    /** Current theme applied to rasterized tiles. */
    getTheme(): Theme
    /** Switches theme LUT and drops cached canvases so the next draw recolors them without recomputing FFTs. */
    setTheme(theme: Theme): void
    /** Current cached RGBA bytes across all retained offscreen canvases. */
    getCacheBytes(): number
    /** Current number of cached offscreen canvases. */
    getCacheSize(): number
    /** Marks visible range `[startS, endS]` and prioritizes missing tiles in the shared queue. */
    beginFrame(
        startS: number,
        endS: number,
        pxPerSecond: number,
    ): {
        readonly firstTile: number
        readonly lastTile: number
        readonly mipLevel: number
    }
    /**
     * Resolves and marks `[startS, endS]` as visible without clearing existing frame visibility
     * or altering queue priority (used by secondary overlays such as the touch loupe).
     */
    retainRange(
        startS: number,
        endS: number,
        pxPerSecond: number,
    ): {
        readonly firstTile: number
        readonly lastTile: number
        readonly mipLevel: number
    }
    /** Returns the rasterized `<canvas>` for `tileIndex` at `mipLevel`, or `undefined` if pending. */
    getTileCanvas(tileIndex: number, mipLevel: number): HTMLCanvasElement | undefined
    /** Evicts oldest non-visible tiles until cache stays within `maxBytes`. */
    endFrame(): void
    /** Releases all offscreen canvases and consumer ref-count on the shared tile queue. */
    dispose(): void
}

export type ScalogramTileCacheOptions = {
    readonly theme: Theme
    readonly onTileReady?: (tileIndex: number) => void
    readonly maxBytes?: number
    readonly createSurface?: RasterSurfaceFactory
    readonly consumer?: SpectrumTileConsumer
}

export const createScalogramTileCache = (
    buffer: AudioBuffer,
    options: ScalogramTileCacheOptions,
): ScalogramTileCache => {
    const ownsConsumer = !options.consumer
    const consumer = options.consumer ?? acquireSpectrumTiles(buffer, { priority: 'high' })
    const maxBytes = options.maxBytes ?? SCALOGRAM_MAX_CACHE_BYTES
    const surfaceFactory = options.createSurface ?? createDomSurface

    let theme: Theme = options.theme
    let lut = getScalogramLut(theme)
    let disposed = false
    let cacheBytes = 0

    const rasterCache = new Map<string, CachedTile>()
    const visibleKeys = new Set<string>()
    // Per-tile CPU max-pooled reductions derived lazily from the shared raw tile.
    const mipCache = new Map<number, WaveformTilePixels[]>()

    const unsub = consumer.onTile((tileIndex) => {
        if (disposed) return
        options.onTileReady?.(tileIndex)
    })

    const clearRasters = () => {
        for (const entry of rasterCache.values()) {
            entry.surface.dispose()
        }
        rasterCache.clear()
        cacheBytes = 0
    }

    const getTileAtMip = (tileIndex: number, mipLevel: number): WaveformTilePixels | undefined => {
        const base = consumer.getTile(tileIndex)
        if (!base) return undefined
        if (mipLevel <= 0) return base
        let chain = mipCache.get(tileIndex)
        if (chain?.[0] !== base) {
            chain = [base]
            mipCache.set(tileIndex, chain)
        }
        while (chain.length <= mipLevel) {
            const prev = chain[chain.length - 1]
            if (!prev) break
            chain.push(reduceWaveformTilePixels(prev))
        }
        return chain[mipLevel]
    }

    const prune = () => {
        for (const [key, entry] of rasterCache) {
            if (cacheBytes <= maxBytes) break
            if (visibleKeys.has(key)) continue
            entry.surface.dispose()
            rasterCache.delete(key)
            cacheBytes -= entry.bytes
        }
    }

    const beginFrame = (startS: number, endS: number, pxPerSecond: number) => {
        visibleKeys.clear()
        const mipLevel = pickScalogramMipLevel(pxPerSecond)
        if (disposed || consumer.tileCount === 0) {
            return { firstTile: 0, lastTile: -1, mipLevel }
        }
        const firstTile = Math.max(0, Math.floor(startS / SPECTRUM_TILE_DURATION))
        const lastTile = Math.min(
            consumer.tileCount - 1,
            Math.floor(Math.max(0, endS) / SPECTRUM_TILE_DURATION),
        )
        const priorityList: number[] = []
        for (let i = firstTile; i <= lastTile; i++) {
            visibleKeys.add(`${i}:${mipLevel}`)
            if (!consumer.getTile(i)) priorityList.push(i)
        }
        // Prefetch one neighbor tile on each side once visible tiles are ready.
        const nextNeighbor = lastTile + 1
        if (nextNeighbor < consumer.tileCount && !consumer.getTile(nextNeighbor)) {
            priorityList.push(nextNeighbor)
        }
        const prevNeighbor = firstTile - 1
        if (prevNeighbor >= 0 && !consumer.getTile(prevNeighbor)) {
            priorityList.push(prevNeighbor)
        }
        if (priorityList.length > 0) {
            consumer.prioritize(priorityList)
        }
        return { firstTile, lastTile, mipLevel }
    }

    const retainRange = (startS: number, endS: number, pxPerSecond: number) => {
        const mipLevel = pickScalogramMipLevel(pxPerSecond)
        if (disposed || consumer.tileCount === 0) {
            return { firstTile: 0, lastTile: -1, mipLevel }
        }
        const firstTile = Math.max(0, Math.floor(startS / SPECTRUM_TILE_DURATION))
        const lastTile = Math.min(
            consumer.tileCount - 1,
            Math.floor(Math.max(0, endS) / SPECTRUM_TILE_DURATION),
        )
        for (let i = firstTile; i <= lastTile; i++) {
            visibleKeys.add(`${i}:${mipLevel}`)
        }
        return { firstTile, lastTile, mipLevel }
    }

    const getTileCanvas = (tileIndex: number, mipLevel: number): HTMLCanvasElement | undefined => {
        if (disposed) return undefined
        const key = `${tileIndex}:${mipLevel}`
        const cached = rasterCache.get(key)
        if (cached) {
            // Refresh LRU order.
            rasterCache.delete(key)
            rasterCache.set(key, cached)
            return cached.surface.canvas
        }
        const tile = getTileAtMip(tileIndex, mipLevel)
        if (!tile) return undefined

        const { width, height, rgba } = rasterizeScalogramTile(tile, lut)
        const surface = surfaceFactory(width, height)
        surface.putPixels(rgba, width, height)
        const bytes = rgba.byteLength
        rasterCache.set(key, { key, surface, bytes })
        cacheBytes += bytes
        return surface.canvas
    }

    return {
        tileCount: consumer.tileCount,
        tileDuration: consumer.tileDuration,
        getTheme: () => theme,
        setTheme(nextTheme: Theme) {
            if (theme === nextTheme) return
            theme = nextTheme
            lut = getScalogramLut(theme)
            clearRasters()
        },
        getCacheBytes: () => cacheBytes,
        getCacheSize: () => rasterCache.size,
        beginFrame,
        retainRange,
        getTileCanvas,
        endFrame: prune,
        dispose() {
            if (disposed) return
            disposed = true
            unsub()
            visibleKeys.clear()
            mipCache.clear()
            clearRasters()
            if (ownsConsumer) consumer.release()
        },
    }
}
