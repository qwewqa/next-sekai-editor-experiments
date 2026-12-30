import { expect, test, type Page } from '@playwright/test'
import { openEditor, useTool } from './editorFixture'
import { resource } from './previewResourceFixture'

test.beforeEach(({ page }) => openEditor(page))

const setup = (page: Page, layout: 'basic' | 'composed', width: number) =>
    page.evaluate(
        ({ layout, width }) => {
            const { fixtures, show, settings, view } = window.editorTest
            settings.width = width
            settings.pps = 80
            show(
                {
                    ...fixtures.events,
                    bpms: [{ beat: 0, bpm: 120 }],
                    cameraEvents: [],
                    timeScales: [],
                    slides: [],
                },
                5,
            )
            view.layout = layout
            // Grid lines a beat apart, clear of the lines checked between them.
            view.division = 1
            for (const type of Object.keys(view.visibilities))
                view.visibilities[type as keyof typeof view.visibilities] = false
        },
        { layout, width },
    )

type Line = 'hover' | 'cursor'

// A line's pixel row, and the visible labels it meets, in CSS pixels across the pane.
const lineRow = (page: Page, line: Line, at?: number) =>
    page.evaluate(
        async ({ line, at }) => {
            const { view, settings } = window.editorTest
            await new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            )
            const canvas = document.querySelector<HTMLCanvasElement>(
                line === 'hover' ? 'canvas.editor-overlay' : 'canvas.editor-chart',
            )!
            const pane = canvas.getBoundingClientRect()
            const time = at ?? (line === 'hover' ? view.hoverTime : view.cursorTime)
            const y = 0.5 * view.h - (time - view.time) * settings.pps
            const ratio = canvas.width / canvas.clientWidth
            const data = window.editorRendering
                .getDrawContext(canvas)
                .getImageData(0, Math.floor(y * ratio), canvas.width, 1).data
            const alphas = Array.from({ length: canvas.width }, (_, x) => data[x * 4 + 3]!)
            const colors = Array.from({ length: canvas.width }, (_, x) =>
                data.slice(x * 4, x * 4 + 4).join(),
            )
            const labels = [
                ...document.querySelectorAll<HTMLElement>(
                    '.editor-range-labels > div > span, .editor-hover-labels > span',
                ),
            ].filter((span) => span.checkVisibility({ visibilityProperty: true }))
            const met = labels.flatMap((span) => {
                const rect = span.getBoundingClientRect()
                return rect.top - pane.top <= y && y <= rect.bottom - pane.top
                    ? [{ left: rect.left - pane.left, right: rect.right - pane.left }]
                    : []
            })
            const middle = pane.width / 2
            return {
                ratio,
                alphas,
                colors,
                inset: parseFloat(getComputedStyle(labels[0]!).paddingLeft),
                left: Math.max(...met.filter((box) => box.left < middle).map((box) => box.right)),
                right: Math.min(...met.filter((box) => box.left > middle).map((box) => box.left)),
                width: pane.width,
            }
        },
        { line, at },
    )

const expectGaps = (page: Page, line: Line) =>
    // Polled: a label's new width reaches the line a frame after it lays out.
    expect
        .poll(async () => {
            const { ratio, alphas, inset, left, right, width } = await lineRow(page, line)
            const lit = (from: number, to: number) =>
                alphas
                    .slice(Math.round(from * ratio), Math.round(to * ratio))
                    .some((alpha) => alpha > 0)
            return {
                meets: left > 0 && right < width,
                // Clear over each label and the inset beside it, to within a device pixel.
                overLeft: lit(0, left + inset - 1 / ratio),
                overRight: lit(right - inset + 1 / ratio, width),
                // Drawn right after each stop, where the hover line's dashes start.
                afterLeft: lit(left + inset, left + inset + 5),
                beforeRight: lit(right - inset - 5, right - inset),
            }
        })
        .toEqual({
            meets: true,
            overLeft: false,
            overRight: false,
            afterLeft: true,
            beforeRight: true,
        })

// Pane x of lanes in Basic.
const lanesAt = (page: Page, lanes: number[]) =>
    page.evaluate((lanes) => {
        const { view, settings } = window.editorTest
        return lanes.map((lane) => view.w * (0.5 + (lane - view.lane) / settings.width))
    }, lanes)

// The first and last lit pixels of a row, in CSS pixels.
const litRange = ({ alphas, ratio }: { alphas: number[]; ratio: number }) => {
    const lit = alphas.flatMap((alpha, x) => (alpha > 0 ? [x] : []))
    return { min: Math.min(...lit) / ratio, max: (Math.max(...lit) + 1) / ratio }
}

// The cursor line's lit span: the pixels of its row that change when it moves away.
const cursorLine = async (page: Page) => {
    const on = await lineRow(page, 'cursor')
    const time = await page.evaluate(() => {
        const { view } = window.editorTest
        const time = view.cursorTime
        view.cursorTime = 0
        return time
    })
    const off = await lineRow(page, 'cursor', time)
    await page.evaluate((time) => (window.editorTest.view.cursorTime = time), time)
    return litRange({
        ratio: on.ratio,
        alphas: on.colors.map((color, x) => (color !== off.colors[x] ? 1 : 0)),
    })
}

// The hover line's dashes between its stops, in CSS pixels.
const dashes = async (page: Page) => {
    const { ratio, alphas, inset, left, right } = await lineRow(page, 'hover')
    const runs: [number, number][] = []
    alphas.forEach((alpha, x) => {
        const last = runs.at(-1)
        if (alpha < 64) return
        if (last && last[1] === x / ratio) last[1] = (x + 1) / ratio
        else runs.push([x / ratio, (x + 1) / ratio])
    })
    return { runs, from: left + inset, to: right - inset }
}

// One evenly stretched pattern from stop to stop: every dash and every gap the same, near 6 and 4.
const expectEven = ({ runs, from, to }: Awaited<ReturnType<typeof dashes>>) => {
    expect(runs[0]![0]).toBeCloseTo(from, 0)
    expect(runs.at(-1)![1]).toBeCloseTo(to, 0)
    // There is no gap after the last dash. A small resize can keep the previous count.
    expect(Math.abs(runs.length - (to - from + 4) / 10)).toBeLessThan(1)
    const dashLengths = runs.map(([start, end]) => end - start)
    const gapLengths = runs.slice(1).map(([start], index) => start - runs[index]![1])
    for (const [lengths, size] of [
        [dashLengths, 6],
        [gapLengths, 4],
    ] as const) {
        expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1.5)
        for (const length of lengths) expect(Math.abs(length - size)).toBeLessThanOrEqual(2)
    }
}

// A viewport change reaches the editor in two later steps: a ResizeObserver sets the view's size,
// which maps the pointer to times, then the canvases resize and clear. A pointer moved before
// both are done hovers a time drawn on a canvas that is cleared after, and does not move again.
const paneSettled = (page: Page) =>
    expect
        .poll(() =>
            page.evaluate(() => {
                const { view } = window.editorTest
                const pane = document
                    .querySelector<HTMLCanvasElement>('canvas.editor-chart')!
                    .getBoundingClientRect()
                return [
                    ...document.querySelectorAll<HTMLCanvasElement>(
                        'canvas.editor-chart, canvas.editor-overlay',
                    ),
                ].every(
                    (canvas) =>
                        canvas.width === Math.round(canvas.clientWidth * devicePixelRatio) &&
                        canvas.height === Math.round(canvas.clientHeight * devicePixelRatio) &&
                        view.w === canvas.clientWidth &&
                        view.h === canvas.clientHeight &&
                        view.w === pane.width,
                )
            }),
        )
        .toBe(true)

// Between beats, so off the grid lines.
const hoverAt = async (page: Page, beat: number) => {
    const { x, y } = await page.evaluate((beat) => window.editorTest.point(0, beat), beat)
    await page.mouse.move(x + 3, y)
}

for (const deviceScaleFactor of [1, 2]) {
    test.describe(`at ${deviceScaleFactor}x`, () => {
        test.use({ deviceScaleFactor })

        test('Composed: the hover line stops short of its labels', async ({ page }) => {
            await setup(page, 'composed', 24)
            await useTool(page, 'select')
            await hoverAt(page, 10.5)
            await expectGaps(page, 'hover')
            // Longer labels push the stops in.
            await page.evaluate(() => {
                window.editorTest.settings.beatDisplay = 'both'
                window.editorTest.view.time = 754
            })
            await hoverAt(page, 1508.5)
            await expectGaps(page, 'hover')
        })

        test('Composed: the cursor line stops short of the labels it meets', async ({ page }) => {
            await setup(page, 'composed', 24)
            await useTool(page, 'select')
            // Through the hover labels.
            await hoverAt(page, 10.5)
            await page.evaluate(() => {
                const { view } = window.editorTest
                view.cursorTime = view.hoverTime + 0.05
            })
            await expectGaps(page, 'cursor')
            // Between beats, through the labels at the top.
            await page.mouse.move(0, 0)
            await page.evaluate(() => {
                const { view, settings } = window.editorTest
                settings.beatDisplay = 'both'
                view.cursorTime = 754.25
                view.time = view.cursorTime - (view.h / 2 - 12) / settings.pps
            })
            await expectGaps(page, 'cursor')
        })

        test('Basic in a narrow pane: the hover line stops short of its labels', async ({
            page,
        }) => {
            await page.setViewportSize({ width: 390, height: 844 })
            await paneSettled(page)
            await setup(page, 'basic', 16)
            await useTool(page, 'select')
            await hoverAt(page, 10.5)
            await expectGaps(page, 'hover')
        })

        test('Basic at the default zoom: the cursor line stops short of long beat labels', async ({
            page,
        }) => {
            await setup(page, 'basic', 16)
            await useTool(page, 'select')
            await page.evaluate(() => {
                const { settings, view } = window.editorTest
                settings.beatDisplay = 'both'
                // Grid labels, a beat apart, are clear of the line between them.
                settings.pps = 400
                view.time = 754
            })
            await hoverAt(page, 1508.5)
            // Through the hover labels, off the grid labels.
            await page.evaluate(() => {
                const { view } = window.editorTest
                view.cursorTime = view.hoverTime - 0.01
            })
            const [left, right] = await lanesAt(page, [-7, 7])
            await expect
                .poll(async () => {
                    const row = await lineRow(page, 'cursor')
                    const lit = await cursorLine(page)
                    return {
                        // The long beat label reaches inside lane 7; the time label doesn't reach lane -7.
                        cut: row.right - row.inset < right! && row.left + row.inset < left!,
                        left: Math.abs(lit.min - left!) <= 1,
                        right: Math.abs(lit.max - (row.right - row.inset)) <= 1 / row.ratio,
                    }
                })
                .toEqual({ cut: true, left: true, right: true })
        })

        test('the hover line keeps even dashes at both ends after a resize', async ({ page }) => {
            await setup(page, 'composed', 24)
            await useTool(page, 'select')
            await hoverAt(page, 10.5)
            await expectGaps(page, 'hover')
            const first = await dashes(page)
            expectEven(first)
            // A small change within one dash and gap, then a wider and a narrower pane.
            const size = page.viewportSize()!
            for (const extra of [4, 120, -120, 0]) {
                await page.setViewportSize({ ...size, width: size.width + extra })
                await paneSettled(page)
                await hoverAt(page, 10.5)
                expectEven(await dashes(page))
            }
            // A beat label of another width keeps both ends on a dash; the first dashes barely move.
            const ratio = await page.evaluate(() => devicePixelRatio)
            const anchored = ({ runs }: typeof first) => runs.slice(0, 3).flat()
            const before = anchored(first)
            for (const display of ['both', 'beat'] as const) {
                await page.evaluate(
                    (display) => (window.editorTest.settings.beatDisplay = display),
                    display,
                )
                await expect
                    .poll(async () => {
                        const next = await dashes(page)
                        return (
                            Math.abs(next.to - first.to) > 2 &&
                            Math.abs(next.runs[0]![0] - next.from) <= 1 &&
                            Math.abs(next.runs.at(-1)![1] - next.to) <= 1 &&
                            anchored(next).every(
                                (x, i) => Math.abs(x - before[i]!) <= 1 + 1 / ratio,
                            )
                        )
                    })
                    .toBe(true)
            }
        })

        test('Basic lines stop short of the grid labels they cross', async ({ page }) => {
            await setup(page, 'basic', 16)
            await useTool(page, 'select')
            // The cursor on a labelled beat, away from the hover.
            await page.mouse.move(5, 5)
            const [left, right] = await lanesAt(page, [-6.1, 6.1])
            const [far] = await lanesAt(page, [7])
            const inset = 4
            await page.evaluate(() => (window.editorTest.view.cursorTime = 6))
            await expect
                .poll(async () => {
                    const lit = await cursorLine(page)
                    return [lit.min - (left! + inset), lit.max - (right! - inset)].map(
                        (gap) => Math.abs(gap) <= 1,
                    )
                })
                .toEqual([true, true])
            // Off the labels, it keeps lanes -7 to 7.
            await page.evaluate(() => (window.editorTest.view.cursorTime = 6.25))
            await expect
                .poll(async () => Math.abs((await cursorLine(page)).max - far!) <= 1)
                .toBe(true)
            // Zoomed out, the hover line on a labelled beat would end beside the label.
            await page.evaluate(() => (window.editorTest.settings.width = 100))
            const [zoomedLeft, zoomedRight] = await lanesAt(page, [-6.1, 6.1])
            const { x, y } = await page.evaluate(() => window.editorTest.point(0, 12))
            await page.mouse.move(x, y)
            await expect
                .poll(async () => {
                    const lit = litRange(await lineRow(page, 'hover'))
                    return [lit.min - (zoomedLeft! + inset), lit.max - (zoomedRight! - inset)].map(
                        (gap) => Math.abs(gap) <= 1,
                    )
                })
                .toEqual([true, true])
        })
    })
}

test('Basic zoomed out: the hover line ends at the lanes, clear of its labels', async ({
    page,
}) => {
    await setup(page, 'basic', 24)
    await useTool(page, 'select')
    await hoverAt(page, 10.5)
    const { ratio, alphas, width } = await lineRow(page, 'hover')
    const lanes = await page.evaluate(() => {
        const { view, settings } = window.editorTest
        return [-6, 6].map((lane) => view.w * (0.5 + (lane - view.lane) / settings.width))
    })
    const lit = alphas.flatMap((alpha, x) => (alpha > 0 ? [x / ratio] : []))
    expect(Math.min(...lit)).toBeGreaterThanOrEqual(lanes[0]! - 1)
    expect(Math.max(...lit)).toBeLessThanOrEqual(lanes[1]! + 1)
    expect(Math.max(...lit) - Math.min(...lit)).toBeGreaterThan(width / 4)
})

test('fractional scrolling reuses hover dashes and keeps their screen positions', async ({
    page,
}) => {
    await setup(page, 'basic', 24)
    await useTool(page, 'select')
    await hoverAt(page, 10.5)
    const first = await lineRow(page, 'hover')
    const before = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('canvas.editor-overlay')!
        const context = window.editorRendering.getDrawContext(canvas) as unknown as {
            paths: { stats: { native: number; fallback: number } }
        }
        return context.paths.stats.native + context.paths.stats.fallback
    })
    for (let i = 0; i < 12; i++) {
        await page.evaluate(() => (window.editorTest.view.time += 0.00125))
        const next = await lineRow(page, 'hover')
        const start = litRange(first)
        const current = litRange(next)
        expect(Math.abs(current.min - start.min)).toBeLessThanOrEqual(1 / next.ratio)
        expect(Math.abs(current.max - start.max)).toBeLessThanOrEqual(1 / next.ratio)
        // The line stays under the still pointer; its dash and gap coverage must stay put.
        expect(next.alphas.map((alpha) => alpha >= 64)).toEqual(
            first.alphas.map((alpha) => alpha >= 64),
        )
    }
    const after = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('canvas.editor-overlay')!
        const context = window.editorRendering.getDrawContext(canvas) as unknown as {
            paths: { stats: { native: number; fallback: number } }
        }
        return context.paths.stats.native + context.paths.stats.fallback
    })
    expect(after).toBe(before)
})

test('hovering across a cursor line that ends clear of the labels redraws only the overlay', async ({
    page,
}) => {
    await setup(page, 'basic', 24)
    await useTool(page, 'select')
    await hoverAt(page, 10.5)
    await page.evaluate(() => {
        const { view } = window.editorTest
        view.cursorTime = view.hoverTime
    })
    const { x, y } = await page.evaluate(() => window.editorTest.point(0, 10.5))
    const sweep = async () => {
        for (let dy = -27; dy <= 30; dy += 3) await page.mouse.move(x, y + dy)
        // Until the chart has drawn nothing for 300 ms: a loaded runner draws the frames the moves
        // asked for late, after the moves have returned.
        await page.evaluate(
            () =>
                new Promise<void>((resolve) => {
                    let drawn = window.editorFrames.chart
                    let since = performance.now()
                    const check = () => {
                        if (window.editorFrames.chart !== drawn) {
                            drawn = window.editorFrames.chart
                            since = performance.now()
                        }
                        if (performance.now() - since >= 300) resolve()
                        else requestAnimationFrame(check)
                    }
                    requestAnimationFrame(check)
                }),
        )
    }
    // Once to warm the active-label state, which draws the chart as it goes, then counted.
    await sweep()
    await page.evaluate(() => (window.editorFrames = { chart: 0, overlay: 0 }))
    await sweep()
    const frames = await page.evaluate(() => window.editorFrames)
    expect(frames.chart).toBe(0)
    expect(frames.overlay).toBeGreaterThanOrEqual(4)
})

// Cursor line ends in lanes per chart frame (opaque white lines); `nearWheel`: only near a wheel.
const recordCursorEnds = (page: Page, nearWheel = false) =>
    page.evaluate(async (nearWheel) => {
        const ends: string[] = []
        ;(window as unknown as { cursorEnds: string[] }).cursorEnds = ends
        let wheeled = -Infinity
        addEventListener('wheel', () => (wheeled = performance.now()), { capture: true })
        const { WebGLDrawContext } = await import('/src/rendering/context.ts')
        const proto = WebGLDrawContext.prototype
        const colorProbe = document.createElement('canvas').getContext('2d')!
        const { moveTo, lineTo } = proto
        let from: [number, number] | undefined
        proto.moveTo = function (x, y) {
            from = [x, y]
            return moveTo.call(this, x, y)
        }
        proto.lineTo = function (x, y) {
            colorProbe.fillStyle = String(this.strokeStyle)
            if (
                this.canvas instanceof HTMLCanvasElement &&
                this.canvas.classList.contains('editor-chart') &&
                this.globalAlpha === 1 &&
                colorProbe.fillStyle === '#ffffff' &&
                from?.[1] === y &&
                from[0] < 0 &&
                x > 0 &&
                (!nearWheel || performance.now() - wheeled < 100)
            )
                ends.push(`${from[0]},${x}`)
            return lineTo.call(this, x, y)
        }
    }, nearWheel)

const recordedCursorEnds = (page: Page) =>
    page.evaluate(() => {
        const recorded = (window as unknown as { cursorEnds: string[] }).cursorEnds
        const ends = [...recorded]
        recorded.length = 0
        return ends
    })

test('in playback, the Basic cursor line keeps its ends as grid labels pass it', async ({
    page,
}) => {
    await recordCursorEnds(page)
    await setup(page, 'basic', 16)
    await useTool(page, 'select')
    await page.mouse.move(5, 5)
    await page.evaluate(() => {
        const { settings, view } = window.editorTest
        settings.pps = 200
        view.cursorTime = 5
    })
    const ends = await page.evaluate(async () => {
        const player = await import('/src/editor/player.ts')
        const recorded = (window as unknown as { cursorEnds: string[] }).cursorEnds
        // From the start, after the frames at rest, which may meet a label.
        recorded.length = 0
        player.startOrStopPlayer()
        // At least two seconds, and until enough frames are drawn, however slow the machine.
        const end = performance.now() + 20000
        await new Promise((resolve) => setTimeout(resolve, 2000))
        while (recorded.length <= 20 && performance.now() < end)
            await new Promise((resolve) => setTimeout(resolve, 50))
        player.startOrStopPlayer()
        // Until the stop, before the next frame at rest.
        return [...recorded]
    })
    // Past several labelled beats.
    expect(ends.length).toBeGreaterThan(20)
    expect([...new Set(ends)]).toEqual(['-7,7'])
})

test('scrubbing from the preview, the Basic cursor line keeps its ends as grid labels pass it', async ({
    page,
}) => {
    await page.route('**/resource/skin.scp*', (route) => route.fulfill({ body: resource('skins') }))
    await page.route('**/resource/particle.scp*', (route) =>
        route.fulfill({ body: resource('particles') }),
    )
    // A wheel slower than the scrub's gap ends it, and a rest near a label rightly cuts the line.
    await recordCursorEnds(page, true)
    await setup(page, 'basic', 16)
    await useTool(page, 'select')
    await page.evaluate(() => {
        const { settings, view } = window.editorTest
        settings.pps = 400
        settings.playFollow = true
        settings.previewPosition = 'top'
        settings.topDockHeight = 200
        settings.showPreview = true
        view.cursorTime = 5.25
    })
    const preview = page.locator('.preview-transport-root')
    await expect(preview).toBeVisible()
    const box = (await preview.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await recordedCursorEnds(page)
    // Wheel up scrubs later, the grid scrolling past the held cursor.
    for (let event = 0; event < 50; event++) {
        await page.mouse.wheel(0, -20)
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    }
    const ends = await recordedCursorEnds(page)
    // Past several labelled beats.
    expect(await page.evaluate(() => window.editorTest.view.cursorTime)).toBeGreaterThan(6.1)
    expect(ends.length).toBeGreaterThan(20)
    expect([...new Set(ends)]).toEqual(['-7,7'])
})
