import { expect, test, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

test.beforeEach(({ page }) => openEditor(page))

// Sample the expected point between the outer rows with the connector shown and hidden.
const expectConnectorAt = async (page: Page, laneFraction: number, heightFraction: number) => {
    await page.keyboard.press('t')
    await expect(page.locator('.elevation-canvas')).toBeVisible()
    const sample = () =>
        page.evaluate(
            async ({ laneFraction, heightFraction }) => {
                const { nextTick } = window.editorTest
                const { elevationLayout } = await import('/src/editor/elevation/scene.ts')
                await nextTick()
                await new Promise<void>((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                )
                const layout = elevationLayout.value
                const rows = [...layout.rows].sort((a, b) => a.order - b.order)
                const head = rows[0]!
                const tail = rows.at(-1)!
                const x = head.x + (tail.x - head.x) * laneFraction
                const y = head.y + (tail.y - head.y) * heightFraction
                const canvas = document.querySelector<HTMLCanvasElement>('.elevation-canvas')!
                const pixel = window.editorRendering
                    .getDrawContext(canvas)
                    .getImageData(
                        Math.round((x * canvas.width) / layout.width),
                        Math.round((y * canvas.height) / layout.height),
                        1,
                        1,
                    )
                const second = rows[1]!
                return {
                    pixel: [...pixel.data],
                    second: {
                        elevation: second.elevation,
                        lane: second.lane,
                        rawLeft: second.note.left,
                    },
                }
            },
            { laneFraction, heightFraction },
        )
    const filled = await sample()
    await page.evaluate(() => {
        const { view } = window.editorTest
        view.visibilities = { ...view.visibilities, connector: false }
    })
    const empty = await sample()
    expect(filled.pixel).not.toEqual(empty.pixel)
    expect(filled.pixel[3]).toBeGreaterThan(empty.pixel[3]!)
    return filled.second
}

for (const [start, end] of [
    [4, 0],
    [0, 4],
] as const) {
    test(`same-beat connectors ease over ${start < end ? 'ascending' : 'descending'} elevation`, async ({
        page,
    }) => {
        for (const [connectorEase, lane, height] of [
            ['inQuad', 0.25, 0.5],
            ['outQuad', 0.75, 0.5],
            ['none', 0, 0.5],
            ['inOutStep', 0, 0.25],
        ] as const) {
            await test.step(connectorEase, async () => {
                await page.evaluate(
                    ({ start, end, connectorEase }) => {
                        const { fixtures, show, view } = window.editorTest
                        const base = { ...fixtures.interaction.slides[0]![0]!, beat: 6, size: 1 }
                        const slide = [
                            { ...base, left: -4, elevation: start, connectorEase },
                            { ...base, left: 4, elevation: end },
                        ]
                        show({ ...fixtures.interaction, slides: [slide] }, 3)
                        view.cursorTime = 3
                        view.visibilities = { ...view.visibilities, connector: true }
                    },
                    { start, end, connectorEase },
                )
                await expectConnectorAt(page, lane, height)
                await page.keyboard.press('t')
                await expect(page.locator('.elevation-canvas')).toHaveCount(0)
            })
        }
    })
}

const showAttached = (
    page: Page,
    options: {
        separator: boolean
        tailBeat: number
        connectorEase: 'inQuad' | 'outStep'
    },
) =>
    page.evaluate(({ separator, tailBeat, connectorEase }) => {
        const { fixtures, show, view } = window.editorTest
        const base = { ...fixtures.interaction.slides[0]![0]!, beat: 6, size: 1 }
        const slide = [
            { ...base, left: -4, elevation: 0, connectorEase },
            { ...base, left: 10, elevation: 1, isAttached: true, isConnectorSeparator: separator },
            { ...base, beat: tailBeat, left: 4, elevation: 4 },
        ]
        show({ ...fixtures.interaction, slides: [slide] }, 3)
        view.cursorTime = 3
    }, options)

for (const separator of [false, true]) {
    test(`stored attached elevation follows the parent curve${separator ? ' across separator slices' : ''}`, async ({
        page,
    }) => {
        await showAttached(page, { separator, tailBeat: 6, connectorEase: 'inQuad' })
        const attached = await expectConnectorAt(page, 0.625 ** 2, 0.625)
        expect(attached).toEqual({ elevation: 1, lane: -3, rawLeft: -3.5 })
    })
}

test('a same-beat piece of a time-based attachment eases over its displayed elevation', async ({
    page,
}) => {
    await showAttached(page, { separator: true, tailBeat: 8, connectorEase: 'outStep' })
    await expectConnectorAt(page, 1, 0.5)
})
