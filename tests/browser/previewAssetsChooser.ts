import { expect, type Page } from '@playwright/test'
import { installCanvasCounters, installEditorFixture } from './editorFixture'
import type { Type } from './previewAssetsPackages'
import { resource } from './previewResourceFixture'

const KEY = 'sonolus-next-sekai-editor.'
export const dialog = (page: Page) => page.locator('dialog[open]')
export const chooser = (page: Page) => dialog(page).locator('[data-asset-chooser]')
export const useButton = (page: Page) => chooser(page).locator('[data-chooser-use]')
export const cancelButton = (page: Page) => chooser(page).locator('[data-chooser-cancel]')
export const chooserItems = (page: Page) => chooser(page).locator('[data-chooser-item]')
export const chooserProgress = (page: Page) => chooser(page).locator('[data-chooser-progress]')
export const fallbackLine = (page: Page, type: Type) =>
    page.locator(`[data-asset-fallback="${type}"]`)

export const start = async (page: Page, seed: Record<string, unknown> = {}) => {
    await page.route('**/resource/skin.scp*', (route) => route.fulfill({ body: resource('skins') }))
    await page.route('**/resource/particle.scp*', (route) =>
        route.fulfill({ body: resource('particles') }),
    )
    await page.addInitScript(installCanvasCounters)
    await page.addInitScript(
        ([prefix, seed]) => {
            if (sessionStorage.getItem('seeded')) return
            sessionStorage.setItem('seeded', '1')
            for (const [key, value] of Object.entries(seed as Record<string, unknown>))
                localStorage.setItem(prefix + key, JSON.stringify(value))
        },
        [KEY, seed] as const,
    )
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => {
        window.editorTest.settings.showPreview = true
        window.editorTest.settings.previewControls = 'collapsed'
    })
}

export const open = async (page: Page, tab?: Type | 'stored') => {
    await page.evaluate(async (tab) => {
        const { showPreviewAssets } = await import('/src/editor/commands/previewAssets/modal.ts')
        await showPreviewAssets(tab)
        await window.editorTest.nextTick()
    }, tab)
    await expect(dialog(page)).toHaveAccessibleName('Preview Assets')
    await expect(
        dialog(page)
            .locator('[data-asset-sources], [data-stored-list], [data-stored-empty]')
            .first(),
    ).toBeVisible()
}

export const tabOf = (page: Page, type: Type | 'stored') =>
    dialog(page).locator(`[data-preview-assets-tab="${type}"]`)

export const choose = async (page: Page) => {
    await dialog(page).locator('[data-asset-choose]').click()
    await expect(chooser(page)).toBeVisible()
}

type Choice = { source: string; title?: string; name?: string; origin?: string; key?: string }
export const choices = (page: Page): Promise<Record<Type, Choice>> =>
    page.evaluate(() => window.editorTest.settings.previewAssets)

export const slot = (page: Page, type: Type) =>
    page.evaluate(async (type) => {
        const { assetSession } = await import('/src/preview/assets/index.ts')
        const { state, status, value } = assetSession.slots[type].value
        return { state, status, title: value?.title }
    }, type)

export const stored = (page: Page) =>
    page.evaluate(async () => {
        const { workerStore } = await import('/src/preview/assets/files/store.ts')
        return await workerStore.list()
    })
