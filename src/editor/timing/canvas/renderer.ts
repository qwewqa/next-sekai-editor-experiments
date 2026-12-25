import type { ReaderV2ChangeCandidate, ReaderV2WeakRegion } from '../../../tempoDetect/types'
import type { Theme } from '../../../themes'
import { formatIntegerTime } from '../../../utils/format'
import type {
    FitPreview,
    SnapDivision,
    SnapKind,
    TimingDraft,
    TimingHitTarget,
    TimingLayoutForm,
    TimingLoopRange,
    TimingSelection,
    TimingSuggestion,
    TimingViewport,
} from '../types'
import {
    collectDrawnLines,
    computeAnchorTimes,
    computeReadoutPosition,
    computeTimelineLayout,
    draftAudioSToBeat,
    draftBeatToAudioS,
    layoutLabels,
    layoutSuggestionLabels,
    timeToX,
    xToTime,
    type PointerKind,
} from './hitTest'
import { drawTouchLoupe, type TimelineLoupeState } from './loupe'
import { getTimingCanvasPalette, type TimingCanvasPalette } from './palette'
import type { WaveformPyramid } from './pyramid'
import type { ScalogramTileCache } from './tileCache'

export type TimelineReadout = {
    /** Legacy single-line text; used when `lines` is omitted. */
    readonly text: string
    /** Optional compact multi-line readout (up to 3 lines). */
    readonly lines?: readonly string[]
    /** Optional snap status badge shown beside the first line (e.g. "Sound", "Off Beat"). */
    readonly badge?: string
    readonly xPx: number
    readonly yPx: number
    readonly pointerType: PointerKind
}

export type TimelineSnapIndicator = {
    readonly timeS: number
    readonly kind: SnapKind
    readonly badge?: string
}

export type TimelineRenderState = {
    readonly viewport: TimingViewport
    readonly dpr: number
    readonly theme: Theme
    readonly draft: TimingDraft
    readonly durationS: number
    readonly playheadS: number
    readonly form?: TimingLayoutForm
    readonly snapDivision?: SnapDivision
    readonly pyramid?: WaveformPyramid
    readonly tileCache?: ScalogramTileCache
    readonly selection?: TimingSelection
    readonly hoveredTarget?: TimingHitTarget | null
    readonly loopRange?: TimingLoopRange | null
    /** Unified v2 suggestions rendered as dashed outlines & pills. */
    readonly suggestions?: readonly TimingSuggestion[]
    /** Legacy unaccepted candidates rendered as hollow diamonds when `suggestions` is omitted. */
    readonly candidates?: readonly ReaderV2ChangeCandidate[]
    /** Model weak regions rendered with diagonal hatch in the audio lane. */
    readonly weakRegions?: readonly ReaderV2WeakRegion[]
    /** Sorted ascending chart note beats rendered in the reserved note strip. */
    readonly noteBeats?: readonly number[]
    /** Calibrated model beat peak timestamps rendered in the reserved detected-beats lane. */
    readonly beatPeakTimes?: ArrayLike<number>
    /** Calibrated model downbeat peak timestamps rendered taller in the detected-beats lane. */
    readonly barPeakTimes?: ArrayLike<number>
    /** Pending `Fit…` preview drawn as a dashed candidate beat grid. */
    readonly fitPreview?: FitPreview | null
    /** Active sound/grid snap target magnet line shown during drags. */
    readonly snapIndicator?: TimelineSnapIndicator | null
    /** Temporary vertical guide line marking the snapped target while a context menu is open. */
    readonly contextGuideTimeS?: number | null
    /** Touch/pen 144×88 px magnified corner loupe during active handle drags. */
    readonly loupe?: TimelineLoupeState | null
    readonly readout?: TimelineReadout
    readonly offsetLabel?: string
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
    if (timeS < 0) {
        const abs = Math.abs(timeS)
        return stepS < 1
            ? `-${abs.toFixed(stepS < 0.1 ? 2 : 1)}s`
            : `-${formatIntegerTime(Math.round(abs))}`
    }
    if (stepS < 1) {
        const mins = Math.floor(timeS / 60)
        const secs = timeS - mins * 60
        const decimals = stepS < 0.1 ? 2 : 1
        return `${String(mins).padStart(2, '0')}:${secs.toFixed(decimals).padStart(decimals + 3, '0')}`
    }
    return formatIntegerTime(Math.round(timeS))
}

const lowerBound = (arr: ArrayLike<number>, target: number): number => {
    let lo = 0
    let hi = arr.length
    while (lo < hi) {
        const mid = (lo + hi) >> 1
        if ((arr[mid] ?? 0) < target) lo = mid + 1
        else hi = mid
    }
    return lo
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
    tileCache.endFrame()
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
            ctx.strokeStyle = palette.waveformPeak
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

const drawBeatGrid = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    division: SnapDivision,
    audioTop: number,
    audioBottom: number,
    palette: TimingCanvasPalette,
) => {
    const drawn = collectDrawnLines(draft, anchorTimes, viewport, division)

    if (drawn.subdivisions.length > 0) {
        ctx.strokeStyle = palette.subdivisionLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of drawn.subdivisions) {
            const rx = Math.round(x) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    if (drawn.beats.length > 0) {
        ctx.strokeStyle = palette.beatLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of drawn.beats) {
            const rx = Math.round(x) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    if (drawn.bars.length > 0) {
        // Dark ink halo under white barlines preserves contrast over loud scalogram peaks.
        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 3.5
        ctx.beginPath()
        for (const bar of drawn.bars) {
            const rx = Math.round(bar.xPx)
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()

        ctx.strokeStyle = palette.barLine
        ctx.lineWidth = 1.5
        ctx.beginPath()
        for (const bar of drawn.bars) {
            const rx = Math.round(bar.xPx)
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }
}

const drawFitPreviewGrid = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    fitPreview: FitPreview | null | undefined,
    audioTop: number,
    audioBottom: number,
    palette: TimingCanvasPalette,
) => {
    if (!fitPreview) return
    const previewDraft = fitPreview.previewDraft
    const previewTimes = computeAnchorTimes(previewDraft)
    const drawn = collectDrawnLines(previewDraft, previewTimes, viewport, 1)

    const secStartT = previewTimes[fitPreview.sectionIndex] ?? previewDraft.offset
    const secEndT = previewTimes[fitPreview.sectionIndex + 1]
    const minX = timeToX(secStartT, viewport) - 1
    const maxX = secEndT !== undefined ? timeToX(secEndT, viewport) + 1 : viewport.widthPx + 2

    ctx.save()
    ctx.setLineDash([4, 4])

    if (drawn.beats.length > 0) {
        ctx.strokeStyle = palette.fitPreviewLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of drawn.beats) {
            if (x < minX || x > maxX) continue
            const rx = Math.round(x) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    if (drawn.bars.length > 0) {
        ctx.strokeStyle = palette.fitPreviewBarLine
        ctx.lineWidth = 1.5
        ctx.beginPath()
        for (const bar of drawn.bars) {
            if (bar.xPx < minX || bar.xPx > maxX) continue
            const rx = Math.round(bar.xPx) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    // Section start preview marker if section 1 offset changed.
    const startX = Math.round(timeToX(secStartT, viewport)) + 0.5
    if (startX >= -2 && startX <= viewport.widthPx + 2) {
        ctx.strokeStyle = palette.fitPreviewBarLine
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(startX, audioTop)
        ctx.lineTo(startX, audioBottom)
        ctx.stroke()
    }

    ctx.restore()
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
    const startIdx = lowerBound(noteBeats, minBeat)

    ctx.fillStyle = palette.noteTick
    let lastDrawnX = -Infinity
    for (let i = startIdx; i < noteBeats.length; i++) {
        const beat = noteBeats[i]
        if (beat === undefined || beat > maxBeat) break
        const x = Math.round(timeToX(draftBeatToAudioS(draft, beat, anchorTimes), viewport))
        if (x < -2 || x > viewport.widthPx + 2) continue
        if (x === lastDrawnX) continue
        lastDrawnX = x
        ctx.fillRect(x - 1, top + 2, 2, Math.max(2, height - 4))
    }
}

const drawDetectedBeatsLane = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    beatPeakTimes: ArrayLike<number> | undefined,
    barPeakTimes: ArrayLike<number> | undefined,
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    if (height <= 0) return
    ctx.fillStyle = palette.detectedLaneBg
    ctx.fillRect(0, top, viewport.widthPx, height)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(0, top, viewport.widthPx, 1)

    const minS = viewport.startS
    const maxS = xToTime(viewport.widthPx, viewport)

    // Beat peaks: shorter ticks anchored to bottom edge of the lane.
    if (beatPeakTimes && beatPeakTimes.length > 0) {
        const startIdx = lowerBound(beatPeakTimes, minS)
        const beatH = Math.max(2, Math.round(height * 0.55))
        const beatY = top + height - beatH
        ctx.fillStyle = palette.detectedBeatTick
        let lastX = -Infinity
        for (let i = startIdx; i < beatPeakTimes.length; i++) {
            const t = beatPeakTimes[i]
            if (t === undefined || t > maxS) break
            const x = Math.round(timeToX(t, viewport))
            if (x < -2 || x > viewport.widthPx + 2 || x === lastX) continue
            lastX = x
            ctx.fillRect(x, beatY, 1.5, beatH)
        }
    }

    // Downbeat (bar) peaks: taller ticks with distinct top cap.
    if (barPeakTimes && barPeakTimes.length > 0) {
        const startIdx = lowerBound(barPeakTimes, minS)
        const barH = Math.max(3, height - 1)
        const barY = top + height - barH
        ctx.fillStyle = palette.detectedBarTick
        let lastX = -Infinity
        for (let i = startIdx; i < barPeakTimes.length; i++) {
            const t = barPeakTimes[i]
            if (t === undefined || t > maxS) break
            const x = Math.round(timeToX(t, viewport))
            if (x < -2 || x > viewport.widthPx + 2 || x === lastX) continue
            lastX = x
            ctx.fillRect(x - 1, barY, 2, barH)
            ctx.fillRect(x - 2, barY, 4, 1.5)
        }
    }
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

const drawStretchGrip = (
    ctx: CanvasRenderingContext2D,
    x: number,
    audioTop: number,
    audioHeight: number,
    palette: TimingCanvasPalette,
) => {
    if (audioHeight < 16) return
    const gripW = 12
    const gripH = Math.min(28, Math.max(16, audioHeight - 8))
    const cy = audioTop + Math.min(28, audioHeight * 0.5)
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

    // ‹ › horizontal stretch chevrons inside grip.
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
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    rulerTop: number,
    rulerHeight: number,
    playheadX: number,
    selection: TimingSelection | undefined,
    suggestions: readonly TimingSuggestion[] | undefined,
    candidates: readonly ReaderV2ChangeCandidate[] | undefined,
    palette: TimingCanvasPalette,
    offsetLabel: string,
    fontFamily: string,
) => {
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
        if (labelRight >= playheadX - 8 && labelLeft <= playheadX + 8) continue
        ctx.fillText(label, labelLeft, rulerTop + 2)
    }

    ctx.font = `600 11px ${fontFamily}`
    ctx.textBaseline = 'middle'
    const measure = (text: string) => ctx.measureText(text).width

    // Dashed suggestion pills (v2) or hollow diamonds (legacy candidates).
    if (suggestions && suggestions.length > 0) {
        const sugLabels = layoutSuggestionLabels(suggestions, viewport, measure, {
            rulerTop,
            rulerHeight,
        })
        for (const sug of sugLabels) {
            const isSelected = selection?.kind === 'suggestion' && selection.suggestionId === sug.id
            ctx.save()
            ctx.beginPath()
            ctx.roundRect(sug.x, sug.y, sug.width, sug.height, 9)
            ctx.fillStyle = palette.rulerBg
            ctx.fill()
            ctx.lineWidth = 1.5
            ctx.setLineDash([3, 2])
            ctx.strokeStyle = isSelected ? palette.selectedAccent : palette.candidate
            ctx.stroke()
            ctx.setLineDash([])
            ctx.fillStyle = isSelected ? palette.selectedAccent : palette.candidate
            ctx.fillText(sug.text, sug.x + 6, sug.y + sug.height * 0.5 + 0.5)
            ctx.restore()
        }
    } else if (candidates && candidates.length > 0) {
        ctx.save()
        ctx.strokeStyle = palette.candidate
        ctx.lineWidth = 1.5
        const cy = rulerTop + rulerHeight - 10
        const r = 5
        for (const cand of candidates) {
            if (cand.accepted) continue
            const cx = Math.round(timeToX(cand.t_s, viewport))
            if (cx < -10 || cx > viewport.widthPx + 10) continue
            ctx.beginPath()
            ctx.moveTo(cx, cy - r)
            ctx.lineTo(cx + r, cy)
            ctx.lineTo(cx, cy + r)
            ctx.lineTo(cx - r, cy)
            ctx.closePath()
            ctx.fillStyle = palette.rulerBg
            ctx.fill()
            ctx.stroke()
        }
        ctx.restore()
    }

    // Draggable section label pills (Beat drag on Section 2+; Offset drag on Section 1).
    const labels = layoutLabels(draft, anchorTimes, viewport, measure, {
        rulerTop,
        rulerHeight,
        offsetLabel,
    })
    for (const label of labels) {
        const selected = selection?.kind === 'flag' && selection.anchorId === label.anchorId
        ctx.save()
        ctx.beginPath()
        ctx.roundRect(label.x, label.y, label.width, label.height, 9)
        ctx.fillStyle = selected ? palette.flagPillSelectedBg : palette.flagPillBg
        ctx.fill()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = selected ? palette.selectedAccent : palette.flagLine
        ctx.stroke()

        const textColor = selected ? palette.flagPillSelectedText : palette.flagPillText
        drawPillGripDots(ctx, label.x, label.y, label.height, textColor)
        ctx.fillStyle = textColor
        ctx.fillText(label.text, label.x + 12, label.y + label.height * 0.5 + 0.5)
        ctx.restore()
    }
}

const drawPlayhead = (
    ctx: CanvasRenderingContext2D,
    x: number,
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    const rx = Math.round(x)
    ctx.save()
    ctx.strokeStyle = palette.halo
    ctx.lineWidth = 4
    ctx.beginPath()
    ctx.moveTo(rx, top)
    ctx.lineTo(rx, height)
    ctx.stroke()

    ctx.strokeStyle = palette.playhead
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(rx, top)
    ctx.lineTo(rx, height)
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
    viewport: TimingViewport,
    palette: TimingCanvasPalette,
    fontFamily: string,
) => {
    const lines = readout.lines && readout.lines.length > 0 ? readout.lines : [readout.text]
    if (lines.length === 0) return

    ctx.save()
    const lineH = 15
    const padX = 8
    const padY = 5
    const badgeGap = readout.badge ? 6 : 0

    ctx.font = `600 12px ${fontFamily}`
    const badgeW = readout.badge ? Math.ceil(ctx.measureText(readout.badge).width) + 10 : 0
    let maxW = 0
    for (let i = 0; i < lines.length; i++) {
        ctx.font = i === 0 ? `600 12px ${fontFamily}` : `11px ${fontFamily}`
        const lineW = Math.ceil(ctx.measureText(lines[i] ?? '').width)
        const total = i === 0 ? lineW + badgeGap + badgeW : lineW
        if (total > maxW) maxW = total
    }

    const pillW = maxW + padX * 2
    const pillH = lines.length === 1 ? 24 : lines.length * lineH + padY * 2
    const pos = computeReadoutPosition(
        readout.xPx,
        readout.yPx,
        pillW,
        pillH,
        viewport,
        readout.pointerType,
    )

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

        if (i === 0 && readout.badge) {
            const lineW = Math.ceil(ctx.measureText(line).width)
            const bx = pos.x + padX + lineW + badgeGap
            ctx.font = `600 10px ${fontFamily}`
            ctx.fillStyle = palette.snapMagnetLine
            ctx.fillText(readout.badge, bx + 4, cy)
        }
    }
    ctx.restore()
}

/** Renders the complete Timing Editor Canvas2D timeline in canonical back-to-front order. */
export const renderTimeline = (ctx: CanvasRenderingContext2D, state: TimelineRenderState): void => {
    const {
        viewport,
        dpr,
        theme,
        draft,
        playheadS,
        form = 'two',
        snapDivision = 1,
        pyramid,
        tileCache,
        selection,
        hoveredTarget,
        loopRange,
        suggestions,
        candidates,
        weakRegions,
        noteBeats,
        beatPeakTimes,
        barPeakTimes,
        fitPreview,
        snapIndicator,
        contextGuideTimeS,
        loupe,
        readout,
        offsetLabel = 'Offset',
        fontFamily = 'system-ui, -apple-system, sans-serif',
    } = state
    if (viewport.widthPx <= 0 || viewport.heightPx <= 0) return

    const palette = getTimingCanvasPalette(theme)
    const layout = computeTimelineLayout(viewport, form)
    const anchorTimes = computeAnchorTimes(draft)

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    // 1. Solid theme ground.
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, viewport.widthPx, viewport.heightPx)

    // 2. Bottom 65% Scalogram.
    drawScalogram(ctx, viewport, layout.scalogramTop, layout.scalogramHeight, tileCache, theme)

    // 3. Top 35% Bipolar Peak + RMS Waveform (sample-exact polyline below 2 samples/px).
    drawWaveform(ctx, viewport, layout.waveformTop, layout.waveformHeight, pyramid, palette)

    // Waveform / Scalogram horizontal divider.
    if (layout.waveformHeight > 0 && layout.scalogramHeight > 0) {
        ctx.fillStyle = palette.waveformDivider
        ctx.fillRect(0, layout.scalogramTop, viewport.widthPx, 1)
    }

    // 4. Weak regions amber hatch in audio lane.
    drawWeakRegions(ctx, viewport, weakRegions, layout.audioTop, layout.audioHeight, palette)

    // 5. Active loop range highlight in audio lane.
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

    // 6. Beat, subdivision, and dark-haloed white barline grid.
    drawBeatGrid(
        ctx,
        viewport,
        draft,
        anchorTimes,
        snapDivision,
        layout.audioTop,
        layout.audioTop + layout.audioHeight,
        palette,
    )

    // 7. Pending Fit preview dashed grid.
    drawFitPreviewGrid(
        ctx,
        viewport,
        fitPreview,
        layout.audioTop,
        layout.audioTop + layout.audioHeight,
        palette,
    )

    // 8. Unaccepted suggestions (v2) or legacy change candidates vertical dashed lines.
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
    } else if (candidates && candidates.length > 0) {
        ctx.save()
        ctx.strokeStyle = palette.candidate
        ctx.lineWidth = 1.5
        ctx.setLineDash([4, 4])
        ctx.beginPath()
        for (const cand of candidates) {
            if (cand.accepted) continue
            const cx = Math.round(timeToX(cand.t_s, viewport)) + 0.5
            if (cx < -2 || cx > viewport.widthPx + 2) continue
            ctx.moveTo(cx, layout.audioTop)
            ctx.lineTo(cx, layout.audioTop + layout.audioHeight)
        }
        ctx.stroke()
        ctx.restore()
    }

    // 9. Section vertical lines.
    for (let i = 0; i < draft.anchors.length; i++) {
        const fx = Math.round(timeToX(anchorTimes[i] ?? draft.offset, viewport))
        if (fx < -4 || fx > viewport.widthPx + 4) continue
        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 4
        ctx.beginPath()
        ctx.moveTo(fx, layout.audioTop)
        ctx.lineTo(fx, layout.audioTop + layout.audioHeight)
        ctx.stroke()

        const selected = selection?.kind === 'flag' && selection.anchorId === draft.anchors[i]?.id
        ctx.strokeStyle = selected ? palette.selectedAccent : palette.flagLine
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(fx, layout.audioTop)
        ctx.lineTo(fx, layout.audioTop + layout.audioHeight)
        ctx.stroke()
    }

    // 10. Live snap magnet line during drag.
    if (snapIndicator && snapIndicator.kind !== 'none') {
        const sx = Math.round(timeToX(snapIndicator.timeS, viewport))
        if (sx >= -4 && sx <= viewport.widthPx + 4) {
            ctx.save()
            ctx.strokeStyle = palette.halo
            ctx.lineWidth = 4
            ctx.beginPath()
            ctx.moveTo(sx, layout.audioTop)
            ctx.lineTo(sx, layout.audioTop + layout.audioHeight)
            ctx.stroke()

            ctx.strokeStyle = palette.snapMagnetLine
            ctx.lineWidth = 2
            ctx.beginPath()
            ctx.moveTo(sx, layout.audioTop)
            ctx.lineTo(sx, layout.audioTop + layout.audioHeight)
            ctx.stroke()
            ctx.restore()
        }
    }

    // 11. Temporary context-menu target guide line.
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

    // 12. Selected or hovered line/barline stretch grip handle.
    let gripX: number | undefined
    if (selection) {
        if (selection.kind === 'flag') {
            const idx = draft.anchors.findIndex((a) => a.id === selection.anchorId)
            if (idx >= 0) gripX = timeToX(anchorTimes[idx] ?? draft.offset, viewport)
        } else if (selection.kind === 'barline') {
            gripX = timeToX(draftBeatToAudioS(draft, selection.beat, anchorTimes), viewport)
        }
    }
    if (gripX !== undefined && gripX >= -24 && gripX <= viewport.widthPx + 24) {
        drawStretchGrip(ctx, gripX, layout.audioTop, layout.audioHeight, palette)
    }

    if (
        hoveredTarget &&
        ((hoveredTarget.kind === 'flag' && hoveredTarget.part === 'line') ||
            hoveredTarget.kind === 'barline')
    ) {
        const hoverX = timeToX(hoveredTarget.timeS, viewport)
        if (
            hoverX >= -24 &&
            hoverX <= viewport.widthPx + 24 &&
            (gripX === undefined || Math.abs(hoverX - gripX) > 2)
        ) {
            drawStretchGrip(ctx, hoverX, layout.audioTop, layout.audioHeight, palette)
        }
    }

    // 13. Permanently reserved chart note ticks strip & detected-beats lane.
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
    drawDetectedBeatsLane(
        ctx,
        viewport,
        beatPeakTimes,
        barPeakTimes,
        layout.detectedLaneTop,
        layout.detectedLaneHeight,
        palette,
    )

    // 14. Top Loop handle bar + Ruler & section pills.
    drawLoopBar(ctx, viewport, loopRange, layout.loopBarTop, layout.loopBarHeight, palette)

    const playheadX = timeToX(playheadS, viewport)
    drawRulerAndFlags(
        ctx,
        viewport,
        draft,
        anchorTimes,
        layout.rulerTop,
        layout.rulerHeight,
        playheadX,
        selection,
        suggestions,
        candidates,
        palette,
        offsetLabel,
        fontFamily,
    )

    // 15. Playhead.
    if (playheadX >= -8 && playheadX <= viewport.widthPx + 8) {
        drawPlayhead(ctx, playheadX, layout.rulerTop, viewport.heightPx, palette)
    }

    // 16. Touch magnified loupe (takes precedence over floating readout on touch drags).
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
        // 17. Live hover / drag readout pill.
        drawReadout(ctx, readout, viewport, palette, fontFamily)
    }

    ctx.restore()
}
