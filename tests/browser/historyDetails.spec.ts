import { expect, test, type Page } from '@playwright/test'
import type { NativeOperationInput } from '../../src/history/operations'
import { errorsFail, load, noErrors } from './historyJourney'
import { setLocale } from './localeFixture'

type Flags = { removed: boolean; damaged: boolean }
type Options = {
    flags?: Flags
    /** Flags of members by index, oldest first. */
    memberFlags?: Record<number, Flags>
    /** An undo or redo parent, whose members are crossed steps. */
    direction?: 'undo' | 'redo'
}

// The steps below use the same clock in every run.
const T0 = Date.UTC(2025, 9, 19, 5, 34, 56)
test.use({ timezoneId: 'UTC' })
const details = (page: Page) => page.locator('dialog[open]')

const openDetails = async (page: Page, inputs: NativeOperationInput[], options: Options = {}) => {
    await page.evaluate(
        async ({ inputs, options, T0 }) => {
            const { historySteps } = window.editorTest
            const [{ openOperationDetails }, { captureOperationRecipe }] = await Promise.all([
                import('/src/editor/history/operationDetails.ts'),
                import('/src/history/operationPresentation/index.ts'),
            ])
            const members = inputs.map((input, i) => ({
                description: {
                    kind: options.direction ?? 'edit',
                    step: historySteps.editStep(historySteps.nativeOperation(input, 'fixture')),
                } as const,
                time: T0 - (inputs.length - 1 - i) * 7000,
                id: `m${i}`,
            }))
            const memberFlags = new Map(
                Object.entries(options.memberFlags ?? {}).map(([index, flags]) => [
                    `m${index}`,
                    flags,
                ]),
            )
            void openOperationDetails(
                captureOperationRecipe(
                    members,
                    options.direction ? { direction: options.direction } : undefined,
                ),
                T0,
                undefined,
                undefined,
                { row: options.flags, members: memberFlags },
            )
        },
        { inputs, options, T0 },
    )
    await expect(details(page)).toBeVisible()
}

const add = (created: number): NativeOperationInput => ({ id: 'nse.note.add', data: { created } })
const laneStep = (before: number, after: number): NativeOperationInput => ({
    id: 'nse.property.set',
    data: {
        subject: 'note',
        changed: { note: 2 },
        assignments: [
            {
                field: 'left',
                before: { mode: 'uniform', value: before },
                after: { mode: 'uniform', value: after },
            },
        ],
    },
})
const paste: NativeOperationInput = {
    id: 'nse.object.paste',
    data: {
        placed: { note: 3, bpm: 1, timeScale: 2 },
        displaced: { bpm: 1, timeScale: 1 },
        variant: 'composed',
        flipped: true,
        at: 'position',
    },
}
const root = (page: Page) => details(page).locator('[data-operation-details]').first()
test.beforeEach(async ({ page }) => {
    errorsFail(page)
    await load(page)
})
test.afterEach(({ page }) => noErrors(page))

test('Tab moves from the step description to Close when a step has no details', async ({
    page,
}) => {
    await openDetails(page, [add(5)])
    await expect(root(page).locator('[data-operation-description]')).toHaveText('Added 5 notes')
    await expect(root(page).locator('[data-operation-time]')).toContainText('5:34:56 AM')
    await expect(root(page).locator('[data-operation-record], h3, dl, ul')).toHaveCount(0)
    await expect(root(page)).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(details(page).getByRole('button', { name: 'Close' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(details(page)).toHaveCount(0)
})

test('a paste lists what it added and replaced, the layout, the location and the flip', async ({
    page,
}) => {
    await openDetails(page, [paste])
    const body = root(page)
    await expect(body.locator('[data-operation-description]')).toHaveText('Pasted 6 objects')
    const field = (name: string) => body.locator(`[data-operation-field="${name}"] dd`)
    await expect(field('placed').getByRole('listitem')).toHaveText([
        '3 notes',
        '1 BPM change',
        '2 time scales',
    ])
    await expect(field('displaced').getByRole('listitem')).toHaveText([
        '1 BPM change',
        '1 time scale',
    ])
    await expect(field('layout')).toHaveText('Composed')
    await expect(field('at')).toHaveText('Chosen Position')
    await expect(body.locator('[data-operation-fact]')).toHaveText('Pasted flipped')
})

test('steps open newest first and announce values in before and after order', async ({ page }) => {
    await openDetails(page, [laneStep(0, 1), laneStep(1, 2), laneStep(2, 3)])
    const steps = details(page).locator('[data-operation-children]')
    await expect(steps.locator('h3')).toHaveText('3 steps')
    await expect(steps.locator('summary span.flex-1')).toHaveText([
        'Set Lane to 3 on 2 notes',
        'Set Lane to 2 on 2 notes',
        'Set Lane to 1 on 2 notes',
    ])
    await expect(steps.locator('summary > span:last-child')).toHaveText([
        '5:34:56 AM',
        '5:34:49 AM',
        '5:34:42 AM',
    ])
    await steps.locator('summary').first().click()
    const nested = steps.locator('[data-operation-details]')
    await expect(nested).toHaveCount(1)
    await expect(nested.locator('[data-operation-description], [data-operation-time]')).toHaveCount(
        0,
    )
    await expect(nested.locator('dd')).toHaveText('Before 2 After 3')
})

test('steps without a record stay out of the tab order and show individual warnings', async ({
    page,
}) => {
    await openDetails(page, [add(2), add(2), add(2)], {
        memberFlags: { 0: { removed: true, damaged: false } },
    })
    const steps = details(page).locator('[data-operation-children]')
    await expect(steps.locator('h3')).toHaveText('3 steps')
    await expect(steps.locator('summary, details')).toHaveCount(0)
    await expect(steps.locator('[data-operation-step]')).toHaveCount(3)
    // Plain rows are not in the tab order.
    await expect(steps.locator('[data-operation-step][tabindex="-1"]')).toHaveCount(3)
    const labels = details(page).locator('[data-operation-step] > span.flex-1')
    await expect(labels).toHaveText(['Added 2 notes', 'Added 2 notes', 'Added 2 notes · not kept'])
})

test('Step Details shows a warning once unless a step differs from its group', async ({ page }) => {
    const removed = { removed: true, damaged: false }
    const damaged = { removed: false, damaged: true }
    await openDetails(page, [add(5)], { flags: damaged })
    await expect(root(page).locator('[data-operation-time]')).toContainText('damaged')
    await page.keyboard.press('Escape')
    await expect(details(page)).toHaveCount(0)
    await openDetails(page, [add(2), add(2), add(2)], {
        flags: removed,
        memberFlags: { 0: removed, 1: damaged, 2: removed },
    })
    await expect(root(page).locator('[data-operation-time]')).toContainText('not kept')
    const labels = details(page).locator('[data-operation-step] > span.flex-1')
    await expect(labels).toHaveText(['Added 2 notes', 'Added 2 notes · damaged', 'Added 2 notes'])
})

test('Undo lists the steps without repeating the count', async ({ page }) => {
    await openDetails(page, [add(2), add(3)], { direction: 'undo' })
    await expect(root(page).locator('[data-operation-description]')).toHaveText('Undid 2 steps')
    const steps = details(page).locator('[data-operation-children]')
    await expect(steps.locator('[data-operation-step]')).toHaveCount(2)
    await expect(steps.locator('h3, [data-operation-count]')).toHaveCount(0)
})

test('Tab moves from Close through step summaries to Show More', async ({ page }) => {
    await openDetails(
        page,
        Array.from({ length: 22 }, (_, i) => laneStep(i, i + 1)),
    )
    await expect(root(page)).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(details(page).getByRole('button', { name: 'Close' })).toBeFocused()
    const summaries = details(page).locator('summary')
    await page.keyboard.press('Tab')
    await expect(summaries.first()).toBeFocused()
    await summaries.last().focus()
    await page.keyboard.press('Tab')
    await expect(
        details(page).getByRole('button', { name: 'Show More', exact: true }),
    ).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(details(page)).toHaveCount(0)
})

const expectNoOverflow = async (page: Page) => {
    const clipped = await details(page).evaluate((dialog) =>
        [...dialog.querySelectorAll('p, dt, dd, li')]
            .filter(
                (element) =>
                    element.scrollWidth > element.clientWidth + 1 ||
                    element.getBoundingClientRect().right >
                        dialog.getBoundingClientRect().right + 1,
            )
            .map((element) => element.textContent),
    )
    expect(clipped).toEqual([])
}

test('a very long name wraps whole in the title and the card does not overflow', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 700 })
    const long = 'A very long name that keeps going and going '.repeat(8).slice(0, 255) + 'x'
    await openDetails(page, [
        {
            id: 'nse.owner.rename',
            data: {
                target: { kind: 'group', id: 3, name: { text: long } },
                before: { text: long },
                after: { text: 'Short' },
            },
        },
    ])
    const title = root(page).locator('[data-operation-description]')
    await expect(title).toContainText(long.slice(0, 40))
    await expectNoOverflow(page)
})

test('long labels and values fit on a phone with larger text', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => (document.documentElement.style.fontSize = '20px'))
    await setLocale(page, 'fr')
    await openDetails(page, [paste])
    await expectNoOverflow(page)
})
