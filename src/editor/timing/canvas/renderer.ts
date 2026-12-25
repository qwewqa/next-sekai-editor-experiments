import type { ReaderV2ChangeCandidate } from '../../../tempoDetect/types'
import type { Theme } from '../../../themes'
import { formatBpm, formatIntegerTime } from '../../../utils/format'
import type { TimingDraft, TimingLoopRange, TimingSelection, TimingViewport } from '../types'
import {
    computeAnchorTimes,
    computeReadoutPosition,
    computeTimelineLayout,
    draftAudioSToBeat,
    draftBeatToAudioS,
    timeToX,
    xToTime,
    type PointerKind,
} from './hitTest'
import { getTimingCanvasPalette, type TimingCanvasPalette } from './palette'
import type { WaveformPyramid } from './pyramid'
import type { ScalogramTileCache } from './tileCache'

export type TimelineReadout = {
    readonly text: string
    readonly xPx: number
    readonly yPx: number
    readonly pointerType: PointerKind
}

export type TimelineRenderState = {
    readonly viewport: TimingViewport
    readonly dpr: number
    readonly theme: Theme
    readonly draft: TimingDraft
    readonly durationS: number
    readonly playheadS: number
    readonly pyramid?: WaveformPyramid
    readonly tileCache?: ScalogramTileCache
    readonly selection?: TimingSelection
    readonly loopRange?: TimingLoopRange | null
    readonly candidates?: readonly ReaderV2ChangeCandidate[]
    /** Sorted ascending chart note beats; shows a 10 px read-only tick strip when non-empty. */
    readonly noteBeats?: readonly number[]
    readonly readout?: TimelineReadout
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

const lowerBound = (arr: readonly number[], target: number): number => {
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

const drawBeatGrid = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    audioTop: number,
    audioBottom: number,
    palette: TimingCanvasPalette,
) => {
    if (!(viewport.pxPerSecond > 0) || draft.anchors.length === 0) return
    const minS = viewport.startS
    const maxS = xToTime(viewport.widthPx, viewport)

    const subXs: number[] = []
    const beatXs: number[] = []
    const barXs: number[] = []

    for (let s = 0; s < draft.anchors.length; s++) {
        const anchor = draft.anchors[s]
        if (!anchor || !(anchor.bpm > 0)) continue
        const nextAnchor = draft.anchors[s + 1]
        const startT = anchorTimes[s] ?? draft.offset
        const endT = nextAnchor ? (anchorTimes[s + 1] ?? maxS) : maxS + 1
        if (endT < minS || startT > maxS) continue

        const beatDur = 60 / anchor.bpm
        const beatPx = beatDur * viewport.pxPerSecond
        const meter = anchor.meter > 0 ? anchor.meter : 4
        const barDur = beatDur * meter
        const barPx = barDur * viewport.pxPerSecond
        const showSubs = beatPx >= 48
        const showBeats = beatPx >= 8
        const barStride = barPx >= 10 ? 1 : Math.max(1, Math.ceil(10 / Math.max(1e-3, barPx)))

        const sectionEndBeat = nextAnchor
            ? nextAnchor.beat
            : anchor.beat + Math.ceil((maxS - startT) / beatDur) + 1
        const minRelBeat = Math.max(0, Math.floor((minS - startT) / beatDur))
        const maxRelBeat = Math.min(
            Math.ceil(sectionEndBeat - anchor.beat),
            Math.ceil((maxS - startT) / beatDur),
        )

        if (showBeats) {
            for (let b = minRelBeat; b <= maxRelBeat; b++) {
                const absBeat = anchor.beat + b
                if (nextAnchor && absBeat >= nextAnchor.beat - 1e-9) break
                const t = startT + b * beatDur
                if (t >= minS - 1e-6 && t <= maxS + 1e-6) {
                    const isBar = b === 0 || Math.abs(b % meter) < 1e-9
                    const x = timeToX(t, viewport)
                    if (isBar) {
                        if (b > 0) barXs.push(x)
                    } else {
                        beatXs.push(x)
                    }
                }
                if (showSubs) {
                    const subT = t + beatDur * 0.5
                    const subBeat = absBeat + 0.5
                    if (
                        (!nextAnchor || subBeat < nextAnchor.beat - 1e-9) &&
                        subT >= minS &&
                        subT <= maxS
                    ) {
                        subXs.push(timeToX(subT, viewport))
                    }
                }
            }
        } else {
            const firstBar = Math.max(1, Math.floor((minS - startT) / barDur))
            const lastBar = nextAnchor
                ? Math.ceil((nextAnchor.beat - anchor.beat) / meter - 1e-9) - 1
                : Math.ceil((maxS - startT) / barDur)
            const alignedStart = Math.max(barStride, Math.floor(firstBar / barStride) * barStride)
            for (let k = alignedStart; k <= lastBar; k += barStride) {
                const t = startT + k * barDur
                if (t < minS || t > maxS) continue
                barXs.push(timeToX(t, viewport))
            }
        }
    }

    if (subXs.length > 0) {
        ctx.strokeStyle = palette.subdivisionLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of subXs) {
            const rx = Math.round(x) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    if (beatXs.length > 0) {
        ctx.strokeStyle = palette.beatLine
        ctx.lineWidth = 1
        ctx.beginPath()
        for (const x of beatXs) {
            const rx = Math.round(x) + 0.5
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }

    if (barXs.length > 0) {
        // Dark ink halo under white barlines preserves contrast over loud scalogram peaks.
        ctx.strokeStyle = palette.halo
        ctx.lineWidth = 3.5
        ctx.beginPath()
        for (const x of barXs) {
            const rx = Math.round(x)
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()

        ctx.strokeStyle = palette.barLine
        ctx.lineWidth = 1.5
        ctx.beginPath()
        for (const x of barXs) {
            const rx = Math.round(x)
            ctx.moveTo(rx, audioTop)
            ctx.lineTo(rx, audioBottom)
        }
        ctx.stroke()
    }
}

const drawNoteStrip = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    noteBeats: readonly number[],
    top: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    if (height <= 0 || noteBeats.length === 0) return
    ctx.fillStyle = palette.noteStripBg
    ctx.fillRect(0, top, viewport.widthPx, height)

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

const drawSelectedGrip = (
    ctx: CanvasRenderingContext2D,
    x: number,
    audioTop: number,
    audioHeight: number,
    palette: TimingCanvasPalette,
) => {
    if (audioHeight < 16) return
    const gripW = 10
    const gripH = Math.min(26, Math.max(14, audioHeight - 8))
    const cy = audioTop + Math.min(28, audioHeight * 0.5)
    const gx = Math.round(x - gripW / 2)
    const gy = Math.round(cy - gripH / 2)

    ctx.save()
    ctx.beginPath()
    ctx.roundRect(gx, gy, gripW, gripH, 5)
    ctx.fillStyle = palette.selectedAccent
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = palette.halo
    ctx.stroke()

    ctx.strokeStyle = palette.flagPillSelectedText
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(gx + 3.5, gy + 5)
    ctx.lineTo(gx + 3.5, gy + gripH - 5)
    ctx.moveTo(gx + 6.5, gy + 5)
    ctx.lineTo(gx + 6.5, gy + gripH - 5)
    ctx.stroke()
    ctx.restore()
}

const drawRulerAndFlags = (
    ctx: CanvasRenderingContext2D,
    viewport: TimingViewport,
    draft: TimingDraft,
    anchorTimes: readonly number[],
    rulerHeight: number,
    playheadX: number,
    selection: TimingSelection | undefined,
    candidates: readonly ReaderV2ChangeCandidate[] | undefined,
    palette: TimingCanvasPalette,
    fontFamily: string,
) => {
    ctx.fillStyle = palette.rulerBg
    ctx.fillRect(0, 0, viewport.widthPx, rulerHeight)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(0, rulerHeight - 1, viewport.widthPx, 1)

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
        ctx.moveTo(x, 0)
        ctx.lineTo(x, 12)
    }
    ctx.stroke()

    ctx.fillStyle = palette.rulerText
    for (let t = firstTick; t <= maxS + 1e-9; t += stepS) {
        const x = Math.round(timeToX(t, viewport))
        if (x < -40 || x > viewport.widthPx - 24) continue
        const label = formatRulerSeconds(t, stepS)
        const labelLeft = x + 4
        const labelRight = labelLeft + ctx.measureText(label).width
        // Hide labels that would collide with the playhead chevron at the top of the ruler.
        if (labelRight >= playheadX - 8 && labelLeft <= playheadX + 8) continue
        ctx.fillText(label, labelLeft, 2)
    }

    // Hollow-diamond unaccepted change candidates in ruler.
    if (candidates && candidates.length > 0) {
        ctx.save()
        ctx.strokeStyle = palette.candidate
        ctx.lineWidth = 1.5
        const cy = rulerHeight - 10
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

    // Draggable BPM / Offset flag pills along lower half of ruler.
    ctx.font = `600 11px ${fontFamily}`
    ctx.textBaseline = 'middle'
    const pillH = 18
    const pillY = Math.max(14, rulerHeight - pillH - 2)
    for (let i = 0; i < draft.anchors.length; i++) {
        const anchor = draft.anchors[i]
        if (!anchor) continue
        const fx = Math.round(timeToX(anchorTimes[i] ?? draft.offset, viewport))
        if (fx < -120 || fx > viewport.widthPx + 40) continue

        const nextFx =
            i + 1 < draft.anchors.length
                ? timeToX(anchorTimes[i + 1] ?? draft.offset, viewport)
                : Infinity
        const compact = nextFx - fx < 84
        const label = compact
            ? formatBpm(anchor.bpm)
            : `${formatBpm(anchor.bpm)} · ${formatBpm(anchor.meter)}/4`
        const textW = ctx.measureText(label).width
        const pillW = Math.ceil(textW) + 12
        const selected = selection?.kind === 'flag' && selection.anchorId === anchor.id

        ctx.save()
        ctx.beginPath()
        ctx.roundRect(fx, pillY, pillW, pillH, 9)
        ctx.fillStyle = selected ? palette.flagPillSelectedBg : palette.flagPillBg
        ctx.fill()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = selected ? palette.selectedAccent : palette.flagLine
        ctx.stroke()

        ctx.fillStyle = selected ? palette.flagPillSelectedText : palette.flagPillText
        ctx.fillText(label, fx + 6, pillY + pillH * 0.5 + 0.5)
        ctx.restore()
    }
}

const drawPlayhead = (
    ctx: CanvasRenderingContext2D,
    x: number,
    height: number,
    palette: TimingCanvasPalette,
) => {
    const rx = Math.round(x)
    ctx.save()
    ctx.strokeStyle = palette.halo
    ctx.lineWidth = 4
    ctx.beginPath()
    ctx.moveTo(rx, 0)
    ctx.lineTo(rx, height)
    ctx.stroke()

    ctx.strokeStyle = palette.playhead
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(rx, 0)
    ctx.lineTo(rx, height)
    ctx.stroke()

    // Downward playhead chevron at ruler top.
    ctx.beginPath()
    ctx.moveTo(rx - 6, 0)
    ctx.lineTo(rx + 6, 0)
    ctx.lineTo(rx, 7)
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
    ctx.save()
    ctx.font = `600 12px ${fontFamily}`
    const pillH = 24
    const pillW = Math.ceil(ctx.measureText(readout.text).width) + 16
    const pos = computeReadoutPosition(
        readout.xPx,
        readout.yPx,
        pillW,
        pillH,
        viewport,
        readout.pointerType,
    )
    ctx.beginPath()
    ctx.roundRect(pos.x, pos.y, pillW, pillH, 12)
    ctx.fillStyle = palette.readoutBg
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = palette.readoutBorder
    ctx.stroke()
    ctx.fillStyle = palette.readoutText
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText(readout.text, pos.x + 8, pos.y + pillH * 0.5 + 0.5)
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
        pyramid,
        tileCache,
        selection,
        loopRange,
        candidates,
        noteBeats,
        readout,
        fontFamily = 'system-ui, -apple-system, sans-serif',
    } = state
    if (viewport.widthPx <= 0 || viewport.heightPx <= 0) return

    const palette = getTimingCanvasPalette(theme)
    const hasNotes = (noteBeats?.length ?? 0) > 0
    const layout = computeTimelineLayout(viewport, hasNotes)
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

    // 4. Active loop range highlight.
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

    // 5. Beat, subdivision, and dark-haloed white barline grid.
    drawBeatGrid(
        ctx,
        viewport,
        draft,
        anchorTimes,
        layout.audioTop,
        layout.audioTop + layout.audioHeight,
        palette,
    )

    // 6. Unaccepted change candidate vertical dashed lines.
    if (candidates && candidates.length > 0) {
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

    // 7. BPM / Offset flag vertical lines.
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

    // 8. Selected target grip handle (44 px touch target, shown only on active selection).
    if (selection) {
        let gripX: number | undefined
        if (selection.kind === 'flag') {
            const idx = draft.anchors.findIndex((a) => a.id === selection.anchorId)
            if (idx >= 0) gripX = timeToX(anchorTimes[idx] ?? draft.offset, viewport)
        } else {
            gripX = timeToX(draftBeatToAudioS(draft, selection.beat, anchorTimes), viewport)
        }
        if (gripX !== undefined && gripX >= -24 && gripX <= viewport.widthPx + 24) {
            drawSelectedGrip(ctx, gripX, layout.audioTop, layout.audioHeight, palette)
        }
    }

    // 9. Optional 10 px read-only chart note ticks strip.
    if (hasNotes && noteBeats) {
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
    }

    // 10. Top 36 px Ruler & Flag pills.
    const playheadX = timeToX(playheadS, viewport)
    drawRulerAndFlags(
        ctx,
        viewport,
        draft,
        anchorTimes,
        layout.rulerHeight,
        playheadX,
        selection,
        candidates,
        palette,
        fontFamily,
    )

    // 11. Playhead.
    if (playheadX >= -8 && playheadX <= viewport.widthPx + 8) {
        drawPlayhead(ctx, playheadX, viewport.heightPx, palette)
    }

    // 12. Live hover / drag readout pill.
    if (readout) {
        drawReadout(ctx, readout, viewport, palette, fontFamily)
    }

    ctx.restore()
}
