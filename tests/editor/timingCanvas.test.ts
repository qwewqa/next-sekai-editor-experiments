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
    overviewBox,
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
    unpackRgba,
} from '../../src/editor/timing/canvas'
import { rasterizeTempo } from '../../src/editor/timing/canvas/modelOutputs'
import type { TimingSuggestion } from '../../src/editor/timing/types'
import { TEMPO_CLASSES } from '../../src/tempoDetect/reader/primitives'
import type { ReaderV2WeakRegion } from '../../src/tempoDetect/types'
import { FFT_BINS, FFT_ONSET_BINS } from '../../src/waveform/fft'
import { SPECTRUM_TILE_DURATION } from '../../src/waveform/queue'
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
        copyFromChannel: (out: Float32Array, ch: number, start = 0) =>
            out.set(channels[ch]!.subarray(start, start + out.length)),
    }) as unknown as AudioBuffer

const makeMockCanvasContext = () => {
    const labels = new Set<string>()
    const strokes = new Set<string>()
    const dashed = new Set<string>()
    const fills: { color: string; x: number; width: number }[] = []
    const images: unknown[] = []
    const frames: number[][] = []
    const dashStack: boolean[] = []
    let hasDash = false
    const ctx = {
        fillStyle: '',
        strokeStyle: '',
        save: () => dashStack.push(hasDash),
        restore() {
            hasDash = dashStack.pop()!
        },
        setTransform() {},
        beginPath() {},
        closePath() {},
        rect() {},
        clip() {},
        moveTo() {},
        lineTo() {},
        fill() {},
        roundRect(x: number, y: number, width: number, height: number) {
            frames.push([x, y, width, height])
        },
        setLineDash(pattern: number[]) {
            hasDash = pattern.length > 0
        },
        stroke() {
            const lines = hasDash ? dashed : strokes
            lines.add(this.strokeStyle)
        },
        strokeRect() {
            strokes.add(this.strokeStyle)
        },
        fillRect(x: number, _y: number, width: number) {
            fills.push({ color: this.fillStyle, x, width })
        },
        drawImage: (image: unknown) => images.push(image),
        strokeText() {},
        fillText: (text: string) => labels.add(text),
        measureText: (text: string) => ({ width: text.length * 7 }),
    }
    const centers = (color: string) =>
        fills.filter((rect) => rect.color === color).map(({ x, width }) => x + width / 2)
    const context = ctx as unknown as CanvasRenderingContext2D
    return { ctx: context, labels, strokes, dashed, centers, images, frames }
}

test('popups fit below, above or beside their anchor and scroll when neither side fits', () => {
    const vp = { width: 800, height: 600 }
    const size = { width: 200, height: 180 }
    const anchor = (left: number, top: number) => ({
        left,
        right: left + 40,
        top,
        bottom: top + 36,
    })
    const below = placePopup(anchor(500, 100), size, vp)
    assert.equal(below.left, 340)
    assert.equal(below.top, 140)
    assert.equal(below.maxHeight, undefined)

    const above = placePopup(anchor(500, 500), size, vp)
    assert.equal(above.top, 500 - 4 - 180)
    assert.equal(above.maxHeight, undefined)

    const clamped = placePopup(anchor(720, 100), { ...size, height: 120 }, vp, { align: 'start' })
    assert.equal(clamped.left, 800 - 8 - 200)
    const beside = placePopup(anchor(20, 100), size, vp, { beside: 'right' })
    assert.equal(beside.left, 64)
    assert.equal(beside.top, 100)

    const scroll = placePopup(anchor(300, 200), { ...size, height: 500 }, vp)
    assert.equal(scroll.top, 240)
    assert.equal(scroll.maxHeight, 600 - 8 - 236 - 4)
})

test('the scalogram keeps both themes readable and reserves orange for History', () => {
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

test('stereo peaks survive waveform reduction and sample-exact zoom', () => {
    const sampleRate = 48_000
    const length = PYRAMID_BASE_BUCKET * 1024 + 4 // A partial bucket in the second block.
    const left = new Float32Array(length)
    const right = new Float32Array(length)
    left[PYRAMID_BASE_BUCKET * 10 + 17] = 1.0
    right[PYRAMID_BASE_BUCKET * 10 + 17] = 0.6 // mono mean = +0.8
    left[length - 1] = -0.6
    right[length - 1] = -0.6

    const buffer = makeMockAudioBuffer([left, right], sampleRate)
    const pyramid = createWaveformPyramid(buffer)
    assert.equal(pyramid.sampleRate, sampleRate)
    assert.ok(pyramid.levels.length >= 2)
    assert.ok(Math.abs(pyramid.levels[0]!.max[10]! - 0.8) < 1e-6)
    assert.ok(Math.abs(pyramid.levels[0]!.min.at(-1)! + 0.6) < 1e-6)

    const cols = pyramid.sampleColumns(0, pyramid.durationS, 50)
    assert.equal(cols.count, 50)
    assert.ok(Math.abs(Math.max(...cols.max) - 0.8) < 1e-6)
    assert.ok(Math.abs(Math.min(...cols.min) + 0.6) < 1e-6)

    assert.equal(pyramid.isSampleExactZoom(sampleRate / 2), false)
    assert.equal(pyramid.isSampleExactZoom(sampleRate / 2 + 1), true)

    const peakTimeS = (PYRAMID_BASE_BUCKET * 10 + 17) / sampleRate
    // After Play, a full channel read can copy the whole song in Firefox.
    buffer.getChannelData = () => assert.fail('Expected a bounded read after playback')
    const copy = buffer.copyFromChannel
    buffer.copyFromChannel = (out, ch, start) => {
        assert.ok(out.length <= 100)
        copy(out, ch, start)
    }
    const zoomed = pyramid.sampleColumns(peakTimeS - 0.001, peakTimeS + 0.001, 12)
    assert.ok(Math.abs(zoomed.max[6]! - 0.8) < 1e-6)
    const slice = pyramid.sampleExact(peakTimeS - 0.001, peakTimeS + 0.001)
    const peakIndex = PYRAMID_BASE_BUCKET * 10 + 17 - slice.startSample
    assert.ok(peakIndex >= 0 && peakIndex < slice.samples.length)
    assert.ok(Math.abs(slice.samples[peakIndex]! - 0.8) < 1e-6)
})

test('zooming in places a transient in one column, including in the touch loupe', () => {
    const sampleRate = 48000
    const pcm = new Float32Array(sampleRate)
    pcm[24000] = 1
    const pyramid = createWaveformPyramid(makeMockAudioBuffer([pcm], sampleRate))
    for (const pixelsPerSecond of [900, 2400, 12000]) {
        const half = 72 / pixelsPerSecond
        const columns = pyramid.sampleColumns(0.5 - half, 0.5 + half, 144)
        assert.equal(columns.max.indexOf(1), 72)
        assert.equal(columns.max.lastIndexOf(1), 72)
        assert.ok(columns.rms[72]! > 0)
    }
    const edge = pyramid.sampleColumns(-0.01, 0.01, 80)
    assert.ok(edge.max.every((value) => value === 0))
})

test('the scalogram omits onset bins and draws high frequencies at the top', () => {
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

    assert.deepEqual([200, 100, 50, 25, 10].map(pickScalogramMipLevel), [0, 1, 2, 3, 4])
})

// Four ten-second tiles in a cache with room for two full-resolution surfaces.
const tileFixture = (ready = 4) => {
    const height = 16
    const tileBytes = height * SCALOGRAM_BIN_COUNT * 4
    const tiles = Array.from({ length: ready }, () => ({
        width: FFT_BINS,
        height,
        alpha: new Uint8Array(FFT_BINS * height),
    }))
    const stats = { disposed: 0, priorities: 0 }
    const cache = createScalogramTileCache(makeMockAudioBuffer([new Float32Array(100)]), {
        theme: 'dark',
        maxBytes: tileBytes * 2,
        consumer: {
            tileCount: 4,
            tileDuration: SPECTRUM_TILE_DURATION,
            width: FFT_BINS,
            height,
            getTile: (i) => tiles[i],
            prioritize: () => stats.priorities++,
            waitForTile: (i) => Promise.resolve(tiles[i]!),
            onTile: () => () => {},
            release: () => {},
        },
        createSurface: (width, height) => ({
            width,
            height,
            canvas: { width, height } as HTMLCanvasElement,
            putPixels() {},
            dispose() {
                stats.disposed++
            },
        }),
    })
    return { cache, stats, tileBytes }
}

test('scrolling evicts old tiles and a theme change drops the remaining rasters', () => {
    const { cache, stats, tileBytes } = tileFixture()
    const load = (start: number, first: number) => {
        const frame = cache.beginFrame(start, start + 15, 200)
        assert.equal(frame.firstTile, first)
        assert.equal(frame.lastTile, first + 1)
        assert.ok(cache.getTileCanvas(first, frame.mipLevel))
        assert.ok(cache.getTileCanvas(first + 1, frame.mipLevel))
        cache.endFrame()
        assert.equal(cache.getCacheSize(), 2)
        assert.equal(cache.getCacheBytes(), tileBytes * 2)
    }
    load(0, 0)
    load(20, 2)
    assert.equal(stats.disposed, 2)

    cache.setTheme('light')
    assert.equal(cache.getTheme(), 'light')
    assert.equal(cache.getCacheSize(), 0)
    assert.equal(cache.getCacheBytes(), 0)
    assert.equal(stats.disposed, 4)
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
        assert.equal(
            compact.detectedLaneHeight,
            form === 'one' ? TIMELINE_DETECTED_LANE_HEIGHT : TIMELINE_DETECTED_LANE_COMPACT_HEIGHT,
        )
        assert.equal(compact.detectedLaneTop + compact.detectedLaneHeight, viewport.heightPx)
    }
})

const first = { id: 'a0', beat: 0, bpm: 120, meter: 4 }
const second = { ...first, id: 'a1', beat: 8 }
const viewport = { startS: 0, pxPerSecond: 100, widthPx: 800, heightPx: 280 }
const layout = computeTimelineLayout(viewport)
const audioY = layout.audioTop + 80
const gripY = layout.gripY
const bar = { kind: 'barline', sectionIndex: 0, beat: 4 } as const

const sections = { offset: 1, anchors: [first, { ...second, bpm: 150 }] }
const mouseDrag = {
    draft: sections,
    viewport,
    division: 1,
    pointerType: 'mouse',
    mode: 'drag',
} as const
const touchDrag = { ...mouseDrag, pointerType: 'touch' } as const

test('the timeline includes the lead-in and allows scrolling beyond both ends', () => {
    const times = computeAnchorTimes(sections)
    assert.deepEqual(times, [1, 5])
    assert.equal(draftBeatToAudioS(sections, -2, times), 0)
    assert.equal(draftAudioSToBeat(sections, 0, times), -2)
    const bounds = computeScrollBounds(120, -3.5, 100)
    assert.ok(bounds.minS <= -5)
    assert.ok(bounds.maxS >= 121.5)
})

test('the whole label, grip and line belong to the same section marker', () => {
    const label = layoutLabels(sections, computeAnchorTimes(sections), viewport)[1]!
    assert.ok(label.width >= 40)
    const right = { xPx: label.x + label.width - 2, yPx: label.y + label.height / 2 }
    const flag = { kind: 'flag', anchorId: 'a1' } as const
    const expected = { ...flag, index: 1, timeS: 5 }
    assert.deepEqual(hitTestTimeline({ ...mouseDrag, ...right }), expected)
    assert.deepEqual(hitTestTimeline({ ...mouseDrag, xPx: 500, yPx: audioY }), expected)

    const offBeat = { offset: 0, anchors: [first, { ...second, beat: 6.1 }] }
    assert.equal(
        hitTestTimeline({ ...mouseDrag, draft: offBeat, xPx: 302, yPx: audioY }).kind,
        'flag',
    )

    const touch = { ...touchDrag, xPx: label.x + 10, yPx: label.y + 8 }
    assert.equal(hitTestTimeline(touch).kind, 'pan')
    assert.deepEqual(hitTestTimeline({ ...touch, mode: 'tap' }), expected)
    assert.deepEqual(hitTestTimeline({ ...touch, selection: flag }), expected)
    const grip = { ...touchDrag, xPx: 500, yPx: gripY }
    assert.equal(hitTestTimeline(grip).kind, 'pan')
    assert.deepEqual(hitTestTimeline({ ...grip, selection: flag }), expected)

    const beat = {
        ...grip,
        selection: flag,
        viewport: { ...viewport, pxPerSecond: 40 },
        xPx: 180,
    }
    // A swipe on the waveform pans even one beat away from the selected marker.
    const yPx = layout.audioTop + layout.waveformHeight / 2
    assert.equal(hitTestTimeline({ ...beat, yPx }).kind, 'pan')
    assert.equal(hitTestTimeline(beat).kind, 'flag')
    assert.equal(hitTestTimeline({ ...beat, mode: 'tap' }).kind, 'playhead')
})

test('the loop handle takes drags in its lane and a suggestion takes taps in the ruler', () => {
    const loopRange = { startS: 2, endS: 4 }
    assert.deepEqual(hitTestTimeline({ ...mouseDrag, xPx: 202, yPx: 6, loopRange }), {
        kind: 'loop-handle',
        edge: 'start',
        timeS: 2,
    })
    const suggestions: TimingSuggestion[] = [
        { id: 'sug-1', timeS: 3, bpm: 140, meter: 4, meterChanged: false },
    ]
    const tap = { ...mouseDrag, mode: 'tap', xPx: 315, yPx: layout.rulerTop + 26 } as const
    // Two pixels between pills. The marker's touch area overlaps the suggestion.
    const close = { offset: 0, anchors: [first, { ...second, beat: 6.7 }] }
    const edge = { ...tap, draft: close, pointerType: 'touch', xPx: 330, suggestions } as const
    assert.equal(hitTestTimeline(edge).kind, 'suggestion')
    assert.deepEqual(hitTestTimeline({ ...tap, suggestions }), {
        kind: 'suggestion',
        suggestionId: 'sug-1',
        timeS: 3,
        bpm: 140,
    })
})

test('a mouse drags the barline and a finger drags its selected grip', () => {
    const point = { xPx: 300, yPx: audioY }
    const expected = { ...bar, timeS: 3 }
    assert.deepEqual(hitTestTimeline({ ...mouseDrag, ...point }), expected)
    assert.equal(hitTestTimeline({ ...touchDrag, ...point }).kind, 'pan')
    const grip = { ...touchDrag, xPx: 312, yPx: gripY, selection: bar }
    assert.deepEqual(hitTestTimeline(grip), expected)
    assert.equal(hitTestTimeline({ ...grip, xPx: 322 }).kind, 'barline')
    assert.equal(hitTestTimeline({ ...grip, xPx: 323 }).kind, 'pan')
})

const steady = { offset: 0, anchors: [first, second] }

test('a selected barline must still be inside its section and on a bar boundary', () => {
    assert.equal(resolveSelectedBarline(steady, bar)?.timeS, 2)
    assert.equal(resolveSelectedBarline(steady, { ...bar, beat: 3 }), null)
    assert.equal(resolveSelectedBarline(steady, { ...bar, beat: 8 }), null)
    assert.equal(resolveSelectedBarline(steady, { ...bar, sectionIndex: 5 }), null)
    const changed = { offset: 0, anchors: [{ ...first, meter: 3 }, second] }
    assert.equal(resolveSelectedBarline(changed, bar), null)
})

test('zooming out to 12 px per bar makes even a selected grip pan', () => {
    const far = { ...viewport, pxPerSecond: 6 }
    const drawn = collectDrawnLines(sections, computeAnchorTimes(sections), far)
    assert.equal(drawn.bars.find((bar) => !bar.startsSection)?.xPx, 18)
    assert.ok(drawn.bars.every((line) => line.barGapPx < BARLINE_MIN_DRAG_GAP_PX))
    const drag = { ...mouseDrag, viewport: far, xPx: 18, yPx: audioY }
    assert.equal(hitTestTimeline(drag).kind, 'pan')
    const grip = { ...drag, draft: steady, selection: bar, xPx: 12, yPx: gripY }
    for (const pointerType of ['mouse', 'touch'] as const) {
        assert.equal(hitTestTimeline({ ...grip, pointerType }).kind, 'pan', pointerType)
    }
})

test('touch leaves room to seek between bars and breaks ties in favor of the selection', () => {
    const tap = {
        ...touchDrag,
        mode: 'tap',
        draft: steady,
        yPx: audioY,
        viewport: { ...viewport, pxPerSecond: 16 },
    } as const
    // The bar at 96 and the beat at 104 share a boundary at 100.
    assert.equal(hitTestTimeline({ ...tap, xPx: 100 }).kind, 'barline')
    assert.equal(hitTestTimeline({ ...tap, xPx: 104 }).kind, 'playhead')
    assert.equal(hitTestTimeline({ ...tap, xPx: 105 }).kind, 'playhead')
    assert.equal(hitTestTimeline({ ...tap, xPx: 112 }).kind, 'playhead')

    assert.equal(hitTestTimeline({ ...tap, xPx: 56 }).kind, 'playhead')

    // The last click is half a beat from the next barline.
    const fractional = { offset: 0, anchors: [{ ...first, meter: 3.5 }] }
    assert.equal(hitTestTimeline({ ...tap, draft: fractional, xPx: 24 }).kind, 'playhead')
    assert.equal(hitTestTimeline({ ...tap, draft: fractional, xPx: 28 }).kind, 'barline')

    // With half beats visible, the line at 140 is closer than the bar at 160.
    const half = { ...tap, viewport: { ...viewport, pxPerSecond: 80 }, xPx: 143 }
    assert.equal(hitTestTimeline(half).kind, 'barline')
    assert.equal(hitTestTimeline({ ...half, division: 2 }).kind, 'playhead')

    // At x=36 the section marker at 40 and bar at 32 are equally close.
    const draft = { offset: 0, anchors: [first, { ...second, beat: 5 }] }
    const tie = { ...tap, draft, xPx: 36 }
    assert.equal(hitTestTimeline({ ...tie, xPx: 33 }).kind, 'barline')
    assert.equal(hitTestTimeline(tie).kind, 'flag')
    assert.equal(hitTestTimeline({ ...tie, selection: bar }).kind, 'barline')
})

test('the drag readout stops at the edge and leaves the label visible', () => {
    const middle = computeReadoutPosition(650, 38, 100, 40, layout)
    const edge = computeReadoutPosition(750, 38, 100, 40, layout)
    assert.ok(middle.y >= layout.audioTop)
    assert.equal(edge.y, middle.y)
    assert.ok(edge.x >= middle.x && edge.x + 100 <= viewport.widthPx)
})

test('the loupe evades a nearby finger and leaves the visible tiles intact', () => {
    const vp = { widthPx: 374, heightPx: 260 }
    const audioTop = 56

    const initial = computeLoupePlacement(80, 160, vp, audioTop)
    assert.equal(initial.side, 'right')
    assert.equal(initial.width, LOUPE_WIDTH_PX)
    assert.equal(initial.height, LOUPE_HEIGHT_PX)
    assert.equal(initial.x, vp.widthPx - LOUPE_WIDTH_PX - 8)
    assert.equal(initial.y, audioTop + 8)

    const sticky = computeLoupePlacement(280, 230, vp, audioTop, initial.side)
    assert.equal(sticky.side, 'right')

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
    const options = {
        viewport: { startS: 0, pxPerSecond: 100, ...vp },
        audioTop,
        theme: 'dark',
        palette: getTimingCanvasPalette('dark'),
        pyramid,
        fontFamily: 'sans-serif',
    } as const
    const canvas = makeMockCanvasContext()
    const drawn = drawTouchLoupe(canvas.ctx, {
        ...options,
        loupe: {
            targetTimeS: 1.0,
            originTimeS: 0.98,
            fingerX: 80,
            fingerY: 160,
            primaryText: '140.00 BPM',
            secondaryText: '+12.4 ms',
        },
    })
    assert.deepEqual(drawn, initial)
    assert.deepEqual(canvas.frames[0], [initial.x, initial.y, initial.width, initial.height])
    for (const text of ['140.00 BPM', '+12.4 ms']) assert.ok(canvas.labels.has(text), text)

    // The main view uses tiles 0 and 1. A loupe over tile 2 must leave them visible
    // and must not ask the FFT queue to prefetch the missing neighbor, tile 3.
    const { cache, stats } = tileFixture(3)
    const frame = cache.beginFrame(0, 15, 200)
    assert.ok(cache.getTileCanvas(0, frame.mipLevel))
    assert.ok(cache.getTileCanvas(1, frame.mipLevel))
    drawTouchLoupe(canvas.ctx, {
        ...options,
        tileCache: cache,
        loupe: { targetTimeS: 22, fingerX: 80, fingerY: 160, primaryText: '120 BPM' },
    })
    cache.endFrame()
    assert.equal(canvas.images.length, 1)
    assert.deepEqual(stats, { priorities: 0, disposed: 0 })
    cache.dispose()
})

test('preview labels, grid and note ticks agree across a tempo change', () => {
    const draft = {
        offset: 0.51,
        anchors: [
            { ...first, bpm: 120.4998 },
            { ...second, beat: 4, bpm: 160, meter: 3.5 },
        ],
    }
    const viewport = { startS: -0.5, pxPerSecond: 140, widthPx: 640, heightPx: 300 }
    const pyramid = createWaveformPyramid(
        makeMockAudioBuffer([
            Float32Array.from({ length: 48_000 * 4 }, (_, i) => Math.sin(i * 0.05)),
        ]),
    )
    const weakRegions: ReaderV2WeakRegion[] = [
        { start_s: 1.0, end_s: 2.5, reason: 'quiet_passage', confidence: 0.3 },
    ]
    const noteTimesS = [0, 0.5, 1, 2, 4]
    const loopRange = { startS: 0.5, endS: 2.5 }
    for (const theme of ['dark', 'light'] as const) {
        const palette = getTimingCanvasPalette(theme)
        const tl = makeMockCanvasContext()
        const common = { draft, dpr: 2, theme, durationS: 4, pyramid, loopRange, weakRegions }
        renderTimeline(tl.ctx, {
            ...common,
            rulerLabels: { offsetShort: 'Décalage', meterShort: '{0}\u00a0temps' },
            viewport,
            playheadS: 0.5,
            onTick: true,
            form: 'two',
            snapDivision: 4,
            selection: { kind: 'flag', anchorId: 'a0' },
            hoveredTarget: { kind: 'barline', sectionIndex: 0, beat: 4, timeS: 2.5 },
            suggestions: [
                { id: 'sug-1', timeS: 1.9, bpm: 145.0001, meter: 4, meterChanged: false },
            ],
            noteTimesS,
            beatPeakTimes: new Float64Array([0.5, 1.0, 1.5, 2.0, 2.5]),
            barPeakTimes: new Float64Array([0.5, 2.5]),
            previewing: true,
            contextGuideTimeS: 2.0,
            readout: {
                lines: ['Beat 5', '00:02.500 · +5.0 ms'],
                xPx: 200,
                yPx: 140,
            },
        })
        assert.deepEqual(tl.centers(palette.noteTick), [70, 140, 210, 350, 630], theme)
        assert.ok(tl.dashed.has(palette.fitPreviewBarLine), 'preview barlines')
        assert.ok(tl.labels.has('Décalage · 120.4998 BPM'))
        assert.ok(tl.labels.has('160 · 3.5\u00a0temps'))
        for (const text of ['145.0001', 'Beat 5']) {
            assert.ok(tl.labels.has(text), text)
        }
        assert.equal(tl.centers(palette.detectedBeatTick).length, 4)
        assert.deepEqual(tl.centers(palette.selectedAccent), [
            tl.centers(palette.detectedBarTick)[0],
        ])
        assert.ok(tl.centers(palette.loopEdge).includes(140), 'loop starts on the tick')
        assert.ok(tl.strokes.has(palette.weakRegionHatch), theme)

        const ov = makeMockCanvasContext()
        const box = overviewBox(640, 4, viewport)
        assert.deepEqual(box, { left: 0, width: 640 })
        renderOverview(ov.ctx, { ...common, box, widthPx: 640, heightPx: 32 })
        assert.deepEqual(ov.centers(palette.loopFill), [240], 'loop from 0.5 to 2.5 seconds')
        assert.ok(ov.strokes.has(palette.overviewViewportStroke), theme)
        assert.ok(ov.strokes.has(palette.weakRegionHatch), theme)
    }
})

test('bar numbers include a selected section after a shortened 3.5-beat bar', () => {
    const timeline = makeMockCanvasContext()
    renderTimeline(timeline.ctx, {
        draft: {
            offset: 0,
            anchors: [
                { ...first, meter: 3.5 },
                { ...second, beat: 5 },
            ],
        },
        viewport: { startS: 1.5, pxPerSecond: 280, widthPx: 940, heightPx: 240 },
        selection: { kind: 'flag', anchorId: second.id },
        playheadS: 2.5,
        theme: 'dark',
        durationS: 6,
        dpr: 1,
    })
    assert.deepEqual(
        [...timeline.labels].filter((label) => /^\d+$/.test(label)),
        ['2', '3', '4'],
    )
    assert.ok(timeline.labels.has('00:01.75'))
})

test('a barline at beat 3.5 stays visible and draggable when zoomed in', () => {
    const draft = { offset: 0, anchors: [{ ...first, meter: 3.5 }] }
    const viewport = { startS: 0, pxPerSecond: 100, widthPx: 600, heightPx: 240 }
    const lines = collectDrawnLines(draft, [0], viewport, 2)
    const bars = [0, 3.5, 7, 10.5]
    assert.deepEqual(
        lines.bars.map((bar) => bar.beat),
        bars,
    )
    assert.deepEqual(lines.beats.slice(0, 5), [50, 100, 150, 225, 275])
    assert.ok(!lines.subdivisions.includes(175))
    const hit = hitTestTimeline({ ...mouseDrag, draft, viewport, xPx: 175, yPx: 120 })
    assert.deepEqual(hit, { ...bar, beat: 3.5, timeS: 1.75 })
    const far = collectDrawnLines(draft, [0], { ...viewport, pxPerSecond: 10 })
    assert.deepEqual(
        far.bars.slice(0, bars.length).map((bar) => bar.beat),
        bars,
    )
})

test('a touch near the top of a selected label grabs it instead of a loop handle', () => {
    const hit = (yPx: number) =>
        hitTestTimeline({
            ...touchDrag,
            xPx: 110,
            yPx,
            draft: { offset: 1, anchors: [first] },
            viewport: { ...viewport, widthPx: 400, heightPx: 300 },
            selection: { kind: 'flag', anchorId: 'a0' },
            loopRange: { startS: 1, endS: 3 },
        })
    assert.equal(hit(8).kind, 'loop-handle')
    assert.equal(hit(25).kind, 'flag')
})

test('the overview gives a narrow viewport extra room for a fingertip', () => {
    assert.equal(hitTestOverview(20, 400, 100, viewport).kind, 'overview-viewport')
    assert.equal(hitTestOverview(350, 400, 100, viewport).kind, 'overview-track')
    const narrow = { startS: 60, pxPerSecond: 1000, widthPx: 360 }
    assert.equal(hitTestOverview(166, 360, 120, narrow).kind, 'overview-track')
    assert.equal(hitTestOverview(166, 360, 120, narrow, 'touch').kind, 'overview-viewport')
    assert.equal(hitTestOverview(150, 360, 120, narrow, 'touch').kind, 'overview-track')
})

test('the tempo plot aligns rows to audio frames and clears old pixels after a pan', () => {
    const tempo = new Float32Array(2 * TEMPO_CLASSES)
    tempo[0] = 1
    tempo[tempo.length - 1] = 1
    const width = 8
    const image = { width, data: new Uint8ClampedArray(width * TEMPO_CLASSES * 4) }
    const pixels = new Uint32Array(image.data.buffer)
    const view = { startS: 0, pxPerSecond: 50, widthPx: width, heightPx: TEMPO_CLASSES }
    rasterizeTempo(image, tempo, view, 0.16, 'dark')
    const lut = getScalogramLut('dark')
    const off = lut[0]
    const on = lut[255]
    assert.deepEqual([...pixels.slice(0, width)], [off, off, off, off, on, on, on, on])
    assert.deepEqual([...pixels.slice(-width)], [on, on, on, on, off, off, off, off])
    rasterizeTempo(image, tempo, { ...view, startS: 0.08 }, 0.16, 'dark')
    assert.deepEqual([...pixels.slice(0, width)], [on, on, on, on, 0, 0, 0, 0])
})

test('suggestions and model outputs meet the contrast minimum in both themes', () => {
    const luminance = (hex: string) =>
        relLuminance(
            parseInt(hex.slice(1, 3), 16),
            parseInt(hex.slice(3, 5), 16),
            parseInt(hex.slice(5, 7), 16),
        )
    for (const theme of ['light', 'dark'] as const) {
        const palette = getTimingCanvasPalette(theme)
        for (const [text, bg] of [
            [palette.candidate, palette.rulerBg],
            [palette.modelBeat, palette.detectedLaneBg],
            [palette.modelDownbeat, palette.detectedLaneBg],
        ] as const) {
            const ratio = (luminance(text) + 0.05) / (luminance(bg) + 0.05)
            assert.ok(ratio >= 4.5, `${theme}: ${text} on ${bg}: ${ratio}`)
        }
    }
})
