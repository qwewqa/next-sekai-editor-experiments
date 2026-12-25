import { TempoDetectError } from '../types'

export type ModelConfig = {
    readonly coarse: number
    readonly encCtx: number
    readonly encReach: number
    readonly encStretch: number
    readonly graphBytes: Readonly<Record<string, number>>
    readonly graphs: readonly string[]
    readonly keys: readonly string[]
    readonly localLayers: number
    readonly localReach: number
    readonly posStretch: number
    readonly tiles: number
    readonly trunkForm: 'layers' | 'whole'
    readonly trunkReaches: readonly number[]
    readonly trunkTiles: number
    readonly trunkWidth: number
    readonly zw: number
}

export const TEMPO_DETECT_MANIFEST = {
    assetDir: 'tempo-detect',
    bundleFile: 'staged-17-f16.rten.onnx.bundle.br',
    bundleBytes: 22_746_857,
    bundleSha256: 'e7cffe4bf4d962e7097a3ca4430d651a8d4b02d7d5e6a0e7d057980835905a66',
    configFile: 'config.json',
    configSha256: 'afbfc17dd6661e9241ea2c6810b33324c006941c63d601f896ca2821197fce31',
    wasmFile: 'rten.wasm',
    wasmBytes: 3_407_687,
    wasmSha256: '40c976c27a13b38e14f4cf7fa345e595e9270c4d0d8d356481c25d417898b6c7',
    totalGraphBytes: 29_741_945,
    totalGraphSha256: 'b0d76b0ba85449e309084f0dabd496929c5733686a6c63082f6a542c977c3dfd',
    graphSha256: {
        down: '7c76d9bb220b570ee2454b54cbd68fd03f1779a3122cd3188066eb5e088dba0f',
        enc: '0961d5116c90904453078b3e2d2143cada71223bf5677f55ca39f063a6fc2808',
        l0: '33d05ea5ef76b618a2aea95f98aa1c01bae6825fad89e10ddcc8974d6eed2528',
        l1: 'b8f0ae36d8092a105b34cf7b9d880537b9b6babab0a7cb1dbd761d935a1bd445',
        l2: '925e0b158a304dfee350218f9c4817f0fffbe4fe3e74032a6ad5dc8d29ed0857',
        l3: '6783bfb1ce8258c59c2779dae16bb2271ef5643ac9f19f5085eb4d13d36101e5',
        l4: 'fbc8e3fa9b0b7bd60f5266e1bf7096b7c620e30c84f8a4601c320c96208584bc',
        l5: 'fa09347af4a1e2fee731af57d675dbf8444cb6a538eaa812708dbdff31e0f1df',
        l6: '59dd83713801e86a215fd3bf6f9361e48ff8f0f392c2d5a6b97d0d0b758313db',
        l7: '3d037f005904b6a5fcc6a1e28db6dfb571d953bf68dfcc2ffd17c3b8da4ab5c0',
        t0: '92c4139a1a2cc0204337179786b4cc4fd6b5bf16c130161597b16e1b72aed116',
        t1: '1007dd0934c0bf47e2f6051f7cf50b77e61af93146c9c24ec85703a1fecc7579',
        t2: '362beddab988b68916c0cafdfba6bf9494a6c0be3955e14fb71793272ccf2931',
        t3: '1300ff8ef677859f1b3ced3405ba3af423bb1d6e38b8ab8228bdb8139bf6e647',
        t4: '93d25227b203dd2514032a3620695271fbcb82a9bd82423cce0aea3277376e70',
        t5: '948b45a70054feea4ca1c3a37c3b532f05b9498097f8519b389269077854d35f',
        up: '2e19e482ab2950a511c19b5c198d963eaf5cd046967533431576ae6350ca954d',
    } as Readonly<Record<string, string>>,
} as const

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
    const view = new Uint8Array(digest)
    let hex = ''
    for (const byte of view) hex += byte.toString(16).padStart(2, '0')
    return hex
}

const isPositiveInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value > 0

const isNonNegInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0

export function parseModelConfig(raw: unknown): ModelConfig {
    if (typeof raw !== 'object' || raw === null)
        throw new TempoDetectError('corruptAsset', 'Model configuration is not an object.')
    const obj = raw as Record<string, unknown>
    if (
        !isPositiveInt(obj.coarse) ||
        !isNonNegInt(obj.encCtx) ||
        !isNonNegInt(obj.encReach) ||
        !isPositiveInt(obj.encStretch) ||
        !isPositiveInt(obj.localLayers) ||
        !isPositiveInt(obj.localReach) ||
        !isPositiveInt(obj.posStretch) ||
        !isPositiveInt(obj.tiles) ||
        !isPositiveInt(obj.trunkTiles) ||
        !isPositiveInt(obj.trunkWidth) ||
        !isPositiveInt(obj.zw) ||
        (obj.trunkForm !== 'layers' && obj.trunkForm !== 'whole') ||
        !Array.isArray(obj.graphs) ||
        !obj.graphs.every((g): g is string => typeof g === 'string') ||
        !Array.isArray(obj.keys) ||
        !obj.keys.every((k): k is string => typeof k === 'string') ||
        !Array.isArray(obj.trunkReaches) ||
        !obj.trunkReaches.every(isPositiveInt) ||
        typeof obj.graphBytes !== 'object' ||
        obj.graphBytes === null
    ) {
        throw new TempoDetectError('corruptAsset', 'Model configuration failed validation.')
    }
    const graphBytesRaw = obj.graphBytes as Record<string, unknown>
    const graphBytes: Record<string, number> = {}
    for (const name of obj.graphs) {
        const size = graphBytesRaw[name]
        if (!isPositiveInt(size))
            throw new TempoDetectError('corruptAsset', `Invalid graph byte count for ${name}.`)
        graphBytes[name] = size
    }
    return {
        coarse: obj.coarse,
        encCtx: obj.encCtx,
        encReach: obj.encReach,
        encStretch: obj.encStretch,
        graphBytes,
        graphs: obj.graphs,
        keys: obj.keys,
        localLayers: obj.localLayers,
        localReach: obj.localReach,
        posStretch: obj.posStretch,
        tiles: obj.tiles,
        trunkForm: obj.trunkForm,
        trunkReaches: obj.trunkReaches,
        trunkTiles: obj.trunkTiles,
        trunkWidth: obj.trunkWidth,
        zw: obj.zw,
    }
}
