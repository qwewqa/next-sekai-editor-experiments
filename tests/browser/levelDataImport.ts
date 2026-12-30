import { expect, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

export const openWithFileInput = async (page: Page) => {
    await page.addInitScript(() => {
        Object.defineProperty(window, 'showOpenFilePicker', {
            configurable: true,
            value: undefined,
        })
    })
    await openEditor(page)
}

export const importLevelData = async (
    page: Page,
    name: string,
    buffer: Buffer,
    acknowledgeRevision = false,
) => {
    const opening = page.waitForEvent('filechooser')
    await page.keyboard.press('o')
    await (await opening).setFiles({ name, mimeType: 'application/json', buffer })
    // A Reopen button can follow the notice.
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: /^Opened level/ }),
    ).toBeVisible({
        timeout: 60_000,
    })
    // Level data from an older engine revision, such as coconut, opens with a warning.
    if (acknowledgeRevision)
        await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
}
