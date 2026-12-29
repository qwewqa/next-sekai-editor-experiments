import { expect, test, type Page } from '@playwright/test'
import { expectNoPageErrors, openEditor, settle } from './editorFixture'

type Text = { text: string; x: number; y: number; frame: number }

declare global {
    interface Window {
        drawnTexts: { chart: Text[]; overlay: Text[] }
    }
}

test.beforeEach(async ({ page }) => {
    await openEditor(page)
    // Texts the chart and the ghosts (composited onto the overlay) draw, in pane pixels, by frame.
    await page.evaluate(async () => {
        window.drawnTexts = { chart: [], overlay: [] }
        const { RenderSurface, WebGLDrawContext } = await import('/src/rendering/context.ts')
        const record = (
            ctx: InstanceType<typeof WebGLDrawContext>,
            text: string,
            x: number,
            y: number,
        ) => {
            const canvas = ctx.canvas
            const chart = document.querySelector<HTMLCanvasElement>('canvas.editor-chart')
            const kind =
                canvas === chart
                    ? 'chart'
                    : canvas instanceof RenderSurface && canvas.width === chart?.width
                      ? 'overlay'
                      : undefined
            if (kind) {
                const m = ctx.getTransform()
                window.drawnTexts[kind].push({
                    text,
                    x: (m.a * x + m.c * y + m.e) / devicePixelRatio,
                    y: (m.b * x + m.d * y + m.f) / devicePixelRatio,
                    frame: window.editorFrames[kind],
                })
            }
        }
        // Annotation and grid paths bypass fillText. Keep alphabetic-baseline pane
        // coordinates so the existing alignment and exclusion assertions hold.
        const drawEditorLabel = WebGLDrawContext.prototype.drawEditorLabel
        WebGLDrawContext.prototype.drawEditorLabel = function (
            text,
            x,
            y,
            color,
            fontFamily,
            scale,
            size,
            align,
            middle,
            alignToPixels,
        ) {
            record(this, text, x, y + size * middle)
            return drawEditorLabel.call(
                this,
                text,
                x,
                y,
                color,
                fontFamily,
                scale,
                size,
                align,
                middle,
                alignToPixels,
            )
        }
        const drawPreparedEditorLabel = WebGLDrawContext.prototype.drawPreparedEditorLabel
        WebGLDrawContext.prototype.drawPreparedEditorLabel = function (label, x, y, opacity) {
            record(this, label.text, x, y + label.baseline * label.inverseScale)
            return drawPreparedEditorLabel.call(this, label, x, y, opacity)
        }
        const drawGridLabel = WebGLDrawContext.prototype.drawGridLabel
        WebGLDrawContext.prototype.drawGridLabel = function (
            text,
            x,
            y,
            fontFamily,
            scale,
            align,
            middle,
        ) {
            record(this, text, x, y + 0.4 * middle)
            return drawGridLabel.call(this, text, x, y, fontFamily, scale, align, middle)
        }
    })
})

test.afterEach(({ page }) => expectNoPageErrors(page))

/** The texts of each canvas's last frame. */
const lastFrame = (page: Page) =>
    page.evaluate(() => {
        const last = (kind: 'chart' | 'overlay') =>
            window.drawnTexts[kind].filter(({ frame }) => frame === window.editorFrames[kind])
        return { chart: last('chart'), overlay: last('overlay') }
    })

// Before the change at beat 2 the fixture's 120 BPM: a fixture beat is half a second.
const point = (page: Page, lane: number, seconds: number) =>
    page.evaluate(({ lane, beat }) => window.editorTest.point(lane, beat), {
        lane,
        beat: seconds * 2,
    })

for (const layout of ['basic', 'composed'] as const)
    for (const toolName of ['bpm', 'select'] as const)
        test(`${layout}, ${toolName} tool: beat labels make room for a dragged BPM change's ghost label`, async ({
            page,
        }, testInfo) => {
            await page.evaluate(
                async ({ layout, toolName }) => {
                    const { fixtures, show, view } = window.editorTest
                    const pivot = fixtures.events.stagePivotEvents[0]!
                    // Changing the tempo, a Composed move shows a ghost too.
                    show(
                        {
                            ...fixtures.interaction,
                            ...(layout === 'composed'
                                ? {
                                      isDynamicStages: true,
                                      stagePivotEvents: [{ ...pivot, beat: 0, pivotLane: 2 }],
                                  }
                                : {}),
                            bpms: [
                                { beat: 0, bpm: 120 },
                                { beat: 2, bpm: 60 },
                            ],
                        },
                        1.5,
                    )
                    view.layout = layout
                    const { switchToolTo } = await import('/src/editor/tools/index.ts')
                    switchToolTo(toolName)
                },
                { layout, toolName },
            )
            await settle(page)
            const lanePx = await page.evaluate(
                () => window.editorTest.view.w / window.editorTest.settings.width,
            )
            const pane = (await page.locator('canvas.editor-chart').boundingBox())!
            // Beat 3 is at 2 s, after the 60 BPM change at 1 s.
            const beat3 = (await point(page, 0, 2)).y - pane.y
            const beatLabels = (texts: Text[]) =>
                texts.filter(({ x }) => Math.abs(x - (pane.width / 2 + 6.1 * lanePx)) < 2)
            const near = (texts: Text[], y: number) =>
                beatLabels(texts).filter((text) => Math.abs(text.y - y) < 0.45 * lanePx)

            const before = await lastFrame(page)
            expect(near(before.chart, beat3).map(({ text }) => text)).toEqual(['2.2'])

            // The preview takes the beat label's place even before a drag.
            const target = await point(page, toolName === 'bpm' ? -4 : 6.4, 2)
            if (toolName === 'bpm') {
                await page.mouse.move(target.x, target.y)
                await settle(page)
                expect(await page.evaluate(() => window.editorTest.snapshot().creating)).toEqual([
                    { type: 'bpm', beat: 3 },
                ])
                const hover = await lastFrame(page)
                expect(near(hover.overlay, beat3).map(({ text }) => text)).toEqual(['60'])
                expect(near(hover.chart, beat3)).toEqual([])
            }

            const from = await point(page, toolName === 'bpm' ? -4 : 6.4, 1)
            await page.mouse.move(from.x, from.y)
            await page.mouse.down()
            await page.mouse.move(target.x, target.y, { steps: 6 })
            await settle(page)
            expect(await page.evaluate(() => window.editorTest.snapshot().creating)).toEqual([
                { type: 'bpm', beat: 3 },
            ])
            const during = await lastFrame(page)
            const ghost = during.overlay.find(({ text }) => text === '60')
            expect(ghost, 'the ghost label').toBeDefined()
            // Drawn as the committed change's label at 1 s is, at beat 3.
            const committed = during.chart.find(({ text }) => text === '60')!
            const beat2 = (await point(page, 0, 1)).y - pane.y
            expect(Math.abs(ghost!.y - committed.y - (beat3 - beat2))).toBeLessThan(0.5)
            // No beat label beside it.
            expect(near(during.chart, beat3)).toEqual([])
            await page.screenshot({ path: testInfo.outputPath(`drag-${layout}-${toolName}.png`) })

            // Escape clears the drag. Releasing the mouse can start another preview.
            await page.keyboard.press('Escape')
            await settle(page)
            const canceled = await lastFrame(page)
            expect(near(canceled.overlay, beat3)).toEqual([])
            expect(near(canceled.chart, beat3).map(({ text }) => text)).toEqual(['2.2'])
            await page.mouse.up()
        })

for (const layout of ['basic', 'composed'] as const)
    test(`${layout}: a paste drag of a BPM change makes room for its ghost label`, async ({
        page,
    }, testInfo) => {
        await page.evaluate((layout) => {
            Object.defineProperty(navigator.clipboard, 'writeText', {
                configurable: true,
                value: async () => undefined,
            })
            Object.defineProperty(navigator.clipboard, 'readText', {
                configurable: true,
                value: async () => '',
            })
            const { fixtures, history, show, settings, view } = window.editorTest
            settings.theme = 'dark'
            const pivot = fixtures.events.stagePivotEvents[0]!
            show(
                {
                    ...fixtures.interaction,
                    ...(layout === 'composed'
                        ? {
                              isDynamicStages: true,
                              stagePivotEvents: [{ ...pivot, beat: 0, pivotLane: 2 }],
                          }
                        : {}),
                    bpms: [
                        { beat: 0, bpm: 120 },
                        { beat: 2, bpm: 60 },
                    ],
                },
                1.5,
            )
            const entity = [...history.state.value.store.grid.bpm.values()]
                .flatMap((entities) => [...entities])
                .find(({ beat }) => beat === 2)!
            history.replaceState({ ...history.state.value, selectedEntities: [entity] })
            view.layout = layout
        }, layout)
        const change = await point(page, 0, 1)
        await page.mouse.move(change.x, change.y)
        await settle(page)
        await page.keyboard.press('c')
        await expect
            .poll(() =>
                page.evaluate(async () => {
                    const { clipboardEntry } = await import('/src/clipboard/index.ts')
                    return clipboardEntry.value?.data?.beat
                }),
            )
            .toBe(2)
        await page.evaluate(async () => {
            const { switchToolTo } = await import('/src/editor/tools/index.ts')
            switchToolTo('paste')
        })
        await settle(page)
        const lanePx = await page.evaluate(
            () => window.editorTest.view.w / window.editorTest.settings.width,
        )
        const pane = (await page.locator('canvas.editor-chart').boundingBox())!
        // 4 s is beat 5, at 60 BPM after beat 2.
        const at = await point(page, 0, 4)
        const y = at.y - pane.y
        const nearLabels = (texts: Text[]) =>
            texts.filter(
                (text) =>
                    Math.abs(text.x - (pane.width / 2 + 6.1 * lanePx)) < 2 &&
                    Math.abs(text.y - y) < 0.45 * lanePx,
            )
        // The paste preview takes the beat label's place too.
        await page.mouse.move(at.x, at.y)
        await settle(page)
        const hover = await lastFrame(page)
        expect(nearLabels(hover.overlay).map(({ text }) => text)).toEqual(['60'])
        expect(nearLabels(hover.chart)).toEqual([])

        await page.mouse.move(at.x, at.y + 40)
        await page.mouse.down()
        await page.mouse.move(at.x, at.y, { steps: 6 })
        await settle(page)
        const during = await lastFrame(page)
        const ghost = during.overlay.find(({ text }) => text === '60')!
        const committed = during.chart.find(({ text }) => text === '60')!
        expect(Math.abs(ghost.y - committed.y - (at.y - change.y))).toBeLessThan(0.5)
        expect(nearLabels(during.chart)).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`paste-${layout}-dark.png`) })

        // Escape cancels: the label comes back.
        await page.keyboard.press('Escape')
        await page.mouse.up()
        await page.mouse.move(0, at.y)
        await settle(page)
        expect(nearLabels((await lastFrame(page)).chart).map(({ text }) => text)).toEqual(['2.4'])
    })

/** Shows BPM changes at beats 0 (120) and 2 (60) in Basic with the BPM tool. */
const showBpmChanges = (page: Page) =>
    page.evaluate(async () => {
        const { fixtures, show, view } = window.editorTest
        show(
            {
                ...fixtures.interaction,
                bpms: [
                    { beat: 0, bpm: 120 },
                    { beat: 2, bpm: 60 },
                ],
            },
            1.5,
        )
        view.layout = 'basic'
        const { switchToolTo } = await import('/src/editor/tools/index.ts')
        switchToolTo('bpm')
    })

/** The beat column's texts within half a label of a time's y. */
const beatColumn = async (page: Page, texts: Text[], seconds: number) => {
    const pane = (await page.locator('canvas.editor-chart').boundingBox())!
    const { y, lanePx } = await page.evaluate(
        (seconds) => ({
            y: window.editorTest.point(0, seconds * 2).y,
            lanePx: window.editorTest.view.w / window.editorTest.settings.width,
        }),
        seconds,
    )
    return texts
        .filter(
            (text) =>
                Math.abs(text.x - (pane.width / 2 + 6.1 * lanePx)) < 2 &&
                Math.abs(text.y - (y - pane.y)) < 0.45 * lanePx,
        )
        .map(({ text }) => text)
}

test('basic: a dropped BPM change keeps the room it had as a ghost', async ({ page }) => {
    await showBpmChanges(page)
    await settle(page)
    // Beat 3 is at 2 s.
    expect(await beatColumn(page, (await lastFrame(page)).chart, 2)).toEqual(['2.2'])
    const from = await point(page, -4, 1)
    const to = await point(page, -4, 2)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    await settle(page)
    expect(await beatColumn(page, (await lastFrame(page)).chart, 2)).toEqual([])
    // Dropped without Escape: the committed label takes the beat label's place at beat 3, and
    // the beat label at beat 2 comes back.
    await page.mouse.up()
    await page.mouse.move(0, to.y)
    await settle(page)
    expect(
        await page.evaluate(() =>
            [...window.editorTest.history.state.value.store.grid.bpm.values()]
                .flatMap((entities) => [...entities])
                .map(({ beat }) => beat)
                .sort(),
        ),
    ).toEqual([0, 3])
    const after = (await lastFrame(page)).chart
    // Beat 3 is now at 1.5 s, beat 2 at 1 s.
    expect(await beatColumn(page, after, 1.5)).toEqual(['60'])
    expect(await beatColumn(page, after, 1)).toEqual(['1.3'])
})

test('basic: with BPMs hidden, a drag still makes room for the ghost label it draws', async ({
    page,
}) => {
    await showBpmChanges(page)
    await page.evaluate(() => {
        const { settings, view } = window.editorTest
        view.visibilities.bpm = false
        settings.showOtherObjects = false
    })
    await settle(page)
    expect(await beatColumn(page, (await lastFrame(page)).chart, 3)).toEqual(['2.3'])
    // Adding a change at beat 4, at 3 s, by dragging from 3.5 s.
    const from = await point(page, -4, 3.5)
    const to = await point(page, -4, 3)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    await settle(page)
    expect(await page.evaluate(() => window.editorTest.snapshot().creating)).toEqual([
        { type: 'bpm', beat: 4 },
    ])
    const during = await lastFrame(page)
    expect(await beatColumn(page, during.overlay, 3), 'the ghost label').toHaveLength(1)
    expect(await beatColumn(page, during.chart, 3)).toEqual([])
    await page.keyboard.press('Escape')
    await settle(page)
    expect(await beatColumn(page, (await lastFrame(page)).chart, 3)).toEqual(['2.3'])
    await page.mouse.up()
    await settle(page)
    const hover = await lastFrame(page)
    expect(await beatColumn(page, hover.overlay, 3)).toEqual(['60'])
    expect(await beatColumn(page, hover.chart, 3)).toEqual([])
    await page.mouse.move(0, to.y)
    await settle(page)
    expect(await beatColumn(page, (await lastFrame(page)).chart, 3)).toEqual(['2.3'])
})
