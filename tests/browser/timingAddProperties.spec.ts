import { expect, test, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

// Adding a BPM or time scale edits it in the visible Properties panel, else in a dialog.

test.beforeEach(({ page }) => openEditor(page))

const point = (page: Page, lane: number, beat: number) =>
    page.evaluate(({ lane, beat }) => window.editorTest.point(lane, beat), { lane, beat })

const selected = (page: Page) =>
    page.evaluate(() =>
        window.editorTest.history.state.value.selectedEntities.map(({ type, beat }) => ({
            type,
            beat,
        })),
    )

const panel = (page: Page) => page.locator('#workspace-panel-properties')

for (const [type, key, title] of [
    ['bpm', 'q', 'BPM'],
    ['timeScale', 'w', 'Time Scale'],
] as const)
    for (const shown of [true, false])
        test(`adding a ${title} ${shown ? 'edits it in the shown panel' : 'opens a dialog without the panel'}`, async ({
            page,
        }) => {
            await page.evaluate(
                ({ shown }) => {
                    const { settings, show, fixtures } = window.editorTest
                    settings.showSidebar = shown
                    show(fixtures.interaction, 3)
                },
                { shown },
            )
            await page.keyboard.press(key)
            const dialog = page.getByRole('dialog')
            const expectEditor = async (beat: number) => {
                expect(await selected(page)).toEqual([{ type, beat }])
                if (shown) {
                    await expect(dialog).toHaveCount(0)
                    await expect(panel(page)).toBeVisible()
                } else {
                    await expect(dialog).toBeVisible()
                    await page.keyboard.press('Escape')
                    await expect(dialog).toHaveCount(0)
                }
            }

            // A tap on empty space.
            const tap = await point(page, 0, 7)
            await page.mouse.click(tap.x, tap.y)
            await expectEditor(7)

            // A drag ending on empty space.
            const start = await point(page, 0, 5)
            const end = await point(page, 0, 6)
            await page.mouse.move(start.x, start.y)
            await page.mouse.down()
            await page.mouse.move(start.x, (start.y + end.y) / 2)
            await page.mouse.move(end.x, end.y)
            await page.mouse.up()
            await expectEditor(6)

            // A drag ending on an existing one selects it.
            const from = await point(page, 0, 4)
            const to = await point(page, 0, 6)
            await page.mouse.move(from.x, from.y)
            await page.mouse.down()
            await page.mouse.move(to.x, to.y)
            await page.mouse.up()
            await expectEditor(6)
        })

for (const [type, key] of [
    ['bpm', 'q'],
    ['timeScale', 'w'],
] as const)
    test(`a ${type} added with the panel scrolled away shows its first rows, focus left alone`, async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 560 })
        await page.evaluate(() => {
            const { settings, show, fixtures } = window.editorTest
            settings.showSidebar = true
            show(fixtures.interaction, 3)
        })
        await page.keyboard.press(key)
        const first = await point(page, 0, 7)
        await page.mouse.click(first.x, first.y)
        const scroller = panel(page).locator('.properties-scroller-sections')
        const fieldInView = () =>
            scroller.evaluate((view) => {
                const header = view.querySelector('#properties-section-selection-header')
                const field = view.querySelector('#properties-section-selection input')
                if (!header || !field) return
                const box = field.getBoundingClientRect()
                if (!box.height) return
                return (
                    box.top >= header.getBoundingClientRect().bottom &&
                    box.bottom <= view.getBoundingClientRect().bottom
                )
            })
        await expect
            .poll(async () => {
                await scroller.evaluate((view) => (view.scrollTop = view.scrollHeight))
                return fieldInView()
            })
            .toBe(false)
        const focused = await page.evaluateHandle(() => document.activeElement)

        const second = await point(page, 0, 5)
        await page.mouse.click(second.x, second.y)
        expect(await selected(page)).toEqual([{ type, beat: 5 }])
        await expect.poll(fieldInView).toBe(true)
        expect(await focused.evaluate((element) => document.activeElement === element)).toBe(true)
    })
