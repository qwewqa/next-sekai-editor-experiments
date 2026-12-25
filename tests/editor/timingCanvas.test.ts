import assert from 'node:assert/strict'
import test from 'node:test'
import { placePopup } from '../../src/components/placePopup'
import {
    BARLINE_MIN_DRAG_GAP_PX,
    collectDrawnLines,
    computeAnchorTimes,
    computeLoupePlacement,
    computeReadoutPosition,
    computeScrollBounds,
    computeTimelineLayout,
    createScalogramTileCache,
    createWaveformPyramid,
    draftAudioSToBeat,
    draftBeatToAudioS,
    drawTouchLoupe,
    getScalogramLut,
    getTimingCanvasPalette,
    hitTestOverview,
    hitTestTimeline,
    layoutLabels,
    LOUPE_HEIGHT_PX,
    LOUPE_WIDTH_PX,
    pickScalogramMipLevel,
    PYRAMID_BASE_BUCKET,
    rasterizeScalogramTile,
    renderOverview,
    renderTimeline,
    resolveSelectedBarline,
    SCALOGRAM_BIN_COUNT,
    SCALOGRAM_BIN_START,
    TIMELINE_DETECTED_LANE_COMPACT_HEIGHT,
    TIMELINE_DETECTED_LANE_HEIGHT,
    TIMELINE_LOOP_BAR_HEIGHT,
    TIMELINE_NOTE_STRIP_COMPACT_HEIGHT,
    TIMELINE_NOTE_STRIP_HEIGHT,
    TIMELINE_RULER_HEIGHT,
    TOUCH_HIT_RADIUS_PX,
    TOUCH_READOUT_OFFSET_Y_PX,
    unpackRgba,
    type RasterSurface,
} from '../../src/editor/timing/canvas'
import type {
    FitPreview,
    TimingDraft,
    TimingSuggestion,
    TimingViewport,
} from '../../src/editor/timing/types'
import type { ReaderV2WeakRegion } from '../../src/tempoDetect/types'
import { FFT_BINS, FFT_ONSET_BINS } from '../../src/waveform/fft'
import { SPECTRUM_TILE_DURATION, type SpectrumTileConsumer } from '../../src/waveform/queue'
import type { WaveformTilePixels } from '../../src/waveform/tiles'

const relLuminance = (r: number, g: number, b: number) => {
    const lin = (c: number) => {
        const s = c / 255
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

const makeMockAudioBuffer = (channels: Float32Array[], sampleRate = 48_000): AudioBuffer =>
    ({
        sampleRate,
        length: channels[0]?.length ?? 0,
        duration: (channels[0]?.length ?? 0) / sampleRate,
        numberOfChannels: channels.length,
        getChannelData: (ch: number) => channels[ch]!,
    }) as unknown as AudioBuffer

const makeMockCanvasContext = () => {
    const calls: string[] = []
    const ctx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        globalAlpha: 1,
        font: '',
        textBaseline: 'top',
        textAlign: 'left',
        imageSmoothingEnabled: true,
        save: () => calls.push('save'),
        restore: () => calls.push('restore'),
        setTransform: () => calls.push('setTransform'),
        fillRect: () => calls.push('fillRect'),
        strokeRect: () => calls.push('strokeRect'),
        beginPath: () => calls.push('beginPath'),
        closePath: () => calls.push('closePath'),
        rect: () => calls.push('rect'),
        roundRect: () => calls.push('roundRect'),
        clip: () => calls.push('clip'),
        moveTo: () => calls.push('moveTo'),
        lineTo: () => calls.push('lineTo'),
        stroke: () => calls.push('stroke'),
        fill: () => calls.push('fill'),
        setLineDash: () => calls.push('setLineDash'),
        drawImage: () => calls.push('drawImage'),
        fillText: () => calls.push('fillText'),
        measureText: (text: string) => ({ width: text.length * 7 }),
    }
    return { ctx: ctx as unknown as CanvasRenderingContext2D, calls }
}

test('placePopup clamps within viewport, flips above when tight below, and handles beside/scroll', () => {
    const vp = { width: 800, height: 600 }

    // Fits below, end-aligned to anchor.right.
    const below = placePopup(
        { left: 500, right: 540, top: 100, bottom: 136 },
        { width: 200, height: 180 },
        vp,
    )
    assert.equal(below.left, 340)
    assert.equal(below.top, 140)
    assert.equal(below.maxHeight, undefined)

    // Flips above when room below is insufficient.
    const above = placePopup(
        { left: 500, right: 540, top: 500, bottom: 536 },
        { width: 200, height: 180 },
        vp,
    )
    assert.equal(above.top, 500 - 4 - 180)
    assert.equal(above.maxHeight, undefined)

    // Clamps horizontally inside 8px margins when start-aligned near right edge.
    const clamped = placePopup(
        { left: 720, right: 760, top: 100, bottom: 136 },
        { width: 200, height: 120 },
        vp,
        { align: 'start' },
    )
    assert.equal(clamped.left, 800 - 8 - 200)

    // Opens beside right when requested and room permits.
    const beside = placePopup(
        { left: 20, right: 60, top: 100, bottom: 136 },
        { width: 200, height: 180 },
        vp,
        { beside: 'right' },
    )
    assert.equal(beside.left, 64)
    assert.equal(beside.top, 100)

    // Scrolls on roomier side when taller than both above and below.
    const scroll = placePopup(
        { left: 300, right: 340, top: 200, bottom: 236 },
        { width: 200, height: 500 },
        vp,
    )
    assert.equal(scroll.top, 240)
    assert.equal(scroll.maxHeight, 600 - 8 - 236 - 4)
})

test('palette LUTs match theme backgrounds, cap luminance <= 0.56, and never use change orange', () => {
    for (const theme of ['dark', 'light'] as const) {
        const lut = getScalogramLut(theme)
        const palette = getTimingCanvasPalette(theme)
        assert.equal(lut.length, 256)

        // Silence stop equals exact theme --color-bg.
        const [r0, g0, b0, a0] = unpackRgba(lut[0]!)
        assert.equal(a0, 255)
        if (theme === 'dark') assert.deepEqual([r0, g0, b0], [35, 37, 57])
        else assert.deepEqual([r0, g0, b0], [64, 68, 100])

        // Peak stop is capped well below white so white grid lines remain high-contrast.
        let maxY = 0
        for (let i = 0; i < 256; i++) {
            const [r, g, b, a] = unpackRgba(lut[i]!)
            assert.equal(a, 255)
            maxY = Math.max(maxY, relLuminance(r, g, b))
        }
        assert.ok(maxY <= 0.57, `${theme} LUT peak luminance ${maxY} must stay <= 0.57`)
        assert.ok(maxY >= 0.52, `${theme} LUT peak luminance ${maxY} should use dynamic range`)

        // History change orange (#ff9b42) must never appear in timing palette.
        for (const value of Object.values(palette)) {
            assert.notEqual(value.toLowerCase(), '#ff9b42')
        }
    }
})

test('waveform pyramid preserves stereo peaks, RMS, multi-level reduction, and sample-exact zoom', () => {
    const sampleRate = 48_000
    const length = PYRAMID_BASE_BUCKET * 200 // ~1.067 s, builds multiple pyramid levels
    const left = new Float32Array(length)
    const right = new Float32Array(length)
    left[PYRAMID_BASE_BUCKET * 10 + 17] = 1.0
    right[PYRAMID_BASE_BUCKET * 10 + 17] = 0.6 // mono mean = +0.8
    left[PYRAMID_BASE_BUCKET * 100 + 3] = -0.6
    right[PYRAMID_BASE_BUCKET * 100 + 3] = -0.6 // mono mean = -0.6

    const pyramid = createWaveformPyramid(makeMockAudioBuffer([left, right], sampleRate))
    assert.equal(pyramid.sampleRate, sampleRate)
    assert.ok(pyramid.levels.length >= 2)
    assert.ok(Math.abs(pyramid.levels[0]!.max[10]! - 0.8) < 1e-6)
    assert.ok(Math.abs(pyramid.levels[0]!.min[100]! - -0.6) < 1e-6)

    const cols = pyramid.sampleColumns(0, pyramid.durationS, 50)
    assert.equal(cols.count, 50)
    let globalMax = -Infinity
    let globalMin = Infinity
    for (let i = 0; i < cols.count; i++) {
        if (cols.max[i]! > globalMax) globalMax = cols.max[i]!
        if (cols.min[i]! < globalMin) globalMin = cols.min[i]!
    }
    assert.ok(Math.abs(globalMax - 0.8) < 1e-6)
    assert.ok(Math.abs(globalMin - -0.6) < 1e-6)

    assert.equal(pyramid.isSampleExactZoom(sampleRate / 2), false)
    assert.equal(pyramid.isSampleExactZoom(sampleRate / 2 + 1), true)

    const peakTimeS = (PYRAMID_BASE_BUCKET * 10 + 17) / sampleRate
    const slice = pyramid.sampleExact(peakTimeS - 0.001, peakTimeS + 0.001)
    const peakIndex = PYRAMID_BASE_BUCKET * 10 + 17 - slice.startSample
    assert.ok(peakIndex >= 0 && peakIndex < slice.samples.length)
    assert.ok(Math.abs(slice.samples[peakIndex]! - 0.8) < 1e-6)
})

test('scalogram rasterizer skips onset bins 0..3, maps bins 4..127 bottom-to-top, and caches with LRU', () => {
    const height = 8
    const alpha = new Uint8Array(FFT_BINS * height)
    for (let y = 0; y < height; y++) {
        for (let b = 0; b < FFT_ONSET_BINS; b++) alpha[y * FFT_BINS + b] = 255
    }
    alpha[(height - 1) * FFT_BINS + (FFT_BINS - 1)] = 200
    alpha[0 * FFT_BINS + SCALOGRAM_BIN_START] = 100

    const tile: WaveformTilePixels = { width: FFT_BINS, height, alpha }
    const darkLut = getScalogramLut('dark')
    const raster = rasterizeScalogramTile(tile, darkLut)
    assert.equal(raster.width, height)
    assert.equal(raster.height, SCALOGRAM_BIN_COUNT)

    const px32 = new Uint32Array(raster.rgba.buffer)
    assert.equal(px32[0 * raster.width + 0], darkLut[200])
    assert.equal(px32[(SCALOGRAM_BIN_COUNT - 1) * raster.width + (height - 1)], darkLut[100])
    assert.equal(px32[0 * raster.width + 1], darkLut[0])
    assert.equal(px32[(SCALOGRAM_BIN_COUNT - 1) * raster.width + 0], darkLut[0])

    assert.equal(pickScalogramMipLevel(200), 0)
    assert.equal(pickScalogramMipLevel(100), 1)
    assert.equal(pickScalogramMipLevel(50), 2)
    assert.equal(pickScalogramMipLevel(25), 3)
    assert.equal(pickScalogramMipLevel(10), 4)

    const tiles: WaveformTilePixels[] = Array.from({ length: 4 }, () => ({
        width: FFT_BINS,
        height: 16,
        alpha: new Uint8Array(FFT_BINS * 16),
    }))
    let disposedSurfaces = 0
    const mockConsumer: SpectrumTileConsumer = {
        tileCount: tiles.length,
        tileDuration: SPECTRUM_TILE_DURATION,
        width: FFT_BINS,
        height: 16,
        getTile: (i) => tiles[i],
        prioritize: () => {},
        waitForTile: (i) => Promise.resolve(tiles[i]!),
        onTile: () => () => {},
        release: () => {},
    }
    const oneTileBytes = 16 * SCALOGRAM_BIN_COUNT * 4
    const cache = createScalogramTileCache(makeMockAudioBuffer([new Float32Array(100)]), {
        theme: 'dark',
        maxBytes: oneTileBytes * 2,
        consumer: mockConsumer,
        createSurface: (w, h): RasterSurface => {
            const fake = { width: w, height: h } as HTMLCanvasElement
            return {
                width: w,
                height: h,
                canvas: fake,
                putPixels: () => {},
                dispose: () => {
                    disposedSurfaces++
                },
            }
        },
    })

    let frame = cache.beginFrame(0, 15, 200)
    assert.equal(frame.firstTile, 0)
    assert.equal(frame.lastTile, 1)
    assert.ok(cache.getTileCanvas(0, frame.mipLevel))
    assert.ok(cache.getTileCanvas(1, frame.mipLevel))
    cache.endFrame()
    assert.equal(cache.getCacheSize(), 2)
    assert.equal(cache.getCacheBytes(), oneTileBytes * 2)

    frame = cache.beginFrame(20, 35, 200)
    assert.ok(cache.getTileCanvas(2, frame.mipLevel))
    assert.ok(cache.getTileCanvas(3, frame.mipLevel))
    cache.endFrame()
    assert.equal(cache.getCacheSize(), 2)
    assert.equal(disposedSurfaces, 2)

    cache.setTheme('light')
    assert.equal(cache.getTheme(), 'light')
    assert.equal(cache.getCacheSize(), 0)
    assert.equal(cache.getCacheBytes(), 0)
    assert.equal(disposedSurfaces, 4)

    cache.dispose()
    assert.equal(cache.getTileCanvas(0, 0), undefined)
})

test('computeTimelineLayout reserves fixed lanes per form with zero geometry shift', () => {
    const viewport = { widthPx: 800, heightPx: 300 }

    const two = computeTimelineLayout(viewport, 'two')
    assert.equal(two.loopBarHeight, TIMELINE_LOOP_BAR_HEIGHT)
    assert.equal(two.rulerTop, TIMELINE_LOOP_BAR_HEIGHT)
    assert.equal(two.rulerHeight, TIMELINE_RULER_HEIGHT)
    assert.equal(two.noteStripHeight, TIMELINE_NOTE_STRIP_HEIGHT)
    assert.equal(two.detectedLaneHeight, TIMELINE_DETECTED_LANE_HEIGHT)
    assert.equal(
        two.loopBarHeight +
            two.rulerHeight +
            two.noteStripHeight +
            two.audioHeight +
            two.detectedLaneHeight,
        viewport.heightPx,
    )
    assert.equal(two.waveformHeight + two.scalogramHeight, two.audioHeight)
    assert.equal(two.detectedLaneTop, two.audioTop + two.audioHeight)

    for (const form of ['one', 'land', 'short'] as const) {
        const compact = computeTimelineLayout(viewport, form)
        assert.equal(compact.noteStripHeight, TIMELINE_NOTE_STRIP_COMPACT_HEIGHT)
        assert.equal(compact.detectedLaneHeight, TIMELINE_DETECTED_LANE_COMPACT_HEIGHT)
        assert.equal(compact.audioHeight, viewport.heightPx - 64)
    }
})

test('hitTest separates full label pill (Beat) from vertical line (Time) and guards zoomed-out barlines', () => {
    const draft: TimingDraft = {
        offset: 1.0,
        anchors: [
            { id: 'a0', beat: 0, bpm: 120, meter: 4 },
            { id: 'a1', beat: 8, bpm: 150, meter: 4 }, // starts at t = 1 + 8*0.5 = 5.0 s
        ],
    }
    const viewport: TimingViewport = {
        startS: 0,
        pxPerSecond: 100,
        widthPx: 800,
        heightPx: 280,
    }
    const layout = computeTimelineLayout(viewport, 'two')
    const anchorTimes = computeAnchorTimes(draft)
    assert.deepEqual(anchorTimes, [1.0, 5.0])
    assert.ok(Math.abs(draftBeatToAudioS(draft, -2, anchorTimes) - 0.0) < 1e-9)
    assert.ok(Math.abs(draftAudioSToBeat(draft, 0.0, anchorTimes) - -2) < 1e-9)

    const bounds = computeScrollBounds(120, -3.5, 100)
    assert.ok(bounds.minS <= -5.0)
    assert.ok(bounds.maxS >= 121.5)

    // Full drawn label pill hit-box: clicking near the right edge of Section 2's pill hits part='label'.
    const labels = layoutLabels(draft, anchorTimes, viewport)
    const sec2Label = labels[1]!
    assert.ok(sec2Label.width >= 40)
    const rightEndHit = hitTestTimeline({
        xPx: sec2Label.x + sec2Label.width - 2,
        yPx: sec2Label.y + sec2Label.height / 2,
        pointerType: 'mouse',
        mode: 'drag',
        viewport,
        draft,
    })
    assert.equal(rightEndHit.kind, 'flag')
    if (rightEndHit.kind === 'flag') {
        assert.equal(rightEndHit.anchorId, 'a1')
        assert.equal(rightEndHit.part, 'label')
    }

    // Dragging the vertical marker line in the audio lane hits part='line' (Time edit).
    const lineHit = hitTestTimeline({
        xPx: 500,
        yPx: layout.audioTop + 60,
        pointerType: 'mouse',
        mode: 'drag',
        viewport,
        draft,
    })
    assert.equal(lineHit.kind, 'flag')
    if (lineHit.kind === 'flag') {
        assert.equal(lineHit.anchorId, 'a1')
        assert.equal(lineHit.part, 'line')
    }

    // Loop handles in top loop bar.
    const loopHit = hitTestTimeline({
        xPx: 202,
        yPx: 6,
        pointerType: 'mouse',
        mode: 'drag',
        viewport,
        draft,
        loopRange: { startS: 2.0, endS: 4.0 },
    })
    assert.equal(loopHit.kind, 'loop-handle')
    if (loopHit.kind === 'loop-handle') assert.equal(loopHit.edge, 'start')

    // Suggestion pill hit in ruler.
    const suggestions: TimingSuggestion[] = [
        {
            id: 'sug-1',
            source: 'candidate',
            timeS: 3.0,
            bpm: 140,
            meter: 4,
            previousBpm: 120,
            confidence: 0.9,
        },
    ]
    const sugHit = hitTestTimeline({
        xPx: 315,
        yPx: layout.rulerTop + 26,
        pointerType: 'mouse',
        mode: 'tap',
        viewport,
        draft,
        suggestions,
    })
    assert.equal(sugHit.kind, 'suggestion')
    if (sugHit.kind === 'suggestion') assert.equal(sugHit.suggestionId, 'sug-1')

    // Zoomed-in barline (gap = 200 px >= 24 px) is hit-testable by mouse drag.
    const mouseBarDrag = hitTestTimeline({
        xPx: 300, // beat 4 -> t = 3.0 s
        yPx: layout.audioTop + 80,
        pointerType: 'mouse',
        mode: 'drag',
        viewport,
        draft,
    })
    assert.equal(mouseBarDrag.kind, 'barline')

    // Zoomed-out pan (bar gap < 24 px) NEVER hits a barline and always pans.
    const zoomedOutVp: TimingViewport = {
        startS: 0,
        pxPerSecond: 6, // 120 BPM 4/4 bar = 2s -> 12 px (< 24 px minimum)
        widthPx: 800,
        heightPx: 280,
    }
    const drawnZoomedOut = collectDrawnLines(draft, anchorTimes, zoomedOutVp)
    assert.ok(drawnZoomedOut.bars.every((b) => b.barGapPx < BARLINE_MIN_DRAG_GAP_PX))
    const zoomedOutDrag = hitTestTimeline({
        xPx: 18, // t = 3.0 s (barline at beat 4)
        yPx: layout.audioTop + 80,
        pointerType: 'mouse',
        mode: 'drag',
        viewport: zoomedOutVp,
        draft,
    })
    assert.equal(zoomedOutDrag.kind, 'pan')

    // Touch drag on unselected audio lane or unselected label ALWAYS pans.
    const bodyTouchDrag = hitTestTimeline({
        xPx: 300,
        yPx: layout.audioTop + 80,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
    })
    assert.equal(bodyTouchDrag.kind, 'pan')

    const unselectedLabelTouchDrag = hitTestTimeline({
        xPx: sec2Label.x + 10,
        yPx: sec2Label.y + 8,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
    })
    assert.equal(unselectedLabelTouchDrag.kind, 'pan')

    // Touch tap on unselected label selects it (returns flag label).
    const unselectedLabelTouchTap = hitTestTimeline({
        xPx: sec2Label.x + 10,
        yPx: sec2Label.y + 8,
        pointerType: 'touch',
        mode: 'tap',
        viewport,
        draft,
    })
    assert.equal(unselectedLabelTouchTap.kind, 'flag')
    if (unselectedLabelTouchTap.kind === 'flag') assert.equal(unselectedLabelTouchTap.part, 'label')

    // Touch drag on SELECTED barline grip or SELECTED flag label DOES grab it.
    const gripTouchDrag = hitTestTimeline({
        xPx: 300 + 12,
        yPx: layout.audioTop + 28,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
        selection: { kind: 'barline', sectionIndex: 0, beat: 4 },
    })
    assert.equal(gripTouchDrag.kind, 'barline')

    const selectedLabelTouchDrag = hitTestTimeline({
        xPx: sec2Label.x + 10,
        yPx: sec2Label.y + 8,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
        selection: { kind: 'flag', anchorId: 'a1' },
    })
    assert.equal(selectedLabelTouchDrag.kind, 'flag')
    if (selectedLabelTouchDrag.kind === 'flag') {
        assert.equal(selectedLabelTouchDrag.part, 'label')
    }

    // Overview hit-test distinguishes viewport box vs track outside box.
    assert.equal(hitTestOverview(20, 400, 100, viewport).kind, 'overview-viewport')
    assert.equal(hitTestOverview(350, 400, 100, viewport).kind, 'overview-track')

    // Touch readout sits 40px above finger and stays clamped within canvas.
    const touchPos = computeReadoutPosition(200, 150, 80, 24, viewport, 'touch')
    assert.equal(touchPos.y, 150 - TOUCH_READOUT_OFFSET_Y_PX - 24)
    const clampedPos = computeReadoutPosition(5, 10, 80, 24, viewport, 'touch')
    assert.ok(clampedPos.x >= 4 && clampedPos.y >= 4)
    assert.equal(TOUCH_HIT_RADIUS_PX, 22)
})

test('barline hit-testing clamps touch radius, picks nearest line, and guards zoomed-out/stale grips', () => {
    const draft: TimingDraft = {
        offset: 0,
        anchors: [
            { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // bar = 2.0 s; bar 2 at beat 4 = 2.0 s
            { id: 'a1', beat: 8, bpm: 120, meter: 4 }, // starts at 4.0 s
        ],
    }

    // 1. resolveSelectedBarline validates interior bar boundaries and rejects stale selections.
    const valid = resolveSelectedBarline(draft, { kind: 'barline', sectionIndex: 0, beat: 4 })
    assert.ok(valid)
    assert.equal(valid.timeS, 2.0)
    assert.equal(resolveSelectedBarline(draft, { kind: 'barline', sectionIndex: 0, beat: 3 }), null)
    assert.equal(resolveSelectedBarline(draft, { kind: 'barline', sectionIndex: 0, beat: 8 }), null)
    assert.equal(resolveSelectedBarline(draft, { kind: 'barline', sectionIndex: 5, beat: 4 }), null)
    const meterChangedDraft: TimingDraft = {
        offset: 0,
        anchors: [
            { id: 'a0', beat: 0, bpm: 120, meter: 3 },
            { id: 'a1', beat: 8, bpm: 120, meter: 4 },
        ],
    }
    assert.equal(
        resolveSelectedBarline(meterChangedDraft, { kind: 'barline', sectionIndex: 0, beat: 4 }),
        null,
    )

    // 2. Zoomed-out (< 24 px bar gap) hides/disables an ALREADY-SELECTED barline grip so drag pans.
    const zoomedOutVp: TimingViewport = {
        startS: 0,
        pxPerSecond: 6, // 2s bar = 12 px < 24 px
        widthPx: 800,
        heightPx: 280,
    }
    const zoomedOutLayout = computeTimelineLayout(zoomedOutVp, 'two')
    const gripY = zoomedOutLayout.audioTop + 28
    for (const pointerType of ['mouse', 'touch'] as const) {
        const res = hitTestTimeline({
            xPx: 12, // t = 2.0 s (selected barline at beat 4)
            yPx: gripY,
            pointerType,
            mode: 'drag',
            viewport: zoomedOutVp,
            draft,
            selection: { kind: 'barline', sectionIndex: 0, beat: 4 },
        })
        assert.equal(res.kind, 'pan')
    }

    // 3. Touch barline hit radius clamps to barGapPx / 4 so tight bar spacings (24..44 px) leave
    //    the midpoint open for free seeking instead of blocking 100% of the audio lane.
    const tightVp: TimingViewport = {
        startS: 0,
        pxPerSecond: 16, // 2s bar = 32 px -> clamped barRadius = 8 px
        widthPx: 800,
        heightPx: 280,
    }
    const tightLayout = computeTimelineLayout(tightVp, 'two')
    // Bar 2 at t = 2.0 s (x = 32 px), Section 2 at t = 4.0 s (x = 64 px); Bar 2 of Sec 2 at t = 6.0 s (x = 96 px), Bar 3 at t = 8.0 s (x = 128 px).
    const onBarTouchTap = hitTestTimeline({
        xPx: 96 + 4,
        yPx: tightLayout.audioTop + 80,
        pointerType: 'touch',
        mode: 'tap',
        viewport: tightVp,
        draft,
    })
    assert.equal(onBarTouchTap.kind, 'barline')
    const midBarsTouchTap = hitTestTimeline({
        xPx: 112, // midpoint between x=96 and x=128 (16 px from each > 8 px clamped radius)
        yPx: tightLayout.audioTop + 80,
        pointerType: 'touch',
        mode: 'tap',
        viewport: tightVp,
        draft,
    })
    assert.equal(midBarsTouchTap.kind, 'playhead')

    // 4. Nearest-line comparison: on touch, a closer barline beats a farther section line within 22 px.
    const closeSecDraft: TimingDraft = {
        offset: 0,
        anchors: [
            { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // bar at beat 4 -> t = 2.0 s (x = 64 px at 32 px/s? wait: at 15 px/s -> 30 px)
            { id: 'a1', beat: 5, bpm: 120, meter: 4 }, // section line at t = 2.5 s
        ],
    }
    const closeVp: TimingViewport = {
        startS: 0,
        pxPerSecond: 16, // barGap = 32 px (barRadius = 8 px), bar at x=32, section line at x=40 (8 px apart)
        widthPx: 800,
        heightPx: 280,
    }
    const nearBarHit = hitTestTimeline({
        xPx: 33, // 1 px from barline (32), 7 px from section line (40)
        yPx: tightLayout.audioTop + 80,
        pointerType: 'touch',
        mode: 'tap',
        viewport: closeVp,
        draft: closeSecDraft,
    })
    assert.equal(nearBarHit.kind, 'barline')

    // Exact midpoint tie (x = 36, 4 px from both): favors section line unless barline is selected.
    const tieDefault = hitTestTimeline({
        xPx: 36,
        yPx: tightLayout.audioTop + 80,
        pointerType: 'touch',
        mode: 'tap',
        viewport: closeVp,
        draft: closeSecDraft,
    })
    assert.equal(tieDefault.kind, 'flag')
    const tieSelectedBar = hitTestTimeline({
        xPx: 36,
        yPx: tightLayout.audioTop + 80,
        pointerType: 'touch',
        mode: 'tap',
        viewport: closeVp,
        draft: closeSecDraft,
        selection: { kind: 'barline', sectionIndex: 0, beat: 4 },
    })
    assert.equal(tieSelectedBar.kind, 'barline')
})

test('touch magnified loupe places in opposite corner, evades finger within 24 px, and draws cleanly', () => {
    const vp = { widthPx: 374, heightPx: 260 }
    const audioTop = 56

    // Finger on left half -> loupe spawns in top-right corner.
    const initial = computeLoupePlacement(80, 160, vp, audioTop)
    assert.equal(initial.side, 'right')
    assert.equal(initial.width, LOUPE_WIDTH_PX)
    assert.equal(initial.height, LOUPE_HEIGHT_PX)
    assert.equal(initial.x, vp.widthPx - LOUPE_WIDTH_PX - 8)
    assert.equal(initial.y, audioTop + 8)

    // Moving finger to right half (still far below loupe) keeps sticky right side.
    const sticky = computeLoupePlacement(280, 230, vp, audioTop, initial.side)
    assert.equal(sticky.side, 'right')

    // Moving finger within 24 px of loupe flips it to the left corner.
    const flipped = computeLoupePlacement(
        initial.x - 10,
        initial.y + 20,
        vp,
        audioTop,
        initial.side,
    )
    assert.equal(flipped.side, 'left')
    assert.equal(flipped.x, 8)

    const pyramid = createWaveformPyramid(
        makeMockAudioBuffer([
            Float32Array.from({ length: 48_000 * 2 }, (_, i) => Math.sin(i * 0.04)),
        ]),
    )
    const mock = makeMockCanvasContext()
    const drawnBox = drawTouchLoupe(mock.ctx, {
        loupe: {
            targetTimeS: 1.0,
            originTimeS: 0.98,
            snapTimeS: 1.005,
            fingerX: 80,
            fingerY: 160,
            primaryText: '140.00 BPM',
            secondaryText: '+12.4 ms',
            badge: 'Sound',
        },
        viewport: { startS: 0, pxPerSecond: 100, ...vp },
        audioTop,
        theme: 'dark',
        palette: getTimingCanvasPalette('dark'),
        pyramid,
        fontFamily: 'sans-serif',
    })
    assert.equal(drawnBox.side, 'right')
    assert.ok(mock.calls.includes('roundRect'))
    assert.ok(mock.calls.includes('fillText'))

    // Non-destructive loupe tile read must neither re-prioritize the queue nor evict main viewport tiles.
    const tiles: WaveformTilePixels[] = Array.from({ length: 4 }, () => ({
        width: FFT_BINS,
        height: 16,
        alpha: new Uint8Array(FFT_BINS * 16),
    }))
    let prioritizeCount = 0
    let disposedCount = 0
    const mockConsumer: SpectrumTileConsumer = {
        tileCount: tiles.length,
        tileDuration: SPECTRUM_TILE_DURATION,
        width: FFT_BINS,
        height: 16,
        getTile: (i) => tiles[i],
        prioritize: () => {
            prioritizeCount++
        },
        waitForTile: (i) => Promise.resolve(tiles[i]!),
        onTile: () => () => {},
        release: () => {},
    }
    const oneTileBytes = 16 * SCALOGRAM_BIN_COUNT * 4
    const tileCache = createScalogramTileCache(makeMockAudioBuffer([new Float32Array(100)]), {
        theme: 'dark',
        maxBytes: oneTileBytes * 2,
        consumer: mockConsumer,
        createSurface: (w, h): RasterSurface => {
            const fake = { width: w, height: h } as HTMLCanvasElement
            return {
                width: w,
                height: h,
                canvas: fake,
                putPixels: () => {},
                dispose: () => {
                    disposedCount++
                },
            }
        },
    })
    const mainFrame = tileCache.beginFrame(0, 15, 200)
    assert.ok(tileCache.getTileCanvas(0, mainFrame.mipLevel))
    assert.ok(tileCache.getTileCanvas(1, mainFrame.mipLevel))
    tileCache.endFrame()
    const prioritizeBeforeLoupe = prioritizeCount
    const loupeMock = makeMockCanvasContext()
    drawTouchLoupe(loupeMock.ctx, {
        loupe: {
            targetTimeS: 22.0,
            fingerX: 80,
            fingerY: 160,
            primaryText: '120 BPM',
        },
        viewport: { startS: 0, pxPerSecond: 100, ...vp },
        audioTop,
        theme: 'dark',
        palette: getTimingCanvasPalette('dark'),
        pyramid,
        tileCache,
        fontFamily: 'sans-serif',
    })
    assert.equal(prioritizeCount, prioritizeBeforeLoupe)
    assert.equal(disposedCount, 0)
    assert.ok(loupeMock.calls.includes('drawImage'))
    tileCache.dispose()
})

test('renderTimeline and renderOverview draw all v2 lanes, Fit preview, suggestions, snap magnet, and loupe', () => {
    const draft: TimingDraft = {
        offset: 0.5,
        anchors: [
            { id: 'a0', beat: 0, bpm: 120, meter: 4 },
            { id: 'a1', beat: 16, bpm: 160, meter: 3 },
        ],
    }
    const viewport: TimingViewport = {
        startS: -0.5,
        pxPerSecond: 120,
        widthPx: 640,
        heightPx: 300,
    }
    const pyramid = createWaveformPyramid(
        makeMockAudioBuffer([
            Float32Array.from({ length: 48_000 * 4 }, (_, i) => Math.sin(i * 0.05)),
        ]),
    )
    const weakRegions: ReaderV2WeakRegion[] = [
        { start_s: 1.0, end_s: 2.5, reason: 'quiet_passage', confidence: 0.3 },
    ]
    const suggestions: TimingSuggestion[] = [
        {
            id: 'sug-1',
            source: 'candidate',
            timeS: 2.2,
            bpm: 145,
            meter: 4,
            previousBpm: 120,
            confidence: 0.88,
        },
    ]
    const fitPreview: FitPreview = {
        kind: 'single',
        sectionIndex: 0,
        previewDraft: {
            offset: 0.51,
            anchors: [
                { id: 'a0', beat: 0, bpm: 120.5, meter: 4 },
                { id: 'a1', beat: 16, bpm: 160, meter: 3 },
            ],
        },
        fittedBpm: 120.5,
        fittedOffsetS: 0.51,
        startDeltaMs: 10,
        matchedBeats: 16,
        medianErrorMs: 2.1,
        worstErrorMs: 5.4,
        worstErrorTimeS: 1.5,
        showWorstError: false,
    }

    for (const theme of ['dark', 'light'] as const) {
        const tl = makeMockCanvasContext()
        renderTimeline(tl.ctx, {
            viewport,
            dpr: 2,
            theme,
            draft,
            durationS: 4,
            playheadS: 1.25,
            form: 'two',
            snapDivision: 4,
            pyramid,
            selection: { kind: 'flag', anchorId: 'a0' },
            hoveredTarget: { kind: 'barline', sectionIndex: 0, beat: 4, timeS: 2.5 },
            loopRange: { startS: 0.5, endS: 2.5 },
            suggestions,
            weakRegions,
            noteBeats: [0, 1, 2, 4, 8],
            beatPeakTimes: new Float64Array([0.5, 1.0, 1.5, 2.0, 2.5]),
            barPeakTimes: new Float64Array([0.5, 2.5]),
            fitPreview,
            snapIndicator: { timeS: 1.5, kind: 'detectedBeat', badge: 'Sound' },
            contextGuideTimeS: 2.0,
            readout: {
                lines: ['Beat 5', '00:02.500 · +5.0 ms', 'Later sections stay'],
                badge: 'Sound',
                xPx: 200,
                yPx: 140,
                pointerType: 'mouse',
            },
        })
        assert.ok(tl.calls.includes('fillRect'))
        assert.ok(tl.calls.includes('stroke'))
        assert.ok(tl.calls.includes('fillText'))
        assert.ok(tl.calls.includes('setLineDash'))

        const ov = makeMockCanvasContext()
        renderOverview(ov.ctx, {
            widthPx: 640,
            heightPx: 32,
            dpr: 2,
            theme,
            durationS: 4,
            draft,
            viewport,
            playheadS: 1.25,
            pyramid,
            weakRegions,
            loopRange: { startS: 0.5, endS: 2.5 },
        })
        assert.ok(ov.calls.includes('fillRect'))
        assert.ok(ov.calls.includes('strokeRect'))
    }
})
