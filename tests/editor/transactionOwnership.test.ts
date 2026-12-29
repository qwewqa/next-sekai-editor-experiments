import assert from 'node:assert/strict'
import test from 'node:test'
import type { BpmObject } from '../../src/chart/bpm'
import type { NoteObject } from '../../src/chart/note'
import { pushState, redoState, resetStates, state, undoState } from '../../src/history/stack'
import type { State } from '../../src/state'
import type { NoteEntity } from '../../src/state/entities/slides/note'
import { addBpm, replaceBpm } from '../../src/state/mutations/bpm'
import { removeNote, replaceNote } from '../../src/state/mutations/slides/note'
import { createTransaction } from '../../src/state/transaction'
import { initialStep, nativeOperation, originOperation } from '../helpers/historySteps'
import { chartState, note } from './chartFixture'

// Publish through the undo stack so the source store is frozen as it is in the editor.
const openChart = (slides: NoteObject[][], bpms: BpmObject[] = [{ beat: 0, bpm: 120 }]) => {
    const source = chartState(slides, { bpms })
    resetStates(
        { isDirty: false, state: source, step: initialStep(originOperation('import')) },
        'import',
    )
    return source
}

const sameItems = (actual: Iterable<unknown>, original: unknown[]) => {
    const items = [...actual]
    assert.equal(items.length, original.length)
    for (const [i, item] of items.entries()) assert.equal(item, original[i])
}

test('editing guides at the same beat reuses one bucket and preserves undo history', () => {
    const anchor = { noteType: 'anchor', connectorType: 'guide' } as const
    const source = openChart(
        Array.from({ length: 24 }, () => [
            note(4, -4, anchor),
            note(6, -4, { noteType: 'anchor', isAttached: true }),
            note(8, 4, anchor),
        ]),
    )
    const slides = [...source.store.slides.note.values()]
    const originals = slides.map((slide) => [...slide])
    const buckets = Object.values(source.store.grid).flatMap((map) =>
        [...map].map(([key, bucket]) => ({ map, key, bucket, contents: [...bucket] })),
    )
    const tx = createTransaction(source)
    const moveHead = (slide: NoteEntity[]) =>
        replaceNote(tx, slide[0]!, { ...slide[0]!, left: -3 })[0]!
    const first = moveHead(slides[0]!)
    const bucket = tx.store.grid.note.get(4)
    assert.ok(bucket)
    const rest = slides.slice(1).map(moveHead)
    assert.equal(tx.store.grid.note.get(4), bucket)
    const committed = tx.commit([first, ...rest])

    for (const { map, key, bucket, contents } of buckets) {
        assert.equal(map.get(key), bucket)
        sameItems(bucket, contents)
    }
    sameItems(source.store.slides.note.values(), slides)
    for (const [i, slide] of slides.entries()) sameItems(slide, originals[i]!)
    const connectors = [...committed.store.slides.connector.values()].flat()
    assert.equal(connectors.length, 24)
    for (const connector of connectors) {
        assert.deepEqual([connector.head.beat, connector.tail.beat], [4, 8])
        for (let beat = 4; beat <= 8; beat++)
            assert.ok(committed.store.grid.connector.get(beat)?.has(connector))
    }
    const lanes = (s: State, index: number) =>
        [...s.store.slides.note.values()].map((slide) => slide[index]!.left)
    assert.deepEqual(lanes(committed, 0), Array(24).fill(-3))
    assert.deepEqual(lanes(committed, 1), Array(24).fill(0.5))

    const operation = nativeOperation(
        {
            id: 'nse.property.set',
            data: {
                subject: 'note',
                changed: { note: slides.length },
                assignments: [
                    {
                        field: 'left',
                        before: { mode: 'uniform', value: -4 },
                        after: { mode: 'uniform', value: -3 },
                    },
                ],
            },
        },
        'Set Left to -3',
    )
    assert.ok(pushState(operation, committed))
    undoState()
    assert.deepEqual(lanes(state.value, 0), Array(24).fill(-4))
    redoState()
    assert.deepEqual(lanes(state.value, 0), Array(24).fill(-3))
})

test('reusing or forking a transaction leaves earlier slides, selections and BPMs intact', () => {
    const source = openChart([[note(4, -4), note(6, -4, { isAttached: true }), note(8, 4)]])
    const [id, original] = [...source.store.slides.note][0]!
    // Keep the order of maps and buckets in the comparison.
    const snapshot = (s: State) =>
        JSON.stringify(
            [s.store.grid, s.store.slides, s.bpms, s.selectedEntities],
            (_, value: unknown) =>
                value instanceof Map || value instanceof Set ? [...value] : value,
        )
    const before = snapshot(source)
    const tx = createTransaction(source)
    const fork = createTransaction(source)
    const head = original[0]!
    const first = tx.commit([...replaceNote(tx, head, { ...head, left: -2 }), original[1]!])
    const firstBefore = snapshot(first)
    addBpm(tx, { beat: 5, bpm: 60 })
    const second = tx.commit(first.selectedEntities)
    const secondBefore = snapshot(second)
    const moved = second.store.slides.note.get(id)![0]!
    const third = tx.commit(replaceNote(tx, moved, { ...moved, left: -1 }))
    const forked = fork.commit(replaceNote(fork, head, { ...head, left: -5 }))

    assert.equal(snapshot(source), before)
    assert.equal(snapshot(first), firstBefore)
    assert.equal(snapshot(second), secondBefore)
    assert.notEqual(first.store.slides.note, second.store.slides.note)
    assert.notEqual(second.store.slides.note, third.store.slides.note)
    assert.notEqual(first.store.grid.note, second.store.grid.note)
    assert.notEqual(second.store.grid.note, third.store.grid.note)

    const versions = [source, first, second, third, forked]
    const left = (s: State, index: number) => s.store.slides.note.get(id)![index]!.left
    assert.deepEqual(
        versions.map((s) => left(s, 0)),
        [-4, -2, -2, -1, -5],
    )
    assert.deepEqual(
        versions.map((s) => s.bpms.length),
        [1, 1, 2, 2, 1],
    )
    for (const [s, expected] of [
        [first, 1],
        [second, 4 / 7],
        [third, 8 / 7],
    ] as const) {
        const actual = left(s, 1)
        assert.ok(Math.abs(actual - expected) < 5e-13, `${actual} instead of ${expected}`)
    }
})

const fourNotes = () => openChart([[note(3, -4)], [note(5)], [note(7, 3)], [note(9, -2)]])

test('rejecting stale edits preserves the pending replacement and its grid bucket', () => {
    const source = fourNotes()
    const original = [...source.store.slides.note.values()][0]![0]!
    const tx = createTransaction(source)
    const replacement = replaceNote(tx, original, { ...original, left: -3 })[0]!
    const bucket = tx.store.grid.note.get(3)!
    assert.throws(
        () => replaceNote(tx, original, { ...original, left: -2 }),
        /Unexpected note not found/,
    )
    assert.throws(() => removeNote(tx, original), /Unexpected note not found/)
    assert.equal(tx.store.grid.note.get(3), bucket)
    sameItems(bucket, [replacement])
    const committed = tx.commit([replacement])
    assert.ok(source.store.grid.note.get(3)!.has(original))
    assert.equal(committed.store.slides.note.get(original.slideId)![0], replacement)
})

test('replacing same-beat BPMs across two commits keeps their order and identity', () => {
    const source = openChart(
        [],
        [
            { beat: 0, bpm: 120 },
            { beat: 4, bpm: 90 },
            { beat: 4, bpm: 180 },
        ],
    )
    const [a, b] = [...source.store.grid.bpm.get(4)!]
    assert.ok(a && b)
    const tx = createTransaction(source)
    const replacement = replaceBpm(tx, a, { ...a, bpm: 100 })[0]!
    const first = tx.commit([])
    replaceBpm(tx, b, { ...b, bpm: 200 })
    const second = tx.commit([])
    const values = (s: State) => [...s.store.grid.bpm.get(4)!].map((entity) => entity.bpm)
    assert.deepEqual(values(source), [90, 180])
    assert.deepEqual(values(first), [100, 180])
    assert.deepEqual(values(second), [100, 200])
    assert.equal([...second.store.grid.bpm.get(4)!][0], replacement)
})

test('a retained note map sees staged edits and stops following edits after commit', () => {
    const source = fourNotes()
    const slides = [...source.store.slides.note.values()]
    const [a, b, c] = slides.map((slide) => slide[0]!)
    assert.ok(a && b && c)
    const tx = createTransaction(source)
    const retained = tx.store.slides.note
    const iterator = retained.values()
    replaceNote(tx, a, { ...a, left: -10 })
    assert.equal(retained.get(a.slideId)![0]!.left, -10)
    assert.equal(retained.size, 4)
    assert.equal(iterator.next().value![0]!.left, -10)
    const replacement = replaceNote(tx, b, { ...b, left: -20 })[0]!
    removeNote(tx, c)
    assert.equal(iterator.next().value![0]!.left, -20)
    assert.equal(retained.size, 3)
    const visited: number[] = []
    retained.forEach((notes, id, map) => {
        assert.equal(map, retained)
        visited.push(notes[0]!.left)
        if (id === a.slideId) replaceNote(tx, replacement, { ...replacement, left: -30 })
    })
    assert.deepEqual(visited, [-10, -30, -2])

    const first = tx.commit([]).store.slides.note
    assert.notEqual(first, retained)
    const published = Map.prototype.get.call(first, a.slideId) as NoteEntity[]
    assert.equal(published[0]!.left, -10)
    replaceNote(tx, published[0]!, { ...published[0]!, left: -40 })
    assert.equal(retained.get(a.slideId)![0]!.left, -10)
    const second = tx.commit([]).store.slides.note
    assert.equal(first.get(a.slideId)![0]!.left, -10)
    assert.equal(second.get(a.slideId)![0]!.left, -40)
    assert.equal(source.store.slides.note.get(a.slideId)![0], a)
    assert.ok(source.store.slides.note.has(c.slideId))
})
