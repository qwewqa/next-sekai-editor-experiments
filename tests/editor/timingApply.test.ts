import assert from 'node:assert/strict'
import test from 'node:test'
import { maxBeat, maxMeter } from '../../src/chart/limits'
import {
    createTimingEditGuard,
    buildTimingState as tryTiming,
} from '../../src/editor/commands/timing/applyTiming'
import {
    createTimingDraftHistory,
    nudgeSectionByMs,
    scaleSong,
    setTime,
} from '../../src/editor/timing/core/draft'
import {
    collectBpmEntities,
    importChartToTimingDraft,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
} from '../../src/editor/timing/core/math'
import { quantize, readTimingPositions } from '../../src/editor/timing/core/positions'
import type { TimingDraft } from '../../src/editor/timing/types'
import {
    captureStep,
    createOperation,
    type NativeOperationInput,
} from '../../src/history/operations'
import { createSessionDescriptor, session } from '../../src/history/session'
import {
    liveState,
    peek,
    pushState,
    redoState,
    replaceState,
    resetStates,
    undoState,
} from '../../src/history/stack'
import { createSlideId } from '../../src/state/entities/slides'
import { beatToTime } from '../../src/state/integrals/bpms'
import { addBpm } from '../../src/state/mutations/bpm'
import { addNote } from '../../src/state/mutations/slides/note'
import { createTransaction } from '../../src/state/transaction'
import { note } from './chartFixture'
import { add, baseState, entitiesAt, kinds, seen } from './sameBeatKinds'

const buildTimingState = (...args: Parameters<typeof tryTiming>) => {
    const result = tryTiming(...args)
    assert.ok(!('error' in result))
    return result
}

const noteObject = (beat: number, isAttached = false) =>
    note(beat, -1, { elevation: 0, isAttached, noteType: isAttached ? 'forceTick' : 'default' })

const sampleDraft = {
    offset: -0.375,
    anchors: [
        { id: 'a', beat: 0, bpm: 128, meter: 4 },
        { id: 'b', beat: 16, bpm: 160, meter: 3 },
    ],
} as const satisfies TimingDraft

test('BPM and meter validation enforces documented bounds', () => {
    for (const bpm of [1, 128.5, MAX_TIMING_BPM])
        assert.equal(isValidTimingBpm(bpm), true, String(bpm))
    for (const bpm of [0.99, 0, -120, MAX_TIMING_BPM + 1, NaN, Infinity])
        assert.equal(isValidTimingBpm(bpm), false, String(bpm))
    for (const meter of [4, 0.5, maxMeter])
        assert.equal(isValidTimingMeter(meter), true, String(meter))
    for (const meter of [0, -4, maxMeter + 1, NaN])
        assert.equal(isValidTimingMeter(meter), false, String(meter))
})

test('Apply rejects invalid drafts before mutating state', () => {
    const start = baseState()
    const [first, last] = sampleDraft.anchors
    const rejects = (patch: Partial<TimingDraft>, reason: RegExp) =>
        assert.throws(() => buildTimingState(start, { ...sampleDraft, ...patch }), reason)
    rejects({ anchors: [last] }, /missingInitialBpm/)
    rejects({ anchors: [{ ...first, bpm: 0 }] }, /invalidBpm/)
    rejects({ anchors: [{ ...first, meter: maxMeter + 1 }] }, /invalidMeter/)
    rejects({ offset: Number.NaN }, /invalidOffset/)
    rejects({ offset: Number.POSITIVE_INFINITY }, /invalidOffset/)
    rejects({ anchors: [first, { ...last, beat: maxBeat + 1 }] }, /invalidBeat/)
    rejects({ anchors: [first, last, { ...last, bpm: 140 }] }, /nonMonotonicBeat/)
})

test('Apply keeps an imported tempo on a moved marker without allowing a new copy', () => {
    for (const bpm of [0.5, MAX_TIMING_BPM + 1]) {
        const tx = createTransaction(baseState())
        const [imported] = addBpm(tx, { beat: 8, bpm, meter: 4 })
        const chart = tx.commit([imported!])
        const draft = importChartToTimingDraft(chart)
        const anchors = draft.anchors.map((a, i) => (i === 0 ? { ...a, bpm: 137 } : a))
        const { nextState } = buildTimingState(chart, { ...draft, anchors })
        assert.equal(nextState.selectedEntities[0], imported)
        assert.deepEqual(importChartToTimingDraft(nextState).anchors, anchors)
        const moved = [anchors[0]!, { ...anchors[1]!, beat: 9 }]
        const edited = buildTimingState(chart, { ...draft, anchors: moved })
        assert.deepEqual(importChartToTimingDraft(edited.nextState).anchors, moved)
        assert.throws(
            () =>
                buildTimingState(chart, {
                    ...draft,
                    anchors: [...anchors, { ...anchors[1]!, id: 'new', beat: 16 }],
                }),
            /invalidBpm/,
        )
    }
})

test('Apply leaves untouched BPM stacks and the selection in place', () => {
    const tx = createTransaction(baseState())
    const [earlier] = addBpm(tx, { beat: 4, bpm: 180, meter: 3 })
    addBpm(tx, { beat: 4, bpm: 90, meter: 4 })
    const chart = tx.commit([earlier!])
    const draft = importChartToTimingDraft(chart)
    const offset = buildTimingState(chart, { ...draft, offset: 0.25 })
    assert.equal(offset.nextState.store, chart.store)
    assert.equal(offset.nextState.bpms, chart.bpms)
    assert.equal(offset.nextState.selectedEntities, chart.selectedEntities)
    assert.deepEqual(offset.input, {
        id: 'nse.header.set',
        data: { field: 'bgmOffset', before: 0, after: 0.25 },
    })

    const edit = (index: number) =>
        buildTimingState(chart, {
            ...draft,
            anchors: draft.anchors.map((anchor, i) =>
                i === index ? { ...anchor, bpm: 145 } : anchor,
            ),
        })
    const stack = (state: typeof chart) =>
        collectBpmEntities(state)
            .filter((b) => b.beat === 4)
            .map((b) => b.bpm)
    const other = edit(0)
    assert.deepEqual(stack(other.nextState), [180, 90])
    assert.equal(other.nextState.selectedEntities[0], earlier)
    assert.deepEqual(other.input, { id: 'nse.bpm.timing', data: { sections: 3, replaced: 3 } })
    const changed = edit(1)
    assert.deepEqual(stack(changed.nextState), [145])
    assert.deepEqual(changed.nextState.selectedEntities, [])
})

test('reversing a nudge or Time edit leaves a BPM stack intact', () => {
    const tx = createTransaction(baseState())
    const [earlier] = addBpm(tx, { beat: 4, bpm: 180, meter: 3 })
    addBpm(tx, { beat: 4, bpm: 150, meter: 4 })
    addBpm(tx, { beat: 5, bpm: 120, meter: 4 })
    const chart = tx.commit([earlier!])
    const draft = { ...importChartToTimingDraft(chart), offset: 0.15 }
    for (const lock of [false, true]) {
        const history = createTimingDraftHistory(draft)
        const commit = (edit: ReturnType<typeof setTime>) => {
            assert.ok(edit.ok)
            history.commit(edit.draft, edit.selectedId)
        }
        for (const ms of [10, -10]) commit(nudgeSectionByMs(history.current().draft, 1, ms, lock))
        for (const t of [2.551, 2.55]) commit(setTime(history.current().draft, 2, t, lock))
        const restored = history.current().draft
        assert.deepEqual(restored, draft)
        assert.equal(buildTimingState(chart, restored).nextState.store, chart.store)
    }
})

const makeOperation = (input: NativeOperationInput) =>
    createOperation(input, { locale: 'en', describe: () => input.id })

const resetTestChart = () => {
    session.value = createSessionDescriptor()
    resetStates(
        {
            isDirty: false,
            step: captureStep({
                kind: 'init',
                operation: makeOperation({ id: 'nse.origin', data: { origin: 'new' } }),
            }),
            state: baseState(),
        },
        'new',
    )
}

test('changing just the offset moves notes and event stacks together without changing their audio times', () => {
    const tx = createTransaction(baseState())
    const [first] = addNote(tx, createSlideId(), noteObject(1))
    const events = kinds.filter(({ type }) => type !== 'bpm')
    const selected = events.map((kind) => {
        const [entity] = add(tx, kind, 1, 3)
        add(tx, kind, 1, 2)
        add(tx, kind, 2, 4)
        return entity!
    })
    const chart = tx.commit([first!, ...selected])
    const draft = importChartToTimingDraft(chart)
    const { nextState: after } = buildTimingState(chart, { ...draft, offset: -0.5 })
    assert.equal(after.bpms, chart.bpms)
    assert.equal(after.selectedEntities[0]?.beat, 2)
    assert.equal(chart.selectedEntities[0]?.beat, 1)
    for (const [i, kind] of events.entries()) {
        assert.deepEqual(seen(after, kind, 2), [3, 2], kind.name)
        assert.deepEqual(seen(after, kind, 3), [4], kind.name)
        assert.equal(after.selectedEntities[i + 1], entitiesAt(after, kind, 2)[0])
    }
    assert.equal(
        buildTimingState(chart, { ...draft, offset: 0.5 }).nextState.selectedEntities[0]?.beat,
        0,
    )
    assert.deepEqual(tryTiming(chart, { ...draft, offset: 0.501 }), { error: 'beforeStart' })
    assert.deepEqual(tryTiming(chart, { ...draft, offset: -maxBeat }), { error: 'pastEnd' })
})

test('doubling the tempo keeps exact beats at a nonzero offset', () => {
    const tx = createTransaction(baseState())
    const [note] = addNote(tx, createSlideId(), noteObject(4))
    const state = tx.commit([note!])
    const chart = { ...state, bgm: { ...state.bgm, offset: 0.01 } }
    const doubled = scaleSong(importChartToTimingDraft(chart), 2)
    assert.ok(doubled.ok)
    const { draft } = doubled
    assert.equal(quantize(readTimingPositions(chart), chart.bpms, draft, { division: 4 }).count, 0)
    assert.equal(buildTimingState(chart, draft).nextState.selectedEntities[0]?.beat, 8)
})

test('Quantize follows the original bars and the new bars in a fractional meter', () => {
    const tx = createTransaction(baseState())
    addBpm(tx, { beat: 2, bpm: 120, meter: 3.5 })
    const selected = [5.5, 6, 6.5].map((beat) => addNote(tx, createSlideId(), noteObject(beat))[0]!)
    const chart = tx.commit(selected)
    const draft = { ...importChartToTimingDraft(chart), offset: -0.125 }
    const result = quantize(readTimingPositions(chart), chart.bpms, draft, { division: 1 })
    const { nextState } = buildTimingState(chart, draft, result.positions)
    assert.deepEqual(
        nextState.selectedEntities.map((n) => n.beat),
        [5.5, 6.25, 6.5],
    )
})

test('Quantize uses the original grid for eligibility and keeps the result through later edits', () => {
    const tx = createTransaction(baseState())
    const notes = [1, 1.25, 4 / 3, 4].map(
        (beat) => addNote(tx, createSlideId(), noteObject(beat))[0]!,
    )
    const chart = tx.commit(notes)
    const original = readTimingPositions(chart)
    const draft = {
        offset: -0.05,
        anchors: [
            { id: 'a', beat: 0, bpm: 120, meter: 4 },
            { id: 'b', beat: 4, bpm: 120, meter: 4 },
        ],
    }
    const { positions, count } = quantize(original, chart.bpms, draft, { division: 4, section: 0 })
    assert.equal(count, 2)
    for (const [offset, first] of [
        [-0.05, 1],
        [-0.175, 1.25],
    ] as const) {
        const { nextState } = buildTimingState(chart, { ...draft, offset }, positions)
        const moved = nextState.selectedEntities
        assert.deepEqual(
            moved.slice(0, 2).map((n) => n.beat),
            [first, first + 0.25],
        )
        // The triplet and the note in the next section keep their original times.
        for (const i of [2, 3])
            assert.ok(
                Math.abs(beatToTime(nextState.bpms, moved[i]!.beat) + offset - original[i]!.timeS) <
                    1e-12,
            )
    }
    assert.equal(quantize(positions, chart.bpms, draft, { division: 4, section: 0 }).count, 0)
    assert.equal(
        quantize(positions, chart.bpms, draft, { division: 4, includeOffGrid: true }).count,
        2,
    )
})

test('Quantize keeps all events and time scales in order when their beats coincide', () => {
    const tx = createTransaction(baseState())
    const events = kinds.filter(({ type }) => type !== 'bpm')
    for (const kind of events) {
        add(tx, kind, 0.9, 3)
        add(tx, kind, 1, 5)
        add(tx, kind, 1, 4)
        add(tx, kind, 1.1, 7)
    }
    const chart = tx.commit([])
    const draft = importChartToTimingDraft(chart)
    const { positions, count } = quantize(readTimingPositions(chart), chart.bpms, draft, {
        division: 1,
        includeOffGrid: true,
    })
    assert.equal(count, events.length * 2)
    const { nextState, input } = buildTimingState(chart, draft, positions)
    assert.equal(input.id, 'nse.object.move')
    for (const kind of events) assert.deepEqual(seen(nextState, kind, 1), [3, 5, 4, 7], kind.name)
})

test('Apply preserves slide timing, geometry and selection through tempo and offset changes and Undo', () => {
    resetTestChart()
    const initial = liveState.value
    const tx = createTransaction(initial)
    addBpm(tx, { beat: 8, bpm: 90, meter: 4 })
    const slideId = createSlideId()
    const head = addNote(tx, slideId, noteObject(0))
    addNote(tx, slideId, noteObject(12, true))
    addNote(tx, slideId, { ...noteObject(24), left: 5 })
    const initialBpm = collectBpmEntities(initial)[0]!
    const prepared = {
        ...tx.commit([initialBpm, head[0]!]),
        bgm: { ...initial.bgm, offset: 0.25 },
    }
    pushState(
        makeOperation({
            id: 'nse.header.set',
            data: { field: 'bgmOffset', before: 0, after: 0.25 },
        }),
        prepared,
    )

    const before = liveState.value
    assert.equal(collectBpmEntities(before).length, 2)
    assert.equal(before.bgm.offset, 0.25)
    assert.equal(
        before.selectedEntities.some((entity) => entity.type === 'bpm'),
        true,
    )

    const { nextState, input } = buildTimingState(before, sampleDraft)
    assert.deepEqual(input, {
        id: 'nse.bpm.timing',
        data: {
            sections: 2,
            replaced: 2,
            offset: { before: 0.25, after: -0.375 },
        },
    })
    assert.equal(pushState(makeOperation(input), nextState), true)

    const after = liveState.value
    assert.equal(after.bgm.offset, -0.375)
    const afterBpms = collectBpmEntities(after).sort((a, b) => a.beat - b.beat)
    assert.deepEqual(
        afterBpms.map(({ beat, bpm, meter }) => ({ beat, bpm, meter })),
        [
            { beat: 0, bpm: 128, meter: 4 },
            { beat: 16, bpm: 160, meter: 3 },
        ],
    )
    assert.equal(
        after.selectedEntities.some((entity) => entity.type === 'bpm'),
        false,
    )
    assert.equal(
        after.selectedEntities.some((entity) => entity.type === 'note'),
        true,
    )
    assert.equal(after.store.slides.note.get(slideId)?.length, 3)
    const notes = (state: typeof before) => state.store.slides.note.get(slideId)!
    const times = (state: typeof before) =>
        notes(state).map(({ beat }) => beatToTime(state.bpms, beat) + state.bgm.offset)
    times(after).forEach((time, i) => assert.ok(Math.abs(time - times(before)[i]!) < 1e-12))
    assert.equal(after.selectedEntities[0], notes(after)[0])
    const tickLeft = (state: typeof before) => notes(state)[1]!.left
    assert.ok(Math.abs(tickLeft(after) - tickLeft(before)) < 1e-12)

    undoState()
    const undone = liveState.value
    assert.equal(undone.bgm.offset, 0.25)
    assert.deepEqual(notes(undone), notes(before))
    const undoneBpms = collectBpmEntities(undone).sort((a, b) => a.beat - b.beat)
    assert.deepEqual(
        undoneBpms.map(({ beat, bpm, meter }) => ({ beat, bpm, meter })),
        [
            { beat: 0, bpm: 120, meter: 4 },
            { beat: 8, bpm: 90, meter: 4 },
        ],
    )

    redoState()
    const redone = liveState.value
    assert.equal(redone.bgm.offset, -0.375)
    assert.deepEqual(notes(redone), notes(after))
    assert.equal(collectBpmEntities(redone).length, 2)
})

test('scoped edit guard survives BGM audio attach and Choose Audio while refusing chart edits and peeks', () => {
    resetTestChart()
    const guard = createTimingEditGuard()
    try {
        assert.equal(guard.isCurrent(), true)

        replaceState({
            ...liveState.value,
            bgm: { ...liveState.value.bgm, filename: 'song.mp3' },
        })
        assert.equal(guard.isCurrent(), true)

        pushState(
            makeOperation({
                id: 'nse.bgm.change',
                data: {
                    file: {
                        before: null,
                        after: { text: 'picked.mp3' },
                    },
                },
            }),
            {
                ...liveState.value,
                bgm: { ...liveState.value.bgm, filename: 'picked.mp3' },
            },
        )
        assert.equal(guard.isCurrent(), true)

        peek.value = { source: 'test', state: liveState.value }
        assert.equal(guard.isCurrent(), false)
        peek.value = undefined
        assert.equal(guard.isCurrent(), false)
    } finally {
        guard.dispose()
    }

    const bpmGuard = createTimingEditGuard()
    try {
        const tx = createTransaction(liveState.value)
        addBpm(tx, { beat: 4, bpm: 150, meter: 4 })
        pushState(
            makeOperation({ id: 'nse.object.add', data: { subject: 'bpm', created: 1 } }),
            tx.commit([]),
        )
        assert.equal(bpmGuard.isCurrent(), false)
    } finally {
        bpmGuard.dispose()
    }

    const offsetGuard = createTimingEditGuard()
    try {
        pushState(
            makeOperation({
                id: 'nse.header.set',
                data: { field: 'bgmOffset', before: 0, after: 0.5 },
            }),
            { ...liveState.value, bgm: { ...liveState.value.bgm, offset: 0.5 } },
        )
        assert.equal(offsetGuard.isCurrent(), false)
    } finally {
        offsetGuard.dispose()
    }

    const sessionGuard = createTimingEditGuard()
    try {
        resetTestChart()
        assert.equal(sessionGuard.isCurrent(), false)
    } finally {
        sessionGuard.dispose()
    }
})
