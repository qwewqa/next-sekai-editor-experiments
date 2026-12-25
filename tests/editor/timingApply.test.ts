import assert from 'node:assert/strict'
import test from 'node:test'
import { maxBeat, maxMeter } from '../../src/chart/limits'
import type { NoteObject } from '../../src/chart/note'
import {
    buildTimingState,
    collectBpmEntities,
    createTimingEditGuard,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
} from '../../src/editor/commands/timing/applyTiming'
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
import { addBpm } from '../../src/state/mutations/bpm'
import { addNote } from '../../src/state/mutations/slides/note'
import { createTransaction } from '../../src/state/transaction'
import type { MappedTempoChart } from '../../src/tempoDetect/types'
import { baseState, groupId, stageId } from './sameBeatKinds'

const noteObject = (beat: number, isAttached = false): NoteObject => ({
    groupId: groupId(1),
    stageId: stageId(1),
    beat,
    elevation: 0,
    noteStyle: 'default',
    connectorStyle: 'default',
    noteType: isAttached ? 'forceTick' : 'default',
    isAttached,
    left: -1,
    size: 2,
    isCritical: false,
    flickDirection: 'none',
    isFake: false,
    sfx: 'default',
    isConnectorSeparator: false,
    connectorType: 'active',
    connectorEase: 'linear',
    connectorIsFake: false,
    connectorActiveIsCritical: false,
    connectorGuideAlpha: 1,
    connectorLayer: 'top',
    connectorIsPassThrough: false,
    connectorPresentation: 'default',
})

const sampleMapped = (overrides: Partial<MappedTempoChart> = {}): MappedTempoChart => ({
    offset: -0.375,
    bpms: [
        { beat: 0, bpm: 128, meter: 4 },
        { beat: 16, bpm: 160, meter: 3 },
    ],
    sections: [],
    previewBeats: [],
    ...overrides,
})

test('BPM and meter validation enforces documented bounds', () => {
    assert.equal(isValidTimingBpm(1), true)
    assert.equal(isValidTimingBpm(128.5), true)
    assert.equal(isValidTimingBpm(MAX_TIMING_BPM), true)
    assert.equal(isValidTimingBpm(0.99), false)
    assert.equal(isValidTimingBpm(0), false)
    assert.equal(isValidTimingBpm(-120), false)
    assert.equal(isValidTimingBpm(MAX_TIMING_BPM + 1), false)
    assert.equal(isValidTimingBpm(Number.NaN), false)
    assert.equal(isValidTimingBpm(Number.POSITIVE_INFINITY), false)

    assert.equal(isValidTimingMeter(4), true)
    assert.equal(isValidTimingMeter(0.5), true)
    assert.equal(isValidTimingMeter(maxMeter), true)
    assert.equal(isValidTimingMeter(0), false)
    assert.equal(isValidTimingMeter(-4), false)
    assert.equal(isValidTimingMeter(maxMeter + 1), false)
    assert.equal(isValidTimingMeter(Number.NaN), false)
})

test('buildTimingState rejects invalid maps before mutating state', () => {
    const start = baseState()
    assert.throws(
        () => buildTimingState(start, sampleMapped({ bpms: [{ beat: 4, bpm: 120, meter: 4 }] })),
        /beat 0/,
    )
    assert.throws(
        () => buildTimingState(start, sampleMapped({ bpms: [{ beat: 0, bpm: 0, meter: 4 }] })),
        RangeError,
    )
    assert.throws(
        () =>
            buildTimingState(
                start,
                sampleMapped({ bpms: [{ beat: 0, bpm: 120, meter: maxMeter + 1 }] }),
            ),
        RangeError,
    )
    assert.throws(() => buildTimingState(start, sampleMapped({ offset: Number.NaN })), RangeError)
    assert.throws(
        () => buildTimingState(start, sampleMapped({ offset: Number.POSITIVE_INFINITY })),
        RangeError,
    )
    assert.throws(
        () =>
            buildTimingState(
                start,
                sampleMapped({
                    bpms: [
                        { beat: 0, bpm: 120, meter: 4 },
                        { beat: maxBeat + 1, bpm: 120, meter: 4 },
                    ],
                }),
            ),
        RangeError,
    )
    assert.throws(
        () =>
            buildTimingState(
                start,
                sampleMapped({
                    bpms: [
                        { beat: 0, bpm: 120, meter: 4 },
                        { beat: 4, bpm: 130, meter: 4 },
                        { beat: 4, bpm: 140, meter: 4 },
                    ],
                }),
            ),
        RangeError,
    )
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

test('applying a timing map updates BPMs, offset and attached slide ticks atomically with one-step Undo and Redo', () => {
    resetTestChart()
    const initial = liveState.value
    const tx = createTransaction(initial)
    addBpm(tx, { beat: 8, bpm: 90, meter: 4 })
    const slideId = createSlideId()
    const head = addNote(tx, slideId, noteObject(0))
    const tick = addNote(tx, slideId, noteObject(12, true))
    const tail = addNote(tx, slideId, noteObject(24))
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

    const { nextState, input } = buildTimingState(before, sampleMapped())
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
    assert.ok(tick[0] && tail[0])

    undoState()
    const undone = liveState.value
    assert.equal(undone.bgm.offset, 0.25)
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
