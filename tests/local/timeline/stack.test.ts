import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorld } from '../../../src/local/testing/world'
import type { State } from '../../../src/state'
import { editStep, futureFixtureOperation } from '../../helpers/historySteps'
import { openPage, type Page } from '../flush/harness'
import { replayed, storedStack } from './helpers'
import { assertStack, beginStack, checkSingleBlockRewrites, cross } from './stackChecks'

// The stored stack through the flush: it equals replay of the stored entries,
// within a window of at most 1,000 slots that always includes the index, and a flush rewrites
// only the blocks it touches.

/** A seeded run of pushes, undos and redos, as the undo stack emits them. */
const drive = (page: Page, seed: number, steps: number, [a, b]: readonly [State, State]) => {
    let random = seed
    const next = () => (random = (random * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
    const live = page.flusher.liveStack(page.flusher.session!)!
    let length = live.end
    let index = live.index
    for (let i = 0; i < steps; i++) {
        const roll = next()
        if (roll < 0.25 && index > 0) {
            index--
            cross(page, 'undo', index % 2 ? b : a)
        } else if (roll < 0.4 && index < length - 1) {
            index++
            cross(page, 'redo', index % 2 ? b : a)
        } else {
            index++
            length = index + 1
            page.flusher.append(
                { kind: 'edit', step: editStep(futureFixtureOperation(`Edit ${i}`)) },
                index % 2 ? b : a,
                true,
            )
        }
    }
}

test('the stored stack equals replay through edits, undos, redos and dropped redo branches', async () => {
    for (const seed of [1, 2, 3]) {
        const world = createWorld({ seed })
        const page = await openPage(world, world.tab('a'))
        const { session, a, b } = beginStack(page, 1)
        for (let round = 0; round < 6; round++) {
            drive(page, seed * 100 + round, 40 + round * 30, [a, b])
            await page.flusher.flush()
            assert.deepEqual(page.errors, [])
            assertStack(world, session.id)
        }
    }
})

test('after a long undo and a push, the window is the newest 1,000 slots of the replayed stack', async () => {
    const world = createWorld({ seed: 4 })
    const page = await openPage(world, world.tab('a'))
    const { session, a, b } = beginStack(page, 2000)
    await page.flusher.flush()
    assert.deepEqual(storedStack(world, session.id).window, {
        base: 1000,
        length: 1000,
        index: 1999,
    })
    // As far back as the tab's stack reaches: 999 undos, to slot 1,000.
    for (let i = 1998; i >= 1000; i--) cross(page, 'undo', i % 2 ? b : a)
    await page.flusher.flush()
    assert.deepEqual(page.errors, [])
    assert.deepEqual(storedStack(world, session.id).window, {
        base: 1000,
        length: 1000,
        index: 1000,
    })
    assertStack(world, session.id)
    // A push there: the tab's stack holds 2 slots; the window is the newest 1,000 replayed slots.
    page.flusher.append({ kind: 'edit', step: editStep(futureFixtureOperation('After')) }, b, true)
    await page.flusher.flush()
    assert.deepEqual(page.errors, [])
    assert.deepEqual(storedStack(world, session.id).window, { base: 2, length: 1000, index: 1001 })
    assertStack(world, session.id)
})

test("a 2,500-step stack's flush rewrites only the block it touches", async () => {
    await checkSingleBlockRewrites(2_500)
})

test('an undo onto a slot not loaded is stored by its root, with the stack', async () => {
    const world = createWorld({ seed: 6 })
    const page = await openPage(world, world.tab('a'))
    const { session, a, b } = beginStack(page, 1)
    page.flusher.append({ kind: 'edit', step: editStep(futureFixtureOperation('B')) }, b, true)
    page.flusher.append({ kind: 'edit', step: editStep(futureFixtureOperation('A')) }, a, true)
    await page.flusher.flush()
    const [first, second] = replayed(world, session.id).slots
    cross(page, 'undo', second!.snapshot)
    cross(page, 'undo', a)
    cross(page, 'redo', second!.snapshot)
    await page.flusher.flush()
    assert.deepEqual(page.errors, [])
    assertStack(world, session.id)
    assert.equal(replayed(world, session.id).index, 1)
    assert.ok(first)
})
