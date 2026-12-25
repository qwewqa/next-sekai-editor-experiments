import assert from 'node:assert/strict'
import test from 'node:test'
import { checkStored } from '../../../src/local/testing/invariants'
import { createWorld, type World } from '../../../src/local/testing/world'
import { stackMismatches, storedWindow } from '../../../src/local/timeline'
import type { State } from '../../../src/state'
import { editStep, futureFixtureOperation, originOperation } from '../../helpers/historySteps'
import { openPage, testId, type Page } from '../flush/harness'
import { goldenChart, stateOf } from '../records/charts'
import { replayed, storedStack, widen } from './helpers'

const begin = (page: Page, state: State) =>
    page.flusher.begin({
        id: testId(),
        docId: testId(),
        origin: 'import',
        state,
        operation: originOperation('import'),
        dirty: false,
    })

const assertStack = (world: World, sessionId: string) => {
    const stored = storedStack(world, sessionId)
    const expected = replayed(world, sessionId)
    assert.deepEqual(stackMismatches(stored, expected), [])
    assert.deepEqual(stored.window, storedWindow(expected.slots.length, expected.index))
    assert.deepEqual(checkStored(world.memory), [])
}

const cross = (page: Page, kind: 'undo' | 'redo', state: State | Uint8Array) => {
    const live = page.flusher.liveStack(page.flusher.session!)!
    const step = live.at(live.index + (kind === 'redo' ? 1 : 0))!.step
    page.flusher.append({ kind, step }, state, true)
}

test("a 20,000-step stack's flush rewrites only the block it touches", async () => {
    const world = createWorld({ seed: 5 })
    const page = await openPage(world, world.tab('a'))
    const a = stateOf(goldenChart())
    const b = widen(a)
    const session = begin(page, a)
    for (let i = 1; i < 20_000; i++)
        page.flusher.append(
            { kind: 'edit', step: editStep(futureFixtureOperation(`Edit ${i}`)) },
            i % 2 ? b : a,
            true,
        )
    await page.flusher.flush()
    assertStack(world, session.id)
    const blocks = () => page.reports.at(-1)?.stats.rowsByStore.stackBlocks ?? 0
    for (let i = 0; i < 5; i++) {
        page.flusher.append(
            { kind: 'edit', step: editStep(futureFixtureOperation('One more')) },
            i % 2 ? a : b,
            true,
        )
        await page.flusher.flush()
        assert.equal(blocks(), 1)
    }
    cross(page, 'undo', a)
    await page.flusher.flush()
    assert.equal(blocks(), 0)
    assertStack(world, session.id)
})
