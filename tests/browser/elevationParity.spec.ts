import { expect, test, type Page } from '@playwright/test'
import { installCanvasCounters, installEditorFixture, touchInput } from './editorFixture'

type Scene = typeof import('../../src/editor/elevation/scene')
type ToolState = typeof import('../../src/editor/tools/state')
const scenePath = '/src/editor/elevation/scene.ts'
const toolStatePath = '/src/editor/tools/state.ts'
const errors = new WeakMap<Page, string[]>()
const settle = (page: Page) =>
    page.evaluate(async () => {
        await window.editorTest.nextTick()
        await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
    })
// The page point of a lane and elevation in the Elevation Editor.
const at = async (page: Page, lane: number, elevation: number) => {
    const local = await page.evaluate(
        async ({ scenePath, lane, elevation }) => {
            const { xAt, yAt } = (await window.editorTest.appImport<Scene>(scenePath))
                .elevationLayout.value
            return { x: xAt(lane), y: yAt(elevation) }
        },
        { scenePath, lane, elevation },
    )
    const box = (await page.locator('.elevation-canvas').boundingBox())!
    return { x: box.x + local.x, y: box.y + local.y }
}
const toolName = (page: Page) =>
    page.evaluate(
        async (path) => (await window.editorTest.appImport<ToolState>(path)).toolName.value,
        toolStatePath,
    )
const isSideBySide = (page: Page) =>
    page.evaluate(
        async () =>
            (
                await window.editorTest.appImport<
                    typeof import('../../src/editor/elevation/state')
                >('/src/editor/elevation/state.ts')
            ).isElevationSideBySide.value,
    )
const open = async (page: Page) => {
    await page.keyboard.press('t')
    await expect(page.locator('.elevation-canvas')).toBeVisible()
    await settle(page)
}

test.beforeEach(async ({ page }) => {
    const pageErrors: string[] = []
    errors.set(page, pageErrors)
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addInitScript(installCanvasCounters)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => {
        const { fixtures, show, view, settings } = window.editorTest
        const base = fixtures.interaction.slides[0]![0]!
        // Two notes at beat 6, and one at beat 8.
        show(
            {
                ...fixtures.interaction,
                slides: [
                    [{ ...base, beat: 6, left: -4, size: 2, elevation: 1 }],
                    [{ ...base, beat: 6, left: 2, size: 2, elevation: 3 }],
                    [{ ...base, beat: 8, left: 0, size: 2, elevation: 2 }],
                ],
            },
            3,
        )
        view.cursorTime = 3
        settings.elevationEditorSideBySide = 'disallow'
    })
})

test.afterEach(async ({ page }) => {
    expect(errors.get(page)).toEqual([])
})

test('the snap field shows its value on hover and is named by what it sets', async ({ page }) => {
    await open(page)
    const select = page.locator('.elevation-snap select')
    await expect(select).toHaveAttribute('title', '1/2')
    await expect(select).toHaveAccessibleName('Elevation Snapping')
})

// Records where the Elevation Editor draws its empty beat note.
const recordEmptyNote = (page: Page) =>
    page.evaluate(async () => {
        const { WebGLDrawContext } = await window.editorTest.appImport<
            typeof import('../../src/rendering/context')
        >('/src/rendering/context.ts')
        const texts: { text: string; y: number }[] = []
        ;(window as unknown as { emptyTexts: typeof texts }).emptyTexts = texts
        const fillText = WebGLDrawContext.prototype.fillText
        WebGLDrawContext.prototype.fillText = function (text, x, y, ...rest) {
            if (
                this.canvas instanceof HTMLCanvasElement &&
                this.canvas.matches('.elevation-canvas')
            )
                texts.push({ text, y })
            return fillText.call(this, text, x, y, ...rest)
        }
    })
// The empty beat note's draws so far.
const emptyNotes = (page: Page) =>
    page.evaluate(() =>
        (window as unknown as { emptyTexts: { text: string; y: number }[] }).emptyTexts
            .filter(({ text }) => text === 'No notes at this beat')
            .map(({ y }) => y),
    )
// Posts a notice, or clears it.
const notify = (page: Page, message?: string) =>
    page.evaluate(async (message) => {
        const { notify, clearNotification } = await window.editorTest.appImport<
            typeof import('../../src/editor/notification')
        >('/src/editor/notification.ts')
        if (message === undefined) clearNotification()
        else notify(() => message)
    }, message)
// Posts a notice, or clears it, and waits for the note drawn after it.
const notifyAndDraw = async (page: Page, message?: string) => {
    const count = (await emptyNotes(page)).length
    await notify(page, message)
    await expect.poll(async () => (await emptyNotes(page)).length).toBeGreaterThan(count)
    await settle(page)
}
// Redraws the Elevation Editor, and waits for the note drawn.
const redraw = async (page: Page) => {
    const count = (await emptyNotes(page)).length
    await page.evaluate(() => {
        const { settings } = window.editorTest
        settings.showGroupName = !settings.showGroupName
        settings.showGroupName = !settings.showGroupName
    })
    await expect.poll(async () => (await emptyNotes(page)).length).toBeGreaterThan(count)
}
const showBrushDialog = (page: Page) =>
    page.evaluate(async () => {
        const { appImport } = window.editorTest
        const { showToolModal } = await appImport<typeof import('../../src/editor/toolModals')>(
            '/src/editor/toolModals.ts',
        )
        const modal = await appImport<{ default: import('vue').Component }>(
            '/src/editor/commands/brush/BrushPropertiesModal.vue',
        )
        void showToolModal(modal.default, {} as never)
    })

test('the empty beat note sits under a tall header, and under a tool dialog notice', async ({
    page,
}) => {
    // Narrow, the header wraps its controls onto rows.
    await page.setViewportSize({ width: 280, height: 700 })
    await page.evaluate(() => (window.editorTest.view.cursorTime = 0.5))
    await recordEmptyNote(page)
    await open(page)
    const lastEmptyY = async () => (await emptyNotes(page)).at(-1)
    const header = await page
        .locator('.elevation-header')
        .evaluate((element) => element.clientHeight)
    expect(header).toBeGreaterThan(90)
    await expect.poll(lastEmptyY).toBe(header + 24)

    // A tool dialog moves the notice to the top, so the note goes under it.
    await page.keyboard.press('b')
    // Narrow, Brush shows the Properties panel; its dialog opens as without one.
    await showBrushDialog(page)
    await expect(page.locator('[data-tool-dialog]')).toBeVisible()
    await expect(page.locator('.notification')).toHaveText('Switched to Brush tool')
    const pill = (await page.locator('.notification').boundingBox())!
    const canvas = (await page.locator('.elevation-canvas').boundingBox())!
    await expect.poll(lastEmptyY).toBe(header + 84)
    expect(header + 84 - 16).toBeGreaterThanOrEqual(pill.y + pill.height - canvas.y)

    // A two-line notice moves it further, until a one-line one replaces it.
    await notifyAndDraw(page, 'Moved 12 objects and changed their elevations')
    const tall = (await page.locator('.notification').boundingBox())!
    expect(tall.height).toBeCloseTo(pill.height + 24, 0)
    expect(await lastEmptyY()).toBeCloseTo(tall.y + tall.height - canvas.y + 24, 3)
    await notifyAndDraw(page, 'Switched to Brush tool')
    expect(await lastEmptyY()).toBe(header + 84)
})

for (const width of [280, 1280])
    test(`under a tool dialog, notices coming and going leave the empty beat note, ${width}px wide`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height: 800 })
        await page.evaluate(() => (window.editorTest.view.cursorTime = 0.5))
        await recordEmptyNote(page)
        await open(page)
        const header = await page
            .locator('.elevation-header')
            .evaluate((element) => element.clientHeight)
        await page.keyboard.press('b')
        await notify(page)
        await showBrushDialog(page)
        await expect(page.locator('[data-tool-dialog]')).toBeVisible()
        await expect(page.locator('.notification')).toHaveCount(0)
        // With no notice, it keeps a one-line notice's room.
        await expect.poll(async () => (await emptyNotes(page)).at(-1)).toBe(header + 84)
        const from = (await emptyNotes(page)).length - 1

        await notifyAndDraw(page, 'Switched to Brush tool')
        await expect(page.locator('.notification')).toBeVisible()
        // Faded.
        await expect(page.locator('.notification')).toHaveCSS('background-color', /, 0\)$/)
        await notifyAndDraw(page, 'Switched to Note tool')
        await notifyAndDraw(page)
        await expect(page.locator('.notification')).toHaveCount(0)
        expect([...new Set((await emptyNotes(page)).slice(from))]).toEqual([header + 84])
    })

test('beside the chart, the empty beat note stays under the header as the chart shows a notice', async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.evaluate(() => {
        window.editorTest.view.cursorTime = 0.5
        window.editorTest.settings.elevationEditorSideBySide = 'allow'
    })
    await recordEmptyNote(page)
    await open(page)
    const chart = (await page.locator('canvas.editor-chart').boundingBox())!
    const canvas = (await page.locator('.elevation-canvas').boundingBox())!
    const header = await page
        .locator('.elevation-header')
        .evaluate((element) => element.clientHeight)
    await expect.poll(async () => (await emptyNotes(page)).at(-1)).toBe(header + 24)

    // The chart's tool dialog moves its notice to the top, level with the note.
    await page.mouse.move(chart.x + chart.width / 2, chart.y + chart.height / 2)
    await page.keyboard.press('b')
    await showBrushDialog(page)
    await expect(page.locator('[data-tool-dialog]')).toBeVisible()
    await notify(
        page,
        'Moved 12 objects and changed their elevations, then moved them again, and once more after that',
    )
    // Its notice doesn't redraw the pane.
    await redraw(page)
    await expect(page.locator('.elevation-editor .notification')).toHaveCount(0)
    const pill = (await page.locator('.notification').boundingBox())!
    expect(pill.height).toBeGreaterThan(50)
    expect(pill.y).toBeLessThan(canvas.y + header + 24)
    expect(pill.y + pill.height).toBeGreaterThan(canvas.y + header + 12)
    expect((await emptyNotes(page)).at(-1)).toBe(header + 24)

    // Its own tool dialog leaves the notice in the chart's pane.
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2)
    await showBrushDialog(page)
    await expect(page.locator('.elevation-editor [data-tool-dialog]')).toBeVisible()
    await redraw(page)
    expect((await emptyNotes(page)).at(-1)).toBe(header + 24)
})

test("Edit Elevations in the Elevation Editor's own context menu jumps to the selection's beat and keeps the tool", async ({
    page,
}) => {
    await page.evaluate(() => (window.editorTest.settings.mouseSecondaryTool = 'selectContextMenu'))
    await open(page)
    await page.keyboard.press('a')
    const beat = page.getByRole('spinbutton', { name: 'Beat', exact: true })
    await expect(beat).toHaveValue('7')
    const menu = page.getByRole('menu')
    const edit = menu.getByRole('menuitem', { name: 'Edit Elevations', exact: true })
    // Offered on a note here, and on empty space.
    const note = await at(page, -3, 1)
    await page.mouse.click(note.x, note.y, { button: 'right' })
    await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible()
    await expect(edit).toBeVisible()
    await page.keyboard.press('Escape')
    const empty = await at(page, 6, 6)
    await page.mouse.click(empty.x, empty.y, { button: 'right' })
    await page.mouse.click(empty.x, empty.y, { button: 'right' })
    await expect(menu.getByRole('menuitem', { name: 'Paste', exact: true })).toBeVisible()
    await expect(edit).toBeVisible()
    await page.keyboard.press('Escape')

    // Opened by keys with notes selected off this beat, it goes to the last one's beat, as the
    // Elevation command does.
    await page.evaluate(() => {
        const { history } = window.editorTest
        const source = history.state.value
        const notes = [...source.store.slides.note.values()].flat()
        const first = notes.find((note) => note.beat !== 8)!
        const last = notes.find((note) => note.beat === 8)!
        history.replaceState({ ...source, selectedEntities: [first, last] })
    })
    await page.evaluate(async () => {
        const { commands } = await window.editorTest.appImport<
            typeof import('../../src/editor/commands')
        >('/src/editor/commands/index.ts')
        await commands.openContextMenu.execute()
    })
    await edit.click()
    await expect(beat).toHaveValue('9')
    expect(await toolName(page)).toBe('note')
})

test('Edit Elevations from the chart beside an open Elevation Editor changes its beat and keeps the tool', async ({
    page,
}) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.evaluate(() => {
        window.editorTest.settings.mouseSecondaryTool = 'selectContextMenu'
        window.editorTest.settings.elevationEditorSideBySide = 'allow'
    })
    await open(page)
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    const beat = page.getByRole('spinbutton', { name: 'Beat', exact: true })
    await expect(beat).toHaveValue('7')
    await page.keyboard.press('a')
    expect(await toolName(page)).toBe('note')
    const note = await page.evaluate(() => window.editorTest.point(1, 8))
    await page.mouse.click(note.x, note.y, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit Elevations', exact: true }).click()
    await expect(beat).toHaveValue('9')
    expect(await toolName(page)).toBe('note')
})

for (const sideBySide of [false, true])
    test(`the Elevation Editor opens on Select, which shows pressed and which it and Deselect keep (${sideBySide ? 'side by side' : 'full screen'})`, async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1920, height: 1080 })
        await page.evaluate((sideBySide) => {
            window.editorTest.settings.elevationEditorSideBySide = sideBySide ? 'allow' : 'disallow'
        }, sideBySide)
        await page.keyboard.press('q')
        await open(page)
        expect(await toolName(page)).toBe('select')
        const toolbars = page.locator('[data-editor-toolbar]')
        await expect(toolbars).toHaveCount(sideBySide ? 2 : 1)
        const selects = toolbars
            .locator(':scope > div > div > button')
            .and(page.getByTitle('Select', { exact: true }))
        await expect(selects).toHaveCount(sideBySide ? 2 : 1)
        for (const select of await selects.all())
            await expect(select).toHaveAttribute('aria-pressed', 'true')

        // With nothing selected, Deselect neither switches nor says so.
        const noticeId = () =>
            page.evaluate(
                async () =>
                    (
                        await window.editorTest.appImport<
                            typeof import('../../src/editor/notification')
                        >('/src/editor/notification.ts')
                    ).notification.value.id,
            )
        const before = await noticeId()
        await page.evaluate(async () => {
            const { commands } = await window.editorTest.appImport<
                typeof import('../../src/editor/commands')
            >('/src/editor/commands/index.ts')
            await commands.deselect.execute()
        })
        expect(await noticeId()).toBe(before)
        expect(await toolName(page)).toBe('select')

        await page.locator('.elevation-editor').locator(selects).click()
        await expect(page.locator('.notification')).toHaveText('Switched to Select tool')
        expect(await toolName(page)).toBe('select')
        for (const select of await selects.all())
            await expect(select).toHaveAttribute('aria-pressed', 'true')
    })

test('a tool picked in the Elevation Editor stays once it closes', async ({ page }) => {
    await page.keyboard.press('q')
    await open(page)
    expect(await toolName(page)).toBe('select')
    await page.keyboard.press('b')
    expect(await toolName(page)).toBe('brush')
    await page.getByRole('button', { name: 'Close Elevation Editor', exact: true }).click()
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    expect(await toolName(page)).toBe('brush')
    const brush = page
        .locator('[data-editor-toolbar] > div > div > button')
        .and(page.getByTitle('Brush', { exact: true }))
    await expect(brush).toHaveAttribute('aria-pressed', 'true')
})

test('the Elevation Editor opens on the current tool if it has it, else on Select', async ({
    page,
}) => {
    for (const [key, tool] of [
        ['b', 'brush'],
        ['g', 'eraser'],
        ['q', 'select'],
    ] as const) {
        await page.keyboard.press(key)
        await open(page)
        expect(await toolName(page)).toBe(tool)
        await page.getByRole('button', { name: 'Close Elevation Editor', exact: true }).click()
        await expect(page.locator('.elevation-editor')).toHaveCount(0)
    }
})

test('opening the Elevation Editor during a right press ends the press on Select', async ({
    page,
}) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    for (const sideBySide of ['disallow', 'allow'] as const)
        for (const key of ['q', 'a']) {
            await page.evaluate(
                (value) => (window.editorTest.settings.elevationEditorSideBySide = value),
                sideBySide,
            )
            await page.keyboard.press(key)
            const start = await page.evaluate(() => window.editorTest.point(-5, 1))
            await page.mouse.move(start.x, start.y)
            await page.mouse.down({ button: 'right' })
            expect(await toolName(page)).toBe('select')
            await open(page)
            expect(await isSideBySide(page)).toBe(sideBySide === 'allow')
            await page.mouse.up({ button: 'right' })
            await settle(page)
            await expect(page.locator('.elevation-editor')).toBeVisible()
            expect(await toolName(page)).toBe('select')
            // Beside the chart, its release opens no context menu there.
            await expect(page.getByRole('menu')).toHaveCount(0)
            await page.getByRole('button', { name: 'Close Elevation Editor', exact: true }).click()
            await expect(page.locator('.elevation-editor')).toHaveCount(0)
        }
})

test('going full screen with a tool the Elevation Editor lacks closes it', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    const sideBySide = (value: 'allow' | 'disallow') =>
        page.evaluate(
            (value) => (window.editorTest.settings.elevationEditorSideBySide = value),
            value,
        )
    await sideBySide('allow')
    await open(page)
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    // Beside the chart, it stays open on the chart's tools.
    await page.keyboard.press('q')
    expect(await toolName(page)).toBe('bpm')
    await expect(page.locator('.elevation-editor')).toBeVisible()
    await sideBySide('disallow')
    await expect(page.locator('.elevation-editor')).toHaveCount(0)
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    expect(await toolName(page)).toBe('bpm')

    // A tool it has keeps it open.
    await sideBySide('allow')
    await open(page)
    await page.keyboard.press('b')
    await sideBySide('disallow')
    await expect(page.locator('canvas.editor-chart')).toHaveCount(0)
    await expect(page.locator('.elevation-editor')).toBeVisible()
    expect(await toolName(page)).toBe('brush')
})

type Clip = { text: string; reads: number; copies: string[] }
const clip = (page: Page) => page.evaluate(() => (window as never as { clip: Clip }).clip)
// A stubbed system clipboard; copies go to it, and a read takes a turn.
const stubClipboard = (page: Page) =>
    page.evaluate(() => {
        const clip: Clip = { text: '', reads: 0, copies: [] }
        Object.assign(window, { clip })
        Object.defineProperty(navigator.clipboard, 'writeText', {
            configurable: true,
            value: async (value: string) => {
                clip.text = value
                clip.copies.push(value)
            },
        })
        Object.defineProperty(navigator.clipboard, 'readText', {
            configurable: true,
            value: async () => {
                clip.reads++
                const { text } = clip
                await new Promise((resolve) => setTimeout(resolve))
                return text
            },
        })
    })
// Copies the entities of a type through the Copy shortcut.
const copy = async (page: Page, type: 'note' | 'bpm') => {
    await page.evaluate((type) => {
        const { history, store } = window.editorTest
        history.replaceState({
            ...history.state.value,
            selectedEntities: [...store.getAllEntities()].filter(
                (entity) => entity.type === type && (type !== 'note' || entity.beat === 8),
            ),
        })
    }, type)
    const copies = (await clip(page)).copies.length
    await page.keyboard.press('c')
    await expect.poll(async () => (await clip(page)).copies.length).toBe(copies + 1)
}
const noteCount = (page: Page) => page.evaluate(() => window.editorTest.snapshot().notes.length)
const canvasCursor = (page: Page) =>
    page
        .locator('.elevation-editor .editor')
        .evaluate((element) => getComputedStyle(element).cursor)

for (const held of ['nothing', 'only a BPM'] as const)
    test(`Paste with ${held} on the clipboard shows the default cursor, and a drag pastes nothing`, async ({
        page,
    }) => {
        await stubClipboard(page)
        if (held === 'only a BPM') await copy(page, 'bpm')
        await open(page)
        await page.keyboard.press('v')
        const empty = await at(page, 0, 6)
        await page.mouse.move(empty.x, empty.y)
        await page.mouse.move(empty.x + 5, empty.y)
        await expect.poll(async () => (await clip(page)).reads).toBeGreaterThan(0)
        await settle(page)
        expect(await canvasCursor(page)).toBe('default')
        const bpms = await page.evaluate(() => window.editorTest.history.state.value.bpms.length)
        await page.mouse.down()
        await page.mouse.move(empty.x + 60, empty.y + 30, { steps: 5 })
        expect((await page.evaluate(() => window.editorTest.snapshot())).creating).toEqual([])
        // No drag starts.
        expect(
            await page.evaluate(
                async () =>
                    (
                        await window.editorTest.appImport<
                            typeof import('../../src/editor/controls/gestures/recognizers/drag')
                        >('/src/editor/controls/gestures/recognizers/drag.ts')
                    ).isDragging.value,
            ),
        ).toBe(0)
        await page.mouse.up()
        await settle(page)
        expect(await noteCount(page)).toBe(3)
        expect(await page.evaluate(() => window.editorTest.history.state.value.bpms.length)).toBe(
            bpms,
        )
    })

test('Paste with notes on the clipboard shows the copy cursor, and a hover reads the clipboard', async ({
    page,
}) => {
    await stubClipboard(page)
    await copy(page, 'bpm')
    await copy(page, 'note')
    await open(page)
    await page.keyboard.press('v')
    const empty = await at(page, 0, 6)
    await page.mouse.move(empty.x, empty.y)
    await page.mouse.move(empty.x + 5, empty.y)
    await expect.poll(() => canvasCursor(page)).toBe('copy')
    // Another app copies the BPM; the next hover reads it.
    await page.evaluate(() => {
        const { clip } = window as never as { clip: Clip }
        clip.text = clip.copies[0]!
    })
    await page.mouse.move(empty.x + 10, empty.y)
    await expect.poll(() => canvasCursor(page)).toBe('default')
    // A drag's moves don't read it.
    await page.evaluate(() => {
        const { clip } = window as never as { clip: Clip }
        clip.text = clip.copies[1]!
    })
    await page.mouse.move(empty.x + 15, empty.y)
    await expect.poll(() => canvasCursor(page)).toBe('copy')
    const reads = (await clip(page)).reads
    await page.mouse.down()
    await page.mouse.move(empty.x + 80, empty.y + 40, { steps: 5 })
    await settle(page)
    expect((await clip(page)).reads).toBe(reads)
    await page.mouse.up()
    await expect.poll(() => noteCount(page)).toBe(4)
})

test.describe('with touch', () => {
    test.use({ hasTouch: true })

    test('a Paste touch drag reads the clipboard as it presses and pastes notes copied elsewhere', async ({
        page,
    }) => {
        const touch = await touchInput(page)
        await stubClipboard(page)
        // The note is copied in another app: only the BPM's copy is held here.
        await copy(page, 'note')
        await copy(page, 'bpm')
        await open(page)
        await page.keyboard.press('v')
        await page.evaluate(() => {
            const { clip } = window as never as { clip: Clip }
            clip.text = clip.copies[0]!
        })
        const reads = (await clip(page)).reads
        const empty = await at(page, 0, 6)
        await touch('touchStart', [[empty.x, empty.y]])
        await settle(page)
        for (let step = 1; step <= 4; step++)
            await touch('touchMove', [[empty.x + step * 10, empty.y - step * 10]])
        await touch('touchEnd', [])
        await expect.poll(() => noteCount(page)).toBe(4)
        expect((await clip(page)).reads).toBeGreaterThan(reads)
    })
})

const elevations = (page: Page) =>
    page.evaluate(() => {
        const { snapshot, history } = window.editorTest
        const notes = [...history.state.value.store.slides.note.values()].flat()
        const selected = history.state.value.selectedEntities
        return {
            all: notes
                .filter((note) => note.beat === 6)
                .map((note) => note.elevation)
                .sort((a, b) => a - b),
            selected: notes
                .filter((note) => selected.includes(note))
                .map((note) => note.elevation)
                .sort((a, b) => a - b),
            count: snapshot().notes.length,
        }
    })

for (const tool of ['Note', 'Slide'] as const)
    test(`a ${tool} tool drag edits only the pressed note, selecting it`, async ({ page }) => {
        await open(page)
        await page.evaluate(() => {
            const { history } = window.editorTest
            history.replaceState({
                ...history.state.value,
                selectedEntities: [...history.state.value.store.slides.note.values()]
                    .flat()
                    .filter((note) => note.beat === 6),
            })
        })
        expect((await elevations(page)).selected).toEqual([1, 3])
        await page.keyboard.press(tool === 'Note' ? 'a' : 's')
        const start = await at(page, 3, 3)
        const end = await at(page, 3, 5)
        await page.mouse.move(start.x, start.y)
        await page.mouse.down()
        await page.mouse.move(end.x, end.y, { steps: 5 })
        await page.mouse.up()
        await settle(page)
        expect(await elevations(page)).toEqual({ all: [1, 5], selected: [5], count: 3 })
        // Undo returns it, still alone selected, as on the chart.
        await page.keyboard.press('Control+z')
        await settle(page)
        expect(await elevations(page)).toEqual({ all: [1, 3], selected: [3], count: 3 })
    })

test('names and anchor outlines show while the view is in use or the note is highlighted, as on the chart', async ({
    page,
}) => {
    await page.evaluate(() => {
        const { fixtures, show, view } = window.editorTest
        const base = fixtures.interaction.slides[0]![0]!
        show(
            {
                ...fixtures.interaction,
                isDynamicStages: true,
                slides: [
                    [{ ...base, beat: 6, left: 2, size: 2, elevation: 3, stageId: 2 as never }],
                    [{ ...base, beat: 6, left: -4, size: 2, elevation: 1, noteType: 'anchor' }],
                ],
            },
            3,
        )
        view.cursorTime = 3
    })
    await open(page)
    // Names drawn on the canvas in a redraw.
    const draws = () =>
        page.evaluate(async () => {
            const { WebGLDrawContext } = await window.editorTest.appImport<
                typeof import('../../src/rendering/context')
            >('/src/rendering/context.ts')
            const { history } = window.editorTest
            const names: string[] = []
            let count = 0
            const prototype = WebGLDrawContext.prototype
            const { drawImage, drawNameSprite, drawEditorLabel } = prototype
            prototype.drawImage = function (...args: unknown[]) {
                if (
                    this.canvas instanceof HTMLCanvasElement &&
                    this.canvas.matches('.elevation-canvas')
                ) {
                    count++
                }
                return (drawImage as (...args: unknown[]) => void).apply(this, args)
            }
            prototype.drawNameSprite = function (source, ...args) {
                if (
                    this.canvas instanceof HTMLCanvasElement &&
                    this.canvas.matches('.elevation-canvas')
                ) {
                    count++
                    const label = window.editorLabels.get(source)?.text
                    if (label) names.push(label)
                }
                return drawNameSprite.call(this, source, ...args)
            }
            prototype.drawEditorLabel = function (text, ...args) {
                if (
                    this.canvas instanceof HTMLCanvasElement &&
                    this.canvas.matches('.elevation-canvas')
                ) {
                    count++
                    names.push(text)
                }
                return drawEditorLabel.call(this, text, ...args)
            }
            // An equal selection redraws it.
            history.replaceState({
                ...history.state.value,
                selectedEntities: [...history.state.value.selectedEntities],
            })
            await window.editorTest.nextTick()
            await new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            )
            Object.assign(prototype, { drawImage, drawNameSprite, drawEditorLabel })
            return { names: [...new Set(names)], count }
        })
    // The brightest pixel over the anchor, which only its outline reaches.
    const anchorAlpha = () =>
        page.evaluate(async (scenePath) => {
            const { elevationLayout } = await window.editorTest.appImport<Scene>(scenePath)
            const { rows, laneScale } = elevationLayout.value
            const row = rows.find((row) => row.note.noteType === 'anchor')!
            const canvas = document.querySelector<HTMLCanvasElement>('.elevation-canvas')!
            const ratio = canvas.width / canvas.clientWidth
            const half = laneScale * 0.25
            const data = window.editorRendering
                .getDrawContext(canvas)
                .getImageData(
                    Math.round((row.x - row.w / 2 + 4) * ratio),
                    Math.round((row.y - half) * ratio),
                    Math.round((row.w - 8) * ratio),
                    Math.round(2 * half * ratio),
                ).data
            let max = 0
            for (let i = 3; i < data.length; i += 4) max = Math.max(max, data[i]!)
            return max
        }, scenePath)
    const setLastActive = (value: number) =>
        page.evaluate((value) => (window.editorTest.view.lastActive = value), value)

    await setLastActive(Number.POSITIVE_INFINITY)
    await settle(page)
    expect((await draws()).names.sort()).toEqual(['Center', 'Side stage'])
    const active = await anchorAlpha()

    // Idle, they go.
    await setLastActive(Number.NEGATIVE_INFINITY)
    await settle(page)
    expect(await anchorAlpha()).toBeLessThan(active - 60)
    const idle = await draws()
    expect(idle.count).toBeGreaterThan(0)
    expect(idle.names).toEqual([])
    const idleAlpha = await anchorAlpha()

    // A hovered note keeps its name and outline while idle.
    const anchor = await at(page, -3, 1)
    await page.mouse.move(anchor.x, anchor.y)
    await page.mouse.move(anchor.x + 2, anchor.y)
    await setLastActive(Number.NEGATIVE_INFINITY)
    await settle(page)
    expect((await draws()).names).toEqual(['Center'])
    expect(await anchorAlpha()).toBeGreaterThan(idleAlpha + 60)
})

test.describe('smooth scrolling', () => {
    type Viewport = typeof import('../../src/editor/elevation/viewport')
    const viewportPath = '/src/editor/elevation/viewport.ts'
    const viewport = (page: Page) =>
        page.evaluate(async (path) => {
            const { elevationViewport } = await window.editorTest.appImport<Viewport>(path)
            const ease = window.editorTest.view.scrollingPane
            return {
                center: elevationViewport.center,
                scale: elevationViewport.scale,
                easing: !!ease,
                target: ease?.to.value,
            }
        }, viewportPath)
    /**
     * Wheels over the pane, or presses Page Down, and stretches the ease it starts to two seconds
     * in the same turn, so it is still running when read.
     */
    const startEase = (page: Page, input: number | 'PageDown') =>
        page.evaluate(
            async ({ path, input }) => {
                const { elevationViewport } = await window.editorTest.appImport<Viewport>(path)
                const before = elevationViewport.center
                if (input === 'PageDown')
                    document.body.dispatchEvent(
                        new KeyboardEvent('keydown', {
                            key: 'PageDown',
                            code: 'PageDown',
                            bubbles: true,
                            cancelable: true,
                        }),
                    )
                else
                    document.querySelector('.elevation-editor .editor')!.dispatchEvent(
                        new WheelEvent('wheel', {
                            deltaY: input,
                            bubbles: true,
                            cancelable: true,
                        }),
                    )
                const ease = window.editorTest.view.scrollingPane
                if (ease) ease.to.time = ease.from.time + 2
                return { before, target: ease?.to.value }
            },
            { path: viewportPath, input },
        )
    // The centre each frame until the scroll ends.
    const frames = (page: Page) =>
        page.evaluate(async (path) => {
            const { elevationViewport } = await window.editorTest.appImport<Viewport>(path)
            const centers: number[] = []
            for (let i = 0; i < 600 && window.editorTest.view.scrollingPane; i++) {
                await new Promise((resolve) => requestAnimationFrame(resolve))
                centers.push(elevationViewport.center)
            }
            if (!centers.length) centers.push(elevationViewport.center)
            return centers
        }, viewportPath)
    // Strictly between, so it passed through.
    const isBetween = (value: number, a: number, b: number) =>
        value > Math.min(a, b) + 1e-6 && value < Math.max(a, b) - 1e-6

    test.beforeEach(async ({ page }) => {
        await page.evaluate(() => (window.editorTest.settings.mouseSmoothScrolling = true))
        await open(page)
        const empty = await at(page, 6, 6)
        await page.mouse.move(empty.x, empty.y)
    })

    test('the wheel eases the view to where it scrolls', async ({ page }) => {
        const { scale } = await viewport(page)
        const { before, target } = await startEase(page, 200)
        expect(target).toBeCloseTo(before - 200 / scale, 9)
        const centers = await frames(page)
        expect(centers.some((center) => isBetween(center, before, target!))).toBe(true)
        expect(centers.at(-1)).toBeCloseTo(target!, 9)
        // A second wheel mid-way adds to where the first was going.
        await startEase(page, 100)
        expect((await startEase(page, 100)).target).toBeCloseTo(target! - 200 / scale, 9)
    })

    test('Page Down eases', async ({ page }) => {
        const { before, target } = await startEase(page, 'PageDown')
        expect(target).toBeLessThan(before)
        const centers = await frames(page)
        expect(centers.some((center) => isBetween(center, before, target!))).toBe(true)
        expect(centers.at(-1)).toBeCloseTo(target!, 9)
    })

    test('a press stops it where it is', async ({ page }) => {
        const { before, target } = await startEase(page, 400)
        await settle(page)
        await page.mouse.down()
        const stopped = await viewport(page)
        expect(stopped.easing).toBe(false)
        await settle(page)
        expect((await viewport(page)).center).toBe(stopped.center)
        expect(isBetween(stopped.center, before, target!)).toBe(true)
        await page.mouse.up()
    })

    test('a direct scroll during it moves where it ends', async ({ page }) => {
        const { scale } = await viewport(page)
        const { target } = await startEase(page, 'PageDown')
        await page.evaluate(() => (window.editorTest.settings.mouseSmoothScrolling = false))
        await page.mouse.wheel(0, 100)
        expect((await viewport(page)).target).toBeCloseTo(target! - 100 / scale, 9)
        const centers = await frames(page)
        expect(centers.at(-1)).toBeCloseTo(target! - 100 / scale, 9)
    })

    test('with reduced motion and smooth scrolling off, Page Down jumps', async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.evaluate(() => (window.editorTest.settings.mouseSmoothScrolling = false))
        const start = await viewport(page)
        // The centre over the next frames.
        const recording = page.evaluate(async (path) => {
            const { elevationViewport } = await window.editorTest.appImport<Viewport>(path)
            const centers: number[] = []
            for (let i = 0; i < 30; i++) {
                await new Promise((resolve) => requestAnimationFrame(resolve))
                centers.push(elevationViewport.center)
            }
            return centers
        }, viewportPath)
        await page.keyboard.press('PageDown')
        const centers = await recording
        const height = await page.evaluate(
            async (path) => (await window.editorTest.appImport<Viewport>(path)).elevationBounds.h,
            viewportPath,
        )
        const target = start.center - height / start.scale
        expect(centers.at(-1)).toBeCloseTo(target, 9)
        expect(
            centers.every(
                (center) =>
                    Math.abs(center - start.center) < 1e-9 || Math.abs(center - target) < 1e-9,
            ),
        ).toBe(true)
    })

    test('a chart load fitting the view drops it', async ({ page }) => {
        const { target } = await startEase(page, 400)
        await settle(page)
        // As a chart load while it's open asks, while it runs.
        const fit = await page.evaluate(async (path) => {
            const easing = !!window.editorTest.view.scrollingPane
            const { needsElevationFit } = await window.editorTest.appImport<Viewport>(path)
            needsElevationFit.value = true
            await window.editorTest.nextTick()
            return easing
        }, viewportPath)
        expect(fit).toBe(true)
        const fitted = await viewport(page)
        expect(fitted.easing).toBe(false)
        expect(fitted.center).not.toBeCloseTo(target!, 3)
        await settle(page)
        await settle(page)
        expect((await viewport(page)).center).toBe(fitted.center)
    })

    test('a wheel keeps the view from a refit as the pane settles', async ({ page }) => {
        const kept = await page.evaluate(async (path) => {
            const { elevationFitSize } = await window.editorTest.appImport<Viewport>(path)
            const fitted = !!elevationFitSize.value
            document
                .querySelector('.elevation-editor .editor')!
                .dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true }))
            const ease = window.editorTest.view.scrollingPane!
            ease.to.time = ease.from.time + 2
            return { fitted, kept: !elevationFitSize.value, target: ease.to.value }
        }, viewportPath)
        expect(kept.fitted).toBe(true)
        expect(kept.kept).toBe(true)
        // A new pane size refits only a view not yet adjusted.
        await page.setViewportSize({ width: 1180, height: 640 })
        const centers = await frames(page)
        expect(centers.at(-1)).toBeCloseTo(kept.target, 9)
    })

    test('switching panes drops it', async ({ page }) => {
        await page.setViewportSize({ width: 1920, height: 1080 })
        await page.evaluate(() => {
            window.editorTest.settings.elevationEditorSideBySide = 'allow'
        })
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await settle(page)
        const empty = await at(page, 6, 6)
        await page.mouse.move(empty.x, empty.y)
        const time = await page.evaluate(() => window.editorTest.view.time)
        const chart = (await page.locator('canvas.editor-chart').boundingBox())!
        const { before, target } = await startEase(page, 400)
        await settle(page)
        await page.mouse.move(chart.x + chart.width / 2, chart.y + chart.height / 2)
        expect((await viewport(page)).easing).toBe(false)
        await settle(page)
        const { center } = await viewport(page)
        await settle(page)
        expect((await viewport(page)).center).toBe(center)
        expect(isBetween(center, before, target!)).toBe(true)
        expect(await page.evaluate(() => window.editorTest.view.time)).toBe(time)
    })

    for (const first of ['pane', 'chart'] as const)
        test(`a scroll here and a pan of the chart beside it both finish (${first} first)`, async ({
            page,
        }) => {
            await page.setViewportSize({ width: 1920, height: 1080 })
            await page.evaluate(() => {
                window.editorTest.settings.elevationEditorSideBySide = 'allow'
            })
            await expect(page.locator('canvas.editor-chart')).toBeVisible()
            await settle(page)
            const empty = await at(page, 6, 6)
            await page.mouse.move(empty.x, empty.y)
            // In one turn: a wheel here, and a typed beat far off, which pans the chart to it.
            const targets = await page.evaluate((first) => {
                const { view } = window.editorTest
                const wheel = () =>
                    document
                        .querySelector('.elevation-editor .editor')!
                        .dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true }))
                const pan = () => {
                    const beat = document.querySelector<HTMLInputElement>(
                        '.elevation-beat-field input',
                    )!
                    beat.value = '40'
                    beat.dispatchEvent(new Event('change'))
                }
                if (first === 'pane') {
                    wheel()
                    pan()
                } else {
                    pan()
                    wheel()
                }
                return {
                    pane: view.scrollingPane?.to.value,
                    chart:
                        view.scrollingY?.type === 'ease' ? view.scrollingY.to.viewTime : undefined,
                }
            }, first)
            expect(targets.pane).toBeDefined()
            expect(targets.chart).toBeDefined()
            await expect
                .poll(() =>
                    page.evaluate(
                        () =>
                            !window.editorTest.view.scrollingPane &&
                            !window.editorTest.view.scrollingY,
                    ),
                )
                .toBe(true)
            expect((await viewport(page)).center).toBeCloseTo(targets.pane!, 9)
            expect(await page.evaluate(() => window.editorTest.view.time)).toBeCloseTo(
                targets.chart!,
                9,
            )
        })
})
