import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import type english from '../../src/i18n/en/index.json'
import { languageTag } from '../../src/i18n/plural'

export const locales = ['en', 'fr', 'ja', 'ko', 'tr', 'zhs', 'zht'] as const

export const messagesFor = (locale: string) =>
    JSON.parse(
        readFileSync(new URL(`../../src/i18n/${locale}/index.json`, import.meta.url), 'utf8'),
    ) as typeof english

export const setLocale = async (page: Page, locale: string) => {
    await page.evaluate(async (locale) => {
        const { settings, nextTick } = window.editorTest
        settings.locale = locale
        await nextTick()
    }, locale)
    await expect(page.locator('html')).toHaveAttribute('lang', languageTag(locale))
}
