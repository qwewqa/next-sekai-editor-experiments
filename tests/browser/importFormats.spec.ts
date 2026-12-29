import { expect, test, type Page } from '@playwright/test'
import { readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import { LEVEL_FILE_MAX_BYTES } from '../../src/levelData/fileLimit'
import { confirmWhenReady } from './confirmWhenReady'
import { waitForStartup } from './editorFixture'
import { en } from './messages'

const entity = (
    name: string | undefined,
    archetype: string,
    data: Record<string, number | string> = {},
) => ({
    name,
    archetype,
    data: Object.entries(data).map(([key, value]) =>
        typeof value === 'string' ? { name: key, ref: value } : { name: key, value },
    ),
})

// Chart Cyanvas level data as its servers serve it (gzipped JSON with named
// entities), e.g. https://cc.milkbun.org/.
const chcy = {
    bgmOffset: 0.5,
    entities: [
        entity(undefined, 'Initialization'),
        entity(undefined, 'InputManager'),
        entity(undefined, 'Stage'),
        entity('tsg:0', 'TimeScaleGroup', { first: 'tsc:0:0', length: 0, next: 'tsg:1' }),
        entity('tsg:1', 'TimeScaleGroup', { first: 'tsc:1:0', length: 1, next: -1 }),
        entity('tsc:1:0', 'TimeScaleChange', { '#BEAT': 0, timeScale: 2, next: -1 }),
        entity(undefined, '#BPM_CHANGE', { '#BEAT': 0, '#BPM': 150 }),
        entity(undefined, 'CriticalTapNote', {
            '#BEAT': 1,
            lane: -2,
            size: 1.5,
            timeScaleGroup: 'tsg:1',
        }),
        entity('s', 'NormalSlideStartNote', {
            '#BEAT': 2,
            lane: 0,
            size: 1,
            timeScaleGroup: 'tsg:0',
        }),
        entity('e', 'NormalSlideEndNote', {
            '#BEAT': 3,
            lane: 2,
            size: 1,
            slide: 'c',
            timeScaleGroup: 'tsg:0',
        }),
        entity('c', 'NormalSlideConnector', {
            start: 's',
            end: 'e',
            head: 's',
            tail: 'e',
            ease: 1,
            startType: 0,
        }),
        entity(undefined, 'IgnoredSlideTickNote', { '#BEAT': 2.5, attach: 'c' }),
        entity(undefined, 'SimLine', { a: 's', b: 'e' }),
    ],
}

const usc = {
    version: 2,
    usc: {
        offset: -0.25,
        objects: [
            { type: 'bpm', beat: 0, bpm: 120 },
            { type: 'timeScaleGroup', changes: [{ beat: 0, timeScale: 1 }] },
            {
                type: 'single',
                beat: 1,
                timeScaleGroup: 0,
                lane: 0,
                size: 1,
                critical: false,
                trace: false,
            },
        ],
    },
}

const sus = [
    '#TITLE "Import"',
    '#ARTIST "Test"',
    '#DESIGNER "Test"',
    '#DIFFICULTY 0',
    '#PLAYLEVEL 1',
    '#SONGID "import"',
    '#WAVE "import.mp3"',
    '#WAVEOFFSET 0',
    '#REQUEST "ticks_per_beat 480"',
    '#00002:4',
    '#BPM01:120',
    '#00008:01',
    '#00112:11',
    '#00113:11',
].join('\n')

const notes = (page: Page) =>
    page.evaluate(async () => {
        const { state } = await import('/src/history/index.ts')
        return {
            notes: [...state.value.store.slides.note.values()].flat().length,
            offset: state.value.bgm.offset,
        }
    })

const open = async (page: Page, name: string, buffer?: Buffer) => {
    // Input reaches the editor once the startup gate lifts.
    await waitForStartup(page)
    const opening = page.waitForEvent('filechooser')
    await page.keyboard.press('o')
    await (
        await opening
    ).setFiles(buffer ? { name, mimeType: 'application/octet-stream', buffer } : name)
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        // The file input path, as in browsers without the File System Access API.
        Object.defineProperty(window, 'showOpenFilePicker', {
            configurable: true,
            value: undefined,
        })
    })
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await waitForStartup(page)
})

for (const [label, name, buffer] of [
    ['gzipped, as served', 'level-data', gzipSync(JSON.stringify(chcy))],
    ['plain JSON', 'level.json', Buffer.from(JSON.stringify(chcy))],
] as const) {
    test(`Chart Cyanvas level data imports from ${label}`, async ({ page }) => {
        await open(page, name, buffer)
        await expect(
            page
                .locator('.notification, .notification-pill')
                .filter({ hasText: 'Imported Chart Cyanvas level' }),
        ).toBeVisible()
        await expect(page.getByRole('dialog')).toHaveCount(0)
        // The tap and both slide notes; the combo tick is scheduled by the editor.
        expect(await notes(page)).toEqual({ notes: 3, offset: 0.5 })
    })
}

test('USC and SUS charts import with their own messages', async ({ page }) => {
    await open(page, 'chart.usc', Buffer.from(JSON.stringify(usc)))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Imported USC chart' }),
    ).toBeVisible()
    expect(await notes(page)).toEqual({ notes: 1, offset: -0.25 })

    await open(page, 'chart.sus', Buffer.from(sus))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Imported SUS chart' }),
    ).toBeVisible()
    expect((await notes(page)).notes).toBe(2)
})

const unsupported = en.commands.open.unsupported

const expectRefusal = async (page: Page, message: string) => {
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(message)
    await expect(dialog).not.toContainText(message === unsupported ? 'Error' : 'Error:')
    expect(await notes(page)).toEqual({ notes: 0, offset: 0 })
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
}

test('unsupported files show a format error', async ({ page }) => {
    await open(page, 'notes.txt', Buffer.from('not a chart'))
    await expectRefusal(page, unsupported)
    for (const content of [
        null,
        [],
        42,
        { entities: [] },
        { bgmOffset: 0, entities: [1, 2] },
        { version: 3, usc: { offset: 0, objects: [] } },
    ]) {
        const json = JSON.stringify(content)
        await test.step(json, async () => {
            await open(page, 'chart.json', Buffer.from(json))
            await expectRefusal(page, unsupported)
        })
    }
})

test('a file picked after a garbage collection still opens', async ({ page }) => {
    // Skip the native picker and hold the input weakly, so only the app keeps it alive.
    await page.evaluate(() => {
        HTMLInputElement.prototype.showPicker = function () {
            ;(window as unknown as { picking: WeakRef<HTMLInputElement> }).picking = new WeakRef(
                this,
            )
        }
    })
    await page.keyboard.press('o')
    await expect.poll(() => page.evaluate(() => 'picking' in window)).toBe(true)
    const client = await page.context().newCDPSession(page)
    await client.send('HeapProfiler.collectGarbage')
    const picked = await page.evaluate(() => {
        const input = (window as unknown as { picking: WeakRef<HTMLInputElement> }).picking.deref()
        if (!input) return false
        const data = new DataTransfer()
        data.items.add(new File(['null'], 'chart.json'))
        input.files = data.files
        input.dispatchEvent(new Event('change'))
        return true
    })
    expect(picked).toBe(true)
    await expect(page.getByRole('dialog')).toContainText(unsupported)
})

// Level data refuses these, so the editor could not reopen its own file.
const invalidBpm = 'Invalid chart: BPM must be positive and finite'
test('USC refuses invalid beats, note sizes and tempos', async ({ page }) => {
    const single = usc.usc.objects[2]!
    const negativeBeat = 'Invalid chart: negative beat'
    for (const [object, message] of [
        [{ ...single, beat: -5 }, negativeBeat],
        [{ type: 'timeScaleGroup', changes: [{ beat: -1, timeScale: 2 }] }, negativeBeat],
        [{ type: 'bpm', beat: -2, bpm: 90 }, negativeBeat],
        [{ ...single, size: -3 }, 'Invalid chart: negative note size'],
        [{ type: 'bpm', beat: 2, bpm: 0 }, invalidBpm],
        [{ type: 'bpm', beat: 2, bpm: -60 }, invalidBpm],
    ] as const) {
        await test.step(JSON.stringify(object), async () => {
            const chart = { ...usc, usc: { ...usc.usc, objects: [...usc.usc.objects, object] } }
            await open(page, 'chart.usc', Buffer.from(JSON.stringify(chart)))
            await expectRefusal(page, message)
        })
    }
})

test('SUS refuses nonpositive, infinite and undefined tempos', async ({ page }) => {
    // An unknown BPM id reads as 0 in SUS.
    for (const lines of [
        '#BPM02:0\n#00108:02',
        '#BPM02:-90\n#00108:02',
        '#BPM02:1e999\n#00108:02',
        '#00108:03',
    ]) {
        await test.step(lines, async () => {
            await open(page, 'chart.sus', Buffer.from(`${sus}\n${lines}`))
            await expectRefusal(page, invalidBpm)
        })
    }
})

test('SUS refuses invalid beats, time scales, offsets and resolutions', async ({ page }) => {
    const invalidScale = 'Invalid chart: invalid time scale.'
    for (const [label, chart, message] of [
        ['negative beat', `${sus}\n#TIL00: "0'-480:2"`, 'Invalid chart: negative beat'],
        ['infinite time scale', `${sus}\n#TIL00: "0'480:1e999"`, invalidScale],
        ['malformed time scale', `${sus}\n#TIL00: "abc"`, invalidScale],
        [
            'infinite offset',
            sus.replace('#WAVEOFFSET 0', '#WAVEOFFSET 1e999'),
            'Invalid chart: invalid offset',
        ],
        [
            'infinite tick resolution',
            sus.replace('ticks_per_beat 480', 'ticks_per_beat 1e999'),
            'Invalid chart: missing or invalid ticks per beat',
        ],
        // A beat no number holds, from a section shift past any measure.
        [
            'infinite measure',
            sus.replace('#00112:11', '#MEASUREBS 1e999\n#00112:11'),
            'Invalid chart: invalid value for beat',
        ],
    ] as const) {
        await test.step(label, async () => {
            await open(page, 'chart.sus', Buffer.from(chart))
            await expectRefusal(page, message)
        })
    }
})

const readLevel = (page: Page) =>
    page.evaluate(async () => {
        const { state } = await import('/src/history/index.ts')
        const { serializeToLevelData } = await import('/src/levelData/serialize.ts')
        const { store, groups, stages } = state.value
        return serializeToLevelData(1000, false, 0, store, groups, stages)
    })

// The editor's own level data for the USC chart, with one value replaced.
const levelWithValue = async (page: Page) => {
    await open(page, 'chart.usc', Buffer.from(JSON.stringify(usc)))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Imported USC chart' }),
    ).toBeVisible()
    const level = await readLevel(page)
    return (name: string, value: unknown) => {
        const copy = structuredClone(level)
        const item = copy.entities
            .flatMap((entity) => entity.data)
            .find((item) => item.name === name && 'value' in item)
        if (!item) throw new Error(`no ${name}`)
        Object.assign(item, { value })
        return gzipSync(JSON.stringify(copy))
    }
}

test('Open refuses invalid beats but accepts unknown choices after one confirmation', async ({
    page,
}) => {
    await page.addInitScript(() => localStorage.setItem('nse.test.startBlank', 'true'))
    const withValue = await levelWithValue(page)
    await page.reload()
    await open(page, 'level-data', withValue('#BEAT', -1))
    await expectRefusal(page, 'Invalid level: invalid value for #BEAT')

    await open(page, 'level-data', withValue('connectorEase', 99))
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(en.open.newerValues.body)
    expect(await notes(page)).toEqual({ notes: 0, offset: 0 })
    await confirmWhenReady(
        dialog.getByRole('button', { name: en.open.newerValues.openCopy }),
        dialog,
    )
    await expect(
        page
            .locator('.notification, .notification-pill')
            .filter({ hasText: en.commands.open.opened }),
    ).toBeVisible()
    await expect(dialog).toHaveCount(0)
    expect((await notes(page)).notes).toBe(1)
})

test('refusals read in the chosen language', async ({ page }) => {
    // Each reload starts blank, not the session it continues (the test hook).
    await page.addInitScript(() => localStorage.setItem('nse.test.startBlank', 'true'))
    const withValue = await levelWithValue(page)
    const dialog = page.getByRole('dialog')
    for (const [name, buffer, message] of [
        ['level-data', withValue('#BEAT', -1), 'Niveau non valide : valeur non valide pour #BEAT'],
        [
            'chart.sus',
            Buffer.from(sus.replace('ticks_per_beat 480', 'ticks_per_beat 1e999')),
            'Partition non valide : ticks par temps manquants ou non valides',
        ],
    ] as const) {
        await page.reload()
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await page.evaluate(async () => {
            const { settings } = await import('/src/settings.ts')
            settings.locale = 'fr'
        })
        await open(page, name, buffer)
        await expect(dialog).toContainText(message)
        await expect(dialog).not.toContainText('Invalid')
        expect(await notes(page)).toEqual({ notes: 0, offset: 0 })
    }
})

test("a USC 'none' direction flicks up, as the engine reads it", async ({ page }) => {
    const single = (beat: number, direction?: string) => ({
        type: 'single',
        beat,
        timeScaleGroup: 0,
        lane: 0,
        size: 1,
        critical: false,
        trace: true,
        ...(direction === undefined ? {} : { direction }),
    })
    const chart = {
        version: 2,
        usc: {
            offset: 0,
            objects: [
                { type: 'bpm', beat: 0, bpm: 120 },
                { type: 'timeScaleGroup', changes: [{ beat: 0, timeScale: 1 }] },
                single(1, 'none'),
                single(2),
            ],
        },
    }
    await open(page, 'chart.usc', Buffer.from(JSON.stringify(chart)))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Imported USC chart' }),
    ).toBeVisible()
    const directions = await page.evaluate(async () => {
        const { state } = await import('/src/history/index.ts')
        return [...state.value.store.slides.note.values()]
            .flat()
            .sort((a, b) => a.beat - b.beat)
            .map((note) => [note.noteType, note.flickDirection])
    })
    expect(directions).toEqual([
        ['trace', 'up'],
        ['trace', 'none'],
    ])
})

test('Chart Cyanvas attached ticks after a BPM change export clean lanes and sizes', async ({
    page,
}) => {
    // At 70 BPM their time fractions carry float noise.
    const ticks = [3.25, 3.5, 3.75, 4, 4.25, 4.5, 4.75].map((beat, index) =>
        entity(`t${index}`, 'NormalAttachedSlideTickNote', { '#BEAT': beat, attach: 'c' }),
    )
    const level = {
        ...chcy,
        entities: [
            ...chcy.entities.slice(0, 6),
            entity('', '#BPM_CHANGE', { '#BEAT': 0, '#BPM': 60 }),
            entity('', '#BPM_CHANGE', { '#BEAT': 1, '#BPM': 70 }),
            entity('s', 'NormalSlideStartNote', {
                '#BEAT': 3,
                lane: -3,
                size: 1,
                timeScaleGroup: 'tsg:0',
            }),
            entity('e', 'NormalSlideEndNote', {
                '#BEAT': 5,
                lane: 5,
                size: 2,
                slide: 'c',
                timeScaleGroup: 'tsg:0',
            }),
            entity('c', 'NormalSlideConnector', {
                start: 's',
                end: 'e',
                head: 's',
                tail: 'e',
                ease: 1,
                startType: 0,
            }),
            ...ticks,
        ],
    }
    await open(page, 'level-data', gzipSync(JSON.stringify(level)))
    await expect(
        page
            .locator('.notification, .notification-pill')
            .filter({ hasText: 'Imported Chart Cyanvas level' }),
    ).toBeVisible()
    const { entities } = await readLevel(page)
    const value = (entity: (typeof entities)[number], name: string) => {
        const item = entity.data.find((item) => item.name === name)
        return item && 'value' in item ? item.value : undefined
    }
    const values = entities
        .filter(
            (entity) => value(entity, 'isAttached') === 1 && value(entity, 'lane') !== undefined,
        )
        .flatMap((entity) => [value(entity, 'lane'), value(entity, 'size')])
    expect(values).toHaveLength(14)
    // At most 9 decimals: no float noise.
    for (const value of values) expect(String(value)).toMatch(/^-?\d+(\.\d{1,9})?$/)
})

// The header plus a guide with one note and no end.
const guideSus = [...sus.split('\n').slice(0, 12), '#00194a:13', '#00112:13'].join('\n')
// Taps, flicks, slides, guides (one of them a single note), BPM and time scale changes.
const richSus = [
    '#TITLE "Regression"',
    '#ARTIST "Test"',
    '#DESIGNER "Test"',
    '#DIFFICULTY 0',
    '#PLAYLEVEL 1',
    '#SONGID "reg"',
    '#WAVE "reg.mp3"',
    '#WAVEOFFSET 0.5',
    '#REQUEST "ticks_per_beat 480"',
    '#00002:4',
    '#BPM01:120',
    '#BPM02:180',
    '#00008:01',
    '#00308:02',
    `#TIL00:"0'0:1.0, 1'960:2.0, 3'0:0.5"`,
    '#HISPEED 00',
    '#00112:13002400',
    '#00116:1300',
    '#00156:1300',
    '#0011a:2400',
    '#0015a:3400',
    '#00118:13',
    '#00158:40',
    '#00230a:13000000',
    '#00232a:00003300',
    '#00234a:00000000',
    '#00334a:23',
    '#00232a:0000',
    '#00252:0020',
    '#00230b:1400',
    '#00330b:2400',
    '#00290c:1200',
    '#00294c:0022',
    '#00396c:23',
    '#00410:1300',
    '#00450:6000',
    '#00413:1213141516',
    '#00418:5300',
    '#00458:1300',
    '#00510:31',
    '#00413:0000',
].join('\n')

for (const [label, chart] of [
    ['a one-note guide', guideSus],
    ['a one-note guide among other notes', richSus],
] as const)
    test(`a SUS with ${label} saves, reopens and restores`, async ({ page }) => {
        await open(page, 'chart.sus', Buffer.from(chart))
        await expect(
            page
                .locator('.notification, .notification-pill')
                .filter({ hasText: 'Imported SUS chart' }),
        ).toBeVisible()
        const imported = (await notes(page)).notes

        await page.evaluate(() => {
            // The download path, as in browsers without the File System Access API.
            Object.defineProperty(window, 'showSaveFilePicker', {
                configurable: true,
                value: undefined,
            })
        })
        // Level data is Export Level Data's (Shift+P); p saves a project file.
        const downloading = page.waitForEvent('download')
        await page.keyboard.press('Shift+P')
        const exporting = page.getByRole('dialog').filter({ hasText: 'Export Level Data' })
        await expect(exporting.locator('[data-export-name]')).toBeFocused()
        await page.keyboard.press('Enter')
        const saved = readFileSync((await (await downloading).path())!)
        expect(gunzipSync(saved).toString()).not.toContain('null')
        // The download starts before the dialog closes, and the dialog takes keys until then.
        await expect(exporting).toHaveCount(0)

        await open(page, 'saved', saved)
        await expect(
            page.locator('.notification, .notification-pill').filter({ hasText: 'Opened level' }),
        ).toBeVisible()
        await expect(page.getByRole('dialog')).toHaveCount(0)
        expect((await notes(page)).notes).toBe(imported)

        // Edit, then reload: the same session continues, its stored stack with the edit.
        await page.evaluate(async () => {
            const { state, replaceState } = await import('/src/history/index.ts')
            const { editSelectedEditableEntities } =
                await import('/src/editor/sidebars/default/index.ts')
            const note = [...state.value.store.slides.note.values()].flat()[0]!
            replaceState({ ...state.value, selectedEntities: [note] })
            editSelectedEditableEntities({ size: note.size + 1 })
        })
        await page.reload()
        await expect.poll(async () => (await notes(page)).notes).toBe(imported)
        await expect(page.getByRole('dialog')).toHaveCount(0)
    })

test('level data with a null guide alpha, as older editors saved, opens with alpha 1', async ({
    page,
}) => {
    await open(page, 'chart.sus', Buffer.from(guideSus))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Imported SUS chart' }),
    ).toBeVisible()
    const level = await readLevel(page)
    // Every alpha null, as the one-note guide's NaN saved.
    const text = JSON.stringify(level).replace(/("segmentAlpha","value":)[^}]+/g, '$1null')
    expect(text).toContain('"segmentAlpha","value":null')

    await page.reload()
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await open(page, 'level-data', gzipSync(text))
    await expect(
        page.locator('.notification, .notification-pill').filter({ hasText: 'Opened level' }),
    ).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const alphas = await page.evaluate(async () => {
        const { state } = await import('/src/history/index.ts')
        return [...state.value.store.slides.note.values()]
            .flat()
            .map((note) => note.connectorGuideAlpha)
    })
    expect(alphas).toEqual([1, 1])
})

for (const compressed of [false, true]) {
    test(`level JSON above 64 MiB opens ${compressed ? 'gzipped' : 'plain'}`, async ({
        page,
    }, testInfo) => {
        test.setTimeout(120_000)
        const plain = Buffer.alloc(65 * 1024 * 1024, 0x20)
        plain.write(JSON.stringify(chcy))
        const path = testInfo.outputPath(compressed ? 'large.json.gz' : 'large.json')
        writeFileSync(path, compressed ? gzipSync(plain) : plain)

        await open(page, path)
        await expect(
            page
                .locator('.notification, .notification-pill')
                .filter({ hasText: 'Imported Chart Cyanvas level' }),
        ).toBeVisible()
        await expect(page.getByRole('dialog')).toHaveCount(0)
        expect(await notes(page)).toEqual({ notes: 3, offset: 0.5 })
    })
}

test('a level file over 256 MiB is refused as too large, never as an unsupported file', async ({
    page,
}, testInfo) => {
    test.setTimeout(120_000)
    // The small gzip is checked as it inflates.
    await open(page, 'bomb.gz', gzipSync(Buffer.alloc(LEVEL_FILE_MAX_BYTES + 1)))
    await expect(page.getByRole('dialog')).toContainText(en.commands.open.tooLarge)
    await expect(page.getByRole('dialog')).not.toContainText('Unsupported file')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)

    // Plain JSON over the limit is refused by its size, before it is read.
    const big = testInfo.outputPath('big.json')
    writeFileSync(big, ' ')
    truncateSync(big, LEVEL_FILE_MAX_BYTES + 1)
    await open(page, big)
    await expect(page.getByRole('dialog')).toContainText(en.commands.open.tooLarge)
})
