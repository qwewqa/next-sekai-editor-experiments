import { TempoDetectError } from '../types'
import { TEMPO_DETECT_MANIFEST, parseModelConfig, sha256Hex, type ModelConfig } from './manifest'

const CACHE_NAME = 'nse-tempo-detect-v1'

function isAbortError(error: unknown): boolean {
    return (
        (error instanceof TempoDetectError && error.code === 'aborted') ||
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && error.name === 'AbortError')
    )
}

function isOffline(): boolean {
    if (typeof navigator === 'undefined') return false
    const nav = navigator as { readonly onLine?: boolean }
    return nav.onLine === false
}

function isSignalAborted(signal?: AbortSignal): boolean {
    return signal?.aborted === true
}

async function openCacheSafe(): Promise<Cache | null> {
    if (typeof caches === 'undefined') return null
    try {
        return await caches.open(CACHE_NAME)
    } catch {
        return null
    }
}

async function readResponseWithProgress(
    response: Response,
    expectedBytes: number,
    signal?: AbortSignal,
    onProgress?: (fraction: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
    const headerLen = Number(response.headers.get('content-length') ?? 0)
    const total = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : expectedBytes

    if (!response.body) {
        const buf = await response.arrayBuffer()
        onProgress?.(1)
        return new Uint8Array(buf)
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    try {
        for (;;) {
            if (signal?.aborted) {
                await reader.cancel().catch(() => undefined)
                throw new TempoDetectError('aborted', 'Tempo detection was canceled.')
            }
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            received += value.byteLength
            if (total > 0) onProgress?.(Math.min(1, received / total))
        }
    } catch (error) {
        if (isAbortError(error)) {
            throw new TempoDetectError('aborted', 'Tempo detection was canceled.', { cause: error })
        }
        throw new TempoDetectError(
            isOffline() ? 'offline' : 'fetchFailed',
            'Failed while downloading tempo detection assets.',
            { cause: error },
        )
    }

    const out = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
    }
    onProgress?.(1)
    return out
}

export type VerifiedAssetBytes = {
    readonly bytes: Uint8Array<ArrayBuffer>
    readonly sha256: string
}

async function fetchVerifiedBytes(
    url: string,
    acceptedSha256: readonly string[],
    expectedBytes: number,
    signal?: AbortSignal,
    onProgress?: (fraction: number) => void,
): Promise<VerifiedAssetBytes> {
    if (isSignalAborted(signal)) {
        throw new TempoDetectError('aborted', 'Tempo detection was canceled.')
    }

    // Best-effort cache lookup; always re-verify SHA-256 before trusting cached bytes.
    const cache = await openCacheSafe()
    if (cache) {
        try {
            const cached = await cache.match(url)
            if (cached?.ok) {
                const bytes = new Uint8Array(await cached.arrayBuffer())
                const sha256 = await sha256Hex(bytes)
                if (acceptedSha256.includes(sha256)) {
                    onProgress?.(1)
                    return { bytes, sha256 }
                }
                await cache.delete(url).catch(() => undefined)
            }
        } catch {
            // Fall through to network fetch.
        }
    }

    if (isOffline()) {
        throw new TempoDetectError(
            'offline',
            'Cannot download tempo detection assets while offline.',
        )
    }

    let response: Response
    try {
        response = await fetch(url, { signal, cache: 'no-cache' })
    } catch (error) {
        if (isAbortError(error) || isSignalAborted(signal)) {
            throw new TempoDetectError('aborted', 'Tempo detection was canceled.', { cause: error })
        }
        throw new TempoDetectError(
            isOffline() ? 'offline' : 'fetchFailed',
            `Failed to fetch ${url}.`,
            { cause: error },
        )
    }

    if (!response.ok) {
        throw new TempoDetectError(
            'fetchFailed',
            `Failed to fetch ${url} (HTTP ${response.status}).`,
        )
    }

    const bytes = await readResponseWithProgress(response, expectedBytes, signal, onProgress)
    if (isSignalAborted(signal)) {
        throw new TempoDetectError('aborted', 'Tempo detection was canceled.')
    }

    const actualSha = await sha256Hex(bytes)
    if (!acceptedSha256.includes(actualSha)) {
        throw new TempoDetectError(
            'corruptAsset',
            `Checksum mismatch for ${url}: expected ${acceptedSha256[0] ?? ''}, got ${actualSha}.`,
        )
    }

    if (cache) {
        try {
            await cache.put(
                url,
                new Response(bytes, {
                    status: 200,
                    headers: { 'content-type': 'application/octet-stream' },
                }),
            )
        } catch {
            // Storage quota or opaque-origin errors are non-fatal.
        }
    }

    return { bytes, sha256: actualSha }
}

export function assetUrl(baseUrl: string, file: string): string {
    const normalized = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    return `${normalized}${TEMPO_DETECT_MANIFEST.assetDir}/${file}`
}

export async function fetchModelConfig(
    baseUrl: string,
    signal?: AbortSignal,
): Promise<ModelConfig> {
    const url = assetUrl(baseUrl, TEMPO_DETECT_MANIFEST.configFile)
    const { bytes } = await fetchVerifiedBytes(
        url,
        [TEMPO_DETECT_MANIFEST.configSha256],
        2048,
        signal,
    )
    try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
        return parseModelConfig(parsed)
    } catch (error) {
        if (error instanceof TempoDetectError) throw error
        throw new TempoDetectError('corruptAsset', 'Invalid model configuration JSON.', {
            cause: error,
        })
    }
}

export async function fetchModelBundle(
    baseUrl: string,
    signal?: AbortSignal,
    onProgress?: (fraction: number) => void,
): Promise<VerifiedAssetBytes> {
    const url = assetUrl(baseUrl, TEMPO_DETECT_MANIFEST.bundleFile)
    return fetchVerifiedBytes(
        url,
        [TEMPO_DETECT_MANIFEST.bundleSha256, TEMPO_DETECT_MANIFEST.totalGraphSha256],
        TEMPO_DETECT_MANIFEST.bundleBytes,
        signal,
        onProgress,
    )
}

export async function fetchWasmBinary(
    baseUrl: string,
    signal?: AbortSignal,
    onProgress?: (fraction: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
    const url = assetUrl(baseUrl, TEMPO_DETECT_MANIFEST.wasmFile)
    const { bytes } = await fetchVerifiedBytes(
        url,
        [TEMPO_DETECT_MANIFEST.wasmSha256],
        TEMPO_DETECT_MANIFEST.wasmBytes,
        signal,
        onProgress,
    )
    return bytes
}
