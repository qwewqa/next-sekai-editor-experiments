import assert from 'node:assert/strict'
import test from 'node:test'
import { gzip, ungzip } from 'pako'
import type { Chart } from '../../src/chart'
import { parseLevelDataChart } from '../../src/chart/parse/levelData'
import { parseClipboardData } from '../../src/clipboard/data/parse'
import { parseAutoSave } from '../../src/history/autoSave/parse'
import { serializeAutoSave } from '../../src/history/autoSave/serialize'
import { peek, pushState, redoState, resetStates, state, undoState } from '../../src/history/stack'
import { serializeEditorMetadata } from '../../src/levelData/editorMetadata'
import { serializeToLevelDataEntities } from '../../src/levelData/entities/serialize'
import { stateFromRecords, toRecords } from '../../src/local/records/records'
import { createCameraCompiler } from '../../src/preview/engine/chart'
import { createViewport, getCameraInfo } from '../../src/preview/engine/layout'
import { createState, type State } from '../../src/state'
import type { Entity } from '../../src/state/entities'
import { beatToTime } from '../../src/state/integrals/bpms'
import { addBpm } from '../../src/state/mutations/bpm'
import { bpmInEffect } from '../../src/state/operations/bpm'
import { flipVerticalWithReceipt } from '../../src/state/operations/flipVertical'
import { makeVertical } from '../../src/state/operations/makeVertical'
import { planEdit } from '../../src/state/operations/properties/plan'
import { scaleSelectionWithReceipt } from '../../src/state/operations/scaleSelection'
import {
    inStoredOrder,
    transformSelection,
    transformSelectionWithReceipt,
} from '../../src/state/operations/transformSelection'
import { translateSelectionWithReceipt } from '../../src/state/operations/translateSelection'
import { createStore } from '../../src/state/store/creates'
import type { Transaction } from '../../src/state/transaction'
import { futureInitialLife, initialStep, originOperation } from '../helpers/historySteps'
import { note } from '../helpers/note'
import { recordsText } from '../local/records/charts'
import { playOrder } from '../local/records/playOrder'
import {
    add,
    baseChart,
    baseState,
    chartOrder,
    edits,
    entitiesAt,
    entityAt,
    keptOrders,
    kinds,
    levelDataOf,
    openLevelData,
    sameTrack,
    seen,
    type Kind,
} from './sameBeatKinds'

// Through the editor's own edit functions, the same-beat order the user sees is what the
// records keep, and every round trip keeps it.

const permutations = [
    [1, 2, 3],
    [1, 3, 2],
    [2, 1, 3],
    [2, 3, 1],
    [3, 1, 2],
    [3, 2, 1],
]

const assertKept = (state: State, kind: Kind, beat: number, expected: number[], track = 1) => {
    const orders = keptOrders(state, kind, beat, track)
    assert.deepEqual(
        orders,
        { seen: expected, records: expected, restored: expected, levelData: expected },
        `${kind.name} at ${beat} on ${track}`,
    )
}

test('same-beat objects play in the order they were added, and every round trip keeps it', () => {
    for (const kind of kinds)
        for (const [n, order] of permutations.entries()) {
            // Neighbours before and after, added before, between and after the three.
            const neighbours = [
                (t: Transaction) => add(t, kind, 2, 20),
                (t: Transaction) => add(t, kind, 6, 60),
            ]
            const steps: ((t: Transaction) => unknown)[] = order.map(
                (tag) => (t: Transaction) => add(t, kind, 4, tag),
            )
            steps.splice(n % 4, 0, ...neighbours.slice(0, 1))
            steps.splice((n + 2) % 5, 0, ...neighbours.slice(1))
            // The other track gets the reverse, interleaved, when the kind has tracks.
            if (kind.track)
                for (const [i, tag] of [...order].reverse().entries())
                    steps.splice(2 * i + 1, 0, (t: Transaction) => add(t, kind, 4, tag + 10, 2))
            const result = edits(baseState(), ...steps)
            assertKept(result, kind, 4, order)
            if (kind.track)
                assertKept(
                    result,
                    kind,
                    4,
                    [...order].reverse().map((tag) => tag + 10),
                    2,
                )
        }
})

/** A pair at beat 4, added as 1 then 2, with neighbours at 2 and 6. */
const pair = (kind: Kind) =>
    edits(
        baseState(),
        (t) => add(t, kind, 2, 20),
        (t) => add(t, kind, 4, 1),
        (t) => add(t, kind, 6, 60),
        (t) => add(t, kind, 4, 2),
    )

test('editing a same-beat object in place keeps its place', () => {
    for (const kind of kinds) {
        const before = pair(kind)
        const [one, two] = [1, 2].map((tag) => entityAt(before, kind, 4, tag)) as [Entity, Entity]
        for (const changes of [
            [[two, kind.edit]],
            [[one, kind.edit]],
            [
                [two, kind.edit],
                [one, kind.edit],
            ],
        ] as const) {
            const after = transformSelection(
                before,
                [],
                new Map(changes as unknown as [never, never][]),
            )
            assert.notEqual(after, before, kind.name)
            assertKept(after, kind, 4, [1, 2])
        }
    }
})

test('moving a same-beat pair keeps its order whatever the selection order', () => {
    for (const kind of kinds) {
        const before = pair(kind)
        const [one, two] = [1, 2].map((tag) => entityAt(before, kind, 4, tag)) as [Entity, Entity]
        for (const selection of [
            [one, two],
            [two, one],
        ]) {
            const after = transformSelection(
                before,
                selection,
                new Map(selection.map((entity) => [entity as never, { beat: 8 }])),
            )
            assert.deepEqual(seen(after, kind, 4), [], kind.name)
            assertKept(after, kind, 8, [1, 2])
        }
    }
})

test('scaling and translating a pair move both objects and keep their play order', () => {
    for (const kind of kinds) {
        const before = pair(kind)
        const objects = [2, 4, 6].flatMap((beat) => entitiesAt(before, kind, beat))
        for (const selected of [objects, [...objects].reverse()]) {
            for (const [result, first, middle, last] of [
                [scaleSelectionWithReceipt(before, selected, 'beat', 2, 2), 2, 6, 10],
                [translateSelectionWithReceipt(before, selected, 'beat', 1), 3, 5, 7],
            ] as const) {
                const after = result.state
                assert.deepEqual(result.displaced, [], kind.name)
                assert.equal(after.selectedEntities.length, 4, kind.name)
                assert.deepEqual(seen(after, kind, 4), [], kind.name)
                assertKept(after, kind, middle, [1, 2])

                // Check the exported links as the engine follows them. Only the beats change.
                const expected = playOrder(levelDataOf(before).entities)
                const moved = new Map([
                    [2, first],
                    [4, middle],
                    [6, last],
                ])
                for (const events of expected.tracks.values()) {
                    for (const event of events) event.beat = moved.get(event.beat) ?? event.beat
                }
                const actual = playOrder(levelDataOf(after).entities)
                assert.equal(actual.unreached, 0, kind.name)
                assert.deepEqual(actual, expected, kind.name)
                if (kind.type === 'bpm') {
                    assert.deepEqual(
                        after.bpms.map(({ x, s }) => [x, Math.round(60 / s)]),
                        [
                            [0, 120],
                            [first, 120],
                            [middle, 101],
                            [middle, 102],
                            [last, 160],
                        ],
                    )
                }
            }
        }
    }
})

test('Make Vertical preserves the order and selection of BPM changes, time scales and events', () => {
    const slides = [[note(4, { elevation: 3 })], [note(12, { elevation: 9 })]]
    const source = edits(createState({ ...baseChart(), slides }, 0), (tx) => {
        for (const kind of kinds) {
            add(tx, kind, 2, 5)
            add(tx, kind, 6, 1)
            add(tx, kind, 6, 2)
            if (kind.track) add(tx, kind, 4, 3, 2)
        }
    })
    const notes = [...source.store.slides.note.values()].flat()
    const others = kinds.flatMap((kind) => [
        ...entitiesAt(source, kind, 0),
        ...entitiesAt(source, kind, 2),
        ...entitiesAt(source, kind, 6),
        ...(kind.track ? entitiesAt(source, kind, 4, 2) : []),
    ])
    const after = makeVertical(source, [...others, ...notes])
    assert.equal(notes[0]!.elevation, 3)
    assert.deepEqual(
        [...after.store.slides.note.values()].flat().map((n) => [n.beat, n.elevation]),
        [
            [4, 0],
            [4, 8],
        ],
    )
    assert.equal(after.selectedEntities.length, others.length + notes.length)
    for (const entity of others) assert.ok(after.selectedEntities.includes(entity), entity.type)
    for (const kind of kinds) {
        assert.deepEqual(seen(after, kind, 2), [5], kind.name)
        assert.deepEqual(seen(after, kind, 4), [], kind.name)
        assert.deepEqual(seen(after, kind, 6), [1, 2], kind.name)
        if (kind.track) assert.deepEqual(seen(after, kind, 4, 2), [3], kind.name)
    }
})

test('transforming part of a same-beat stack keeps the rest of it in place', () => {
    for (const kind of kinds) {
        const before = edits(
            baseState(),
            (t) => add(t, kind, 4, 1),
            (t) => add(t, kind, 4, 2),
            (t) => add(t, kind, 4, 3),
            (t) => add(t, kind, 8, 80),
        )
        const [one, two, mover] = [
            entityAt(before, kind, 4, 1),
            entityAt(before, kind, 4, 2),
            entityAt(before, kind, 8, 80),
        ] as [Entity, Entity, Entity]
        // As Scale Beats from beat 4, then as Scale Width.
        for (const changes of [
            [
                [one, { beat: 4 }],
                [two, { beat: 4 }],
                [mover, { beat: 12 }],
            ],
            [
                [one, kind.edit],
                [two, kind.edit],
            ],
        ] as const) {
            const selection = changes.map(([entity]) => entity)
            const after = transformSelectionWithReceipt(
                before,
                selection,
                new Map(changes as unknown as [never, never][]),
            )
            assert.deepEqual(after.displaced, [], kind.name)
            assertKept(after.state, kind, 4, [1, 2, 3])
            assert.equal(after.state.selectedEntities.length, selection.length, kind.name)
        }
    }
})

test('at an occupied beat a moved BPM change or time scale replaces, and a moved event joins the events there', () => {
    for (const kind of kinds) {
        const replaces = kind.type === 'bpm' || kind.type === 'timeScale'
        // Scale Beats x2 from beat 4: the object at 6 lands on 8, beside an unselected one.
        const before = edits(
            baseState(),
            (t) => add(t, kind, 4, 1),
            (t) => add(t, kind, 6, 2),
            (t) => add(t, kind, 8, 3),
        )
        const scaled = scaleSelectionWithReceipt(
            before,
            [entityAt(before, kind, 4, 1), entityAt(before, kind, 6, 2)],
            'beat',
            2,
            4,
        )
        assertKept(scaled.state, kind, 8, replaces ? [2] : [3, 2])
        assert.equal(scaled.displaced.length, replaces ? 1 : 0, kind.name)
        // Flip Vertical: the objects at 2 and 6 swap, and the unselected one at 6 stays.
        const pair = edits(
            baseState(),
            (t) => add(t, kind, 2, 1),
            (t) => add(t, kind, 6, 2),
            (t) => add(t, kind, 6, 3),
        )
        const flipped = flipVerticalWithReceipt(pair, [
            entityAt(pair, kind, 2, 1),
            entityAt(pair, kind, 6, 2),
        ])
        assertKept(flipped.state, kind, 6, replaces ? [1] : [3, 1])
        assertKept(flipped.state, kind, 2, [2])
        assert.equal(flipped.displaced.length, replaces ? 1 : 0, kind.name)
    }
})

test('a camera event stacked at an occupied beat plays the stack in order', () => {
    // Shift Lane 1 at beat 0 and 2 at beat 4 scaled x2 onto an unselected 9 at beat 8, linear.
    const kind = kinds.find(({ type }) => type === 'cameraEventJoint')!
    const before = edits(
        baseState(),
        (t) => add(t, kind, 0, 1),
        (t) => add(t, kind, 4, 2),
        (t) => add(t, kind, 8, 9),
    )
    const after = scaleSelectionWithReceipt(
        before,
        [entityAt(before, kind, 0, 1), entityAt(before, kind, 4, 2)],
        'beat',
        2,
        0,
    ).state
    const cameras = createCameraCompiler()(after)
    const viewport = createViewport(1600, 900)
    // The lane a camera event shows is its Shift Lane plus half its width of 12.
    const lane = (beat: number, rightLimit = false) =>
        getCameraInfo(viewport, cameras, beatToTime(after.bpms, beat), { rightLimit }).lane - 6
    // On the way, the transition heads for the first event at the beat.
    assert.equal(lane(6), 7)
    // At the beat: the first event from the left, the last from the right.
    assert.equal(lane(8), 9)
    assert.equal(lane(8, true), 2)
    assert.equal(lane(10), 2)
})

test('Set Beat lands objects from several beats in source-beat order, whatever the selection order', () => {
    for (const kind of kinds) {
        const before = edits(
            baseState(),
            (t) => add(t, kind, 4, 0),
            (t) => add(t, kind, 3, 2),
            (t) => add(t, kind, 2, 1),
        )
        const [zero, one, two] = [
            entityAt(before, kind, 4, 0),
            entityAt(before, kind, 2, 1),
            entityAt(before, kind, 3, 2),
        ] as [Entity, Entity, Entity]
        for (const selection of [
            [one, two, zero],
            [two, one, zero],
        ])
            assertKept(planEdit(before, selection, { beat: 4 }).state, kind, 4, [0, 1, 2])
    }
})

test('the BPM change in effect after a same-beat stack is its last', () => {
    const state = edits(
        baseState(),
        (t) => addBpm(t, { beat: 4, bpm: 180, meter: 3 }),
        (t) => addBpm(t, { beat: 4, bpm: 90, meter: 4 }),
    )
    const tempo = (beat: number) => {
        const entity = bpmInEffect(state, beat)
        return entity && [entity.bpm, entity.meter]
    }
    assert.deepEqual(tempo(4), [90, 4])
    assert.deepEqual(tempo(8), [90, 4])
    assert.deepEqual(tempo(2), [120, 4])
})

test('a lone BPM change moved by Beat onto a BPM pair replaces both', () => {
    const bpm = kinds.find((kind) => kind.type === 'bpm')!
    const before = edits(
        baseState(),
        (t) => add(t, bpm, 12, 1),
        (t) => add(t, bpm, 12, 2),
        (t) => add(t, bpm, 4, 3),
    )
    const moved = planEdit(before, [entityAt(before, bpm, 4, 3)], { beat: 12 })
    assertKept(moved.state, bpm, 12, [3])
    assert.equal(moved.displaced.length, 2)
})

test('moving one of a same-beat pair away and back puts it last, and that order is what is kept', () => {
    // The select tool's drag moves an event as a remove and an add (select.ts `moves`).
    for (const kind of kinds) {
        const before = pair(kind)
        const away = edits(before, (t) => {
            kind.remove(t, entityAt(before, kind, 4, 1) as never)
            add(t, kind, 9, 1)
        })
        assertKept(away, kind, 4, [2])
        const back = edits(away, (t) => {
            kind.remove(t, entityAt(away, kind, 9, 1) as never)
            add(t, kind, 4, 1)
        })
        assertKept(back, kind, 4, [2, 1])
        assert.notEqual(recordsText(toRecords(back)), recordsText(toRecords(before)), kind.name)
    }
})

test('undo and redo restore the same-beat order and the records of each step', () => {
    for (const kind of kinds) {
        const before = pair(kind)
        const reversed = edits(before, (t) => {
            kind.remove(t, entityAt(before, kind, 4, 1) as never)
            add(t, kind, 4, 1)
        })
        const edited = transformSelection(
            reversed,
            [],
            new Map([[entityAt(reversed, kind, 4, 2) as never, kind.edit as never]]),
        )
        const texts = [before, reversed, edited].map((s) => recordsText(toRecords(s)))
        peek.value = undefined
        resetStates({ isDirty: false, step: initialStep(originOperation()), state: before })
        pushState(futureInitialLife(before.initialLife, reversed.initialLife, 'Reversed'), reversed)
        pushState(futureInitialLife(reversed.initialLife, edited.initialLife, 'Edited'), edited)
        const check = (index: number, order: number[]) => {
            assert.deepEqual(seen(state.value, kind, 4), order, `${kind.name} step ${index}`)
            assert.equal(recordsText(toRecords(state.value)), texts[index], kind.name)
            assertKept(state.value, kind, 4, order)
        }
        check(2, [2, 1])
        undoState()
        check(1, [2, 1])
        undoState()
        check(0, [1, 2])
        redoState()
        check(1, [2, 1])
        redoState()
        check(2, [2, 1])
    }
})

/** Copy's clipboard text for a selection (commands/copy: stored order, its own store, no folders). */
const copyText = (source: State, selection: Entity[]) => {
    const of = (kind: Kind) =>
        inStoredOrder(
            source,
            selection.filter((entity) => entity.type === kind.type),
            (entity) => entity,
        )
    const chart = {
        initialLife: source.initialLife,
        isDynamicStages: source.isDynamicStages,
        groups: source.groups,
        stages: source.stages,
        slides: [],
        ...Object.fromEntries(kinds.map((kind) => [kind.chart, of(kind)])),
    } as unknown as Chart
    const store = createStore(chart, source.bpms)
    const entities = serializeToLevelDataEntities(
        source.initialLife,
        source.isDynamicStages,
        store,
        source.groups,
        source.stages,
    )
    return JSON.stringify({
        lane: 0,
        beat: 4,
        entities,
        ...serializeEditorMetadata(entities, store),
    })
}

/** Paste's adds for clipboard text, in the parsed chart's order (tools/paste: `transform`, `pastes`). */
const pasteText = (target: State, text: string, beatOffset: number) => {
    const data = parseClipboardData(JSON.parse(text))
    const chart = parseLevelDataChart(data.entities, data.defaultGuideColors)
    const mapped = (ids: Map<number, unknown>, from: Map<number, unknown>, id: number) =>
        [...ids.keys()][[...from.keys()].indexOf(id)]
    return edits(target, (t) => {
        for (const kind of kinds)
            for (const object of chart[kind.chart] as Record<string, number>[]) {
                const moved: Record<string, number> = {
                    ...object,
                    beat: (object.beat ?? 0) + beatOffset,
                }
                if (kind.track === 'stageId')
                    moved.stageId = mapped(target.stages, chart.stages, object.stageId!) as number
                if (kind.track === 'groupId')
                    moved.groupId = mapped(target.groups, chart.groups, object.groupId!) as number
                kind.add(t, moved as never)
            }
    })
}

test('copied and pasted same-beat objects keep their order, whatever the selection order', () => {
    for (const kind of kinds) {
        const before = edits(pair(kind), (t) => {
            // The reverse order on the other track, where there is one.
            if (!kind.track) return
            add(t, kind, 4, 12, 2)
            add(t, kind, 4, 11, 2)
        })
        const selection = [...[1, 2].map((tag) => entityAt(before, kind, 4, tag))]
        if (kind.track) selection.push(...[11, 12].map((tag) => entityAt(before, kind, 4, tag, 2)))
        for (const order of [selection, [...selection].reverse()]) {
            const text = copyText(before, order)
            const pasted = pasteText(before, text, 8)
            assertKept(pasted, kind, 12, [1, 2])
            if (kind.track) assertKept(pasted, kind, 12, [12, 11], 2)
            // The source is untouched.
            assertKept(pasted, kind, 4, [1, 2])
        }
    }
})

/** A state with a same-beat triple in an unsorted order on each track of every kind. */
const triples = () =>
    edits(
        baseState(),
        ...kinds.flatMap((kind) => [
            (t: Transaction) => add(t, kind, 4, 3),
            (t: Transaction) => add(t, kind, 4, 1),
            (t: Transaction) => add(t, kind, 4, 2),
            ...(kind.track
                ? [
                      (t: Transaction) => add(t, kind, 4, 11, 2),
                      (t: Transaction) => add(t, kind, 4, 13, 2),
                      (t: Transaction) => add(t, kind, 4, 12, 2),
                  ]
                : []),
        ]),
    )

const assertTriples = (source: State, restored: State, name: string) => {
    for (const kind of kinds) {
        assert.deepEqual(
            seen(restored, kind, 4, sameTrack(kind, source, restored, 1)),
            [3, 1, 2],
            `${name}: ${kind.name}`,
        )
        if (kind.track)
            assert.deepEqual(
                seen(restored, kind, 4, sameTrack(kind, source, restored, 2)),
                [11, 13, 12],
                `${name}: ${kind.name}`,
            )
    }
}

test("the auto save, the journal's level data and the clipboard keep same-beat order", () => {
    const source = triples()
    for (const kind of kinds) assertKept(source, kind, 4, [3, 1, 2])
    const levelData = levelDataOf(source)
    const metadata = serializeEditorMetadata(levelData.entities, source.store)

    // The auto save (history/autoSave): written as JSON text, read back as the app reads it.
    const autoSave = parseAutoSave(
        JSON.parse(JSON.stringify(serializeAutoSave(levelData, 'chart.json', metadata))),
    )
    assertTriples(
        source,
        openLevelData(
            autoSave.levelData.entities,
            autoSave.levelData.bgmOffset,
            autoSave.defaultGuideColors,
        ),
        'auto save',
    )

    // The journal's levelDataGz: gzip level 1, base64, decoded into level data.
    const bytes = gzip(JSON.stringify(levelData), { level: 1 })
    const base64 = Buffer.from(bytes).toString('base64')
    const decoded = JSON.parse(
        new TextDecoder().decode(ungzip(Buffer.from(base64, 'base64'))),
    ) as typeof levelData
    assertTriples(
        source,
        openLevelData(decoded.entities, decoded.bgmOffset, metadata.defaultGuideColors),
        'journal level data',
    )

    // The records a journal's state is stored as (the flush), and the clipboard.
    assertTriples(source, stateFromRecords(toRecords(source)), 'records')
    const selection = kinds.flatMap((kind) => [
        ...[3, 1, 2].map((tag) => entityAt(source, kind, 4, tag)),
        ...(kind.track ? [11, 13, 12].map((tag) => entityAt(source, kind, 4, tag, 2)) : []),
    ])
    const text = copyText(source, selection.reverse())
    const clipboard = parseLevelDataChart(parseClipboardData(JSON.parse(text)).entities)
    for (const kind of kinds) {
        const tracks = [...(kind.track === 'groupId' ? clipboard.groups : clipboard.stages).keys()]
        const track = kind.track ? (tracks[0] as number) : 1
        assert.deepEqual(chartOrder(clipboard, kind, 4, track), [3, 1, 2], kind.name)
    }
    assertTriples(source, pasteText(baseState(), text, 0), 'clipboard')
})
