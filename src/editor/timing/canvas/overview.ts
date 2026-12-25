import type { ReaderV2WeakRegion } from '../../../tempoDetect/types'
import type { Theme } from '../../../themes'
import type { TimingDraft, TimingLoopRange, TimingViewport } from '../types'
import { computeAnchorTimes, MIN_OVERVIEW_BOX_WIDTH_PX } from './hitTest'
import { getTimingCanvasPalette } from './palette'
import type { WaveformPyramid } from './pyramid'

export type OverviewRenderState = {
    readonly widthPx: number
    readonly heightPx: number
    readonly dpr: number
    readonly theme: Theme
    readonly durationS: number
    readonly draft: TimingDraft
    readonly viewport: TimingViewport
    readonly playheadS: number
    readonly pyramid?: WaveformPyramid
    readonly weakRegions?: readonly ReaderV2WeakRegion[]
    readonly loopRange?: TimingLoopRange | null
}

/**
 * Renders the 32–36 px full-song overview strip: energy silhouette, diagonal-hatched
 * weak regions, active loop range, BPM boundary ticks, playhead, and draggable viewport box.
 */
export const renderOverview = (ctx: CanvasRenderingContext2D, state: OverviewRenderState): void => {
    const {
        widthPx,
        heightPx,
        dpr,
        theme,
        durationS,
        draft,
        viewport,
        playheadS,
        pyramid,
        weakRegions,
        loopRange,
    } = state
    if (widthPx <= 0 || heightPx <= 0) return

    const palette = getTimingCanvasPalette(theme)
    const safeDur = Math.max(1e-6, durationS)
    const toX = (t: number) => (t / safeDur) * widthPx

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    // 1. Solid ground.
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, widthPx, heightPx)

    // 2. Full-song energy silhouette.
    if (pyramid && durationS > 0) {
        const cols = Math.max(1, Math.floor(widthPx))
        const data = pyramid.sampleColumns(0, durationS, cols)
        const midY = heightPx * 0.5
        const halfH = Math.max(1, heightPx * 0.42)

        ctx.save()
        ctx.globalAlpha = 0.55
        ctx.fillStyle = palette.waveformPeak
        for (let x = 0; x < data.count; x++) {
            const peak = Math.max(Math.abs(data.min[x] ?? 0), Math.abs(data.max[x] ?? 0))
            if (peak <= 1e-4) continue
            const h = Math.max(1, peak * 2 * halfH)
            ctx.fillRect(x, midY - h * 0.5, 1, h)
        }
        ctx.restore()
    }

    // 3. Diagonal-hatched weak regions (non-color pattern encoding).
    if (weakRegions && weakRegions.length > 0 && durationS > 0) {
        const hatchSpacing = 7
        for (const region of weakRegions) {
            const x0 = Math.max(0, toX(region.start_s))
            const x1 = Math.min(widthPx, toX(region.end_s))
            if (x1 - x0 < 1) continue
            ctx.save()
            ctx.beginPath()
            ctx.rect(x0, 0, x1 - x0, heightPx)
            ctx.clip()
            ctx.fillStyle = palette.weakRegionFill
            ctx.fillRect(x0, 0, x1 - x0, heightPx)
            ctx.strokeStyle = palette.weakRegionHatch
            ctx.lineWidth = 1
            ctx.beginPath()
            for (let hx = x0 - heightPx; hx <= x1 + heightPx; hx += hatchSpacing) {
                ctx.moveTo(hx, heightPx)
                ctx.lineTo(hx + heightPx, 0)
            }
            ctx.stroke()
            ctx.restore()
        }
    }

    // 4. Active loop highlight.
    if (loopRange && loopRange.endS > loopRange.startS && durationS > 0) {
        const lx0 = Math.max(0, toX(loopRange.startS))
        const lx1 = Math.min(widthPx, toX(loopRange.endS))
        if (lx1 > lx0) {
            ctx.fillStyle = palette.loopFill
            ctx.fillRect(lx0, 0, lx1 - lx0, heightPx)
            ctx.fillStyle = palette.loopEdge
            ctx.fillRect(Math.round(lx0), 0, 1.5, heightPx)
            ctx.fillRect(Math.round(lx1) - 1, 0, 1.5, heightPx)
        }
    }

    // 5. BPM flag boundary ticks.
    if (durationS > 0) {
        const anchorTimes = computeAnchorTimes(draft)
        ctx.fillStyle = palette.flagLine
        for (const t of anchorTimes) {
            const x = Math.round(toX(t))
            if (x < 0 || x > widthPx) continue
            ctx.fillRect(x - 1, 0, 2, heightPx)
        }
    }

    // 6. Playhead.
    if (durationS > 0) {
        const px = Math.round(Math.max(0, Math.min(widthPx, toX(playheadS))))
        ctx.fillStyle = palette.halo
        ctx.fillRect(px - 1.5, 0, 3, heightPx)
        ctx.fillStyle = palette.playhead
        ctx.fillRect(px - 0.5, 0, 1.5, heightPx)
    }

    // 7. Draggable viewport box (matching Minimap.vue box contrast).
    if (durationS > 0 && viewport.pxPerSecond > 0) {
        const viewSpanS = viewport.widthPx / viewport.pxPerSecond
        const rawLeft = toX(viewport.startS)
        const rawWidth = (viewSpanS / safeDur) * widthPx
        const boxWidth = Math.min(widthPx, Math.max(MIN_OVERVIEW_BOX_WIDTH_PX, rawWidth))
        const boxLeft = Math.max(
            0,
            Math.min(widthPx - boxWidth, rawLeft - (boxWidth - rawWidth) / 2),
        )

        ctx.fillStyle = palette.overviewViewportFill
        ctx.fillRect(boxLeft, 1, boxWidth, heightPx - 2)

        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 3
        ctx.strokeRect(boxLeft + 1, 1.5, Math.max(1, boxWidth - 2), Math.max(1, heightPx - 3))

        ctx.strokeStyle = palette.overviewViewportStroke
        ctx.lineWidth = 1.5
        ctx.strokeRect(boxLeft + 1, 1.5, Math.max(1, boxWidth - 2), Math.max(1, heightPx - 3))
    }

    ctx.restore()
}
