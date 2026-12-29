import { timeout } from '../../utils/promise'
import { TempoDetectError, type InferenceLogits } from '../types'
import type { ModelConfig } from './manifest'
import {
    extractDownWeights,
    extractEncWeights,
    extractSlidingLayerWeights,
    extractUpWeights,
    type Conv1dWeights,
    type EncBlockWeights,
    type EncWeights,
    type SlidingLayerWeights,
} from './onnxWeights'
import {
    BLOCK,
    MELS,
    MODEL_WIDTH,
    STRIDE,
    TEMPO_CLASSES,
    WindowStitcher,
    spansOf,
    type WindowRawOutput,
} from './windows'

export const MAX_WEBGL2_TEXTURE_SIZE = 2048
const STRIP_HEIGHT = 1024
const W4 = MODEL_WIDTH / 4
const WEBGL2_POS_STRETCH = 256
const HEAD_DIM = 32
const HEAD_DIM4 = HEAD_DIM / 4
const NUM_HEADS = MODEL_WIDTH / HEAD_DIM
const RMS_EPS = 1e-6
const BN1D_EPS = 1e-5

export class WebGL2FallbackError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options)
        this.name = 'WebGL2FallbackError'
    }
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
    gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
`

const PROBE_FRAG = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
    fragColor = vec4(-3.25, 42.5, 0.125, 1024.0);
}
`

const GELU_GLSL = `
float erfApprox(float x) {
    float s = x < 0.0 ? -1.0 : 1.0;
    float ax = abs(x);
    float t = 1.0 / (1.0 + 0.3275911 * ax);
    float poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
    return s * (1.0 - poly * exp(-ax * ax));
}
vec4 geluExact(vec4 v) {
    const float INV_SQRT2 = 0.7071067811865475;
    return 0.5 * v * vec4(
        1.0 + erfApprox(v.x * INV_SQRT2),
        1.0 + erfApprox(v.y * INV_SQRT2),
        1.0 + erfApprox(v.z * INV_SQRT2),
        1.0 + erfApprox(v.w * INV_SQRT2)
    );
}
`

// Stem BN1d + valid frame mask + 4x3 stride (4,1) Conv2d + GELU.
// Output texture: width = 32 * 8 = 256 (f * 8 + c4), height = L.
const STEM_CONV_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uMel;
uniform sampler2D uBnScale;
uniform sampler2D uBnShift;
uniform sampler2D uWeight;
uniform sampler2D uBias;
uniform int uL;
uniform int uS0;
uniform int uLead;
uniform int uEnd;
out vec4 fragColor;
${GELU_GLSL}
void main() {
    int x = int(gl_FragCoord.x);
    int t = int(gl_FragCoord.y);
    int fOut = x / 8;
    int c4 = x - fOut * 8;
    vec4 acc = texelFetch(uBias, ivec2(c4, 0), 0);
    for (int kt = 0; kt < 3; kt++) {
        int ti = t + kt - 1;
        if (ti < 0 || ti >= uL) continue;
        int g = uS0 + ti;
        if (g < uLead || g >= uEnd) continue;
        vec4 mv = texelFetch(uMel, ivec2(fOut, ti), 0);
        vec4 sc = texelFetch(uBnScale, ivec2(fOut, 0), 0);
        vec4 sh = texelFetch(uBnShift, ivec2(fOut, 0), 0);
        vec4 bn = mv * sc + sh;
        acc += bn.x * texelFetch(uWeight, ivec2(c4, 0 * 3 + kt), 0);
        acc += bn.y * texelFetch(uWeight, ivec2(c4, 1 * 3 + kt), 0);
        acc += bn.z * texelFetch(uWeight, ivec2(c4, 2 * 3 + kt), 0);
        acc += bn.w * texelFetch(uWeight, ivec2(c4, 3 * 3 + kt), 0);
    }
    fragColor = geluExact(acc);
}
`

// Frontend block Conv2d (inC -> outC = 2*inC, kernel 2x3, stride 2x1, pad 0x1) + valid mask + GELU.
// Input: width = (2*Fout) * inC4, height = L.
// Output: width = Fout * outC4, height = L.
// Weight texture: width = outC4, height = inC * 6, row = (inCIdx * 2 + kf) * 3 + kt.
const BLOCK_CONV_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uIn;
uniform sampler2D uWeight;
uniform sampler2D uBias;
uniform int uInC4;
uniform int uOutC4;
uniform int uL;
uniform int uS0;
uniform int uLead;
uniform int uEnd;
out vec4 fragColor;
${GELU_GLSL}
void main() {
    int x = int(gl_FragCoord.x);
    int t = int(gl_FragCoord.y);
    int fOut = x / uOutC4;
    int o4 = x - fOut * uOutC4;
    vec4 acc = texelFetch(uBias, ivec2(o4, 0), 0);
    for (int kt = 0; kt < 3; kt++) {
        int ti = t + kt - 1;
        if (ti < 0 || ti >= uL) continue;
        int g = uS0 + ti;
        if (g < uLead || g >= uEnd) continue;
        for (int kf = 0; kf < 2; kf++) {
            int fIn = fOut * 2 + kf;
            int inBaseX = fIn * uInC4;
            for (int ic4 = 0; ic4 < uInC4; ic4++) {
                vec4 xv = texelFetch(uIn, ivec2(inBaseX + ic4, ti), 0);
                int c0 = ic4 * 4;
                acc += xv.x * texelFetch(uWeight, ivec2(o4, ((c0 + 0) * 2 + kf) * 3 + kt), 0);
                acc += xv.y * texelFetch(uWeight, ivec2(o4, ((c0 + 1) * 2 + kf) * 3 + kt), 0);
                acc += xv.z * texelFetch(uWeight, ivec2(o4, ((c0 + 2) * 2 + kf) * 3 + kt), 0);
                acc += xv.w * texelFetch(uWeight, ivec2(o4, ((c0 + 3) * 2 + kf) * 3 + kt), 0);
            }
        }
    }
    fragColor = geluExact(acc);
}
`

// RMSNorm along groups of uC4 vec4s inside each row (works for both freq-packed [F*C4, L] and [W4, N]).
const RMS_NORM_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uX;
uniform sampler2D uGamma;
uniform int uC4;
uniform float uEps;
out vec4 fragColor;
void main() {
    int x = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int group = x / uC4;
    int c4 = x - group * uC4;
    int base = group * uC4;
    float sumSq = 0.0;
    for (int i = 0; i < uC4; i++) {
        vec4 v = texelFetch(uX, ivec2(base + i, y), 0);
        sumSq += dot(v, v);
    }
    float invRms = inversesqrt(sumSq / float(uC4 * 4) + uEps);
    vec4 xv = texelFetch(uX, ivec2(x, y), 0);
    vec4 g = texelFetch(uGamma, ivec2(c4, 0), 0);
    fragColor = xv * invRms * g;
}
`

// Grouped linear projection for both freq-packed [F*inC4, L] -> [F*outC4, L] and plain [inC4, N] -> [outC4, N].
// Supports optional bias, GELU, row offset into input, and residual add.
const LINEAR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uX;
uniform sampler2D uW;
uniform sampler2D uBias;
uniform sampler2D uRes;
uniform int uInC4;
uniform int uOutC4;
uniform int uXRowOffset;
uniform int uResRowOffset;
uniform int uHasBias;
uniform int uGelu;
uniform int uHasRes;
out vec4 fragColor;
${GELU_GLSL}
void main() {
    int x = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int group = x / uOutC4;
    int o4 = x - group * uOutC4;
    int xBase = group * uInC4;
    int xRow = y + uXRowOffset;
    vec4 acc = uHasBias != 0 ? texelFetch(uBias, ivec2(o4, 0), 0) : vec4(0.0);
    for (int k4 = 0; k4 < uInC4; k4++) {
        vec4 xv = texelFetch(uX, ivec2(xBase + k4, xRow), 0);
        int k = k4 * 4;
        acc += xv.x * texelFetch(uW, ivec2(o4, k + 0), 0);
        acc += xv.y * texelFetch(uW, ivec2(o4, k + 1), 0);
        acc += xv.z * texelFetch(uW, ivec2(o4, k + 2), 0);
        acc += xv.w * texelFetch(uW, ivec2(o4, k + 3), 0);
    }
    if (uGelu != 0) acc = geluExact(acc);
    if (uHasRes != 0) acc += texelFetch(uRes, ivec2(x, y + uResRowOffset), 0);
    fragColor = acc;
}
`

// Frequency attention across F frequency rows per frame t.
// QKV layout: width = F * (3 * H * 8), height = L; each freq f has Q (0..H*8-1), K (H*8..2*H*8-1), V (2*H*8..3*H*8-1).
// Gates layout: width = F, height = L (gate for head h in component h of vec4).
// Output layout: width = F * (H * 8), height = L.
const FREQ_ATTN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uQkv;
uniform sampler2D uGates;
uniform sampler2D uCos;
uniform sampler2D uSin;
uniform int uF;
uniform int uHeads;
out vec4 fragColor;
void main() {
    int x = int(gl_FragCoord.x);
    int t = int(gl_FragCoord.y);
    int c4 = uHeads * 8;
    int fQ = x / c4;
    int hd4 = x - fQ * c4;
    int h = hd4 / 8;
    int d4 = hd4 - h * 8;
    int qkvStride = 3 * c4;

    vec4 qRot[8];
    int qBase = fQ * qkvStride + h * 8;
    for (int i = 0; i < 8; i++) {
        vec4 qv = texelFetch(uQkv, ivec2(qBase + i, t), 0);
        vec4 cv = texelFetch(uCos, ivec2(i, fQ), 0);
        vec4 sv = texelFetch(uSin, ivec2(i, fQ), 0);
        qRot[i] = qv * cv + vec4(-qv.y, qv.x, -qv.w, qv.z) * sv;
    }

    float maxS = -3.402823e38;
    float sumExp = 0.0;
    vec4 acc = vec4(0.0);
    const float SCALE = 0.17677669529663687;

    for (int fK = 0; fK < 32; fK++) {
        if (fK >= uF) break;
        int kBase = fK * qkvStride + c4 + h * 8;
        float s = 0.0;
        for (int i = 0; i < 8; i++) {
            vec4 kv = texelFetch(uQkv, ivec2(kBase + i, t), 0);
            vec4 cv = texelFetch(uCos, ivec2(i, fK), 0);
            vec4 sv = texelFetch(uSin, ivec2(i, fK), 0);
            vec4 kRot = kv * cv + vec4(-kv.y, kv.x, -kv.w, kv.z) * sv;
            s += dot(qRot[i], kRot);
        }
        s *= SCALE;
        float nextMax = max(maxS, s);
        float oldScale = exp(maxS - nextMax);
        float w = exp(s - nextMax);
        int vX = fK * qkvStride + 2 * c4 + h * 8 + d4;
        vec4 vv = texelFetch(uQkv, ivec2(vX, t), 0);
        acc = acc * oldScale + w * vv;
        sumExp = sumExp * oldScale + w;
        maxS = nextMax;
    }

    vec4 gVec = texelFetch(uGates, ivec2(fQ, t), 0);
    float gVal = h == 0 ? gVec.x : (h == 1 ? gVec.y : (h == 2 ? gVec.z : gVec.w));
    float gate = 1.0 / (1.0 + exp(-gVal));
    fragColor = (acc / sumExp) * gate;
}
`

// Frontend concat (b, c=256, f=4, t) -> (b, t, 1024) fused with linear (1024 -> 256) + bias,
// cropping out [ctx .. ctx + keep) into [64, keep].
const ENC_CONCAT_LINEAR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uBlk2;
uniform sampler2D uW;
uniform sampler2D uBias;
uniform int uCtx;
out vec4 fragColor;
void main() {
    int o4 = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int t = y + uCtx;
    vec4 acc = texelFetch(uBias, ivec2(o4, 0), 0);
    // Blk2 layout: width = 4 * 64 = 256 (f * 64 + c4), height = L.
    // Concat order is (c * 4 + f) for c in 0..255, f in 0..3.
    for (int c4 = 0; c4 < 64; c4++) {
        vec4 f0 = texelFetch(uBlk2, ivec2(0 * 64 + c4, t), 0);
        vec4 f1 = texelFetch(uBlk2, ivec2(1 * 64 + c4, t), 0);
        vec4 f2 = texelFetch(uBlk2, ivec2(2 * 64 + c4, t), 0);
        vec4 f3 = texelFetch(uBlk2, ivec2(3 * 64 + c4, t), 0);
        int cBase = c4 * 4;
        // c = cBase + 0
        int k0 = (cBase + 0) * 4;
        acc += f0.x * texelFetch(uW, ivec2(o4, k0 + 0), 0);
        acc += f1.x * texelFetch(uW, ivec2(o4, k0 + 1), 0);
        acc += f2.x * texelFetch(uW, ivec2(o4, k0 + 2), 0);
        acc += f3.x * texelFetch(uW, ivec2(o4, k0 + 3), 0);
        // c = cBase + 1
        int k1 = (cBase + 1) * 4;
        acc += f0.y * texelFetch(uW, ivec2(o4, k1 + 0), 0);
        acc += f1.y * texelFetch(uW, ivec2(o4, k1 + 1), 0);
        acc += f2.y * texelFetch(uW, ivec2(o4, k1 + 2), 0);
        acc += f3.y * texelFetch(uW, ivec2(o4, k1 + 3), 0);
        // c = cBase + 2
        int k2 = (cBase + 2) * 4;
        acc += f0.z * texelFetch(uW, ivec2(o4, k2 + 0), 0);
        acc += f1.z * texelFetch(uW, ivec2(o4, k2 + 1), 0);
        acc += f2.z * texelFetch(uW, ivec2(o4, k2 + 2), 0);
        acc += f3.z * texelFetch(uW, ivec2(o4, k2 + 3), 0);
        // c = cBase + 3
        int k3 = (cBase + 3) * 4;
        acc += f0.w * texelFetch(uW, ivec2(o4, k3 + 0), 0);
        acc += f1.w * texelFetch(uW, ivec2(o4, k3 + 1), 0);
        acc += f2.w * texelFetch(uW, ivec2(o4, k3 + 2), 0);
        acc += f3.w * texelFetch(uW, ivec2(o4, k3 + 3), 0);
    }
    fragColor = acc;
}
`

// Gather a contiguous slice [uStart .. uStart + height) from a strip-packed RGBA32F buffer [nStrips*64, 1024].
// Supports optional valid masking and optional t0 start_vec/end_vec injection.
const STRIP_GATHER_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uStrip;
uniform sampler2D uStartVec;
uniform sampler2D uEndVec;
uniform int uStart;
uniform int uTotalRows;
uniform int uMaskValid;
uniform int uValidStart;
uniform int uValidEnd;
uniform int uAddStart;
uniform int uAddEnd;
uniform int uFirstPos;
uniform int uLastPos;
out vec4 fragColor;
void main() {
    int c4 = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int g = uStart + y;
    vec4 v = vec4(0.0);
    if (g >= 0 && g < uTotalRows) {
        if (uMaskValid == 0 || (g >= uValidStart && g < uValidEnd)) {
            int strip = g / 1024;
            int row = g - strip * 1024;
            v = texelFetch(uStrip, ivec2(strip * 64 + c4, row), 0);
        }
    }
    if (uAddStart != 0 && g == uFirstPos) v += texelFetch(uStartVec, ivec2(c4, 0), 0);
    if (uAddEnd != 0 && g == uLastPos) v += texelFetch(uEndVec, ivec2(c4, 0), 0);
    fragColor = v;
}
`

// Copies a chunk [uCols4, uChunkRows] into a strip-packed buffer [nStrips*uCols4, 1024].
// The viewport limits each draw to the target rows.
const STRIP_SCATTER_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uChunk;
uniform int uSrcRowOffset;
uniform int uCols4;
uniform int uDestColBase;
uniform int uMaskValid;
uniform int uGlobalRowBase;
uniform int uValidStart;
uniform int uValidEnd;
out vec4 fragColor;
void main() {
    int x = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int c4 = x - uDestColBase;
    int srcRow = y + uSrcRowOffset;
    if (uMaskValid != 0) {
        int g = uGlobalRowBase + srcRow;
        if (g < uValidStart || g >= uValidEnd) {
            fragColor = vec4(0.0);
            return;
        }
    }
    fragColor = texelFetch(uChunk, ivec2(c4, srcRow), 0);
}
`

// Single-pass online-softmax sliding attention over 257 band keys (reach R = 128).
// QKV layout: [192, nIn] (Q: 0..63, K: 64..127, V: 128..191).
// Gates layout: [2, nOut] (head 0..3 in x=0, head 4..7 in x=1).
// RoPE cos/sin layout: [8, 384] for local (uAbsoluteRope == 0) or [8, nIn] for trunk (uAbsoluteRope == 1).
// Output layout: [64, nOut].
const SLIDING_ATTN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uQkv;
uniform sampler2D uGates;
uniform sampler2D uCos;
uniform sampler2D uSin;
uniform int uF0;
uniform int uValidStart;
uniform int uValidEnd;
uniform int uAbsoluteRope;
out vec4 fragColor;
void main() {
    int x = int(gl_FragCoord.x);
    int y = int(gl_FragCoord.y);
    int h = x / 8;
    int d4 = x - h * 8;
    int tile = y / 128;
    int q = y - tile * 128;
    int qRow = (tile + 1) * 128 + q;
    int qRopeRow = uAbsoluteRope != 0 ? qRow : (128 + q);

    vec4 qRot[8];
    int qBase = h * 8;
    for (int i = 0; i < 8; i++) {
        vec4 qv = texelFetch(uQkv, ivec2(qBase + i, qRow), 0);
        vec4 cv = texelFetch(uCos, ivec2(i, qRopeRow), 0);
        vec4 sv = texelFetch(uSin, ivec2(i, qRopeRow), 0);
        qRot[i] = qv * cv + vec4(-qv.y, qv.x, -qv.w, qv.z) * sv;
    }

    int tileKeyBase = tile * 128;
    int gMin = uF0 + tileKeyBase + q;
    int gMax = gMin + 256;
    bool hasAnyValid = max(gMin, uValidStart) <= min(gMax, uValidEnd - 1);

    float maxS = -3.402823e38;
    float sumExp = 0.0;
    vec4 acc = vec4(0.0);
    const float SCALE = 0.17677669529663687;
    int kBase = 64 + h * 8;
    int vX = 128 + h * 8 + d4;

    for (int off = 0; off <= 256; off++) {
        int kk = q + off;
        int kRow = tileKeyBase + kk;
        int gKey = uF0 + kRow;
        if (hasAnyValid && (gKey < uValidStart || gKey >= uValidEnd)) continue;
        int kRopeRow = uAbsoluteRope != 0 ? kRow : kk;
        float s = 0.0;
        for (int i = 0; i < 8; i++) {
            vec4 kv = texelFetch(uQkv, ivec2(kBase + i, kRow), 0);
            vec4 cv = texelFetch(uCos, ivec2(i, kRopeRow), 0);
            vec4 sv = texelFetch(uSin, ivec2(i, kRopeRow), 0);
            vec4 kRot = kv * cv + vec4(-kv.y, kv.x, -kv.w, kv.z) * sv;
            s += dot(qRot[i], kRot);
        }
        s *= SCALE;
        float nextMax = max(maxS, s);
        float oldScale = exp(maxS - nextMax);
        float w = exp(s - nextMax);
        vec4 vv = texelFetch(uQkv, ivec2(vX, kRow), 0);
        acc = acc * oldScale + w * vv;
        sumExp = sumExp * oldScale + w;
        maxS = nextMax;
    }

    vec4 gVec = texelFetch(uGates, ivec2(h / 4, y), 0);
    int rem = h - (h / 4) * 4;
    float gVal = rem == 0 ? gVec.x : (rem == 1 ? gVec.y : (rem == 2 ? gVec.z : gVec.w));
    float gate = 1.0 / (1.0 + exp(-gVal));
    fragColor = (acc / sumExp) * gate;
}
`

// Downsample Conv1d (256 -> 256, k=8, stride=4) on pre-padded input [64, 4*P + 4].
// Weight texture: [512, 256] where texel (k * 64 + o4, ic) holds W[4*o4..4*o4+3, ic, k].
const DOWN_CONV_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uX;
uniform sampler2D uW;
uniform sampler2D uBias;
out vec4 fragColor;
void main() {
    int o4 = int(gl_FragCoord.x);
    int p = int(gl_FragCoord.y);
    vec4 acc = texelFetch(uBias, ivec2(o4, 0), 0);
    for (int k = 0; k < 8; k++) {
        int f = p * 4 + k;
        int wX = k * 64 + o4;
        for (int ic4 = 0; ic4 < 64; ic4++) {
            vec4 xv = texelFetch(uX, ivec2(ic4, f), 0);
            int ic = ic4 * 4;
            acc += xv.x * texelFetch(uW, ivec2(wX, ic + 0), 0);
            acc += xv.y * texelFetch(uW, ivec2(wX, ic + 1), 0);
            acc += xv.z * texelFetch(uW, ivec2(wX, ic + 2), 0);
            acc += xv.w * texelFetch(uW, ivec2(wX, ic + 3), 0);
        }
    }
    fragColor = acc;
}
`

// Upsample ConvTranspose1d (256 -> 256, k=8, stride=4) sliced [6 : 6 + 4*P] + skip.
// Input z: [64, P + 2], skip: [64, 4*P].
// Weight texture: [512, 256] where texel (k * 64 + o4, ic) holds W[ic, 4*o4..4*o4+3, k].
const UP_CONV_T_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uZ;
uniform sampler2D uSkip;
uniform sampler2D uW;
uniform sampler2D uBias;
out vec4 fragColor;
void main() {
    int o4 = int(gl_FragCoord.x);
    int f = int(gl_FragCoord.y);
    int o = f + 6;
    int k0 = o - (o / 4) * 4;
    int p0 = (o - k0) / 4;
    int k1 = k0 + 4;
    int p1 = p0 - 1;
    int wX0 = k0 * 64 + o4;
    int wX1 = k1 * 64 + o4;
    vec4 acc = texelFetch(uBias, ivec2(o4, 0), 0) + texelFetch(uSkip, ivec2(o4, f), 0);
    for (int ic4 = 0; ic4 < 64; ic4++) {
        vec4 z0 = texelFetch(uZ, ivec2(ic4, p0), 0);
        vec4 z1 = texelFetch(uZ, ivec2(ic4, p1), 0);
        int ic = ic4 * 4;
        acc += z0.x * texelFetch(uW, ivec2(wX0, ic + 0), 0);
        acc += z0.y * texelFetch(uW, ivec2(wX0, ic + 1), 0);
        acc += z0.z * texelFetch(uW, ivec2(wX0, ic + 2), 0);
        acc += z0.w * texelFetch(uW, ivec2(wX0, ic + 3), 0);
        acc += z1.x * texelFetch(uW, ivec2(wX1, ic + 0), 0);
        acc += z1.y * texelFetch(uW, ivec2(wX1, ic + 1), 0);
        acc += z1.z * texelFetch(uW, ivec2(wX1, ic + 2), 0);
        acc += z1.w * texelFetch(uW, ivec2(wX1, ic + 3), 0);
    }
    fragColor = acc;
}
`

// Final l7 beat/bar sum head: out_norm(y) @ W_bb + b_bb -> vec4(bb0 + bb1, bb1, 0, 0).
const BEAT_BAR_HEAD_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uX;
uniform sampler2D uW;
uniform sampler2D uBias;
out vec4 fragColor;
void main() {
    int y = int(gl_FragCoord.y);
    vec4 acc = texelFetch(uBias, ivec2(0, 0), 0);
    for (int k4 = 0; k4 < 64; k4++) {
        vec4 xv = texelFetch(uX, ivec2(k4, y), 0);
        int k = k4 * 4;
        acc += xv.x * texelFetch(uW, ivec2(0, k + 0), 0);
        acc += xv.y * texelFetch(uW, ivec2(0, k + 1), 0);
        acc += xv.z * texelFetch(uW, ivec2(0, k + 2), 0);
        acc += xv.w * texelFetch(uW, ivec2(0, k + 3), 0);
    }
    fragColor = vec4(acc.x + acc.y, acc.y, 0.0, 0.0);
}
`

// Pack a [inDim, outDim] matrix into RGBA32F buffer of size [ceil(outDim/4), inDim].
function packMatMulWeight(
    data: Float32Array,
    inDim: number,
    outDim: number,
): {
    width: number
    height: number
    packed: Float32Array
} {
    const out4 = Math.ceil(outDim / 4)
    const packed = new Float32Array(inDim * out4 * 4)
    for (let r = 0; r < inDim; r++) {
        const srcBase = r * outDim
        const dstBase = r * out4 * 4
        for (let c = 0; c < outDim; c++) {
            packed[dstBase + c] = data[srcBase + c] ?? 0
        }
    }
    return { width: out4, height: inDim, packed }
}

function packVector(data: Float32Array): { width: number; packed: Float32Array } {
    const width = Math.max(1, Math.ceil(data.length / 4))
    const packed = new Float32Array(width * 4)
    packed.set(data)
    return { width, packed }
}

function packStemConvWeight(data: Float32Array): {
    width: number
    height: number
    packed: Float32Array
} {
    // Source: [32 outC, 1 inC, 4 kf, 3 kt]
    // Target: width = 8 (outC4), height = 12 (kf * 3 + kt)
    const width = 8
    const height = 12
    const packed = new Float32Array(height * width * 4)
    for (let oc = 0; oc < 32; oc++) {
        for (let kf = 0; kf < 4; kf++) {
            for (let kt = 0; kt < 3; kt++) {
                const srcIdx = ((oc * 1 + 0) * 4 + kf) * 3 + kt
                const row = kf * 3 + kt
                packed[row * 32 + oc] = data[srcIdx] ?? 0
            }
        }
    }
    return { width, height, packed }
}

function packBlockConvWeight(
    data: Float32Array,
    outC: number,
    inC: number,
): { width: number; height: number; packed: Float32Array } {
    // Source: [outC, inC, 2 kf, 3 kt]
    // Target: width = outC / 4, height = inC * 6, row = (ic * 2 + kf) * 3 + kt
    const width = outC / 4
    const height = inC * 6
    const packed = new Float32Array(height * outC)
    for (let oc = 0; oc < outC; oc++) {
        for (let ic = 0; ic < inC; ic++) {
            for (let kf = 0; kf < 2; kf++) {
                for (let kt = 0; kt < 3; kt++) {
                    const srcIdx = ((oc * inC + ic) * 2 + kf) * 3 + kt
                    const row = (ic * 2 + kf) * 3 + kt
                    packed[row * outC + oc] = data[srcIdx] ?? 0
                }
            }
        }
    }
    return { width, height, packed }
}

function packDownWeight(data: Float32Array): Float32Array {
    // Source: [256 outC, 256 inC, 8 k]
    // Target: width = 512 (k * 64 + o4), height = 256 (inC)
    const packed = new Float32Array(256 * 512 * 4)
    for (let oc = 0; oc < 256; oc++) {
        const o4 = oc >> 2
        const lane = oc & 3
        for (let ic = 0; ic < 256; ic++) {
            for (let k = 0; k < 8; k++) {
                const src = (oc * 256 + ic) * 8 + k
                const dst = (ic * 512 + k * 64 + o4) * 4 + lane
                packed[dst] = data[src] ?? 0
            }
        }
    }
    return packed
}

function packUpWeight(data: Float32Array): Float32Array {
    // Source: [256 inC, 256 outC, 8 k]
    // Target: width = 512 (k * 64 + o4), height = 256 (inC)
    const packed = new Float32Array(256 * 512 * 4)
    for (let ic = 0; ic < 256; ic++) {
        for (let oc = 0; oc < 256; oc++) {
            const o4 = oc >> 2
            const lane = oc & 3
            for (let k = 0; k < 8; k++) {
                const src = (ic * 256 + oc) * 8 + k
                const dst = (ic * 512 + k * 64 + o4) * 4 + lane
                packed[dst] = data[src] ?? 0
            }
        }
    }
    return packed
}

type GpuTex = {
    readonly tex: WebGLTexture
    readonly width: number
    readonly height: number
}

type ProgramBundle = {
    readonly program: WebGLProgram
    readonly uniforms: Map<string, WebGLUniformLocation | null>
}

export class WebGL2InferenceEngine {
    private readonly canvas: OffscreenCanvas
    private readonly gl: WebGL2RenderingContext
    private readonly vao: WebGLVertexArrayObject
    private readonly fbo: WebGLFramebuffer
    private readonly programs = new Map<string, ProgramBundle>()
    private readonly ownedTextures = new Set<WebGLTexture>()
    private contextLost = false
    private disposed = false

    private readonly onContextLost = (event: Event) => {
        event.preventDefault()
        this.contextLost = true
    }

    private constructor(canvas: OffscreenCanvas, gl: WebGL2RenderingContext) {
        this.canvas = canvas
        this.gl = gl
        this.canvas.addEventListener('webglcontextlost', this.onContextLost)
        this.vao = gl.createVertexArray()
        this.fbo = gl.createFramebuffer()
        gl.bindVertexArray(this.vao)
        gl.disable(gl.BLEND)
        gl.disable(gl.DEPTH_TEST)
        gl.disable(gl.CULL_FACE)
        gl.disable(gl.DITHER)
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1)

        this.verifyUnclampedFloatProbe()
        this.compileAllPrograms()
    }

    static create(): WebGL2InferenceEngine {
        if (typeof OffscreenCanvas !== 'function') {
            throw new WebGL2FallbackError('OffscreenCanvas is unavailable in this environment.')
        }
        const canvas = new OffscreenCanvas(1, 1)
        const gl = canvas.getContext('webgl2', {
            antialias: false,
            depth: false,
            stencil: false,
            alpha: false,
            preserveDrawingBuffer: false,
            powerPreference: 'high-performance',
        })
        if (!gl) {
            throw new WebGL2FallbackError('WebGL 2 context creation failed.')
        }
        const ext = gl.getExtension('EXT_color_buffer_float')
        if (!ext) {
            throw new WebGL2FallbackError('EXT_color_buffer_float is unavailable.')
        }
        const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
        if (!Number.isFinite(maxTex) || maxTex < MAX_WEBGL2_TEXTURE_SIZE) {
            throw new WebGL2FallbackError(
                `WebGL 2 MAX_TEXTURE_SIZE (${maxTex}) is below ${MAX_WEBGL2_TEXTURE_SIZE}.`,
            )
        }
        try {
            return new WebGL2InferenceEngine(canvas, gl)
        } catch (error) {
            gl.getExtension('WEBGL_lose_context')?.loseContext()
            throw error
        }
    }

    private checkContext(): void {
        if (this.disposed || this.contextLost || this.gl.isContextLost()) {
            throw new WebGL2FallbackError('WebGL 2 context was lost during inference.')
        }
    }

    private compileShader(type: number, source: string): WebGLShader {
        const shader = this.gl.createShader(type)
        if (!shader) throw new WebGL2FallbackError('Failed to allocate WebGL 2 shader.')
        this.gl.shaderSource(shader, source)
        this.gl.compileShader(shader)
        if (!this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS)) {
            const log = this.gl.getShaderInfoLog(shader) ?? 'unknown error'
            this.gl.deleteShader(shader)
            throw new WebGL2FallbackError(`WebGL 2 shader compilation failed: ${log}`)
        }
        return shader
    }

    private compileProgram(name: string, fragSource: string): ProgramBundle {
        const vs = this.compileShader(this.gl.VERTEX_SHADER, VERTEX_SHADER)
        const fs = this.compileShader(this.gl.FRAGMENT_SHADER, fragSource)
        const program = this.gl.createProgram()
        this.gl.attachShader(program, vs)
        this.gl.attachShader(program, fs)
        this.gl.linkProgram(program)
        this.gl.deleteShader(vs)
        this.gl.deleteShader(fs)
        if (!this.gl.getProgramParameter(program, this.gl.LINK_STATUS)) {
            const log = this.gl.getProgramInfoLog(program) ?? 'unknown error'
            this.gl.deleteProgram(program)
            throw new WebGL2FallbackError(`WebGL 2 program link failed (${name}): ${log}`)
        }
        const bundle: ProgramBundle = { program, uniforms: new Map() }
        this.programs.set(name, bundle)
        return bundle
    }

    private compileAllPrograms(): void {
        this.compileProgram('stemConv', STEM_CONV_FRAG)
        this.compileProgram('blockConv', BLOCK_CONV_FRAG)
        this.compileProgram('rmsNorm', RMS_NORM_FRAG)
        this.compileProgram('linear', LINEAR_FRAG)
        this.compileProgram('freqAttn', FREQ_ATTN_FRAG)
        this.compileProgram('encConcatLinear', ENC_CONCAT_LINEAR_FRAG)
        this.compileProgram('stripGather', STRIP_GATHER_FRAG)
        this.compileProgram('stripScatter', STRIP_SCATTER_FRAG)
        this.compileProgram('slidingAttn', SLIDING_ATTN_FRAG)
        this.compileProgram('downConv', DOWN_CONV_FRAG)
        this.compileProgram('upConvT', UP_CONV_T_FRAG)
        this.compileProgram('beatBarHead', BEAT_BAR_HEAD_FRAG)
    }

    private verifyUnclampedFloatProbe(): void {
        const probeProg = this.compileProgram('probe', PROBE_FRAG)
        const tex = this.createTexture(1, 1, null)
        try {
            this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo)
            this.gl.framebufferTexture2D(
                this.gl.FRAMEBUFFER,
                this.gl.COLOR_ATTACHMENT0,
                this.gl.TEXTURE_2D,
                tex.tex,
                0,
            )
            const status = this.gl.checkFramebufferStatus(this.gl.FRAMEBUFFER)
            if (status !== this.gl.FRAMEBUFFER_COMPLETE) {
                throw new WebGL2FallbackError(
                    `RGBA32F probe framebuffer incomplete (status ${status}).`,
                )
            }
            this.gl.viewport(0, 0, 1, 1)
            this.gl.useProgram(probeProg.program)
            this.gl.drawArrays(this.gl.TRIANGLES, 0, 3)
            const pixels = new Float32Array(4)
            this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.FLOAT, pixels)
            const expected = [-3.25, 42.5, 0.125, 1024.0]
            for (let i = 0; i < 4; i++) {
                const diff = Math.abs((pixels[i] ?? NaN) - (expected[i] ?? 0))
                if (!Number.isFinite(diff) || diff > 1e-4) {
                    throw new WebGL2FallbackError(
                        `RGBA32F unclamped float probe failed at lane ${i}: got ${pixels[i] ?? NaN}.`,
                    )
                }
            }
            this.checkGlError('float probe')
        } finally {
            this.deleteTexture(tex)
            this.gl.deleteProgram(probeProg.program)
            this.programs.delete('probe')
        }
    }

    private checkGlError(stage: string): void {
        const err = this.gl.getError()
        if (err !== this.gl.NO_ERROR) {
            throw new WebGL2FallbackError(`WebGL 2 error 0x${err.toString(16)} during ${stage}.`)
        }
    }

    private createTexture(width: number, height: number, data: Float32Array | null): GpuTex {
        if (
            !Number.isInteger(width) ||
            !Number.isInteger(height) ||
            width <= 0 ||
            height <= 0 ||
            width > MAX_WEBGL2_TEXTURE_SIZE ||
            height > MAX_WEBGL2_TEXTURE_SIZE
        ) {
            throw new RangeError(
                `WebGL 2 texture dimensions ${width}x${height} violate 1..${MAX_WEBGL2_TEXTURE_SIZE} limit.`,
            )
        }
        this.checkContext()
        const tex = this.gl.createTexture()
        this.ownedTextures.add(tex)
        this.gl.bindTexture(this.gl.TEXTURE_2D, tex)
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.NEAREST)
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.NEAREST)
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE)
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE)
        this.gl.texImage2D(
            this.gl.TEXTURE_2D,
            0,
            this.gl.RGBA32F,
            width,
            height,
            0,
            this.gl.RGBA,
            this.gl.FLOAT,
            data,
        )
        if (width * height >= 4096) {
            this.checkGlError(`texture allocation (${width}x${height})`)
        }
        return { tex, width, height }
    }

    private deleteTexture(gpuTex: GpuTex | null | undefined): void {
        if (!gpuTex) return
        if (this.ownedTextures.delete(gpuTex.tex)) {
            this.gl.deleteTexture(gpuTex.tex)
        }
    }

    private useProgram(name: string): ProgramBundle {
        const bundle = this.programs.get(name)
        if (!bundle) throw new WebGL2FallbackError(`Missing WebGL 2 program ${name}.`)
        this.gl.useProgram(bundle.program)
        return bundle
    }

    private uniformLoc(bundle: ProgramBundle, name: string): WebGLUniformLocation | null {
        if (!bundle.uniforms.has(name)) {
            bundle.uniforms.set(name, this.gl.getUniformLocation(bundle.program, name))
        }
        return bundle.uniforms.get(name) ?? null
    }

    private bindTex(bundle: ProgramBundle, name: string, unit: number, tex: GpuTex): void {
        this.gl.activeTexture(this.gl.TEXTURE0 + unit)
        this.gl.bindTexture(this.gl.TEXTURE_2D, tex.tex)
        this.gl.uniform1i(this.uniformLoc(bundle, name), unit)
    }

    private setInt(bundle: ProgramBundle, name: string, value: number): void {
        this.gl.uniform1i(this.uniformLoc(bundle, name), value)
    }

    private setFloat(bundle: ProgramBundle, name: string, value: number): void {
        this.gl.uniform1f(this.uniformLoc(bundle, name), value)
    }

    private renderFull(target: GpuTex): void {
        this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo)
        this.gl.framebufferTexture2D(
            this.gl.FRAMEBUFFER,
            this.gl.COLOR_ATTACHMENT0,
            this.gl.TEXTURE_2D,
            target.tex,
            0,
        )
        this.gl.viewport(0, 0, target.width, target.height)
        this.gl.drawArrays(this.gl.TRIANGLES, 0, 3)
    }

    private scatterChunkToStrip(
        chunk: GpuTex,
        stripTex: GpuTex,
        destStartRow: number,
        rowCount: number,
        cols4: number,
        maskValid: boolean,
        validStart: number,
        validEnd: number,
    ): void {
        const prog = this.useProgram('stripScatter')
        this.bindTex(prog, 'uChunk', 0, chunk)
        this.setInt(prog, 'uCols4', cols4)
        this.setInt(prog, 'uMaskValid', maskValid ? 1 : 0)
        this.setInt(prog, 'uGlobalRowBase', destStartRow)
        this.setInt(prog, 'uValidStart', validStart)
        this.setInt(prog, 'uValidEnd', validEnd)

        this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo)
        this.gl.framebufferTexture2D(
            this.gl.FRAMEBUFFER,
            this.gl.COLOR_ATTACHMENT0,
            this.gl.TEXTURE_2D,
            stripTex.tex,
            0,
        )

        let written = 0
        while (written < rowCount) {
            const globalRow = destStartRow + written
            const strip = Math.floor(globalRow / STRIP_HEIGHT)
            const y0 = globalRow - strip * STRIP_HEIGHT
            const h = Math.min(rowCount - written, STRIP_HEIGHT - y0)
            const x0 = strip * cols4
            this.setInt(prog, 'uDestColBase', x0)
            this.setInt(prog, 'uSrcRowOffset', written - y0)
            this.gl.viewport(x0, y0, cols4, h)
            this.gl.drawArrays(this.gl.TRIANGLES, 0, 3)
            written += h
        }
    }

    private gatherStripToChunk(
        stripTex: GpuTex,
        dstChunk: GpuTex,
        startRow: number,
        totalRows: number,
        maskValid: boolean,
        validStart: number,
        validEnd: number,
        startVecTex?: GpuTex,
        endVecTex?: GpuTex,
        addStart = false,
        addEnd = false,
        firstPos = 0,
        lastPos = 0,
    ): void {
        const prog = this.useProgram('stripGather')
        this.bindTex(prog, 'uStrip', 0, stripTex)
        this.bindTex(prog, 'uStartVec', 1, startVecTex ?? stripTex)
        this.bindTex(prog, 'uEndVec', 2, endVecTex ?? stripTex)
        this.setInt(prog, 'uStart', startRow)
        this.setInt(prog, 'uTotalRows', totalRows)
        this.setInt(prog, 'uMaskValid', maskValid ? 1 : 0)
        this.setInt(prog, 'uValidStart', validStart)
        this.setInt(prog, 'uValidEnd', validEnd)
        this.setInt(prog, 'uAddStart', addStart ? 1 : 0)
        this.setInt(prog, 'uAddEnd', addEnd ? 1 : 0)
        this.setInt(prog, 'uFirstPos', firstPos)
        this.setInt(prog, 'uLastPos', lastPos)
        this.renderFull(dstChunk)
    }

    private runRmsNorm(x: GpuTex, gamma: GpuTex, out: GpuTex, c4: number): void {
        const prog = this.useProgram('rmsNorm')
        this.bindTex(prog, 'uX', 0, x)
        this.bindTex(prog, 'uGamma', 1, gamma)
        this.setInt(prog, 'uC4', c4)
        this.setFloat(prog, 'uEps', RMS_EPS)
        this.renderFull(out)
    }

    private runLinear(
        x: GpuTex,
        w: GpuTex,
        out: GpuTex,
        inC4: number,
        outC4: number,
        opts?: {
            readonly bias?: GpuTex
            readonly res?: GpuTex
            readonly xRowOffset?: number
            readonly resRowOffset?: number
            readonly gelu?: boolean
        },
    ): void {
        const prog = this.useProgram('linear')
        this.bindTex(prog, 'uX', 0, x)
        this.bindTex(prog, 'uW', 1, w)
        this.bindTex(prog, 'uBias', 2, opts?.bias ?? x)
        this.bindTex(prog, 'uRes', 3, opts?.res ?? x)
        this.setInt(prog, 'uInC4', inC4)
        this.setInt(prog, 'uOutC4', outC4)
        this.setInt(prog, 'uXRowOffset', opts?.xRowOffset ?? 0)
        this.setInt(prog, 'uResRowOffset', opts?.resRowOffset ?? 0)
        this.setInt(prog, 'uHasBias', opts?.bias ? 1 : 0)
        this.setInt(prog, 'uGelu', opts?.gelu ? 1 : 0)
        this.setInt(prog, 'uHasRes', opts?.res ? 1 : 0)
        this.renderFull(out)
    }

    // A synchronous read while inference is still running can stall the compositor,
    // even in a worker. Let the browser draw frames while the GPU finishes the window.
    private async waitForReadback(): Promise<void> {
        const gl = this.gl
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
        if (!fence) return
        try {
            gl.flush()
            // If the driver never signals the fence, readPixels still synchronizes.
            const deadline = performance.now() + 500
            while (
                gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED &&
                performance.now() < deadline
            ) {
                await timeout(4)
                this.checkContext()
            }
        } finally {
            gl.deleteSync(fence)
        }
    }

    private readStripTexture(stripTex: GpuTex): Float32Array {
        const pixels = new Float32Array(stripTex.width * stripTex.height * 4)
        this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo)
        this.gl.framebufferTexture2D(
            this.gl.FRAMEBUFFER,
            this.gl.COLOR_ATTACHMENT0,
            this.gl.TEXTURE_2D,
            stripTex.tex,
            0,
        )
        this.gl.readPixels(
            0,
            0,
            stripTex.width,
            stripTex.height,
            this.gl.RGBA,
            this.gl.FLOAT,
            pixels,
        )
        return pixels
    }

    private runEncStage(
        melWindow: Float32Array,
        t: number,
        tp: number,
        cfg: ModelConfig,
        weights: EncWeights,
        destStrip: GpuTex,
        onStep: () => void,
    ): void {
        // Precompute BN1d scale/shift in float32.
        const bnScale = new Float32Array(128)
        const bnShift = new Float32Array(128)
        for (let i = 0; i < 128; i++) {
            const sc =
                (weights.bn1dWeight[i] ?? 1) / Math.sqrt((weights.bn1dVar[i] ?? 1) + BN1D_EPS)
            bnScale[i] = sc
            bnShift[i] = (weights.bn1dBias[i] ?? 0) - (weights.bn1dMean[i] ?? 0) * sc
        }
        const bnScaleTex = this.createTexture(32, 1, bnScale)
        const bnShiftTex = this.createTexture(32, 1, bnShift)
        const stemW = packStemConvWeight(weights.stemConvWeight)
        const stemWTex = this.createTexture(stemW.width, stemW.height, stemW.packed)
        const stemBiasTex = this.createTexture(8, 1, weights.stemConvBias)

        const linW = packMatMulWeight(weights.linearWeight, 1024, 256)
        const linWTex = this.createTexture(linW.width, linW.height, linW.packed)
        const linBiasTex = this.createTexture(64, 1, weights.linearBias)

        // Upload block weights once for all chunks in this window.
        type UploadedEncBlock = {
            readonly meta: EncBlockWeights
            readonly attnGamma: GpuTex
            readonly qkvW: GpuTex
            readonly cos: GpuTex
            readonly sin: GpuTex
            readonly gateW: GpuTex
            readonly gateBias: GpuTex
            readonly outW: GpuTex
            readonly ffGamma: GpuTex
            readonly ff1W: GpuTex
            readonly ff1Bias: GpuTex
            readonly ff2W: GpuTex
            readonly ff2Bias: GpuTex
            readonly convW: GpuTex
            readonly convBias: GpuTex
        }
        const uploadedBlocks: UploadedEncBlock[] = weights.blocks.map((b) => {
            const qkv = packMatMulWeight(b.qkvWeight, b.dim, b.dim * 3)
            const gate = packMatMulWeight(b.gateWeight, b.dim, b.heads)
            const out = packMatMulWeight(b.outWeight, b.dim, b.dim)
            const ff1 = packMatMulWeight(b.ff1Weight, b.dim, b.dim * 4)
            const ff2 = packMatMulWeight(b.ff2Weight, b.dim * 4, b.dim)
            const conv = packBlockConvWeight(b.convWeight, b.dim * 2, b.dim)
            const gb = packVector(b.gateBias)
            return {
                meta: b,
                attnGamma: this.createTexture(b.dim / 4, 1, b.attnGamma),
                qkvW: this.createTexture(qkv.width, qkv.height, qkv.packed),
                cos: this.createTexture(HEAD_DIM4, b.freq, b.cos),
                sin: this.createTexture(HEAD_DIM4, b.freq, b.sin),
                gateW: this.createTexture(gate.width, gate.height, gate.packed),
                gateBias: this.createTexture(gb.width, 1, gb.packed),
                outW: this.createTexture(out.width, out.height, out.packed),
                ffGamma: this.createTexture(b.dim / 4, 1, b.ffGamma),
                ff1W: this.createTexture(ff1.width, ff1.height, ff1.packed),
                ff1Bias: this.createTexture(b.dim, 1, b.ff1Bias),
                ff2W: this.createTexture(ff2.width, ff2.height, ff2.packed),
                ff2Bias: this.createTexture(b.dim / 4, 1, b.ff2Bias),
                convW: this.createTexture(conv.width, conv.height, conv.packed),
                convBias: this.createTexture((b.dim * 2) / 4, 1, b.convBias),
            }
        })

        // Clear padding frames [t .. tp) in destStrip so maskFrames matches exactly.
        const zeroEnc = this.createTexture(
            W4,
            Math.min(256, tp),
            new Float32Array(Math.min(256, tp) * MODEL_WIDTH),
        )
        for (let r = t; r < tp; r += 256) {
            const count = Math.min(256, tp - r)
            this.scatterChunkToStrip(zeroEnc, destStrip, r, count, W4, false, 0, t)
        }
        this.deleteTexture(zeroEnc)

        try {
            const ctx = cfg.encCtx
            const stretch = cfg.encStretch
            for (let s = 0; s < t; s += stretch) {
                const e = Math.min(t, s + stretch)
                const keep = e - s
                const l = keep + 2 * ctx
                const s0 = s - ctx

                const melChunk = new Float32Array(l * MELS)
                const a = Math.max(0, s0)
                const b = Math.min(t, e + ctx)
                melChunk.set(melWindow.subarray(a * MELS, b * MELS), (a - s0) * MELS)
                const melTex = this.createTexture(32, l, melChunk)

                const h0 = this.createTexture(256, l, null)
                const h1 = this.createTexture(256, l, null)
                const normTex = this.createTexture(256, l, null)
                const qkvTex = this.createTexture(768, l, null)
                const attnTex = this.createTexture(256, l, null)
                const ffHidden = this.createTexture(1024, l, null)
                const encOut = this.createTexture(W4, keep, null)

                try {
                    // Stem
                    const stemProg = this.useProgram('stemConv')
                    this.bindTex(stemProg, 'uMel', 0, melTex)
                    this.bindTex(stemProg, 'uBnScale', 1, bnScaleTex)
                    this.bindTex(stemProg, 'uBnShift', 2, bnShiftTex)
                    this.bindTex(stemProg, 'uWeight', 3, stemWTex)
                    this.bindTex(stemProg, 'uBias', 4, stemBiasTex)
                    this.setInt(stemProg, 'uL', l)
                    this.setInt(stemProg, 'uS0', s0)
                    this.setInt(stemProg, 'uLead', 0)
                    this.setInt(stemProg, 'uEnd', t)
                    this.renderFull(h0)

                    let cur = h0
                    let nxt = h1
                    for (const blk of uploadedBlocks) {
                        const c4 = blk.meta.dim / 4
                        const gatesTex = this.createTexture(blk.meta.freq, l, null)
                        try {
                            // FreqAttn
                            this.runRmsNorm(cur, blk.attnGamma, normTex, c4)
                            this.runLinear(normTex, blk.qkvW, qkvTex, c4, c4 * 3)
                            this.runLinear(normTex, blk.gateW, gatesTex, c4, 1, {
                                bias: blk.gateBias,
                            })
                            const faProg = this.useProgram('freqAttn')
                            this.bindTex(faProg, 'uQkv', 0, qkvTex)
                            this.bindTex(faProg, 'uGates', 1, gatesTex)
                            this.bindTex(faProg, 'uCos', 2, blk.cos)
                            this.bindTex(faProg, 'uSin', 3, blk.sin)
                            this.setInt(faProg, 'uF', blk.meta.freq)
                            this.setInt(faProg, 'uHeads', blk.meta.heads)
                            this.renderFull(attnTex)
                            this.runLinear(attnTex, blk.outW, nxt, c4, c4, { res: cur })
                            ;[cur, nxt] = [nxt, cur]

                            // FreqFFN
                            this.runRmsNorm(cur, blk.ffGamma, normTex, c4)
                            this.runLinear(normTex, blk.ff1W, ffHidden, c4, c4 * 4, {
                                bias: blk.ff1Bias,
                                gelu: true,
                            })
                            this.runLinear(ffHidden, blk.ff2W, nxt, c4 * 4, c4, {
                                bias: blk.ff2Bias,
                                res: cur,
                            })
                            ;[cur, nxt] = [nxt, cur]

                            // Block Conv2d + GELU
                            const convProg = this.useProgram('blockConv')
                            this.bindTex(convProg, 'uIn', 0, cur)
                            this.bindTex(convProg, 'uWeight', 1, blk.convW)
                            this.bindTex(convProg, 'uBias', 2, blk.convBias)
                            this.setInt(convProg, 'uInC4', c4)
                            this.setInt(convProg, 'uOutC4', c4 * 2)
                            this.setInt(convProg, 'uL', l)
                            this.setInt(convProg, 'uS0', s0)
                            this.setInt(convProg, 'uLead', 0)
                            this.setInt(convProg, 'uEnd', t)
                            this.renderFull(nxt)
                            ;[cur, nxt] = [nxt, cur]
                        } finally {
                            this.deleteTexture(gatesTex)
                        }
                    }

                    // Concat (c, f) + linear(1024 -> 256) + crop [ctx .. ctx + keep)
                    const clProg = this.useProgram('encConcatLinear')
                    this.bindTex(clProg, 'uBlk2', 0, cur)
                    this.bindTex(clProg, 'uW', 1, linWTex)
                    this.bindTex(clProg, 'uBias', 2, linBiasTex)
                    this.setInt(clProg, 'uCtx', ctx)
                    this.renderFull(encOut)

                    this.scatterChunkToStrip(encOut, destStrip, s, keep, W4, true, 0, t)
                } finally {
                    this.deleteTexture(melTex)
                    this.deleteTexture(h0)
                    this.deleteTexture(h1)
                    this.deleteTexture(normTex)
                    this.deleteTexture(qkvTex)
                    this.deleteTexture(attnTex)
                    this.deleteTexture(ffHidden)
                    this.deleteTexture(encOut)
                }
                onStep()
            }
        } finally {
            this.deleteTexture(bnScaleTex)
            this.deleteTexture(bnShiftTex)
            this.deleteTexture(stemWTex)
            this.deleteTexture(stemBiasTex)
            this.deleteTexture(linWTex)
            this.deleteTexture(linBiasTex)
            for (const blk of uploadedBlocks) {
                this.deleteTexture(blk.attnGamma)
                this.deleteTexture(blk.qkvW)
                this.deleteTexture(blk.cos)
                this.deleteTexture(blk.sin)
                this.deleteTexture(blk.gateW)
                this.deleteTexture(blk.gateBias)
                this.deleteTexture(blk.outW)
                this.deleteTexture(blk.ffGamma)
                this.deleteTexture(blk.ff1W)
                this.deleteTexture(blk.ff1Bias)
                this.deleteTexture(blk.ff2W)
                this.deleteTexture(blk.ff2Bias)
                this.deleteTexture(blk.convW)
                this.deleteTexture(blk.convBias)
            }
        }
    }

    private runSlidingStage(
        weights: SlidingLayerWeights,
        srcStrip: GpuTex,
        dstStrip: GpuTex | null,
        totalRows: number,
        reach: number,
        tilesPerChunk: number,
        validStart: number,
        validEnd: number,
        opts: {
            readonly isTrunk: boolean
            readonly maskInput: boolean
            readonly maskOutput: boolean
            readonly addStart?: boolean
            readonly addEnd?: boolean
            readonly firstPos?: number
            readonly lastPos?: number
            readonly beatBarStrip?: GpuTex
            readonly tempoStrip?: GpuTex
        },
        onStep: () => void,
    ): void {
        const attnGamma = this.createTexture(W4, 1, weights.attnGamma)
        const qkvP = packMatMulWeight(weights.qkvWeight, MODEL_WIDTH, MODEL_WIDTH * 3)
        const qkvW = this.createTexture(qkvP.width, qkvP.height, qkvP.packed)
        const gateP = packMatMulWeight(weights.gateWeight, MODEL_WIDTH, NUM_HEADS)
        const gateW = this.createTexture(gateP.width, gateP.height, gateP.packed)
        const gateB = packVector(weights.gateBias)
        const gateBias = this.createTexture(gateB.width, 1, gateB.packed)
        const outP = packMatMulWeight(weights.outWeight, MODEL_WIDTH, MODEL_WIDTH)
        const outW = this.createTexture(outP.width, outP.height, outP.packed)
        const ffGamma = this.createTexture(W4, 1, weights.ffGamma)
        const ff1P = packMatMulWeight(weights.ff1Weight, MODEL_WIDTH, MODEL_WIDTH * 4)
        const ff1W = this.createTexture(ff1P.width, ff1P.height, ff1P.packed)
        const ff1Bias = this.createTexture(MODEL_WIDTH, 1, weights.ff1Bias)
        const ff2P = packMatMulWeight(weights.ff2Weight, MODEL_WIDTH * 4, MODEL_WIDTH)
        const ff2W = this.createTexture(ff2P.width, ff2P.height, ff2P.packed)
        const ff2Bias = this.createTexture(W4, 1, weights.ff2Bias)

        const startVecTex = weights.startVec
            ? this.createTexture(W4, 1, weights.startVec)
            : undefined
        const endVecTex = weights.endVec ? this.createTexture(W4, 1, weights.endVec) : undefined
        const outNormGamma = weights.outNormGamma
            ? this.createTexture(W4, 1, weights.outNormGamma)
            : undefined
        const beatBarP = weights.beatBarWeight
            ? packMatMulWeight(weights.beatBarWeight, MODEL_WIDTH, 2)
            : undefined
        const beatBarW = beatBarP
            ? this.createTexture(beatBarP.width, beatBarP.height, beatBarP.packed)
            : undefined
        const beatBarB = weights.beatBarBias ? packVector(weights.beatBarBias) : undefined
        const beatBarBias = beatBarB
            ? this.createTexture(beatBarB.width, 1, beatBarB.packed)
            : undefined

        const trunkNormGamma = weights.trunkNormGamma
            ? this.createTexture(W4, 1, weights.trunkNormGamma)
            : undefined
        const tempoP = weights.tempoWeight
            ? packMatMulWeight(weights.tempoWeight, MODEL_WIDTH, TEMPO_CLASSES)
            : undefined
        const tempoW = tempoP
            ? this.createTexture(tempoP.width, tempoP.height, tempoP.packed)
            : undefined
        const tempoBias = weights.tempoBias
            ? this.createTexture(TEMPO_CLASSES / 4, 1, weights.tempoBias)
            : undefined

        let localCosTex: GpuTex | undefined
        let localSinTex: GpuTex | undefined
        if (!opts.isTrunk && weights.ropeAngles) {
            const count = 3 * reach * HEAD_DIM
            const cosData = new Float32Array(count)
            const sinData = new Float32Array(count)
            for (let i = 0; i < count; i++) {
                const a = weights.ropeAngles[i] ?? 0
                cosData[i] = Math.cos(a)
                sinData[i] = Math.sin(a)
            }
            localCosTex = this.createTexture(HEAD_DIM4, 3 * reach, cosData)
            localSinTex = this.createTexture(HEAD_DIM4, 3 * reach, sinData)
        }

        try {
            const numTiles = Math.ceil(totalRows / reach)
            for (let t0 = 0; t0 < numTiles; t0 += tilesPerChunk) {
                const t1 = Math.min(numTiles, t0 + tilesPerChunk)
                const f0 = (t0 - 1) * reach
                const nIn = (t1 - t0 + 2) * reach
                const nOut = (t1 - t0) * reach
                const keepRows = Math.min(totalRows, t1 * reach) - t0 * reach

                let cosTex = localCosTex
                let sinTex = localSinTex
                let ownedChunkRope = false
                if (opts.isTrunk && weights.ropeFreqs) {
                    const cosData = new Float32Array(nIn * HEAD_DIM)
                    const sinData = new Float32Array(nIn * HEAD_DIM)
                    for (let rIdx = 0; rIdx < nIn; rIdx++) {
                        const pos = f0 + rIdx
                        const base = rIdx * HEAD_DIM
                        for (let f = 0; f < 16; f++) {
                            const angle = pos * (weights.ropeFreqs[f] ?? 0)
                            const c = Math.cos(angle)
                            const s = Math.sin(angle)
                            cosData[base + 2 * f] = c
                            cosData[base + 2 * f + 1] = c
                            sinData[base + 2 * f] = s
                            sinData[base + 2 * f + 1] = s
                        }
                    }
                    cosTex = this.createTexture(HEAD_DIM4, nIn, cosData)
                    sinTex = this.createTexture(HEAD_DIM4, nIn, sinData)
                    ownedChunkRope = true
                }
                if (!cosTex || !sinTex) {
                    throw new WebGL2FallbackError('Missing rotary tables for sliding layer.')
                }

                const xIn = this.createTexture(W4, nIn, null)
                const xNorm = this.createTexture(W4, nIn, null)
                const qkv = this.createTexture(W4 * 3, nIn, null)
                const gates = this.createTexture(2, nOut, null)
                const attnOut = this.createTexture(W4, nOut, null)
                const afterAttn = this.createTexture(W4, nOut, null)
                const ffNorm = this.createTexture(W4, nOut, null)
                const ffHidden = this.createTexture(MODEL_WIDTH, nOut, null)
                const yOut = this.createTexture(W4, nOut, null)
                let postNorm: GpuTex | undefined
                let bbChunk: GpuTex | undefined
                let tempoChunk: GpuTex | undefined

                try {
                    this.gatherStripToChunk(
                        srcStrip,
                        xIn,
                        f0,
                        totalRows,
                        opts.maskInput,
                        validStart,
                        validEnd,
                        startVecTex,
                        endVecTex,
                        opts.addStart ?? false,
                        opts.addEnd ?? false,
                        opts.firstPos ?? 0,
                        opts.lastPos ?? 0,
                    )

                    this.runRmsNorm(xIn, attnGamma, xNorm, W4)
                    this.runLinear(xNorm, qkvW, qkv, W4, W4 * 3)
                    this.runLinear(xNorm, gateW, gates, W4, 2, {
                        bias: gateBias,
                        xRowOffset: reach,
                    })

                    const saProg = this.useProgram('slidingAttn')
                    this.bindTex(saProg, 'uQkv', 0, qkv)
                    this.bindTex(saProg, 'uGates', 1, gates)
                    this.bindTex(saProg, 'uCos', 2, cosTex)
                    this.bindTex(saProg, 'uSin', 3, sinTex)
                    this.setInt(saProg, 'uF0', f0)
                    this.setInt(saProg, 'uValidStart', validStart)
                    this.setInt(saProg, 'uValidEnd', validEnd)
                    this.setInt(saProg, 'uAbsoluteRope', opts.isTrunk ? 1 : 0)
                    this.renderFull(attnOut)

                    this.runLinear(attnOut, outW, afterAttn, W4, W4, {
                        res: xIn,
                        resRowOffset: reach,
                    })

                    this.runRmsNorm(afterAttn, ffGamma, ffNorm, W4)
                    this.runLinear(ffNorm, ff1W, ffHidden, W4, MODEL_WIDTH, {
                        bias: ff1Bias,
                        gelu: true,
                    })
                    this.runLinear(ffHidden, ff2W, yOut, MODEL_WIDTH, W4, {
                        bias: ff2Bias,
                        res: afterAttn,
                    })

                    if (opts.beatBarStrip && outNormGamma && beatBarW && beatBarBias) {
                        postNorm = this.createTexture(W4, nOut, null)
                        bbChunk = this.createTexture(1, nOut, null)
                        this.runRmsNorm(yOut, outNormGamma, postNorm, W4)
                        const bbProg = this.useProgram('beatBarHead')
                        this.bindTex(bbProg, 'uX', 0, postNorm)
                        this.bindTex(bbProg, 'uW', 1, beatBarW)
                        this.bindTex(bbProg, 'uBias', 2, beatBarBias)
                        this.renderFull(bbChunk)
                        this.scatterChunkToStrip(
                            bbChunk,
                            opts.beatBarStrip,
                            t0 * reach,
                            keepRows,
                            1,
                            false,
                            0,
                            0,
                        )
                    } else if (
                        opts.tempoStrip &&
                        dstStrip &&
                        trunkNormGamma &&
                        tempoW &&
                        tempoBias
                    ) {
                        postNorm = this.createTexture(W4, nOut, null)
                        tempoChunk = this.createTexture(TEMPO_CLASSES / 4, nOut, null)
                        this.runRmsNorm(yOut, trunkNormGamma, postNorm, W4)
                        // Mask normalized trunk output by pmask into dstStrip, and apply tempo head
                        // on the masked trunk output.
                        this.scatterChunkToStrip(
                            postNorm,
                            dstStrip,
                            t0 * reach,
                            keepRows,
                            W4,
                            true,
                            validStart,
                            validEnd,
                        )
                        // Gather back masked chunk so tempo head sees exact pmask-zeroed rows.
                        this.gatherStripToChunk(
                            dstStrip,
                            yOut,
                            t0 * reach,
                            totalRows,
                            true,
                            validStart,
                            validEnd,
                        )
                        this.runLinear(yOut, tempoW, tempoChunk, W4, TEMPO_CLASSES / 4, {
                            bias: tempoBias,
                        })
                        this.scatterChunkToStrip(
                            tempoChunk,
                            opts.tempoStrip,
                            t0 * reach,
                            keepRows,
                            TEMPO_CLASSES / 4,
                            false,
                            0,
                            0,
                        )
                    } else if (dstStrip) {
                        this.scatterChunkToStrip(
                            yOut,
                            dstStrip,
                            t0 * reach,
                            keepRows,
                            W4,
                            opts.maskOutput,
                            validStart,
                            validEnd,
                        )
                    }
                } finally {
                    if (ownedChunkRope) {
                        this.deleteTexture(cosTex)
                        this.deleteTexture(sinTex)
                    }
                    this.deleteTexture(xIn)
                    this.deleteTexture(xNorm)
                    this.deleteTexture(qkv)
                    this.deleteTexture(gates)
                    this.deleteTexture(attnOut)
                    this.deleteTexture(afterAttn)
                    this.deleteTexture(ffNorm)
                    this.deleteTexture(ffHidden)
                    this.deleteTexture(yOut)
                    this.deleteTexture(postNorm)
                    this.deleteTexture(bbChunk)
                    this.deleteTexture(tempoChunk)
                }
                onStep()
            }
        } finally {
            this.deleteTexture(attnGamma)
            this.deleteTexture(qkvW)
            this.deleteTexture(gateW)
            this.deleteTexture(gateBias)
            this.deleteTexture(outW)
            this.deleteTexture(ffGamma)
            this.deleteTexture(ff1W)
            this.deleteTexture(ff1Bias)
            this.deleteTexture(ff2W)
            this.deleteTexture(ff2Bias)
            this.deleteTexture(startVecTex)
            this.deleteTexture(endVecTex)
            this.deleteTexture(outNormGamma)
            this.deleteTexture(beatBarW)
            this.deleteTexture(beatBarBias)
            this.deleteTexture(trunkNormGamma)
            this.deleteTexture(tempoW)
            this.deleteTexture(tempoBias)
            this.deleteTexture(localCosTex)
            this.deleteTexture(localSinTex)
        }
    }

    private runDownStage(
        weights: Conv1dWeights,
        skipStrip: GpuTex,
        zStrip: GpuTex,
        tp: number,
        npos: number,
        onStep: () => void,
    ): void {
        const wTex = this.createTexture(512, 256, packDownWeight(weights.weight))
        const biasTex = this.createTexture(W4, 1, weights.bias)
        try {
            for (let p0 = 0; p0 < npos; p0 += WEBGL2_POS_STRETCH) {
                const p1 = Math.min(npos, p0 + WEBGL2_POS_STRETCH)
                const pLen = p1 - p0
                const inRows = 4 * pLen + 4
                const f0 = STRIDE * p0 - 2
                const xChunk = this.createTexture(W4, inRows, null)
                const zChunk = this.createTexture(W4, pLen, null)
                try {
                    this.gatherStripToChunk(skipStrip, xChunk, f0, tp, false, 0, tp)
                    const prog = this.useProgram('downConv')
                    this.bindTex(prog, 'uX', 0, xChunk)
                    this.bindTex(prog, 'uW', 1, wTex)
                    this.bindTex(prog, 'uBias', 2, biasTex)
                    this.renderFull(zChunk)
                    this.scatterChunkToStrip(zChunk, zStrip, p0, pLen, W4, false, 0, npos)
                } finally {
                    this.deleteTexture(xChunk)
                    this.deleteTexture(zChunk)
                }
                onStep()
            }
        } finally {
            this.deleteTexture(wTex)
            this.deleteTexture(biasTex)
        }
    }

    private runUpStage(
        weights: Conv1dWeights,
        zStrip: GpuTex,
        skipStrip: GpuTex,
        outStrip: GpuTex,
        tp: number,
        npos: number,
        onStep: () => void,
    ): void {
        const wTex = this.createTexture(512, 256, packUpWeight(weights.weight))
        const biasTex = this.createTexture(W4, 1, weights.bias)
        try {
            for (let p0 = 0; p0 < npos; p0 += WEBGL2_POS_STRETCH) {
                const p1 = Math.min(npos, p0 + WEBGL2_POS_STRETCH)
                const pLen = p1 - p0
                const zChunk = this.createTexture(W4, pLen + 2, null)
                const skipChunk = this.createTexture(W4, 4 * pLen, null)
                const outChunk = this.createTexture(W4, 4 * pLen, null)
                try {
                    this.gatherStripToChunk(zStrip, zChunk, p0 - 1, npos, false, 0, npos)
                    this.gatherStripToChunk(skipStrip, skipChunk, STRIDE * p0, tp, false, 0, tp)
                    const prog = this.useProgram('upConvT')
                    this.bindTex(prog, 'uZ', 0, zChunk)
                    this.bindTex(prog, 'uSkip', 1, skipChunk)
                    this.bindTex(prog, 'uW', 2, wTex)
                    this.bindTex(prog, 'uBias', 3, biasTex)
                    this.renderFull(outChunk)
                    this.scatterChunkToStrip(
                        outChunk,
                        outStrip,
                        STRIDE * p0,
                        4 * pLen,
                        W4,
                        false,
                        0,
                        tp,
                    )
                } finally {
                    this.deleteTexture(zChunk)
                    this.deleteTexture(skipChunk)
                    this.deleteTexture(outChunk)
                }
                onStep()
            }
        } finally {
            this.deleteTexture(wTex)
            this.deleteTexture(biasTex)
        }
    }

    private async runWindow(
        melWindow: Float32Array,
        t: number,
        atStart: boolean,
        atEnd: boolean,
        cfg: ModelConfig,
        graphs: ReadonlyMap<string, Uint8Array>,
        onStep: () => void,
    ): Promise<WindowRawOutput> {
        const tp = Math.ceil(t / BLOCK) * BLOCK
        const npos = tp / STRIDE
        const frameStrips = Math.ceil(tp / STRIP_HEIGHT)
        const posStrips = Math.ceil(npos / STRIP_HEIGHT)
        const kLocal = cfg.localLayers
        const first = 0
        const last = Math.floor((t - 1) / STRIDE)

        const stripA = this.createTexture(frameStrips * W4, STRIP_HEIGHT, null)
        const stripB = this.createTexture(frameStrips * W4, STRIP_HEIGHT, null)
        const stripZ = this.createTexture(posStrips * W4, STRIP_HEIGHT, null)
        const stripZ2 = this.createTexture(posStrips * W4, STRIP_HEIGHT, null)
        const beatBarStrip = this.createTexture(frameStrips, STRIP_HEIGHT, null)
        const tempoStrip = this.createTexture(posStrips * (TEMPO_CLASSES / 4), STRIP_HEIGHT, null)

        const requireGraph = (name: string): Uint8Array => {
            const bytes = graphs.get(name)
            if (!bytes) throw new TempoDetectError('corruptAsset', `Missing graph ${name}.`)
            return bytes
        }

        try {
            // 1. Frontend encoder
            this.runEncStage(
                melWindow,
                t,
                tp,
                cfg,
                extractEncWeights(requireGraph('enc')),
                stripA,
                onStep,
            )

            // 2. Pre-trunk sliding local layers l0 .. l{K-1}
            let src = stripA
            let dst = stripB
            for (let i = 0; i < kLocal; i++) {
                this.runSlidingStage(
                    extractSlidingLayerWeights(requireGraph(`l${i}`), 'local'),
                    src,
                    dst,
                    tp,
                    cfg.localReach,
                    cfg.tiles,
                    0,
                    t,
                    { isTrunk: false, maskInput: false, maskOutput: true },
                    onStep,
                )
                ;[src, dst] = [dst, src]
            }
            const skip = src
            const free = dst

            // 3. Downsample conv1d
            this.runDownStage(
                extractDownWeights(requireGraph('down')),
                skip,
                stripZ,
                tp,
                npos,
                onStep,
            )

            // 4. Trunk layers t0 .. t{L-1} + tempo head
            let zs = stripZ
            let zd = stripZ2
            const numTrunk = cfg.trunkReaches.length
            for (let i = 0; i < numTrunk; i++) {
                const rr = cfg.trunkReaches[i] ?? 128
                const isFirst = i === 0
                const isFinal = i === numTrunk - 1
                const kind = isFirst ? 'trunkFirst' : isFinal ? 'trunkFinal' : 'trunk'
                this.runSlidingStage(
                    extractSlidingLayerWeights(requireGraph(`t${i}`), kind),
                    zs,
                    zd,
                    npos,
                    rr,
                    cfg.trunkTiles,
                    first,
                    last + 1,
                    {
                        isTrunk: true,
                        maskInput: false,
                        maskOutput: false,
                        addStart: isFirst && atStart,
                        addEnd: isFirst && atEnd,
                        firstPos: first,
                        lastPos: last,
                        tempoStrip: isFinal ? tempoStrip : undefined,
                    },
                    onStep,
                )
                ;[zs, zd] = [zd, zs]
            }
            const zOut = zs

            // 5. Upsample convTranspose1d + skip
            this.runUpStage(
                extractUpWeights(requireGraph('up')),
                zOut,
                skip,
                free,
                tp,
                npos,
                onStep,
            )

            // 6. Post-trunk sliding local layers l{K} .. l{2K-1} + beat/bar heads
            src = free
            dst = skip
            for (let i = 0; i < kLocal - 1; i++) {
                this.runSlidingStage(
                    extractSlidingLayerWeights(requireGraph(`l${kLocal + i}`), 'local'),
                    src,
                    dst,
                    tp,
                    cfg.localReach,
                    cfg.tiles,
                    0,
                    t,
                    { isTrunk: false, maskInput: true, maskOutput: false },
                    onStep,
                )
                ;[src, dst] = [dst, src]
            }
            this.runSlidingStage(
                extractSlidingLayerWeights(requireGraph(`l${2 * kLocal - 1}`), 'localFinal'),
                src,
                null,
                tp,
                cfg.localReach,
                cfg.tiles,
                0,
                t,
                { isTrunk: false, maskInput: true, maskOutput: false, beatBarStrip },
                onStep,
            )

            // Single end-of-window readback for beat, bar, and tempo.
            this.checkContext()
            this.checkGlError('pre-readback')
            await this.waitForReadback()
            const bbPixels = this.readStripTexture(beatBarStrip)
            const tempoPixels = this.readStripTexture(tempoStrip)
            this.checkContext()
            this.checkGlError('readback')

            const beat = new Float32Array(t)
            const bar = new Float32Array(t)
            for (let f = 0; f < t; f++) {
                const strip = Math.floor(f / STRIP_HEIGHT)
                const row = f - strip * STRIP_HEIGHT
                const idx = (row * frameStrips + strip) * 4
                beat[f] = bbPixels[idx] ?? 0
                bar[f] = bbPixels[idx + 1] ?? 0
            }

            const nCoarse = Math.ceil(t / STRIDE)
            const coarse = new Float32Array(nCoarse * TEMPO_CLASSES)
            const tc4 = TEMPO_CLASSES / 4
            const tempoWidth = posStrips * tc4
            for (let p = 0; p < nCoarse; p++) {
                const strip = Math.floor(p / STRIP_HEIGHT)
                const row = p - strip * STRIP_HEIGHT
                const dstBase = p * TEMPO_CLASSES
                for (let c4 = 0; c4 < tc4; c4++) {
                    const srcIdx = (row * tempoWidth + strip * tc4 + c4) * 4
                    coarse[dstBase + c4 * 4 + 0] = tempoPixels[srcIdx + 0] ?? 0
                    coarse[dstBase + c4 * 4 + 1] = tempoPixels[srcIdx + 1] ?? 0
                    coarse[dstBase + c4 * 4 + 2] = tempoPixels[srcIdx + 2] ?? 0
                    coarse[dstBase + c4 * 4 + 3] = tempoPixels[srcIdx + 3] ?? 0
                }
            }

            return { beat, bar, coarse, coarseWidth: TEMPO_CLASSES }
        } finally {
            this.deleteTexture(stripA)
            this.deleteTexture(stripB)
            this.deleteTexture(stripZ)
            this.deleteTexture(stripZ2)
            this.deleteTexture(beatBarStrip)
            this.deleteTexture(tempoStrip)
        }
    }

    async runSong(
        mel: Float32Array,
        frames: number,
        cfg: ModelConfig,
        graphs: ReadonlyMap<string, Uint8Array>,
        options?: {
            readonly onProgress?: (fraction: number) => void
            readonly checkAborted?: () => void
        },
    ): Promise<InferenceLogits> {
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
        const stitcher = new WindowStitcher(frames, spans.length)

        const totalSteps = spans.reduce((sum, [a, b]) => {
            const len = b - a
            const tp = Math.ceil(len / BLOCK) * BLOCK
            const npos = tp / STRIDE
            const encCalls = Math.ceil(len / cfg.encStretch)
            const localCalls = Math.ceil(tp / cfg.localReach / cfg.tiles) * (2 * cfg.localLayers)
            const downUpCalls = Math.ceil(npos / WEBGL2_POS_STRETCH) * 2
            const trunkCalls = cfg.trunkReaches.reduce(
                (acc, rr) => acc + Math.ceil(Math.ceil(npos / rr) / cfg.trunkTiles),
                0,
            )
            return sum + encCalls + localCalls + downUpCalls + trunkCalls + 1
        }, 0)

        let done = 0
        const onStep = () => {
            done++
            options?.checkAborted?.()
            this.checkContext()
            options?.onProgress?.(Math.min(1, done / Math.max(1, totalSteps)))
        }

        for (const [from, to] of spans) {
            options?.checkAborted?.()
            this.checkContext()
            const len = to - from
            const output = await this.runWindow(
                mel.subarray(from * MELS, to * MELS),
                len,
                from === 0,
                to === frames,
                cfg,
                graphs,
                onStep,
            )
            stitcher.addWindow(from, to, output)
            onStep()
        }
        return stitcher.finalize()
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
        for (const tex of this.ownedTextures) this.gl.deleteTexture(tex)
        this.ownedTextures.clear()
        for (const prog of this.programs.values()) this.gl.deleteProgram(prog.program)
        this.programs.clear()
        this.gl.deleteFramebuffer(this.fbo)
        this.gl.deleteVertexArray(this.vao)
        this.gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
}
