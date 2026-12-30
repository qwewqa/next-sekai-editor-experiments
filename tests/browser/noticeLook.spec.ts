import { expect, test, type Page } from '@playwright/test'
import { installCanvasCounters, installEditorFixture, waitForStartup } from './editorFixture'

type Severity = 'info' | 'warning' | 'error'

const boot = async (page: Page) => {
    await page.addInitScript(installCanvasCounters)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await waitForStartup(page)
    await page.evaluate(installEditorFixture)
}

const card = (page: Page) => page.locator('[data-notice-card]')
const glyphs = (page: Page) => card(page).locator('svg[data-severity]')

/** Raises one card as a producer does, and holds its timer for the checks. */
const raise = (
    page: Page,
    options: { message: string; action?: string; card?: boolean; severity?: Severity },
) =>
    page.evaluate(async ({ message, action, card, severity }) => {
        const n = await import('/src/editor/notification.ts')
        n.dismissNoticeCard()
        n.notify(() => message, {
            action: action ? { label: () => action, run: () => undefined } : undefined,
            card,
            severity,
        })
        n.holdNotice('hidden', true)
    }, options)

/** The card has come in: its enter transition is over, so its boxes are where they stay. */
const settled = async (page: Page) => {
    await expect(card(page)).toBeVisible()
    await expect
        .poll(() =>
            card(page).evaluate((root) => {
                const style = getComputedStyle(root)
                return [style.transform, style.opacity]
            }),
        )
        .toEqual(['none', '1'])
}

const textOf = (page: Page) =>
    card(page)
        .locator('p')
        .evaluate((p) => {
            const range = document.createRange()
            range.selectNodeContents(p)
            const rects = [...range.getClientRects()].filter((rect) => rect.width > 0)
            return {
                bottom: Math.max(...rects.map((rect) => rect.bottom)),
                lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
            }
        })

test('a warning icon adds no text to the live region', async ({ page }) => {
    await boot(page)
    await raise(page, {
        message: 'This version is older than your data.',
        card: true,
        severity: 'warning',
    })
    await expect(glyphs(page)).toHaveAttribute('data-severity', 'warning')
    await expect(glyphs(page)).toHaveAttribute('aria-hidden', 'true')
    await expect(page.getByRole('status')).toHaveText('This version is older than your data.')
})

test('a warning toast has no icon', async ({ page }) => {
    await boot(page)
    await raise(page, { message: 'Quick feedback only.', severity: 'warning' })
    await expect(page.locator('.notification', { hasText: 'Quick feedback only.' })).toBeVisible()
    await expect(card(page)).toHaveCount(0)
    await expect(page.locator('svg[data-severity]')).toHaveCount(0)
})

test('an error icon stays visible over a blocking dialog', async ({ page }) => {
    await boot(page)
    await page.evaluate(async () => {
        const { showChoice } = await import('/src/modals/choice.ts')
        void showChoice({
            title: () => 'Blocking',
            choices: [{ value: 'go', label: () => 'Go', default: true }],
        })
    })
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await raise(page, { message: 'Over the dialog.', card: true, severity: 'error' })
    const over = dialog.locator('[data-notice-card]')
    await expect(over).toBeVisible()
    await expect(over.locator('svg[data-severity="error"]')).toBeVisible()
})

test('a failed save shows an error icon', async ({ page }) => {
    await boot(page)
    await page.evaluate(async () => {
        const { defaultSaveUi } = await import('/src/editor/save/dialogs.ts')
        defaultSaveUi.error(() => '“coconut.nxsp” could not be downloaded.')
    })
    await expect(card(page)).toContainText('“coconut.nxsp” could not be downloaded.')
    await expect(glyphs(page)).toHaveAttribute('data-severity', 'error')
})

test.describe('the start-up card', () => {
    /** The load notices of real events, as the loader adds them. */
    const raiseLoad = (page: Page, events: unknown[]) =>
        page.evaluate(async (events) => {
            const n = await import('/src/editor/notification.ts')
            const L = await import('/src/editor/loadNotices.ts')
            for (const event of events) {
                const line = L.lineOf(event as never)
                n.addLoadNotice(line.message, line.action, line.order, line.severity)
            }
            n.holdNotice('hidden', true)
        }, events)

    const name = (text: string) => ({ name: { kind: 'name' as const, text }, at: Date.now() })
    const continued = { kind: 'continued', name: name('Coconut'), from: Date.now() }
    const rows = (page: Page) => card(page).locator('> div:not(.sticky)')

    test('only startup notices with a severity show an icon', async ({ page }) => {
        await boot(page)
        await raiseLoad(page, [
            continued,
            { kind: 'storageCleared' },
            { kind: 'bgmNotLoaded' },
            { kind: 'journalsFull' },
        ])
        await expect(card(page)).toContainText('Work from earlier visits is missing')
        const all = rows(page)
        await expect(all).toHaveCount(4)
        const severities = await all.evaluateAll((elements) =>
            elements.map(
                (row) =>
                    row.querySelector('svg[data-severity]')?.getAttribute('data-severity') ?? null,
            ),
        )
        expect(severities).toEqual([null, 'warning', 'warning', 'info'])
        // The heading has no glyph.
        await expect(card(page).locator('.sticky svg[data-severity]')).toHaveCount(0)
    })
})

test.describe('one line, or stacked', () => {
    const long = 'Opened coconut.nxsp. You have unsaved changes to it from Oct 14.'

    test("an action shares the message's line when both fit, and sits under it when not", async ({
        page,
    }) => {
        await boot(page)
        // Fits on a desktop pane: one line, the action on it.
        await raise(page, { message: 'Nothing to undo', action: 'Open History' })
        await settled(page)
        const short = await textOf(page)
        const inline = (await card(page).locator('[data-notice-action]').boundingBox())!
        expect(short.lines).toBe(1)
        expect(inline.y).toBeLessThan(short.bottom)
        await expect(glyphs(page)).toHaveCount(0)
        // A message with no room beside the action: one line of text, the action under it.
        await raise(page, { message: long, action: 'Restore Session', severity: 'info' })
        await settled(page)
        const message = await textOf(page)
        const action = (await card(page).locator('[data-notice-action]').boundingBox())!
        const close = (await card(page).locator('[data-notice-close]').boundingBox())!
        expect(message.lines).toBe(1)
        expect(action.y).toBeGreaterThanOrEqual(message.bottom)
        expect(Math.abs(action.y - close.y)).toBeLessThan(1)
    })

    test.describe('on a phone', () => {
        test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

        test('a short message and its action stay on one line, a long one stacks', async ({
            page,
        }) => {
            await boot(page)
            await raise(page, { message: 'Nothing to undo', action: 'Open History' })
            await settled(page)
            const short = await textOf(page)
            expect(short.lines).toBe(1)
            const inline = (await card(page).locator('[data-notice-action]').boundingBox())!
            expect(inline.y).toBeLessThan(short.bottom)
            await raise(page, { message: long, action: 'Restore Session', severity: 'info' })
            await settled(page)
            const message = await textOf(page)
            const action = (await card(page).locator('[data-notice-action]').boundingBox())!
            expect(message.lines).toBeGreaterThan(1)
            expect(action.y).toBeGreaterThanOrEqual(message.bottom)
            // Inside the 8 px margins.
            const box = (await card(page).boundingBox())!
            expect(box.x).toBeGreaterThanOrEqual(8)
            expect(box.x + box.width).toBeLessThanOrEqual(382)
        })
    })
})
