import { expect, test, type Locator, type Page } from '@playwright/test'
import { touchInput } from './editorFixture'
import {
    errorsFail,
    insideAnHour,
    liveOf,
    load,
    noErrors,
    openHistory,
    placeTap,
    row,
    timeline,
} from './historyJourney'

test.afterEach(({ page }) => noErrors(page))

// --- Helpers

/** Pushes `count` separate rows (future extensions are never grouped), titled "Life 1" and on. */
const synthesise = (page: Page, count: number) =>
    page.evaluate((count) => {
        const { history, historySteps } = window.editorTest
        for (let i = 0; i < count; i++)
            history.pushState(
                historySteps.futureInitialLife(
                    history.state.value.initialLife,
                    history.state.value.initialLife + 1,
                    `Life ${i + 1}`,
                ),
                { ...history.state.value, initialLife: history.state.value.initialLife + 1 },
            )
    }, count)

/** Adds an older stored entry that was not kept: an unavailable row. */
const seedRemoved = (page: Page) =>
    page.evaluate(async () => {
        const start = await import('/src/local/start.ts')
        const worker = start.storageWorker as unknown as {
            call: (name: string, ...args: unknown[]) => Promise<unknown>
        }
        const call = worker.call.bind(worker)
        const { historySteps } = window.editorTest
        const removed = {
            sessionId: 'seeded',
            seq: 900,
            time: Date.now() - 3_600_000,
            kind: 'edit',
            step: historySteps.editStep(
                historySteps.futureFixtureOperation('seed-removed', {}, 'Removed notes'),
            ),
            snapshot: '00',
            noteCount: 1,
            dirty: false,
            kept: false,
        }
        worker.call = async (name, ...args) => {
            const result = await call(name, ...args)
            if (name !== 'readTimeline') return result
            const page = result as { entries: unknown[] }
            return { ...page, entries: [...page.entries, removed] }
        }
    })

/** Starts every page of the test with a root font size of 20 px. */
const rootAt20 = (page: Page) =>
    page.addInitScript(() => {
        const apply = () => {
            document.documentElement.style.fontSize = '20px'
        }
        if (document.documentElement) apply()
        else {
            const observer = new MutationObserver(() => {
                if (!document.documentElement) return
                observer.disconnect()
                apply()
            })
            observer.observe(document, { childList: true })
        }
    })

const setRoot = (page: Page, px: number) =>
    page.evaluate((px) => {
        document.documentElement.style.fontSize = `${px}px`
    }, px)

const twoFrames = (page: Page) =>
    page.evaluate(
        () =>
            new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
            ),
    )

/** The rows the Timeline renders, with the box each occupies in the list. */
const boxes = (page: Page) =>
    timeline(page)
        .locator('[data-history-row]')
        .evaluateAll((rows) =>
            rows.map((row) => {
                const rect = row.getBoundingClientRect()
                const text = row.matches('.timeline-now')
                    ? row.querySelector('.timeline-entry-text')
                    : row.querySelector('[data-history-group-action]')
                return {
                    title: (text?.textContent ?? '').replace(/\s+/g, ' ').trim(),
                    top: rect.top,
                    bottom: rect.bottom,
                    height: rect.height,
                }
            }),
        )

/** The height of a rendered entry row's slot. */
const slotOf = async (page: Page) =>
    (await boxes(page)).find((box) => /^Life \d+$/.test(box.title))?.height

const listBox = (page: Page) =>
    timeline(page).evaluate((list) => {
        const rect = list.getBoundingClientRect()
        return { top: rect.top, bottom: rect.bottom }
    })

const scrollListTo = async (page: Page, top: number) => {
    await timeline(page).evaluate((list, top) => {
        list.scrollTop = top
    }, top)
    // The window of rendered rows follows the scroll.
    await expect.poll(() => timeline(page).evaluate((list) => list.scrollTop)).toBeCloseTo(top, 0)
    await twoFrames(page)
}

/**
 * A click at the visual centre of the entry row at `index` of those rendered peeks that row. The
 * rows' titles are unique ("Life n"), so the peeked row is told by its title.
 */
const clickCentreOfRow = async (page: Page, title: string) => {
    const target = row(page, title)
    await expect(target).toHaveCount(1)
    const box = await target.boundingBox()
    if (!box) throw new Error(`${title} has no box`)
    // The title is the row's main hit; the centre of the row's box is on it or its padding.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(row(page, title).and(page.locator('[aria-selected="true"]'))).toHaveCount(1)
}

const backToNowByKey = async (page: Page) => {
    await page.locator('[data-peek-back]').click()
    await expect(page.locator('[data-peek-bar]')).toHaveCount(0)
}

test.describe('a larger root font size', () => {
    test('clicks and End reach the intended row with larger text', async ({ page }) => {
        test.slow()
        errorsFail(page)
        await rootAt20(page)
        await load(page)
        await synthesise(page, 300)
        await seedRemoved(page)
        await openHistory(page, { focused: false })
        await expect(row(page, 'Life 295')).toBeInViewport()
        const height = (await row(page, 'Life 295').boundingBox())!.height
        // The virtual list must position a row under the pointer even after a long scroll.
        for (const index of [40, 200]) {
            await scrollListTo(page, index * height - 100)
            await clickCentreOfRow(page, `Life ${300 - index}`)
            await backToNowByKey(page)
        }
        // End shows the last row whole.
        await timeline(page).locator('[data-history-row]').first().focus()
        await page.keyboard.press('End')
        const list = timeline(page)
        await expect
            .poll(() =>
                list.evaluate(
                    (element) =>
                        element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
                ),
            )
            .toBe(true)
        const rows = await boxes(page)
        const last = rows.at(-1)!
        const area = await listBox(page)
        expect(last.top).toBeGreaterThanOrEqual(area.top - 0.5)
        expect(last.bottom).toBeLessThanOrEqual(area.bottom + 0.5)
        const removed = rows.find((box) => box.title.startsWith('Removed'))
        expect(removed, 'the removed row is shown').toBeTruthy()
        expect(removed!.height).toBeGreaterThan(height)
    })

    test('a root size change with History open and peeking rescales the rows and the strip', async ({
        page,
    }) => {
        test.slow()
        errorsFail(page)
        await load(page)
        await synthesise(page, 80)
        await openHistory(page, { focused: false })
        const strip = () =>
            page.locator('[data-peek-main]').evaluate((main) => main.getBoundingClientRect().width)
        await clickCentreOfRow(page, 'Life 75')
        const at16 = await strip()
        const height = (await slotOf(page))!
        await setRoot(page, 20)
        await expect.poll(() => slotOf(page)).toBeCloseTo((height * 20) / 16, 0)
        await expect.poll(strip).toBeGreaterThan(at16)
        await scrollListTo(page, (60 * height * 20) / 16 - 100)
        await clickCentreOfRow(page, 'Life 20')
        await scrollListTo(page, 0)
        await clickCentreOfRow(page, 'Life 75')
        await setRoot(page, 16)
        await expect.poll(() => slotOf(page)).toBeCloseTo(height, 0)
        await expect.poll(strip).toBeCloseTo(at16, 0)
    })
})

type Rgba = { r: number; g: number; b: number; a: number }

/** WCAG relative luminance of an opaque sRGB colour. */
const luminance = ({ r, g, b }: Rgba) => {
    const channel = (value: number) => {
        const s = value / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** `fill` composited over an opaque `surface`. */
const flatten = (fill: Rgba, surface: Rgba): Rgba => ({
    r: fill.r * fill.a + surface.r * (1 - fill.a),
    g: fill.g * fill.a + surface.g * (1 - fill.a),
    b: fill.b * fill.a + surface.b * (1 - fill.a),
    a: 1,
})

/** The WCAG contrast ratio of two opaque colours. */
const contrast = (a: Rgba, b: Rgba) => {
    const [x, y] = [luminance(a), luminance(b)]
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/**
 * Reads, in the page, what an element draws: its outline, the fill and shadow of a pseudo-element,
 * the surface behind it, and the opacities above it. `ring` names the descendant that draws the
 * ring, `pseudo` the pseudo-element (the Timeline's rows draw on `::before`).
 */
const paintOf = (target: Locator, opts: { ring?: string; pseudo?: '::before' } = {}) =>
    target.evaluate((element, opts) => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const context = canvas.getContext('2d', { willReadFrequently: true })!
        const resolve = (css: string) => {
            context.clearRect(0, 0, 1, 1)
            context.fillStyle = '#000'
            context.fillStyle = css
            context.fillRect(0, 0, 1, 1)
            const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
            return { r: r!, g: g!, b: b!, a: a! / 255 }
        }
        const drawn = (opts.ring ? element.querySelector<HTMLElement>(opts.ring) : null) ?? element
        const style = getComputedStyle(drawn, opts.pseudo)
        const offset = parseFloat(style.outlineOffset)
        // The fills behind the ring: a ring drawn inside starts at its own element's.
        const layers = [] as ReturnType<typeof resolve>[]
        for (
            let node: Element | null = offset < 0 || opts.pseudo ? drawn : drawn.parentElement;
            node;
            node = node.parentElement
        )
            layers.push(resolve(getComputedStyle(node).backgroundColor))
        let surface = { r: 255, g: 255, b: 255, a: 1 }
        for (const layer of layers.reverse())
            surface = {
                r: layer.r * layer.a + surface.r * (1 - layer.a),
                g: layer.g * layer.a + surface.g * (1 - layer.a),
                b: layer.b * layer.a + surface.b * (1 - layer.a),
                a: 1,
            }
        let opacity = 1
        for (let at: Element | null = drawn; at; at = at.parentElement)
            opacity *= parseFloat(getComputedStyle(at).opacity)
        return {
            width: parseFloat(style.outlineWidth),
            style: style.outlineStyle,
            color: resolve(style.outlineColor),
            surface,
            opacity,
            fill: resolve(style.backgroundColor),
            shadow: style.boxShadow,
            focusVisible: element.matches(':focus-visible'),
        }
    }, opts)

type Scheme = 'light' | 'dark'
const schemes: Scheme[] = ['light', 'dark']

/** A group of three real taps, then four separate rows above it, and History open. */
const themed = async (page: Page, scheme: Scheme) => {
    errorsFail(page)
    await page.emulateMedia({ colorScheme: scheme })
    await load(page)
    await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(scheme)
    await insideAnHour(page)
    for (const beat of [1, 2, 3]) await placeTap(page, { lane: 0, beat })
    await synthesise(page, 4)
    await openHistory(page)
}

/** A key press is what makes a programmatic focus show its ring (`:focus-visible`). */
const focusByKeyboard = async (page: Page, target: Locator) => {
    await page.keyboard.press('Shift')
    await target.focus()
    await expect(target).toBeFocused()
}

const expectRing = (name: string, ring: Awaited<ReturnType<typeof paintOf>>, outside = false) => {
    expect(ring.focusVisible, `${name} shows focus-visible`).toBe(true)
    expect(ring.style, `${name} ring is drawn`).not.toBe('none')
    expect(ring.color.a, `${name} ring is not transparent`).toBeGreaterThan(0)
    expect(ring.width, `${name} ring width`).toBeGreaterThanOrEqual(outside ? 1 : 2)
    const ratio = contrast(flatten(ring.color, ring.surface), ring.surface)
    expect(ratio, `${name} ring contrast`).toBeGreaterThanOrEqual(3)
}

for (const scheme of schemes) {
    test(`${scheme} theme distinguishes selected and hovered rows`, async ({ page }) => {
        await themed(page, scheme)
        await row(page, 'Life 3').locator('[data-history-group-action]').click()
        await expect(page.locator('[data-peek-bar]')).toBeVisible()
        const current = row(page, 'Life 3')
        await expect(current).toHaveAttribute('aria-selected', 'true')
        const hovered = row(page, 'Life 1')
        await hovered.hover()
        // The hover fill shows once the pointer is over the row.
        await expect
            .poll(async () => (await paintOf(hovered, { pseudo: '::before' })).fill.a)
            .toBeGreaterThan(0)
        // The fills are read once their transitions have ended, not part-way.
        await expect
            .poll(() =>
                page.evaluate(
                    () =>
                        document
                            .getAnimations()
                            .filter(
                                (animation) =>
                                    animation instanceof CSSTransition &&
                                    animation.playState === 'running',
                            ).length,
                ),
            )
            .toBe(0)
        const selected = await paintOf(current, { pseudo: '::before' })
        const hover = await paintOf(hovered, { pseudo: '::before' })
        const rest = await paintOf(row(page, 'Life 2'), { pseudo: '::before' })
        // An edge or a shadow that the hover lacks.
        expect(selected.shadow).not.toBe(hover.shadow)
        const selectedFill = flatten(selected.fill, selected.surface)
        const hoverFill = flatten(hover.fill, hover.surface)
        expect(contrast(selectedFill, hoverFill)).toBeGreaterThanOrEqual(1.05)
        expect(contrast(hoverFill, rest.surface)).toBeGreaterThan(1)
    })
    test(`${scheme} theme shows keyboard focus on rows, cells and change controls`, async ({
        page,
    }) => {
        test.slow()
        await themed(page, scheme)
        // Row focus: Down peeks and focuses the row below Now.
        await page.keyboard.press('ArrowDown')
        const first = row(page, 'Life 4')
        await expect(first).toBeFocused()
        expectRing('row', await paintOf(first, { pseudo: '::before' }))
        // This step changes only the header, so both arrows are disabled.
        await expect(page.locator('[data-peek-bar]')).toBeVisible()
        const down = page.locator('[data-change-arrow="down"]')
        await expect(down).toHaveAttribute('aria-disabled', 'true')
        await focusByKeyboard(page, down)
        const face = await paintOf(down, { ring: '.change-face' })
        expectRing('disabled arrow', face, true)
        expect(face.opacity).toBe(1)
        // A text-pill cell: the group of taps, opened, then to its main cell.
        const group = timeline(page)
            .locator('[data-history-row]')
            .filter({
                has: page
                    .locator('[data-history-group-action]')
                    .filter({ hasText: /^\s*Added 3 notes/ }),
            })
        await focusByKeyboard(page, group)
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        const cell = page.locator('[data-history-part="main"]:focus')
        await expect(cell).toHaveCount(1)
        expectRing('cell', await paintOf(cell, { ring: '.timeline-entry-text' }))

        // The strip and the capsule, each focused by keyboard.
        const strip = [
            ['date', '[data-peek-details]', undefined, false],
            ['Back to Now', '[data-peek-back]', undefined, false],
            ['Restore', '[data-peek-restore]', undefined, false],
            ['Show Edits', '[data-show-edits]', undefined, true],
            ['arrow', '[data-change-arrow="up"]', '.change-face', true],
        ] as const
        for (const [name, selector, ring, outside] of strip) {
            const control = page.locator(selector)
            await focusByKeyboard(page, control)
            expectRing(name, await paintOf(control, ring ? { ring } : {}), outside)
        }
    })
}

test('with forced colours the current and the focused rows keep an edge, and Restore works', async ({
    page,
}) => {
    errorsFail(page)
    await page.emulateMedia({ forcedColors: 'active' })
    await load(page)
    await expect
        .poll(() => page.evaluate(() => matchMedia('(forced-colors: active)').matches))
        .toBe(true)
    await synthesise(page, 4)
    await openHistory(page)
    const live = await liveOf(page)
    // A pointer press makes Life 3 the current row, with no focus ring.
    await row(page, 'Life 3').locator('[data-history-group-action]').click()
    await expect(page.locator('[data-peek-bar]')).toBeVisible()
    const current = row(page, 'Life 3')
    await expect(current).toHaveAttribute('aria-selected', 'true')
    const expectEdge = async (row: Locator) => {
        const paint = await paintOf(row, { pseudo: '::before' })
        const border = await row.evaluate(
            (element) => getComputedStyle(element, '::before').borderStyle,
        )
        expect(paint.style !== 'none' || border !== 'none').toBe(true)
        expect(paint.color.a).toBeGreaterThan(0)
    }
    await expectEdge(current)
    // A key moves the focus to the next row: it keeps a drawn outline as well.
    await page.keyboard.press('ArrowDown')
    const focused = row(page, 'Life 2')
    await expect(focused).toBeFocused()
    await expectEdge(focused)
    expect(await focused.evaluate((element) => element.matches(':focus-visible'))).toBe(true)
    // Restore stays operable.
    await page.locator('[data-peek-restore]').click()
    await expect(page.locator('[data-peek-bar]')).toHaveCount(0)
    const restored = await liveOf(page)
    expect(restored.initialLife).not.toBe(live.initialLife)
})

// --- The chart's own chrome while peeking

test.describe('on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

    test('quick-scroll works while peeking and the status bar stays visible', async ({ page }) => {
        test.slow()
        errorsFail(page)
        await load(page)
        await synthesise(page, 4)
        // On a phone History is a sheet over the chart's lower half: peek a row in it.
        await openHistory(page, { focused: false })
        await row(page, 'Life 3').locator('[data-history-group-action]').click()
        await expect(page.locator('[data-peek-bar]')).toBeVisible()

        const view = () =>
            page.evaluate(() => {
                const { x, y, w, h, time } = window.editorTest.view
                return { x, y, w, h, time }
            })
        const bar = page.locator('[data-status-bar]')
        for (const size of [
            { width: 390, height: 844 },
            { width: 320, height: 568 },
        ]) {
            await page.setViewportSize(size)
            // A small screen shows History as the compact dialog, which View Chart closes while
            // the peek goes on; a larger one keeps the sheet over the chart's lower half.
            const dialog = page.locator('[data-history-presentation]')
            if (
                (await dialog.count()) &&
                (await dialog.getAttribute('data-history-presentation')) === 'compact'
            ) {
                await page.locator('[data-history-view-chart]').click()
                await expect(timeline(page)).toHaveCount(0)
            }
            await expect(page.locator('[data-peek-bar]')).toBeVisible()
            await expect
                .poll(() =>
                    bar.evaluate(
                        (element) =>
                            element.scrollHeight <= element.clientHeight &&
                            [...element.children].every(
                                (child) =>
                                    child.getBoundingClientRect().height <= element.clientHeight,
                            ),
                    ),
                )
                .toBe(true)
            // A real drag in the zone, at the pane's right edge, moves the view.
            await expect(page.locator('.editor-quick-scroll-zone')).toHaveCount(1)
            const pane = await view()
            const touch = await touchInput(page)
            const from = { x: pane.x + pane.w - 16, y: pane.y + pane.h * 0.3 }
            const before = pane.time
            await touch('touchStart', [[from.x, from.y]])
            for (let step = 1; step <= 6; step++)
                await touch('touchMove', [[from.x, from.y - (step * 60) / 6]])
            await touch('touchEnd', [])
            await expect.poll(async () => (await view()).time).not.toBe(before)
            // Still peeking: the drag did not end it.
            await expect(page.locator('[data-peek-bar]')).toBeVisible()
        }
    })
})
