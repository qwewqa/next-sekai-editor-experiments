import { TempoDetectError } from '../types'
import { float16BitsToFloat32 } from './mel'

export type OnnxTensor = {
    readonly name: string
    readonly dataType: number
    readonly dims: readonly number[]
    readonly data: Float32Array
}

export type OnnxParsedGraph = {
    readonly initializers: ReadonlyMap<string, OnnxTensor>
    readonly matMulWeights: readonly OnnxTensor[]
}

const ONNX_FLOAT32 = 1
const ONNX_FLOAT16 = 10

function readVarint(buf: Uint8Array, pos: number): [number, number] {
    let val = 0
    let factor = 1
    let p = pos
    while (p < buf.length) {
        const byte = buf[p++] ?? 0
        val += (byte & 0x7f) * factor
        if ((byte & 0x80) === 0) return [val, p]
        factor *= 128
    }
    throw new TempoDetectError('corruptAsset', 'Truncated protobuf varint in ONNX graph.')
}

function skipField(buf: Uint8Array, pos: number, wireType: number): number {
    if (wireType === 0) return readVarint(buf, pos)[1]
    if (wireType === 1) return pos + 8
    if (wireType === 2) {
        const [len, next] = readVarint(buf, pos)
        return next + len
    }
    if (wireType === 5) return pos + 4
    throw new TempoDetectError('corruptAsset', `Unsupported protobuf wire type ${wireType}.`)
}

const textDecoder = new TextDecoder()

function decodeString(buf: Uint8Array, start: number, end: number): string {
    return textDecoder.decode(buf.subarray(start, end))
}

function parseTensorProto(buf: Uint8Array, start: number, end: number): OnnxTensor | null {
    const dims: number[] = []
    let dataType = 0
    let name = ''
    let rawStart = -1
    let rawEnd = -1
    const floatData: number[] = []

    let pos = start
    while (pos < end) {
        const [tag, afterTag] = readVarint(buf, pos)
        const field = tag >>> 3
        const wireType = tag & 7
        pos = afterTag
        if (field === 1 && wireType === 0) {
            const [d, next] = readVarint(buf, pos)
            dims.push(d)
            pos = next
        } else if (field === 1 && wireType === 2) {
            const [len, next] = readVarint(buf, pos)
            let p = next
            const stop = next + len
            while (p < stop) {
                const [d, np] = readVarint(buf, p)
                dims.push(d)
                p = np
            }
            pos = stop
        } else if (field === 2 && wireType === 0) {
            const [dt, next] = readVarint(buf, pos)
            dataType = dt
            pos = next
        } else if (field === 4 && wireType === 5) {
            const view = new DataView(buf.buffer, buf.byteOffset + pos, 4)
            floatData.push(view.getFloat32(0, true))
            pos += 4
        } else if (field === 4 && wireType === 2) {
            const [len, next] = readVarint(buf, pos)
            const view = new DataView(buf.buffer, buf.byteOffset + next, len)
            for (let i = 0; i < len; i += 4) floatData.push(view.getFloat32(i, true))
            pos = next + len
        } else if (field === 8 && wireType === 2) {
            const [len, next] = readVarint(buf, pos)
            name = decodeString(buf, next, next + len)
            pos = next + len
        } else if (field === 9 && wireType === 2) {
            const [len, next] = readVarint(buf, pos)
            rawStart = next
            rawEnd = next + len
            pos = next + len
        } else {
            pos = skipField(buf, pos, wireType)
        }
    }

    if (dataType !== ONNX_FLOAT32 && dataType !== ONNX_FLOAT16) return null

    let elemCount = 1
    for (const d of dims) elemCount *= d

    let data: Float32Array
    if (rawStart >= 0) {
        const byteLen = rawEnd - rawStart
        if (dataType === ONNX_FLOAT32) {
            const count = byteLen / 4
            data = new Float32Array(count)
            const view = new DataView(buf.buffer, buf.byteOffset + rawStart, byteLen)
            for (let i = 0; i < count; i++) data[i] = view.getFloat32(i * 4, true)
        } else {
            const count = byteLen / 2
            data = new Float32Array(count)
            const view = new DataView(buf.buffer, buf.byteOffset + rawStart, byteLen)
            for (let i = 0; i < count; i++) {
                data[i] = float16BitsToFloat32(view.getUint16(i * 2, true))
            }
        }
    } else if (floatData.length > 0) {
        data = Float32Array.from(floatData)
    } else {
        data = new Float32Array(elemCount)
    }

    return { name, dataType, dims, data }
}

type NodeRef = {
    readonly op: string
    readonly inputs: readonly string[]
    readonly outputs: readonly string[]
}

function parseNodeProto(buf: Uint8Array, start: number, end: number): NodeRef {
    let op = ''
    const inputs: string[] = []
    const outputs: string[] = []
    let pos = start
    while (pos < end) {
        const [tag, afterTag] = readVarint(buf, pos)
        const field = tag >>> 3
        const wireType = tag & 7
        pos = afterTag
        if (wireType === 2 && (field === 1 || field === 2 || field === 4)) {
            const [len, next] = readVarint(buf, pos)
            const text = decodeString(buf, next, next + len)
            if (field === 1) inputs.push(text)
            else if (field === 2) outputs.push(text)
            else op = text
            pos = next + len
        } else {
            pos = skipField(buf, pos, wireType)
        }
    }
    return { op, inputs, outputs }
}

/** Parses float32/float16 initializers and ordered MatMul weights from an ONNX ModelProto. */
export function parseOnnxGraph(bytes: Uint8Array): OnnxParsedGraph {
    let graphStart = -1
    let graphEnd = -1
    let pos = 0
    while (pos < bytes.length) {
        const [tag, afterTag] = readVarint(bytes, pos)
        const field = tag >>> 3
        const wireType = tag & 7
        pos = afterTag
        if (field === 7 && wireType === 2) {
            const [len, next] = readVarint(bytes, pos)
            graphStart = next
            graphEnd = next + len
            break
        }
        pos = skipField(bytes, pos, wireType)
    }
    if (graphStart < 0) {
        throw new TempoDetectError('corruptAsset', 'ONNX model is missing its graph section.')
    }

    const initializers = new Map<string, OnnxTensor>()
    const nodes: NodeRef[] = []

    pos = graphStart
    while (pos < graphEnd) {
        const [tag, afterTag] = readVarint(bytes, pos)
        const field = tag >>> 3
        const wireType = tag & 7
        pos = afterTag
        if (field === 1 && wireType === 2) {
            const [len, next] = readVarint(bytes, pos)
            nodes.push(parseNodeProto(bytes, next, next + len))
            pos = next + len
        } else if (field === 5 && wireType === 2) {
            const [len, next] = readVarint(bytes, pos)
            const tensor = parseTensorProto(bytes, next, next + len)
            if (tensor) initializers.set(tensor.name, tensor)
            pos = next + len
        } else {
            pos = skipField(bytes, pos, wireType)
        }
    }

    const castAlias = new Map<string, string>()
    const matMulWeights: OnnxTensor[] = []
    for (const node of nodes) {
        if (node.op === 'Cast') {
            const src = node.inputs[0]
            const dst = node.outputs[0]
            if (src && dst && initializers.has(src)) castAlias.set(dst, src)
        } else if (node.op === 'MatMul') {
            const rhs = node.inputs[1]
            if (!rhs) continue
            const resolved = castAlias.get(rhs) ?? rhs
            const tensor = initializers.get(resolved)
            if (tensor) matMulWeights.push(tensor)
        }
    }

    return { initializers, matMulWeights }
}

function requireTensor(
    map: ReadonlyMap<string, OnnxTensor>,
    name: string,
    expectedDims: readonly number[],
): Float32Array {
    const t = map.get(name)
    if (!t) throw new TempoDetectError('corruptAsset', `Missing ONNX weight tensor ${name}.`)
    if (t.dims.length !== expectedDims.length || t.dims.some((d, i) => d !== expectedDims[i])) {
        throw new TempoDetectError(
            'corruptAsset',
            `Unexpected shape for ${name}: got [${t.dims.join(',')}], expected [${expectedDims.join(',')}].`,
        )
    }
    return t.data
}

function requireMatMul(
    list: readonly OnnxTensor[],
    index: number,
    inDim: number,
    outDim: number,
): Float32Array {
    const t = list[index]
    if (t?.dims.length !== 2 || t.dims[0] !== inDim || t.dims[1] !== outDim) {
        throw new TempoDetectError(
            'corruptAsset',
            `Missing or mismatched MatMul weight at index ${index} (expected [${inDim},${outDim}]).`,
        )
    }
    return t.data
}

export type EncBlockWeights = {
    readonly dim: number
    readonly freq: number
    readonly heads: number
    readonly attnGamma: Float32Array
    readonly qkvWeight: Float32Array
    readonly cos: Float32Array
    readonly sin: Float32Array
    readonly gateWeight: Float32Array
    readonly gateBias: Float32Array
    readonly outWeight: Float32Array
    readonly ffGamma: Float32Array
    readonly ff1Weight: Float32Array
    readonly ff1Bias: Float32Array
    readonly ff2Weight: Float32Array
    readonly ff2Bias: Float32Array
    readonly convWeight: Float32Array
    readonly convBias: Float32Array
}

export type EncWeights = {
    readonly bn1dWeight: Float32Array
    readonly bn1dBias: Float32Array
    readonly bn1dMean: Float32Array
    readonly bn1dVar: Float32Array
    readonly stemConvWeight: Float32Array
    readonly stemConvBias: Float32Array
    readonly blocks: readonly EncBlockWeights[]
    readonly linearWeight: Float32Array
    readonly linearBias: Float32Array
}

export function extractEncWeights(bytes: Uint8Array): EncWeights {
    const g = parseOnnxGraph(bytes)
    const init = g.initializers
    const mm = g.matMulWeights

    const blockMeta = [
        { idx: 0, dim: 32, freq: 32, heads: 1, cosName: 'cos', sinName: 'sin' },
        { idx: 1, dim: 64, freq: 16, heads: 2, cosName: 'cos_2', sinName: 'sin_2' },
        { idx: 2, dim: 128, freq: 8, heads: 4, cosName: 'cos_4', sinName: 'sin_4' },
    ] as const

    const blocks: EncBlockWeights[] = blockMeta.map((b, i) => {
        const base = i * 5
        const pfx = `n.frontend.blocks.${b.idx}`
        return {
            dim: b.dim,
            freq: b.freq,
            heads: b.heads,
            attnGamma: requireTensor(init, `${pfx}.partial.attnF.norm.gamma`, [b.dim]),
            qkvWeight: requireMatMul(mm, base + 0, b.dim, b.dim * 3),
            cos: requireTensor(init, b.cosName, [b.freq, 32]),
            sin: requireTensor(init, b.sinName, [b.freq, 32]),
            gateWeight: requireMatMul(mm, base + 1, b.dim, b.heads),
            gateBias: requireTensor(init, `${pfx}.partial.attnF.to_gates.bias`, [b.heads]),
            outWeight: requireMatMul(mm, base + 2, b.dim, b.dim),
            ffGamma: requireTensor(init, `${pfx}.partial.ffF.net.0.gamma`, [b.dim]),
            ff1Weight: requireMatMul(mm, base + 3, b.dim, b.dim * 4),
            ff1Bias: requireTensor(init, `${pfx}.partial.ffF.net.1.bias`, [b.dim * 4]),
            ff2Weight: requireMatMul(mm, base + 4, b.dim * 4, b.dim),
            ff2Bias: requireTensor(init, `${pfx}.partial.ffF.net.4.bias`, [b.dim]),
            convWeight: requireTensor(init, `${pfx}.conv2d.weight__f16`, [b.dim * 2, b.dim, 2, 3]),
            convBias: requireTensor(init, `${pfx}.conv2d.weight_bias`, [b.dim * 2]),
        }
    })

    return {
        bn1dWeight: requireTensor(init, 'n.frontend.stem.bn1d.weight', [128]),
        bn1dBias: requireTensor(init, 'n.frontend.stem.bn1d.bias', [128]),
        bn1dMean: requireTensor(init, 'n.frontend.stem.bn1d.running_mean', [128]),
        bn1dVar: requireTensor(init, 'n.frontend.stem.bn1d.running_var', [128]),
        stemConvWeight: requireTensor(init, 'n.frontend.stem.conv2d.weight', [32, 1, 4, 3]),
        stemConvBias: requireTensor(init, 'n.frontend.stem.conv2d.weight_bias', [32]),
        blocks,
        linearWeight: requireMatMul(mm, 15, 1024, 256),
        linearBias: requireTensor(init, 'n.frontend.linear.bias', [256]),
    }
}

export type SlidingLayerWeights = {
    readonly attnGamma: Float32Array
    readonly qkvWeight: Float32Array
    readonly gateWeight: Float32Array
    readonly gateBias: Float32Array
    readonly outWeight: Float32Array
    readonly ffGamma: Float32Array
    readonly ff1Weight: Float32Array
    readonly ff1Bias: Float32Array
    readonly ff2Weight: Float32Array
    readonly ff2Bias: Float32Array
    /** [384, 32] precomputed angles for local layers, or [16] frequencies for trunk layers. */
    readonly ropeAngles?: Float32Array
    readonly ropeFreqs?: Float32Array
    readonly startVec?: Float32Array
    readonly endVec?: Float32Array
    readonly outNormGamma?: Float32Array
    readonly beatBarWeight?: Float32Array
    readonly beatBarBias?: Float32Array
    readonly trunkNormGamma?: Float32Array
    readonly tempoWeight?: Float32Array
    readonly tempoBias?: Float32Array
}

export function extractSlidingLayerWeights(
    bytes: Uint8Array,
    kind: 'local' | 'localFinal' | 'trunkFirst' | 'trunk' | 'trunkFinal',
): SlidingLayerWeights {
    const g = parseOnnxGraph(bytes)
    const init = g.initializers
    const mm = g.matMulWeights

    const base: SlidingLayerWeights = {
        attnGamma: requireTensor(init, 'layer.attn.norm.gamma', [256]),
        qkvWeight: requireMatMul(mm, 0, 256, 768),
        gateWeight: requireMatMul(mm, 1, 256, 8),
        gateBias: requireTensor(init, 'layer.attn.to_gates.bias', [8]),
        outWeight: requireMatMul(mm, 2, 256, 256),
        ffGamma: requireTensor(init, 'layer.ff.net.0.gamma', [256]),
        ff1Weight: requireMatMul(mm, 3, 256, 1024),
        ff1Bias: requireTensor(init, 'layer.ff.net.1.bias__f16', [1024]),
        ff2Weight: requireMatMul(mm, 4, 1024, 256),
        ff2Bias: requireTensor(init, 'layer.ff.net.4.bias', [256]),
    }

    if (kind === 'local' || kind === 'localFinal') {
        let ropeAngles: Float32Array | undefined
        for (const t of init.values()) {
            if (t.dims.length === 3 && t.dims[0] === 384 && t.dims[1] === 16 && t.dims[2] === 2) {
                ropeAngles = t.data
                break
            }
        }
        if (!ropeAngles) {
            throw new TempoDetectError('corruptAsset', 'Missing local rotary angle table.')
        }
        if (kind === 'localFinal') {
            return {
                ...base,
                ropeAngles,
                outNormGamma: requireTensor(init, 'out_norm.gamma', [256]),
                beatBarWeight: requireMatMul(mm, 5, 256, 2),
                beatBarBias: requireTensor(init, 'heads.beat_bar.bias', [2]),
            }
        }
        return { ...base, ropeAngles }
    }

    let ropeFreqs: Float32Array | undefined
    for (const t of init.values()) {
        if (t.dims.length === 2 && t.dims[0] === 1 && t.dims[1] === 16) {
            ropeFreqs = t.data
            break
        }
    }
    if (!ropeFreqs) {
        throw new TempoDetectError('corruptAsset', 'Missing trunk rotary frequency table.')
    }
    if (kind === 'trunkFirst') {
        return {
            ...base,
            ropeFreqs,
            startVec: requireTensor(init, 'n.start_vec', [256]),
            endVec: requireTensor(init, 'n.end_vec', [256]),
        }
    }
    if (kind === 'trunkFinal') {
        return {
            ...base,
            ropeFreqs,
            trunkNormGamma: requireTensor(init, 'n.trunk_norm.gamma', [256]),
            tempoWeight: requireMatMul(mm, 5, 256, 24),
            tempoBias: requireTensor(init, 'n.heads.tempo.bias', [24]),
        }
    }
    return { ...base, ropeFreqs }
}

export type Conv1dWeights = {
    readonly weight: Float32Array
    readonly bias: Float32Array
}

export function extractDownWeights(bytes: Uint8Array): Conv1dWeights {
    const g = parseOnnxGraph(bytes)
    return {
        weight: requireTensor(g.initializers, 'down.weight__f16', [256, 256, 8]),
        bias: requireTensor(g.initializers, 'down.bias', [256]),
    }
}

export function extractUpWeights(bytes: Uint8Array): Conv1dWeights {
    const g = parseOnnxGraph(bytes)
    return {
        weight: requireTensor(g.initializers, 'up.weight__f16', [256, 256, 8]),
        bias: requireTensor(g.initializers, 'up.bias', [256]),
    }
}
