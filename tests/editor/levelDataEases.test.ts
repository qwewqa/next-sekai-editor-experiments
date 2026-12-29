import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chart } from '../../src/chart'
import { parseLevelDataChart } from '../../src/chart/parse/levelData'
import { eases, type TimeScaleEase } from '../../src/ease'
import { serializeToLevelData } from '../../src/levelData/serialize'
import { createState } from '../../src/state'
import { groupId, note, stageA as stageId } from './chartFixture'

const chart = (ease: TimeScaleEase): Chart => ({
    initialLife: 1000,
    isDynamicStages: true,
    bpms: [{ beat: 0, bpm: 120 }],
    groups: new Map([[groupId, { name: 'Default' }]]),
    stages: new Map([
        [
            stageId,
            { name: 'Stage', isFromStart: true, isUntilEnd: true, generateSimLines: 'global' },
        ],
    ]),
    cameraEvents: [
        {
            beat: 1,
            cameraLeft: -6,
            cameraSize: 12,
            cameraZoom: 1,
            cameraZoomTargetLane: 0,
            cameraZoomTargetY: 0,
            cameraZoomVerticalAlign: 'default',
            cameraRotation: 0,
            cameraStageTilt: 0,
            eventEase: ease,
        },
    ],
    stageMaskEvents: [
        { stageId, beat: 1, maskLeft: -6, maskSize: 12, isMaskNotes: false, eventEase: ease },
    ],
    stagePivotEvents: [
        {
            stageId,
            beat: 1,
            pivotLane: 0,
            divisionSize: 2,
            divisionParity: 'even',
            yOffset: 0,
            yOffsetBeat: 0,
            eventEase: ease,
        },
    ],
    stageStyleEvents: [
        {
            stageId,
            beat: 1,
            editorLane: 0,
            laneColor: 'default',
            judgmentLineColor: 'neutral',
            judgmentLineStyle: 'default',
            leftBorderStyle: 'default',
            rightBorderStyle: 'default',
            isFullWidth: false,
            noteAlpha: 1,
            laneAlpha: 1,
            judgmentLineAlpha: 1,
            divisionLineAlpha: 1,
            eventEase: ease,
        },
    ],
    stageTransformEvents: [
        {
            stageId,
            beat: 1,
            rotation: 0,
            xTranslation: 0,
            yTranslation: 0,
            elevation: 0,
            anchor: 'default',
            rotationCenter: 'mask',
            centerXOffset: 0,
            centerYOffset: 0,
            eventEase: ease,
        },
    ],
    timeScales: [
        {
            groupId,
            beat: 1,
            editorLane: 0,
            timeScale: 2,
            skip: 0,
            timeScaleEase: ease,
            timeScaleTransition: 'timeScale',
            hideNotes: false,
        },
    ],
    slides: [[note(1, -1, { connectorEase: ease }), note(2, -1, { connectorEase: ease })]],
})

const serialize = (source: Chart) => {
    const state = createState(source, 0)
    return serializeToLevelData(
        state.initialLife,
        state.isDynamicStages,
        0,
        state.store,
        state.groups,
        state.stages,
    ).entities
}

const fields = (entities: ReturnType<typeof serialize>, name: string) =>
    entities.flatMap((entity) =>
        entity.data.flatMap((data) => (data.name === name && 'value' in data ? [data] : [])),
    )

test('notes, events and time scales write None as NONE and In Step as IN_STEP', () => {
    for (const [ease, value] of [
        ['none', 0],
        ['linear', 1],
        ['outInCirc', 29],
        ['inStep', 38],
        ['outStep', 39],
        ['inOutStep', 40],
        ['outInStep', 41],
    ] as const) {
        const entities = serialize(chart(ease))
        for (const [name, count] of [
            ['connectorEase', 2],
            ['ease', 5],
            ['#TIMESCALE_EASE', 1],
        ] as const) {
            const written = fields(entities, name).map((data) => data.value)
            assert.deepEqual(written, Array<number>(count).fill(value), `${name} ${ease}`)
        }
    }
})

test('every allowed ease round trips through level data', () => {
    const timeScaleEases = eases.filter(
        (ease): ease is TimeScaleEase => !ease.endsWith('Back') && !ease.endsWith('Elastic'),
    )
    const base = chart('linear')
    const entities = serialize({
        ...base,
        groups: new Map([[groupId, { name: 'A' }]]),
        stages: new Map([[stageId, { ...base.stages.get(stageId)!, name: 'S' }]]),
        cameraEvents: eases.map((eventEase, beat) => ({
            ...base.cameraEvents[0]!,
            beat,
            cameraZoomVerticalAlign: 'center' as const,
            cameraStageTilt: 1,
            eventEase,
        })),
        stageMaskEvents: [],
        stagePivotEvents: [],
        stageStyleEvents: [],
        stageTransformEvents: [],
        timeScales: timeScaleEases.map((timeScaleEase, beat) => ({
            ...base.timeScales[0]!,
            beat,
            editorLane: -6,
            timeScale: 1,
            timeScaleEase,
        })),
        slides: eases.map((connectorEase, i) => [
            note(i * 2, -1, { connectorEase }),
            note(i * 2 + 1, -1),
        ]),
    })

    const written = (name: string) => new Set(fields(entities, name).map((data) => data.value))
    const codes = Array.from({ length: 42 }, (_, value) => value)
    assert.deepEqual(written('connectorEase'), new Set(codes))
    assert.deepEqual(written('ease'), new Set(codes))
    assert.deepEqual(written('#TIMESCALE_EASE'), new Set(codes.filter((v) => v < 30 || v >= 38)))

    const parsed = parseLevelDataChart(entities)
    const byBeat = (a: { beat: number }, b: { beat: number }) => a.beat - b.beat
    const heads = parsed.slides.map(([head]) => head!)
    assert.deepEqual(
        heads.sort(byBeat).map((head) => head.connectorEase),
        eases,
    )
    assert.deepEqual(
        parsed.cameraEvents.sort(byBeat).map((event) => event.eventEase),
        eases,
    )
    assert.deepEqual(
        parsed.timeScales.sort(byBeat).map((change) => change.timeScaleEase),
        timeScaleEases,
    )

    for (const value of [30, 37, 42]) {
        const copy = structuredClone(entities)
        fields(copy, '#TIMESCALE_EASE')[0]!.value = value
        assert.throws(
            () => parseLevelDataChart(copy),
            { reason: 'unknownValue', params: ['#TIMESCALE_EASE'] },
            `time scale ease ${value}`,
        )
    }
})
