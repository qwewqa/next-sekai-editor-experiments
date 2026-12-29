import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPreviewChart, createPreviewChartBuilder } from '../../src/preview/engine/chart'
import type { PreviewChart } from '../../src/preview/engine/model'
import { renderPreviewFrame } from '../../src/preview/engine/render'
import type { PreviewRenderer } from '../../src/preview/gl'
import { resolveSkin } from '../../src/preview/skin'
import { createState, type State } from '../../src/state'
import { editCharts, readPreviewChart } from '../helpers/previewCharts'
import { createPreviewEdits } from '../helpers/previewEdits'
import { rendererStubs } from '../helpers/previewRenderer'

// The builder merges changed slides into its last order. After any sequence of
// edits, undo, redo and jumps it must equal a fresh build element by element.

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
const frames = (chart: PreviewChart, times: number[]) => {
    draws = []
    for (const now of times)
        renderPreviewFrame(renderer, skin, chart, now, 1600, 900, 1600, 900, speed, false)
    return draws.join('\n')
}

const same = <T>(actual: T[], expected: T[], label: string) => {
    assert.equal(actual.length, expected.length, `${label} length`)
    for (const [index, value] of actual.entries())
        assert.equal(value, expected[index], `${label}[${index}]`)
}

const assertEqualBuild = (actual: PreviewChart, expected: PreviewChart, label: string) => {
    same(
        actual.notes.map((note) => note.source),
        expected.notes.map((note) => note.source),
        `${label} notes`,
    )
    same(
        actual.connectors.flatMap((c) => [c.head.source, c.tail.source]),
        expected.connectors.flatMap((c) => [c.head.source, c.tail.source]),
        `${label} connectors`,
    )
    same(
        actual.slides.map((slide) => slide.activeHead.source),
        expected.slides.map((slide) => slide.activeHead.source),
        `${label} slides`,
    )
    same(
        actual.chains.map((chain) => chain.infos),
        expected.chains.map((chain) => chain.infos),
        `${label} chains`,
    )
    same(
        actual.simLines.flatMap((line) => [line.left.source, line.right.source]),
        expected.simLines.flatMap((line) => [line.left.source, line.right.source]),
        `${label} sim lines`,
    )
    assert.deepEqual(actual, expected, label)
}

type Info = State['store']['slides']['info']

const withSlides = (state: State, order: (info: Info) => Info) => ({
    ...state,
    store: {
        ...state.store,
        slides: { ...state.store.slides, info: order(state.store.slides.info) },
    },
})

for (const path of editCharts) {
    test(`incremental builds equal fresh builds over random edits: ${path}`, () => {
        const first = createState(readPreviewChart(path), 0)
        const other = createState(readPreviewChart(path), 0)
        const states: State[] = [first]
        const { next, pick, edit, changes } = createPreviewEdits(path.length * 7919 + 1, states)
        const build = createPreviewChartBuilder()
        let built = 0
        const check = (state: State, label: string) => {
            const fresh = buildPreviewChart(state, speed)
            assertEqualBuild(build(state, speed), fresh, label)
            if (built++ % 10 === 0) {
                const end = Math.max(...fresh.notes.map((note) => note.targetTime))
                const times = [0.25, 0.5, 0.75].map((fraction) => end * fraction)
                assert.equal(
                    frames(build(state, speed), times),
                    frames(fresh, times),
                    `${label} draws`,
                )
            }
            return fresh
        }
        check(first, 'open')

        // A note of a later slide moves onto an earlier slide's note, then an
        // edit of the earlier slide moves it to the end of the map. Undoing that
        // edit puts it back before the tied note.
        const slides = [...first.store.slides.note.values()]
        const early = slides[1]![0]!
        const late = slides[Math.min(8, slides.length - 1)]![0]!
        const tied = edit(first, [late], () => ({ beat: early.beat }))
        const moved = edit(tied, [early], () => ({ left: early.left + 1 }))
        const tiedChart = check(tied, 'tie')
        const times = new Set(tiedChart.notes.map((note) => note.targetTime))
        assert.ok(times.size < tiedChart.notes.length, 'the tie exists')
        check(moved, 'edit tied slide')
        check(tied, 'undo it')
        states.push(tied, moved)

        // Unchanged slides swap places in the map.
        const swapped = withSlides(tied, (info) => {
            const entries = [...info]
            const a = entries.findIndex(([id]) => id === early.slideId)
            const b = entries.findIndex(([id]) => id === late.slideId)
            ;[entries[a], entries[b]] = [entries[b]!, entries[a]!]
            return new Map(entries)
        })
        check(swapped, 'swapped slides')
        states.push(swapped)

        changes.push(
            (state) => {
                const grid = state.store.grid
                return {
                    ...state,
                    store: {
                        ...state.store,
                        grid: { ...grid, timeScale: new Map(grid.timeScale) },
                    },
                }
            },
            (state) => {
                check(other, 'other chart')
                return state
            },
        )

        for (let step = 0; step < 60; step++) {
            const state = pick(states)
            const kind = Math.floor(next() * changes.length)
            const result = changes[kind]!(state, step)
            check(result, `step ${step} kind ${kind}`)
            states.push(result)
        }
    })
}
