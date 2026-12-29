import { expect, test } from '@playwright/test'
import { expectNoPageErrors, openEditor } from './editorFixture'

test.beforeEach(({ page }) => openEditor(page))
test.afterEach(({ page }) => expectNoPageErrors(page))

test('the context action uses the earliest selected note and supports one-step undo and redo', async ({
    page,
}) => {
    await page.evaluate(() => {
        const { fixtures, show, history, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show(
            {
                ...chart,
                slides: [
                    [{ ...base, beat: 4, left: -4, elevation: 3 }],
                    [{ ...base, beat: 8, left: 2, elevation: 1 }],
                ],
            },
            3,
        )
        history.replaceState({
            ...history.state.value,
            selectedEntities: [...history.state.value.store.slides.note.values()].flat().reverse(),
        })
        settings.mouseSecondaryTool = 'selectContextMenu'
    })
    const initial = await page.evaluate(() =>
        [...window.editorTest.history.state.value.store.slides.note.values()]
            .flat()
            .map((note) => [note.beat, note.left, note.elevation]),
    )
    const target = await page.evaluate(() => window.editorTest.point(-3, 4))
    await page.mouse.click(target.x, target.y, { button: 'right' })
    const action = page.getByRole('menuitem', { name: 'Make Vertical', exact: true })
    await expect(action).toBeVisible()
    await action.click()
    await expect(page.getByRole('menu')).toHaveCount(0)
    const values = () =>
        page.evaluate(() =>
            [...window.editorTest.history.state.value.store.slides.note.values()]
                .flat()
                .map((note) => [note.beat, note.left, note.elevation]),
        )
    expect(await values()).toEqual([
        [4, -4, 0],
        [4, 2, 4],
    ])
    expect(
        await page.evaluate(() => window.editorTest.history.state.value.selectedEntities.length),
    ).toBe(2)
    expect(await page.evaluate(() => window.editorTest.history.canUndo.value)).toBe(true)
    await page.keyboard.press('z')
    expect(await values()).toEqual(initial)
    expect(await page.evaluate(() => window.editorTest.history.canUndo.value)).toBe(false)
    await page.keyboard.press('y')
    expect(await values()).toEqual([
        [4, -4, 0],
        [4, 2, 4],
    ])
    await page.mouse.click(target.x, target.y, { button: 'right' })
    await expect(page.getByRole('menu')).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Make Vertical', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
})

test('only notes become vertical and other selected objects stay put and selected', async ({
    page,
}) => {
    await page.evaluate(() => {
        const { fixtures, show, history, settings, store } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show(
            {
                ...chart,
                bpms: [
                    { beat: 0, bpm: 120 },
                    { beat: 4, bpm: 150 },
                ],
                slides: [
                    [
                        { ...base, beat: 2.25, left: -4, size: 2 },
                        { ...base, beat: 3.25, left: -4, size: 2 },
                        { ...base, beat: 4.25, left: -4, size: 2 },
                    ],
                ],
            },
            2,
        )
        // A box over beats 2–4.5 catches the BPM change at 4.
        history.replaceState({
            ...history.state.value,
            selectedEntities: [...store.getAllEntities()].filter(
                (entity) => entity.beat >= 2 && entity.beat <= 4.5,
            ),
        })
        settings.mouseSecondaryTool = 'selectContextMenu'
    })
    const values = () =>
        page.evaluate(() => {
            const { history } = window.editorTest
            const { store, selectedEntities } = history.state.value
            return {
                notes: [...store.slides.note.values()]
                    .flat()
                    .map((note) => [note.beat, note.elevation]),
                bpms: [...store.grid.bpm.values()]
                    .flatMap((bucket) => [...bucket])
                    .map((entity) => [entity.beat, entity.bpm])
                    .sort((a, b) => a[0]! - b[0]!),
                selected: selectedEntities.map((entity) => [entity.type, entity.beat]).sort(),
            }
        })
    const initial = await values()
    expect(initial.selected).toContainEqual(['bpm', 4])
    const target = await page.evaluate(() => window.editorTest.point(-3, 2.25))
    await page.mouse.click(target.x, target.y, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Make Vertical', exact: true }).click()
    await expect(page.locator('.notification')).toHaveText('Made 2 notes vertical')
    expect(await values()).toEqual({
        notes: [
            [2.25, 0],
            [2.25, 1],
            [2.25, 2],
        ],
        bpms: [
            [0, 120],
            [4, 150],
        ],
        selected: [
            ['bpm', 4],
            ['note', 2.25],
            ['note', 2.25],
            ['note', 2.25],
        ],
    })
    await page.keyboard.press('z')
    expect(await values()).toEqual(initial)
    await page.keyboard.press('y')

    // Vertical notes with an off-beat BPM have nothing left to change.
    const result = await page.evaluate(async () => {
        const { history } = window.editorTest
        const { canMakeVertical } = await import('/src/state/operations/makeVerticalValues.ts')
        const { makeVertical } = await import('/src/editor/commands/makeVertical/index.ts')
        const source = history.state.value
        const enabled = canMakeVertical(source.selectedEntities, source)
        makeVertical.execute()
        return { enabled, unchanged: history.state.value === source }
    })
    expect(result).toEqual({ enabled: false, unchanged: true })
    await expect(page.locator('.notification')).toHaveText('Selected notes are already vertical')
})
