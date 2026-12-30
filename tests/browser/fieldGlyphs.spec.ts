import { expect, test, type Page } from '@playwright/test'
import { openEditor } from './editorFixture'

const runtimeErrors = new WeakMap<Page, string[]>()

test.beforeEach(({ page }) => {
    const errors: string[] = []
    runtimeErrors.set(page, errors)
    page.on('pageerror', (error) => errors.push(error.message))
})

test.afterEach(({ page }) => {
    expect(runtimeErrors.get(page)).toEqual([])
})

const panel = (page: Page) => page.locator('#workspace-panel-properties')
const field = (page: Page, label: string) =>
    panel(page)
        .locator('.form-field')
        .filter({ has: page.locator('.form-field-text').getByText(label, { exact: true }) })
const lead = (page: Page, label: string) => field(page, label).locator('.form-field-select-lead')
const selectPadding = (page: Page, label: string) =>
    field(page, label)
        .locator('select')
        .evaluate((select) => getComputedStyle(select).paddingLeft)

const open = async (page: Page, settings: Record<string, unknown> = {}) => {
    await openEditor(page)
    await page.evaluate((settings) => {
        const { history, fixtures } = window.editorTest
        const chart = structuredClone(fixtures.interaction)
        const [a, b, c, d] = chart.slides.map((slide) => slide[0]!)
        Object.assign(a!, {
            noteStyle: 'purple',
            flickDirection: 'upLeft',
            connectorStyle: 'red',
            noteType: 'trace',
            sfx: 'criticalTap',
        })
        Object.assign(b!, {
            noteStyle: 'red',
            flickDirection: 'none',
            connectorStyle: 'black',
            sfx: 'none',
        })
        Object.assign(c!, { noteStyle: 'default', flickDirection: 'downRight' })
        // Values no option names, far off screen so only the panel shows them.
        Object.assign(d!, { beat: 1000, noteStyle: 'pink', flickDirection: 'sideways' })
        // Each head gets a tail, so connector fields show.
        chart.slides = chart.slides.map(([head]) => [head!, { ...head!, beat: head!.beat + 1 }])
        chart.timeScales = structuredClone(fixtures.events.timeScales)
        // Two stage style events, one cyan and one black. The first has a red lane.
        chart.stageStyleEvents = structuredClone(fixtures.events.stageStyleEvents).slice(0, 2)
        Object.assign(chart.stageStyleEvents[0]!, { laneColor: 'red' })
        Object.assign(chart.stageStyleEvents[1]!, { judgmentLineColor: 'black' })
        history.resetState(false, chart, 0, { sourceName: 'glyphs.json' })
        Object.assign(window.editorTest.settings, {
            showSidebar: true,
            propertiesConnectorExpanded: true,
            ...settings,
        })
    }, settings)
    await expect(panel(page)).toBeVisible()
}

const select = (page: Page, type: string, indices: number[]) =>
    page.evaluate(
        async ({ type, indices }) => {
            const { history, store } = window.editorTest
            const all = [...store.getAllEntities()]
                .filter((entity) => entity.type === type)
                .sort((a, b) => a.beat - b.beat)
            history.replaceState({
                ...history.state.value,
                selectedEntities: indices.map((index) => all[index]!),
            })
            await window.editorTest.nextTick()
        },
        { type, indices },
    )

test('color and flick fields show the current value as the canvas draws it', async ({ page }) => {
    await open(page)
    await select(page, 'note', [0])
    await expect(
        lead(page, 'Note Color').locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('fill', '#dfaaff')
    await expect(
        lead(page, 'Note Color').locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('stroke', '#bd66ee')
    await expect(lead(page, 'Color').locator('circle:not([data-swatch-edge])')).toHaveAttribute(
        'fill',
        '#d6737b',
    )
    await expect(lead(page, 'Flick Direction').locator('polygon')).toHaveCount(1)
    await expect(lead(page, 'Flick Direction')).toHaveAttribute('aria-hidden', 'true')
    // The shared list repeats each value's picture before its name, unannounced.
    const color = field(page, 'Note Color').locator('select')
    await expect(
        color.locator(
            'option .select-option-glyph[aria-hidden="true"] circle:not([data-swatch-edge])',
        ),
    ).toHaveCount(9)
    await expect(color.getByRole('option', { name: 'Purple', exact: true })).toHaveCount(1)
    await expect(
        color
            .getByRole('option', { name: 'Purple', exact: true })
            .locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('fill', '#dfaaff')
    // None has no arrow, but keeps the column's slot.
    const flick = field(page, 'Flick Direction').locator('select')
    await expect(flick.locator('.select-option-glyph')).toHaveCount(7)
    await expect(
        flick
            .getByRole('option', { name: 'None', exact: true })
            .locator('.select-option-glyph svg'),
    ).toHaveCount(0)
    await expect(flick.locator('.select-option-glyph polygon')).toHaveCount(6)
    // Black connectors use the styled connector base; None has no arrow.
    await select(page, 'note', [2])
    await expect(lead(page, 'Color').locator('circle:not([data-swatch-edge])')).toHaveAttribute(
        'fill',
        '#555555',
    )
    await expect(lead(page, 'Flick Direction')).toHaveCount(0)

    // Default resolves per object: a dashed ring.
    await select(page, 'note', [4])
    await expect(
        lead(page, 'Note Color').locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('stroke-dasharray', '2.2 2')

    // Unknown values have no glyph.
    await select(page, 'note', [6])
    await expect(lead(page, 'Note Color')).toHaveCount(0)
    await expect(lead(page, 'Flick Direction')).toHaveCount(0)

    // Mixed values keep their counts in the options and no glyph or inset.
    await select(page, 'note', [0, 2])
    await expect(lead(page, 'Note Color')).toHaveCount(0)
    expect(await selectPadding(page, 'Note Color')).toBe('16px')
    await expect(
        field(page, 'Note Color').locator('option', { hasText: 'Purple · 1' }),
    ).toHaveCount(1)
    await expect(field(page, 'Note Color').locator('.form-field-mixed-value')).toHaveCount(2)
})

test('stage style color fields show the judgment line hue', async ({ page }) => {
    await open(page)
    const dot = (label: string) => lead(page, label).locator('circle:not([data-swatch-edge])')
    await select(page, 'stageStyleEventJoint', [0])
    await expect(dot('Judgment Line Color')).toHaveAttribute('fill', '#73acd6')
    const color = field(page, 'Judgment Line Color').locator('select')
    await expect(color.locator('.select-option-glyph circle:not([data-swatch-edge])')).toHaveCount(
        8,
    )
    await expect(
        color
            .getByRole('option', { name: 'Red', exact: true })
            .locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('fill', '#d6737b')
    await select(page, 'stageStyleEventJoint', [1])
    await expect(dot('Judgment Line Color')).toHaveAttribute('fill', '#000000')
    // Mixed values show no swatch.
    await select(page, 'stageStyleEventJoint', [0, 1])
    await expect(lead(page, 'Judgment Line Color')).toHaveCount(0)
})

test("Lane Color shows a ring for Default and the color's swatch for the others", async ({
    page,
}) => {
    await open(page)
    const dot = (label: string) => lead(page, label).locator('circle:not([data-swatch-edge])')
    await select(page, 'stageStyleEventJoint', [0])
    await expect(dot('Lane Color')).toHaveAttribute('fill', '#d6737b')
    const color = field(page, 'Lane Color').locator('select')
    await expect(color.locator('.select-option-glyph circle:not([data-swatch-edge])')).toHaveCount(
        9,
    )
    // Default is the dashed ring, as in Note Color.
    await expect(
        color
            .getByRole('option', { name: 'Default', exact: true })
            .locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('stroke-dasharray', '2.2 2')
    await expect(
        color
            .getByRole('option', { name: 'Black', exact: true })
            .locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('fill', '#555555')
    await select(page, 'stageStyleEventJoint', [1])
    await expect(dot('Lane Color')).toHaveAttribute('stroke-dasharray', '2.2 2')
    // Mixed values show no swatch.
    await select(page, 'stageStyleEventJoint', [0, 1])
    await expect(lead(page, 'Lane Color')).toHaveCount(0)
    await expect(field(page, 'Lane Color').locator('.form-field-mixed-value')).toHaveCount(2)
})

test('note type and SFX fields picture the note', async ({ page }) => {
    await open(page)
    await select(page, 'note', [0])
    await expect(lead(page, 'Note Type').locator('svg')).toHaveAttribute('aria-hidden', 'true')
    await expect(lead(page, 'Note Type').locator('rect')).toHaveAttribute('fill', '#5fefc2')
    await expect(lead(page, 'Note Type').locator('polygon')).toHaveCount(1)
    // Critical sounds take the critical colours.
    await expect(lead(page, 'SFX').locator('rect')).toHaveAttribute('fill', '#fed983')
    // Every option keeps the slot, unannounced; only the default sound leaves it empty.
    const type = field(page, 'Note Type').locator('select')
    await expect(type.locator('.select-option-glyph[aria-hidden=true]')).toHaveCount(6)
    await expect(type.locator('.select-option-glyph svg')).toHaveCount(6)
    await expect(type.getByRole('option', { name: 'Force Non-Tick', exact: true })).toHaveCount(1)
    const sfx = field(page, 'SFX').locator('select')
    await expect(sfx.locator('.select-option-glyph[aria-hidden=true]')).toHaveCount(11)
    await expect(sfx.locator('.select-option-glyph svg')).toHaveCount(10)
    await expect(
        sfx.getByRole('option', { name: 'Default', exact: true }).locator('svg'),
    ).toHaveCount(0)
    await expect(
        sfx.getByRole('option', { name: 'None', exact: true }).locator('path'),
    ).toHaveCount(1)

    // The default type is a plain tap, and None a muted speaker.
    await select(page, 'note', [2])
    await expect(lead(page, 'Note Type').locator('rect')).toHaveAttribute('fill', '#aabfff')
    await expect(lead(page, 'SFX').locator('path')).toHaveCount(1)

    // Mixed values show no glyph and no inset.
    await select(page, 'note', [0, 2])
    await expect(lead(page, 'Note Type')).toHaveCount(0)
    await expect(lead(page, 'SFX')).toHaveCount(0)
    expect(await selectPadding(page, 'SFX')).toBe('16px')
})

test('tool presets show glyphs only for values that are set', async ({ page }) => {
    await open(page, { propertiesSection: 'tool' })
    await page.evaluate(async () => {
        const { settings } = window.editorTest
        const presets = structuredClone(settings.defaultNotePropertiesPresets)
        presets[0] = { ...presets[0]!, noteStyle: 'cyan', flickDirection: undefined }
        settings.defaultNotePropertiesPresets = presets
        const { switchToolTo } = await import('/src/editor/tools/index.ts')
        switchToolTo('note')
    })
    await expect(
        lead(page, 'Note Color').locator('circle:not([data-swatch-edge])'),
    ).toHaveAttribute('fill', '#83e5ff')
    await expect(lead(page, 'Flick Direction')).toHaveCount(0)
})

test.describe('time scale transition', () => {
    const transition = 'Transition'
    const segments = (page: Page) => field(page, transition).getByRole('radiogroup')

    test('a wide dock shows the markers beside both names', async ({ page }) => {
        await open(page, { rightDockWidth: 460 })
        await select(page, 'timeScale', [1])
        await expect(segments(page)).toBeVisible()
        await expect(segments(page).locator('[aria-hidden="true"] svg')).toHaveCount(2)
        await expect(segments(page).locator('circle:not([data-swatch-edge])')).toHaveCount(1)
        await expect(segments(page).locator('polygon')).toHaveCount(1)
        await expect(segments(page).getByRole('radio', { name: 'Scroll' })).toBeChecked()
    })

    test('a 336 dock keeps every name in full, with its marker', async ({ page }) => {
        await open(page, { rightDockWidth: 336 })
        await select(page, 'timeScale', [1])
        const control = field(page, transition).locator('select')
        await expect(control).toBeVisible()
        await expect(lead(page, transition)).toHaveCount(1)
        expect(await control.evaluate((select) => select.scrollWidth <= select.clientWidth)).toBe(
            true,
        )
    })

    test('a dock too narrow for the marker keeps every name in full without it', async ({
        page,
    }) => {
        await open(page, { rightDockWidth: 300 })
        await select(page, 'timeScale', [1])
        await expect(field(page, transition).locator('select')).toBeVisible()
        await expect(lead(page, transition)).toHaveCount(0)
        // The list has the room the field lacks.
        const options = field(page, transition).locator('select .select-option-glyph')
        await expect(options.locator('circle:not([data-swatch-edge])')).toHaveCount(1)
        await expect(options.locator('polygon')).toHaveCount(1)
    })

    test('a phone keeps the segments and drops the markers first', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 })
        await open(page)
        await select(page, 'timeScale', [1])
        await expect(segments(page)).toBeVisible()
        await expect(segments(page).locator('svg')).toHaveCount(0)
    })
})

test('keyboard shortcuts show each command icon before its name', async ({ page }) => {
    await open(page)
    await page.evaluate(async () => {
        const { commands } = await import('/src/editor/commands/index.ts')
        void commands.settings.execute()
    })
    const section = page
        .locator('dialog[open] section')
        .filter({ has: page.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true }) })
    const rows = section.locator('.form-field')
    // Settings mounts its shortcut rows in batches after it opens; About comes after the last.
    await expect(page.locator('[data-settings-section="about"]')).toBeAttached()
    const count = await rows.count()
    await expect(section.locator('.form-field-icon[aria-hidden="true"] > *')).toHaveCount(count)
    // The icon adds nothing to the field's name.
    const timeScale = rows.filter({
        has: page.locator('.form-field-text').getByText('Time Scale', { exact: true }),
    })
    await expect(timeScale.locator('.form-field-icon')).toContainText('TS')
    await expect(timeScale.getByRole('button')).not.toHaveAccessibleName(/TS/)
})

test('a shortcut name with a word too long beside its icon takes the full row', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await open(page, { locale: 'fr' })
    await page.evaluate(async () => {
        const { commands } = await import('/src/editor/commands/index.ts')
        void commands.settings.execute()
    })
    const row = (name: string) =>
        page.locator('dialog[open] .form-field').filter({
            has: page.locator('.form-field-text').getByText(name, { exact: true }),
        })
    // "horizontalement" doesn't fit beside the icon and the binding.
    const long = row('Retourner horizontalement')
    await expect(long).toHaveClass(/form-field-value-stacked/)
    await expect(long.locator('.form-field-icon')).toBeVisible()
    const words = await long.locator('.form-field-text').evaluate((text) => {
        const node = text.firstChild!
        const range = document.createRange()
        let start = 0
        return node.textContent!.split(' ').map((word) => {
            range.setStart(node, start)
            range.setEnd(node, start + word.length)
            start += word.length + 1
            return range.getClientRects().length
        })
    })
    expect(words.every((lines) => lines === 1)).toBe(true)
    await expect(row('Lire')).not.toHaveClass(/form-field-value-stacked/)

    // With room, it sits beside its binding again.
    await page.setViewportSize({ width: 1600, height: 1000 })
    await expect(long).not.toHaveClass(/form-field-value-stacked/)
})

test('wide text icons keep clear of their names in the shortcut list and flyouts', async ({
    page,
}) => {
    // Space from the icon's drawn chip (not its box) to the name.
    const gap = (row: import('@playwright/test').Locator, text: string) =>
        row.evaluate((row, text) => {
            const chip = [...row.querySelectorAll('span, div')]
                .filter((element) => element.textContent?.trim() === 'BPM')
                .at(-1)!
            const name = [...row.querySelectorAll('span')].find(
                (element) => element.textContent?.trim() === text,
            )!
            return name.getBoundingClientRect().left - chip.getBoundingClientRect().right
        }, text)

    await open(page)
    await page.evaluate(async () => {
        const { commands } = await import('/src/editor/commands/index.ts')
        void commands.settings.execute()
    })
    const row = page
        .locator('dialog[open] .form-field')
        .filter({ has: page.getByText('Toggle BPM Visibility', { exact: true }) })
    expect(await gap(row, 'Toggle BPM Visibility')).toBeGreaterThan(0)
    await page.keyboard.press('Escape')

    await page.setViewportSize({ width: 390, height: 844 })
    const shown = page.locator('[data-editor-toolbar] > div > div > button')
    await shown.and(page.getByTitle('Cycle Object Visibility', { exact: true })).hover()
    const item = page
        .locator('[data-editor-toolbar] > div > div > div button')
        .filter({ hasText: 'Toggle BPM Visibility' })
    await expect(item).toBeVisible()
    expect(await gap(item, 'Toggle BPM Visibility')).toBeGreaterThan(0)
})

test('a select value beside its label keeps clear of the chevron, or goes below', async ({
    page,
}) => {
    await open(page, { rightDockWidth: 260 })
    await select(page, 'note', [0, 1])
    // The value's end, then the chevron's start, for each select still beside its label.
    const gaps = () =>
        panel(page)
            .locator('.form-field:not(.form-field-value-stacked) .form-field-select')
            .evaluateAll((wrappers) =>
                wrappers
                    .filter((wrapper) => wrapper.getClientRects().length)
                    .map((wrapper) => {
                        const value = wrapper.querySelector('.select-value > span')!
                        const range = document.createRange()
                        range.selectNodeContents(value)
                        const end = range.getBoundingClientRect().right
                        const chevron = wrapper
                            .querySelector('.form-field-select-icon svg')!
                            .getBoundingClientRect().left
                        return { value: value.textContent, gap: chevron - end }
                    }),
            )
    const shown = await gaps()
    expect(shown.length).toBeGreaterThan(0)
    for (const { value, gap } of shown) expect(gap, value).toBeGreaterThanOrEqual(0)
})

test.describe('ease lists', () => {
    const curves = (page: Page, label: string) =>
        field(page, label).locator('select .select-option-glyph svg')
    const setEases = (page: Page, eases: string[]) =>
        page.evaluate(async (eases) => {
            const { history } = window.editorTest
            const chart = structuredClone(window.editorTest.fixtures.interaction)
            chart.slides = chart.slides.map(([head], index) => [
                { ...head!, connectorEase: (eases[index] ?? 'linear') as never },
                { ...head!, beat: head!.beat + 1 },
            ])
            history.resetState(false, chart, 0, { sourceName: 'eases.json' })
            await window.editorTest.nextTick()
        }, eases)

    test('each row draws the curve picking it gives', async ({ page }) => {
        await open(page)
        await setEases(page, ['outQuad', 'outQuad'])
        await select(page, 'note', [0])
        // Every type, None and Linear included, over the current function.
        await expect(curves(page, 'Ease Type')).toHaveCount(6)
        await expect(curves(page, 'Ease Function')).toHaveCount(
            await field(page, 'Ease Function').locator('option:not([hidden])').count(),
        )
        // From Linear, a mode takes Quad, so its rows still have curves.
        await setEases(page, ['linear'])
        await select(page, 'note', [0])
        await expect(curves(page, 'Ease Type')).toHaveCount(6)
        // The function list is disabled and has nothing to show.
        await expect(curves(page, 'Ease Function')).toHaveCount(0)
    })

    test('a list whose picks are partly unknown shows no curves', async ({ page }) => {
        await open(page)
        await setEases(page, ['outQuad', 'inCubic'])
        await select(page, 'note', [0, 2])
        await expect(field(page, 'Ease Type').locator('.select-value')).toHaveText('Mixed')
        await expect(field(page, 'Ease Function').locator('.select-value')).toHaveText('Mixed')
        // Functions differ, so a mode's curve is unknown; None and Linear lose theirs too.
        await expect(field(page, 'Ease Type').locator('select .select-option-glyph')).toHaveCount(0)
        // Modes differ, so no function's curve is known.
        await expect(
            field(page, 'Ease Function').locator('select .select-option-glyph'),
        ).toHaveCount(0)
    })
})
