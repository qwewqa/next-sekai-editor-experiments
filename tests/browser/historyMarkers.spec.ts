import { expect, test, type Page } from '@playwright/test'
import { installEditorFixture, waitForStartup } from './editorFixture'
import { insideAnHour } from './historyJourney'
import { locales, setLocale } from './localeFixture'

const boot = async (page: Page) => {
    await page.addInitScript(() => {
        localStorage.setItem('sonolus-next-sekai-editor.showPreview', 'false')
        localStorage.setItem('sonolus-next-sekai-editor.showSidebar', 'false')
        localStorage.setItem('nse.test.storage', '{}')
    })
    await page.goto('/')
    await waitForStartup(page)
    await page.evaluate(installEditorFixture)
    const noticeClose = page.locator('[data-notice-close]').first()
    if (await noticeClose.isVisible()) await noticeClose.click()
}
const previewLatest = async (page: Page) => {
    await page.evaluate(async () => {
        const [{ flusher }, { storageWorker }, { requestPeek, keyOf }] = await Promise.all([
            import('/src/local/storing.ts'),
            import('/src/local/start.ts'),
            import('/src/editor/history/selection.ts'),
        ])
        await flusher!.flush({ strict: true })
        const sessionId = flusher!.session!.id
        const seq = flusher!.newestSeq(flusher!.session!)
        const entry = (await storageWorker!.call('readEntry', { sessionId, seq }))!
        const metadata = (
            await storageWorker!.call('readTimeline', { sessionId, before: seq + 1, limit: 1 })
        ).entries[0]!
        requestPeek({
            key: keyOf({ sessionId, seq }),
            time: new Date(2024, 8, 13, 16, 35).getTime(),
            recipe: (
                await import('/src/history/operationPresentation/index.ts')
            ).captureOperationRecipe([{ description: metadata, time: entry.time }]),
            snapshot: entry.snapshot,
        })
    })
    await expect(page.locator('[data-peek-change]')).not.toHaveText('')
}
const seedNotes = async (page: Page) => {
    await page.evaluate(async () => {
        const { history, fixtures, view, settings } = window.editorTest
        const { createState } = await import('/src/state/index.ts')
        const chart = structuredClone(fixtures.notes)
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Notes',
            ),
            createState(chart, 0),
        )
        const after = structuredClone(chart)
        after.slides = after.slides.map((slide, i) =>
            i % 4 === 0
                ? []
                : slide.map((note) => ({
                      ...note,
                      left: note.left + (i % 2 ? 1 : 0),
                      isCritical: !note.isCritical,
                  })),
        )
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Changed note shapes',
            ),
            createState(after, 0),
        )
        view.time = 3
        settings.dimUnchangedObjects = true
    })
    await previewLatest(page)
}

test('removed events preserve every native kind and group/stage visibility', async ({ page }) => {
    await boot(page)
    await page.evaluate(async () => {
        const { fixtures, history } = window.editorTest
        const { createState } = await import('/src/state/index.ts')
        const before = structuredClone(fixtures.events)
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Events',
            ),
            createState(before, 0),
        )
        const after = {
            ...before,
            bpms: before.bpms.slice(0, 1),
            timeScales: [],
            cameraEvents: [],
            stageMaskEvents: [],
            stagePivotEvents: [],
            stageStyleEvents: [],
            stageTransformEvents: [],
        }
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Removed events',
            ),
            createState(after, 0),
        )
    })
    await previewLatest(page)
    const result = await page.evaluate(async () => {
        const [{ changeMarks }, { drawChangeMarks }, { createScopeLookup, entityScopeVisibility }] =
            await Promise.all([
                import('/src/editor/history/changes.ts'),
                import('/src/editor/canvas/changes.ts'),
                import('/src/editor/scopeRules.ts'),
            ])
        const marks = changeMarks.value!
        const scope = createScopeLookup({
            isDynamicStages: true,
            stageVisibility: new Map([[1 as never, 'hidden']]),
            groupVisibility: new Map([
                [1 as never, 'hidden'],
                [2 as never, 'hidden'],
            ]),
        })
        const drawn: string[] = []
        const context = {
            state: marks.ghostState!,
            scale: 40,
            ups: 2,
            bounds: { l: -10, r: 10, t: -50, b: 50 },
            ctx: new Proxy({}, { get: () => () => {} }),
        } as Parameters<typeof drawChangeMarks>[0]
        drawChangeMarks(
            context,
            marks,
            0,
            100,
            (entity) => (entityScopeVisibility(entity, scope) === 'hidden' ? 'hidden' : 'full'),
            (_context, entity) => drawn.push(entity.type),
        )
        return { types: [...new Set(marks.ghosts.map(({ entity }) => entity.type))].sort(), drawn }
    })
    expect(result.types).toEqual([
        'bpm',
        'cameraEventJoint',
        'stageMaskEventJoint',
        'stagePivotEventJoint',
        'stageStyleEventJoint',
        'stageTransformEventJoint',
        'timeScale',
    ])
    expect(result.drawn.every((type) => type === 'bpm' || type === 'cameraEventJoint')).toBe(true)
})

test('dimmed rings, badges and ghosts have half the opacity of their full-strength versions', async ({
    page,
}) => {
    await boot(page)
    const strengths = await page.evaluate(async () => {
        const [{ drawChangeMarks }, { DIMMED_CHANGE }] = await Promise.all([
            import('/src/editor/canvas/changes.ts'),
            import('/src/editor/canvas/ordering.ts'),
        ])
        const note = (beat: number) =>
            ({
                type: 'note',
                beat,
                left: 0,
                size: 1,
                hitbox: { lane: 0.5, beat, w: 0.5, h: 0.2 },
                slideId: 1,
            }) as never
        const state = window.editorTest.history.state.value
        // A ring with its + badge, and a ghost with its - badge.
        const marks = {
            changed: new Set(),
            rings: [{ entity: note(4), added: true, id: 0 }],
            ghosts: [{ entity: note(8), removed: true, id: 1 }],
            ghostState: state,
        } as unknown as Parameters<typeof drawChangeMarks>[1]
        const run = (drawState: 'dimmed' | 'full') => {
            const alphas: number[] = []
            const stack: number[] = []
            const ctx = new Proxy({ globalAlpha: 1 } as Record<string, unknown>, {
                get: (target, key) => {
                    if (key === 'globalAlpha') return target.globalAlpha
                    if (key === 'save') return () => stack.push(target.globalAlpha as number)
                    if (key === 'restore') return () => (target.globalAlpha = stack.pop())
                    // Every stroke and fill, with the alpha it draws at.
                    return () => alphas.push(target.globalAlpha as number)
                },
                set: (target, key, value) => {
                    target[key as string] = value
                    return true
                },
            })
            const ghosts: number[] = []
            drawChangeMarks(
                {
                    state,
                    scale: 40,
                    ups: 2,
                    bounds: { l: -50, r: 50, t: -500, b: 500 },
                    ctx,
                } as never,
                marks,
                -Infinity,
                Infinity,
                () => drawState,
                (_context, _entity, opacity) => ghosts.push(opacity),
            )
            return { alphas: [...new Set(alphas)], ghosts }
        }
        return { dimmed: run('dimmed'), full: run('full'), half: DIMMED_CHANGE }
    })
    expect(strengths.half).toBe(0.5)
    expect(strengths.full.alphas).toEqual([1])
    expect(strengths.full.ghosts[0]).toBeGreaterThan(0)
    expect(strengths.dimmed.alphas).toEqual([strengths.half])
    expect(strengths.dimmed.ghosts).toEqual(
        strengths.full.ghosts.map((opacity) => opacity * strengths.half),
    )
})

test.describe('on a narrow phone', () => {
    test.use({ viewport: { width: 320, height: 568 }, hasTouch: true })
    test('the History controls fit in each language', async ({ page }) => {
        await boot(page)
        await seedNotes(page)
        const controls = page.locator('[data-peek-bar] button')
        for (const locale of locales) {
            await setLocale(page, locale)
            await expect(page.locator('[data-peek-restore]')).toBeInViewport()
            await expect(page.locator('[data-change-arrow]')).toHaveCount(2)
            await expect
                .poll(
                    () =>
                        controls.evaluateAll((buttons) =>
                            buttons
                                .filter((button) => {
                                    const box = button.getBoundingClientRect()
                                    const middle = document.elementFromPoint(
                                        box.x + box.width / 2,
                                        box.y + box.height / 2,
                                    )
                                    return (
                                        box.left < 0 ||
                                        box.right > innerWidth ||
                                        !button.contains(middle)
                                    )
                                })
                                .map((button) => button.getAttribute('aria-label')),
                        ),
                    { message: locale },
                )
                .toEqual([])
        }
        await page.keyboard.press('Shift+H')
        const sheet = page.locator('[data-tool-dialog][data-sheet]')
        await expect(sheet).toBeVisible()
        const bar = (await page.locator('[data-peek-bar]').boundingBox())!
        expect((await sheet.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height)
    })
})

test('expanding a group preserves selection and identifies the steps crossed by Undo and Redo', async ({
    page,
}) => {
    await boot(page)
    await insideAnHour(page)
    await page.evaluate(() => {
        const { history } = window.editorTest
        const labels = [
            'Added 1 Note',
            'Moved 2 Notes',
            'Changed BPM',
            'Adjusted',
            'Adjusted',
            'Adjusted',
        ]
        for (const [index, label] of labels.entries())
            history.pushState(
                index < 3
                    ? window.editorTest.historySteps.futureInitialLife(
                          history.state.value.initialLife,
                          history.state.value.initialLife + 1,
                          label,
                      )
                    : window.editorTest.historySteps.initialLife(
                          history.state.value.initialLife,
                          history.state.value.initialLife + 1,
                      ),
                {
                    ...history.state.value,
                    initialLife: history.state.value.initialLife + 1,
                },
            )
        for (let i = 0; i < 4; i++) history.undoState()
        for (let i = 0; i < 4; i++) history.redoState()
    })
    await page.evaluate(async () => {
        await window.nseFlushTest!.flusher.flush({ strict: true })
    })
    await page.keyboard.press('Shift+H')
    const list = page.locator('[data-history-surface="dialog"] [data-history-list]')
    await expect(list.getByRole('row', { name: /^Redid 4 steps/ })).toBeVisible()
    await expect(list.getByRole('row', { name: /^Undid 4 steps/ })).toBeVisible()
    const group = list.getByRole('row', { name: /^Changed Initial Life/ })
    await group.click()
    await group.locator('[data-history-disclosure]').click()
    await expect(group).toHaveAttribute('aria-selected', 'true')
    await list
        .getByRole('row', { name: /^Undid 4 steps/ })
        .locator('[data-history-disclosure]')
        .click()
    await expect(list.getByRole('row', { name: /^Undo · Changed BPM/ })).toBeVisible()
})

test('the change controls fit a zoomed dock and stay focusable in forced colors', async ({
    page,
}) => {
    await boot(page)
    await seedNotes(page)
    await page
        .locator('[data-workspace-dock="right"]')
        .getByRole('tab', { name: 'History', exact: true })
        .click()
    // A 1600px display at 200% browser zoom has an 800 CSS-pixel viewport.
    await page.setViewportSize({ width: 800, height: 450 })
    await setLocale(page, 'fr')
    await page.emulateMedia({ forcedColors: 'active' })
    await expect(page.locator('[data-peek-main]')).toBeInViewport({ ratio: 1 })
    await expect(page.locator('[data-peek-navigation]')).toBeInViewport({ ratio: 1 })
    for (const direction of ['down', 'up']) {
        const arrow = page.locator(`[data-change-arrow="${direction}"]`)
        await expect(arrow.locator('svg')).toBeVisible()
        await arrow.focus()
        await expect(arrow).toBeFocused()
    }
})

test('same-beat event moves retain old glyphs and Show Change reaches their actual lanes', async ({
    page,
}) => {
    await boot(page)
    await page.evaluate(async () => {
        const { fixtures, history, view, settings } = window.editorTest
        const { createState } = await import('/src/state/index.ts')
        const before = structuredClone(fixtures.events)
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Events',
            ),
            createState(before, 0),
        )
        const after = structuredClone(before)
        after.timeScales[0]!.editorLane = 30
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Moved event',
            ),
            createState(after, 0),
        )
        view.time = 2.25
        settings.maxScrollX = 64
    })
    await previewLatest(page)
    const ghosts = await page.evaluate(async () => {
        const { changeMarks } = await import('/src/editor/history/changes.ts')
        return changeMarks.value!.ghosts.map(({ entity }) => ({
            type: entity.type,
            lane: 'editorLane' in entity ? entity.editorLane : undefined,
        }))
    })
    expect(ghosts).toEqual([{ type: 'timeScale', lane: 8 }])
    await page.evaluate(async () => {
        ;(await import('/src/editor/history/changes.ts')).showNearestChange()
    })
    await expect.poll(() => page.evaluate(() => window.editorTest.view.lane)).toBeGreaterThan(20)
})

test('narrow French history keeps removed and damaged reasons readable', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await boot(page)
    await page.evaluate(async () => {
        const { settings } = window.editorTest
        settings.locale = 'fr'
        const { storageWorker } = await import('/src/local/start.ts')
        const { damagedEntries, keyOf } = await import('/src/editor/history/selection.ts')
        const entries = [1, 2].map((seq) => ({
            sessionId: 'evidence',
            seq,
            time: Date.now() - seq * 1000,
            kind: 'edit' as const,
            step: window.editorTest.historySteps.editStep(
                window.editorTest.historySteps.futureFixtureOperation(
                    'unavailable-localized',
                    {},
                    seq === 1
                        ? 'Déplacement de nombreuses notes sur plusieurs voies'
                        : 'Modification du tempo',
                ),
            ),
            kept: false,
            snapshot: '00',
            dirty: false,
            noteCount: 5,
        }))
        damagedEntries.value = new Set([keyOf(entries[1]!)])
        const worker = storageWorker as unknown as {
            call: (name: string, ...args: unknown[]) => Promise<unknown>
        }
        const call = worker.call.bind(worker)
        worker.call = async (name, ...args) => {
            const result = await call(name, ...args)
            return name === 'readTimeline' ? { ...(result as object), entries } : result
        }
    })
    await page.keyboard.press('Shift+H')
    const flags = page.locator('[data-history-surface="dialog"] [data-history-flag]')
    await expect(flags).toHaveCount(2)
    const sizes = await flags.evaluateAll((flags) =>
        flags.map((flag) => {
            const text = flag.lastElementChild!
            const row = flag.closest('[role="row"]')!.getBoundingClientRect()
            const box = text.getBoundingClientRect()
            return {
                inside: box.top >= row.top && box.bottom <= row.bottom,
                fits: text.scrollWidth <= text.clientWidth,
            }
        }),
    )
    expect(sizes).toEqual([
        { inside: true, fits: true },
        { inside: true, fits: true },
    ])
})

test('composed stages outline attached ticks and zero-width placeholders', async ({ page }) => {
    await boot(page)
    await page.evaluate(async () => {
        const { fixtures, history, view, settings } = window.editorTest
        const { createState } = await import('/src/state/index.ts')
        const before = structuredClone(fixtures.events)
        const base = fixtures.notes.slides[0]![0]!
        before.cameraEvents = []
        before.stageMaskEvents = []
        before.stageStyleEvents = []
        before.stageTransformEvents = []
        before.timeScales = []
        before.stagePivotEvents = before.stagePivotEvents
            .slice(0, 1)
            .map((event) => ({ ...event, beat: 0, pivotLane: 4 }))
        before.slides = [
            [
                { ...base, beat: 2, size: 4 },
                { ...base, beat: 4, size: 0, isAttached: true, noteType: 'forceTick' },
                { ...base, beat: 6, size: 4, left: -3 },
            ],
        ]
        before.slides.push([{ ...base, beat: 5, left: 3, size: 0, noteType: 'forceTick' }])
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Composed slide',
            ),
            createState(before, 0),
        )
        const after = structuredClone(before)
        after.slides[0]![1]!.isCritical = true
        after.slides[1]![0]!.isCritical = true
        after.slides[0]![0]!.connectorEase = 'inQuad'
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Changed tick and connector',
            ),
            createState(after, 0),
        )
        view.layout = 'composed'
        view.time = 3.5
        settings.width = 16
        settings.pps = 160
    })
    await previewLatest(page)
    const result = await page.evaluate(async () => {
        const { history } = window.editorTest
        const { changeMarks } = await import('/src/editor/history/changes.ts')
        const { getComposedLayout } = await import('/src/editor/composedView.ts')
        const { changeShape } = await import('/src/editor/canvas/changeGeometry.ts')
        const state = history.state.value
        const tick = changeMarks.value!.rings.find(
            ({ entity }) =>
                entity.type === 'note' && entity.noteType === 'forceTick' && entity.isAttached,
        )!.entity
        const composed = getComposedLayout(state)!
        return {
            shape: changeShape(
                { state, ups: 2, composed } as Parameters<typeof changeShape>[0],
                tick,
            ),
            storedSize: 'size' in tick ? tick.size : null,
            effective: composed.hitbox(tick)?.w,
            marks: changeMarks.value!.rings.length,
        }
    })
    expect(result.storedSize).toBe(4)
    expect(result.effective).toBeGreaterThan(0)
    expect(result.shape?.kind).toBe('diamond')
    expect(result.shape?.points).toHaveLength(4)
    expect(result.marks).toBe(3)
})

test('Show Change reaches a removed event outside the visible lanes', async ({ page }) => {
    await boot(page)
    await page.evaluate(async () => {
        const { fixtures, history, view, settings } = window.editorTest
        const { createState } = await import('/src/state/index.ts')
        const before = structuredClone(fixtures.events)
        before.timeScales = [{ ...before.timeScales[0]!, editorLane: -30 }]
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Off-lane event',
            ),
            createState(before, 0),
        )
        history.pushState(
            window.editorTest.historySteps.nativeOperation(
                { id: 'nse.externalChange', data: {} },
                'Removed off-lane event',
            ),
            createState({ ...before, timeScales: [] }, 0),
        )
        view.time = 2.25
        view.lane = 0
        settings.maxScrollX = 64
    })
    await previewLatest(page)
    await page.evaluate(async () => {
        const { showNearestChange } = await import('/src/editor/history/changes.ts')
        showNearestChange()
    })
    await expect.poll(() => page.evaluate(() => window.editorTest.view.lane)).toBe(-30)
})
