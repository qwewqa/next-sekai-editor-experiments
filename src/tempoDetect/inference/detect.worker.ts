import { readTempoMap } from '../reader'
import {
    TempoDetectError,
    type InferenceBackend,
    type InferenceErrorCode,
    type InferenceLogits,
    type InferenceProgress,
} from '../types'
import { unpackModelBundle } from './brotli'
import { fetchModelBundle, fetchModelConfig, fetchWasmBinary } from './fetchAssets'
import type { ModelConfig } from './manifest'
import { computeLogMel } from './mel'
import {
    downsampleTempoTo125Hz,
    type FromDetectWorker,
    type TestBackendMode,
    type ToDetectWorker,
} from './protocol'
import { WasmInferenceEngine } from './wasmEngine'
import { WebGL2FallbackError, WebGL2InferenceEngine } from './webgl2Engine'

const workerScope = self as unknown as {
    postMessage: (message: FromDetectWorker, transfer?: Transferable[]) => void
    onmessage: ((event: MessageEvent<ToDetectWorker>) => void) | null
}

let activeId = 0
let activeAbort: AbortController | null = null

// Session-cached verified model artifacts and initialized engines.
let cachedConfig: ModelConfig | null = null
let cachedGraphs: Map<string, Uint8Array<ArrayBuffer>> | null = null
let cachedWebGL2: WebGL2InferenceEngine | null = null
let webgl2Disabled = false
let cachedWasm: WasmInferenceEngine | null = null

function post(message: FromDetectWorker, transfer?: Transferable[]): void {
    workerScope.postMessage(message, transfer ?? [])
}

function sendProgress(id: number, progress: InferenceProgress): void {
    if (id !== activeId) return
    post({ type: 'progress', id, progress })
}

function makeAbortGuard(id: number, signal: AbortSignal): () => void {
    return () => {
        if (signal.aborted || id !== activeId) {
            throw new TempoDetectError('aborted', 'Tempo detection was canceled.')
        }
    }
}

async function ensureModelLoaded(
    id: number,
    baseUrl: string,
    signal: AbortSignal,
    checkAborted: () => void,
): Promise<{ cfg: ModelConfig; graphs: Map<string, Uint8Array<ArrayBuffer>> }> {
    if (cachedConfig && cachedGraphs) {
        return { cfg: cachedConfig, graphs: cachedGraphs }
    }
    sendProgress(id, { phase: 'fetch', fraction: 0 })
    const cfg = await fetchModelConfig(baseUrl, signal)
    checkAborted()
    const packed = await fetchModelBundle(baseUrl, signal, (fraction) => {
        sendProgress(id, { phase: 'fetch', fraction })
    })
    checkAborted()
    sendProgress(id, { phase: 'decompress' })
    const graphs = await unpackModelBundle(packed.bytes, cfg, checkAborted, packed.sha256)
    cachedConfig = cfg
    cachedGraphs = graphs
    return { cfg, graphs }
}

async function ensureWasmEngine(
    id: number,
    baseUrl: string,
    signal: AbortSignal,
    checkAborted: () => void,
): Promise<WasmInferenceEngine> {
    if (cachedWasm) return cachedWasm
    sendProgress(id, { phase: 'fetch', backend: 'wasm', fraction: 0 })
    const wasmBytes = await fetchWasmBinary(baseUrl, signal, (fraction) => {
        sendProgress(id, { phase: 'fetch', backend: 'wasm', fraction })
    })
    checkAborted()
    cachedWasm = await WasmInferenceEngine.create(wasmBytes)
    return cachedWasm
}

async function runInferenceWithFallback(
    id: number,
    baseUrl: string,
    mel: Float32Array,
    frames: number,
    cfg: ModelConfig,
    graphs: Map<string, Uint8Array>,
    backendMode: TestBackendMode,
    signal: AbortSignal,
    checkAborted: () => void,
): Promise<{ logits: InferenceLogits; backend: InferenceBackend }> {
    const tryWebGL2 =
        backendMode === 'webgl2' ||
        backendMode === 'webgl2-fail' ||
        (backendMode === 'auto' && !webgl2Disabled)

    if (tryWebGL2) {
        try {
            if (backendMode === 'webgl2-fail') {
                throw new WebGL2FallbackError('Simulated WebGL 2 failure.')
            }
            cachedWebGL2 ??= WebGL2InferenceEngine.create()
            sendProgress(id, { phase: 'infer', backend: 'webgl2', fraction: 0 })
            const logits = cachedWebGL2.runSong(mel, frames, cfg, graphs, {
                checkAborted,
                onProgress: (fraction) => {
                    sendProgress(id, { phase: 'infer', backend: 'webgl2', fraction })
                },
            })
            return { logits, backend: 'webgl2' }
        } catch (error) {
            if (error instanceof TempoDetectError && error.code === 'aborted') {
                throw error
            }
            if (error instanceof WebGL2FallbackError) {
                cachedWebGL2?.dispose()
                cachedWebGL2 = null
                if (backendMode === 'webgl2') {
                    throw new TempoDetectError('runtimeError', error.message, { cause: error })
                }
                if (backendMode === 'auto') webgl2Disabled = true
            } else {
                throw error
            }
        }
    }

    const wasm = await ensureWasmEngine(id, baseUrl, signal, checkAborted)
    checkAborted()
    sendProgress(id, { phase: 'infer', backend: 'wasm', fraction: 0 })
    const logits = wasm.runSong(mel, frames, cfg, graphs, {
        checkAborted,
        onProgress: (fraction) => {
            sendProgress(id, { phase: 'infer', backend: 'wasm', fraction })
        },
    })
    return { logits, backend: 'wasm' }
}

async function handleDetect(message: Extract<ToDetectWorker, { type: 'detect' }>): Promise<void> {
    const { id, baseUrl, mono, sampleRate, backendMode, includeLogits } = message
    activeAbort?.abort()
    const controller = new AbortController()
    activeId = id
    activeAbort = controller
    const checkAborted = makeAbortGuard(id, controller.signal)
    const startTime = performance.now()

    try {
        const { cfg, graphs } = await ensureModelLoaded(
            id,
            baseUrl,
            controller.signal,
            checkAborted,
        )
        checkAborted()

        sendProgress(id, { phase: 'mel', fraction: 0 })
        const { mel, frames } = computeLogMel([mono], sampleRate, {
            roundF16: true,
            checkAborted,
            onProgress: (fraction) => {
                sendProgress(id, { phase: 'mel', fraction })
            },
        })
        checkAborted()

        const { logits, backend } = await runInferenceWithFallback(
            id,
            baseUrl,
            mel,
            frames,
            cfg,
            graphs,
            backendMode,
            controller.signal,
            checkAborted,
        )
        checkAborted()

        sendProgress(id, { phase: 'decode', backend })
        const result = readTempoMap({
            beat: logits.beat,
            bar: logits.bar,
            tempo: logits.tempo,
        })
        checkAborted()

        const elapsedMs = Math.round(performance.now() - startTime)
        if (includeLogits) {
            const tempo125Hz = downsampleTempoTo125Hz(logits.tempo, logits.tempoFrames)
            const compactLogits: InferenceLogits = {
                beat: logits.beat,
                bar: logits.bar,
                tempo: tempo125Hz,
                frames: logits.frames,
                tempoFrames: logits.tempoFrames,
            }
            post(
                {
                    type: 'result',
                    id,
                    output: { result, backend, elapsedMs, logits: compactLogits },
                },
                [compactLogits.beat.buffer, compactLogits.bar.buffer, tempo125Hz.buffer],
            )
        } else {
            post({
                type: 'result',
                id,
                output: { result, backend, elapsedMs },
            })
        }
    } catch (error) {
        if (id !== activeId && error instanceof TempoDetectError && error.code === 'aborted') {
            return
        }
        const code: InferenceErrorCode =
            error instanceof TempoDetectError ? error.code : 'runtimeError'
        const detail =
            error instanceof Error ? error.message : 'Unexpected error during tempo detection.'
        post({ type: 'error', id, code, message: detail })
    } finally {
        if (activeId === id) {
            activeAbort = null
            cachedWebGL2?.dispose()
            cachedWebGL2 = null
        }
    }
}

function disposeWorkerState(): void {
    activeAbort?.abort()
    activeAbort = null
    cachedWebGL2?.dispose()
    cachedWebGL2 = null
    cachedWasm = null
    cachedGraphs = null
    cachedConfig = null
}

workerScope.onmessage = (event: MessageEvent<ToDetectWorker>) => {
    const message = event.data
    switch (message.type) {
        case 'detect':
            void handleDetect(message)
            return
        case 'cancel':
            if (message.id === activeId) {
                activeAbort?.abort()
            }
            return
        case 'dispose':
            disposeWorkerState()
            return
    }
}
