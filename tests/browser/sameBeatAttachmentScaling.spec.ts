import { expect, test } from '@playwright/test'
import { openEditor } from './editorFixture'

test.beforeEach(({ page }) => openEditor(page))

for (const mode of ['endpoint', 'body', 'mixed-stage'] as const)
    test(`Scale Elevation follows a same-beat attached ${mode} handle and preserves raw edits`, async ({
        page,
    }) => {
        await page.evaluate(async (mode) => {
            const { fixtures, show, history, settings } = window.editorTest
            const note = fixtures.interaction.slides[0]![0]!
            show(
                {
                    ...fixtures.interaction,
                    isDynamicStages: true,
                    stageTransformEvents: [
                        {
                            ...fixtures.events.stageTransformEvents[0]!,
                            stageId: 2 as never,
                            beat: 0,
                            elevation: 4,
                        },
                    ],
                    slides: [
                        [
                            {
                                ...note,
                                beat: 2,
                                left: -3,
                                size: 1,
                                elevation: 0,
                                connectorEase: 'inQuad',
                            },
                            { ...note, beat: 2, left: 99, size: 1, elevation: 1, isAttached: true },
                            {
                                ...note,
                                stageId: 2 as never,
                                beat: 2,
                                left: 3,
                                size: 1,
                                elevation: 4,
                            },
                        ],
                    ],
                },
                2,
            )
            settings.maxLane = 0
            Object.assign(settings, { elevationSnap: 0 })
            settings.elevationEditorSideBySide = 'allow'
            const source = history.state.value
            const notes = [...source.store.slides.note.values()].flat()
            const controls = [
                ...new Set(
                    [...source.store.grid.stageTransformEventJoint.values()].flatMap((set) => [
                        ...set,
                    ]),
                ),
            ]
            history.replaceState({
                ...source,
                selectedEntities:
                    mode === 'body'
                        ? notes
                        : mode === 'mixed-stage'
                          ? [...notes.slice(0, 2), ...controls]
                          : notes.slice(0, 2),
            })
            const { openElevationEditor } = await import('/src/editor/elevation/state.ts')
            openElevationEditor(2)
        }, mode)
        await expect(page.locator('.elevation-canvas')).toBeVisible()
        // After the opening fit, a zoom where drags are long.
        await page.evaluate(async () => {
            const { elevationViewport } = await import('/src/editor/elevation/viewport.ts')
            Object.assign(elevationViewport, { center: 3, scale: 100 })
        })
        const points = await page.evaluate(async (mode) => {
            const { elevationLayout } = await import('/src/editor/elevation/scene.ts')
            const { elevationBounds } = await import('/src/editor/elevation/viewport.ts')
            const layout = elevationLayout.value
            const row = layout.rows.find((row) => row.note.isAttached)!
            const target = mode === 'endpoint' ? 4 : mode === 'body' ? 3 : 11 / 3
            return {
                from: { x: elevationBounds.x + row.x, y: elevationBounds.y + row.y },
                to: { x: elevationBounds.x + row.x, y: elevationBounds.y + layout.yAt(target) },
                target,
            }
        }, mode)
        await page.mouse.move(points.from.x, points.from.y)
        await page.evaluate(async () => {
            const { scaleElevation } = await import('/src/editor/commands/scaleSelection/index.ts')
            void scaleElevation.execute()
        })
        const panel = page.locator('.scaling-panel')
        await expect(panel).toBeVisible()
        const drag = async () => {
            await page.mouse.move(points.from.x, points.from.y)
            await page.mouse.down()
            await page.mouse.move(points.to.x, points.to.y, { steps: 6 })
            await page.mouse.up()
        }
        const summary = () =>
            page.evaluate(async () => {
                const { history } = window.editorTest
                const { getPreviewState } = await import('/src/preview/edit.ts')
                const { elevationNotes } = await import('/src/editor/elevation/scene.ts')
                const { scalingSession } =
                    await import('/src/editor/commands/scaleSelection/session.ts')
                const draft = getPreviewState(history.state.value)
                return {
                    raw: [...draft.store.slides.note.values()].flat().map((note) => note.elevation),
                    stored: [...history.state.value.store.slides.note.values()]
                        .flat()
                        .map((note) => note.elevation),
                    displayed: elevationNotes.value.find((row) => row.note.isAttached)!.elevation,
                    factor: scalingSession.value?.factor,
                    stage: [...draft.store.grid.stageTransformEventJoint.values()][0]!
                        .values()
                        .next().value!.elevation,
                }
            })
        await drag()
        const preview = await summary()
        const expected = mode === 'endpoint' ? [0, 2, 4] : mode === 'body' ? [1, 2, 5] : [1, 2, 4]
        // Real pointer coordinates are rounded to browser subpixels.
        preview.raw.forEach((value, index) => expect(value).toBeCloseTo(expected[index]!, 2))
        expect(preview.stored).toEqual([0, 1, 4])
        expect(preview.displayed).toBeCloseTo(points.target, 2)
        expect(preview.factor).toBeCloseTo(mode === 'endpoint' ? 2 : 1, 2)
        expect(preview.stage).toBeCloseTo(mode === 'mixed-stage' ? 5 : 4, 2)
        await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
        expect((await summary()).stored).toEqual([0, 1, 4])
        await page.mouse.move(points.from.x, points.from.y)
        await page.evaluate(async () => {
            const { scaleElevation } = await import('/src/editor/commands/scaleSelection/index.ts')
            void scaleElevation.execute()
        })
        await expect(panel).toBeVisible()
        await drag()
        await panel.getByRole('button', { name: 'Apply', exact: true }).click()
        expect((await summary()).stored).toEqual(preview.raw)
        await page.evaluate(async () => {
            const { undoState } = await import('/src/history/index.ts')
            undoState()
        })
        expect((await summary()).stored).toEqual([0, 1, 4])
    })
