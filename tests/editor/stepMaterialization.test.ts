import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chart } from '../../src/chart'
import type { StagePivotEventObject } from '../../src/chart/events/stage/pivot'
import type { StageTransformEventObject } from '../../src/chart/events/stage/transform'
import type { NoteObject } from '../../src/chart/note'
import type { State } from '../../src/state'
import { combineNotes } from '../../src/state/operations/combineNotes'
import { makeVertical } from '../../src/state/operations/makeVertical'
import { getMaterializedNotePositions } from '../../src/state/operations/notePositions'
import { splitHold } from '../../src/state/operations/splitHold'
import { chartState, note, stageA, stageB } from './chartFixture'

const pivot = (beat: number, pivotLane: number): StagePivotEventObject => ({
    stageId: stageA,
    beat,
    pivotLane,
    divisionSize: 1,
    divisionParity: 'even',
    yOffset: 0,
    yOffsetBeat: 0,
    eventEase: 'inStep',
})

const transform = (beat: number, elevation: number): StageTransformEventObject => ({
    stageId: stageA,
    beat,
    rotation: 0,
    xTranslation: 0,
    yTranslation: 0,
    elevation,
    anchor: 'default',
    rotationCenter: 'mask',
    centerXOffset: 0,
    centerYOffset: 0,
    eventEase: 'inStep',
})

const state = (slides: NoteObject[][], overrides: Partial<Chart> = {}) =>
    chartState(slides, {
        isDynamicStages: true,
        stagePivotEvents: [pivot(0, 0), pivot(2, 3)],
        stageTransformEvents: [transform(0, 0), transform(2, 2)],
        ...overrides,
    })

// The ends sit on stage B, which never moves. Their midpoint plays at lane 1, elevation 0.
// The attached tick is on A at the instant its pivot and elevation change.
const slide = (beat = 2) => [
    note(0, -4, { stageId: stageB }),
    note(beat, -1, { isAttached: true }),
    note(beat * 2, 4, { stageId: stageB }),
]

const allNotes = (source: State) => [...source.store.slides.note.values()].flat()
const tick = (source: State) => allNotes(source).find((entity) => entity.isAttached)!
const held = { left: 0, size: 2, elevation: 0 }

test('a note on a stage step materializes at the held pivot and elevation', () => {
    const source = state([slide()])
    const attached = tick(source)
    // Scaling reads the same positions for its bounds.
    assert.deepEqual(getMaterializedNotePositions(source, [attached]).get(attached), held)
})

test('a note on an In-Out Step midpoint an ulp after the jump materializes at the held values', () => {
    // At 150 BPM, beat 3 lands an ulp after the midpoint of beats 1 and 5.
    const inOutStep = { eventEase: 'inOutStep' } as const
    const source = state([slide(3)], {
        bpms: [{ beat: 0, bpm: 150 }],
        stagePivotEvents: [{ ...pivot(1, 0), ...inOutStep }, pivot(5, 3)],
        stageTransformEvents: [{ ...transform(1, 0), ...inOutStep }, transform(5, 2)],
    })
    const attached = tick(source)
    const position = getMaterializedNotePositions(source, [attached]).get(attached)!
    assert.ok(Math.abs(position.left - held.left) < 1e-9, `${position.left}`)
    assert.equal(position.size, held.size)
    assert.equal(position.elevation, held.elevation)
})

// A holds pivot 2 and elevation 1 at beat 2. The detached tick must therefore have
// left -2 and elevation -1 to stay in place. Joining the second slide breaks the attachment.
const crossing = () =>
    state(
        [slide(), [note(2, 3, { stageId: stageB, elevation: 1 }), note(6, 3, { stageId: stageB })]],
        {
            stagePivotEvents: [pivot(0, 2), pivot(2, 3)],
            stageTransformEvents: [transform(0, 1), transform(2, 2)],
        },
    )

const detached = (result: State) => {
    const onA = allNotes(result).filter((entity) => entity.stageId === stageA)
    assert.equal(onA.length, 1)
    const { beat, left, size, elevation, isAttached } = onA[0]!
    return { beat, left, size, elevation, isAttached }
}
const expected = { beat: 2, left: -2, size: 2, elevation: -1, isAttached: false }

test('Combine Notes detaches the tick at the held pivot and elevation', () => {
    const source = crossing()
    assert.deepEqual(detached(combineNotes(source, allNotes(source))), expected)
})

test('Split Slide detaches the tick at the held pivot and elevation', () => {
    const source = crossing()
    assert.deepEqual(detached(splitHold(source, [tick(source)])), expected)
})

test('Make Vertical keeps the held lane and sets the earliest note at elevation zero', () => {
    const source = crossing()
    const end = allNotes(source).find((entity) => entity.beat === 4)!
    assert.deepEqual(detached(makeVertical(source, [tick(source), end])), {
        ...expected,
        elevation: 0,
    })
})

test('Combine Notes orders slide ends at a shared beat by their held elevations', () => {
    // All three are ends, entered in reverse order. A holds 2 before jumping to 4, so its
    // note at elevation 1 plays at 3, between B's notes at 2 and 4.
    const source = state(
        [
            [note(0), note(2, -3, { stageId: stageB, elevation: 4 })],
            [note(0.5), note(2, 0, { elevation: 1 })],
            [note(1), note(2, 3, { stageId: stageB, elevation: 2 })],
        ],
        { stageTransformEvents: [transform(0, 2), transform(2, 4)] },
    )
    const result = combineNotes(source, allNotes(source))
    const ends = allNotes(result).filter((entity) => entity.beat === 2)
    assert.deepEqual(
        ends.map(({ stageId, elevation }) => [stageId, elevation]),
        [
            [stageB, 2],
            [stageA, 1],
            [stageB, 4],
        ],
    )
})
