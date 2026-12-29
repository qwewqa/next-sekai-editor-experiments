import { expect, test, type Page } from '@playwright/test'
import { themes } from '../../src/themes'

// Chrome on Android can darken pages itself while the system is dark (auto dark mode), and the
// editor's themes opt out of it. Chromium's emulation of that mode stands in for the phone.

// The icon covers both the ink and the button face, clear of the antialiased edge.
const undoIcon = (page: Page) => page.locator('[data-editor-toolbar] button[title="Undo"] svg')

// The startup notice casts a shadow over Undo until it closes.
const buttonShot = (page: Page) =>
    undoIcon(page).screenshot({ style: '[data-notice-card] { visibility: hidden }' })

/** A light-scheme element's `Canvas` background is white unless the browser darkens it. */
const autoDarkActive = (page: Page) =>
    page.evaluate(() => {
        const probe = document.createElement('div')
        probe.style.cssText = 'display: none; color-scheme: light; background-color: Canvas'
        document.body.append(probe)
        const { backgroundColor } = getComputedStyle(probe)
        probe.remove()
        return backgroundColor !== 'rgb(255, 255, 255)'
    })

for (const theme of themes)
    test(`auto dark mode leaves the ${theme} theme as it is`, async ({ page }) => {
        // As in battery saver: the system is dark, whatever theme the editor shows.
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.addInitScript((value) => {
            localStorage.setItem('sonolus-next-sekai-editor.theme', JSON.stringify(value))
        }, theme)
        await page.goto('/')
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await expect(page.locator('[data-startup-gate]')).toBeHidden()
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        await expect(undoIcon(page)).toBeVisible()
        const before = await buttonShot(page)

        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Emulation.setAutoDarkModeOverride', { enabled: true })
        await expect.poll(() => autoDarkActive(page)).toBe(true)
        expect(await buttonShot(page)).toEqual(before)
    })
