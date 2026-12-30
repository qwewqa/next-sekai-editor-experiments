import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { charts, median, open, singleEdits } from './flushBudget'

for (const chart of charts) {
    test(`IndexedDB growth per ordinary edit on the ${chart.name}`, async ({
        page,
        browserName,
    }) => {
        test.skip(browserName !== 'chromium', 'Measured in Chromium')
        test.skip(chart.optional === true && !existsSync(chart.file), `${chart.file} is absent`)
        test.setTimeout(240_000)
        await open(page, chart.file, chart.optional === true)

        const singles = await singleEdits(page, 60)
        expect(singles.every((report) => report.entries === 1)).toBe(true)
        const errors = await page.evaluate(() => window.nseFlushTest!.errors.map(String))
        expect(errors).toEqual([])

        const growth = median(singles.map((report) => report.stats.growth))
        expect(growth).toBeGreaterThan(0)
        expect(growth).toBeLessThan(2048)
    })
}
