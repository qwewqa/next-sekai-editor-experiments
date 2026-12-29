import { searchSorted } from '../../../tempoDetect/reader/primitives'
import type { ReaderV2WeakRegion } from '../../../tempoDetect/types'
import type { Theme } from '../../../themes'
import { formatIntegerTime, formatTime } from '../../../utils/format'
import { BEAT_MATCH_WINDOW_S, nearestIndex } from '../core/snap'
import type {
    SnapDivision,
    TimingDraft,
    TimingHitTarget,
    TimingLayoutForm,
    TimingLoopRange,
    TimingSelection,
    TimingSuggestion,
    TimingViewport,
} from '../types'
import {
    BARLINE_MIN_DRAG_GAP_PX,
    collectDrawnLines,
    computeAnchorTimes,
    computeReadoutPosition,
    computeTimelineLayout,
    draftAudioSToBeat,
    draftBeatToAudioS,
    layoutLabels,
    layoutSuggestionLabels,
    resolveSelectedBarline,
    timeToX,
    xToTime,
    type RulerLabels,
    type TimelineLayout,
} from './hitTest'
import { drawTouchLoupe, type TimelineLoupeState } from './loupe'
import { getTimingCanvasPalette, type TimingCanvasPalette } from './palette'
import type { WaveformPyramid } from './pyramid'
import type { ScalogramTileCache } from './tileCache'

export type TimelineReadout = {
    /** Compact multi-line readout (up to 3 lines). */
    readonly lines: readonly string[]
    readonly xPx: number
    readonly yPx: number
}

export type TimelineRenderState = {
    readonly viewport: TimingViewport
    readonly dpr: number
    readonly theme: Theme
    readonly draft: TimingDraft
    readonly durationS: number
    readonly playheadS?: number
    readonly onTick?: boolean
    readonly form?: TimingLayoutForm
    readonly snapDivision?: SnapDivision
    readonly pyramid?: WaveformPyramid
    readonly tileCache?: ScalogramTileCache
    readonly selection?: TimingSelection
    readonly hoveredTarget?: TimingHitTarget | null
    readonly loopRange?: TimingLoopRange | null
    /** Model suggestions rendered as dashed outlines & pills. */
    readonly suggestions?: readonly TimingSuggestion[]
    /** Diagonal stripes behind the detected beats. */
    readonly weakRegions?: readonly ReaderV2WeakRegion[]
    /** Sorted ascending chart note beats rendered in the reserved note strip. */
    readonly noteBeats?: readonly number[]
    /** Detected beats in seconds, in ascending order. */
    readonly beatPeakTimes?: ArrayLike<number>
    /** Detected downbeats in seconds, in ascending order. */
    readonly barPeakTimes?: ArrayLike<number>
    /** Dashed grid for Fit or the selected suggestion. */
    readonly previewing?: boolean
    /** Time marked while the context menu is open. */
    readonly contextGuideTimeS?: number | null
    /** Touch/pen 144x88 px magnified corner loupe during active handle drags. */
    readonly loupe?: TimelineLoupeState | null
    readonly readout?: TimelineReadout
    readonly rulerLabels?: RulerLabels
    readonly fontFamily?: string
}

const RULER_STEPS_S = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60] as const
const MIN_RULER_LABEL_SPACING_PX = 64

export const syncCanvasBackingSize = (
    canvas: HTMLCanvasElement,
    cssWidth: number,
    cssHeight: number,
    dpr: number,
): { readonly backingWidth: number; readonly backingHeight: number; readonly dpr: number } => {
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
    const backingWidth = Math.max(1, Math.round(Math.max(1, cssWidth) * safeDpr))
    const backingHeight = Math.max(1, Math.round(Math.max(1, cssHeight) * safeDpr))
    if (canvas.width !== backingWidth) canvas.width = backingWidth
    if (canvas.height !== backingHeight) canvas.height = backingHeight
    return { backingWidth, backingHeight, dpr: safeDpr }
}

const pickRulerStepS = (pxPerSecond: number): number => {
    if (!(pxPerSecond > 0)) return 10
    for (const step of RULER_STEPS_S) {
        if (step * pxPerSecond >= MIN_RULER_LABEL_SPACING_PX) return step
    }
    return 60
}

const formatRulerSeconds = (timeS: number, stepS: number): string => {
    if (stepS >= 1) return (timeS < 0 ? '-' : '') + formatIntegerTime(Math.round(Math.abs(timeS)))
    // A 0.25 s or 0.05 s tick needs both decimal places.
    const decimals = Number.isInteger(stepS * 10) ? 1 : 2
    return timeS < 0 ? `${timeS.toFixed(decimals)}s` : formatTime(timeS).slice(0, decimals - 3)
}

const drawScalogram = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    top: number,
    height: number,
    tileCache: ScalogramTileCache | undefined,
    theme: Theme,
) => {
    if (!tileCache || height <= 0 || viewport.widthPx <= 0 || !(viewport.pxPerSecond > 0)) return
    if (tileCache.getTheme() !== theme) tileCache.setTheme(theme)

    const endS = xToTime(viewport.widthPx, viewport)
    const { firstTile, lastTile, mipLevel } = tileCache.beginFrame(
        viewport.startS,
        endS,
        viewport.pxPerSecond,
    )
    const tileDuration = tileCache.tileDuration
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, top, viewport.widthPx, height)
    ctx.clip()
    ctx.imageSmoothingEnabled = true
    for (let i = firstTile; i <= lastTile; i++) {
        const tileCanvas = tileCache.getTileCanvas(i, mipLevel)
        if (!tileCanvas) continue
        const x0 = timeToX(i * tileDuration, viewport)
        const x1 = timeToX((i + 1) * tileDuration, viewport)
        ctx.drawImage(tileCanvas, x0, top, x1 - x0, height)
    }
    ctx.restore()
}

const drawWaveform = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    top: number,
    height: number,
    pyramid: WaveformPyramid | undefined,
    palette: TimingCanvasPalette,
) => {
    if (height <= 0 || viewport.widthPx <= 0) return
    const midY = top + height * 0.5
    const halfH = Math.max(1, height * 0.44)

    ctx.fillStyle = palette.waveformCenterLine
    ctx.fillRect(0, Math.round(midY), viewport.widthPx, 1)

    if (!pyramid || !(viewport.pxPerSecond > 0)) return
    const endS = xToTime(viewport.widthPx, viewport)

    if (pyramid.isSampleExactZoom(viewport.pxPerSecond)) {
        const slice = pyramid.sampleExact(viewport.startS, endS)
        if (slice.samples.length >= 2 && slice.sampleRate > 0) {
            ctx.save()
            ctx.beginPath()
            ctx.rect(0, top, viewport.widthPx, height)
            ctx.clip()
            ctx.strokeStyle = palette.waveformRms
            ctx.lineWidth = 1.5
            ctx.beginPath()
            for (let i = 0; i < slice.samples.length; i++) {
                const sampleTime = (slice.startSample + i) / slice.sampleRate
                const x = timeToX(sampleTime, viewport)
                const y = midY - (slice.samples[i] ?? 0) * halfH
                if (i === 0) ctx.moveTo(x, y)
                else ctx.lineTo(x, y)
            }
            ctx.stroke()
            ctx.restore()
        }
        return
    }

    const cols = Math.max(1, Math.floor(viewport.widthPx))
    const data = pyramid.sampleColumns(viewport.startS, endS, cols)

    // Peak envelope
    ctx.fillStyle = palette.waveformPeak
    for (let x = 0; x < data.count; x++) {
        const hi = data.max[x] ?? 0
        const lo = data.min[x] ?? 0
        if (hi === 0 && lo === 0) continue
        const yTop = midY - hi * halfH
        const yBot = midY - lo * halfH
        const h = Math.max(1, yBot - yTop)
        ctx.fillRect(x, yTop, 1, h)
    }

    // Inner RMS body
    ctx.fillStyle = palette.waveformRms
    for (let x = 0; x < data.count; x++) {
        const r = data.rms[x] ?? 0
        if (r <= 1e-4) continue
        const yTop = midY - r * halfH
        const h = Math.max(1, r * 2 * halfH)
        ctx.fillRect(x, yTop, 1, h)
    }
}

const drawWeakRegions = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    weakRegions: readonly ReaderV2WeakRegion[] | undefined,
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    if (!weakRegions || weakRegions.length === 0 || height <= 0) return
    const hatchSpacing = 10
    for (const region of weakRegions) {
        const x0 = Math.max(0, timeToX(region.start_s, viewport))
        const x1 = Math.min(viewport.widthPx, timeToX(region.end_s, viewport))
        if (x1 - x0 < 1) continue
        ctx.save()
        ctx.beginPath()
        ctx.rect(x0, top, x1 - x0, height)
        ctx.clip()
        ctx.fillStyle = palette.weakRegionFill
        ctx.fillRect(x0, top, x1 - x0, height)
        ctx.strokeStyle = palette.weakRegionHatch
        ctx.lineWidth = 1
        ctx.beginPath()
        for (let hx = x0 - height; hx <= x1 + height; hx += hatchSpacing) {
            ctx.moveTo(hx, top + height)
            ctx.lineTo(hx + height, top)
        }
        ctx.stroke()
        ctx.restore()
    }
}

// Leave the middle of the waveform clear so an aligned peak stays visible.
const traceGridLine = (
    ctx: CanvasRenderingContext2D,
    x: number,
    bottom: number,
    layout: TimelineLayout,
) => {
    const inset = Math.round(layout.waveformHeight / 4)
    ctx.moveTo(x, layout.audioTop)
    ctx.lineTo(x, layout.audioTop + inset)
    ctx.moveTo(x, layout.scalogramTop - inset)
    ctx.lineTo(x, bottom)
}

const drawBeatGrid = (
    ctx: CanvasRenderingContext2D,
    state: TimelineRenderState,
    anchorTimes: readonly number[],
    layout: TimelineLayout,
    gridBottom: number,
    palette: TimingCanvasPalette,
    fontFamily: string,
    playheadX: number | undefined,
) => {
    const { viewport, draft, snapDivision, previewing } = state
    const drawn = collectDrawnLines(draft, anchorTimes, viewport, snapDivision)

    if (drawn.subdivisions.length > 0) {
        ctx.strokeStyle = palette.subdivisionLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of drawn.subdivisions)
            traceGridLine(ctx, Math.round(x) + 0.5, layout.detectedLaneTop, layout)
        ctx.stroke()
    }

    if (drawn.beats.length > 0) {
        ctx.beginPath()
        for (const x of drawn.beats) traceGridLine(ctx, Math.round(x) + 0.5, gridBottom, layout)
        ctx.strokeStyle = palette.beatHalo
        ctx.lineWidth = 2.5
        ctx.stroke()
        ctx.strokeStyle = palette.beatLine
        ctx.lineWidth = 1
        ctx.stroke()
    }

    if (drawn.bars.length > 0) {
        if (previewing) ctx.setLineDash([4, 3])
        // Dark ink halo under white barlines preserves contrast over loud scalogram peaks.
        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 3.5
        ctx.beginPath()
        for (const bar of drawn.bars) {
            if (!bar.startsSection) traceGridLine(ctx, Math.round(bar.xPx), gridBottom, layout)
        }
        ctx.stroke()

        ctx.strokeStyle = previewing ? palette.fitPreviewBarLine : palette.barLine
        ctx.lineWidth = 1.5
        ctx.stroke()
        if (previewing) ctx.setLineDash([])
    }

    // Keep the number clear of the grip and the next bar, even after a short bar.
    if (layout.scalogramHeight < 32) return
    ctx.font = `600 11px ${fontFamily}`
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    ctx.strokeStyle = palette.halo
    ctx.lineWidth = 3
    ctx.fillStyle = previewing ? palette.fitPreviewBarLine : palette.rulerText
    const y = layout.scalogramTop + 3
    for (let i = 0; i < drawn.bars.length; i++) {
        const bar = drawn.bars[i]
        if (!bar || bar.barGapPx < 44) continue
        const x = Math.round(bar.xPx) + 9
        const end = drawn.bars[i + 1]?.xPx ?? viewport.widthPx
        const label = String(bar.barNumber)
        const width = label.length * 8
        if (end - x < width + 9) continue
        if (playheadX !== undefined && playheadX > x - 4 && playheadX < x + width + 4) continue
        ctx.strokeText(label, x, y, width)
        ctx.fillText(label, x, y, width)
    }
}

const drawNoteStrip = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    noteBeats: readonly number[] | undefined,
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    if (height <= 0) return
    ctx.fillStyle = palette.noteStripBg
    ctx.fillRect(0, top, viewport.widthPx, height)
    if (!noteBeats || noteBeats.length === 0) return

    const minS = viewport.startS
    const maxS = xToTime(viewport.widthPx, viewport)
    const minBeat = draftAudioSToBeat(draft, minS, anchorTimes) - 0.1
    const maxBeat = draftAudioSToBeat(draft, maxS, anchorTimes) + 0.1
    const startIdx = searchSorted(noteBeats, minBeat)

    ctx.fillStyle = palette.noteTick
    let lastDrawnX = -Infinity
    for (let i = startIdx; i < noteBeats.length; i++) {
        const beat = noteBeats[i]
        if (beat === undefined || beat > maxBeat) break
        const x = Math.round(timeToX(draftBeatToAudioS(draft, beat, anchorTimes), viewport))
        if (x < -2 || x > viewport.widthPx + 2) continue
        if (x === lastDrawnX) continue
        lastDrawnX = x
        ctx.fillRect(x - 1, top + 1, 2, Math.max(2, height - 2))
    }
}

// The chart grid extends into the strip from above. Detected beats meet it from below.
const drawDetectedBeatsLane = (
    ctx: CanvasRenderingContext2D,
    state: TimelineRenderState,
    layout: TimelineLayout,
    palette: TimingCanvasPalette,
): number => {
    const { viewport, beatPeakTimes, barPeakTimes, weakRegions } = state
    const { detectedLaneTop: top, detectedLaneHeight: height } = layout
    if (height <= 0) return top
    ctx.fillStyle = palette.detectedLaneBg
    ctx.fillRect(0, top, viewport.widthPx, height)
    drawWeakRegions(ctx, viewport, weakRegions, top, height, palette)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(0, top, viewport.widthPx, 1)
    if (!beatPeakTimes?.length) return top

    const gridBottom = top + Math.round(height / 3)
    const endS = xToTime(viewport.widthPx, viewport)
    const bottom = top + height
    const hover = state.hoveredTarget?.kind === 'tick' ? state.hoveredTarget.timeS : undefined
    const selected = state.onTick ? state.playheadS : undefined
    let lastX = -Infinity
    for (let i = searchSorted(beatPeakTimes, viewport.startS); i < beatPeakTimes.length; i++) {
        const t = beatPeakTimes[i]
        if (t === undefined || t > endS) break
        const x = Math.round(timeToX(t, viewport))
        if (x === lastX && t !== hover && t !== selected) continue
        lastX = x
        if (t === selected || t === hover) {
            ctx.fillStyle = palette.halo
            ctx.fillRect(x - 3, gridBottom + 1, 7, bottom - gridBottom - 1)
            ctx.fillStyle = t === selected ? palette.selectedAccent : palette.playhead
            ctx.fillRect(x - 2, gridBottom + 3, 5, bottom - gridBottom - 3)
        } else {
            ctx.fillStyle = palette.detectedBeatTick
            ctx.fillRect(x, gridBottom + 3, 1, bottom - gridBottom - 3)
        }
    }

    // The model estimates accents separately. Mark the beat a user can actually select.
    if (barPeakTimes) {
        ctx.fillStyle = palette.detectedBarTick
        const first = searchSorted(barPeakTimes, viewport.startS - BEAT_MATCH_WINDOW_S)
        for (let i = first; i < barPeakTimes.length; i++) {
            const bar = barPeakTimes[i]
            if (bar === undefined || bar > endS + BEAT_MATCH_WINDOW_S) break
            const beat = nearestIndex(beatPeakTimes, bar, BEAT_MATCH_WINDOW_S)
            const timeS = beat === undefined ? undefined : beatPeakTimes[beat]
            if (timeS === undefined) continue
            const x = Math.round(timeToX(timeS, viewport))
            ctx.fillRect(x - 1, gridBottom + 1, 2, bottom - gridBottom - 1)
            ctx.fillRect(x - 2, gridBottom + 1, 4, 2)
        }
    }
    return gridBottom
}

const drawLoopBar = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    loopRange: TimingLoopRange | null | undefined,
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    if (height <= 0) return
    ctx.fillStyle = palette.loopBarBg
    ctx.fillRect(0, top, viewport.widthPx, height)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(0, top + height - 1, viewport.widthPx, 1)

    if (!loopRange || !(loopRange.endS > loopRange.startS)) return
    const rawX0 = timeToX(loopRange.startS, viewport)
    const rawX1 = timeToX(loopRange.endS, viewport)
    const x0 = Math.max(0, rawX0)
    const x1 = Math.min(viewport.widthPx, rawX1)
    if (x1 > x0) {
        ctx.fillStyle = palette.loopEdge
        ctx.fillRect(x0, top + 2, x1 - x0, Math.max(2, height - 4))
    }

    // Draggable left/right loop handles.
    const handleW = 6
    const handleH = Math.max(4, height - 2)
    for (const edgeX of [rawX0, rawX1]) {
        if (edgeX < -handleW || edgeX > viewport.widthPx + handleW) continue
        ctx.save()
        ctx.beginPath()
        ctx.roundRect(Math.round(edgeX - handleW * 0.5), top + 1, handleW, handleH, 3)
        ctx.fillStyle = palette.loopHandleBg
        ctx.fill()
        ctx.lineWidth = 1
        ctx.strokeStyle = palette.halo
        ctx.stroke()
        ctx.restore()
    }
}

const drawGrip = (
    ctx: CanvasRenderingContext2D,
    x: number,
    layout: TimelineLayout,
    barline: boolean,
    palette: TimingCanvasPalette,
) => {
    if (layout.audioHeight < 16) return
    const gripW = 12
    const gripH = Math.min(28, Math.max(16, layout.audioHeight - 8))
    const cy = layout.gripY
    const gx = Math.round(x - gripW / 2)
    const gy = Math.round(cy - gripH / 2)

    ctx.save()
    ctx.beginPath()
    ctx.roundRect(gx, gy, gripW, gripH, 6)
    ctx.fillStyle = palette.selectedAccent
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = palette.halo
    ctx.stroke()

    if (!barline) {
        drawPillGripDots(ctx, gx, gy, gripH, palette.flagPillSelectedText)
        ctx.restore()
        return
    }

    // Chevrons mark a barline that can stretch the grid.
    ctx.strokeStyle = palette.flagPillSelectedText
    ctx.lineWidth = 1.25
    ctx.beginPath()
    ctx.moveTo(gx + 4.5, cy - 3)
    ctx.lineTo(gx + 2.5, cy)
    ctx.lineTo(gx + 4.5, cy + 3)
    ctx.moveTo(gx + gripW - 4.5, cy - 3)
    ctx.lineTo(gx + gripW - 2.5, cy)
    ctx.lineTo(gx + gripW - 4.5, cy + 3)
    ctx.stroke()
    ctx.restore()
}

const drawPillGripDots = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    height: number,
    color: string,
) => {
    ctx.fillStyle = color
    const cy = y + height * 0.5
    for (const dx of [4, 7]) {
        for (const dy of [-3, 0, 3]) {
            ctx.fillRect(x + dx, Math.round(cy + dy - 0.5), 1.5, 1.5)
        }
    }
}

const drawRulerAndFlags = (
    ctx: CanvasRenderingContext2D,
    state: TimelineRenderState,
    anchorTimes: readonly number[],
    layout: TimelineLayout,
    playheadX: number | undefined,
    palette: TimingCanvasPalette,
    fontFamily: string,
) => {
    const { viewport, draft, selection, suggestions, rulerLabels } = state
    const draggable = !state.previewing
    const { rulerTop, rulerHeight } = layout
    ctx.fillStyle = palette.rulerBg
    ctx.fillRect(0, rulerTop, viewport.widthPx, rulerHeight)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(0, rulerTop + rulerHeight - 1, viewport.widthPx, 1)

    const minS = viewport.startS
    const maxS = xToTime(viewport.widthPx, viewport)
    const stepS = pickRulerStepS(viewport.pxPerSecond)
    const firstTick = Math.ceil(minS / stepS - 1e-9) * stepS

    ctx.font = `11px ${fontFamily}`
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'

    ctx.strokeStyle = palette.rulerTick
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let t = firstTick; t <= maxS + 1e-9; t += stepS) {
        const x = Math.round(timeToX(t, viewport)) + 0.5
        ctx.moveTo(x, rulerTop)
        ctx.lineTo(x, rulerTop + 12)
    }
    ctx.stroke()

    ctx.fillStyle = palette.rulerText
    for (let t = firstTick; t <= maxS + 1e-9; t += stepS) {
        const x = Math.round(timeToX(t, viewport))
        if (x < -40 || x > viewport.widthPx - 24) continue
        const label = formatRulerSeconds(t, stepS)
        const labelLeft = x + 4
        const labelRight = labelLeft + ctx.measureText(label).width
        if (playheadX !== undefined && labelRight >= playheadX - 8 && labelLeft <= playheadX + 8)
            continue
        ctx.fillText(label, labelLeft, rulerTop + 2)
    }

    if (playheadX !== undefined && playheadX >= -8 && playheadX <= viewport.widthPx + 8) {
        drawPlayhead(ctx, playheadX, layout, palette)
    }

    ctx.font = `600 11px ${fontFamily}`
    ctx.textBaseline = 'middle'
    const measure = (text: string) => ctx.measureText(text).width

    const labels = layoutLabels(draft, anchorTimes, viewport, measure, {
        rulerTop,
        rulerHeight,
        rulerLabels,
        previewId: !draggable && selection?.kind === 'flag' ? selection.anchorId : undefined,
        draggingId:
            (state.readout || state.loupe) && selection?.kind === 'flag'
                ? selection.anchorId
                : undefined,
    })

    if (suggestions && suggestions.length > 0) {
        const sugLabels = layoutSuggestionLabels(suggestions, viewport, measure, {
            labels,
            rulerTop,
            rulerHeight,
        })
        for (const sug of sugLabels) {
            ctx.save()
            ctx.beginPath()
            ctx.roundRect(sug.x, sug.y, sug.width, sug.height, 9)
            ctx.fillStyle = palette.rulerBg
            ctx.fill()
            ctx.lineWidth = 1.5
            ctx.setLineDash([3, 2])
            ctx.strokeStyle = palette.candidate
            ctx.stroke()
            ctx.setLineDash([])
            ctx.fillStyle = palette.candidate
            ctx.fillText(sug.text, sug.x + 6, sug.y + sug.height * 0.5 + 0.5)
            ctx.restore()
        }
    }

    for (const label of labels) {
        const selected = selection?.kind === 'flag' && selection.anchorId === label.anchorId
        ctx.save()
        ctx.beginPath()
        ctx.roundRect(label.x, label.y, label.width, label.height, 9)
        ctx.fillStyle = selected ? palette.flagPillSelectedBg : palette.flagPillBg
        ctx.fill()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = selected ? palette.selectedAccent : palette.flagLine
        if (selected && !draggable) ctx.setLineDash([4, 3])
        ctx.stroke()

        const textColor = selected ? palette.flagPillSelectedText : palette.flagPillText
        if (draggable)
            drawPillGripDots(
                ctx,
                label.text ? label.x : label.x + 2,
                label.y,
                label.height,
                textColor,
            )
        if (label.text) {
            ctx.fillStyle = textColor
            ctx.fillText(
                label.text,
                label.x + (draggable ? 12 : 10),
                label.y + label.height * 0.5 + 0.5,
            )
        }
        ctx.restore()
    }
}

const drawPlayhead = (
    ctx: CanvasRenderingContext2D,
    x: number,
    layout: TimelineLayout,
    palette: TimingCanvasPalette,
) => {
    const top = layout.rulerTop
    const rx = Math.round(x)
    ctx.save()
    ctx.strokeStyle = palette.halo
    ctx.lineWidth = 4
    ctx.beginPath()
    ctx.moveTo(rx, top)
    ctx.lineTo(rx, layout.noteStripTop)
    traceGridLine(ctx, rx, layout.detectedLaneTop, layout)
    ctx.stroke()

    ctx.strokeStyle = palette.playhead
    ctx.lineWidth = 2
    ctx.stroke()

    // Downward playhead chevron at top of ruler.
    ctx.beginPath()
    ctx.moveTo(rx - 6, top)
    ctx.lineTo(rx + 6, top)
    ctx.lineTo(rx, top + 7)
    ctx.closePath()
    ctx.fillStyle = palette.playhead
    ctx.fill()
    ctx.strokeStyle = palette.halo
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.restore()
}

const drawReadout = (
    ctx: CanvasRenderingContext2D,
    readout: TimelineReadout,
    layout: TimelineLayout,
    palette: TimingCanvasPalette,
    fontFamily: string,
) => {
    const lines = readout.lines
    if (lines.length === 0) return

    ctx.save()
    const lineH = 15
    const padX = 8
    const padY = 5
    let maxW = 0
    for (let i = 0; i < lines.length; i++) {
        ctx.font = i === 0 ? `600 12px ${fontFamily}` : `11px ${fontFamily}`
        const lineW = Math.ceil(ctx.measureText(lines[i] ?? '').width)
        maxW = Math.max(maxW, lineW)
    }

    const pillW = maxW + padX * 2
    const pillH = lines.length === 1 ? 24 : lines.length * lineH + padY * 2
    const pos = computeReadoutPosition(readout.xPx, readout.yPx, pillW, pillH, layout)

    ctx.beginPath()
    ctx.roundRect(pos.x, pos.y, pillW, pillH, lines.length === 1 ? 12 : 8)
    ctx.fillStyle = palette.readoutBg
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = palette.readoutBorder
    ctx.stroke()

    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? ''
        const cy =
            lines.length === 1 ? pos.y + pillH * 0.5 + 0.5 : pos.y + padY + i * lineH + lineH * 0.5
        ctx.font = i === 0 ? `600 12px ${fontFamily}` : `11px ${fontFamily}`
        ctx.fillStyle = i === 0 ? palette.readoutText : palette.rulerText
        ctx.fillText(line, pos.x + padX, cy)
    }
    ctx.restore()
}

/** Renders the Timing Editor Canvas2D timeline back to front. */
export const renderTimeline = (ctx: CanvasRenderingContext2D, state: TimelineRenderState): void => {
    const {
        viewport,
        dpr,
        theme,
        draft,
        playheadS,
        form = 'two',
        pyramid,
        tileCache,
        selection,
        hoveredTarget,
        loopRange,
        suggestions,
        noteBeats,
        previewing = false,
        contextGuideTimeS,
        loupe,
        readout,
        fontFamily = 'system-ui, -apple-system, sans-serif',
    } = state
    if (viewport.widthPx <= 0 || viewport.heightPx <= 0) return

    const palette = getTimingCanvasPalette(theme)
    const layout = computeTimelineLayout(viewport, form)
    const anchorTimes = computeAnchorTimes(draft)

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, viewport.widthPx, viewport.heightPx)

    drawScalogram(ctx, viewport, layout.scalogramTop, layout.scalogramHeight, tileCache, theme)
    drawWaveform(ctx, viewport, layout.waveformTop, layout.waveformHeight, pyramid, palette)

    if (layout.waveformHeight > 0 && layout.scalogramHeight > 0) {
        ctx.fillStyle = palette.waveformDivider
        ctx.fillRect(0, layout.scalogramTop, viewport.widthPx, 1)
    }

    const gridBottom = drawDetectedBeatsLane(ctx, state, layout, palette)

    if (loopRange && loopRange.endS > loopRange.startS) {
        const lx0 = Math.max(0, timeToX(loopRange.startS, viewport))
        const lx1 = Math.min(viewport.widthPx, timeToX(loopRange.endS, viewport))
        if (lx1 > lx0) {
            ctx.fillStyle = palette.loopFill
            ctx.fillRect(lx0, layout.audioTop, lx1 - lx0, layout.audioHeight)
            ctx.fillStyle = palette.loopEdge
            ctx.fillRect(Math.round(lx0), layout.audioTop, 2, layout.audioHeight)
            ctx.fillRect(Math.round(lx1) - 1, layout.audioTop, 2, layout.audioHeight)
        }
    }

    const playheadX = playheadS === undefined ? undefined : timeToX(playheadS, viewport)
    drawBeatGrid(ctx, state, anchorTimes, layout, gridBottom, palette, fontFamily, playheadX)

    if (suggestions && suggestions.length > 0) {
        ctx.save()
        ctx.strokeStyle = palette.candidate
        ctx.lineWidth = 1.5
        ctx.setLineDash([4, 4])
        ctx.beginPath()
        for (const sug of suggestions) {
            const cx = Math.round(timeToX(sug.timeS, viewport)) + 0.5
            if (cx < -2 || cx > viewport.widthPx + 2) continue
            ctx.moveTo(cx, layout.audioTop)
            ctx.lineTo(cx, layout.audioTop + layout.audioHeight)
        }
        ctx.stroke()
        ctx.restore()
    }

    for (let i = 0; i < draft.anchors.length; i++) {
        const fx = Math.round(timeToX(anchorTimes[i] ?? draft.offset, viewport))
        if (fx < -4 || fx > viewport.widthPx + 4) continue
        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 4
        ctx.beginPath()
        traceGridLine(ctx, fx, gridBottom, layout)
        ctx.stroke()

        const selected = selection?.kind === 'flag' && selection.anchorId === draft.anchors[i]?.id
        ctx.strokeStyle = selected ? palette.selectedAccent : palette.flagLine
        ctx.lineWidth = 2
        ctx.stroke()
    }

    if (contextGuideTimeS !== undefined && contextGuideTimeS !== null) {
        const gx = Math.round(timeToX(contextGuideTimeS, viewport)) + 0.5
        if (gx >= -2 && gx <= viewport.widthPx + 2) {
            ctx.save()
            ctx.strokeStyle = palette.contextGuideLine
            ctx.lineWidth = 1.5
            ctx.setLineDash([3, 3])
            ctx.beginPath()
            ctx.moveTo(gx, layout.rulerTop)
            ctx.lineTo(gx, layout.audioTop + layout.audioHeight)
            ctx.stroke()
            ctx.restore()
        }
    }

    drawNoteStrip(
        ctx,
        viewport,
        draft,
        anchorTimes,
        noteBeats,
        layout.noteStripTop,
        layout.noteStripHeight,
        palette,
    )
    drawLoopBar(ctx, viewport, loopRange, layout.loopBarTop, layout.loopBarHeight, palette)

    drawRulerAndFlags(ctx, state, anchorTimes, layout, playheadX, palette, fontFamily)

    // Keep the grip visible when the playhead coincides with the marker.
    let gripX: number | undefined
    if (!previewing && selection) {
        if (selection.kind === 'flag') {
            const idx = draft.anchors.findIndex((a) => a.id === selection.anchorId)
            if (idx >= 0) gripX = timeToX(anchorTimes[idx] ?? draft.offset, viewport)
        } else {
            const resolved = resolveSelectedBarline(draft, selection, anchorTimes, viewport)
            if (resolved && (resolved.barGapPx ?? 0) >= BARLINE_MIN_DRAG_GAP_PX) {
                gripX = timeToX(resolved.timeS, viewport)
            }
        }
    }
    if (gripX !== undefined && gripX >= -24 && gripX <= viewport.widthPx + 24) {
        drawGrip(ctx, gripX, layout, selection?.kind === 'barline', palette)
    }

    if (
        !previewing &&
        hoveredTarget &&
        (hoveredTarget.kind === 'flag' || hoveredTarget.kind === 'barline')
    ) {
        const hoverX = timeToX(hoveredTarget.timeS, viewport)
        if (
            hoverX >= -24 &&
            hoverX <= viewport.widthPx + 24 &&
            (gripX === undefined || Math.abs(hoverX - gripX) > 2)
        ) {
            drawGrip(ctx, hoverX, layout, hoveredTarget.kind === 'barline', palette)
        }
    }

    if (loupe) {
        drawTouchLoupe(ctx, {
            loupe,
            viewport,
            audioTop: layout.audioTop,
            theme,
            palette,
            pyramid,
            tileCache,
            fontFamily,
        })
    } else if (readout) {
        drawReadout(ctx, readout, layout, palette, fontFamily)
    }

    tileCache?.endFrame()
    ctx.restore()
}
