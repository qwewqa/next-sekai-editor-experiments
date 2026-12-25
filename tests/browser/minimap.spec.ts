import { expect, test, type Page } from '@playwright/test'
import { createMapping } from '../../src/editor/minimap/mapping'
import { installCanvasCounters, installEditorFixture, touchInput, useTool } from './editorFixture'
import { row as historyRow } from './historyJourney'
import { confirmReset } from './resetConfirm'

// The minimap strip's placement, input, command and setting. Its drawing is
// minimapContent.spec.ts's; the rows here read the content canvas only to tell shown from absent.

const prefix = 'sonolus-next-sekai-editor.'

/** Seeds `showMinimap` on a first load only, so a reload keeps what the page itself saved. */
const seedMinimap = async (page: Page, minimap: boolean | null) => {
    // Before the fixture's seeding (which closes the docks), to read the key a reload kept.
    await page.addInitScript(
        ({ prefix, minimap }) => {
            const key = `${prefix}showMinimap`
            const booted = sessionStorage.getItem('minimapBooted')
            sessionStorage.setItem('minimapBooted', '1')
            ;(window as unknown as { keptMinimap: string | null }).keptMinimap = booted
                ? localStorage.getItem(key)
                : minimap === null
                  ? null
                  : JSON.stringify(minimap)
        },
        { prefix, minimap },
    )
    await page.addInitScript(installCanvasCounters)
    // The fixture sets the key off in every load; the seed goes back over it.
    await page.addInitScript((key) => {
        const kept = (window as unknown as { keptMinimap: string | null }).keptMinimap
        if (kept === null) localStorage.removeItem(key)
        else localStorage.setItem(key, kept)
    }, `${prefix}showMinimap`)
}

const frames = (page: Page, count = 60) =>
    page.evaluate(
        (count) =>
            new Promise<void>((resolve) => {
                let left = count
                const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step))
                requestAnimationFrame(step)
            }),
        count,
    )

const settle = (page: Page) =>
    page.evaluate(async () => {
        await window.editorTest.nextTick()
        await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
    })

/** The interaction chart with one note at 120 s, so the strip's range is long. */
const longChart = (page: Page, time = 3) =>
    page.evaluate((time) => {
        const { fixtures, show } = window.editorTest
        const chart = structuredClone(fixtures.interaction)
        const far = structuredClone(chart.slides[3]![0]!)
        far.beat = 240
        chart.slides.push([far])
        show(chart, time)
    }, time)

type OpenOptions = {
    size?: { width: number; height: number }
    /** The saved choice: true or false, or null for none. */
    minimap?: boolean | null
    long?: boolean
}

const open = async (page: Page, { size, minimap = true, long = true }: OpenOptions = {}) => {
    if (size) await page.setViewportSize(size)
    await seedMinimap(page, minimap)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    if (long) await longChart(page)
    await settle(page)
}

const statsOf = (page: Page) =>
    page.evaluate(async () => {
        const { minimapStats } = await window.editorTest.appImport<
            typeof import('../../src/editor/minimap/pipeline')
        >('/src/editor/minimap/pipeline.ts')
        return { ...minimapStats }
    })

/**
 * The strip, its range and the mapping between rows and times. The range starts 17 px below the
 * strip's top, under the edge mark's 13 px, and ends 4 px above its bottom.
 */
const minimapStrip = (page: Page) => {
    const el = page.locator('[data-minimap]')
    const box = el.locator('[data-minimap-box]')
    const metrics = async () => {
        const rect = (await el.boundingBox())!
        const { end } = await statsOf(page)
        const ih = rect.height - 21
        return {
            rect,
            end,
            /** Seconds per CSS px. */
            row: end / ih,
            x: rect.x + rect.width / 2,
            yOf: (time: number) => rect.y + 17 + ih * (1 - Math.min(1, Math.max(0, time / end))),
            timeOf: (y: number) => end * (1 - (y - rect.y - 17) / ih),
        }
    }
    return { el, box, metrics }
}

type Overflow = 'none' | 'cursor' | 'partial' | 'nearlyPast' | 'full' | 'combined'

/** Puts the cursor, the view or both past the range end, or both in range for `none`. */
const overflow = (page: Page, state: Overflow) =>
    page.evaluate(async (state) => {
        const { view, appImport, nextTick } = window.editorTest
        const [{ minimapStats }, { times }] = await Promise.all([
            appImport<typeof import('../../src/editor/minimap/pipeline')>(
                '/src/editor/minimap/pipeline.ts',
            ),
            appImport<typeof import('../../src/editor')>('/src/editor/index.ts'),
        ])
        const { end } = minimapStats
        const half = times.value.max - view.time
        const row = end / (document.querySelector('[data-minimap]')!.clientHeight - 21)
        const middle = end / 2
        const past = end + half + 10
        const [time, cursor] = {
            none: [middle, middle - 1],
            cursor: [middle, end + 5],
            partial: [end, middle],
            // Only the view's bottom 2 rows are in range: the highest box that is not all past.
            nearlyPast: [end + half - 2 * row, middle],
            full: [past, middle],
            combined: [past, end + 5],
        }[state]
        view.time = time!
        view.cursorTime = cursor!
        await nextTick()
        return time!
    }, state)

/**
 * How much the strip's top rows change on screen when some of its parts are made invisible: per
 * screenshot pixel, the sum of the channels' changes. Comparing the two screenshots leaves out what
 * lies over the strip, such as a dock's shadow, whose dithering can change by a level between frames.
 */
const changeInTopRows = async (page: Page, rows: number, parts: string) => {
    const strip = (await page.locator('[data-minimap]').boundingBox())!
    const clip = { x: strip.x, y: strip.y, width: strip.width, height: rows }
    const shown = await page.screenshot({ clip })
    const kept = await page.evaluate((parts) => {
        const elements = [...document.querySelectorAll<HTMLElement | SVGElement>(parts)]
        const kept = elements.map((element) => element.style.opacity)
        for (const element of elements) element.style.opacity = '0'
        return kept
    }, parts)
    const hidden = await page.screenshot({ clip })
    return page.evaluate(
        async ([parts, kept, shown, hidden]) => {
            document
                .querySelectorAll<HTMLElement | SVGElement>(parts)
                .forEach((element, i) => (element.style.opacity = kept[i]!))
            const read = async (png: string) => {
                const image = await createImageBitmap(
                    await (await fetch(`data:image/png;base64,${png}`)).blob(),
                )
                const canvas = new OffscreenCanvas(image.width, image.height)
                const ctx = canvas.getContext('2d')!
                ctx.drawImage(image, 0, 0)
                image.close()
                return ctx.getImageData(0, 0, canvas.width, canvas.height)
            }
            const [a, b] = await Promise.all([read(shown), read(hidden)])
            const change: number[] = []
            for (let i = 0; i < a.data.length; i += 4)
                change.push(
                    Math.abs(a.data[i]! - b.data[i]!) +
                        Math.abs(a.data[i + 1]! - b.data[i + 1]!) +
                        Math.abs(a.data[i + 2]! - b.data[i + 2]!),
                )
            return { width: a.width, height: a.height, ratio: window.devicePixelRatio, change }
        },
        [parts, kept, shown.toString('base64'), hidden.toString('base64')] as const,
    )
}

/**
 * What the canvases, the box and the cursor draw in the strip's top rows: whether both lane rules
 * run through every row, and how many other pixels they change. The faintest part, a lane rule
 * dimmed in a peek, changes a pixel by about 30.
 */
const topRows = async (page: Page, rows: number) => {
    const { width, height, ratio, change } = await changeInTopRows(
        page,
        rows,
        '[data-minimap] canvas, [data-minimap-box], [data-minimap-cursor]',
    )
    const geometry = { width: width / ratio, height: 100, scale: ratio }
    const mapping = createMapping(geometry, 1)
    // The painter's columns for the rules at lanes -6 and 6.
    const ruleColumns = [-6, 6].map((lane) => Math.floor(mapping.laneToX(lane) * ratio))
    const ruleRows = ruleColumns.map(() => new Set<number>())
    let other = 0
    change.forEach((value, i) => {
        if (value <= 12) return
        const rule = ruleColumns.indexOf(i % width)
        if (rule >= 0) ruleRows[rule]!.add(Math.floor(i / width))
        else other++
    })
    return { rules: ruleRows.every((seen) => seen.size === height), other }
}

/** The middle of the edge mark as drawn, in CSS px from the strip's left. */
const markCentre = async (page: Page) => {
    const { width, ratio, change } = await changeInTopRows(page, 11, '[data-minimap-edge]')
    let total = 0
    let sum = 0
    change.forEach((value, i) => {
        total += value
        sum += value * ((i % width) + 0.5)
    })
    return sum / total / ratio
}

/** Resizes the strip and waits for the content's redraw, which a resize puts off for 100 ms. */
const resized = async (page: Page, resize: () => Promise<unknown>) => {
    const { paints } = await statsOf(page)
    await resize()
    await expect.poll(async () => (await statsOf(page)).paints).toBeGreaterThan(paints)
    await settle(page)
}

const viewTime = (page: Page) => page.evaluate(() => window.editorTest.view.time)

const setViewTime = (page: Page, time: number) =>
    page.evaluate(async (time) => {
        window.editorTest.view.time = time
        await window.editorTest.nextTick()
    }, time)

const selectedCount = (page: Page) =>
    page.evaluate(() => window.editorTest.history.state.value.selectedEntities.length)

const selectTwoNotes = (page: Page) =>
    page.evaluate(() => {
        const { history } = window.editorTest
        const notes = [...history.state.value.store.slides.note.values()].flat()
        history.replaceState({ ...history.state.value, selectedEntities: notes.slice(0, 2) })
    })

const toolbar = (page: Page) => page.locator('[data-editor-toolbar]')

const isPlaying = (page: Page) =>
    page.evaluate(async () => {
        const { isPlaying } =
            await window.editorTest.appImport<typeof import('../../src/player')>('/src/player.ts')
        return isPlaying.value
    })

const startPlayback = (page: Page) =>
    page.evaluate(async () => {
        const { startOrStopPlayer } =
            await window.editorTest.appImport<typeof import('../../src/editor/player')>(
                '/src/editor/player.ts',
            )
        startOrStopPlayer()
    })

const bindKey = (page: Page, key: string) =>
    page.evaluate((key) => {
        const { settings } = window.editorTest
        settings.keyboardShortcuts = { ...settings.keyboardShortcuts, minimap: key }
    }, key)

test.describe('placement, command and setting', () => {
    test(
        'shown by default at 1280 and hidden at 390, and the toolbar tool, a key and Settings toggle it alike',
        { tag: '@smoke' },
        async ({ page }) => {
            await open(page, { size: { width: 1280, height: 800 }, minimap: null })
            const { el } = minimapStrip(page)
            await expect(el).toHaveCount(1)

            // The toolbar tool, in the navigation group's flyout.
            await toolbar(page).getByTitle('Jump to Start', { exact: true }).hover()
            await toolbar(page).getByTitle('Minimap', { exact: true }).click()
            await expect(el).toHaveCount(0)
            // It keeps the group's face, and the tool has no pressed state.
            await expect(toolbar(page).getByTitle('Jump to Start', { exact: true })).toHaveCount(1)

            // A bound key.
            await bindKey(page, 'l')
            await page.keyboard.press('l')
            await expect(el).toHaveCount(1)
            await page.keyboard.press('l')
            await expect(el).toHaveCount(0)

            // The Settings switch shows what is shown, and writes the same setting.
            await page.keyboard.press(',')
            const toggle = page.getByRole('switch', { name: 'Show Minimap' })
            await expect(toggle).toHaveAttribute('aria-checked', 'false')
            await toggle.click()
            await expect(toggle).toHaveAttribute('aria-checked', 'true')
            await expect(el).toHaveCount(1)
            await page.keyboard.press('Escape')

            // The choice survives a reload.
            await page.reload()
            await expect(page.locator('canvas.editor-chart')).toBeVisible()
            await expect(el).toHaveCount(1)
            await page.evaluate(installEditorFixture)
            await page.evaluate(() => {
                window.editorTest.settings.showMinimap = false
            })
            await expect(el).toHaveCount(0)
            await page.reload()
            await expect(page.locator('canvas.editor-chart')).toBeVisible()
            await expect(el).toHaveCount(0)
        },
    )

    test('hidden by default at 390 wide, until turned on', async ({ page }) => {
        await open(page, { size: { width: 390, height: 844 }, minimap: null })
        const { el } = minimapStrip(page)
        await expect(el).toHaveCount(0)
        await page.evaluate(() => {
            window.editorTest.settings.showMinimap = true
        })
        await expect(el).toHaveCount(1)
        await page.reload()
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await expect(el).toHaveCount(1)
    })

    test('hidden, there is no strip and an edit paints nothing', async ({ page }) => {
        await open(page, { minimap: false })
        await expect(page.locator('[data-minimap]')).toHaveCount(0)
        const before = await statsOf(page)
        await selectTwoNotes(page)
        await page.keyboard.press('Delete')
        await settle(page)
        await frames(page, 10)
        const after = await statsOf(page)
        expect(after.paints).toBe(before.paints)
        expect(after.changePaints).toBe(before.changePaints)
        expect(after.selectionPaints).toBe(before.selectionPaints)
    })

    test('with both docks open at 1280 the toolbar keeps one row and toggling the strip moves no panel', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await seedMinimap(page, true)
        // Undo the closed Preview and Properties the fixture seeds.
        await page.addInitScript((prefix) => {
            localStorage.removeItem(`${prefix}showPreview`)
            localStorage.removeItem(`${prefix}showSidebar`)
        }, prefix)
        await page.goto('/')
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await page.evaluate(installEditorFixture)
        await settle(page)

        const layout = () =>
            page.evaluate(() => {
                const height = (selector: string) =>
                    document.querySelector(selector)?.getBoundingClientRect().height
                const width = (selector: string) =>
                    document.querySelector(selector)?.getBoundingClientRect().width
                return {
                    toolbar: height('[data-editor-toolbar] > div'),
                    pane: width('.chart-pane'),
                    tabs: [...document.querySelectorAll('[data-workspace-dock] [role="tab"]')].map(
                        (tab) => `${tab.textContent}:${tab.getAttribute('aria-selected')}`,
                    ),
                }
            })
        await expect(page.locator('[data-minimap]')).toHaveCount(1)
        const on = await layout()
        await page.evaluate(() => {
            window.editorTest.settings.showMinimap = false
        })
        await expect(page.locator('[data-minimap]')).toHaveCount(0)
        await settle(page)
        const off = await layout()
        // The docks gave the strip's width to the chart, so it keeps its width and its row.
        expect(on.tabs.length).toBeGreaterThan(1)
        expect(off.tabs).toEqual(on.tabs)
        expect(on.toolbar).toBe(off.toolbar)
        expect(Math.abs(on.pane! - off.pane!)).toBeLessThan(2)
        await page.evaluate(() => {
            window.editorTest.settings.showMinimap = true
        })
        await settle(page)
        expect(await layout()).toEqual(on)
    })
})

test.describe('side', () => {
    test.beforeEach(async ({ page }) => {
        await open(page, { size: { width: 1280, height: 800 }, long: false })
    })

    test('a click on a note selects it after the strip moves to the left', async ({ page }) => {
        await page.evaluate(async () => {
            const { fixtures, show, settings, nextTick } = window.editorTest
            const template = fixtures.interaction.slides.flat()[0]!
            show(
                {
                    ...fixtures.interaction,
                    slides: [[{ ...template, beat: 2, left: -1, size: 2, isAttached: false }]],
                },
                1.1,
            )
            settings.minimapWidth = 160
            await nextTick()
        })
        await useTool(page, 'select')
        await settle(page)
        await page.evaluate(() => {
            window.editorTest.settings.minimapSide = 'left'
        })
        await settle(page)
        // From the pane's place on screen, not from the editor's own record of it.
        const at = await page.evaluate(() => {
            const { view, settings } = window.editorTest
            const pane = document.querySelector('.chart-pane')!.getBoundingClientRect()
            const strip = document.querySelector('[data-minimap]')!.getBoundingClientRect()
            return {
                x: pane.x + pane.width * (0.5 + (0 - view.lane) / settings.width),
                y: pane.y + pane.height / 2 - (2 / 2 - view.time) * settings.pps,
                stripRight: strip.right,
                paneLeft: pane.x,
            }
        })
        expect(at.stripRight).toBeCloseTo(at.paneLeft, 0)
        await page.mouse.click(at.x, at.y)
        await expect
            .poll(() => page.evaluate(() => window.editorTest.snapshot().selected))
            .toEqual([{ type: 'note', beat: 2, left: -1, size: 2 }])
    })

    test('on the left, dragging the edge right and ArrowRight widen the strip', async ({
        page,
    }) => {
        await page.evaluate(() => {
            window.editorTest.settings.minimapSide = 'left'
        })
        const handle = page.getByRole('separator', { name: 'Resize Minimap', exact: true })
        await expect(handle).toBeVisible()
        const strip = page.locator('[data-minimap]')
        const width = async () => (await strip.boundingBox())!.width
        expect(await width()).toBe(60)
        const rect = (await handle.boundingBox())!
        const at = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        expect(at.x).toBeCloseTo((await strip.boundingBox())!.x + 60, 0)
        await page.mouse.move(at.x, at.y)
        await page.mouse.down()
        await page.mouse.move(at.x + 60, at.y, { steps: 5 })
        await page.mouse.up()
        await settle(page)
        expect(await width()).toBe(120)
        await handle.focus()
        await page.keyboard.press('ArrowRight')
        expect(await width()).toBe(136)
        await page.keyboard.press('Shift+ArrowLeft')
        expect(await width()).toBe(72)
    })
})

test.describe('resize', () => {
    const key = `${prefix}minimapWidth`

    const handleOf = (page: Page) =>
        page.getByRole('separator', { name: 'Resize Minimap', exact: true })

    const widths = (page: Page) =>
        page.evaluate(() => ({
            strip: document.querySelector('[data-minimap]')!.getBoundingClientRect().width,
            pane: document.querySelector('.chart-pane')!.getBoundingClientRect().width,
            setting: window.editorTest.settings.minimapWidth,
        }))

    const handleCentre = async (page: Page) => {
        const rect = (await handleOf(page).boundingBox())!
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    }

    test.beforeEach(async ({ page }) => {
        await open(page, { size: { width: 1280, height: 800 } })
        await expect(handleOf(page)).toBeVisible()
    })

    test('dragging the edge sets the width, the chart pane gives up the same room and a reload keeps it', async ({
        page,
    }) => {
        const before = await widths(page)
        expect(before.strip).toBe(60)
        const at = await handleCentre(page)
        await page.mouse.move(at.x, at.y)
        await page.mouse.down()
        await page.mouse.move(at.x - 60, at.y, { steps: 5 })
        await page.mouse.up()
        await settle(page)
        const after = await widths(page)
        expect(after.strip).toBe(120)
        expect(after.setting).toBe(120)
        expect(before.pane - after.pane).toBeCloseTo(60, 0)
        expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe('120')

        // Dragging right narrows it, down to the smallest width.
        const next = await handleCentre(page)
        await page.mouse.move(next.x, next.y)
        await page.mouse.down()
        await page.mouse.move(next.x + 300, next.y, { steps: 5 })
        await page.mouse.up()
        await settle(page)
        expect((await widths(page)).strip).toBe(24)

        await page.mouse.move(next.x + 96, next.y)
        await page.mouse.down()
        await page.mouse.move(next.x - 20, next.y, { steps: 5 })
        await page.mouse.up()
        await settle(page)
        const kept = (await widths(page)).setting
        expect(kept).toBe(140)
        await page.reload()
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await expect(page.locator('[data-minimap]')).toHaveCount(1)
        await expect(page.locator('[data-minimap]')).toHaveCSS('width', `${kept}px`)
    })

    test('a double click and Enter return the default width', async ({ page }) => {
        await handleOf(page).focus()
        await page.keyboard.press('End')
        expect((await widths(page)).strip).toBe(160)
        await handleOf(page).dblclick()
        expect((await widths(page)).strip).toBe(60)
        expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBeNull()
        await handleOf(page).focus()
        await page.keyboard.press('Home')
        expect((await widths(page)).strip).toBe(24)
        await page.keyboard.press('Enter')
        expect((await widths(page)).strip).toBe(60)
    })

    test('the arrow keys, Home and End stay within 24 and 160', async ({ page }) => {
        await handleOf(page).focus()
        await page.keyboard.press('ArrowLeft')
        expect((await widths(page)).strip).toBe(76)
        await page.keyboard.press('Shift+ArrowLeft')
        expect((await widths(page)).strip).toBe(140)
        await page.keyboard.press('Shift+ArrowLeft')
        await page.keyboard.press('Shift+ArrowLeft')
        expect((await widths(page)).strip).toBe(160)
        await page.keyboard.press('ArrowRight')
        expect((await widths(page)).strip).toBe(144)
        await page.keyboard.press('Home')
        expect((await widths(page)).strip).toBe(24)
        await page.keyboard.press('ArrowRight')
        expect((await widths(page)).strip).toBe(24)
        await page.keyboard.press('End')
        expect((await widths(page)).strip).toBe(160)
        await expect(handleOf(page)).toHaveAttribute('aria-valuemin', '24')
        await expect(handleOf(page)).toHaveAttribute('aria-valuemax', '160')
        await expect(handleOf(page)).toHaveAttribute('aria-valuenow', '160')
    })

    test('Escape in the middle of a drag restores the width', async ({ page }) => {
        const at = await handleCentre(page)
        await page.mouse.move(at.x, at.y)
        await page.mouse.down()
        await page.mouse.move(at.x - 50, at.y, { steps: 5 })
        await expect.poll(async () => (await widths(page)).strip).toBe(110)
        await page.keyboard.press('Escape')
        await expect.poll(async () => (await widths(page)).strip).toBe(60)
        await page.mouse.move(at.x - 80, at.y, { steps: 3 })
        await page.mouse.up()
        await settle(page)
        expect((await widths(page)).strip).toBe(60)
        expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBeNull()
    })

    test('the strip keeps to a quarter of a narrow workspace', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 })
        await page.evaluate(() => {
            window.editorTest.settings.showMinimap = true
        })
        await expect(handleOf(page)).toBeVisible()
        // The narrow workspace's cap arrives after the resize settles; End before it used 160.
        await expect(handleOf(page)).toHaveAttribute('aria-valuemax', '97')
        await handleOf(page).focus()
        await page.keyboard.press('End')
        await expect.poll(async () => (await widths(page)).strip).toBe(97)
    })

    test('Reset Settings returns the default width', async ({ page }) => {
        await page.evaluate(() => {
            window.editorTest.settings.minimapWidth = 120
        })
        expect((await widths(page)).strip).toBe(120)
        await page.keyboard.press(',')
        await page
            .getByRole('dialog')
            .getByRole('button', { name: 'Reset Settings…', exact: true })
            .click()
        await confirmReset(page, 'Reset Settings')
        await expect.poll(async () => (await widths(page)).strip).toBe(60)
    })
})

test.describe('mouse', () => {
    test.beforeEach(async ({ page }) => {
        await open(page, { size: { width: 1280, height: 800 } })
        await expect(minimapStrip(page).box).toBeVisible()
    })

    test('a click jumps to the row and a press during playback stops it', async ({ page }) => {
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        await page.mouse.click(m.x, m.yOf(60))
        expect(Math.abs((await viewTime(page)) - 60)).toBeLessThanOrEqual(m.row)

        await startPlayback(page)
        await expect.poll(() => isPlaying(page)).toBe(true)
        await page.mouse.move(m.x, m.yOf(30))
        await page.mouse.down()
        expect(await isPlaying(page)).toBe(false)
        await page.mouse.up()
        expect(Math.abs((await viewTime(page)) - 30)).toBeLessThanOrEqual(m.row)
    })

    test("a press in the edge mark's space jumps to the end, or grabs a small box at the top within 12 px of its middle", async ({
        page,
    }) => {
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        await setViewTime(page, 20)
        await page.mouse.click(m.x, m.rect.y + 8)
        expect(await viewTime(page)).toBe(m.end)
        await setViewTime(page, 20)
        await page.mouse.click(m.x, m.rect.y + 1)
        expect(await viewTime(page)).toBe(m.end)

        // The whole view past the end: the box is 8 px tall, 13 px from the top.
        const past = await overflow(page, 'full')
        await settle(page)
        expect((await strip.box.boundingBox())!.y).toBe(m.rect.y + 13)
        await page.mouse.move(m.x, m.rect.y + 7)
        await page.mouse.down()
        expect(await viewTime(page)).toBe(past)
        await page.mouse.move(m.x, m.rect.y + 27)
        expect(Math.abs((await viewTime(page)) - (m.end - 20 * m.row))).toBeLessThan(m.row * 0.01)
        await page.mouse.up()
    })

    test('grabbing the box at time 0 does not jump, and a pixel moves the view by its time', async ({
        page,
    }) => {
        await setViewTime(page, 0)
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        await expect.poll(async () => (await strip.box.boundingBox())!.y).toBeGreaterThan(m.rect.y)
        const box = (await strip.box.boundingBox())!
        // The box runs from the view's end down to time 0, so its middle is not the view's time.
        const y = box.y + box.height - 10
        await page.mouse.move(m.x, y)
        await page.mouse.down()
        expect(await viewTime(page)).toBe(0)
        await page.mouse.move(m.x, y - 1)
        expect(Math.abs((await viewTime(page)) - m.row)).toBeLessThan(m.row * 0.01)
        await page.mouse.move(m.x, y - 11)
        expect(Math.abs((await viewTime(page)) - 11 * m.row)).toBeLessThan(m.row * 0.01)
        await page.mouse.up()
        // The press is over: the view stays put.
        await page.mouse.move(m.x, y - 30)
        expect(Math.abs((await viewTime(page)) - 11 * m.row)).toBeLessThan(m.row * 0.01)
    })

    test('Escape mid-drag restores the view and keeps the selection', async ({ page }) => {
        await selectTwoNotes(page)
        expect(await selectedCount(page)).toBe(2)
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        const box = (await strip.box.boundingBox())!
        await page.mouse.move(m.x, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(m.x, box.y + box.height / 2 - 60)
        expect(await viewTime(page)).not.toBeCloseTo(3, 1)
        await page.keyboard.press('Escape')
        expect(await viewTime(page)).toBe(3)
        expect(await selectedCount(page)).toBe(2)
        // The drag ended with Escape.
        await page.mouse.move(m.x, box.y + box.height / 2 - 100)
        expect(await viewTime(page)).toBe(3)
        await page.mouse.up()
        // A second Escape is the usual Deselect.
        await page.keyboard.press('Escape')
        expect(await selectedCount(page)).toBe(0)
    })

    test('leaving the app mid-drag ends the press', async ({ page }) => {
        await selectTwoNotes(page)
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        const box = (await strip.box.boundingBox())!
        await page.mouse.move(m.x, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(m.x, box.y + box.height / 2 - 30)
        const dragged = await viewTime(page)
        expect(dragged).not.toBeCloseTo(3, 1)
        await page.evaluate(() => window.dispatchEvent(new Event('blur')))
        // The release never arrives: the press is over all the same.
        await page.mouse.move(m.x, box.y + box.height / 2 - 60)
        expect(await viewTime(page)).toBe(dragged)
        await page.mouse.up()
        await page.keyboard.press('Escape')
        expect(await selectedCount(page)).toBe(0)
    })

    test('unmounting mid-drag leaves Escape to Deselect', async ({ page }) => {
        await bindKey(page, 'l')
        await selectTwoNotes(page)
        const strip = minimapStrip(page)
        const m = await strip.metrics()
        const box = (await strip.box.boundingBox())!
        await page.mouse.move(m.x, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(m.x, box.y + box.height / 2 - 30)
        await page.keyboard.press('l')
        await expect(strip.el).toHaveCount(0)
        await page.mouse.up()
        await page.keyboard.press('Escape')
        expect(await selectedCount(page)).toBe(0)
    })

    test('a wheel over the strip scrolls the main chart while the Elevation Editor holds the navigation', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1600, height: 1000 })
        await page.keyboard.press('t')
        const navigation = () =>
            page.evaluate(async () => {
                const { editorNavigation } = await window.editorTest.appImport<
                    typeof import('../../src/editor/navigation')
                >('/src/editor/navigation.ts')
                return editorNavigation.value !== undefined
            })
        // The pointer entering the Elevation pane gives it the navigation.
        await page.mouse.move(1300, 500)
        await expect.poll(navigation).toBe(true)
        const strip = minimapStrip(page)
        await expect(strip.el).toHaveCount(1)
        const m = await strip.metrics()
        const before = await viewTime(page)
        await page.mouse.move(m.x, m.yOf(60))
        await page.mouse.wheel(0, -200)
        await expect.poll(() => viewTime(page)).not.toBe(before)
        expect(await navigation()).toBe(false)
    })
})

test.describe('touch', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 1180, height: 820 } })

    test('a tap jumps, a slide off the box leaves the view, and a slide on the box scrubs', async ({
        page,
    }) => {
        await open(page)
        const strip = minimapStrip(page)
        await expect(strip.box).toBeVisible()
        const touch = await touchInput(page)
        const m = await strip.metrics()

        await touch('touchStart', [[m.x, m.yOf(80)]])
        await touch('touchEnd', [])
        await expect.poll(() => viewTime(page)).toBeGreaterThan(50)
        expect(Math.abs((await viewTime(page)) - 80)).toBeLessThanOrEqual(m.row)

        // A slide that starts off the box, as an edge swipe does, does nothing.
        const before = await viewTime(page)
        await touch('touchStart', [[m.x, m.yOf(20)]])
        for (const dy of [10, 20, 40, 80]) await touch('touchMove', [[m.x, m.yOf(20) - dy]])
        await touch('touchEnd', [])
        await frames(page, 3)
        expect(await viewTime(page)).toBe(before)

        // On the box it scrubs, by the distance moved.
        const box = (await strip.box.boundingBox())!
        const y = box.y + box.height / 2
        await touch('touchStart', [[m.x, y]])
        expect(await viewTime(page)).toBe(before)
        await touch('touchMove', [[m.x, y + 40]])
        await touch('touchMove', [[m.x, y + 40]])
        await touch('touchEnd', [])
        expect(Math.abs((await viewTime(page)) - (before - 40 * m.row))).toBeLessThan(m.row)
    })

    test("in the edge mark's space a tap jumps to the end and a slide does nothing, and a small box at the top is grabbed within 12 px of its middle", async ({
        page,
    }) => {
        await open(page)
        const strip = minimapStrip(page)
        await expect(strip.box).toBeVisible()
        const touch = await touchInput(page)
        const m = await strip.metrics()

        await setViewTime(page, 20)
        await touch('touchStart', [[m.x, m.rect.y + 8]])
        await touch('touchEnd', [])
        await expect.poll(() => viewTime(page)).toBe(m.end)

        await setViewTime(page, 20)
        await touch('touchStart', [[m.x, m.rect.y + 5]])
        for (const dy of [10, 20, 40]) await touch('touchMove', [[m.x, m.rect.y + 5 + dy]])
        await touch('touchEnd', [])
        await frames(page, 3)
        expect(await viewTime(page)).toBe(20)

        // The whole view past the end: the box is 8 px tall, 13 px from the top, so its middle is at
        // 17. A touch 10 px above or below that grabs it, and a slide moves the view by the distance.
        for (const y of [m.rect.y + 7, m.rect.y + 27]) {
            const past = await overflow(page, 'full')
            await settle(page)
            expect((await strip.box.boundingBox())!.y).toBe(m.rect.y + 13)
            await touch('touchStart', [[m.x, y]])
            expect(await viewTime(page)).toBe(past)
            await touch('touchMove', [[m.x, y + 20]])
            await touch('touchMove', [[m.x, y + 20]])
            await touch('touchEnd', [])
            expect(Math.abs((await viewTime(page)) - (m.end - 20 * m.row))).toBeLessThan(m.row / 2)
        }
    })
})

/** The content canvas's total alpha: less when notes are hidden or dimmed. */
const contentAlpha = (page: Page) =>
    page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('[data-minimap] canvas')!
        const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
        let sum = 0
        for (let i = 3; i < data.length; i += 4) sum += data[i]!
        return sum
    })

/** Until the strip has redrawn after a full redraw started. */
const redrawn = async (page: Page, jobs: number) => {
    await expect.poll(async () => (await statsOf(page)).fullJobs).toBe(jobs + 1)
    await expect
        .poll(async () => {
            const { paints } = await statsOf(page)
            await frames(page, 10)
            return (await statsOf(page)).paints === paints
        })
        .toBe(true)
}

// The strip draws what the chart pane draws: the groups', stages' and types' visibility.
test.describe('visibility', () => {
    test.beforeEach(async ({ page }) => {
        await open(page, { size: { width: 1280, height: 800 }, long: false })
        // The notes fixture: groups 1 and 2, and stages 1 and 2, by column.
        await page.evaluate(() => {
            const { show, fixtures, settings } = window.editorTest
            show(fixtures.notes, 4)
            settings.showGroups = true
        })
        await expect(page.locator('#workspace-panel-groups .manager-entry').first()).toBeVisible()
        await expect.poll(async () => (await statsOf(page)).paints).toBeGreaterThan(0)
        await frames(page, 30)
    })

    test("the Groups panel's eye and its solo each redraw the strip once, and a BPM switch redraws nothing", async ({
        page,
    }) => {
        const panel = page.locator('#workspace-panel-groups')
        const all = await contentAlpha(page)
        let before = await statsOf(page)
        await panel.getByRole('button', { name: 'Hide Other group', exact: true }).click()
        await redrawn(page, before.fullJobs)
        let after = await statsOf(page)
        expect(after.bandPasses).toBe(before.bandPasses)
        const withoutOther = await contentAlpha(page)
        expect(withoutOther).toBeLessThan(all)
        expect(withoutOther).toBeGreaterThan(0)

        // Alt on an eye shows only that group.
        before = after
        await panel
            .getByRole('button', { name: 'Show Other group', exact: true })
            .click({ modifiers: ['Alt'] })
        await redrawn(page, before.fullJobs)
        after = await statsOf(page)
        const onlyOther = await contentAlpha(page)
        expect(onlyOther).toBeLessThan(all)
        expect(onlyOther).not.toBe(withoutOther)

        // A switch for a type the strip does not draw, or Show Other Objects while notes and
        // bodies are shown, changes nothing on it.
        before = after
        await page.evaluate(() => {
            const { view, settings } = window.editorTest
            view.visibilities = { ...view.visibilities, bpm: false, timeScale: false }
            settings.showOtherObjects = !settings.showOtherObjects
        })
        await frames(page, 20)
        after = await statsOf(page)
        expect([after.passes, after.paints, after.fullJobs]).toEqual([
            before.passes,
            before.paints,
            before.fullJobs,
        ])
    })

    test('a focused group with Show Other Groups draws the others dimmed, and hiding a stage in Composed hides its notes', async ({
        page,
    }) => {
        const all = await contentAlpha(page)
        let before = await statsOf(page)
        await page.evaluate(() => {
            window.editorTest.view.groupVisibility = new Map([[2 as never, 'hidden']])
        })
        await redrawn(page, before.fullJobs)
        const hidden = await contentAlpha(page)
        before = await statsOf(page)
        await page.evaluate(() => {
            const { view } = window.editorTest
            view.groupVisibility = new Map()
            view.groupId = 1 as never
        })
        await redrawn(page, before.fullJobs)
        const focused = await contentAlpha(page)
        expect(focused).toBeLessThan(all)
        expect(focused).toBeGreaterThan(hidden)

        before = await statsOf(page)
        await page.evaluate(() => {
            const { view } = window.editorTest
            view.groupId = undefined
            view.layout = 'composed'
        })
        await redrawn(page, before.fullJobs)
        const composed = await contentAlpha(page)
        before = await statsOf(page)
        await page.evaluate(() => {
            window.editorTest.view.stageVisibility = new Map([[2 as never, 'hidden']])
        })
        await redrawn(page, before.fullJobs)
        expect(await contentAlpha(page)).toBeLessThan(composed)
    })
})

test.describe('zero work', () => {
    test('scrolling, playback with Follow and a held note drag paint nothing', async ({ page }) => {
        await open(page, { size: { width: 1280, height: 800 } })
        await expect(minimapStrip(page).box).toBeVisible()
        const counts = async () => {
            const { paints, changePaints, selectionPaints } = await statsOf(page)
            return { paints, changePaints, selectionPaints }
        }
        // With a group hidden, and a selection, so its marks are shown throughout.
        const jobs = (await statsOf(page)).fullJobs
        await page.evaluate(() => {
            window.editorTest.view.groupVisibility = new Map([[2 as never, 'hidden']])
        })
        await redrawn(page, jobs)
        const unselected = await counts()
        await selectTwoNotes(page)
        await expect
            .poll(async () => (await counts()).selectionPaints)
            .toBe(unselected.selectionPaints + 1)
        let start = await counts()

        // The wheel over the chart.
        await page.mouse.move(400, 400)
        for (let i = 0; i < 30; i++) {
            await page.mouse.wheel(0, 40)
            await frames(page, 2)
        }
        expect(await counts()).toEqual(start)

        // Playback with Follow.
        await page.evaluate(() => {
            window.editorTest.settings.playFollow = true
        })
        const time = await viewTime(page)
        await startPlayback(page)
        await expect.poll(() => isPlaying(page)).toBe(true)
        await frames(page, 60)
        expect(Math.abs((await viewTime(page)) - time)).toBeGreaterThan(0.05)
        await startPlayback(page)
        expect(await counts()).toEqual(start)

        // A Basic note held mid-drag; the edit lands at the release.
        await setViewTime(page, 3)
        const point = await page.evaluate(() => {
            const { history, point } = window.editorTest
            const note = [...history.state.value.store.slides.note.values()]
                .flat()
                .find((note) => note.beat === 5)!
            return point(note.left + note.size / 2, note.beat)
        })
        await page.evaluate(() => {
            const { history } = window.editorTest
            history.replaceState({ ...history.state.value, selectedEntities: [] })
        })
        await settle(page)
        start = await counts()
        await page.mouse.move(point.x, point.y)
        await page.mouse.down()
        // The drag starts past 20 px and selects the note: its marks paint once, and the hold
        // paints nothing more.
        for (let i = 1; i <= 6; i++) await page.mouse.move(point.x + 3 * i, point.y - 3 * i)
        await expect
            .poll(async () => (await counts()).selectionPaints)
            .toBe(start.selectionPaints + 1)
        const dragging = await counts()
        expect(dragging.paints).toBe(start.paints)
        for (let i = 7; i <= 10; i++) await page.mouse.move(point.x + 3 * i, point.y - 3 * i)
        await frames(page, 60)
        expect(await counts()).toEqual(dragging)
        // The drop is one paint, with the content's.
        await page.mouse.up()
        await expect.poll(async () => (await counts()).paints).toBeGreaterThan(dragging.paints)
        await frames(page, 10)
        expect((await counts()).selectionPaints).toBe(dragging.selectionPaints + 1)
    })
})

// The overlay follows the cursor and the view, shows an edge mark past the range, and writes a
// style only when it changed.
test.describe('indicator', () => {
    const cursorOf = (page: Page) => page.locator('[data-minimap-cursor]')
    const edgeOf = (page: Page) => page.locator('[data-minimap-edge]')

    /** Where the overlay is drawn, with the times it should show. */
    const overlay = async (page: Page) => {
        const strip = minimapStrip(page)
        await settle(page)
        const times = await page.evaluate(() => ({
            cursor: window.editorTest.view.cursorTime,
            view: window.editorTest.view.time,
        }))
        return {
            ...times,
            cursorY: (await cursorOf(page).boundingBox())!.y,
            boxY: (await strip.box.boundingBox())!.y,
        }
    }

    const setup = async (page: Page, { follow, cursor }: { follow: boolean; cursor: number }) => {
        await open(page, { size: { width: 1280, height: 800 } })
        await expect(minimapStrip(page).box).toBeVisible()
        await page.evaluate(
            ({ follow, cursor }) => {
                const { settings, view } = window.editorTest
                settings.playFollow = follow
                settings.playStartPosition = 'cursor'
                view.cursorTime = cursor
                view.time = cursor
            },
            { follow, cursor },
        )
        await settle(page)
    }

    const playFrames = async (page: Page, count: number) => {
        await startPlayback(page)
        await expect.poll(() => isPlaying(page)).toBe(true)
        await frames(page, count)
        // A second toggle pauses and keeps the position.
        await startPlayback(page)
        await expect.poll(() => isPlaying(page)).toBe(false)
    }

    /** A preview seek: the scrubber's own path. */
    const scrubTo = (page: Page, seconds: number) =>
        page.evaluate(async (seconds) => {
            const player =
                await window.editorTest.appImport<typeof import('../../src/editor/player')>(
                    '/src/editor/player.ts',
                )
            player.beginPreviewScrub('locked')
            player.scrubPreviewTo(seconds)
            player.endPreviewScrub()
        }, seconds)

    test('playback with Follow moves the cursor and the box and paints nothing', async ({
        page,
    }) => {
        await setup(page, { follow: true, cursor: 40 })
        const m = await minimapStrip(page).metrics()
        const before = await overlay(page)
        const paints = await statsOf(page)
        await playFrames(page, 60)
        const after = await overlay(page)

        const played = after.cursor - before.cursor
        expect(played).toBeGreaterThan(0.2)
        expect(before.cursorY - after.cursorY).toBeGreaterThanOrEqual(played / m.row - 1)
        expect(before.cursorY - after.cursorY).toBeLessThanOrEqual(played / m.row + 1)
        const scrolled = after.view - before.view
        expect(scrolled).toBeGreaterThan(0.2)
        expect(Math.abs(before.boxY - after.boxY - scrolled / m.row)).toBeLessThanOrEqual(1.5)
        const stats = await statsOf(page)
        expect(stats.paints).toBe(paints.paints)
        expect(stats.changePaints).toBe(paints.changePaints)
    })

    test('playback without Follow moves the cursor and leaves the box', async ({ page }) => {
        await setup(page, { follow: false, cursor: 40 })
        const m = await minimapStrip(page).metrics()
        const before = await overlay(page)
        await playFrames(page, 60)
        const after = await overlay(page)

        const played = after.cursor - before.cursor
        expect(played).toBeGreaterThan(0.2)
        expect(before.cursorY - after.cursorY).toBeGreaterThanOrEqual(played / m.row - 1)
        expect(after.view).toBe(before.view)
        expect(after.boxY).toBe(before.boxY)
    })

    test('a preview seek puts the cursor on its row, with Follow on or off', async ({ page }) => {
        await setup(page, { follow: true, cursor: 10 })
        const m = await minimapStrip(page).metrics()
        for (const follow of [true, false]) {
            await page.evaluate((follow) => {
                window.editorTest.settings.playFollow = follow
            }, follow)
            for (const seconds of [30, 12.5, 70]) {
                await scrubTo(page, seconds)
                const now = await overlay(page)
                expect(now.cursor).toBeCloseTo(seconds, 3)
                expect(Math.abs(now.cursorY - m.yOf(now.cursor))).toBeLessThanOrEqual(1)
            }
        }
    })

    test('past the range end an edge mark shows, and seeking back hides it', async ({ page }) => {
        await setup(page, { follow: true, cursor: 10 })
        const m = await minimapStrip(page).metrics()
        await expect(edgeOf(page)).toBeHidden()

        // Seeking past the last note: the line and the box stay at the top, and the mark shows.
        await scrubTo(page, m.end + 5)
        await settle(page)
        await expect(edgeOf(page)).toBeVisible()
        const pinned = await overlay(page)
        expect(pinned.cursorY).toBe(m.rect.y + 17)
        // With Follow the box can still reach below the line; its top is at the top row or the line.
        expect(pinned.boxY).toBeGreaterThanOrEqual(m.rect.y + 13)
        expect(pinned.boxY).toBeLessThanOrEqual(m.rect.y + 17)
        expect((await edgeOf(page).boundingBox())!.y).toBe(m.rect.y + 4)

        await scrubTo(page, 20)
        await settle(page)
        await expect(edgeOf(page)).toBeHidden()
        expect((await overlay(page)).cursorY).toBeCloseTo(m.yOf(20), 0)

        // Playing past the last note shows it too.
        await page.evaluate((time) => {
            window.editorTest.settings.playFollow = false
            window.editorTest.view.cursorTime = time
            window.editorTest.view.time = 5
        }, m.end - 0.3)
        await settle(page)
        await expect(edgeOf(page)).toBeHidden()
        await playFrames(page, 60)
        await expect(edgeOf(page)).toBeVisible()

        // The view alone past the end shows it, with the cursor in range.
        await page.evaluate(() => {
            window.editorTest.view.cursorTime = 10
        })
        await setViewTime(page, 5)
        await settle(page)
        await expect(edgeOf(page)).toBeHidden()
        await setViewTime(page, m.end + 50)
        await settle(page)
        await expect(edgeOf(page)).toBeVisible()
        await setViewTime(page, 5)
        await settle(page)
        await expect(edgeOf(page)).toBeHidden()
    })

    test("past the range end the edge mark has the strip's top 13 px, clear of the box and the cursor, centred on whole pixels, at 24, 40, 41 and 160 px", async ({
        page,
    }) => {
        await setup(page, { follow: false, cursor: 10 })
        const rectOf = async (selector: string) => (await page.locator(selector).boundingBox())!
        for (const width of [24, 40, 41, 160]) {
            await resized(page, () =>
                page.evaluate((width) => {
                    window.editorTest.settings.minimapWidth = width
                }, width),
            )
            for (const state of ['cursor', 'partial', 'nearlyPast', 'full', 'combined'] as const) {
                const at = `${width} px, ${state}`
                await overflow(page, state)
                await settle(page)
                await expect(edgeOf(page), at).toBeVisible()
                const outer = await rectOf('[data-minimap]')
                const canvas = await rectOf('[data-minimap] canvas')
                const box = await rectOf('[data-minimap-box]')
                const cursor = await rectOf('[data-minimap-cursor]')
                const edge = await rectOf('[data-minimap-edge]')
                expect(outer.width, at).toBe(width)
                // The box keeps clear of the ticks on its left and the rail on its right, and is
                // centred on the strip and the lanes, whose gutters are 4 px on each side.
                expect([box.x - outer.x, outer.x + outer.width - (box.x + box.width)], at).toEqual([
                    6, 6,
                ])
                expect(box.x + box.width / 2 - outer.x, at).toBe(width / 2)
                // The content covers the whole strip, so its lane rules run to the top.
                expect(canvas, at).toEqual(outer)
                // 11 by 6 px, 4 px from the top and off the tick column. On a whole pixel, so its
                // tip is one pixel wide, at the strip's middle or half a pixel right of it.
                expect([edge.y - outer.y, edge.width, edge.height], at).toEqual([4, 11, 6])
                expect(edge.x - outer.x, at).toBe(Math.ceil(width / 2 - 5.5))
                expect(edge.x, at).toBeGreaterThanOrEqual(outer.x + 5)
                if (state === 'cursor')
                    expect(await markCentre(page), at).toBeCloseTo(edge.x - outer.x + 5.5, 1)
                // At least 2 px from the box's 1 px outline and from the cursor.
                expect(box.y - 1 - (edge.y + edge.height), at).toBeGreaterThanOrEqual(2)
                expect(cursor.y - (edge.y + edge.height), at).toBeGreaterThanOrEqual(2)
                if (state === 'full' || state === 'combined') expect(box.y, at).toBe(outer.y + 13)
                if (state === 'cursor' || state === 'combined')
                    expect(cursor.y, at).toBe(outer.y + 17)
                // The screenshots agree. Only the lane rules show in the strip's top 12 rows, and the
                // box's outline starts in the 13th once the box is at the top.
                expect(await topRows(page, 12), at).toEqual({ rules: true, other: 0 })
                if (state === 'full') expect((await topRows(page, 13)).other, at).toBeGreaterThan(0)
            }
            // Hidden, the mark leaves its rows to the lane rules: no note, box or cursor reaches them.
            await overflow(page, 'none')
            await settle(page)
            await expect(edgeOf(page)).toBeHidden()
            expect(await topRows(page, 13)).toEqual({ rules: true, other: 0 })
        }
    })

    test('the cursor going past the end and back moves no box, resizes no canvas and paints nothing', async ({
        page,
    }) => {
        await setup(page, { follow: false, cursor: 10 })
        await overflow(page, 'none')
        await settle(page)
        await frames(page, 10)
        const layout = () =>
            page.evaluate(() => {
                const rect = (element: Element) => {
                    const { x, y, width, height } = element.getBoundingClientRect()
                    return [x, y, width, height]
                }
                const canvas = document.querySelector<HTMLCanvasElement>('[data-minimap] canvas')!
                return {
                    box: rect(document.querySelector('[data-minimap-box]')!),
                    canvas: [...rect(canvas), canvas.width, canvas.height],
                }
            })
        const before = await layout()
        const paints = await statsOf(page)
        for (const state of ['cursor', 'none'] as const) {
            await overflow(page, state)
            await settle(page)
            if (state === 'cursor') await expect(edgeOf(page)).toBeVisible()
            else await expect(edgeOf(page)).toBeHidden()
            // Longer than a resize's 100 ms wait before its redraw.
            await frames(page, 20)
            expect(await layout(), state).toEqual(before)
            const stats = await statsOf(page)
            expect(stats.paints, state).toBe(paints.paints)
            expect(stats.changePaints, state).toBe(paints.changePaints)
        }
    })

    // The cursor moves a quarter of a pixel a frame, by hand: how far a playing cursor goes in 60
    // frames depends on how long those frames take, which a loaded runner does not hold.
    test('over 60 frames of slow cursor movement the cursor is written once per pixel it moved and the box not at all', async ({
        page,
    }) => {
        await setup(page, { follow: false, cursor: 40 })
        const m = await minimapStrip(page).metrics()
        const before = await overlay(page)
        await page.evaluate((step) => {
            const writes = { cursor: 0, box: 0 }
            ;(window as unknown as { overlayWrites: typeof writes }).overlayWrites = writes
            const watch = (selector: string, key: 'cursor' | 'box') =>
                new MutationObserver((records) => (writes[key] += records.length)).observe(
                    document.querySelector(selector)!,
                    { attributes: true, attributeFilter: ['style'] },
                )
            watch('[data-minimap-cursor]', 'cursor')
            watch('[data-minimap-box]', 'box')
            return new Promise<void>((resolve) => {
                let left = 60
                const next = () => {
                    window.editorTest.view.cursorTime += step
                    if (--left > 0) requestAnimationFrame(next)
                    else resolve()
                }
                requestAnimationFrame(next)
            })
        }, m.row / 4)
        const after = await overlay(page)
        const writes = await page.evaluate(
            () =>
                (window as unknown as { overlayWrites: { cursor: number; box: number } })
                    .overlayWrites,
        )
        const moved = Math.ceil(before.cursorY - after.cursorY)
        // Several frames in each pixel, so a write on every frame writes far more than the pixels.
        expect(moved).toBeGreaterThan(2)
        expect(moved).toBeLessThanOrEqual(20)
        expect(writes.cursor).toBeGreaterThanOrEqual(1)
        expect(writes.cursor).toBeLessThanOrEqual(moved + 2)
        expect(writes.box).toBe(0)
    })
})

// The peek rows need the stored entries of a session, as the History panel has.
test.describe('peek', () => {
    const session = (page: Page) =>
        page.evaluate(async () => {
            const { flusher } = await import('/src/local/storing.ts')
            return flusher?.session?.id
        })

    const newestSeq = (page: Page) =>
        page.evaluate(async () => {
            const { flusher } =
                await window.editorTest.appImport<typeof import('../../src/local/storing')>(
                    '/src/local/storing.ts',
                )
            return flusher!.newestSeq(flusher!.session!)
        })

    const act = (page: Page, action: 'peekEntry' | 'leavePeek', seq = 0) =>
        page.evaluate(
            async ([action, seq]) => {
                const { appImport } = window.editorTest
                const [peek, { flusher }] = await Promise.all([
                    appImport<typeof import('../../src/history/peek')>('/src/history/peek.ts'),
                    appImport<typeof import('../../src/local/storing')>('/src/local/storing.ts'),
                ])
                if (action === 'leavePeek') peek.leavePeek()
                else await peek[action](peek.entryKey(flusher!.session!.id, seq))
            },
            [action, seq] as const,
        )

    const isPeeking = (page: Page) => page.evaluate(() => window.editorTest.history.isPeeking.value)

    /** A signature of the content canvas over the rows around a time. */
    const pixelsAround = (page: Page, time: number) =>
        page.evaluate(
            async ([time]) => {
                const { minimapStats } = await window.editorTest.appImport<
                    typeof import('../../src/editor/minimap/pipeline')
                >('/src/editor/minimap/pipeline.ts')
                const canvas = document.querySelector<HTMLCanvasElement>('[data-minimap] canvas')!
                const ctx = canvas.getContext('2d')!
                const cssHeight = canvas.clientHeight
                const scale = canvas.height / cssHeight
                const y = (17 + (cssHeight - 21) * (1 - time / minimapStats.end)) * scale
                const data = ctx.getImageData(
                    0,
                    Math.max(0, Math.floor(y - 4 * scale)),
                    canvas.width,
                    Math.ceil(8 * scale),
                ).data
                let sum = 0
                for (let i = 3; i < data.length; i += 4) sum += data[i]!
                return sum
            },
            [time] as const,
        )

    // A missed edit path throws in development (pushState while viewing history).
    const errors = new WeakMap<Page, string[]>()
    test.afterEach(({ page }) => {
        expect(errors.get(page)).toEqual([])
    })

    test.beforeEach(async ({ page }) => {
        const seen: string[] = []
        errors.set(page, seen)
        page.on('pageerror', (error) => seen.push(error.message))
        await open(page, { size: { width: 1280, height: 800 }, long: false })
        await expect(minimapStrip(page).box).toBeVisible()
        // The short chart's note is an edit away from a long one; storing follows the shown chart.
        await expect.poll(() => session(page)).toBeTruthy()
        await expect.poll(() => newestSeq(page)).toBeGreaterThan(0)
    })

    /** Adds a note at a time with the Note tool, as the user would. */
    const addNoteAt = async (page: Page, time: number) => {
        await setViewTime(page, time)
        await page.keyboard.press('a')
        const point = await page.evaluate((time) => window.editorTest.point(0, time * 2), time)
        await page.mouse.click(point.x, point.y)
        await page.keyboard.press('Escape')
        await settle(page)
    }

    test('the peeked step is shown: a note added after it is absent, and a click edits nothing', async ({
        page,
    }) => {
        const strip = minimapStrip(page)
        const first = await newestSeq(page)
        const m0 = await strip.metrics()
        await addNoteAt(page, 30)
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        const m1 = await strip.metrics()
        // Both the live and the peeked range hold the later note, so rows agree.
        expect(m1.end).toBeGreaterThanOrEqual(m0.end)
        await expect.poll(() => pixelsAround(page, 30)).toBeGreaterThan(0)
        const withNote = await pixelsAround(page, 30)

        await act(page, 'peekEntry', first)
        expect(await isPeeking(page)).toBe(true)
        await expect.poll(() => pixelsAround(page, 30)).not.toBe(withNote)
        const peeked = await pixelsAround(page, 30)

        // A click on the strip scrolls the peeked view and touches neither state.
        await page.evaluate(() => {
            const { history } = window.editorTest
            Object.assign(window, {
                shownBefore: history.state.value,
                liveBefore: history.liveState.value,
            })
        })
        const m = await strip.metrics()
        await page.mouse.click(m.x, m.yOf(10))
        expect(Math.abs((await viewTime(page)) - 10)).toBeLessThanOrEqual(m.row)
        expect(
            await page.evaluate(() => {
                const { history } = window.editorTest
                const w = window as unknown as { shownBefore: unknown; liveBefore: unknown }
                return [
                    history.state.value === w.shownBefore,
                    history.liveState.value === w.liveBefore,
                    history.isPeeking.value,
                ]
            }),
        ).toEqual([true, true, true])
        expect(await newestSeq(page)).toBe(first + 1)
        expect(await pixelsAround(page, 30)).toBe(peeked)

        await act(page, 'leavePeek')
        await expect.poll(() => pixelsAround(page, 30)).toBe(withNote)
    })

    // --- Change ticks (C): the peeked step's changed places, in the tick column, with a hairline across the strip.

    type Step =
        | { kind: 'move'; from: number; to: number; groupId?: number }
        | { kind: 'slide'; beats: number[] }
        | { kind: 'bpm'; beat: number; bpm: number }

    /** Pushes one native step through the transaction, as the History specs do. */
    const pushStep = (page: Page, label: string, step: Step) =>
        page.evaluate(
            async ({ label, step }) => {
                const { appImport, history, historySteps } = window.editorTest
                const [{ createTransaction }, notes, bpm, { noteObjectOf }, { createSlideId }] =
                    await Promise.all([
                        appImport<typeof import('../../src/state/transaction')>(
                            '/src/state/transaction.ts',
                        ),
                        appImport<typeof import('../../src/state/mutations/slides/note')>(
                            '/src/state/mutations/slides/note.ts',
                        ),
                        appImport<typeof import('../../src/state/mutations/bpm')>(
                            '/src/state/mutations/bpm.ts',
                        ),
                        appImport<typeof import('../../src/local/records/extract')>(
                            '/src/local/records/extract.ts',
                        ),
                        appImport<typeof import('../../src/state/entities/slides')>(
                            '/src/state/entities/slides/index.ts',
                        ),
                    ])
                const state = history.state.value
                const transaction = createTransaction(state)
                let receipt: import('../../src/history/operations').NativeOperationInput
                if (step.kind === 'move') {
                    const note = [...state.store.slides.note.values()]
                        .flat()
                        .find((note) => note.beat === step.from)!
                    receipt = {
                        id: 'nse.object.move',
                        data: { subject: 'note', changed: { note: 1 } },
                    }
                    notes.replaceNote(transaction, note, {
                        ...noteObjectOf(note),
                        beat: step.to,
                        ...(step.groupId === undefined
                            ? {}
                            : { groupId: step.groupId as typeof note.groupId }),
                    })
                } else if (step.kind === 'slide') {
                    receipt = { id: 'nse.note.add', data: { created: step.beats.length } }
                    const template = noteObjectOf([...state.store.slides.note.values()].flat()[0]!)
                    const slideId = createSlideId()
                    for (const beat of step.beats)
                        notes.addNote(transaction, slideId, { ...template, beat })
                } else {
                    receipt = {
                        id: 'nse.object.edit',
                        data: { subject: 'bpm', changed: { bpm: 1 } },
                    }
                    bpm.addBpm(transaction, { beat: step.beat, bpm: step.bpm, meter: 4 })
                }
                // An unknown extension keeps the change view to the plain shapes.
                const operation = {
                    ...historySteps.nativeOperation(receipt, label),
                    futureFixture: true,
                }
                history.pushState(operation, transaction.commit([]))
            },
            { label, step },
        )

    /** The ticks: runs of orange rows in the change layer's tick column, in CSS px. */
    const tickRows = (page: Page) =>
        page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>(
                '[data-minimap-layer="change"]',
            )
            if (!canvas) return []
            const scale = canvas.width / canvas.clientWidth
            const { data } = canvas.getContext('2d')!.getImageData(0, 0, 3, canvas.height)
            const runs: [number, number][] = []
            for (let y = 0; y < canvas.height; y++) {
                const i = y * 3 * 4
                // Orange, #ff9b42: red high, blue low.
                if (data[i + 3]! < 200 || data[i]! < 200 || data[i + 2]! > 120) continue
                const last = runs.at(-1)
                if (last && y / scale - last[1] <= 1.01) last[1] = y / scale
                else runs.push([y / scale, y / scale])
            }
            return runs
        })

    /**
     * What is drawn beyond the 5 px tick column: rows that are a faint orange hairline across the
     * whole strip (in CSS px), and how many pixels are anything else.
     */
    const beyondColumn = (page: Page) =>
        page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>(
                '[data-minimap-layer="change"]',
            )
            if (!canvas) return { hairlines: [], other: 0 }
            const scale = canvas.width / canvas.clientWidth
            const from = Math.ceil(5 * scale)
            const width = canvas.width - from
            const { data } = canvas.getContext('2d')!.getImageData(from, 0, width, canvas.height)
            const hairlines: number[] = []
            let other = 0
            for (let y = 0; y < canvas.height; y++) {
                let hairline = 0
                for (let x = 0; x < width; x++) {
                    const i = (y * width + x) * 4
                    const alpha = data[i + 3]!
                    if (alpha === 0) continue
                    // #ff9b42 at about 45%: alpha near 115 with the colour intact.
                    if (alpha > 100 && alpha < 130 && data[i]! > 240 && data[i + 2]! < 90)
                        hairline++
                    else other++
                }
                if (hairline === width) hairlines.push(y / scale)
                else other += hairline
            }
            return { hairlines, other }
        })

    /** Peeks a step by its row in the History panel, as the user does. */
    const peekRow = async (page: Page, title: string) => {
        const dock = page.locator('[data-workspace-dock="right"]')
        await dock.getByRole('tab', { name: 'History' }).click()
        await historyRow(page, title, 'panel').click()
        await expect.poll(() => isPeeking(page)).toBe(true)
    }

    const contentOpacity = (page: Page) =>
        page.evaluate(
            () => document.querySelector<HTMLCanvasElement>('[data-minimap] canvas')!.style.opacity,
        )

    /** The CSS row of a time on the strip's canvases. */
    const rowOf = async (page: Page, time: number) => {
        const { end } = await statsOf(page)
        const height = await page.locator('[data-minimap]').evaluate((el) => el.clientHeight)
        return 17 + (height - 21) * (1 - time / end)
    }

    const near = (runs: [number, number][], y: number) =>
        runs.some(([from, to]) => from - 2 <= y && y <= to + 2)

    test('a moved note is ticked at its old and new rows, and the strip dims while they show', async ({
        page,
    }) => {
        const first = await newestSeq(page)
        // Beat 5 is 2.5 s at the fixture's 120 BPM; beat 100 is 50 s.
        await pushStep(page, 'Moved 1 note', { kind: 'move', from: 5, to: 100 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        expect(await tickRows(page)).toEqual([])
        expect(await contentOpacity(page)).toBe('')

        await peekRow(page, 'Moved 1 note')
        await expect.poll(() => contentOpacity(page)).toBe('0.45')
        await expect.poll(async () => (await tickRows(page)).length).toBeGreaterThan(0)
        const runs = await tickRows(page)
        expect(near(runs, await rowOf(page, 2.5))).toBe(true)
        expect(near(runs, await rowOf(page, 50))).toBe(true)
        // Only those two places: an edge tick each, and a hairline across the strip at each.
        expect(runs.length).toBe(2)
        const beyond = await beyondColumn(page)
        expect(beyond.other).toBe(0)
        expect(beyond.hairlines.length).toBe(2)
        const row = await rowOf(page, 2.5)
        expect(beyond.hairlines.some((y) => Math.abs(y - row) <= 2)).toBe(true)

        await act(page, 'leavePeek')
        await expect.poll(() => contentOpacity(page)).toBe('')
        await expect.poll(async () => (await tickRows(page)).length).toBe(0)
    })

    test('a move into a hidden group is ticked only at its shown side, and showing the group ticks both', async ({
        page,
    }) => {
        const first = await newestSeq(page)
        // Beat 5 (2.5 s) moves to beat 100 (50 s) and into group 2.
        await pushStep(page, 'Moved into Other', { kind: 'move', from: 5, to: 100, groupId: 2 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        await page.evaluate(() => {
            window.editorTest.view.groupVisibility = new Map([[2 as never, 'hidden']])
        })
        await peekRow(page, 'Moved into Other')
        await expect.poll(async () => (await tickRows(page)).length).toBe(1)
        expect(near(await tickRows(page), await rowOf(page, 2.5))).toBe(true)
        await page.evaluate(() => {
            window.editorTest.view.groupVisibility = new Map()
        })
        await expect.poll(async () => (await tickRows(page)).length).toBe(2)
        expect(near(await tickRows(page), await rowOf(page, 50))).toBe(true)
        await act(page, 'leavePeek')
    })

    test('a note moved within its slide is ticked at its old and new rows', async ({ page }) => {
        const first = await newestSeq(page)
        // Beats 20 and 30 are 10 s and 15 s; the tail moves to beat 36 (18 s), near enough to pair.
        await pushStep(page, 'Added a slide', { kind: 'slide', beats: [20, 30] })
        await pushStep(page, 'Moved the tail', { kind: 'move', from: 30, to: 36 })
        await expect.poll(() => newestSeq(page)).toBe(first + 2)
        await peekRow(page, 'Moved the tail')
        await expect.poll(async () => (await tickRows(page)).length).toBeGreaterThan(0)
        const runs = await tickRows(page)
        expect(near(runs, await rowOf(page, 15))).toBe(true)
        expect(near(runs, await rowOf(page, 18))).toBe(true)
        await act(page, 'leavePeek')
    })

    test('with Show Edits off the strip has no ticks and is not dimmed', async ({ page }) => {
        const first = await newestSeq(page)
        await pushStep(page, 'Moved 1 note', { kind: 'move', from: 5, to: 100 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        await page.evaluate(() => {
            window.editorTest.settings.dimUnchangedObjects = false
        })
        await peekRow(page, 'Moved 1 note')
        // The change is known, and the chart marks none of it.
        await expect
            .poll(() =>
                page.evaluate(async () => {
                    const { comparisonStatus, changeMarks } = await window.editorTest.appImport<
                        typeof import('../../src/editor/history/changes')
                    >('/src/editor/history/changes.ts')
                    return [comparisonStatus.value, changeMarks.value]
                }),
            )
            .toEqual(['known', undefined])
        await frames(page, 5)
        expect(await tickRows(page)).toEqual([])
        expect(await contentOpacity(page)).toBe('')
        await act(page, 'leavePeek')
    })

    test('a tempo change is ticked at its beat on the peeked tempo', async ({ page }) => {
        const first = await newestSeq(page)
        // A note far out gives the strip the range, which ends beyond the tempo changes.
        await pushStep(page, 'Moved far', { kind: 'move', from: 9, to: 60 })
        // 120 BPM to beat 10 (5 s), then 60 BPM: beat 20 is at 15 s, where a flat 120 BPM has 10 s.
        await pushStep(page, 'Slower', { kind: 'bpm', beat: 10, bpm: 60 })
        await pushStep(page, 'Faster', { kind: 'bpm', beat: 20, bpm: 90 })
        await expect.poll(() => newestSeq(page)).toBe(first + 3)
        await peekRow(page, 'Faster')
        await expect.poll(async () => (await tickRows(page)).length).toBeGreaterThan(0)
        const runs = await tickRows(page)
        expect(runs.length).toBe(1)
        const y = await rowOf(page, 15)
        expect(near(runs, y)).toBe(true)
        // The flat-tempo row is far enough away to tell.
        expect(Math.abs((await rowOf(page, 10)) - y)).toBeGreaterThan(4)
        await act(page, 'leavePeek')
    })

    test("a change past the range end is ticked at the range's top row, and the edge mark's rows show only the lane rules through resizes", async ({
        page,
    }) => {
        const first = await newestSeq(page)
        // Beat 100 is 50 s at the fixture's 120 BPM, past the short chart's range.
        await pushStep(page, 'Slower', { kind: 'bpm', beat: 100, bpm: 60 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        expect((await statsOf(page)).end).toBeLessThan(50)
        await peekRow(page, 'Slower')
        // The view and the cursor in range, so the mark is hidden.
        await page.evaluate(() => {
            window.editorTest.view.cursorTime = 1
        })
        await setViewTime(page, 3)
        await expect(page.locator('[data-minimap-edge]')).toBeHidden()

        const surfaces = () =>
            page.evaluate(() =>
                [...document.querySelectorAll('[data-minimap], [data-minimap] canvas')].map(
                    (element) => {
                        const { x, y, width, height } = element.getBoundingClientRect()
                        return { x, y, width, height }
                    },
                ),
            )
        for (const resize of ['first', 'narrowest', 'widest', 'shorter'] as const) {
            if (resize === 'shorter')
                await resized(page, () => page.setViewportSize({ width: 1280, height: 600 }))
            else if (resize !== 'first')
                await resized(page, () =>
                    page.evaluate(
                        (width) => {
                            window.editorTest.settings.minimapWidth = width
                        },
                        resize === 'narrowest' ? 24 : 160,
                    ),
                )
            const [strip, content, change] = await surfaces()
            expect(content, resize).toEqual(strip)
            expect(change, resize).toEqual(strip)
            await expect.poll(async () => near(await tickRows(page), 17), resize).toBe(true)
            expect(
                (await tickRows(page)).every(([top]) => top >= 13),
                resize,
            ).toBe(true)
            expect(await topRows(page, 13), resize).toEqual({ rules: true, other: 0 })
        }
        await act(page, 'leavePeek')
    })

    /**
     * Whether the selection layer shows a rail at a time's row: not hidden, with cyan in the rail's
     * middle column within 2 CSS px of the row.
     */
    const railAt = async (page: Page, time: number) =>
        page.evaluate(
            ([row]) => {
                const canvas = document.querySelector<HTMLCanvasElement>(
                    '[data-minimap-layer="selection"]',
                )
                if (!canvas || canvas.style.visibility === 'hidden') return false
                const scale = canvas.width / canvas.clientWidth
                const x = Math.floor(canvas.width - 2.5 * scale)
                const top = Math.max(0, Math.floor((row - 2) * scale))
                const rows = Math.ceil(4 * scale)
                const { data } = canvas.getContext('2d')!.getImageData(x, top, 1, rows)
                for (let i = 0; i < data.length; i += 4)
                    if (
                        data[i + 3]! > 200 &&
                        data[i]! < 160 &&
                        data[i + 1]! > 180 &&
                        data[i + 2]! > 180
                    )
                        return true
                return false
            },
            [await rowOf(page, time)] as const,
        )

    test("History's ticks come back when their own canvas's context is restored", async ({
        page,
    }) => {
        const first = await newestSeq(page)
        await pushStep(page, 'Moved 1 note', { kind: 'move', from: 5, to: 100 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        await peekRow(page, 'Moved 1 note')
        await expect.poll(async () => (await tickRows(page)).length).toBe(2)
        const before = await statsOf(page)
        await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>(
                '[data-minimap-layer="change"]',
            )!
            canvas.dispatchEvent(new Event('contextlost'))
            // The lost context's pixels are gone.
            const { width } = canvas
            canvas.width = 0
            canvas.width = width
            canvas.dispatchEvent(new Event('contextrestored'))
        })
        await expect.poll(async () => (await tickRows(page)).length).toBe(2)
        expect((await statsOf(page)).changePaints).toBe(before.changePaints + 1)
        await act(page, 'leavePeek')
    })

    test("Now's selection marks clear in a peek, a tap there marks the peek's own without a tick paint, and Back to Now restores Now's", async ({
        page,
    }) => {
        const selection = page.locator('[data-minimap-layer="selection"]')
        const first = await newestSeq(page)
        await pushStep(page, 'Moved 1 note', { kind: 'move', from: 5, to: 100 })
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        await page.evaluate(() => {
            const { history } = window.editorTest
            const notes = [...history.state.value.store.slides.note.values()].flat()
            const note = notes.find((note) => note.beat === 3)!
            history.replaceState({ ...history.state.value, selectedEntities: [note] })
        })
        await expect(selection).toHaveCount(1)

        await peekRow(page, 'Moved 1 note')
        await expect(selection).toHaveCount(0)
        await expect.poll(async () => (await tickRows(page)).length).toBeGreaterThan(0)
        await settle(page)
        const before = await statsOf(page)
        // A tap on the note at beat 7 selects it in the peeked state.
        await setViewTime(page, 3.5)
        const point = await page.evaluate(() => {
            const { history, point } = window.editorTest
            const note = [...history.state.value.store.slides.note.values()]
                .flat()
                .find((note) => note.beat === 7)!
            return point(note.left + note.size / 2, note.beat)
        })
        await page.mouse.click(point.x, point.y)
        await expect(selection).toHaveCount(1)
        expect(await selectedCount(page)).toBe(1)
        // Beat 7 is 3.5 s at the fixture's 120 BPM, and beat 3 is 1.5 s.
        await expect.poll(() => railAt(page, 3.5)).toBe(true)
        const after = await statsOf(page)
        expect(after.selectionPaints).toBeGreaterThan(before.selectionPaints)
        expect(after.changePaints).toBe(before.changePaints)

        await act(page, 'leavePeek')
        await expect.poll(() => isPeeking(page)).toBe(false)
        await expect(selection).toHaveCount(1)
        // Now's marks paint again: the rail is at beat 3's row, and the peek's at beat 7 is gone.
        await expect
            .poll(async () => (await statsOf(page)).selectionPaints)
            .toBeGreaterThan(after.selectionPaints)
        await expect.poll(() => railAt(page, 1.5)).toBe(true)
        expect(await railAt(page, 3.5)).toBe(false)
        expect(
            await page.evaluate(() =>
                window.editorTest.history.state.value.selectedEntities.map((entity) => entity.beat),
            ),
        ).toEqual([3])
    })

    test('Escape mid-drag keeps the peek', async ({ page }) => {
        const strip = minimapStrip(page)
        const first = await newestSeq(page)
        await addNoteAt(page, 30)
        await act(page, 'peekEntry', first)
        await setViewTime(page, 3)
        const m = await strip.metrics()
        const box = (await strip.box.boundingBox())!
        await page.mouse.move(m.x, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(m.x, box.y + box.height / 2 + 40)
        expect(await viewTime(page)).not.toBe(3)
        await page.keyboard.press('Escape')
        expect(await viewTime(page)).toBe(3)
        expect(await isPeeking(page)).toBe(true)
        await page.mouse.up()
        await act(page, 'leavePeek')
    })

    test('arrowing between entries with different ends keeps the range', async ({ page }) => {
        const strip = minimapStrip(page)
        const first = await newestSeq(page)
        await addNoteAt(page, 100)
        await expect.poll(() => newestSeq(page)).toBe(first + 1)
        const live = (await statsOf(page)).end
        await act(page, 'peekEntry', first)
        await expect.poll(async () => (await statsOf(page)).end).toBe(live)
        await act(page, 'peekEntry', first + 1)
        await frames(page, 5)
        expect((await statsOf(page)).end).toBe(live)
        await act(page, 'peekEntry', first)
        await frames(page, 5)
        expect((await statsOf(page)).end).toBe(live)
        expect(await strip.el.count()).toBe(1)
        await act(page, 'leavePeek')
    })
})
