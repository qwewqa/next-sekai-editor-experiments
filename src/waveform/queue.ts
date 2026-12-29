import { copyChannelRange, pcmBlockFrames } from '../utils/pcm'
import { timeout } from '../utils/promise'
import { createSpectrumSampler, FFT_BINS, FFT_CONTRAST, FFT_ROWS_PER_SECOND, FFT_SIZE } from './fft'
import type { WaveformTilePixels } from './tiles'

export const SPECTRUM_TILE_DURATION = 10
export const SPECTRUM_TILE_HEIGHT = SPECTRUM_TILE_DURATION * FFT_ROWS_PER_SECOND
const TIME_SLICE_MS = 8

export type SpectrumTilePriority = 'high' | 'normal'

export type SpectrumTileConsumer = {
    readonly tileCount: number
    readonly tileDuration: number
    readonly width: number
    readonly height: number
    /** Returns an already-computed raw dB tile (bins 0..3 onset, 4..127 log frequency). */
    getTile(index: number): WaveformTilePixels | undefined
    /** Sets the ordered tile indices this consumer needs next (front = highest priority). */
    prioritize(indices: readonly number[]): void
    /** Resolves once the requested tile has been computed, or rejects if released/aborted. */
    waitForTile(index: number, signal?: AbortSignal): Promise<WaveformTilePixels>
    /** Subscribes to newly completed tiles for this buffer. Returns an unsubscribe callback. */
    onTile(listener: (index: number, tile: WaveformTilePixels) => void): () => void
    /** Cancels this consumer's queued work and releases its reference on the shared cache. */
    release(): void
}

type TileProgress = {
    readonly index: number
    readonly alpha: Uint8Array
    nextLocalRow: number
}

type TileWaiter = {
    readonly index: number
    readonly resolve: (tile: WaveformTilePixels) => void
    readonly reject: (error: unknown) => void
    readonly cleanup?: () => void
}

type ConsumerState = {
    readonly entry: BufferEntry
    readonly priority: SpectrumTilePriority
    queue: number[]
    readonly listeners: Set<(index: number, tile: WaveformTilePixels) => void>
    readonly waiters: Set<TileWaiter>
    released: boolean
}

type BufferEntry = {
    buffer?: AudioBuffer
    readonly totalRows: number
    readonly tileCount: number
    readonly tiles: (WaveformTilePixels | undefined)[]
    completedTiles: number
    readonly consumers: Set<ConsumerState>
    readonly retainedUrls: Set<string>
    sampling?: {
        sampleRow: (row: number, out: Uint8Array) => void
        rowScratch: Uint8Array
    }
    inProgress?: TileProgress
}

const bufferEntries = new WeakMap<AudioBuffer, BufferEntry>()
const urlToEntry = new Map<string, BufferEntry>()
const activeConsumers = new Set<ConsumerState>()
let schedulerRunning = false

const releasePcmResources = (entry: BufferEntry) => {
    entry.buffer = undefined
    entry.sampling = undefined
    entry.inProgress = undefined
}

const getOrCreateEntry = (buffer: AudioBuffer, attachBuffer: boolean): BufferEntry => {
    let entry = bufferEntries.get(buffer)
    if (!entry) {
        const totalRows =
            buffer.sampleRate > 0
                ? Math.ceil((buffer.length * FFT_ROWS_PER_SECOND) / buffer.sampleRate)
                : 0
        const tileCount = Math.ceil(totalRows / SPECTRUM_TILE_HEIGHT)
        entry = {
            ...(attachBuffer && tileCount > 0 ? { buffer } : {}),
            totalRows,
            tileCount,
            tiles: new Array<WaveformTilePixels | undefined>(tileCount),
            completedTiles: 0,
            consumers: new Set(),
            retainedUrls: new Set(),
        }
        bufferEntries.set(buffer, entry)
    } else if (attachBuffer && entry.completedTiles < entry.tileCount) {
        entry.buffer ??= buffer
    }
    return entry
}

const maybeDisposeEntry = (entry: BufferEntry) => {
    if (entry.consumers.size === 0 || entry.completedTiles >= entry.tileCount) {
        releasePcmResources(entry)
    }
    if (entry.consumers.size > 0 || entry.retainedUrls.size > 0) return
    entry.tiles.fill(undefined)
    entry.completedTiles = 0
}

const ensureSampler = (entry: BufferEntry) => {
    if (entry.sampling) return entry.sampling
    const buffer = entry.buffer
    if (!buffer)
        throw new Error('Spectrum tile buffer was released before tile computation finished')

    // Read up to a second at a time, with half a window on each side for overlapping FFTs.
    const { sampleRate, numberOfChannels } = buffer
    const step = sampleRate / FFT_ROWS_PER_SECOND
    const rows = Math.min(
        FFT_ROWS_PER_SECOND,
        Math.max(1, Math.floor((pcmBlockFrames(buffer) - FFT_SIZE) / step)),
    )
    const frames = Math.ceil(rows * step) + FFT_SIZE
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(frames))
    const sample = createSpectrumSampler(channels, sampleRate)
    let firstRow = -rows
    let firstFrame = 0
    entry.sampling = {
        sampleRow(row, out) {
            if (row < firstRow || row >= firstRow + rows) {
                firstFrame = Math.max(0, Math.round(row * step) - FFT_SIZE / 2)
                copyChannelRange(buffer, firstFrame, frames, channels)
                firstRow = row
            }
            sample(((row + 0.5) * sampleRate) / FFT_ROWS_PER_SECOND, out, firstFrame)
        },
        rowScratch: new Uint8Array(FFT_BINS),
    }
    return entry.sampling
}

const pickNextJob = (): { entry: BufferEntry; index: number } | undefined => {
    for (const priority of ['high', 'normal'] as const) {
        for (const consumer of activeConsumers) {
            if (consumer.released || consumer.priority !== priority) continue
            const { entry } = consumer
            while (consumer.queue.length > 0) {
                const index = consumer.queue[0]
                if (
                    index === undefined ||
                    index < 0 ||
                    index >= entry.tileCount ||
                    entry.tiles[index]
                ) {
                    consumer.queue.shift()
                    continue
                }
                return { entry, index }
            }
            activeConsumers.delete(consumer)
        }
    }
    return undefined
}

const completeTile = (entry: BufferEntry, index: number, alpha: Uint8Array) => {
    const tile: WaveformTilePixels = {
        width: FFT_BINS,
        height: SPECTRUM_TILE_HEIGHT,
        alpha,
        contrast: FFT_CONTRAST,
    }
    if (!entry.tiles[index]) entry.completedTiles++
    entry.tiles[index] = tile
    entry.inProgress = undefined
    if (entry.completedTiles >= entry.tileCount) {
        releasePcmResources(entry)
    }

    for (const consumer of [...entry.consumers]) {
        if (consumer.released) continue
        if (consumer.queue.length > 0) {
            consumer.queue = consumer.queue.filter((queued) => queued !== index)
            if (consumer.queue.length === 0) activeConsumers.delete(consumer)
        }
        for (const waiter of [...consumer.waiters]) {
            if (waiter.index !== index) continue
            consumer.waiters.delete(waiter)
            waiter.cleanup?.()
            waiter.resolve(tile)
        }
        for (const listener of [...consumer.listeners]) {
            listener(index, tile)
        }
    }
}

const failTile = (entry: BufferEntry, index: number, error: unknown) => {
    if (entry.inProgress?.index === index) entry.inProgress = undefined
    for (const consumer of [...entry.consumers]) {
        if (consumer.released) continue
        if (consumer.queue.length > 0) {
            consumer.queue = consumer.queue.filter((queued) => queued !== index)
            if (consumer.queue.length === 0) activeConsumers.delete(consumer)
        }
        for (const waiter of [...consumer.waiters]) {
            if (waiter.index !== index) continue
            consumer.waiters.delete(waiter)
            waiter.cleanup?.()
            waiter.reject(error)
        }
    }
}

const runScheduler = async () => {
    if (schedulerRunning) return
    schedulerRunning = true
    try {
        while (activeConsumers.size > 0) {
            // The first request often comes from a draw. Let that frame finish first.
            await timeout(0)
            const deadline = performance.now() + TIME_SLICE_MS
            while (performance.now() < deadline) {
                const job = pickNextJob()
                if (!job) return
                const { entry, index } = job
                try {
                    if (entry.inProgress && entry.inProgress.index !== index) {
                        // Preserve partial work only while working on the same tile; a higher-priority
                        // tile preempts immediately without blocking the viewport.
                        entry.inProgress = undefined
                    }
                    const progress = (entry.inProgress ??= {
                        index,
                        alpha: new Uint8Array(FFT_BINS * SPECTRUM_TILE_HEIGHT),
                        nextLocalRow: 0,
                    })

                    const { sampleRow, rowScratch } = ensureSampler(entry)
                    const baseRow = index * SPECTRUM_TILE_HEIGHT
                    const validRows = Math.max(
                        0,
                        Math.min(SPECTRUM_TILE_HEIGHT, entry.totalRows - baseRow),
                    )

                    while (progress.nextLocalRow < validRows) {
                        const localY = progress.nextLocalRow
                        sampleRow(baseRow + localY, rowScratch)
                        progress.alpha.set(
                            rowScratch,
                            (SPECTRUM_TILE_HEIGHT - 1 - localY) * FFT_BINS,
                        )
                        progress.nextLocalRow++
                        if ((localY & 15) === 15 && performance.now() >= deadline) break
                    }

                    if (progress.nextLocalRow >= validRows) {
                        completeTile(entry, index, progress.alpha)
                    }
                } catch (error) {
                    failTile(entry, index, error)
                }
            }
        }
    } finally {
        schedulerRunning = false
        if (activeConsumers.size > 0) void runScheduler()
    }
}

const kickScheduler = () => {
    if (!schedulerRunning && activeConsumers.size > 0) {
        void runScheduler()
    }
}

/**
 * Retains a shared reference to the raw-dB spectrum tile cache for `buffer`.
 * All active consumers share one 8 ms time-sliced queue; `'high'` priority
 * consumers (such as the Timing Editor viewport) preempt `'normal'` work.
 */
export const acquireSpectrumTiles = (
    buffer: AudioBuffer,
    options?: { readonly priority?: SpectrumTilePriority },
): SpectrumTileConsumer => {
    const entry = getOrCreateEntry(buffer, true)
    const state: ConsumerState = {
        entry,
        priority: options?.priority ?? 'high',
        queue: [],
        listeners: new Set(),
        waiters: new Set(),
        released: false,
    }
    entry.consumers.add(state)

    const prioritize = (indices: readonly number[]) => {
        if (state.released) return
        const next: number[] = []
        const seen = new Set<number>()
        for (const index of indices) {
            if (!Number.isInteger(index) || index < 0 || index >= entry.tileCount) continue
            if (seen.has(index) || entry.tiles[index]) continue
            seen.add(index)
            next.push(index)
        }
        state.queue = next
        if (next.length > 0) {
            activeConsumers.add(state)
            kickScheduler()
        } else {
            activeConsumers.delete(state)
        }
    }

    const waitForTile = (index: number, signal?: AbortSignal): Promise<WaveformTilePixels> => {
        if (state.released || signal?.aborted) {
            return Promise.reject(new DOMException('Waveform generation canceled', 'AbortError'))
        }
        if (index < 0 || index >= entry.tileCount) {
            return Promise.reject(new RangeError(`Spectrum tile index ${index} out of range`))
        }
        const existing = entry.tiles[index]
        if (existing) return Promise.resolve(existing)

        return new Promise<WaveformTilePixels>((resolve, reject) => {
            const waiter: TileWaiter = {
                index,
                resolve,
                reject,
                ...(signal
                    ? {
                          cleanup: () => {
                              signal.removeEventListener('abort', onAbort)
                          },
                      }
                    : {}),
            }
            const onAbort = () => {
                state.waiters.delete(waiter)
                state.queue = state.queue.filter((queued) => queued !== index)
                if (state.queue.length === 0) activeConsumers.delete(state)
                reject(new DOMException('Waveform generation canceled', 'AbortError'))
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            state.waiters.add(waiter)
            if (!state.queue.includes(index)) {
                state.queue.push(index)
                activeConsumers.add(state)
                kickScheduler()
            }
        })
    }

    const release = () => {
        if (state.released) return
        state.released = true
        state.queue = []
        activeConsumers.delete(state)
        state.listeners.clear()
        for (const waiter of [...state.waiters]) {
            state.waiters.delete(waiter)
            waiter.cleanup?.()
            waiter.reject(new DOMException('Waveform generation canceled', 'AbortError'))
        }
        entry.consumers.delete(state)
        maybeDisposeEntry(entry)
    }

    return {
        tileCount: entry.tileCount,
        tileDuration: SPECTRUM_TILE_DURATION,
        width: FFT_BINS,
        height: SPECTRUM_TILE_HEIGHT,
        getTile: (index) => entry.tiles[index],
        prioritize,
        waitForTile,
        onTile: (listener) => {
            if (state.released) {
                return () => {
                    // Already released; nothing to unsubscribe.
                }
            }
            state.listeners.add(listener)
            return () => {
                state.listeners.delete(listener)
            }
        },
        release,
    }
}

/** Keeps `buffer`'s shared raw-dB tiles alive for the lifetime of a retained main-chart URL. */
export const retainSpectrumTileUrl = (buffer: AudioBuffer, url: string) => {
    const entry = getOrCreateEntry(buffer, false)
    entry.retainedUrls.add(url)
    urlToEntry.set(url, entry)
    maybeDisposeEntry(entry)
}

/** Releases a main-chart URL's reference on its shared spectrum cache entry. */
export const releaseSpectrumTileUrl = (url: string) => {
    const entry = urlToEntry.get(url)
    if (!entry) return
    urlToEntry.delete(url)
    entry.retainedUrls.delete(url)
    maybeDisposeEntry(entry)
}
