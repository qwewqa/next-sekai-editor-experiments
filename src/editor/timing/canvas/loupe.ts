import type { Theme } from '../../../themes'
import type { TimingViewport } from '../types'
import { timeToX, xToTime } from './hitTest'
import type { TimingCanvasPalette } from './palette'
import type { WaveformPyramid } from './pyramid'
import type { ScalogramTileCache } from './tileCache'

export const LOUPE_WIDTH_PX = 144
export const LOUPE_HEIGHT_PX = 88
export const LOUPE_WINDOW_S = 0.16
export const LOUPE_PX_PER_SECOND = LOUPE_WIDTH_PX / LOUPE_WINDOW_S // 900 px/s
export const LOUPE_MARGIN_PX = 8
export const LOUPE_EVADE_MARGIN_PX = 24

export type LoupeSide = 'left' | 'right'

export type LoupePlacement = {
    readonly side: LoupeSide
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
}

export type TimelineLoupeState = {
    /** Current dragged audio timestamp centered in the magnified window. */
    readonly targetTimeS: number
    /** Original audio timestamp when the drag started (drawn as a subtle reference line). */
    readonly originTimeS?: number
    /** Active snap target timestamp when a sound or grid line is captured. */
    readonly snapTimeS?: number
    /** Current finger X in canvas CSS pixels. */
    readonly fingerX: number
    /** Current finger Y in canvas CSS pixels. */
    readonly fingerY: number
    /** Sticky corner side from the previous frame, or undefined on drag start. */
    readonly preferredSide?: LoupeSide
    /** Compact primary readout line shown inside the loupe footer. */
    readonly primaryText: string
    /** Optional secondary readout line (e.g. delta or downstream impact). */
    readonly secondaryText?: string
    /** Optional snap badge label (e.g. "Sound" or "Off Beat"). */
    readonly badge?: string
}

/**
 * Places the 144x88 px touch magnified loupe in the top corner opposite the finger,
 * switching sides only if the finger comes within 24 px of the current loupe box.
 */
export const computeLoupePlacement = (
    fingerX: number,
    fingerY: number,
    viewport: Pick<TimingViewport, 'widthPx' | 'heightPx'>,
    audioTop: number,
    preferredSide?: LoupeSide,
): LoupePlacement => {
    const width = Math.min(LOUPE_WIDTH_PX, Math.max(80, viewport.widthPx - LOUPE_MARGIN_PX * 2))
    const height = Math.min(
        LOUPE_HEIGHT_PX,
        Math.max(56, viewport.heightPx - audioTop - LOUPE_MARGIN_PX * 2),
    )
    const y = Math.max(
        LOUPE_MARGIN_PX,
        Math.min(viewport.heightPx - height - LOUPE_MARGIN_PX, audioTop + LOUPE_MARGIN_PX),
    )

    const initialSide: LoupeSide =
        preferredSide ?? (fingerX < viewport.widthPx * 0.5 ? 'right' : 'left')

    const xFor = (side: LoupeSide) =>
        side === 'left'
            ? LOUPE_MARGIN_PX
            : Math.max(LOUPE_MARGIN_PX, viewport.widthPx - width - LOUPE_MARGIN_PX)

    let side = initialSide
    const curX = xFor(side)
    const nearCur =
        fingerX >= curX - LOUPE_EVADE_MARGIN_PX &&
        fingerX <= curX + width + LOUPE_EVADE_MARGIN_PX &&
        fingerY >= y - LOUPE_EVADE_MARGIN_PX &&
        fingerY <= y + height + LOUPE_EVADE_MARGIN_PX

    if (nearCur) {
        const opposite: LoupeSide = side === 'left' ? 'right' : 'left'
        const oppX = xFor(opposite)
        const nearOpp =
            fingerX >= oppX - LOUPE_EVADE_MARGIN_PX &&
            fingerX <= oppX + width + LOUPE_EVADE_MARGIN_PX &&
            fingerY >= y - LOUPE_EVADE_MARGIN_PX &&
            fingerY <= y + height + LOUPE_EVADE_MARGIN_PX
        if (!nearOpp) side = opposite
    }

    return { side, x: xFor(side), y, width, height }
}

/**
 * Renders the 144x88 px magnified touch loupe (160 ms window at 900 px/s) directly onto
 * the timeline Canvas2D context, including zoomed scalogram and waveform, origin and snap
 * reference lines, center crosshair, and attached readout.
 */
export const drawTouchLoupe = (
    ctx: CanvasRenderingContext2D,
    params: {
        readonly loupe: TimelineLoupeState
        readonly viewport: TimingViewport
        readonly audioTop: number
        readonly theme: Theme
        readonly palette: TimingCanvasPalette
        readonly pyramid?: WaveformPyramid
        readonly tileCache?: ScalogramTileCache
        readonly fontFamily: string
    },
): LoupePlacement => {
    const { loupe, viewport, audioTop, theme, palette, pyramid, tileCache, fontFamily } = params
    const box = computeLoupePlacement(
        loupe.fingerX,
        loupe.fingerY,
        viewport,
        audioTop,
        loupe.preferredSide,
    )

    const footerH = loupe.secondaryText ? 30 : 20
    const audioH = Math.max(24, box.height - footerH)
    const waveH = Math.round(audioH * 0.42)
    const specH = Math.max(0, audioH - waveH)
    const startS = loupe.targetTimeS - (box.width * 0.5) / LOUPE_PX_PER_SECOND
    const localVp: TimingViewport = {
        startS,
        pxPerSecond: LOUPE_PX_PER_SECOND,
        widthPx: box.width,
        heightPx: audioH,
    }

    ctx.save()

    // Outer frame & shadow halo.
    ctx.beginPath()
    ctx.roundRect(box.x, box.y, box.width, box.height, 8)
    ctx.fillStyle = palette.loupeBg
    ctx.fill()

    // Clip inner magnified viewport.
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(box.x, box.y, box.width, box.height, 8)
    ctx.clip()

    // Zoomed scalogram (if tiles are ready); non-destructive so main viewport visibility stays intact.
    if (tileCache && specH > 0) {
        if (tileCache.getTheme() !== theme) tileCache.setTheme(theme)
        const endS = xToTime(box.width, localVp)
        const { firstTile, lastTile, mipLevel } = tileCache.retainRange(
            localVp.startS,
            endS,
            localVp.pxPerSecond,
        )
        const tileDuration = tileCache.tileDuration
        ctx.imageSmoothingEnabled = true
        for (let i = firstTile; i <= lastTile; i++) {
            const tileCanvas = tileCache.getTileCanvas(i, mipLevel)
            if (!tileCanvas) continue
            const x0 = box.x + timeToX(i * tileDuration, localVp)
            const x1 = box.x + timeToX((i + 1) * tileDuration, localVp)
            ctx.drawImage(tileCanvas, x0, box.y + waveH, x1 - x0, specH)
        }
    }

    // Zoomed waveform (top portion of loupe).
    if (waveH > 0) {
        const midY = box.y + waveH * 0.5
        const halfH = Math.max(2, waveH * 0.44)
        ctx.fillStyle = palette.waveformCenterLine
        ctx.fillRect(box.x, Math.round(midY), box.width, 1)

        if (pyramid) {
            const endS = xToTime(box.width, localVp)
            const cols = Math.max(1, Math.floor(box.width))
            const data = pyramid.sampleColumns(localVp.startS, endS, cols)

            ctx.fillStyle = palette.waveformPeak
            for (let x = 0; x < data.count; x++) {
                const hi = data.max[x] ?? 0
                const lo = data.min[x] ?? 0
                if (hi === 0 && lo === 0) continue
                const yTop = midY - hi * halfH
                const yBot = midY - lo * halfH
                ctx.fillRect(box.x + x, yTop, 1, Math.max(1, yBot - yTop))
            }

            ctx.fillStyle = palette.waveformRms
            for (let x = 0; x < data.count; x++) {
                const r = data.rms[x] ?? 0
                if (r <= 1e-4) continue
                ctx.fillRect(box.x + x, midY - r * halfH, 1, Math.max(1, r * 2 * halfH))
            }
        }
    }

    if (waveH > 0 && specH > 0) {
        ctx.fillStyle = palette.waveformDivider
        ctx.fillRect(box.x, box.y + waveH, box.width, 1)
    }

    // Original drag-start position line (dashed).
    if (loupe.originTimeS !== undefined) {
        const ox = box.x + Math.round(timeToX(loupe.originTimeS, localVp)) + 0.5
        if (ox >= box.x && ox <= box.x + box.width) {
            ctx.save()
            ctx.strokeStyle = palette.loupeOriginLine
            ctx.lineWidth = 1
            ctx.setLineDash([3, 3])
            ctx.beginPath()
            ctx.moveTo(ox, box.y)
            ctx.lineTo(ox, box.y + audioH)
            ctx.stroke()
            ctx.restore()
        }
    }

    // Captured snap target line.
    if (loupe.snapTimeS !== undefined) {
        const sx = box.x + Math.round(timeToX(loupe.snapTimeS, localVp))
        if (sx >= box.x && sx <= box.x + box.width) {
            ctx.fillStyle = palette.snapMagnetLine
            ctx.fillRect(sx - 1, box.y, 2, audioH)
        }
    }

    // Center crosshair at targetTimeS.
    const cx = Math.round(box.x + box.width * 0.5)
    ctx.fillStyle = palette.halo
    ctx.fillRect(cx - 1.5, box.y, 3, audioH)
    ctx.fillStyle = palette.selectedAccent
    ctx.fillRect(cx - 0.5, box.y, 1.5, audioH)

    // Optional snap badge in top-right of loupe audio area.
    if (loupe.badge) {
        ctx.font = `600 10px ${fontFamily}`
        const badgeW = Math.ceil(ctx.measureText(loupe.badge).width) + 8
        const badgeH = 14
        const bx = box.x + box.width - badgeW - 4
        const by = box.y + 4
        ctx.beginPath()
        ctx.roundRect(bx, by, badgeW, badgeH, 7)
        ctx.fillStyle = palette.readoutBg
        ctx.fill()
        ctx.fillStyle = palette.snapMagnetLine
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(loupe.badge, bx + 4, by + badgeH * 0.5 + 0.5)
    }

    // Attached readout strip along bottom edge of loupe.
    const footerY = box.y + audioH
    ctx.fillStyle = palette.readoutBg
    ctx.fillRect(box.x, footerY, box.width, footerH)
    ctx.fillStyle = palette.rulerBorder
    ctx.fillRect(box.x, footerY, box.width, 1)

    ctx.fillStyle = palette.readoutText
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = `600 11px ${fontFamily}`
    ctx.fillText(loupe.primaryText, box.x + 6, footerY + (loupe.secondaryText ? 10 : footerH * 0.5))
    if (loupe.secondaryText) {
        ctx.font = `10px ${fontFamily}`
        ctx.fillStyle = palette.rulerText
        ctx.fillText(loupe.secondaryText, box.x + 6, footerY + 22)
    }

    ctx.restore()

    // Crisp outer border over clip edge.
    ctx.beginPath()
    ctx.roundRect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1, 8)
    ctx.lineWidth = 1.5
    ctx.strokeStyle = palette.loupeBorder
    ctx.stroke()

    ctx.restore()
    return box
}
