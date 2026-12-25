import { TempoDetectError } from '../types'
import { TEMPO_DETECT_MANIFEST, sha256Hex, type ModelConfig } from './manifest'
import { BrotliDecode } from './vendor/brotliDecode'

export function decompressBrotli(packed: Uint8Array): Uint8Array<ArrayBuffer> {
    try {
        const input = new Int8Array(packed.buffer, packed.byteOffset, packed.byteLength)
        const decoded = BrotliDecode(input)
        if (decoded.buffer instanceof ArrayBuffer) {
            return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
        }
        const out = new Uint8Array(decoded.byteLength)
        out.set(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength))
        return out
    } catch (error) {
        throw new TempoDetectError('corruptAsset', 'Failed to decompress model bundle.', {
            cause: error,
        })
    }
}

export async function unpackModelBundle(
    payload: Uint8Array<ArrayBuffer>,
    cfg: ModelConfig,
    checkAborted?: () => void,
    verifiedPayloadSha256?: string,
): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
    const payloadHash = verifiedPayloadSha256 ?? (await sha256Hex(payload))
    let all: Uint8Array<ArrayBuffer>
    if (payloadHash === TEMPO_DETECT_MANIFEST.bundleSha256) {
        checkAborted?.()
        all = decompressBrotli(payload)
        checkAborted?.()
        const decodedHash = await sha256Hex(all)
        if (decodedHash !== TEMPO_DETECT_MANIFEST.totalGraphSha256) {
            throw new TempoDetectError(
                'corruptAsset',
                `Decompressed bundle checksum mismatch: expected ${TEMPO_DETECT_MANIFEST.totalGraphSha256}, got ${decodedHash}.`,
            )
        }
    } else if (payloadHash === TEMPO_DETECT_MANIFEST.totalGraphSha256) {
        // Server delivered transparent Content-Encoding: br already decoded by fetch.
        all = payload
    } else {
        throw new TempoDetectError(
            'corruptAsset',
            `Model bundle checksum mismatch: expected ${TEMPO_DETECT_MANIFEST.bundleSha256}, got ${payloadHash}.`,
        )
    }
    checkAborted?.()

    let expectedTotal = 0
    for (const name of cfg.graphs) {
        const size = cfg.graphBytes[name]
        if (size === undefined) {
            throw new TempoDetectError('corruptAsset', `Missing graph size for ${name}.`)
        }
        expectedTotal += size
    }
    if (all.byteLength !== expectedTotal) {
        throw new TempoDetectError(
            'corruptAsset',
            `Decompressed bundle length mismatch: expected ${expectedTotal} bytes, got ${all.byteLength}.`,
        )
    }

    const graphs = new Map<string, Uint8Array<ArrayBuffer>>()
    let offset = 0
    for (const name of cfg.graphs) {
        checkAborted?.()
        const size = cfg.graphBytes[name] ?? 0
        const slice = all.subarray(offset, offset + size)
        offset += size
        const expectedHash = TEMPO_DETECT_MANIFEST.graphSha256[name]
        if (!expectedHash) {
            throw new TempoDetectError('corruptAsset', `No pinned checksum for graph ${name}.`)
        }
        const actualHash = await sha256Hex(slice)
        if (actualHash !== expectedHash) {
            throw new TempoDetectError(
                'corruptAsset',
                `Graph ${name} checksum mismatch: expected ${expectedHash}, got ${actualHash}.`,
            )
        }
        graphs.set(name, slice)
    }
    return graphs
}
