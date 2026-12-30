import { expect, type Locator, type Page } from '@playwright/test'

export const disableAutoDetect = () =>
    localStorage.setItem('sonolus-next-sekai-editor.timingAutoDetect', 'false')

const loadedBgm = async (page: Page) => {
    const dialog = page.getByRole('dialog', { name: 'BGM', exact: true })
    await expect(dialog.locator('input[type="button"]')).toHaveValue(/^\d+:/)
    // A replacement keeps the old duration and Download BGM until the new file loads.
    await expect(dialog.getByRole('button', { name: 'Download BGM' })).toHaveCount(0)
    await expect(dialog).toHaveCount(1)
    return dialog
}

export const chooseBgmFile = async (page: Page, name: string, buffer: Buffer) => {
    await page.keyboard.press('m')
    const choosing = page.waitForEvent('filechooser')
    await page.getByRole('dialog').locator('input[type="button"]').click()
    await (await choosing).setFiles({ name, mimeType: 'audio/wav', buffer })
    return loadedBgm(page)
}

export const openBgmWithFile = async (page: Page, name: string, buffer: Buffer) => {
    await page.evaluate(
        async ({ name, base64 }) => {
            const bytes = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0))
            const { changeBgm } = await import('/src/editor/commands/bgm/index.ts')
            void changeBgm(new File([bytes], name, { type: 'audio/wav' }))
        },
        { name, base64: buffer.toString('base64') },
    )
    return loadedBgm(page)
}

export const confirmBgm = async (dialog: Locator) => {
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
    const timing = dialog.page().getByRole('dialog', { name: 'Timing Editor', exact: true })
    await timing.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(timing).toHaveCount(0)
}
