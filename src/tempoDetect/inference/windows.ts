import type { InferenceLogits } from '../types'

export const MELS = 128
export const MODEL_WIDTH = 256
export const BLOCK = 256
export const STRIDE = 4
export const TEMPO_CLASSES = 24
export const WINDOW_POSITIONS = 3000

export type WindowSpan = readonly [number, number]

export type WindowRawOutput = {
    readonly beat: Float32Array
    readonly bar: Float32Array
    readonly coarse: Float32Array
    readonly coarseWidth: number
}

function nWindows(nPos: number): [number, number][] {
    if (nPos <= WINDOW_POSITIONS) return [[0, nPos]]
    if (nPos <= Math.floor((WINDOW_POSITIONS * 3) / 2)) {
        const width = Math.ceil((2 * nPos) / 3)
        return [
            [0, width],
            [nPos - width, nPos],
        ]
    }
    const starts: number[] = []
    const step = WINDOW_POSITIONS / 2
    for (let s = 0; s < nPos - WINDOW_POSITIONS; s += step) starts.push(s)
    starts.push(nPos - WINDOW_POSITIONS)
    return starts.map((s) => [s, s + WINDOW_POSITIONS])
}

/** Splits a song of `frames` mel frames into overlapping model windows aligned to `block`. */
export function spansOf(frames: number, block = BLOCK): WindowSpan[] {
    if (frames <= 0) return []
    return nWindows(Math.ceil(frames / STRIDE)).map(([p, q]) => {
        const a = p * STRIDE
        const b = Math.min(frames, q * STRIDE)
        if (b === frames) return [Math.ceil(a / block) * block, frames] as const
        const s = Math.floor(a / block) * block
        return [s, s + (b - a)] as const
    })
}

/** Periodic=false interior Hann weights matching PyTorch's hann_window(n + 2)[1:-1]. */
export function hannWeights(n: number): Float64Array {
    const out = new Float64Array(n)
    const denom = n + 1
    for (let i = 0; i < n; i++) {
        out[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / denom)
    }
    return out
}

export class WindowStitcher {
    private readonly beat: Float64Array
    private readonly bar: Float64Array
    private readonly tempo: Float64Array
    private readonly wsum: Float64Array
    private readonly many: boolean

    constructor(
        readonly frames: number,
        windowCount: number,
    ) {
        this.beat = new Float64Array(frames)
        this.bar = new Float64Array(frames)
        this.tempo = new Float64Array(frames * TEMPO_CLASSES)
        this.wsum = new Float64Array(frames)
        this.many = windowCount > 1
    }

    addWindow(from: number, to: number, output: WindowRawOutput): void {
        const len = to - from
        const wt = this.many ? hannWeights(len) : new Float64Array(len).fill(1)
        const half = Math.floor(len / 2)
        if (this.many && from === 0) wt.fill(1, 0, half)
        if (this.many && to === this.frames) wt.fill(1, half)
        const nc = output.coarseWidth
        for (let i = 0; i < len; i++) {
            const f = from + i
            const w = wt[i] ?? 0
            this.beat[f] = (this.beat[f] ?? 0) + (output.beat[i] ?? 0) * w
            this.bar[f] = (this.bar[f] ?? 0) + (output.bar[i] ?? 0) * w
            this.wsum[f] = (this.wsum[f] ?? 0) + w
            const p = Math.floor(i / STRIDE)
            const dstBase = f * TEMPO_CLASSES
            const srcBase = p * nc
            for (let j = 0; j < TEMPO_CLASSES; j++) {
                this.tempo[dstBase + j] =
                    (this.tempo[dstBase + j] ?? 0) + (output.coarse[srcBase + j] ?? 0) * w
            }
        }
    }

    finalize(): InferenceLogits {
        const n = this.frames
        const beat = new Float32Array(n)
        const bar = new Float32Array(n)
        const tempo = new Float32Array(n * TEMPO_CLASSES)
        for (let i = 0; i < n; i++) {
            const denom = Math.max(this.wsum[i] ?? 0, 1e-6)
            beat[i] = (this.beat[i] ?? 0) / denom
            bar[i] = (this.bar[i] ?? 0) / denom
            const base = i * TEMPO_CLASSES
            for (let j = 0; j < TEMPO_CLASSES; j++) {
                tempo[base + j] = (this.tempo[base + j] ?? 0) / denom
            }
        }
        return {
            beat,
            bar,
            tempo,
            frames: n,
            tempoFrames: Math.floor(n / STRIDE),
        }
    }
}
