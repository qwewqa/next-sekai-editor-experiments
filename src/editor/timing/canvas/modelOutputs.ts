import { DEFAULT_FROZEN_LATENCY_S } from '../../../tempoDetect/reader/calibration'
import {
    FPS,
    HEAD_STRIDE,
    roundHalfUp,
    TEMPO_CLASSES,
} from '../../../tempoDetect/reader/primitives'
import type { Theme } from '../../../themes'
import type { modelProbabilities } from '../core/modelCache'
import type { TimingViewport } from '../types'
import { timeToX, xToTime } from './hitTest'
import { getScalogramLut, getTimingCanvasPalette } from './palette'

type Probabilities = ReturnType<typeof modelProbabilities>

const frameAt = (timeS: number) => roundHalfUp((timeS + DEFAULT_FROZEN_LATENCY_S) * FPS)
const frameTime = (frame: number) => frame / FPS - DEFAULT_FROZEN_LATENCY_S

// Each tempo row covers four consecutive frames, centered between the middle two.
export const sampleModel = (data: Probabilities, timeS: number, bucket?: number) => {
    const frame = frameAt(timeS)
    if (!(timeS >= 0 && frame >= 0 && frame < data.beat.length)) return
    const base = Math.floor(frame / HEAD_STRIDE) * TEMPO_CLASSES
    let index = base < data.tempo.length ? bucket : undefined
    if (base < data.tempo.length && index === undefined) {
        index = 0
        for (let i = 1; i < TEMPO_CLASSES; i++) {
            if ((data.tempo[base + i] ?? 0) > (data.tempo[base + index] ?? 0)) index = i
        }
    }
    return {
        timeS: frameTime(frame),
        beat: data.beat[frame],
        downbeat: data.downbeat[frame],
        bucket: index,
        tempo: index === undefined ? undefined : data.tempo[base + index],
    }
}

// foldedClass uses the fractional part of log2(BPM). Show equivalent bucket centers.
export const bucketBpms = (bucket: number) => {
    const center = 2 ** ((bucket + 0.5) / TEMPO_CLASSES)
    return [32, 64, 128].map((base) => (base * center).toFixed(1)).join(' / ')
}

export const drawTraces = (
    ctx: CanvasRenderingContext2D,
    data: Probabilities,
    view: TimingViewport,
    durationS: number,
    theme: Theme,
) => {
    const palette = getTimingCanvasPalette(theme)
    const { widthPx, heightPx, startS } = view
    const height = heightPx / 2
    const left = Math.max(0, timeToX(0, view))
    const right = Math.min(widthPx, timeToX(durationS, view))
    ctx.fillStyle = palette.detectedLaneBg
    ctx.fillRect(0, 0, widthPx, heightPx)
    if (right <= left) return
    const first = Math.max(0, frameAt(startS))
    // Keep brief peaks visible when multiple frames share one pixel.
    const stride = Math.max(1, Math.floor(FPS / view.pxPerSecond))
    const last = Math.min(data.beat.length - 1, frameAt(xToTime(right, view)))

    const trace = (values: Float64Array, color: string, bottom: number) => {
        ctx.fillStyle = palette.bg
        ctx.fillRect(left, bottom - height, right - left, height - 1)
        ctx.fillStyle = palette.waveformDivider
        ctx.fillRect(left, bottom - height / 2, right - left, 1)

        const baseline = bottom - 2
        ctx.beginPath()
        ctx.moveTo(left, baseline)
        for (let i = first; i <= last; i += stride) {
            const end = Math.min(i + stride - 1, last)
            let peak = values[i] ?? 0
            for (let j = i + 1; j <= end; j++) peak = Math.max(peak, values[j] ?? 0)
            const x0 = Math.max(left, timeToX(frameTime(i - 0.5), view))
            const x1 = Math.min(right, timeToX(frameTime(end + 0.5), view))
            const y = baseline - Math.max(1, height - 4) * peak
            ctx.lineTo(x0, y)
            ctx.lineTo(x1, y)
        }
        ctx.lineTo(right, baseline)
        ctx.strokeStyle = color
        ctx.lineWidth = 1.25
        ctx.stroke()
        ctx.fillStyle = color
        ctx.globalAlpha = 0.32
        ctx.fill()
        ctx.globalAlpha = 1
    }
    trace(data.beat, palette.modelBeat, height)
    trace(data.downbeat, palette.modelDownbeat, heightPx)
}

// One pixel per bucket. The canvas scales vertically with the available space.
export const rasterizeTempo = (
    image: Pick<ImageData, 'width' | 'data'>,
    tempo: Float32Array,
    view: TimingViewport,
    durationS: number,
    theme: Theme,
) => {
    const { width } = image
    const pixels = new Uint32Array(image.data.buffer)
    pixels.fill(0)
    const lut = getScalogramLut(theme)
    let previous = -1
    for (let x = 0; x < width; x++) {
        const timeS = xToTime(((x + 0.5) * view.widthPx) / width, view)
        if (timeS < 0 || timeS >= durationS) continue
        const base = Math.floor(frameAt(timeS) / HEAD_STRIDE) * TEMPO_CLASSES
        if (base >= tempo.length) continue
        // An 80 ms prediction can span many columns when zoomed in.
        if (base === previous) {
            for (let i = x; i < pixels.length; i += width) pixels[i] = pixels[i - 1] ?? 0
            continue
        }
        previous = base
        for (let i = 0; i < TEMPO_CLASSES; i++) {
            const level = Math.round(255 * Math.sqrt(tempo[base + i] ?? 0))
            pixels[(TEMPO_CLASSES - i - 1) * width + x] = lut[level] ?? 0
        }
    }
}
