import assert from 'node:assert/strict'
import test from 'node:test'
import { createCameraCompiler, createPreviewChartBuilder } from '../../src/preview/engine/chart'
import type { Quad } from '../../src/preview/engine/math'
import type { PreviewChart } from '../../src/preview/engine/model'
import { previewBackgroundQuad, renderPreviewFrame } from '../../src/preview/engine/render'
import type { PreviewRenderer } from '../../src/preview/gl'
import { resolveSkin } from '../../src/preview/skin'
import {
    applyMirror,
    createMirrorSender,
    selectedObjects,
    selectionPlaces,
    type MirrorState,
} from '../../src/preview/worker/mirror'
import { createState, type State } from '../../src/state'
import { editCharts, readPreviewChart } from '../helpers/previewCharts'
import { createPreviewEdits } from '../helpers/previewEdits'
import { rendererStubs } from '../helpers/previewRenderer'

// The preview's worker builds the chart from a copy of the state, sent as diffs and cloned as
// postMessage clones them. After any run of edits, undo and peek jumps, its chart must equal
// the main thread's, element by element and by what it draws, with the same selection.

const speed = 10

const sprite = { u0: 0, v0: 0, u1: 1, v1: 1 }
const skin = resolveSkin(() => sprite)
let draws: string[] = []
const renderer: PreviewRenderer = {
    ...rendererStubs,
    maxViewportSize: { width: 1600, height: 900 },
    draw(sprite, quad, z, alpha) {
        if (sprite && alpha > 0) draws.push(JSON.stringify([quad, z, alpha]))
    },
}
/** Playing frames, then paused frames with the selection's outline, and the background quads. */
const frames = (chart: PreviewChart, times: number[], objects: ReadonlySet<object>) => {
    draws = []
    const quads: Quad[] = []
    for (const now of times) {
        quads.push(
            renderPreviewFrame(renderer, skin, chart, now, 1600, 900, 1600, 900, speed, false),
        )
        renderPreviewFrame(
            renderer,
            skin,
            chart,
            now,
            1600,
            900,
            1600,
            900,
            speed,
            false,
            undefined,
            { objects, outline: (quad) => draws.push(`o${JSON.stringify(quad)}`) },
            true,
        )
    }
    return { draws: draws.join('\n'), quads }
}

/** Each note's place in the state: its slide and its index in the slide's infos. */
const places = (state: Pick<MirrorState, 'store'>) => {
    const result = new Map<object, string>()
    for (const [id, infos] of state.store.slides.info)
        for (const [index, info] of infos.entries()) result.set(info.note, `${id}:${index}`)
    for (const [id, connectors] of state.store.slides.connector)
        for (const [index, connector] of connectors.entries())
            result.set(connector, `${id}c${index}`)
    return result
}

const sameBySource = (
    worker: PreviewChart,
    workerState: MirrorState,
    main: PreviewChart,
    mainState: State,
    label: string,
) => {
    const workerPlaces = places(workerState)
    const mainPlaces = places(mainState)
    const path = (lookup: Map<object, string>) => (source: object | undefined) =>
        source ? lookup.get(source) : undefined
    const compare = (
        pick: (chart: PreviewChart, at: (source?: object) => unknown) => unknown[],
        what: string,
    ) => {
        const actual = pick(worker, path(workerPlaces))
        const expected = pick(main, path(mainPlaces))
        assert.equal(actual.length, expected.length, `${label} ${what} length`)
        for (const [index, value] of actual.entries())
            assert.equal(value, expected[index], `${label} ${what}[${index}]`)
    }
    compare((chart, at) => chart.notes.map((note) => at(note.source)), 'notes')
    compare(
        (chart, at) =>
            chart.connectors.flatMap((c) => [at(c.source), at(c.head.source), at(c.tail.source)]),
        'connectors',
    )
    compare((chart, at) => chart.slides.map((slide) => at(slide.activeHead.source)), 'slides')
    compare((chart, at) => chart.chains.map((chain) => at(chain.infos[0]?.note)), 'chains')
    compare(
        (chart, at) =>
            chart.simLines.flatMap((line) => [at(line.left.source), at(line.right.source)]),
        'sim lines',
    )
    // The worker's entities are copies, so the rest compares by value.
    assert.deepEqual(worker, main, label)
}

for (const path of editCharts) {
    test(`the worker's mirrored chart equals the main thread's over random edits: ${path}`, () => {
        const first = createState(readPreviewChart(path), 0)
        const other = createState(readPreviewChart(path), 0)
        const states: State[] = [first]
        const { next, pick, changes } = createPreviewEdits(path.length * 104729 + 3, states)

        // The main thread's builder and the worker's, each long-lived as in the app.
        const mainBuild = createPreviewChartBuilder()
        const mainCameras = createCameraCompiler()
        const sender = createMirrorSender()
        let workerBuild = createPreviewChartBuilder()
        let mirror: MirrorState | undefined
        let checked = 0
        let sentSlides = 0
        const check = (state: State, label: string) => {
            const diff = sender.diff(state)
            if (diff) {
                const copy = structuredClone(diff)
                if (copy.reset) workerBuild = createPreviewChartBuilder()
                sentSlides += copy.slides?.changed.length ?? 0
                mirror = applyMirror(mirror, copy)
            }
            assert.ok(mirror, label)
            const main = mainBuild(state, speed)
            const worker = workerBuild(mirror, speed)
            sameBySource(worker, mirror, main, state, label)
            if (checked++ % 10 === 0) {
                // A selection of notes and connectors, sent as places in the slides.
                const selected = new Set<object>()
                for (const [id, infos] of state.store.slides.info) {
                    if (next() < 0.2) for (const info of infos) selected.add(info.note)
                    if (next() < 0.2)
                        for (const connector of state.store.slides.connector.get(id) ?? [])
                            selected.add(connector)
                }
                const copied = selectedObjects(
                    mirror,
                    structuredClone(selectionPlaces(state, selected)),
                )
                assert.equal(copied.size, selected.size, `${label} selection`)
                const end = Math.max(...main.notes.map((note) => note.targetTime))
                const times = [0.25, 0.5, 0.75].map((fraction) => end * fraction)
                const expected = frames(main, times, selected)
                const actual = frames(worker, times, copied)
                assert.equal(actual.draws, expected.draws, `${label} draws`)
                // The main thread's background quad, from the state's cameras alone.
                for (const [index, now] of times.entries())
                    assert.deepEqual(
                        previewBackgroundQuad(mainCameras(state), now, 1600, 900, false),
                        expected.quads[index],
                        `${label} background at ${now}`,
                    )
            }
        }
        check(first, 'open')

        changes.push((state, step) => {
            // A chart switch: a first copy, as onResetState asks for.
            sender.reset()
            check(other, `step ${step} other chart`)
            sender.reset()
            return state
        })

        for (let step = 0; step < 60; step++) {
            const state = pick(states)
            const kind = Math.floor(next() * changes.length)
            const result = changes[kind]!(state, step)
            check(result, `step ${step} kind ${kind}`)
            states.push(result)
        }
        // Diffs carried only what changed: far fewer slides than a copy per state.
        assert.ok(sentSlides < first.store.slides.info.size * 30, `${sentSlides} slides sent`)
    })
}
