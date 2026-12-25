import assert from 'node:assert/strict'
import test from 'node:test'
import {
    computeAnchorTimes,
    computeReadoutPosition,
    computeScrollBounds,
    computeTimelineLayout,
    createScalogramTileCache,
    createWaveformPyramid,
    draftAudioSToBeat,
    draftBeatToAudioS,
    getScalogramLut,
    getTimingCanvasPalette,
    hitTestOverview,
    hitTestTimeline,
    pickScalogramMipLevel,
    PYRAMID_BASE_BUCKET,
    rasterizeScalogramTile,
    renderOverview,
    renderTimeline,
    SCALOGRAM_BIN_COUNT,
    SCALOGRAM_BIN_START,
    TIMELINE_NOTE_STRIP_HEIGHT,
    TIMELINE_RULER_HEIGHT,
    TOUCH_HIT_RADIUS_PX,
    TOUCH_READOUT_OFFSET_Y_PX,
    unpackRgba,
    type RasterSurface,
} from '../../src/editor/timing/canvas'
import type { TimingDraft, TimingViewport } from '../../src/editor/timing/types'
import type { ReaderV2ChangeCandidate, ReaderV2WeakRegion } from '../../src/tempoDetect/types'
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
    // Put a sharp +0.8 peak in bucket 10 and a -0.6 trough in bucket 100.
    left[PYRAMID_BASE_BUCKET * 10 + 17] = 1.0
    right[PYRAMID_BASE_BUCKET * 10 + 17] = 0.6 // mono mean = +0.8
    left[PYRAMID_BASE_BUCKET * 100 + 3] = -0.6
    right[PYRAMID_BASE_BUCKET * 100 + 3] = -0.6 // mono mean = -0.6

    const pyramid = createWaveformPyramid(makeMockAudioBuffer([left, right], sampleRate))
    assert.equal(pyramid.sampleRate, sampleRate)
    assert.ok(pyramid.levels.length >= 2)
    assert.ok(Math.abs(pyramid.levels[0]!.max[10]! - 0.8) < 1e-6)
    assert.ok(Math.abs(pyramid.levels[0]!.min[100]! - -0.6) < 1e-6)

    // Coarser columns over the entire duration preserve both peaks.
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

    // Sample-exact zoom threshold is < 2 samples/px (pxPerSecond > sampleRate / 2).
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
    // Put bright bytes in onset bins 0..3 (must be ignored by scalogram!).
    for (let y = 0; y < height; y++) {
        for (let b = 0; b < FFT_ONSET_BINS; b++) alpha[y * FFT_BINS + b] = 255
    }
    // Put 200 at earliest time (row = height - 1) and highest frequency bin (127),
    // and 100 at latest time (row = 0) and lowest scalogram bin (4).
    alpha[(height - 1) * FFT_BINS + (FFT_BINS - 1)] = 200
    alpha[0 * FFT_BINS + SCALOGRAM_BIN_START] = 100

    const tile: WaveformTilePixels = { width: FFT_BINS, height, alpha }
    const darkLut = getScalogramLut('dark')
    const raster = rasterizeScalogramTile(tile, darkLut)
    assert.equal(raster.width, height)
    assert.equal(raster.height, SCALOGRAM_BIN_COUNT)

    const px32 = new Uint32Array(raster.rgba.buffer)
    // x = 0 (earliest), y = 0 (highest freq bin 127) -> LUT[200]
    assert.equal(px32[0 * raster.width + 0], darkLut[200])
    // x = height - 1 (latest), y = SCALOGRAM_BIN_COUNT - 1 (lowest freq bin 4) -> LUT[100]
    assert.equal(px32[(SCALOGRAM_BIN_COUNT - 1) * raster.width + (height - 1)], darkLut[100])
    // Every other pixel must be LUT[0] (onset bins 0..3 with 255 never leak into scalogram!).
    assert.equal(px32[0 * raster.width + 1], darkLut[0])
    assert.equal(px32[(SCALOGRAM_BIN_COUNT - 1) * raster.width + 0], darkLut[0])

    // Mip level selection picks coarser levels as zoom decreases.
    assert.equal(pickScalogramMipLevel(200), 0)
    assert.equal(pickScalogramMipLevel(100), 1)
    assert.equal(pickScalogramMipLevel(50), 2)
    assert.equal(pickScalogramMipLevel(25), 3)
    assert.equal(pickScalogramMipLevel(10), 4)

    // Test LRU eviction, theme switch invalidation, and clean disposal using mock surfaces & consumer.
    const tiles: WaveformTilePixels[] = Array.from({ length: 4 }, () => ({
        width: FFT_BINS,
        height: 16,
        alpha: new Uint8Array(FFT_BINS * 16),
    }))
    const prioritized: number[][] = []
    let disposedSurfaces = 0
    const mockConsumer: SpectrumTileConsumer = {
        tileCount: tiles.length,
        tileDuration: SPECTRUM_TILE_DURATION,
        width: FFT_BINS,
        height: 16,
        getTile: (i) => tiles[i],
        prioritize: (indices) => prioritized.push([...indices]),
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

    // Frame 1: view tiles 0 and 1 (fills 2-tile LRU cap).
    let frame = cache.beginFrame(0, 15, 200)
    assert.equal(frame.firstTile, 0)
    assert.equal(frame.lastTile, 1)
    assert.ok(cache.getTileCanvas(0, frame.mipLevel))
    assert.ok(cache.getTileCanvas(1, frame.mipLevel))
    cache.endFrame()
    assert.equal(cache.getCacheSize(), 2)
    assert.equal(cache.getCacheBytes(), oneTileBytes * 2)

    // Frame 2: view tiles 2 and 3 -> tiles 0 and 1 are evicted; visible 2 & 3 stay retained.
    frame = cache.beginFrame(20, 35, 200)
    assert.ok(cache.getTileCanvas(2, frame.mipLevel))
    assert.ok(cache.getTileCanvas(3, frame.mipLevel))
    cache.endFrame()
    assert.equal(cache.getCacheSize(), 2)
    assert.equal(disposedSurfaces, 2)

    // Theme switch clears cached surfaces immediately without touching consumer tiles.
    cache.setTheme('light')
    assert.equal(cache.getTheme(), 'light')
    assert.equal(cache.getCacheSize(), 0)
    assert.equal(cache.getCacheBytes(), 0)
    assert.equal(disposedSurfaces, 4)

    cache.dispose()
    assert.equal(cache.getTileCanvas(0, 0), undefined)
})

test('hitTest enforces 44px touch targets, touch body pan-only rule, and readout thumb clearance', () => {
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
        heightPx: 260,
    }
    const candidates: ReaderV2ChangeCandidate[] = [
        {
            t_s: 3.0,
            old_bpm: 120,
            new_bpm: 140,
            score: 12,
            accepted: false,
            kind: 'tempo',
            window_s: [2, 4],
        },
    ]

    // Layout geometry matches 36px ruler, 10px optional note strip, and 35/65 audio split.
    const withNotes = computeTimelineLayout(viewport, true)
    assert.equal(withNotes.rulerHeight, TIMELINE_RULER_HEIGHT)
    assert.equal(withNotes.noteStripHeight, TIMELINE_NOTE_STRIP_HEIGHT)
    assert.equal(withNotes.waveformHeight + withNotes.scalogramHeight, withNotes.audioHeight)
    assert.equal(computeTimelineLayout(viewport, false).noteStripHeight, 0)

    // Safe beat <-> audio conversion extrapolates cleanly before beat 0.
    const anchorTimes = computeAnchorTimes(draft)
    assert.deepEqual(anchorTimes, [1.0, 5.0])
    assert.ok(Math.abs(draftBeatToAudioS(draft, -2, anchorTimes) - 0.0) < 1e-9)
    assert.ok(Math.abs(draftAudioSToBeat(draft, 0.0, anchorTimes) - -2) < 1e-9)

    // Pre-zero scroll bounds always include negative offset and left-edge clearance.
    const bounds = computeScrollBounds(120, -3.5, 100)
    assert.ok(bounds.minS <= -5.0)
    assert.ok(bounds.maxS >= 121.5)

    // Touch ruler hit succeeds at 20 px offset (within 44 px diameter = 22 px radius).
    const flagTouch = hitTestTimeline({
        xPx: 100 + (TOUCH_HIT_RADIUS_PX - 2),
        yPx: 20,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
        hasNotes: false,
        candidates,
    })
    assert.equal(flagTouch.kind, 'flag')
    if (flagTouch.kind === 'flag') assert.equal(flagTouch.anchorId, 'a0')

    // Candidate hit in ruler at x = 300 px (t = 3.0 s).
    const candHit = hitTestTimeline({
        xPx: 300,
        yPx: 24,
        pointerType: 'mouse',
        mode: 'tap',
        viewport,
        draft,
        hasNotes: false,
        candidates,
    })
    assert.equal(candHit.kind, 'candidate')

    // Touch drag on main audio lane body ALWAYS pans (even right on top of a barline or unselected flag!).
    const bodyTouchDrag = hitTestTimeline({
        xPx: 300, // barline at beat 4 -> t = 3.0 s
        yPx: 150,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
        hasNotes: false,
    })
    assert.equal(bodyTouchDrag.kind, 'pan')

    // Touch drag on the SELECTED barline's 44px grip DOES grab the barline.
    const gripTouchDrag = hitTestTimeline({
        xPx: 300 + 12,
        yPx: TIMELINE_RULER_HEIGHT + 28,
        pointerType: 'touch',
        mode: 'drag',
        viewport,
        draft,
        hasNotes: false,
        selection: { kind: 'barline', sectionIndex: 0, beat: 4 },
    })
    assert.equal(gripTouchDrag.kind, 'barline')

    // Mouse drag on unselected barline grabs barline directly.
    const mouseBarDrag = hitTestTimeline({
        xPx: 300,
        yPx: 150,
        pointerType: 'mouse',
        mode: 'drag',
        viewport,
        draft,
        hasNotes: false,
    })
    assert.equal(mouseBarDrag.kind, 'barline')

    // Overview hit-test distinguishes viewport box vs track outside box.
    assert.equal(hitTestOverview(20, 400, 100, viewport).kind, 'overview-viewport')
    assert.equal(hitTestOverview(350, 400, 100, viewport).kind, 'overview-track')

    // Touch readout sits 40px above finger and stays clamped within canvas.
    const touchPos = computeReadoutPosition(200, 150, 80, 24, viewport, 'touch')
    assert.equal(touchPos.y, 150 - TOUCH_READOUT_OFFSET_Y_PX - 24)
    const clampedPos = computeReadoutPosition(5, 10, 80, 24, viewport, 'touch')
    assert.ok(clampedPos.x >= 4 && clampedPos.y >= 4)
})

test('renderTimeline and renderOverview draw cleanly across themes, note strips, and weak regions', () => {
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
        heightPx: 280,
    }
    const pyramid = createWaveformPyramid(
        makeMockAudioBuffer([
            Float32Array.from({ length: 48_000 * 4 }, (_, i) => Math.sin(i * 0.05)),
        ]),
    )
    const weakRegions: ReaderV2WeakRegion[] = [
        { start_s: 1.0, end_s: 2.5, reason: 'quiet_passage', confidence: 0.3 },
    ]
    const candidates: ReaderV2ChangeCandidate[] = [
        {
            t_s: 2.2,
            old_bpm: 120,
            new_bpm: 145,
            score: 8,
            accepted: false,
            kind: 'tempo',
            window_s: [1.5, 3.0],
        },
    ]

    for (const theme of ['dark', 'light'] as const) {
        const tl = makeMockCanvasContext()
        renderTimeline(tl.ctx, {
            viewport,
            dpr: 2,
            theme,
            draft,
            durationS: 4,
            playheadS: 1.25,
            pyramid,
            selection: { kind: 'flag', anchorId: 'a0' },
            loopRange: { startS: 0.5, endS: 2.5 },
            candidates,
            noteBeats: [0, 1, 2, 4, 8],
            readout: { text: '120.00 BPM', xPx: 200, yPx: 140, pointerType: 'touch' },
        })
        assert.ok(tl.calls.includes('fillRect'))
        assert.ok(tl.calls.includes('stroke'))
        assert.ok(tl.calls.includes('fillText'))

        const ov = makeMockCanvasContext()
        renderOverview(ov.ctx, {
            widthPx: 640,
            heightPx: 34,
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
