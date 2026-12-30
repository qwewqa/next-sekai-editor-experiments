import { expect, test } from '@playwright/test'
import { disableAutoDetect } from './bgmFixture'
import { expectNoPageErrors } from './editorFixture'
import { locales, messagesFor, setLocale } from './localeFixture'
import { devTest } from './server'
import { openTimingEditor, openTimingWithSong, timeToCanvasPt } from './timingFixture'

devTest(
    'inspecting model outputs leaves a blank draft unchanged, even after a retry',
    async ({ page }) => {
        devTest.setTimeout(90_000)
        await page.addInitScript(disableAutoDetect)
        await page.addInitScript(() => localStorage.setItem('nse.test.tempoBackend', 'wasm'))
        const dialog = await openTimingWithSong(page, { blank: true })
        const more = dialog.locator('[data-timing-more]')
        const toggle = dialog.getByRole('menuitemcheckbox', { name: 'Show Model Outputs' })
        const panel = dialog.locator('[data-timing-model]')
        const readout = panel.locator('[data-timing-model-readout]')
        const bpm = dialog.locator('[data-timing-bpm-input]')
        const timeline = dialog.locator('[data-timing-timeline]')
        await expect(panel).toHaveCount(0)
        await page.route('**/tempo-detect/**', (route) => route.abort())
        await more.click()
        await expect(toggle).not.toBeChecked()
        await toggle.click()
        await expect(dialog.locator('[data-timing-detect-error]')).toBeVisible()
        await page.unroute('**/tempo-detect/**')
        let analyses = 0
        page.on('worker', (worker) => {
            if (worker.url().includes('detect.worker')) analyses++
        })
        await dialog.locator('[data-timing-try-again]').click()
        await expect(panel).toBeVisible({ timeout: 45_000 })
        await expect(bpm).toHaveValue('60')
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
        await expect(dialog.locator('[data-timing-undo]')).toBeDisabled()
        await expect(dialog.locator('[data-timing-suggestion-row]')).toHaveCount(0)

        const point = await timeToCanvasPt(timeline, 2)
        await page.mouse.move(point.x, point.y + point.height * 0.6)
        await expect(readout).toContainText(/00:02\.000.*Beat .*%.*Downbeat .*%.*Tempo .*%.*BPM/)
        const map = await panel.locator('canvas').last().boundingBox()
        if (!map) throw new Error('Missing tempo heatmap')
        await page.mouse.move(point.x, map.y + map.height / 48)
        await expect(readout).toContainText('252.3 BPM')
        await page.mouse.click(point.x, map.y + (47 * map.height) / 48)
        await expect(readout).toContainText('129.9 BPM')
        await page.mouse.move(point.x + 40, map.y + map.height / 2)
        await page.mouse.down()
        await page.mouse.move(point.x + 80, map.y + map.height / 2, { steps: 5 })
        await page.mouse.up()
        await page.mouse.move(0, 0)
        await expect(readout).toContainText('00:02.000')
        await more.click()
        await expect(toggle).toBeChecked()
        await toggle.click()
        await expect(panel).toHaveCount(0)
        await dialog.locator('[data-timing-detect]').click()
        await expect(bpm).not.toHaveValue('60')
        await more.click()
        await toggle.click()
        await expect(panel).toBeVisible()
        expect(analyses).toBe(1)
        await expectNoPageErrors(page)
    },
)

const touchTest = test.extend({ hasTouch: true })
touchTest(
    'model outputs follow taps and keyboard seeks and start hidden on reopening',
    async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 568 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })
        const panel = page.locator('[data-timing-model]')
        await expect(dialog.locator('[data-timing-detect]')).toBeEnabled()
        await expect(panel).toHaveCount(0)
        await dialog.locator('[data-timing-more]').press('Enter')
        await dialog.getByRole('menuitemcheckbox', { name: 'Show Model Outputs' }).press('Enter')
        const point = await timeToCanvasPt(dialog.locator('[data-timing-timeline]'), 4)
        const box = await panel.locator('canvas').last().boundingBox()
        if (!box) throw new Error('Missing tempo heatmap')
        await page.touchscreen.tap(Math.round(point.x), box.y + box.height / 2)
        await expect(panel).toContainText('00:04.000')
        // A touch drag can end without a pointerleave. The readout must follow the playhead.
        const map = panel.locator('canvas').last()
        const touch = { pointerType: 'touch', pointerId: 9, isPrimary: true, clientY: box.y + 3 }
        await map.dispatchEvent('pointerdown', { ...touch, clientX: point.x })
        await map.dispatchEvent('pointermove', { ...touch, clientX: point.x - 10 })
        await map.dispatchEvent('pointerup', { ...touch, clientX: point.x - 10 })
        await expect(panel).toContainText('00:04.000')
        await page.keyboard.press('k')
        await expect(panel).toContainText('00:04.500')

        for (const locale of locales) {
            await setLocale(page, locale)
            await expect(panel).toContainText(messagesFor(locale).commands.timing.modelDownbeat)
            expect(
                await panel.evaluate((el) => el.scrollWidth - el.clientWidth),
                locale,
            ).toBeLessThanOrEqual(1)
        }
        await setLocale(page, 'en')
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(dialog).toHaveCount(0)
        const reopened = await openTimingEditor(page)
        await expect(reopened.locator('[data-timing-timeline]')).toBeVisible()
        await expect(panel).toHaveCount(0)
        await expectNoPageErrors(page)
    },
)
