import assert from 'node:assert/strict'
import test from 'node:test'
import type { State } from '../../src/state'
import { makeVertical } from '../../src/state/operations/makeVertical'
import { canMakeVertical } from '../../src/state/operations/makeVerticalValues'
import { getMaterializedNotePositions } from '../../src/state/operations/notePositions'
import { scaleSelection } from '../../src/state/operations/scaleSelection'
import { getSplitHoldNotes, splitHold } from '../../src/state/operations/splitHold'
import { chartState, note } from './chartFixture'

const slides = (source: State) => [...source.store.slides.note.values()]

test('Split Slide detaches disrupted ticks and leaves a complete interval attached', () => {
    const source = chartState([
        [
            note(0, -4, { elevation: 2, connectorEase: 'inQuad' }),
            note(1, -4, { elevation: 9, isAttached: true }),
            note(2, -4, { elevation: 9, isAttached: true }),
            note(4, 4, { size: 4, elevation: 4 }),
            note(5, -4, { elevation: 9, isAttached: true }),
            note(6, 2, { elevation: 6 }),
        ],
    ])
    const original = slides(source)[0]!
    const positions = getMaterializedNotePositions(source, original)
    const after = slides(splitHold(source, [original[1]!])).flat()
    assert.deepEqual(
        after
            .filter(({ beat }) => beat === 1 || beat === 2)
            .map(({ left, size, elevation }) => ({ left, size, elevation })),
        [positions.get(original[1]!), positions.get(original[2]!)],
    )
    assert.deepEqual(
        after.map((n) => n.isAttached),
        [false, false, false, false, true, false],
    )
    assert.deepEqual(
        original.map((n) => n.isAttached),
        [false, true, true, false, true, false],
    )
})

test('new heads inherit connector segment settings and keep equal-beat order', () => {
    const source = chartState([
        [
            note(4, -4, {
                elevation: 0,
                connectorType: 'guide',
                connectorStyle: 'green',
                connectorLayer: 'under',
            }),
            note(4, -4, { elevation: 1 }),
            note(4, -4, {
                elevation: 2,
                isConnectorSeparator: true,
                connectorType: 'damage',
                connectorStyle: 'purple',
            }),
            note(4, -4, { elevation: 3 }),
            note(4, -4, { elevation: 4 }),
        ],
    ])
    const original = slides(source)[0]!
    const split = splitHold(source, [original[0]!, original[2]!])
    const pieces = slides(split).map((slide) => slide.map((n) => n.elevation))
    assert.deepEqual(pieces, [[0], [1, 2], [3, 4]])
    const connectors = [...split.store.slides.connector.values()].flat()
    assert.deepEqual(
        connectors.map(({ head, tail, segmentHead }) => [
            head.elevation,
            tail.elevation,
            segmentHead.connectorType,
            segmentHead.connectorStyle,
            segmentHead.connectorLayer,
        ]),
        [
            [1, 2, 'guide', 'green', 'under'],
            [3, 4, 'damage', 'purple', 'top'],
        ],
    )
})

test('Split Slide skips single notes and tails, deduplicates cuts and keeps other objects', () => {
    const source = chartState([[note(1)], [note(2), note(3), note(4)]])
    const [single, slide] = slides(source)
    const bpm = [...source.store.grid.bpm.values()].flatMap((bucket) => [...bucket])[0]!
    const connector = [...source.store.slides.connector.values()].flat()[0]!
    assert.equal(splitHold(source, [single![0]!, slide!.at(-1)!]), source)
    const head = slide![0]!
    assert.equal(getSplitHoldNotes(source, [head, head]).length, 1)
    const split = splitHold(source, [single![0]!, head, head, bpm, connector])
    const beats = (state: State) => slides(state).map((slide) => slide.map((n) => n.beat))
    assert.deepEqual(beats(split), [[1], [2], [3, 4]])
    assert.deepEqual(
        split.selectedEntities.map((entity) => entity.type),
        ['note', 'note', 'note', 'bpm'],
    )
    assert.ok(split.selectedEntities.includes(bpm))
    assert.equal(split.groups, source.groups)
    assert.deepEqual(beats(source), [[1], [2, 3, 4]])
})

test('Make Vertical keeps slide order and rebuilds connectors from the replacement notes', () => {
    const source = chartState([
        [
            note(4, -4, { elevation: 5, connectorStyle: 'red', isConnectorSeparator: true }),
            note(6, 0, { elevation: -2, connectorStyle: 'blue', isConnectorSeparator: true }),
            note(8, 4, { elevation: 8, connectorStyle: 'green', isConnectorSeparator: true }),
        ],
        [note(10, -4, { elevation: 7 })],
    ])
    const [slide, untouched] = slides(source)
    assert.ok(slide && untouched)
    const id = slide[0]!.slideId
    const oldConnector = source.store.slides.connector.get(id)![0]!
    const vertical = makeVertical(source, [slide[2]!, oldConnector, slide[0]!, slide[1]!])
    const updated = vertical.store.slides.note.get(id)!
    assert.deepEqual(
        updated.map((n) => [n.beat, n.left, n.elevation]),
        [
            [4, -4, 0],
            [4, 0, 2],
            [4, 4, 4],
        ],
    )
    const connectors = vertical.store.slides.connector.get(id)!
    assert.deepEqual(
        connectors.map((c) => [c.head.left, c.tail.left, c.segmentHead.connectorStyle]),
        [
            [-4, 0, 'red'],
            [0, 4, 'blue'],
        ],
    )
    for (const { head, tail } of connectors) {
        assert.ok(updated.includes(head))
        assert.ok(updated.includes(tail))
    }
    assert.equal(vertical.selectedEntities.length, 3)
    assert.equal(vertical.selectedEntities[0], updated[2])
    assert.equal(vertical.selectedEntities[1], updated[0])
    assert.equal(vertical.selectedEntities[2], updated[1])
    assert.deepEqual(
        slide.map((n) => [n.beat, n.elevation]),
        [
            [4, 5],
            [6, -2],
            [8, 8],
        ],
    )
    assert.equal(vertical.store.slides.note.get(untouched[0]!.slideId), untouched)
    assert.equal(vertical.groups, source.groups)
    assert.equal(vertical.stages, source.stages)
    assert.equal(makeVertical(vertical, vertical.selectedEntities), vertical)
})

test('Make Vertical detaches a tick at its displayed lane and width before moving it', () => {
    const source = chartState(
        [
            [
                note(0, -4, { elevation: 2 }),
                note(2, 20, { elevation: 9, size: 10, isAttached: true }),
                note(4, 4, { elevation: 4, size: 4 }),
            ],
            [note(4, 6, { elevation: 7 })],
        ],
        {
            bpms: [
                { beat: 0, bpm: 120 },
                { beat: 2, bpm: 60 },
            ],
        },
    )
    const [slide, single] = slides(source)
    const middle = slide![1]!
    const vertical = makeVertical(source, [single![0]!, middle])
    const tick = vertical.selectedEntities.find(
        (entity) => entity.type === 'note' && entity.slideId === middle.slideId,
    )
    assert.ok(tick?.type === 'note')
    assert.equal(tick.isAttached, false)
    assert.equal(tick.beat, 2)
    assert.equal(tick.elevation, 0)
    assert.ok(Math.abs(tick.left + 4 / 3) < 1e-6)
    assert.ok(Math.abs(tick.size - 8 / 3) < 1e-6)
    const others = vertical.selectedEntities.filter((entity) => entity !== tick)
    assert.equal(others.length, 1)
    assert.ok(others[0]?.type === 'note')
    assert.deepEqual([others[0].beat, others[0].elevation], [2, 2])
    assert.deepEqual([middle.beat, middle.elevation, middle.isAttached], [2, 9, true])
})

test('Make Vertical leaves single notes and notes already at the same beat alone', () => {
    const source = chartState([
        [note(4, -4, { elevation: 2 })],
        [note(4, -4, { elevation: 0 })],
        [note(8, -4, { elevation: 3 })],
    ])
    const notes = slides(source).flat()
    for (const selected of [notes.slice(0, 2), [notes[1]!], [notes[2]!]]) {
        assert.equal(canMakeVertical(selected), false)
        assert.equal(makeVertical(source, selected), source)
    }
    assert.deepEqual(
        notes.map((n) => n.elevation),
        [2, 0, 3],
    )
})

test('Make Vertical refuses a slide that would span too much of the grid', () => {
    const source = chartState([[note(0)], [note(1e12), note(1e12 + 4)]])
    const [single, slide] = slides(source)
    assert.equal(makeVertical(source, [single![0]!, slide![1]!]), source)
})

test('scaling elevation keeps equal-beat order, current connectors and the untouched slide', () => {
    const source = chartState([
        [-3, 0, 3].map((left, i) => note(4, left, { elevation: i + 1, connectorEase: 'inQuad' })),
        [note(8, -4, { elevation: 9 })],
    ])
    const [slide, untouched] = slides(source)
    assert.ok(slide && untouched)
    const id = slide[0]!.slideId
    const oldConnector = source.store.slides.connector.get(id)![0]!
    const scaled = scaleSelection(source, [slide[2]!, oldConnector, slide[0]!], 'elevation', 2)
    const updated = scaled.store.slides.note.get(id)!
    assert.deepEqual(
        updated.map((n) => [n.left, n.beat, n.elevation, n.connectorEase]),
        [
            [-3, 4, 1, 'inQuad'],
            [0, 4, 2, 'inQuad'],
            [3, 4, 5, 'inQuad'],
        ],
    )
    const connectors = scaled.store.slides.connector.get(id)!
    assert.equal(connectors.length, 2)
    for (const [i, connector] of connectors.entries()) {
        assert.equal(connector.head, updated[i])
        assert.equal(connector.tail, updated[i + 1])
    }
    assert.equal(scaled.selectedEntities.length, 2)
    assert.equal(scaled.selectedEntities[0], updated[2])
    assert.equal(scaled.selectedEntities[1], updated[0])
    assert.deepEqual(
        slide.map((n) => [n.left, n.elevation]),
        [
            [-3, 1],
            [0, 2],
            [3, 3],
        ],
    )
    assert.equal(scaled.store.slides.note.get(untouched[0]!.slideId), untouched)
    assert.equal(scaled.groups, source.groups)
    assert.equal(scaled.stages, source.stages)
})

test('scaling skips invalid factors, excessive grid spans and attached elevations', () => {
    const source = chartState([
        [
            note(0, -4, { elevation: 0 }),
            note(2, -4, { elevation: 9, isAttached: true }),
            note(4, -4, { elevation: 2 }),
        ],
        [note(2, -4, { elevation: 5 })],
    ])
    const [slide, single] = slides(source)
    assert.ok(slide && single)
    const selected = [slide[0]!, slide[2]!]
    for (const factor of [0, -1, 1, Number.NaN, Infinity, -Infinity]) {
        assert.equal(scaleSelection(source, selected, 'beat', factor), source, String(factor))
        assert.equal(scaleSelection(source, selected, 'elevation', factor), source, String(factor))
    }
    for (const factor of [1e12, Number.MAX_VALUE])
        assert.equal(scaleSelection(source, selected, 'beat', factor), source, String(factor))
    assert.equal(scaleSelection(source, [slide[1]!, single[0]!], 'elevation', 2), source)
    assert.deepEqual(
        slide.map((n) => n.beat),
        [0, 2, 4],
    )
    assert.deepEqual(
        slide.map((n) => n.elevation),
        [0, 9, 2],
    )
})

test('scaling from a negative beat leaves a BPM change at zero and keeps the anchor', () => {
    const source = chartState([[note(-2, -4)]], {
        bpms: [
            { beat: 0, bpm: 120 },
            { beat: 4, bpm: 180 },
            { beat: 8, bpm: 240 },
        ],
    })
    const bpms = (state: State) =>
        [...state.store.grid.bpm.values()].flatMap((bucket) => [...bucket])
    const anchor = slides(source)[0]![0]!
    const selected = bpms(source).filter((entity) => entity.beat !== 8)
    const scaled = scaleSelection(source, [...selected, anchor], 'beat', 2)
    assert.deepEqual(
        bpms(scaled)
            .sort((a, b) => a.beat - b.beat)
            .map(({ beat, bpm }) => [beat, bpm]),
        [
            [0, 120],
            [2, 120],
            [8, 240],
            [10, 180],
        ],
    )
    assert.deepEqual(
        scaled.selectedEntities.map((entity) => [entity.type, entity.beat]),
        [
            ['bpm', 2],
            ['bpm', 10],
            ['note', -2],
        ],
    )
    assert.deepEqual(
        bpms(source).map(({ beat, bpm }) => [beat, bpm]),
        [
            [0, 120],
            [4, 180],
            [8, 240],
        ],
    )
    assert.equal(scaled.store.slides.note.get(anchor.slideId)?.[0], anchor)
})
