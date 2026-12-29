import { expect, test } from '@playwright/test'
import { openEditor } from './editorFixture'

const cases = [
    { tool: 'cameraEvent', start: [0, 2], end: [1, 3], operation: 'move' },
    { tool: 'cameraEvent', start: [6, 2], end: [5, 2], operation: 'resize' },
    { tool: 'stageMaskEvent', start: [0, 2.5], end: [1, 3.5], operation: 'move' },
    { tool: 'stageMaskEvent', start: [5, 2.5], end: [4, 2.5], operation: 'resize' },
    { tool: 'stagePivotEvent', start: [-3, 3], end: [-2, 4], operation: 'move' },
    { tool: 'stageStyleEvent', start: [-8, 3.5], end: [-7, 4.5], operation: 'move' },
    { tool: 'stageTransformEvent', start: [7, 4], end: [8, 5], operation: 'move' },
] as const

test('moving and resizing events previews immediately, keeps time and cancels cleanly', async ({
    page,
}) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await openEditor(page)

    for (const scenario of cases)
        await test.step(`${scenario.tool} ${scenario.operation}`, async () => {
            const result = await page.evaluate(async (scenario) => {
                const { history, view, point, show, fixtures, nextTick } = window.editorTest
                const { tools } = await import('/src/editor/tools/index.ts')
                const { getPreviewState, previewEdit } = await import('/src/preview/edit.ts')
                const { isInRaisedChain, raisedChains } =
                    await import('/src/editor/canvas/ordering.ts')
                show(fixtures.events, 3)
                view.cursorTime = 3.125
                await nextTick()

                const tool = tools[scenario.tool]
                const modifiers = { ctrl: false, shift: false }
                const start = point(scenario.start[0], scenario.start[1])
                const end = point(scenario.end[0], scenario.end[1])
                const serialize = (value: unknown) =>
                    JSON.stringify(value, (_, item: unknown) =>
                        item instanceof Map ? [...item.entries()] : item,
                    )

                await tool.tap!(start.x, start.y, modifiers)
                const tapTime = view.cursorTime
                const selectedType = history.state.value.selectedEntities[0]?.type
                const started = tool.dragStart!(start.x, start.y, modifiers)
                const source = history.state.value
                tool.dragUpdate!(end.x, end.y, modifiers)
                const preview = getPreviewState(source)
                const previewStore = serialize(preview.store)
                const updatedTime = view.cursorTime
                // Selecting the moved joint raises the preview's lines of its chain.
                const chains = raisedChains(new Set(preview.selectedEntities))
                const lines = preview.store.grid[`${scenario.tool}Connection`]
                const raisesLines = [...lines.values()].some((set) =>
                    [...set].some((line) => isInRaisedChain(chains, line)),
                )
                const during = {
                    changed: preview.store !== source.store,
                    sourceUnchanged: history.state.value === source,
                    canUndo: history.canUndo.value,
                    beat: preview.selectedEntities[0]?.beat,
                    memoized: getPreviewState(source) === preview,
                    raisesLines,
                }

                tool.dragUpdate!(end.x, end.y, modifiers)
                const pendingEdit = previewEdit.value
                tool.dragCancel!()
                const cancelled = {
                    cleared: previewEdit.value === undefined,
                    original: getPreviewState(source) === source,
                    sourceUnchanged: history.state.value === source,
                    canUndo: history.canUndo.value,
                }
                // The previous callback may still exist when cancelled. It must own
                // its inputs and remain safe after the tool clears its active drag.
                const capturedPreview = serialize(pendingEdit?.resolve().store) === previewStore

                tool.dragStart!(start.x, start.y, modifiers)
                tool.dragUpdate!(end.x, end.y, modifiers)
                await tool.dragEnd!(end.x, end.y, modifiers)
                const committed = {
                    matchingStore: serialize(history.state.value.store) === previewStore,
                    cleared: previewEdit.value === undefined,
                    canUndo: history.canUndo.value,
                    time: view.cursorTime,
                }
                history.undoState()
                const undoStore = history.state.value.store === source.store
                const empty = point(0, 10)
                await tool.tap!(empty.x, empty.y, modifiers)

                return {
                    started,
                    selectedType,
                    tapTime,
                    updatedTime,
                    during,
                    cancelled,
                    capturedPreview,
                    committed,
                    undoStore,
                    creationTime: view.cursorTime,
                }
            }, scenario)

            expect(result).toEqual({
                started: true,
                selectedType: `${scenario.tool}Joint`,
                tapTime: 3.125,
                updatedTime: 3.125,
                during: {
                    changed: true,
                    sourceUnchanged: true,
                    canUndo: false,
                    beat: scenario.end[1],
                    memoized: true,
                    raisesLines: true,
                },
                cancelled: { cleared: true, original: true, sourceUnchanged: true, canUndo: false },
                capturedPreview: true,
                committed: { matchingStore: true, cleared: true, canUndo: true, time: 3.125 },
                undoStore: true,
                creationTime: 3.125,
            })
            expect(errors).toEqual([])
        })
})
