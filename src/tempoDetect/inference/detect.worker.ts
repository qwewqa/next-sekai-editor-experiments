import { ReaderV2 } from '../reader'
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
import type { FromDetectWorker, ToDetectWorker } from './protocol'
import { WasmInferenceEngine } from './wasmEngine'
import { WebGL2FallbackError, WebGL2InferenceEngine } from './webgl2Engine'

const workerScope = self as unknown as {
    postMessage: (message: FromDetectWorker, transfer?: Transferable[]) => void
    onmessage: ((event: MessageEvent<ToDetectWorker>) => void) | null
}

const post = (message: FromDetectWorker, transfer: Transferable[] = []) => {
    workerScope.postMessage(message, transfer)
}

// Asset downloads can report hundreds of chunks per second. Always send stage changes and completion.
let lastProgress: InferenceProgress | undefined
let lastUpdate = 0
function progress(next: InferenceProgress) {
    const fraction = next.fraction === undefined ? undefined : Math.floor(next.fraction * 100) / 100
    const now = performance.now()
    if (
        lastProgress?.phase === next.phase &&
        lastProgress.backend === next.backend &&
        (lastProgress.fraction === fraction || (fraction !== 1 && now - lastUpdate < 32))
    )
        return
    lastUpdate = now
    lastProgress = { ...next, fraction }
    post({ type: 'progress', progress: lastProgress })
}

async function runInference(
    { baseUrl, backendMode }: ToDetectWorker,
    mel: Float32Array,
    frames: number,
    cfg: ModelConfig,
    graphs: Map<string, Uint8Array>,
): Promise<{ logits: InferenceLogits; backend: InferenceBackend }> {
    if (backendMode !== 'wasm') {
        let gl: WebGL2InferenceEngine | undefined
        try {
            gl = WebGL2InferenceEngine.create()
            progress({ phase: 'infer', backend: 'webgl2', fraction: 0 })
            const logits = await gl.runSong(mel, frames, cfg, graphs, {
                onProgress: (fraction) => {
                    progress({ phase: 'infer', backend: 'webgl2', fraction })
                },
            })
            return { logits, backend: 'webgl2' }
        } catch (error) {
            // Drivers can throw during context or texture allocation before a GL error is available.
            if (
                backendMode === 'webgl2' ||
                !(
                    error instanceof WebGL2FallbackError ||
                    error instanceof TypeError ||
                    error instanceof RangeError ||
                    error instanceof DOMException
                )
            )
                throw error
        } finally {
            gl?.dispose()
        }
    }

    progress({ phase: 'fetch', backend: 'wasm', fraction: 0 })
    const bytes = await fetchWasmBinary(baseUrl, undefined, (fraction) => {
        progress({ phase: 'fetch', backend: 'wasm', fraction })
    })
    const wasm = await WasmInferenceEngine.create(bytes)
    progress({ phase: 'infer', backend: 'wasm', fraction: 0 })
    const logits = wasm.runSong(mel, frames, cfg, graphs, {
        onProgress: (fraction) => {
            progress({ phase: 'infer', backend: 'wasm', fraction })
        },
    })
    return { logits, backend: 'wasm' }
}

async function detect(request: ToDetectWorker) {
    const startTime = performance.now()
    const { baseUrl, mono, sampleRate } = request
    try {
        progress({ phase: 'fetch', fraction: 0 })
        const cfg = await fetchModelConfig(baseUrl)
        const packed = await fetchModelBundle(baseUrl, undefined, (fraction) => {
            progress({ phase: 'fetch', fraction })
        })
        progress({ phase: 'decompress' })
        const graphs = await unpackModelBundle(packed.bytes, cfg, undefined, packed.sha256)

        progress({ phase: 'mel', fraction: 0 })
        const { mel, frames } = computeLogMel([mono], sampleRate, {
            onProgress: (fraction) => {
                progress({ phase: 'mel', fraction })
            },
        })
        const { logits, backend } = await runInference(request, mel, frames, cfg, graphs)
        progress({ phase: 'decode', backend })
        const { result, tempoProbabilities } = new ReaderV2().readWithTempo(logits)
        const elapsedMs = Math.round(performance.now() - startTime)
        const { beat, bar } = logits
        // Transfer only the rows used by the reader, at the same precision as the beat logits.
        const tempo = new Float32Array(tempoProbabilities)
        post(
            {
                type: 'result',
                output: {
                    result,
                    backend,
                    elapsedMs,
                    logits: { beat, bar },
                    tempoProbabilities: tempo,
                },
            },
            [beat.buffer, bar.buffer, tempo.buffer],
        )
    } catch (error) {
        const code: InferenceErrorCode =
            error instanceof TempoDetectError ? error.code : 'runtimeError'
        const message =
            error instanceof Error ? error.message : 'Unexpected error during tempo detection.'
        post({ type: 'error', code, message })
    }
}

workerScope.onmessage = ({ data }) => void detect(data)
