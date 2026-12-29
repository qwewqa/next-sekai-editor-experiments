import assert from 'node:assert/strict'
import { checkStored } from '../../../src/local/testing/invariants'
import { createWorld, type World } from '../../../src/local/testing/world'
import { stackMismatches, storedWindow } from '../../../src/local/timeline'
import type { State } from '../../../src/state'
import { editStep, futureFixtureOperation } from '../../helpers/historySteps'
import { openPage, type Page } from '../flush/harness'
import { goldenChart, stateOf } from '../records/charts'
import { beginIn } from '../startup/harness'
import { replayed, storedStack, widen } from './helpers'

/** Fills `length` slots, including the initial state. Reuses two states for long histories. */
export const beginStack = (page: Page, length: number) => {
    const a = stateOf(goldenChart())
    const b = widen(a)
    const session = beginIn(page, a)
    for (let i = 1; i < length; i++)
        page.flusher.append(
            { kind: 'edit', step: editStep(futureFixtureOperation(`Edit ${i}`)) },
            i % 2 ? b : a,
            true,
        )
    return { session, a, b }
}

/** Check the stored slots and window against replay of the session's entries. */
export const assertStack = (world: World, sessionId: string) => {
    const stored = storedStack(world, sessionId)
    const expected = replayed(world, sessionId)
    assert.deepEqual(stackMismatches(stored, expected), [])
    assert.deepEqual(stored.window, storedWindow(expected.slots.length, expected.index))
    assert.deepEqual(checkStored(world.memory), [])
}

/** Appends an undo or redo across the current step on the live stack. */
export const cross = (page: Page, kind: 'undo' | 'redo', state: State | Uint8Array) => {
    const live = page.flusher.liveStack(page.flusher.session!)!
    const step = live.at(live.index + (kind === 'redo' ? 1 : 0))!.step
    page.flusher.append({ kind, step }, state, true)
}

export const checkSingleBlockRewrites = async (steps: number) => {
    const world = createWorld({ seed: 5 })
    const page = await openPage(world, world.tab('a'))
    const { session, a, b } = beginStack(page, steps)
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
}
