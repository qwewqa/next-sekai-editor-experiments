import { expect, test } from '@playwright/test'
import english from '../../src/i18n/en/index.json' with { type: 'json' }
import japanese from '../../src/i18n/ja/index.json' with { type: 'json' }
import { openEditor } from './editorFixture'

test.beforeEach(({ page }) => openEditor(page))

test('splits after each selected note, preserves selection and supports undo and redo', async ({
    page,
}) => {
    await page.evaluate(async () => {
        const { fixtures, show, history, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show({ ...chart, slides: [[0, 1, 2, 3, 4].map((beat) => ({ ...base, beat }))] })
        const source = history.state.value
        const notes = [...source.store.slides.note.values()][0]!
        history.replaceState({ ...source, selectedEntities: [notes[1]!, notes[3]!] })
        settings.toolbar = [['splitHold']]
    })
    await page.getByRole('button', { name: 'Split Slide', exact: true }).click()
    const snapshot = () =>
        page.evaluate(() => {
            const source = window.editorTest.history.state.value
            return {
                slides: [...source.store.slides.note.values()].map((notes) =>
                    notes.map((note) => note.beat),
                ),
                connectors: [...source.store.slides.connector.values()]
                    .flat()
                    .map((c) => [c.head.beat, c.tail.beat]),
                selected: source.selectedEntities.map((note) => note.beat),
                liveSelection: source.selectedEntities.every(
                    (entity) =>
                        entity.type === 'note' &&
                        source.store.slides.note.get(entity.slideId)?.includes(entity),
                ),
            }
        })
    const split = {
        slides: [[0, 1], [2, 3], [4]],
        connectors: [
            [0, 1],
            [2, 3],
        ],
        selected: [1, 3],
        liveSelection: true,
    }
    expect(await snapshot()).toEqual(split)
    await page.keyboard.press('z')
    expect((await snapshot()).slides).toEqual([[0, 1, 2, 3, 4]])
    await page.keyboard.press('y')
    expect(await snapshot()).toEqual(split)
})

test('only ticks that become endpoints detach; a tick inside a piece stays attached, and undo is exact', async ({
    page,
}) => {
    const before = await page.evaluate(async () => {
        const { getMaterializedNotePositions } =
            await import('/src/state/operations/notePositions.ts')
        const { fixtures, show, history, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show({
            ...chart,
            slides: [
                [
                    { ...base, beat: 0, left: -4, size: 2, elevation: 2, connectorEase: 'inQuad' },
                    { ...base, beat: 1, elevation: 9, isAttached: true },
                    { ...base, beat: 2, elevation: 9, isAttached: true },
                    { ...base, beat: 3, elevation: 9, isAttached: true },
                    { ...base, beat: 4, left: 4, size: 4, elevation: 4 },
                ],
            ],
        })
        const source = history.state.value
        const notes = [...source.store.slides.note.values()][0]!
        history.replaceState({ ...source, selectedEntities: [notes[1]!] })
        settings.toolbar = [['splitHold']]
        ;(window as unknown as { notesBefore: unknown[] }).notesBefore = [...notes]
        const positions = getMaterializedNotePositions(source, notes)
        return [notes[1]!, notes[2]!].map((note) => positions.get(note)!)
    })
    await page.getByRole('button', { name: 'Split Slide', exact: true }).click()
    const after = await page.evaluate(() =>
        [...window.editorTest.history.state.value.store.slides.note.values()].map((notes) =>
            notes.map(({ beat, left, size, elevation, isAttached }) => ({
                beat,
                left,
                size,
                elevation,
                isAttached,
            })),
        ),
    )
    const [cut, head] = before
    // The beat 3 tick re-anchors halfway between the new head and the tail.
    expect(after).toEqual([
        [
            { beat: 0, left: -4, size: 2, elevation: 2, isAttached: false },
            { beat: 1, ...cut, isAttached: false },
        ],
        [
            { beat: 2, ...head, isAttached: false },
            {
                beat: 3,
                left: expect.closeTo((head!.left + 4) / 2, 6),
                size: expect.closeTo((head!.size + 4) / 2, 6),
                elevation: 9,
                isAttached: true,
            },
            { beat: 4, left: 4, size: 4, elevation: 4, isAttached: false },
        ],
    ])
    await page.keyboard.press('z')
    expect(
        await page.evaluate(() => {
            const notesBefore = (window as unknown as { notesBefore: unknown[] }).notesBefore
            const notes = [...window.editorTest.history.state.value.store.slides.note.values()]
            return notes.length === 1 && notes[0]!.every((note, i) => note === notesBefore[i])
        }),
    ).toBe(true)
})

test('context menu offers Split Slide only for notes with a following connection', async ({
    page,
}) => {
    await page.evaluate(() => {
        const { fixtures, show, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show({ ...chart, slides: [[3, 4, 5, 6].map((beat) => ({ ...base, beat }))] })
        settings.mouseSecondaryTool = 'selectContextMenu'
    })
    const point = await page.evaluate(() => window.editorTest.point(-3, 4))
    await page.mouse.click(point.x, point.y, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Split Slide', exact: true }).click()
    expect(
        await page.evaluate(() =>
            [...window.editorTest.history.state.value.store.slides.note.values()].map((notes) =>
                notes.map((note) => note.beat),
            ),
        ),
    ).toEqual([
        [3, 4],
        [5, 6],
    ])
    await page.mouse.click(point.x, point.y, { button: 'right' })
    await expect(page.getByRole('menu')).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Split Slide', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('z')
    expect(
        await page.evaluate(() =>
            [...window.editorTest.history.state.value.store.slides.note.values()].map((notes) =>
                notes.map((note) => note.beat),
            ),
        ),
    ).toEqual([[3, 4, 5, 6]])
})

test('localized Split Slide works in the elevation editor on a phone', async ({
    page,
}, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(async () => {
        const { openElevationEditor } = await import('/src/editor/elevation/state.ts')
        const { fixtures, show, history, settings } = window.editorTest
        const chart = fixtures.interaction
        const base = chart.slides[0]![0]!
        show({
            ...chart,
            slides: [[0, 1, 2, 3].map((elevation) => ({ ...base, beat: 4, elevation }))],
        })
        const source = history.state.value
        const notes = [...source.store.slides.note.values()][0]!
        history.replaceState({ ...source, selectedEntities: [notes[1]!] })
        settings.locale = 'ja'
        settings.elevationEditorSideBySide = 'disallow'
        settings.toolbar = [['splitHold']]
        openElevationEditor(4)
    })
    await expect(page.locator('canvas.elevation-canvas')).toBeVisible()
    const button = page.getByRole('button', { name: 'スライドを分割', exact: true })
    await expect(button).toBeVisible()
    const bounds = await button.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
    await page.screenshot({ path: testInfo.outputPath('phone-split-hold.png') })
    await button.click()
    await expect(page.locator('canvas.elevation-canvas')).toBeVisible()
    expect(
        await page.evaluate(() =>
            [...window.editorTest.history.state.value.store.slides.note.values()].map((notes) =>
                notes.map((note) => note.elevation),
            ),
        ),
    ).toEqual([
        [0, 1],
        [2, 3],
    ])
    await page.keyboard.press('z')
    expect(
        await page.evaluate(() =>
            [...window.editorTest.history.state.value.store.slides.note.values()].map((notes) =>
                notes.map((note) => note.elevation),
            ),
        ),
    ).toEqual([[0, 1, 2, 3]])
})

test('Help explains Split Slide and Combine into Slide in English and Japanese on a phone', async ({
    page,
}) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: 'Help', exact: true }).click()
    const check = async (text: string) => {
        const section = page.locator('#help-entry-splitCombine')
        await section.scrollIntoViewIfNeeded()
        const line = section.locator('li').filter({ hasText: text })
        await expect(line).toBeVisible()
        const bounds = await section.boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
    }
    await check(english.help.splitCombine.split)
    await check(english.help.splitCombine.combine)
    await page.evaluate(() => {
        window.editorTest.settings.locale = 'ja'
    })
    await check(japanese.help.splitCombine.split)
    await check(japanese.help.splitCombine.combine)
})
