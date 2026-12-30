import { expect, test, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

// The Open Context Menu command opens at the selected note where it is drawn, so its
// Paste lands on the note in both layouts.
const errors = new WeakMap<Page, string[]>()

test.beforeEach(async ({ page }) => {
    const pageErrors: string[] = []
    errors.set(page, pageErrors)
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await openEditor(page)
})

test.afterEach(async ({ page }) => {
    expect(errors.get(page)).toEqual([])
})

type Layout = 'basic' | 'composed'

// Stage 1 translates 0 to 8 over beats 0 to 8; stage 2 sits at pivot 4.5. Note A is drawn
// at lane 4 in Composed; slide S's tick at beat 4 is drawn at lane 1.25.
const setup = (page: Page, layout: Layout) =>
    page.evaluate((layout) => {
        const { fixtures, show, view, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        const [stageA, stageB] = [...fixtures.events.stages.keys()]
        const pivot = fixtures.events.stagePivotEvents[0]!
        const transform = fixtures.events.stageTransformEvents[0]!
        show(
            {
                ...fixtures.events,
                bpms: chart.bpms,
                cameraEvents: [],
                stageMaskEvents: [],
                stageStyleEvents: [],
                timeScales: [],
                stagePivotEvents: [
                    { ...pivot, stageId: stageA!, beat: 0, pivotLane: 0, eventEase: 'linear' },
                    { ...pivot, stageId: stageB!, beat: 0, pivotLane: 4.5, eventEase: 'linear' },
                ],
                stageTransformEvents: [
                    {
                        ...transform,
                        stageId: stageA!,
                        beat: 0,
                        xTranslation: 0,
                        eventEase: 'linear',
                    },
                    {
                        ...transform,
                        stageId: stageA!,
                        beat: 8,
                        xTranslation: 8,
                        eventEase: 'linear',
                    },
                ],
                slides: [
                    [{ ...base, stageId: stageA!, beat: 4, left: -1, size: 2 }],
                    [
                        { ...base, stageId: stageA!, beat: 2, left: -4, size: 2 },
                        {
                            ...base,
                            stageId: stageA!,
                            beat: 4,
                            left: -4,
                            size: 2,
                            isAttached: true,
                        },
                        { ...base, stageId: stageB!, beat: 6, left: -4, size: 2 },
                    ],
                ],
            },
            2,
        )
        view.layout = layout
        settings.keyboardShortcuts = { ...settings.keyboardShortcuts, openContextMenu: 'F9' }
        Object.defineProperty(navigator.clipboard, 'writeText', {
            configurable: true,
            value: async () => undefined,
        })
        Object.defineProperty(navigator.clipboard, 'readText', {
            configurable: true,
            value: async () => {
                throw new DOMException('Clipboard denied', 'NotAllowedError')
            },
        })
    }, layout)

const point = (page: Page, lane: number, beat: number) =>
    page.evaluate(([lane, beat]) => window.editorTest.point(lane!, beat!), [lane, beat])

const menu = (page: Page) => page.getByRole('menu')

// The menu opens at its point unless a screen edge pushes it in.
const expectMenuAt = async (page: Page, x: number) => {
    await expect(menu(page)).toBeVisible()
    const box = await menu(page).boundingBox()
    expect(box!.x).toBeCloseTo(x, 0)
}

for (const layout of ['basic', 'composed'] as const) {
    test(`${layout}: Open Context Menu opens at the selected note and pastes onto it`, async ({
        page,
    }) => {
        await setup(page, layout)
        const drawn = layout === 'composed' ? 4 : 0
        const target = await point(page, drawn, 4)
        await page.keyboard.press('f')
        await page.mouse.click(target.x, target.y)
        await expect
            .poll(() => page.evaluate(() => window.editorTest.snapshot().selected))
            .toEqual([{ type: 'note', beat: 4, left: -1, size: 2 }])
        await page.keyboard.press('c')
        await page.keyboard.press('F9')
        await expectMenuAt(page, target.x)
        await menu(page).getByRole('menuitem', { name: 'Paste', exact: true }).click()
        await expect(menu(page)).toHaveCount(0)
        await expect
            .poll(() => page.evaluate(() => window.editorTest.snapshot().notes.length))
            .toBe(5)
        expect(await page.evaluate(() => window.editorTest.snapshot().selected)).toEqual([
            { type: 'note', beat: 4, left: -1, size: 2 },
        ])
    })

    test(`${layout}: Open Context Menu opens at a selected attached tick where it is drawn`, async ({
        page,
    }) => {
        await setup(page, layout)
        // Basic draws the tick at its stored lane.
        const drawn = layout === 'composed' ? 1.25 : -3
        const target = await point(page, drawn, 4)
        await page.keyboard.press('f')
        await page.mouse.click(target.x, target.y)
        await expect
            .poll(() =>
                page.evaluate(() =>
                    window.editorTest.history.state.value.selectedEntities.map(
                        (entity) => entity.type === 'note' && entity.isAttached,
                    ),
                ),
            )
            .toEqual([true])
        await page.keyboard.press('F9')
        await expectMenuAt(page, target.x)
        await page.keyboard.press('Escape')
        await expect(menu(page)).toHaveCount(0)
    })
}
