import { expect, test, type Page } from '@playwright/test'
import { openEditor, touchInput, type TouchInput } from './editorFixture'

test.use({ hasTouch: true })

let touch: TouchInput

test.beforeEach(async ({ page }) => {
    await openEditor(page)
    touch = await touchInput(page)
})

/** Two lone notes at beat 2, centred on lanes -3 and 3. */
const showNotes = (page: Page) =>
    page.evaluate(async () => {
        const { fixtures, show, nextTick, settings } = window.editorTest
        // A finger held still for half a second opens the context menu and ends the drag, which
        // a loaded runner can leave between a gesture's events.
        settings.touchLongPressContextMenu = false
        const template = fixtures.interaction.slides.flat()[0]!
        show(
            {
                ...fixtures.interaction,
                slides: [-4, 2].map((left) => [
                    { ...template, beat: 2, left, size: 2, isAttached: false },
                ]),
            },
            1.1,
        )
        await nextTick()
    })

const point = (page: Page, lane: number, beat: number) =>
    page.evaluate(([lane, beat]) => window.editorTest.point(lane, beat), [lane, beat] as const)

const notes = (page: Page) =>
    page.evaluate(() =>
        window.editorTest
            .snapshot()
            .notes.map(({ beat, left }) => ({ beat, left }))
            .sort((a, b) => a.left! - b.left!),
    )

for (const order of ['mouse', 'touch'] as const)
    test(`a touch drag during a mouse drag is ignored, released ${order} first`, async ({
        page,
    }) => {
        await showNotes(page)
        await page.keyboard.press('a')
        const a = await point(page, -3, 2)
        const aTo = await point(page, -1, 2.5)
        const b = await point(page, 3, 2)
        const bTo = await point(page, 5, 2.5)
        await page.mouse.move(a.x, a.y)
        await page.mouse.down()
        await page.mouse.move(aTo.x, aTo.y, { steps: 4 })
        await touch('touchStart', [[b.x, b.y]])
        for (let step = 1; step <= 4; step++)
            await touch('touchMove', [
                [b.x + ((bTo.x - b.x) * step) / 4, b.y + ((bTo.y - b.y) * step) / 4],
            ])
        if (order === 'mouse') {
            await page.mouse.up()
            await touch('touchEnd', [])
        } else {
            await touch('touchEnd', [])
            await page.mouse.up()
        }
        // The mouse drag moves its note; the touch drag starts nothing.
        expect(await notes(page)).toEqual([
            { beat: 2.5, left: -2 },
            { beat: 2, left: 2 },
        ])
    })

test('a mouse drag during a touch drag is ignored', async ({ page }) => {
    await showNotes(page)
    await page.keyboard.press('a')
    const a = await point(page, -3, 2)
    const aTo = await point(page, -1, 2.5)
    const b = await point(page, 3, 2)
    const bTo = await point(page, 5, 2.5)
    await touch('touchStart', [[b.x, b.y]])
    for (let step = 1; step <= 4; step++)
        await touch('touchMove', [
            [b.x + ((bTo.x - b.x) * step) / 4, b.y + ((bTo.y - b.y) * step) / 4],
        ])
    await page.mouse.move(a.x, a.y)
    await page.mouse.down()
    await page.mouse.move(aTo.x, aTo.y, { steps: 4 })
    await page.mouse.up()
    // A click in place during the drag adds nothing either.
    await page.mouse.click(aTo.x, aTo.y)
    await touch('touchEnd', [])
    expect(await notes(page)).toEqual([
        { beat: 2, left: -4 },
        { beat: 2.5, left: 4 },
    ])
})

test('two fingers still pinch to zoom', async ({ page }) => {
    await showNotes(page)
    const before = await page.evaluate(() => window.editorTest.settings.pps)
    const { x, y } = await point(page, 0, 2)
    await touch('touchStart', [
        [x, y - 50],
        [x, y + 50],
    ])
    for (let step = 1; step <= 4; step++)
        await touch('touchMove', [
            [x, y - 50 - step * 25],
            [x, y + 50 + step * 25],
        ])
    await touch('touchEnd', [])
    expect(await page.evaluate(() => window.editorTest.settings.pps)).toBeGreaterThan(before)
})

test('a lane limit change after a touch shows no ghost where it ended', async ({ page }) => {
    await showNotes(page)
    await page.keyboard.press('a')
    const { x, y } = await point(page, 0, 3)
    await touch('touchStart', [
        [x - 40, y],
        [x + 40, y],
    ])
    for (let step = 1; step <= 4; step++)
        await touch('touchMove', [
            [x - 40, y - step * 10],
            [x + 40, y - step * 10],
        ])
    await touch('touchEnd', [])
    const ghosts = () =>
        page.evaluate(() => {
            const { view } = window.editorTest
            return { hidden: view.isHoverHidden, creating: view.entities.creating.length }
        })
    expect(await ghosts()).toEqual({ hidden: true, creating: 0 })
    await page.evaluate(async () => {
        const { commands } = await import('/src/editor/commands/index.ts')
        await commands.laneLimitSix.execute()
    })
    expect(await ghosts()).toEqual({ hidden: true, creating: 0 })
})

test('holding a finger still during a mouse drag opens no menu', async ({ page }) => {
    await showNotes(page)
    await page.keyboard.press('a')
    const a = await point(page, -3, 2)
    const aTo = await point(page, -1, 2.5)
    const b = await point(page, 3, 2)
    await page.mouse.move(a.x, a.y)
    await page.mouse.down()
    await page.mouse.move(aTo.x, aTo.y, { steps: 4 })
    await touch('touchStart', [[b.x, b.y]])
    await page.waitForTimeout(700)
    await expect(page.getByRole('menu')).toHaveCount(0)
    await touch('touchEnd', [])
    await page.mouse.up()
    expect(await notes(page)).toEqual([
        { beat: 2.5, left: -2 },
        { beat: 2, left: 2 },
    ])
})

/** The hover labels, the top edge labels, and whether the grid and overlay know the hover. */
const hoverState = (page: Page) =>
    page.evaluate(async () => {
        const { edgeLabelBoxes, hoverFigureOffset, hoverLabelCenter } =
            await import('/src/editor/edgeLabels.ts')
        const visible = (selector: string) =>
            [...document.querySelectorAll(selector)].map(
                (span) => getComputedStyle(span).visibility === 'visible',
            )
        const canvas = document.querySelector<HTMLCanvasElement>('canvas.editor-overlay')!
        const pixels = window.editorRendering
            .getDrawContext(canvas)
            .getImageData(0, 0, canvas.width, canvas.height).data
        let drawn = false
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) drawn = true
        const { left, right } = edgeLabelBoxes.value
        return {
            hover: visible('.editor-hover-labels > span'),
            top: visible('.editor-range-labels > div:first-child > span'),
            // The grid leaves out its labels under the hover labels' boxes.
            gridSkipsHover: [left, right].map((boxes) =>
                boxes.some(
                    ({ top, bottom }) =>
                        Math.abs(
                            (top + bottom) / 2 - hoverLabelCenter.value + hoverFigureOffset.value,
                        ) < 0.01,
                ),
            ),
            drawn,
        }
    })

test('a hold delivered in a burst does not turn into a tap', async ({ page }) => {
    const { x, y, cursorTime } = await page.evaluate(() => {
        const { view, fixtures, show, point } = window.editorTest
        show(fixtures.interaction, 5)
        // The gesture lasted more than 250 ms, but both events reached the editor together.
        window.addEventListener(
            'touchstart',
            (event) => {
                Object.defineProperty(event, 'timeStamp', { value: event.timeStamp - 300 })
            },
            { capture: true, once: true },
        )
        return { ...point(-9, 10), cursorTime: view.cursorTime }
    })
    await page.touchscreen.tap(x, y)
    expect(await page.evaluate(() => window.editorTest.view.cursorTime)).toBe(cursorTime)
})

test('a tap shows the marker at the cursor it placed, a mouse move replaces it, and touch then hides it', async ({
    page,
}) => {
    // A quarter beat 15 to 30 pixels below the top, where the labels cover the top edge labels.
    const { x, y, time } = await page.evaluate(() => {
        const { view, settings, show, fixtures, point } = window.editorTest
        show(fixtures.interaction, 5)
        const beat = Math.floor((view.time + (view.h / 2 - 15) / settings.pps) * 8) / 4
        return { ...point(-9, beat), time: beat / 2 }
    })
    const state = () => hoverState(page)
    const hidden = {
        hover: [false, false],
        top: [true, true],
        gridSkipsHover: [false, false],
        drawn: false,
    }
    const shown = {
        hover: [true, true],
        top: [false, false],
        gridSkipsHover: [true, true],
        drawn: true,
    }

    await page.touchscreen.tap(x, y)
    await expect.poll(state).toEqual(shown)
    expect(await page.evaluate(() => window.editorTest.view.cursorTime)).toBe(time)

    await page.mouse.move(x, y + 1)
    await expect.poll(state).toEqual(shown)
    expect(await page.evaluate(() => window.editorTest.view.touchMarker)).toBeUndefined()

    // A pinch starts by clearing the mouse's marker, and the mouse left no touch marker.
    await touch('touchStart', [
        [x, y + 100],
        [x + 100, y + 100],
    ])
    await expect.poll(state).toEqual(hidden)
    for (let step = 1; step <= 4; step++)
        await touch('touchMove', [
            [x, y + 100],
            [x + 100 + step * 25, y + 100],
        ])
    await touch('touchEnd', [])
    await expect.poll(state).toEqual(hidden)

    // A drag shows it while the finger is down.
    await touch('touchStart', [[x, y + 100]])
    for (let step = 1; step <= 4; step++) await touch('touchMove', [[x + step * 20, y]])
    await expect.poll(async () => (await state()).hover).toEqual([true, true])
    await touch('touchEnd', [])
    await expect.poll(state).toEqual(hidden)
})

test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 } })

    test('a device without hover starts with no hover marker', async ({ page }) => {
        expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true)
        await expect
            .poll(() => hoverState(page))
            .toEqual({
                hover: [false, false],
                top: [true, true],
                gridSkipsHover: [false, false],
                drawn: false,
            })
        // The first mouse move shows it.
        const pane = (await page.locator('canvas.editor-chart').boundingBox())!
        await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2)
        await expect.poll(async () => (await hoverState(page)).hover).toEqual([true, true])
    })
})

test('a three-finger tap plays, and another stops, as Space does', async ({ page }) => {
    await showNotes(page)
    const isPlaying = () =>
        page.evaluate(async () => {
            const { isPlaying } = await import('/src/player.ts')
            return isPlaying.value
        })
    const at = await point(page, 0, 2)
    // In one task, so the tap stays quick on a loaded machine.
    const threeTap = () =>
        page.evaluate(({ x, y }) => {
            const target = document.querySelector('.editor')!
            const touches = [-40, 0, 40].map(
                (dx, identifier) => new Touch({ identifier, target, clientX: x + dx, clientY: y }),
            )
            for (const type of ['touchstart', 'touchend'])
                target.dispatchEvent(
                    new TouchEvent(type, {
                        changedTouches: touches,
                        bubbles: true,
                        cancelable: true,
                    }),
                )
        }, at)
    const cursor = () => page.evaluate(() => window.editorTest.view.cursorTime)
    expect(await isPlaying()).toBe(false)
    await threeTap()
    await expect.poll(isPlaying).toBe(true)
    // The fixture parks the cursor at 100 until playback first moves it.
    await expect.poll(cursor).toBeLessThan(100)
    const start = await cursor()
    await expect.poll(cursor).toBeGreaterThan(start + 0.5)
    await threeTap()
    await expect.poll(isPlaying).toBe(false)
    // The cursor stays where playback reached, as a pause leaves it.
    const stopped = await cursor()
    expect(stopped).toBeGreaterThan(start + 0.5)
    await page.waitForTimeout(300)
    expect(await cursor()).toBe(stopped)
    await threeTap()
    await expect.poll(isPlaying).toBe(true)
})

const paneBounds = (page: Page) =>
    page.evaluate(() => {
        const { x, y, w, h } = window.editorTest.view
        return { x, y, w, h }
    })

/** Presses, moves in steps and, unless held, releases one mouse button or finger. */
const press = async (
    page: Page,
    input: 'mouse' | 'touch',
    from: { x: number; y: number },
    to: { x: number; y: number },
    release = true,
) => {
    const steps = 6
    const at = (step: number): [number, number] => [
        from.x + ((to.x - from.x) * step) / steps,
        from.y + ((to.y - from.y) * step) / steps,
    ]
    if (input === 'mouse') {
        await page.mouse.move(from.x, from.y)
        await page.mouse.down()
        await page.mouse.move(to.x, to.y, { steps })
        if (release) await page.mouse.up()
    } else {
        await touch('touchStart', [at(0)])
        for (let step = 1; step <= steps; step++) await touch('touchMove', [at(step)])
        if (release) await touch('touchEnd', [])
    }
}

test('a touch drag past the pane edge lands where a mouse drag does', async ({ page }) => {
    const landing = async (input: 'mouse' | 'touch') => {
        await showNotes(page)
        await page.evaluate(() => {
            window.editorTest.settings.dragToPanX = false
            window.editorTest.settings.dragToPanY = false
        })
        await page.keyboard.press('a')
        const from = await point(page, -3, 2)
        const pane = await paneBounds(page)
        await press(page, input, from, { x: pane.x - 150, y: from.y })
        return await notes(page)
    }
    const mouse = await landing('mouse')
    // Held at the pane's edge, short of the lane limit.
    expect(mouse[0]!.left).toBeLessThan(-4)
    expect(mouse[0]!.left).toBeGreaterThan(-13)
    expect(await landing('touch')).toEqual(mouse)
})

test('a quick scroll that leaves the pane follows the finger the whole way', async ({ page }) => {
    await showNotes(page)
    await page.evaluate(() => {
        window.editorTest.settings.touchQuickScrollWidth = 200
        window.editorTest.view.time = 30
    })
    const pane = await paneBounds(page)
    const from = { x: pane.x + pane.w - 20, y: pane.y + 100 }
    const to = { x: from.x, y: pane.y - 60 }
    const before = await page.evaluate(() => window.editorTest.view.time)
    await press(page, 'touch', from, to, false)
    const pps = await page.evaluate(() => window.editorTest.settings.pps)
    // The view follows the finger a frame later, which a loaded runner draws late.
    await expect
        .poll(async () => (before - (await page.evaluate(() => window.editorTest.view.time))) * pps)
        .toBeCloseTo(from.y - to.y, 0)
    await touch('touchEnd', [])
})

for (const side of ['right', 'left'] as const)
    test.describe(`quick scroll zone edge on the ${side}`, () => {
        // Towards the chart's middle from the zone's inner edge.
        const inward = side === 'right' ? -1 : 1

        /** A wide note across the zone's inner edge at beat 2, and that edge's x. */
        const setup = async (page: Page) => {
            const edge = await page.evaluate(async (side) => {
                const { fixtures, show, view, settings, nextTick } = window.editorTest
                settings.touchQuickScrollWidth = 200
                settings.touchQuickScrollSide = side
                settings.dragToPanX = false
                settings.dragToPanY = false
                // As in showNotes, a loaded runner must not turn a gesture into a long press.
                settings.touchLongPressContextMenu = false
                const x = side === 'right' ? view.x + view.w - 200 : view.x + 200
                const lane = view.lane + ((x - view.x) / view.w - 0.5) * settings.width
                const template = fixtures.interaction.slides.flat()[0]!
                show(
                    {
                        ...fixtures.interaction,
                        slides: [
                            [
                                {
                                    ...template,
                                    beat: 2,
                                    left: Math.round(lane) - 2,
                                    size: 4,
                                    isAttached: false,
                                },
                            ],
                        ],
                    },
                    1.1,
                )
                await nextTick()
                return x
            }, side)
            await page.keyboard.press('a')
            const { y } = await point(page, 0, 2)
            return { edge, y }
        }
        const viewTime = (page: Page) => page.evaluate(() => window.editorTest.view.time)

        test('a press just outside the zone that moves into it drags the note', async ({
            page,
        }) => {
            const { edge, y } = await setup(page)
            const before = await notes(page)
            const time = await viewTime(page)
            await press(
                page,
                'touch',
                { x: edge + 5 * inward, y },
                { x: edge - 35 * inward, y: y - 30 },
            )
            await expect.poll(() => notes(page)).not.toEqual(before)
            expect(await viewTime(page)).toBe(time)
        })

        test('a press just inside the zone that moves out of it scrolls', async ({ page }) => {
            const { edge, y } = await setup(page)
            const before = await notes(page)
            const time = await viewTime(page)
            await press(
                page,
                'touch',
                { x: edge - 5 * inward, y },
                { x: edge + 35 * inward, y: y - 30 },
            )
            await expect.poll(() => viewTime(page)).not.toBe(time)
            expect(await notes(page)).toEqual(before)
        })
    })
