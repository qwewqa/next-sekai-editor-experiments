import { expect, test, type Page } from '@playwright/test'
import { flush, holdWorker, load, newestSeq, openHistory, row, timeline } from './historyJourney'

const DAYS = 3
const SHORT_DAY = 3
// Only the gap and navigation cases need more than a page (100 entries) per day.
const LONG_DAY = 150

/** The days, oldest first: ten, nine and eight days ago, from 10 AM. */
const dayStart = (d: number) => {
    const date = new Date()
    date.setDate(date.getDate() - 10 + d)
    date.setHours(10, 0, 0, 0)
    return date.getTime()
}
const dayName = (d: number) =>
    new Date(dayStart(d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

const dialog = (page: Page) => page.locator('[data-history-surface="dialog"]')
const goTo = (page: Page) => page.locator('[data-history-goto]')
const items = (page: Page) => goTo(page).locator('[data-goto-item]')
const selected = (page: Page) => timeline(page).locator('[role="row"][aria-selected="true"]')

/** Pushes `count` steps made now, which the flusher has not stored yet. */
const pushSteps = (page: Page, count: number, tag = 'Fresh') =>
    page.evaluate(
        ({ count, tag }) => {
            const { history } = window.editorTest
            for (let i = 1; i <= count; i++) {
                const life = history.state.value.initialLife
                history.pushState(
                    window.editorTest.historySteps.futureInitialLife(life, life + 1, `${tag} ${i}`),
                    { ...history.state.value, initialLife: life + 1 },
                )
            }
        },
        { count, tag },
    )

const openDialog = async (page: Page, perDay = SHORT_DAY) => {
    await load(page, { chart: 'interaction' })
    for (let day = 1; day <= DAYS; day++) await pushSteps(page, perDay, `Day ${day} edit`)
    await flush(page)
    // Initialize and each day's edits a minute apart, on their days.
    await page.evaluate(
        async ({ starts, perDay }) => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('nse-local-data')
                request.onsuccess = () => resolve(request.result)
                request.onerror = () => reject(request.error)
            })
            const tx = db.transaction('entries', 'readwrite')
            const store = tx.objectStore('entries')
            const rows = await new Promise<{ seq: number; time: number }[]>((resolve) => {
                const request = store.getAll()
                request.onsuccess = () => resolve(request.result as never)
            })
            rows.sort((a, b) => a.seq - b.seq)
            for (const [i, row] of rows.entries()) {
                const d = Math.min(starts.length - 1, Math.floor(Math.max(0, i - 1) / perDay))
                row.time = starts[d]! + (i - d * perDay) * 60_000
                store.put(row)
            }
            await new Promise((resolve) => (tx.oncomplete = resolve))
            db.close()
        },
        { starts: [0, 1, 2].map(dayStart), perDay },
    )
    await openHistory(page)
}

const openGoTo = async (page: Page) => {
    await dialog(page).locator('[data-history-goto-button]').click()
    await expect(items(page)).toHaveCount(DAYS + 1)
}

test('Go To picks the latest step of a day and loads newer pages without a jump', async ({
    page,
}) => {
    await openDialog(page, LONG_DAY)
    await openGoTo(page)
    await expect(items(page).first()).toHaveAttribute('aria-current', 'location')
    // Days of one session are one row each, newest first; the first day also has Initialize.
    await expect(items(page).nth(1)).toContainText(dayName(2))
    await expect(items(page).nth(1)).toContainText(`${LONG_DAY} steps`)
    await expect(items(page).nth(3)).toContainText(dayName(0))
    await expect(items(page).nth(3)).toContainText(`${LONG_DAY + 1} steps`)
    if (process.env.NSE_SHOTS)
        await page.screenshot({ path: 'test-results/history-shots/spec-goto.png' })

    await items(page).nth(3).click()
    await expect(goTo(page)).toHaveCount(0)
    await expect(selected(page)).toContainText(`Day 1 edit ${LONG_DAY}`)
    await expect(page.locator('[data-peek-bar]')).toContainText(dayName(0))
    await expect(selected(page)).toBeFocused()
    // Go To now has its check on that day.
    await openGoTo(page)
    await expect(items(page).nth(3)).toHaveAttribute('aria-current', 'location')
    await expect(goTo(page).locator('[data-goto-check]')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(goTo(page)).toHaveCount(0)

    // The window contains the first hundred edits of day two above the selected entry.
    // Scroll to the gap twice. The first load must leave the reader on the same row.
    const list = timeline(page)
    const gap = list.locator('[data-history-gap]')
    const anchor = row(page, 'Day 2 edit 100')
    const top = () => anchor.evaluate((element) => element.getBoundingClientRect().top)
    for (const remaining of [200, 100]) {
        await test.step(`${remaining} newer steps`, async () => {
            const hold = await holdWorker(page, 'readTimeline')
            let before: number | undefined
            try {
                await list.evaluate((element) => (element.scrollTop = 0))
                await hold.reached()
                await expect(gap).toContainText(`${remaining} newer steps`)
                if (remaining === 200) before = await top()
            } finally {
                await hold.release()
            }
            if (before !== undefined) {
                await expect(gap).not.toBeInViewport()
                await expect.poll(top).toBeCloseTo(before, 0)
            } else {
                await expect(gap).toHaveCount(0)
                await list.evaluate((element) => (element.scrollTop = 0))
                await expect(row(page, `Day 3 edit ${LONG_DAY}`)).toBeInViewport()
            }
        })
    }
})

test('an open Go To keeps Ctrl+S from the browser, and lets Ctrl+R and Ctrl+F through', async ({
    page,
}) => {
    await openDialog(page)
    await openGoTo(page)
    await page.evaluate(() => {
        addEventListener(
            'keydown',
            (event) => {
                ;(window as unknown as { lastKey: KeyboardEvent }).lastKey = event
            },
            true,
        )
    })
    for (const [key, prevented] of [
        ['Control+s', true],
        ['Control+r', false],
        ['Control+f', false],
    ] as const) {
        await page.keyboard.press(key)
        expect(
            await page.evaluate(
                () => (window as unknown as { lastKey: KeyboardEvent }).lastKey.defaultPrevented,
            ),
            key,
        ).toBe(prevented)
        await expect(goTo(page)).toBeVisible()
    }
})

test('keys: Up crosses the gap, End reads the oldest entry, Home goes back to Now', async ({
    page,
}) => {
    await openDialog(page, LONG_DAY)
    await openGoTo(page)
    // Tab from the Show switch goes to the list; Enter picks there.
    await page.keyboard.press('Tab')
    await expect(goTo(page).locator('[data-goto-list]')).toBeFocused()
    await page.keyboard.press('End')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(selected(page)).toContainText(`Day 2 edit ${LONG_DAY}`)
    // Up from the top of the window: the next newer entry, read across the gap.
    await selected(page).focus()
    for (let i = 0; i < 101; i++) await page.keyboard.press('ArrowUp')
    await expect(selected(page)).toContainText('Day 3 edit 101')

    await page.keyboard.press('End')
    await expect(selected(page)).toContainText('Imported a level')
    await page.keyboard.press('Home')
    await expect(timeline(page).locator('[data-history-gap]')).toHaveCount(0)
    await expect(selected(page)).toContainText('Now')
    await expect(page.locator('[data-peek-bar]')).toHaveCount(0)
})

test('a step not stored yet counts in Go To, and its count follows the list as it changes', async ({
    page,
}) => {
    await openDialog(page)
    await openGoTo(page)
    // No read of the Timeline lands until the end: only the entries the list holds can count.
    const hold = await holdWorker(page, 'readTimeline')
    try {
        await pushSteps(page, 1)
        await expect(items(page)).toHaveCount(DAYS + 2)
        await expect(items(page).nth(1)).toContainText('Today')
        await expect(items(page).nth(1)).toContainText('1 step')
        await pushSteps(page, 1, 'Later')
        await expect(items(page).nth(1)).toContainText('2 steps')
        // Stored now, and still not read back: the count stays.
        await flush(page)
        await hold.reached()
        await expect(items(page).nth(1)).toContainText('2 steps')
        await expect(items(page)).toHaveCount(DAYS + 2)
    } finally {
        await hold.release()
    }
    // The list carries pending entries until a read returns them. Wait for the stored row
    // before checking that the same counts survived that read.
    await expect
        .poll(() =>
            page.evaluate(async () => {
                const { entries } = await import('/src/editor/history/source.ts')
                const newest = entries.value[0]
                return newest?.pending ? undefined : newest?.seq
            }),
        )
        .toBe(await newestSeq(page))
    await expect(items(page).nth(1)).toContainText('2 steps')
    await expect(items(page).nth(2)).toContainText(`${SHORT_DAY} steps`)
    await expect(items(page)).toHaveCount(DAYS + 2)
})

test('a day with a step not stored yet can be picked', async ({ page }) => {
    await openDialog(page)
    await openGoTo(page)
    await page.evaluate(() => {
        window.nseFlushTest!.stall = true
    })
    try {
        await pushSteps(page, 1)
        await expect(items(page).nth(1)).toContainText('Today')
        await items(page).nth(1).click()
        await expect(goTo(page)).toHaveCount(0)
        await expect(selected(page)).toContainText('Fresh 1')
    } finally {
        await page.evaluate(() => {
            window.nseFlushTest!.stall = false
        })
    }
})

// The config gives every context a zone, which a second override cannot replace: this context has
// none. Its page starts in UTC, set before the app loads, and the test changes the zone from the same
// session.
const zones = new WeakMap<Page, (zone: string) => Promise<unknown>>()
const unzoned = test.extend({
    context: async ({ browser }, use) => {
        const context = await browser.newContext({ timezoneId: undefined })
        await use(context)
        await context.close()
    },
    page: async ({ context }, use) => {
        const page = await context.newPage()
        const session = await context.newCDPSession(page)
        const set = (timezoneId: string) =>
            session.send('Emulation.setTimezoneOverride', { timezoneId })
        await set('UTC')
        zones.set(page, set)
        await use(page)
    },
})

unzoned(
    'Go To keeps its list while it reads again, and shows the skeleton only on a zone change',
    async ({ page }) => {
        await openDialog(page)
        await openGoTo(page)
        const hold = await holdWorker(page, 'readTimelineIndex')
        try {
            await pushSteps(page, 1)
            await flush(page)
            // The Timeline reads the stored step back, and Go To reads its index again.
            await hold.reached()
            await expect(items(page)).toHaveCount(DAYS + 2)
            await expect(items(page).nth(1)).toContainText('1 step')
            await expect(goTo(page).locator('[data-goto-loading]')).toHaveCount(0)
        } finally {
            await hold.release()
        }
        await expect(items(page).nth(1)).toContainText('1 step')

        // A zone change drops the list until the days are read for the new zone.
        const hold2 = await holdWorker(page, 'readTimelineIndex')
        try {
            await zones.get(page)!('Pacific/Kiritimati')
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
            await hold2.reached()
            await expect(goTo(page).locator('[data-goto-loading]').first()).toBeVisible()
        } finally {
            await hold2.release()
        }
        await expect(goTo(page).locator('[data-goto-loading]')).toHaveCount(0)
        await expect(items(page).first()).toContainText('Now')
    },
)

test('Go To lists its days while a session on the path is importing', async ({ page }) => {
    await openDialog(page)
    await page.evaluate(async () => {
        const start = await import('/src/local/start.ts')
        const worker = start.storageWorker as unknown as {
            call: (name: string, ...args: unknown[]) => Promise<unknown>
        }
        const call = worker.call.bind(worker)
        worker.call = async (name, ...args) => {
            const result = await call(name, ...args)
            return name === 'readTimelineIndex'
                ? { ...(result as object), importing: true }
                : result
        }
    })
    await openGoTo(page)
    await expect(items(page).nth(1)).toContainText(`${SHORT_DAY} steps`)
})
