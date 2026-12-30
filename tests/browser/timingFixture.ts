import { expect, type Locator, type Page } from '@playwright/test'
import type { ReaderV2WeakRegion } from '../../src/tempoDetect/types'
import { makeResult, makeSection } from '../helpers/tempoFixture'
import { makeClickTrackWav } from '../helpers/wav'
import { confirmWhenReady } from './confirmWhenReady'
import { openEditor } from './editorFixture'

export const disableAutoDetect = () =>
    localStorage.setItem('sonolus-next-sekai-editor.timingAutoDetect', 'false')

export const seedBgm = async (page: Page, wav: Buffer, offset = 0) =>
    page.evaluate(
        async ({ bytes, offset }) => {
            const { history, nextTick } = window.editorTest
            const data = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0)).buffer
            const ctx = new AudioContext()
            try {
                const buffer = await ctx.decodeAudioData(data)
                const state = history.liveState.value
                history.replaceState({
                    ...state,
                    bgm: { ...state.bgm, filename: 'click-120.wav', buffer, offset },
                })
                await nextTick()
            } finally {
                await ctx.close()
            }
        },
        { bytes: wav.toString('base64'), offset },
    )

export const openTimingEditor = async (page: Page) => {
    await page.evaluate(async () => {
        const { commands } = await import('/src/editor/commands/index.ts')
        const { runCommand } = await import('/src/editor/commands/runCommand.ts')
        void runCommand(commands.timing, 'button')
    })
    return page.getByRole('dialog', { name: 'Timing Editor' })
}

type Analysis = {
    stepBpm?: number
    beatTimesS?: number[]
    weakRegions?: readonly ReaderV2WeakRegion[]
}

/** The editor fixture has four notes at 120 BPM. A blank chart starts at 60 BPM. */
export const openTimingWithSong = async (
    page: Page,
    options: {
        seconds?: number
        offset?: number
        blank?: boolean
        analysis?: 'steady' | Analysis
    } = {},
) => {
    await openEditor(page)
    if (options.blank) await startBlankChart(page)
    await seedBgm(page, makeClickTrackWav(options.seconds), options.offset)
    if (options.analysis)
        await cacheSteadyTempo(page, options.analysis === 'steady' ? {} : options.analysis)
    const dialog = await openTimingEditor(page)
    await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()
    return dialog
}

export const enterValue = async (field: Locator, value: string) => {
    await field.fill(value)
    await field.press('Enter')
}

export const cancelDiscard = async (dialog: Locator) => {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    const discard = dialog.page().getByRole('dialog', { name: 'Discard Timing Changes?' })
    await expect(discard).toBeVisible()
    await confirmWhenReady(discard.getByRole('button', { name: 'Cancel', exact: true }), discard)
    return discard
}

export const readViewport = async (timeline: Locator) => {
    const box = await timeline.boundingBox()
    if (!box) throw new Error('Timeline is hidden')
    const startS = Number(await timeline.getAttribute('data-timing-start-s'))
    const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
    return { box, startS, pxPerS, spanS: box.width / pxPerS }
}

export const timeToCanvasPt = async (timeline: Locator, timeS: number) => {
    const { box, startS, pxPerS } = await readViewport(timeline)
    return { x: box.x + (timeS - startS) * pxPerS, y: box.y, height: box.height }
}

export const readChartTempoState = (page: Page) =>
    page.evaluate(() => {
        const state = window.editorTest.history.liveState.value
        const bpms = new Set([...state.store.grid.bpm.values()].flatMap((bucket) => [...bucket]))
        return {
            offset: state.bgm.offset,
            bpms: [...bpms]
                .sort((a, b) => a.beat - b.beat)
                .map(({ beat, bpm, meter }) => ({ beat, bpm, meter })),
        }
    })

export const startBlankChart = (page: Page) =>
    page.evaluate(async () => {
        window.editorTest.history.resetState(false)
        await window.editorTest.nextTick()
    })

export const recordPlayback = (page: Page) =>
    page.evaluateHandle(() => {
        const starts = {
            songLoops: [] as number[],
            songOffsets: [] as number[],
            clicks: [] as number[],
        }
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (...args) {
            if ((this.buffer?.duration ?? 0) > 1) {
                starts.songOffsets.push(args[1] ?? 0)
                starts.songLoops.push(this.loop ? this.loopEnd - this.loopStart : 0)
            } else {
                starts.clicks.push(args[0] ?? 0)
            }
            start.apply(this, args)
        }
        return starts
    })

export const cacheSteadyTempo = (
    page: Page,
    { stepBpm, beatTimesS, weakRegions = [] }: Analysis = {},
) => {
    const bars = [0, 2, 4, 6]
    // Keep steady peaks for Fit even when Detect suggests a new tempo at the fourth bar.
    const sections = [
        makeSection({
            end_s: stepBpm ? 6 : 8,
            change_kind: null,
            bar_starts_s: stepBpm ? bars.slice(0, 3) : bars,
        }),
    ]
    if (stepBpm)
        sections.push(makeSection({ start_s: 6, end_s: 8, bpm: stepBpm, change_kind: 'step' }))
    return page.evaluate(
        async (result) => {
            const { setCachedTimingModel } = await import('/src/editor/timing/core/modelCache.ts')
            const buffer = window.editorTest.history.liveState.value.bgm.buffer
            if (!buffer) throw new Error('Missing seeded BGM buffer')
            const beatTimes = Float64Array.from(result.beats)
            const barTimes = Float64Array.from(result.downbeats)
            const logits = (times: Float64Array) => {
                const values = new Float64Array(400).fill(-6)
                for (const time of times) values[Math.round(time * 50)] = 6
                return values
            }
            setCachedTimingModel(buffer, {
                result,
                beat: logits(beatTimes),
                bar: logits(barTimes),
                beatPeakTimes: beatTimes,
                beatPeakProbs: Float64Array.from(beatTimes, () => 0.9),
                barPeakTimes: barTimes,
                barPeakProbs: Float64Array.from(barTimes, () => 0.9),
            })
        },
        {
            ...makeResult(sections),
            weak_regions: weakRegions,
            beats: beatTimesS ?? Array.from({ length: 16 }, (_, i) => i * 0.5),
            downbeats: bars,
        },
    )
}
