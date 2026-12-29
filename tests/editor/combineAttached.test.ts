import assert from 'node:assert/strict'
import test from 'node:test'
import type { EventEase } from '../../src/chart/events'
import type { NoteObject } from '../../src/chart/note'
import type { StageId } from '../../src/chart/stages'
import type { State } from '../../src/state'
import { combineNotes } from '../../src/state/operations/combineNotes'
import { getMaterializedNotePositions } from '../../src/state/operations/notePositions'
import { chartState, note, stageA, stageB } from './chartFixture'

const tick = (beat: number, extra: Partial<NoteObject> = {}) =>
    note(beat, 0, { isAttached: true, ...extra })

const state = chartState

const notes = (source: State) => [...source.store.slides.note.values()].flat()
const combineAll = (source: State) => {
    const combined = combineNotes(source, notes(source))
    assert.equal(combined.store.slides.note.size, 1)
    return combined
}

// Where each note plays: gameplay's place for an attached tick, else its own fields.
const played = (source: State) => {
    const all = notes(source)
    const positions = getMaterializedNotePositions(source, all)
    return all.map((entity) => {
        const { left, size, elevation } = positions.get(entity) ?? entity
        return { beat: entity.beat, left, size, elevation, attached: entity.isAttached }
    })
}
const byBeat = (values: ReturnType<typeof played>) =>
    [...values].sort((a, b) => a.beat - b.beat || a.left - b.left || a.elevation - b.elevation)
const place = ({ beat, left, size, elevation }: ReturnType<typeof played>[number]) => ({
    beat,
    left: Math.round(left * 1e9) / 1e9,
    size: Math.round(size * 1e9) / 1e9,
    elevation: Math.round(elevation * 1e9) / 1e9,
})
const assertSamePlaces = (before: State, after: State) =>
    assert.deepEqual(byBeat(played(after)).map(place), byBeat(played(before)).map(place))
const attachedBeats = (source: State) =>
    notes(source)
        .filter((entity) => entity.isAttached)
        .map((entity) => entity.beat)

test('joining slides end to end keeps every tick attached where it plays', () => {
    const source = state(
        [
            [
                note(4, 2, { connectorEase: 'outCubic' }),
                tick(5),
                tick(5.5),
                note(6, -2, { size: 4 }),
            ],
            [note(0, -4, { connectorEase: 'inQuad' }), tick(1), tick(2.5), note(3, 4, { size: 1 })],
        ],
        {
            bpms: [
                { beat: 0, bpm: 60 },
                { beat: 2, bpm: 150 },
            ],
        },
    )
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [1, 2.5, 5, 5.5])
    assertSamePlaces(source, combined)
    const slide = [...combined.store.slides.note.values()][0]!
    const selected = combined.selectedEntities.filter((entity) => entity.type === 'note')
    assert.equal(selected.length, slide.length)
    assert.ok(selected.every((entity) => slide.includes(entity)))
})

test('joining slides that touch at a shared beat keeps every tick attached', () => {
    // The later slide is listed first, so store order alone would start it before the other ends.
    const source = state([
        [note(2, 3, { connectorEase: 'inOutQuad' }), tick(3), note(4, -3)],
        [note(0, -4, { connectorEase: 'inQuad' }), tick(1), tick(1.5), note(2, 1)],
    ])
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [1, 1.5, 3])
    assertSamePlaces(source, combined)
    const slide = [...combined.store.slides.note.values()][0]!
    assert.deepEqual(
        slide.filter((entity) => entity.beat === 2).map((entity) => entity.left),
        [1, 3],
    )
})

test('interleaved slides detach only the ticks whose anchors change, at their played places', () => {
    const source = state([
        [
            note(0, -4, { connectorEase: 'inQuad' }),
            tick(1),
            tick(2),
            note(4, 2, { connectorEase: 'outQuad' }),
            tick(5),
            note(6, -2, { size: 4 }),
        ],
        [note(3, 5), note(7, 0)],
    ])
    const ticks = notes(source).filter((entity) => entity.isAttached)
    const before = getMaterializedNotePositions(source, ticks)
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [5])
    assertSamePlaces(source, combined)
    for (const original of ticks.slice(0, 2)) {
        const detached = notes(combined).find((entity) => entity.beat === original.beat)!
        const { left, size, elevation } = before.get(original)!
        assert.deepEqual(
            { left: detached.left, size: detached.size, elevation: detached.elevation },
            { left, size, elevation },
        )
    }
})

const pivot = (
    stageId: StageId,
    beat: number,
    pivotLane: number,
    eventEase: EventEase = 'linear',
) => ({
    stageId,
    beat,
    pivotLane,
    divisionSize: 1,
    divisionParity: 'even' as const,
    yOffset: 0,
    yOffsetBeat: 0,
    eventEase,
})

const transform = (
    stageId: StageId,
    beat: number,
    xTranslation: number,
    elevation = 0,
    eventEase: EventEase = 'linear',
) => ({
    stageId,
    beat,
    rotation: 0,
    xTranslation,
    yTranslation: 0,
    elevation,
    anchor: 'default' as const,
    rotationCenter: 'mask' as const,
    centerXOffset: 0,
    centerYOffset: 0,
    eventEase,
})

test('a cross-stage slide on dynamic stages keeps its ticks attached at exact positions', () => {
    const source = state(
        [
            [
                note(0, -3, { connectorEase: 'inQuad', elevation: 1 }),
                tick(1, { stageId: stageB, elevation: 7 }),
                tick(2.5, { elevation: 2 }),
                note(3, 2, { stageId: stageB, size: 3, elevation: 4 }),
            ],
            [
                note(3, 0, { connectorEase: 'outInCubic', stageId: stageB, elevation: 4 }),
                tick(4, { elevation: 9 }),
                note(5, 4, { size: 1, elevation: -2 }),
            ],
        ],
        {
            isDynamicStages: true,
            bpms: [
                { beat: 0, bpm: 120 },
                { beat: 2, bpm: 75 },
            ],
            stagePivotEvents: [
                pivot(stageA, 0, -2),
                pivot(stageA, 6, 5),
                pivot(stageB, 0, 3),
                pivot(stageB, 4, 1),
            ],
            stageTransformEvents: [
                transform(stageA, 0, 1, 2),
                transform(stageA, 5, 6, -1),
                transform(stageB, 0, -2, 3),
                transform(stageB, 5, 4, 1),
            ],
        },
    )
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [1, 2.5, 4])
    assertSamePlaces(source, combined)
})

test('ticks between same-beat anchors keep their stored elevation and place', () => {
    const source = state([
        [
            note(2, 0, { elevation: 0, connectorEase: 'inQuad' }),
            tick(2, { elevation: 1 }),
            note(2, 4, { elevation: 4 }),
        ],
        [note(2, -2, { elevation: 6 }), note(3, 1)],
    ])
    const combined = combineAll(source)
    assert.deepEqual(
        notes(combined).map((entity) => [entity.elevation, entity.isAttached]),
        [
            [0, false],
            [1, true],
            [4, false],
            [6, false],
            [0, false],
        ],
    )
    assertSamePlaces(source, combined)
})

test("a slide at a tick's anchor beat keeps the tick attached only when ordered outside its anchors", () => {
    const slides = (elevation: number) => [
        [note(2, 0, { connectorEase: 'inQuad' }), tick(2, { elevation: 1 }), tick(3), note(4, 4)],
        [note(2, -3, { elevation }), note(6, 1)],
    ]
    // Lower, the other slide's note comes before the anchor at that beat.
    const below = state(slides(-1))
    const kept = combineAll(below)
    assert.deepEqual(attachedBeats(kept), [2, 3])
    assertSamePlaces(below, kept)
    // Higher, it comes between the anchor and the ticks, so they detach where they play.
    const above = state(slides(2))
    const detached = combineAll(above)
    assert.deepEqual(attachedBeats(detached), [])
    assertSamePlaces(above, detached)
})

test('a touching join stays end to start when the later head is lower than the earlier tail', () => {
    const source = state([
        [note(2, 3, { elevation: 1, connectorEase: 'inOutQuad' }), tick(3), note(4, -3)],
        [
            note(0, -4, { connectorEase: 'inQuad' }),
            tick(1),
            tick(1.5),
            note(2, 1, { elevation: 3 }),
        ],
    ])
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [1, 1.5, 3])
    assertSamePlaces(source, combined)
    const slide = [...combined.store.slides.note.values()][0]!
    assert.deepEqual(
        slide.filter((entity) => entity.beat === 2).map((entity) => entity.elevation),
        [3, 1],
    )
})

test('a chain of slides joins end to start at each shared beat, through a slide wholly at one', () => {
    const source = state([
        [note(4, 0, { elevation: 0 }), tick(5), note(6, 2)],
        [note(2, 1, { elevation: 2 }), note(2, 1, { elevation: 1 })],
        [
            note(2, -1, { elevation: 0, connectorEase: 'outQuad' }),
            tick(3),
            note(4, 3, { elevation: 6 }),
        ],
        [note(0, -4, { connectorEase: 'inQuad' }), tick(1), note(2, 4, { elevation: 4 })],
    ])
    const combined = combineAll(source)
    assert.deepEqual(attachedBeats(combined), [1, 3, 5])
    assertSamePlaces(source, combined)
    const slide = [...combined.store.slides.note.values()][0]!
    assert.deepEqual(
        slide.map((entity) => [entity.beat, entity.elevation]),
        [
            [0, 0],
            [1, 0],
            [2, 4],
            [2, 2],
            [2, 1],
            [2, 0],
            [3, 0],
            [4, 6],
            [4, 0],
            [5, 0],
            [6, 0],
        ],
    )
})

const elevationsAt = (source: State, beat: number) =>
    [...source.store.slides.note.values()][0]!
        .filter((entity) => entity.beat === beat)
        .map((entity) => entity.elevation)

test('at a shared beat, ending slides come first and starting slides last, each by elevation', () => {
    const source = state([
        [note(2, 0, { elevation: 2 }), note(4, 0)],
        [note(0, 2), note(2, 2, { elevation: 3 }), note(4, 2)],
        [note(0, -2), note(2, -2, { elevation: 5 })],
        [note(2, 4, { elevation: 1 }), note(4, 4)],
        [note(0, -4), note(2, -4, { elevation: 6 })],
        [note(0, 1), note(2, 1, { elevation: 0 }), note(4, 1)],
    ])
    // Ends (5, 6), passing (0, 3), starts (1, 2).
    assert.deepEqual(elevationsAt(combineAll(source), 2), [5, 6, 0, 3, 1, 2])
})

test('stacked single notes and passing slides keep elevation order', () => {
    const source = state([
        [note(2, 0, { elevation: 4 })],
        [note(0, 2), note(2, 2, { elevation: 1 }), note(4, 2)],
        [note(2, -2, { elevation: 2 })],
        [note(0, 1), note(2, 1, { elevation: 3 }), note(4, 1)],
    ])
    assert.deepEqual(elevationsAt(combineAll(source), 2), [1, 2, 3, 4])
})

test('a slide wholly at a join beat goes between the end and the start, keeping both attached', () => {
    const source = state([
        [note(2, 0, { elevation: 0 })],
        [note(0, -2, { connectorEase: 'inQuad' }), tick(1), note(2, 1, { elevation: 10 })],
        [note(2, 3, { elevation: 10, connectorEase: 'outQuad' }), tick(3), note(4, -1)],
    ])
    const combined = combineAll(source)
    assert.deepEqual(elevationsAt(combined, 2), [10, 0, 10])
    assert.deepEqual(attachedBeats(combined), [1, 3])
    assertSamePlaces(source, combined)
})

test('a slide passing below a join goes between the end and the start, keeping both attached', () => {
    const source = state([
        [note(0, -4), note(4, -4, { elevation: 0 }), note(8, -4)],
        [
            note(1, 0, { elevation: 5, connectorEase: 'inQuad' }),
            tick(2),
            note(4, 2, { elevation: 5 }),
        ],
        [note(4, 3, { elevation: 10 }), tick(5), note(6, -1)],
    ])
    const combined = combineAll(source)
    assert.deepEqual(elevationsAt(combined, 4), [5, 0, 10])
    assert.deepEqual(attachedBeats(combined), [2, 5])
    assertSamePlaces(source, combined)
})

test('slides starting at one beat and height put the one whose first span has ticks last', () => {
    const p = [note(0, 0, { elevation: -1 }), tick(0), note(0.5, 2)]
    const q = [note(0, -4, { elevation: -1 }), note(3, -4)]
    for (const slides of [
        [p, q],
        [q, p],
    ]) {
        const source = state(slides)
        const combined = combineAll(source)
        assert.deepEqual(attachedBeats(combined), [0])
        assertSamePlaces(source, combined)
    }
})

test('slides ending at one beat and height put the one whose last span has ticks first', () => {
    const p = [note(0.5, 2), tick(1), note(1, 0)]
    const q = [note(0, -4), note(1, -4)]
    for (const slides of [
        [p, q],
        [q, p],
    ]) {
        const source = state(slides)
        const combined = combineAll(source)
        assert.deepEqual(attachedBeats(combined), [1])
        assertSamePlaces(source, combined)
    }
})

test('a detached tick uses its displayed elevation and keeps the source intact', () => {
    const source = state([
        [
            note(0, -4, { elevation: 2 }),
            tick(2, { left: -4, elevation: 9 }),
            note(4, -4, { elevation: 4 }),
        ],
        [note(1, -4, { elevation: 0 })],
    ])
    const middle = notes(combineAll(source)).find((entity) => entity.beat === 2)!
    assert.equal(middle.elevation, 3)
    assert.equal(middle.isAttached, false)
    assert.equal(notes(source)[1]!.elevation, 9)
})

test('Combine keeps the played position across a BPM change and different stages', () => {
    const source = state(
        [
            [
                note(0, -4, { elevation: 2 }),
                tick(2, { size: 1, elevation: 9 }),
                note(4, 4, { stageId: stageB, size: 4, elevation: 4 }),
            ],
            [note(1, 6, { elevation: 0 })],
        ],
        {
            isDynamicStages: true,
            bpms: [
                { beat: 0, bpm: 120 },
                { beat: 2, bpm: 60 },
            ],
            stageTransformEvents: [
                transform(stageA, 0, 0, 1, 'inStep'),
                transform(stageB, 0, 0, 3, 'inStep'),
            ],
            stagePivotEvents: [pivot(stageA, 0, 2, 'inStep'), pivot(stageB, 0, -2, 'inStep')],
        },
    )
    const combined = notes(combineAll(source))
    const middle = combined.find((entity) => entity.beat === 2)!
    assert.equal(middle.isAttached, false)
    // Beat 2 is one third of the elapsed time from beat 0 to beat 4.
    assert.ok(Math.abs(middle.left + 8 / 3) < 1e-6)
    assert.ok(Math.abs(middle.size - 8 / 3) < 1e-6)
    assert.ok(Math.abs(middle.elevation - 10 / 3) < 1e-6)
    assert.ok(Math.abs(middle.left + middle.size / 2 + 2 - 2 / 3) < 1e-6)
    assert.ok(Math.abs(middle.elevation + 1 - 13 / 3) < 1e-6)
    assert.deepEqual(
        combined
            .filter((entity) => entity.beat !== 2)
            .map(({ beat, left, size, elevation }) => [beat, left, size, elevation]),
        [
            [0, -4, 2, 2],
            [1, 6, 2, 0],
            [4, 4, 4, 4],
        ],
    )
})

test('a downward connector keeps its order beside an independent note on the same beat', () => {
    const source = state([
        [note(4, -4, { elevation: 5 }), note(4, -4, { elevation: 1 })],
        [note(4, -4, { elevation: 3 })],
    ])
    const combined = combineNotes(source, notes(source).reverse())
    assert.deepEqual(elevationsAt(combined, 4), [3, 5, 1])
    const connectors = [...combined.store.slides.connector.values()].flat()
    assert.deepEqual(
        connectors.map(({ head, tail }) => [head.elevation, tail.elevation]),
        [
            [3, 5],
            [5, 1],
        ],
    )
    const original = [...source.store.slides.note.values()]
    const heights = original.map((slide) => slide.map((entity) => entity.elevation))
    assert.deepEqual(heights, [[5, 1], [3]])
})

test('Combine sorts by beat, then by the total elevation of the stage and note', () => {
    const source = state(
        [
            [note(4, -4, { elevation: 0 })],
            [note(4, 2, { stageId: stageB, elevation: 2 })],
            [note(3, 5, { stageId: stageB, elevation: 5 })],
        ],
        { isDynamicStages: true, stageTransformEvents: [transform(stageA, 0, 0, 4, 'inStep')] },
    )
    assert.deepEqual(
        notes(combineAll(source)).map(({ beat, left, elevation }) => [beat, left, elevation]),
        [
            [3, 5, 5],
            [4, 2, 2],
            [4, -4, 0],
        ],
    )
})

test('combining interleaved slides keeps tick positions and the colors of each segment', () => {
    const source = state([
        [
            note(1, -5, {
                connectorEase: 'inQuad',
                connectorType: 'guide',
                connectorStyle: 'purple',
            }),
            tick(3, { left: -4 }),
            note(5, 3),
        ],
        [note(2, 4, { connectorType: 'damage', connectorStyle: 'cyan' })],
    ])
    const [slide, other] = [...source.store.slides.note.values()]
    const combined = combineNotes(source, [slide![1]!, other![0]!])
    const positions = (state: State) =>
        notes(state)
            .sort((a, b) => a.beat - b.beat)
            .map((n) => [n.beat, n.left, n.size, n.noteStyle, n.flickDirection])
    assert.deepEqual(positions(combined), positions(source))
    assert.ok(slide![1]!.isAttached)
    assert.equal(combined.selectedEntities.length, 4)
    const connectors = [...combined.store.slides.connector.values()].flat()
    assert.deepEqual(
        connectors.map(({ head, tail, segmentHead }) => [
            head.beat,
            tail.beat,
            segmentHead.connectorType,
            segmentHead.connectorStyle,
        ]),
        [
            [1, 2, 'guide', 'purple'],
            [2, 3, 'damage', 'cyan'],
            [3, 5, 'guide', 'purple'],
        ],
    )
})
