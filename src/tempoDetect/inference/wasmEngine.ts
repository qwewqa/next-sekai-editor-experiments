import { TempoDetectError, type InferenceLogits } from '../types'
import type { ModelConfig } from './manifest'
import { BLOCK, MELS, MODEL_WIDTH, STRIDE, WindowStitcher, spansOf } from './windows'

const EXPECTED_ABI = 2

type RtenExports = {
    readonly memory: WebAssembly.Memory
    readonly abi_version: () => number
    readonly alloc_failed: () => number
    readonly buf_alloc: (size: number) => number
    readonly buf_free: (ptr: number, size: number) => void
    readonly error_len: () => number
    readonly error_ptr: () => number
    readonly mel_run: (ptr: number, len: number) => number
    readonly model_load: (ptr: number, len: number) => number
    readonly result_clear: () => void
    readonly result_len: () => number
    readonly result_ptr: () => number
}

type BoundAbi = {
    load: (bytes: Uint8Array) => void
    runInto: (flat: Float32Array, consume: (view: Float32Array) => void) => void
    memoryBytes: () => number
}

function bindAbi(exports: WebAssembly.Exports): BoundAbi {
    const x = exports as unknown as RtenExports
    if (x.abi_version() !== EXPECTED_ABI) {
        throw new TempoDetectError(
            'runtimeError',
            `Unsupported rten.wasm ABI version ${x.abi_version()}.`,
        )
    }
    const decoder = new TextDecoder()
    const readError = () =>
        decoder.decode(new Uint8Array(x.memory.buffer, x.error_ptr(), x.error_len()))
    const putBytes = (bytes: Uint8Array): number => {
        const ptr = x.buf_alloc(bytes.byteLength)
        if (!ptr) {
            throw new TempoDetectError('runtimeError', 'rten.wasm could not allocate input buffer.')
        }
        new Uint8Array(x.memory.buffer, ptr, bytes.byteLength).set(bytes)
        return ptr
    }
    const invoke = <T>(fn: () => T): T => {
        try {
            return fn()
        } catch (error) {
            if (error instanceof WebAssembly.RuntimeError && x.alloc_failed()) {
                throw new TempoDetectError('runtimeError', 'rten.wasm ran out of memory.', {
                    cause: error,
                })
            }
            throw error
        }
    }
    return {
        load(bytes: Uint8Array): void {
            const ptr = putBytes(bytes)
            const status = invoke(() => x.model_load(ptr, bytes.byteLength))
            if (status !== 0) {
                throw new TempoDetectError(
                    'runtimeError',
                    `rten.wasm model_load failed (${status}): ${readError()}`,
                )
            }
        },
        runInto(flat: Float32Array, consume: (view: Float32Array) => void): void {
            const bytes = new Uint8Array(flat.buffer, flat.byteOffset, flat.byteLength)
            const ptr = putBytes(bytes)
            const n = invoke(() => x.mel_run(ptr, flat.length))
            x.buf_free(ptr, bytes.byteLength)
            if (n < 0) {
                throw new TempoDetectError(
                    'runtimeError',
                    `rten.wasm mel_run failed (${n}): ${readError()}`,
                )
            }
            consume(new Float32Array(x.memory.buffer, x.result_ptr(), x.result_len()))
            x.result_clear()
        },
        memoryBytes: () => x.memory.buffer.byteLength,
    }
}

type WindowBuffers = {
    readonly a: Float32Array
    readonly b: Float32Array
    readonly z: Float32Array
    readonly z2: Float32Array | null
    readonly coarse: Float32Array
    readonly out: Float32Array
    readonly scratch: Float32Array
}

function createWindowBuffers(maxT: number, cfg: ModelConfig): WindowBuffers {
    const tp = Math.ceil(maxT / BLOCK) * BLOCK
    const npos = tp / STRIDE
    const tw = cfg.trunkWidth
    const r = cfg.localReach
    const ps = cfg.posStretch
    const encRows =
        1 +
        (cfg.encReach
            ? Math.max(cfg.encReach, Math.floor(cfg.encStretch / cfg.encReach) * cfg.encReach)
            : cfg.encStretch) +
        2 * cfg.encCtx
    const maxTrunkReach = Math.max(...cfg.trunkReaches)
    const trunkIn =
        cfg.trunkForm === 'whole'
            ? (npos + 1) * tw
            : (1 + (cfg.trunkTiles + 2) * maxTrunkReach) * tw
    const scratch = Math.max(
        encRows * MELS,
        (cfg.tiles + 2) * r * (MODEL_WIDTH + 1),
        (4 * ps + 4) * MODEL_WIDTH,
        trunkIn,
        (ps + 2) * tw + 4 * ps * MODEL_WIDTH,
    )
    return {
        a: new Float32Array(tp * MODEL_WIDTH),
        b: new Float32Array(tp * MODEL_WIDTH),
        z: new Float32Array(npos * tw),
        z2: cfg.trunkForm === 'whole' ? null : new Float32Array(npos * tw),
        coarse: new Float32Array(npos * cfg.coarse),
        out: new Float32Array(2 * tp),
        scratch: new Float32Array(scratch),
    }
}

type StageRunner = {
    runInto: (name: string, flat: Float32Array, consume: (view: Float32Array) => void) => void
}

function countWindowSteps(t: number, cfg: ModelConfig): number {
    const tp = Math.ceil(t / BLOCK) * BLOCK
    const npos = tp / STRIDE
    const encStep = cfg.encReach
        ? Math.max(cfg.encReach, Math.floor(cfg.encStretch / cfg.encReach) * cfg.encReach)
        : cfg.encStretch
    const encCalls = Math.ceil(t / encStep)
    const localCalls = Math.ceil(tp / cfg.localReach / cfg.tiles) * (2 * cfg.localLayers)
    const downUpCalls = Math.ceil(npos / cfg.posStretch) * 2
    const trunkCalls =
        cfg.trunkForm === 'whole'
            ? 1
            : cfg.trunkReaches.reduce(
                  (sum, rr) => sum + Math.ceil(Math.ceil(npos / rr) / cfg.trunkTiles),
                  0,
              )
    return Math.max(1, encCalls + localCalls + downUpCalls + trunkCalls)
}

function runWasmWindow(
    runner: StageRunner,
    melWindow: Float32Array,
    t: number,
    atStart: boolean,
    atEnd: boolean,
    cfg: ModelConfig,
    bufs: WindowBuffers,
    onStep: () => void,
): { beat: Float32Array; bar: Float32Array; coarse: Float32Array; coarseWidth: number } {
    const kLocal = cfg.localLayers
    const r = cfg.localReach
    const tw = cfg.trunkWidth
    const nc = cfg.coarse
    const zw = cfg.zw
    const ps = cfg.posStretch
    const kt = cfg.tiles
    const tp = Math.ceil(t / BLOCK) * BLOCK
    const npos = tp / STRIDE
    const lead = 0
    const end = t

    const aBuf = bufs.a.subarray(0, tp * MODEL_WIDTH)
    const bBuf = bufs.b.subarray(0, tp * MODEL_WIDTH)
    const zBuf = bufs.z.subarray(0, npos * tw)
    const coarseBuf = bufs.coarse.subarray(0, npos * nc)
    const outBuf = bufs.out.subarray(0, 2 * tp)

    const allocInput = (len: number): Float32Array => {
        const view = bufs.scratch.subarray(0, len)
        view.fill(0)
        return view
    }
    const maskFrames = (arr: Float32Array): Float32Array => {
        arr.fill(0, 0, lead * MODEL_WIDTH)
        arr.fill(0, end * MODEL_WIDTH)
        return arr
    }

    // Frontend encoder
    const ctx = cfg.encCtx
    const r0 = cfg.encReach
    const sa = r0 ? Math.max(r0, Math.floor(cfg.encStretch / r0) * r0) : cfg.encStretch
    const top = r0 ? Math.ceil(t / r0) * r0 : t
    for (let s = 0; s < t; s += sa) {
        const e = Math.min(top, s + sa)
        const rows = allocInput((1 + (e - s) + 2 * ctx) * MELS)
        rows[0] = s - ctx
        rows[1] = lead
        rows[2] = end
        const a = Math.max(0, s - ctx)
        const b = Math.min(t, e + ctx)
        rows.set(melWindow.subarray(a * MELS, b * MELS), (1 + a - (s - ctx)) * MELS)
        const keep = Math.min(e, t) - s
        runner.runInto('enc', rows, (v) => {
            aBuf.set(v.subarray(0, keep * MODEL_WIDTH), s * MODEL_WIDTH)
        })
        onStep()
    }
    maskFrames(aBuf)

    const runLocal = (
        name: string,
        src: Float32Array,
        dst: Float32Array | null,
        heads: boolean,
    ): void => {
        const nt = tp / r
        for (let t0 = 0; t0 < nt; t0 += kt) {
            const t1 = Math.min(nt, t0 + kt)
            const f0 = (t0 - 1) * r
            const nIn = (t1 - t0 + 2) * r
            const rows = allocInput(nIn * (MODEL_WIDTH + 1))
            const a = Math.max(0, f0)
            const b = Math.min(tp, f0 + nIn)
            for (let f = a; f < b; f++) {
                const base = (f - f0) * (MODEL_WIDTH + 1)
                rows[base] = f >= lead && f < end ? 1 : 0
                const from = f * MODEL_WIDTH
                for (let j = 0; j < MODEL_WIDTH; j++) rows[base + 1 + j] = src[from + j] ?? 0
            }
            runner.runInto(name, rows, (y) => {
                if (heads) {
                    const k = (t1 - t0) * r
                    outBuf.set(y.subarray(0, k), t0 * r)
                    outBuf.set(y.subarray(k, 2 * k), tp + t0 * r)
                } else if (dst) {
                    dst.set(y, t0 * r * MODEL_WIDTH)
                }
            })
            onStep()
        }
    }

    let src = aBuf
    let dst = bBuf
    for (let i = 0; i < kLocal; i++) {
        runLocal(`l${i}`, src, dst, false)
        maskFrames(dst)
        ;[src, dst] = [dst, src]
    }
    const skip = src
    const free = dst

    // Downsample conv1d
    for (let p0 = 0; p0 < npos; p0 += ps) {
        const p1 = Math.min(npos, p0 + ps)
        const rows = allocInput((4 * (p1 - p0) + 4) * MODEL_WIDTH)
        const f0 = STRIDE * p0 - 2
        const a = Math.max(0, f0)
        const b = Math.min(tp, STRIDE * p1 + 2)
        rows.set(skip.subarray(a * MODEL_WIDTH, b * MODEL_WIDTH), (a - f0) * MODEL_WIDTH)
        runner.runInto('down', rows, (v) => {
            zBuf.set(v, p0 * tw)
        })
        onStep()
    }

    // Trunk layers and tempo head
    const first = Math.floor(lead / STRIDE)
    const last = Math.floor((end - 1) / STRIDE)
    let zOut = zBuf
    if (cfg.trunkForm === 'whole') {
        const rows = allocInput((npos + 1) * tw)
        rows.set([first, last, atStart ? 1 : 0, atEnd ? 1 : 0])
        rows.set(zBuf, tw)
        runner.runInto('trunk', rows, (v) => {
            for (let p = 0; p < npos; p++) {
                zBuf.set(v.subarray(p * zw, p * zw + tw), p * tw)
                coarseBuf.set(v.subarray(p * zw + tw, p * zw + tw + nc), p * nc)
            }
        })
        onStep()
    } else {
        const z2Full = bufs.z2
        if (!z2Full) {
            throw new TempoDetectError('runtimeError', 'Missing trunk ping-pong buffer.')
        }
        let zs = zBuf
        let zd = z2Full.subarray(0, npos * tw)
        const numLayers = cfg.trunkReaches.length
        for (let i = 0; i < numLayers; i++) {
            const rr = cfg.trunkReaches[i] ?? 128
            const isFinal = i === numLayers - 1
            const m = Math.ceil(npos / rr)
            for (let t0 = 0; t0 < m; t0 += cfg.trunkTiles) {
                const t1 = Math.min(m, t0 + cfg.trunkTiles)
                const p0 = (t0 - 1) * rr
                const nIn = (t1 - t0 + 2) * rr
                const rows = allocInput((1 + nIn) * tw)
                rows.set([p0, first, last, atStart ? 1 : 0, atEnd ? 1 : 0])
                const a = Math.max(0, p0)
                const b = Math.min(npos, p0 + nIn)
                rows.set(zs.subarray(a * tw, b * tw), (1 + a - p0) * tw)
                const q1 = Math.min(npos, t1 * rr)
                runner.runInto(`t${i}`, rows, (v) => {
                    if (!isFinal) {
                        zd.set(v.subarray(0, (q1 - t0 * rr) * tw), t0 * rr * tw)
                    } else {
                        for (let p = t0 * rr; p < q1; p++) {
                            const o = (p - t0 * rr) * zw
                            zd.set(v.subarray(o, o + tw), p * tw)
                            coarseBuf.set(v.subarray(o + tw, o + tw + nc), p * nc)
                        }
                    }
                })
                onStep()
            }
            ;[zs, zd] = [zd, zs]
        }
        zOut = zs
    }

    // Upsample convTranspose1d + skip
    for (let p0 = 0; p0 < npos; p0 += ps) {
        const p1 = Math.min(npos, p0 + ps)
        const pLen = p1 - p0
        const rows = allocInput((pLen + 2) * tw + 4 * pLen * MODEL_WIDTH)
        const a = Math.max(0, p0 - 1)
        const b = Math.min(npos, p1 + 1)
        rows.set(zOut.subarray(a * tw, b * tw), (a - (p0 - 1)) * tw)
        rows.set(
            skip.subarray(STRIDE * p0 * MODEL_WIDTH, STRIDE * p1 * MODEL_WIDTH),
            (pLen + 2) * tw,
        )
        runner.runInto('up', rows, (v) => {
            free.set(v, STRIDE * p0 * MODEL_WIDTH)
        })
        onStep()
    }

    // Post-trunk local layers and beat/bar heads
    src = free
    dst = skip
    for (let i = 0; i < kLocal - 1; i++) {
        maskFrames(src)
        runLocal(`l${kLocal + i}`, src, dst, false)
        ;[src, dst] = [dst, src]
    }
    maskFrames(src)
    runLocal(`l${2 * kLocal - 1}`, src, null, true)

    return {
        beat: outBuf.subarray(0, t),
        bar: outBuf.subarray(tp, tp + t),
        coarse: coarseBuf.subarray(0, Math.ceil(t / STRIDE) * nc),
        coarseWidth: nc,
    }
}

export class WasmInferenceEngine {
    private readonly abi: BoundAbi
    private loadedGraph: string | null = null

    private constructor(abi: BoundAbi) {
        this.abi = abi
    }

    static async create(wasmBytes: Uint8Array): Promise<WasmInferenceEngine> {
        const copy = new Uint8Array(wasmBytes.byteLength)
        copy.set(wasmBytes)
        const module = await WebAssembly.compile(copy)
        const instance = await WebAssembly.instantiate(module, {})
        return new WasmInferenceEngine(bindAbi(instance.exports))
    }

    memoryBytes(): number {
        return this.abi.memoryBytes()
    }

    runSong(
        mel: Float32Array,
        frames: number,
        cfg: ModelConfig,
        graphs: ReadonlyMap<string, Uint8Array>,
        options?: {
            readonly onProgress?: (fraction: number) => void
            readonly checkAborted?: () => void
        },
    ): InferenceLogits {
        if (frames <= 0) {
            return {
                beat: new Float32Array(0),
                bar: new Float32Array(0),
                tempo: new Float32Array(0),
                frames: 0,
                tempoFrames: 0,
            }
        }
        const spans = spansOf(frames)
        const maxT = Math.max(...spans.map(([a, b]) => b - a))
        const bufs = createWindowBuffers(maxT, cfg)
        const stitcher = new WindowStitcher(frames, spans.length)

        const totalSteps = spans.reduce((sum, [a, b]) => sum + countWindowSteps(b - a, cfg), 0)
        let doneSteps = 0
        const onStep = () => {
            doneSteps++
            options?.checkAborted?.()
            options?.onProgress?.(Math.min(1, doneSteps / totalSteps))
        }

        const runner: StageRunner = {
            runInto: (name, flat, consume) => {
                options?.checkAborted?.()
                if (this.loadedGraph !== name) {
                    const bytes = graphs.get(name)
                    if (!bytes) {
                        throw new TempoDetectError(
                            'corruptAsset',
                            `Missing graph bytes for ${name}.`,
                        )
                    }
                    this.abi.load(bytes)
                    this.loadedGraph = name
                }
                this.abi.runInto(flat, consume)
            },
        }

        for (const [from, to] of spans) {
            options?.checkAborted?.()
            const len = to - from
            const output = runWasmWindow(
                runner,
                mel.subarray(from * MELS, to * MELS),
                len,
                from === 0,
                to === frames,
                cfg,
                bufs,
                onStep,
            )
            stitcher.addWindow(from, to, output)
        }
        return stitcher.finalize()
    }
}
