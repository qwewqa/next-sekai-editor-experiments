import { testKeysOpen } from '../../platform/testKeys'
import {
    TempoDetectError,
    type DetectTempoOptions,
    type InferenceOutput,
    type TempoDetectClient,
} from '../types'
import detectWorkerUrl from './detect.worker?worker&url'
import type { FromDetectWorker, TestBackendMode, ToDetectWorker } from './protocol'

const CANCEL_TERMINATE_MS = 150

function readTestBackendMode(): TestBackendMode {
    if (!testKeysOpen) return 'auto'
    try {
        const value = localStorage.getItem('nse.test.tempoBackend')
        if (value === 'webgl2' || value === 'wasm' || value === 'webgl2-fail') {
            return value
        }
    } catch {
        // Ignore storage restrictions.
    }
    return 'auto'
}

function resolveBaseUrl(): string {
    const base = import.meta.env.BASE_URL
    if (typeof location !== 'undefined') {
        return new URL(base, location.href).href
    }
    return base
}

type PendingJob = {
    readonly id: number
    readonly options: DetectTempoOptions
    readonly resolve: (value: InferenceOutput) => void
    readonly reject: (reason: unknown) => void
    readonly onAbort: () => void
}

export function createTempoDetectClient(): TempoDetectClient {
    let worker: Worker | null = null
    let nextJobId = 1
    let pending: PendingJob | null = null
    let terminateTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const clearTerminateTimer = () => {
        if (terminateTimer !== null) {
            clearTimeout(terminateTimer)
            terminateTimer = null
        }
    }

    const teardownWorker = () => {
        clearTerminateTimer()
        if (worker) {
            worker.terminate()
            worker = null
        }
    }

    const settlePending = (action: (job: PendingJob) => void) => {
        const job = pending
        if (!job) return
        pending = null
        job.options.signal.removeEventListener('abort', job.onAbort)
        action(job)
    }

    const ensureWorker = (): Worker => {
        if (worker) return worker
        const instance = new Worker(detectWorkerUrl, {
            type: import.meta.env.DEV ? 'module' : 'classic',
            name: 'nse-tempo-detect',
        })
        instance.onmessage = (event: MessageEvent<FromDetectWorker>) => {
            const message = event.data
            if (pending?.id !== message.id) {
                // Late answer from a canceled job: worker is now idle, keep it alive.
                if (message.type === 'result' || message.type === 'error') {
                    clearTerminateTimer()
                }
                return
            }
            switch (message.type) {
                case 'progress':
                    pending.options.onProgress?.(message.progress)
                    return
                case 'result':
                    clearTerminateTimer()
                    settlePending((job) => {
                        job.resolve(message.output)
                    })
                    return
                case 'error':
                    clearTerminateTimer()
                    settlePending((job) => {
                        job.reject(new TempoDetectError(message.code, message.message))
                    })
                    return
            }
        }
        instance.onerror = (event: ErrorEvent) => {
            teardownWorker()
            settlePending((job) => {
                job.reject(
                    new TempoDetectError(
                        'runtimeError',
                        event.message || 'The tempo detection worker crashed.',
                    ),
                )
            })
        }
        instance.onmessageerror = () => {
            teardownWorker()
            settlePending((job) => {
                job.reject(
                    new TempoDetectError(
                        'runtimeError',
                        'Failed to decode a message from the tempo detection worker.',
                    ),
                )
            })
        }
        worker = instance
        return instance
    }

    return {
        detect(buffer: AudioBuffer, options: DetectTempoOptions): Promise<InferenceOutput> {
            if (disposed) {
                return Promise.reject(
                    new TempoDetectError('runtimeError', 'Tempo detection client was disposed.'),
                )
            }
            if (options.signal.aborted) {
                return Promise.reject(
                    new TempoDetectError('aborted', 'Tempo detection was canceled.'),
                )
            }

            // Cancel any previous in-flight job before starting a new one.
            if (pending) {
                const prevId = pending.id
                settlePending((job) => {
                    job.reject(new TempoDetectError('aborted', 'Tempo detection was superseded.'))
                })
                worker?.postMessage({ type: 'cancel', id: prevId } satisfies ToDetectWorker)
            }
            clearTerminateTimer()

            const id = nextJobId++
            // Copy channel views so AudioBuffer retains full ownership of its memory.
            const channels: Float32Array[] = []
            const transfer: Transferable[] = []
            for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
                const copy = new Float32Array(buffer.getChannelData(ch))
                channels.push(copy)
                transfer.push(copy.buffer)
            }

            const backendMode = readTestBackendMode()
            const includeLogits = testKeysOpen && Boolean(options.includeLogits)

            return new Promise<InferenceOutput>((resolve, reject) => {
                const onAbort = () => {
                    const activeWorker = worker
                    settlePending((job) => {
                        job.reject(new TempoDetectError('aborted', 'Tempo detection was canceled.'))
                    })
                    if (activeWorker) {
                        activeWorker.postMessage({ type: 'cancel', id } satisfies ToDetectWorker)
                        clearTerminateTimer()
                        terminateTimer = setTimeout(() => {
                            if (!pending && worker === activeWorker) {
                                teardownWorker()
                            }
                        }, CANCEL_TERMINATE_MS)
                    }
                }

                pending = { id, options, resolve, reject, onAbort }
                options.signal.addEventListener('abort', onAbort, { once: true })

                const activeWorker = ensureWorker()
                const msg: ToDetectWorker = {
                    type: 'detect',
                    id,
                    baseUrl: resolveBaseUrl(),
                    channels,
                    sampleRate: buffer.sampleRate,
                    backendMode,
                    includeLogits,
                }
                activeWorker.postMessage(msg, transfer)
            })
        },

        dispose(): void {
            if (disposed) return
            disposed = true
            settlePending((job) => {
                job.reject(new TempoDetectError('aborted', 'Tempo detection client was disposed.'))
            })
            if (worker) {
                try {
                    worker.postMessage({ type: 'dispose' } satisfies ToDetectWorker)
                } catch {
                    // Ignore already-closed worker.
                }
            }
            teardownWorker()
        },
    }
}
