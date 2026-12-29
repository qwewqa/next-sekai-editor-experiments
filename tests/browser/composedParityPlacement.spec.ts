import { expect, test, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

type Seed = {
    size?: number
    left?: number
    division?: number
    snapping?: 'absolute' | 'relative'
    changing?: boolean
}
const seed = async (
    page: Page,
    { size = 3, left, division = 1, snapping = 'absolute', changing = false }: Seed = {},
) => {
    await page.evaluate(
        async ({ size, left, division, snapping, changing }) => {
            const { fixtures, show, view, settings } = window.editorTest
            const base = fixtures.interaction.slides[0]![0]!
            const pivot = fixtures.events.stagePivotEvents[0]!
            const transform = fixtures.events.stageTransformEvents[0]!
            show(
                {
                    ...fixtures.interaction,
                    isDynamicStages: true,
                    stagePivotEvents: [
                        {
                            ...pivot,
                            beat: 0,
                            pivotLane: 1.25,
                            divisionSize: 3,
                            divisionParity: 'odd',
                            eventEase: 'inStep',
                        },
                        ...(changing
                            ? [
                                  {
                                      ...pivot,
                                      beat: 4,
                                      pivotLane: 3.25,
                                      divisionSize: 2,
                                      divisionParity: 'odd' as const,
                                      eventEase: 'linear' as const,
                                  },
                              ]
                            : []),
                    ],
                    stageTransformEvents: [{ ...transform, beat: 0, xTranslation: -0.25 }],
                    slides: left === undefined ? [] : [[{ ...base, beat: 4, left, size }]],
                },
                3,
            )
            view.layout = 'composed'
            view.noteSize = size
            view.laneDivision = division
            view.laneSnapping = snapping
            view.snapping = 'absolute'
            settings.maxLane = 0
            const { defaultNoteProperties } = await import('/src/editor/tools/note/index.ts')
            const { defaultSlideProperties } = await import('/src/editor/tools/slide/index.ts')
            defaultNoteProperties.value = { copyProperties: false }
            defaultSlideProperties.value = { copyProperties: false }
        },
        { size, left, division, snapping, changing },
    )
}

const drag = async (page: Page, from: [number, number], to: [number, number]) => {
    const points = await page.evaluate(
        ({ from, to }) => ({
            from: window.editorTest.point(...from),
            to: window.editorTest.point(...to),
        }),
        { from, to },
    )
    await page.mouse.move(points.from.x, points.from.y)
    await page.mouse.down()
    await page.mouse.move(points.to.x, points.to.y, { steps: 4 })
}

const ghost = (page: Page) =>
    page.evaluate(async () => {
        const { view } = window.editorTest
        const { sceneState, isScenePreview } = await import('/src/editor/sceneState.ts')
        const preview = isScenePreview.value
            ? sceneState.value.selectedEntities
            : view.entities.creating
        return preview
            .filter((entity) => entity.type === 'note')
            .map(({ beat, left, size }) => ({ beat, left, size }))
    })
const notes = (page: Page) =>
    page.evaluate(() =>
        window.editorTest.snapshot().notes.map(({ beat, left, size }) => ({ beat, left, size })),
    )

test.beforeEach(({ page }) => openEditor(page))

const pressTool = async (page: Page, name: string, shortcut: string) => {
    await page.keyboard.press(shortcut)
    const toolbar = page.locator('.chart-pane [data-editor-toolbar]')
    const face = toolbar
        .locator(':scope > div > div > button')
        .and(page.getByTitle(new RegExp(`^${name}(?: |$)`, 'i')))
    await expect(face).toHaveAttribute('aria-pressed', 'true')
}

const tools = [
    ['note', 'a'],
    ['slide', 's'],
] as const

for (const [name, shortcut] of tools) {
    test(`${name} snaps odd and even widths to odd stage divisions`, async ({ page }) => {
        for (const division of [1, 2, 3, 4, 5])
            for (const size of [1, 2, 3]) {
                await seed(page, { division, size })
                await page.keyboard.press(shortcut)
                const point = await page.evaluate(() => window.editorTest.point(2.5, 4))
                await page.mouse.move(point.x, point.y)
                await expect.poll(() => ghost(page)).toEqual([{ beat: 4, left: 1.5, size }])
                await page.mouse.click(point.x, point.y)
                expect(await notes(page)).toEqual([{ beat: 4, left: 1.5, size }])
            }
    })
}

test('moving a note snaps the raw anchor without changing its width', async ({ page }) => {
    for (const snapping of ['absolute', 'relative'] as const) {
        for (const [name, shortcut] of tools)
            await test.step(`${name} ${snapping}`, async () => {
                await seed(page, { left: 0.2, snapping })
                await pressTool(page, name, shortcut)
                await drag(page, [2.7, 4], [3.9, 4])
                const expected = [{ beat: 4, left: snapping === 'absolute' ? 1.5 : 1.2, size: 3 }]
                expect(await ghost(page), `${name} ${snapping}`).toEqual(expected)
                await page.mouse.up()
                expect(await notes(page), `${name} ${snapping}`).toEqual(expected)
                await page.keyboard.press('z')
                expect(await notes(page), name).toEqual([{ beat: 4, left: 0.2, size: 3 }])
            })
    }
})

test('resizing snaps the moving edge to odd parity and retains the fixed edge', async ({
    page,
}) => {
    for (const [from, to, left, size] of [
        [1.55, -1.2, -2.5, 6],
        [4.45, 6.2, 0.5, 5],
    ] as const) {
        for (const [name, shortcut] of tools)
            await test.step(`${name} ${to < from ? 'left' : 'right'} edge`, async () => {
                await seed(page, { left: 0.5 })
                await pressTool(page, name, shortcut)
                await drag(page, [from, 4], [to, 6])
                const expected = [{ beat: 4, left, size }]
                expect(await ghost(page), name).toEqual(expected)
                await page.mouse.up()
                expect(await notes(page), name).toEqual(expected)
            })
    }
})

test('drag creation snaps the pressed edge to the destination grid across pivot and parity changes', async ({
    page,
}) => {
    for (const [name, shortcut] of tools)
        await test.step(name, async () => {
            await seed(page, { changing: true })
            await pressTool(page, name, shortcut)
            // Pressed at displayed 2.5. The beat-6 grid holds whole displayed lanes (offset 3).
            await drag(page, [2.5, 2], [6.2, 6])
            const expected = [{ beat: 6, left: 0, size: 3 }]
            expect(await ghost(page), name).toEqual(expected)
            await page.mouse.up()
            expect(await notes(page), name).toEqual(expected)
        })
})
