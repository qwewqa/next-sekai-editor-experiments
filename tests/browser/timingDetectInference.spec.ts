import { expect, test } from '@playwright/test'
import { makeClickTrackWav, pcm16Wav } from '../helpers/wav'
import { openEditor } from './editorFixture'
import { setLocale } from './localeFixture'
import { devTest } from './server'
import {
    cacheSteadyTempo,
    cancelDiscard,
    enterValue,
    openTimingEditor,
    openTimingWithSong,
    readChartTempoState,
    readViewport,
    recordPlayback,
    seedBgm,
    startBlankChart,
    timeToCanvasPt,
} from './timingFixture'
import { visibleLines } from './visibleLines'

const bundle = '**/tempo-detect/staged-17-f16.rten.onnx.bundle.br'

// These UI tests run the model in WebAssembly. Software WebGL is slow on shared runners.
const useWasm = () => localStorage.setItem('nse.test.tempoBackend', 'wasm')

test('WebGL 2 and its WebAssembly fallback agree within 1e-3 on the same audio', async ({
    page,
}) => {
    test.setTimeout(90_000)
    await openEditor(page)
    await seedBgm(page, makeClickTrackWav())

    const report = await page.evaluate(async () => {
        const { detectTempo } = await import('/src/tempoDetect/inference/client.ts')
        const buffer = window.editorTest.history.liveState.value.bgm.buffer
        if (!buffer) throw new Error('Missing seeded BGM buffer')

        const stereo = new AudioBuffer({
            numberOfChannels: 2,
            length: buffer.length,
            sampleRate: buffer.sampleRate,
        })
        stereo.copyToChannel(buffer.getChannelData(0), 0)
        stereo.copyToChannel(buffer.getChannelData(0), 1)
        const gpuProgress: number[] = []
        const runBackend = async (mode: 'webgl2' | 'wasm' | 'webgl2-fail') => {
            localStorage.setItem('nse.test.tempoBackend', mode)
            try {
                const controller = new AbortController()
                return await detectTempo(mode === 'wasm' ? stereo : buffer, {
                    signal: controller.signal,
                    onProgress: ({ phase, fraction }) => {
                        if (mode === 'webgl2' && phase === 'infer' && fraction !== undefined)
                            gpuProgress.push(fraction)
                    },
                })
            } finally {
                localStorage.removeItem('nse.test.tempoBackend')
            }
        }

        const glOut = await runBackend('webgl2')
        const wasmOut = await runBackend('wasm')
        const fallbackOut = await runBackend('webgl2-fail')

        const maxDiff = (output: typeof wasmOut) => {
            const diff = { beat: 0, bar: 0, tempo: 0 }
            for (const head of ['beat', 'bar', 'tempo'] as const) {
                const a = output.logits[head]
                const b = wasmOut.logits[head]
                if (!a.length || a.length !== b.length)
                    throw new Error(
                        `${head} lengths differ or are empty (${a.length}, ${b.length})`,
                    )
                for (let i = 0; i < a.length; i++)
                    diff[head] = Math.max(diff[head], Math.abs(a[i]! - b[i]!))
            }
            return diff
        }

        return {
            gpuProgress,
            glBackend: glOut.backend,
            wasmBackend: wasmOut.backend,
            fallbackBackend: fallbackOut.backend,
            glDiff: maxDiff(glOut),
            fallbackDiff: maxDiff(fallbackOut),
            glBpm: glOut.result.sections[0]?.bpm ?? 0,
            wasmBpm: wasmOut.result.sections[0]?.bpm ?? 0,
        }
    })

    expect(report.gpuProgress[0]).toBe(0)
    expect(report.gpuProgress.at(-1)).toBe(1)
    expect(report.gpuProgress.length).toBeLessThanOrEqual(101)
    expect(
        report.gpuProgress.every((value, index, values) => !index || value > values[index - 1]!),
    ).toBe(true)
    expect(report.glBackend).toBe('webgl2')
    expect(report.wasmBackend).toBe('wasm')
    expect(report.fallbackBackend).toBe('wasm')
    for (const head of ['beat', 'bar', 'tempo'] as const) {
        expect(report.glDiff[head], `WebGL 2 ${head}`).toBeLessThan(1e-3)
        expect(report.fallbackDiff[head], `WASM fallback ${head}`).toBeLessThan(1e-5)
    }
    expect(report.glBpm).toBeGreaterThan(118)
    expect(report.glBpm).toBeLessThan(122)
    expect(Math.abs(report.glBpm - report.wasmBpm)).toBeLessThan(0.1)
})

devTest(
    'Detect recovers after cancellation or a failed download and shares its result with Fit',
    async ({ page }) => {
        devTest.setTimeout(90_000)
        const requested: string[] = []
        page.on('request', (request) => {
            if (request.url().includes('/tempo-detect/')) requested.push(request.url())
        })
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await page.evaluate(useWasm)
        await seedBgm(page, makeClickTrackWav(10), 0.1)
        const before = await readChartTempoState(page)

        await page.route('**/tempo-detect/**', (route) => route.abort())
        const dialog = await openTimingEditor(page)
        await expect(dialog).toBeVisible()
        await expect(dialog.locator('[data-timing-fit]')).toBeEnabled()
        expect(requested).toEqual([])

        await dialog.locator('[data-timing-detect]').click()
        const error = dialog.locator('[data-timing-detect-error]')
        await expect(error).toBeVisible({ timeout: 15_000 })
        await expect(dialog.locator('[data-severity="error"]')).toBeVisible()
        await page.setViewportSize({ width: 320, height: 568 })
        await expect(dialog.locator('[data-timing-form="one"]')).toBeVisible()
        expect(await error.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
        expect(
            await error.evaluate((el) =>
                Math.max(
                    ...[el, ...el.querySelectorAll('span')].map(
                        (e) => e.scrollHeight - e.clientHeight,
                    ),
                ),
            ),
        ).toBeLessThanOrEqual(1)
        await error.press('Enter')
        const details = page.getByRole('dialog', { name: 'Error Details' })
        await expect(details).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(details).toHaveCount(0)
        await expect(error).toBeFocused()
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect(dialog.locator('[data-timing-form="two"]')).toBeVisible()

        // Hold the request until the user cancels.
        await page.unroute('**/tempo-detect/**')
        let releaseFetch!: () => void
        const blocked = new Promise<void>((resolve) => {
            releaseFetch = resolve
        })
        await page.route(bundle, async (route) => {
            await blocked
            await route.abort().catch(() => undefined)
        })
        const downloading = page.waitForRequest(bundle)
        await dialog.locator('[data-timing-try-again]').click()
        await downloading
        // Canceling Discard keeps the download running. Cancel in the progress row stops it.
        await enterValue(dialog.locator('[data-timing-bpm-input]'), '118')
        await cancelDiscard(dialog)
        await expect(dialog.locator('[data-timing-detect-progress]')).toBeVisible()
        await dialog.locator('[data-timing-detect-cancel]').click()
        await expect(dialog.locator('[data-timing-detect-progress]')).toHaveCount(0)
        releaseFetch()
        await page.unroute(bundle)
        await dialog.locator('[data-timing-undo]').click()
        expect(await readChartTempoState(page)).toEqual(before)

        // The existing offset keeps Detect from replacing the draft.
        let analyses = 0
        page.on('worker', (worker) => {
            if (worker.url().includes('detect.worker')) analyses++
        })
        await dialog.locator('[data-timing-detect]').click()
        await expect(dialog.locator('[data-timing-suggestion-row="0"]')).toBeVisible({
            timeout: 45_000,
        })
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
        expect(analyses).toBe(1)

        await dialog.locator('[data-timing-more]').click()
        const replace = dialog.getByRole('menuitem', { name: 'Replace All Timing' })
        await expect(replace).toHaveAccessibleDescription(/meters/)
        await replace.click()
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()

        // Fit ends the tap session and reuses the analysis.
        await dialog.locator('[data-timing-tap]').click()
        await expect(dialog.locator('[data-timing-tap-status]')).toBeVisible()
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)
        await expect(dialog.locator('[data-timing-feedback]')).toContainText('No change')
        await expect(dialog.locator('[data-timing-use-fit]')).toHaveCount(0)
        const bpm = dialog.locator('[data-timing-bpm-input]')
        await expect(bpm).toBeEditable()
        await enterValue(bpm, '115')

        // Open Fit on a section other than the selected one.
        const timeline = dialog.locator('[data-timing-timeline]')
        const at = await timeToCanvasPt(timeline, 6)
        await page.mouse.click(at.x, at.y + 20)
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        const label = await timeToCanvasPt(timeline, 0.01)
        await page.mouse.click(label.x + 25, label.y + 38, { button: 'right' })
        await dialog
            .getByRole('menu', { name: 'Timing Editor' })
            .getByRole('menuitem', { name: 'Fit…' })
            .click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
        await expect(dialog.locator('[data-timing-use-fit]')).toBeVisible()
        await dialog.locator('[data-timing-use-fit]').click()

        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)
        expect(analyses).toBe(1)

        const applied = await readChartTempoState(page)
        expect(applied.bpms[0]?.bpm).toBeGreaterThan(118)
        expect(applied.bpms[0]?.bpm).toBeLessThan(122)
    },
)

test('Detect fills a blank chart and keeps manual timing until the user accepts a suggestion', async ({
    page,
}) => {
    const dialog = await openTimingWithSong(page, { blank: true, analysis: 'steady' })
    const bpm = dialog.locator('[data-timing-bpm-input]')
    const detect = dialog.locator('[data-timing-detect]')
    await expect(bpm).toHaveValue('60')
    await expect(dialog.locator('[data-timing-suggestion-row]')).toHaveCount(0)
    // Detect changes the clicks without restarting the song.
    const starts = await recordPlayback(page)
    const play = dialog.locator('[data-timing-play]')
    await play.click()
    await detect.click()
    await expect(bpm).toHaveValue('120')
    expect(await starts.evaluate((s) => s.songOffsets)).toHaveLength(1)
    await play.click()
    await dialog.locator('[data-timing-undo]').click()
    await enterValue(bpm, '118')
    await detect.click()
    await dialog.locator('[data-timing-suggestion-jump="0"]').click()
    await expect(bpm).toHaveValue('120')
    await expect(bpm).toBeDisabled()
    const times = dialog.getByRole('radio', { name: 'Times', exact: true })
    await expect(times).toBeDisabled()
    await expect(times).toBeChecked()
    await expect(dialog.locator('[data-timing-cancel-preview]')).toHaveAccessibleDescription(
        /118 → 120 BPM/,
    )
    // The first barline after the offset is at 2.034 s in the draft.
    const bar = await timeToCanvasPt(dialog.locator('[data-timing-timeline]'), 2)
    await page.mouse.click(bar.x, bar.y + bar.height / 2)
    await expect(dialog.locator('[data-timing-readout]')).toContainText('00:02.000')
    await page.keyboard.press('ArrowDown')
    await expect(dialog.locator('[data-timing-suggestion-preview]')).toBeVisible()
    await dialog.locator('[data-timing-suggestion-use="0"]').click()
    await expect(bpm).toBeEditable()
    await expect(bpm).toHaveValue('120')
    await dialog.locator('[data-timing-undo]').click()
    await expect(bpm).toHaveValue('118')
    expect((await readChartTempoState(page)).bpms[0]?.bpm).toBe(60)
})

test(
    'on a phone, playback follows the Fit preview until canceled',
    { tag: '@smoke' },
    async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 740 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })
        const bpm = dialog.locator('[data-timing-bpm-input]')
        await enterValue(bpm, '150')
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toContainText('120')
        await expect(bpm).toHaveValue('120')
        await expect(bpm).toBeDisabled()
        const starts = await recordPlayback(page)
        const lastInterval = () =>
            starts.evaluate(({ clicks }) => {
                const n = clicks.length
                return n < 2 ? 0 : clicks[n - 1]! - clicks[n - 2]!
            })
        await dialog.locator('[data-timing-loop]').click()
        await dialog.locator('[data-timing-play]').click()
        await expect.poll(lastInterval).toBeCloseTo(0.5, 2)
        // Two bars at the proposed 120 BPM. Cancel keeps the same stretch of audio.
        expect(await starts.evaluate(({ songLoops }) => songLoops)).toEqual([4])
        await dialog.locator('[data-timing-more]').click()
        await dialog.getByRole('menuitem', { name: '0.5× BPM' }).click()
        await expect.poll(lastInterval).toBeCloseTo(1, 2)
        await expect(bpm).toHaveValue('60')
        await expect(dialog.locator('[data-timing-fit]')).toBeDisabled()
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
        await dialog.locator('[data-timing-cancel-preview]').click()
        await expect.poll(lastInterval).toBeCloseTo(0.4, 2)
        expect(await starts.evaluate(({ songLoops }) => songLoops)).toEqual([4])
        await dialog.locator('[data-timing-play]').click()
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()
        await expect(bpm).toHaveValue('150')

        await dialog.locator('[data-timing-fit]').click()
        await dialog.locator('[data-timing-play]').click()
        await page.evaluate(() => {
            Object.defineProperty(document, 'visibilityState', {
                value: 'hidden',
                configurable: true,
            })
            document.dispatchEvent(new Event('visibilitychange'))
            Reflect.deleteProperty(document, 'visibilityState')
            document.dispatchEvent(new Event('visibilitychange'))
        })
        await dialog.locator('[data-timing-use-fit]').click()
        await expect(bpm).toHaveValue('120')
    },
)

test('halving the BPM before or after Use Fit respects the chosen lock', async ({ page }) => {
    await openEditor(page)
    await page.evaluate(() => {
        const {
            show,
            fixtures: { interaction },
        } = window.editorTest
        show({
            ...interaction,
            bpms: [
                { beat: 0, bpm: 61 },
                { beat: 8, bpm: 150 },
            ],
        })
    })
    await seedBgm(page, makeClickTrackWav(12))
    await cacheSteadyTempo(page)
    const dialog = await openTimingEditor(page)
    // Fit can insert a short section before the original 150 BPM marker.
    const later = dialog.locator('[data-timing-section-row]').filter({ hasText: '150' })
    const bpm = dialog.locator('[data-timing-bpm-input]')
    const use = dialog.locator('[data-timing-use-fit]')
    const undo = dialog.locator('[data-timing-undo]')
    await expect(dialog.getByRole('radio', { name: 'Beats', exact: true })).toBeChecked()
    for (const locked of [true, false]) {
        await dialog.locator('[data-timing-fit]').click()
        if (locked) {
            // The list shows the draft. The waveform plays the proposal.
            await expect(later).toContainText('07.869')
            const next = await timeToCanvasPt(dialog.locator('[data-timing-timeline]'), 4)
            await page.mouse.click(next.x + 18, next.y + 38)
            await expect(dialog.locator('[data-timing-readout]')).toContainText('00:04.000')
            await expect(dialog.locator('[data-timing-tap]')).toBeDisabled()
        }
        await dialog.locator('[data-timing-more]').click()
        const half = dialog
            .getByRole('group', { name: 'Section 1', exact: true })
            .getByRole('menuitem', { name: '0.5× BPM' })
        await expect(half).toHaveAccessibleDescription('120 → 60 BPM')
        await half.click()
        await dialog.getByRole('radio', { name: locked ? 'Times' : 'Beats' }).check()
        const start = locked ? '07.869' : '08.000'
        await expect(bpm).toHaveValue('60')
        await expect(later).toContainText('07.869')
        await expect(use).toHaveAccessibleDescription(/notes · .*ms later/)
        await use.click()
        await expect(later).toContainText(start)
        await undo.click()
        await expect(bpm).toHaveValue('61')

        await dialog.locator('[data-timing-fit]').click()
        await use.click()
        await dialog.locator('[data-timing-more]').click()
        await half.click()
        await expect(later).toContainText(start)
        await expect(bpm).toHaveValue('60')
        await undo.click()
        await expect(bpm).toHaveValue('120')
        await undo.click()
        await expect(bpm).toHaveValue('61')
    }
})

test('Fit flags tempo jumps and keeps a pickup that Detect offers to move', async ({ page }) => {
    const dialog = await openTimingWithSong(page, { blank: true, analysis: 'steady' })
    const bpm = dialog.locator('[data-timing-bpm-input]')
    const fit = dialog.locator('[data-timing-fit]')
    const summary = dialog.locator('[data-timing-fit-summary]')
    await fit.click()
    await expect(summary).toHaveText('120 BPM')
    await dialog.locator('[data-timing-cancel-preview]').click()

    for (const value of ['240', '61']) {
        await enterValue(bpm, value)
        await fit.click()
        await expect(summary).toHaveText(`${value} → 120 BPM · Check for half or double tempo.`)
        await expect(
            dialog.locator('[data-timing-status-line] [data-severity="warning"]'),
        ).toBeVisible()
        await dialog.locator('[data-timing-cancel-preview]').click()
        await expect(bpm).toHaveValue(value)
    }

    await enterValue(bpm, '120')
    const offset = dialog.locator('[data-timing-time-input]')
    await offset.fill('-500')
    await fit.click()
    await expect(offset).toHaveValue('-500')
    const status = dialog.locator('[data-timing-status-line]')
    await expect(status).toContainText('No change · Check the first beat of each bar.')
    await expect(status.locator('[data-severity="warning"]')).toBeVisible()
    await expect(offset).toBeEditable()
    await dialog.locator('[data-timing-detect]').click()
    await dialog.locator('[data-timing-suggestion-jump="0"]').click()
    await expect(dialog.locator('[data-timing-suggestion-preview]')).toContainText(
        'Offset -500 → 0 ms',
    )
})

test('Fit reports 8 of 16 matching clicks after a timing shift', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    const beatTimesS = Array.from({ length: 16 }, (_, i) => i * 0.5 + (i >= 8 ? 0.18 : 0))
    await openTimingWithSong(page, { blank: true, analysis: { beatTimesS } })
    const dialog = page.locator('dialog[open]').last()
    await dialog.locator('[data-timing-fit]').click()
    const summary = dialog.locator('[data-timing-fit-summary]')
    await expect(summary).toContainText('8/16 clicks match')
    await expect(
        dialog.locator('[data-timing-status-line] [data-severity="warning"]'),
    ).toBeVisible()
    await expect(dialog.locator('[data-timing-use-fit]')).toBeEnabled()
    await setLocale(page, 'ja')
    await expect(summary).toContainText('一致')
    await expect(summary).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ width: 480, height: 320 })
    await expect(dialog.locator('[data-timing-form]')).toHaveAttribute('data-timing-form', 'land')
    await expect(dialog.locator('[data-timing-use-fit]')).toBeInViewport({ ratio: 1 })
    await expect(summary).toBeInViewport({ ratio: 1 })
})

test('a pending Fit does not move to a different section', async ({ page }) => {
    test.setTimeout(60_000)
    const dialog = await openTimingWithSong(page, { seconds: 12 })
    await page.evaluate(useWasm)
    const timeline = dialog.locator('[data-timing-timeline]')
    await expect(timeline).toBeVisible()
    const box = (await timeline.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.5, box.y + 20)
    await dialog.locator('[data-timing-add-section]').click()
    await expect(dialog.locator('[data-timing-section-row="1"]')).toHaveAttribute(
        'data-selected',
        'true',
    )
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
        release = resolve
    })
    await page.route(bundle, async (route) => {
        await hold
        await route.continue()
    })
    const downloading = page.waitForRequest(bundle)
    await dialog.locator('[data-timing-fit]').click()
    await downloading
    await dialog.locator('[data-timing-section-row="0"] button').first().click()
    release()
    await expect(dialog.locator('[data-timing-feedback]')).toContainText('Choose Fit again.', {
        timeout: 45_000,
    })
    await expect(dialog.locator('[data-timing-fit-summary]')).toHaveCount(0)
})

test('Detect keeps the current BPM when the audio is silent', async ({ page }) => {
    await openEditor(page)
    await startBlankChart(page)
    await seedBgm(page, pcm16Wav(22050, 6 * 22050))
    const dialog = await openTimingEditor(page)
    await page.evaluate(useWasm)
    await dialog.locator('[data-timing-detect]').click()
    await expect(dialog.locator('[data-timing-detect]')).toBeEnabled({ timeout: 20_000 })
    await expect(dialog.locator('[data-timing-bpm-input]')).toHaveValue('60')
    await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
    await expect(dialog.locator('[data-timing-suggestion-row]')).toHaveCount(0)
    await expect(dialog.locator('[data-timing-feedback]')).toContainText('Not enough beats')
})

test('Detect and reopening stay with the passage being charted', async ({ page }) => {
    await openEditor(page)
    await startBlankChart(page)
    await seedBgm(page, makeClickTrackWav())
    await cacheSteadyTempo(page, { stepBpm: 144 })
    await page.evaluate(() => {
        window.editorTest.view.time = 6.5
        window.editorTest.view.cursorTime = 6.75
    })
    const dialog = await openTimingEditor(page)
    const clock = dialog.locator('[data-timing-readout]')
    const bpm = dialog.locator('[data-timing-bpm-input]')
    await expect(clock).toContainText('00:06.750')
    await dialog.locator('[data-timing-detect]').click()
    await expect(bpm).toHaveValue('144')

    // Replacing the map keeps the cue even if the second marker is elsewhere.
    await dialog.locator('[data-timing-section-row="1"] button').first().click()
    await enterValue(dialog.locator('[data-timing-beat-input]'), '9')
    await expect(clock).toContainText('00:04.000')
    await dialog.locator('[data-timing-more]').click()
    await dialog.getByRole('menuitem', { name: 'Replace All Timing' }).click()
    await expect(clock).toContainText('00:04.000')
    await expect(bpm).toHaveValue('120')

    // Changing the offset while listening elsewhere should leave the chart cursor alone.
    await dialog.locator('[data-timing-section-row="0"] button').first().click()
    await enterValue(dialog.locator('[data-timing-time-input]'), '150')
    await dialog.locator('[data-timing-apply]').click()
    await expect(dialog).toHaveCount(0)
    expect(await page.evaluate(() => window.editorTest.view.cursorTime)).toBe(6.75)
    await page.setViewportSize({ width: 320, height: 844 })
    await openTimingEditor(page)
    await expect(clock).toContainText('00:06.900')
    await expect(bpm).toHaveValue('144')
    const view = await readViewport(dialog.locator('[data-timing-timeline]'))
    expect(view.startS).toBeLessThan(6.9 - 60 / 144)
    expect(view.startS + view.spanS).toBeGreaterThan(6.9)
})

devTest(
    'automatic detection can use WASM when creating a WebGL context throws',
    async ({ page }) => {
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(6))
        let intercepted = false
        await page.route('**/src/tempoDetect/inference/detect.worker.ts*', async (route) => {
            // Skip Vite's URL module. WebKit reports the worker itself as XHR.
            if (new URL(route.request().url()).searchParams.has('url')) return route.continue()
            const response = await route.fetch()
            intercepted = true
            await route.fulfill({
                response,
                body:
                    "OffscreenCanvas.prototype.getContext = () => { throw new TypeError('No context') };\n" +
                    (await response.text()),
            })
        })
        const backend = await page.evaluate(async () => {
            const { detectTempo } = await import('/src/tempoDetect/inference/client.ts')
            return (
                await detectTempo(window.editorTest.history.liveState.value.bgm.buffer!, {
                    signal: new AbortController().signal,
                })
            ).backend
        })
        expect(intercepted).toBe(true)
        expect(backend).toBe('wasm')
    },
)

test('the suggestion count opens the proposed meter change on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const dialog = await openTimingWithSong(page, { analysis: 'steady' })
    const meter = dialog.locator('[data-timing-meter-input]')
    await enterValue(meter, '3')
    await dialog.locator('[data-timing-detect]').click()
    await dialog.getByRole('button', { name: '1 suggestion available.' }).click({ timeout: 5000 })
    const use = dialog.locator('[data-timing-suggestion-use="0"]')
    const jump = dialog.locator('[data-timing-suggestion-jump="0"]')
    await expect(jump).toBeFocused()
    await expect(use).toBeInViewport()
    await jump.press('Tab')
    await expect(use).toBeFocused()
    await use.press('Shift+Tab')
    await expect(jump).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(use).toBeFocused()
    await expect(jump).toContainText('Meter 4')
    // The expanded Dismiss target leaves the visible edge of Use alone.
    const size = await use.boundingBox()
    if (!size) throw new Error('Use is hidden')
    await use.click({ position: { x: size.width - 1, y: size.height / 2 } })
    await expect(dialog.locator('[data-timing-sections-toggle]')).toHaveAttribute(
        'aria-expanded',
        'false',
    )
    await expect(meter).toHaveValue('4')
    await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
})

test('the Fit preview and warning fit on a 320 px phone in French and Japanese', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await openEditor(page)
    await seedBgm(page, makeClickTrackWav(), 0.05)
    await cacheSteadyTempo(page)
    await setLocale(page, 'fr')
    await openTimingEditor(page)
    const dialog = page.locator('dialog[open]').last()
    await dialog.locator('[data-timing-fit]').click()
    const summary = dialog.locator('[data-timing-fit-summary]')
    await expect(summary).toBeVisible()
    const fits = () =>
        summary.evaluate(
            (el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
        )
    expect(await fits()).toBe(true)
    for (const name of ['undo', 'redo', 'more', 'detect', 'apply']) {
        const button = dialog.locator(`[data-timing-${name}]`)
        await expect(button).toBeInViewport({ ratio: 1 })
        expect(
            await button.evaluate(
                (el) =>
                    el.getBoundingClientRect().left >=
                    el.closest('dialog')!.getBoundingClientRect().left,
            ),
        ).toBe(true)
    }

    await dialog.locator('[data-timing-cancel-preview]').click()
    await setLocale(page, 'ja')
    const bpm = dialog.locator('[data-timing-bpm-input]')
    await enterValue(bpm, '239.8571')
    await expect(bpm).toHaveValue('239.8571')
    await dialog.locator('[data-timing-fit]').click()
    await expect(summary).toContainText('239.8571 → 120 BPM')
    await expect(summary).toContainText('50 → 0 ms')
    expect(await fits()).toBe(true)
    await expect(dialog.locator('[data-timing-use-fit]')).toBeInViewport({ ratio: 1 })

    await page.evaluate(() => (document.documentElement.style.fontSize = '24px'))
    await page.setViewportSize({ width: 844, height: 390 })
    await expect(dialog.locator('[data-timing-form]')).toHaveAttribute('data-timing-form', 'land')
    await expect(dialog.locator('[data-timing-use-fit]')).toBeInViewport({ ratio: 1 })
    await dialog.locator('[data-timing-cancel-preview]').click()
    await page.setViewportSize({ width: 320, height: 568 })
    await expect(dialog.locator('[data-timing-form]')).toHaveAttribute('data-timing-form', 'short')
    expect(await bpm.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('a suggestion can be inspected before Use and undone afterward', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await openEditor(page)
    await page.evaluate(() => {
        const {
            show,
            fixtures: { interaction },
        } = window.editorTest
        const bpms = Array.from({ length: 22 }, (_, i) => ({
            beat: i ? 14 + i : 0,
            bpm: i ? 120 : 118,
        }))
        show({ ...interaction, bpms })
    })
    await seedBgm(page, makeClickTrackWav(20))
    await cacheSteadyTempo(page, { stepBpm: 144 })
    const dialog = await openTimingEditor(page)
    const bpm = dialog.locator('[data-timing-bpm-input]')
    const clock = dialog.locator('[data-timing-readout]')
    await dialog.locator('[data-timing-detect]').click()
    const row = dialog.locator('[data-timing-suggestion-row]').filter({ hasText: '144' })
    await dialog.locator('[data-timing-section-row="21"] button').first().click()
    await row.getByText(/144/).click()
    await expect(row.locator('[data-timing-suggestion-jump]')).toBeInViewport({ ratio: 1 })
    await expect(row.locator('[data-timing-suggestion-use]')).toBeEnabled()
    await expect(row.locator('[data-timing-suggestion-jump]')).toHaveAttribute(
        'aria-current',
        'true',
    )
    await expect(clock).toContainText('00:06.000')
    await expect(bpm).toHaveValue('144')
    await expect(bpm).toBeDisabled()
    await expect(dialog.locator('[data-timing-sections] [data-timing-add-section]')).toBeDisabled()
    await page.keyboard.press('Period')
    await page.keyboard.press('f')
    await page.keyboard.press('Control+z')
    await expect(dialog.locator('[data-timing-undo]')).toBeDisabled()
    await expect(bpm).toHaveValue('118')
    await expect(row).toHaveCount(1)

    // Switching from Fit to the suggested section changes the clicks without editing the draft.
    await dialog.locator('[data-timing-fit]').click()
    await expect(dialog.locator('[data-timing-fit-summary]')).toContainText('120')
    await expect(row.locator('[data-timing-suggestion-use]')).toBeDisabled()
    await row.locator('[data-timing-suggestion-jump]').click()
    await expect(dialog.locator('[data-timing-use-fit]')).toHaveCount(0)
    const summary = dialog.locator('[data-timing-suggestion-preview]')
    await expect(summary).toContainText('144 BPM · Meter 4')
    await expect(summary).toContainText('00:06.000–00:07.250')
    await expect(summary).toContainText('2 short sections to align beats')
    await expect(summary).toContainText('21 later sections, beat shift +1')
    const audio = await recordPlayback(page)
    const play = dialog.locator('[data-timing-play]')
    await play.click()
    await expect
        .poll(() =>
            audio.evaluate(({ clicks }) => (clicks.length >= 2 ? clicks[1]! - clicks[0]! : 0)),
        )
        .toBeCloseTo(60 / 144, 2)
    await play.click()
    await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(22)
    await dialog
        .locator('[data-timing-status-line]')
        .getByRole('button', { name: 'Use', exact: true })
        .click()
    await expect(bpm).toBeEnabled()
    await expect(bpm).toHaveValue('144')
    await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:06.000')
    await expect(dialog.locator('[data-timing-section-row="4"]')).toContainText('00:07.627')
    await dialog.locator('[data-timing-undo]').click()
    await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(22)
    await expect(row).toBeVisible()
})

test('a phone shows the note shift while another suggestion is available', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    const dialog = await openTimingWithSong(page, { offset: 0.1, analysis: { stepBpm: 144 } })
    const bpm = dialog.locator('[data-timing-bpm-input]')
    const status = dialog.locator('[data-timing-status-line]')
    const review = status.getByRole('button', { name: /suggestion/i })
    await enterValue(bpm, '118')
    await dialog.locator('[data-timing-detect]').click()
    await review.click()
    const row = dialog.locator('[data-timing-suggestion-row]').filter({ hasText: '144' })
    await row.locator('[data-timing-suggestion-jump]').click()
    await status.getByRole('button', { name: 'Use', exact: true }).click()
    await expect(bpm).toHaveValue('144')
    await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()
    await expect(status.locator('[data-timing-warning]')).toBeInViewport({ ratio: 1 })
    await expect(review).toBeInViewport({ ratio: 1 })
    await review.click()
    await expect(dialog.locator('[data-timing-suggestion-row]')).toHaveCount(1)
    await dialog.locator('[data-timing-suggestion-use]').click()
    await dialog.locator('[data-timing-detect]').click()
    await expect(status).toContainText('No timing changes suggested.')
    await expect(status.locator('[data-timing-warning]')).toBeInViewport({ ratio: 1 })
})

test('reviewing suggestions on a phone keeps keyboard focus on the next one', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const dialog = await openTimingWithSong(page, { analysis: { stepBpm: 144 } })
    const bpm = dialog.locator('[data-timing-bpm-input]')
    await enterValue(bpm, '118')
    await dialog.locator('[data-timing-detect]').click()
    const review = dialog.getByRole('button', { name: '2 suggestions available.' })
    const row = dialog.locator('[data-timing-suggestion-row="0"]')
    const jump = row.locator('[data-timing-suggestion-jump]')
    await review.click()
    await expect(jump).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog.locator('[data-timing-root]')).toBeFocused()
    await review.press('Enter')
    await expect(jump).toBeFocused()
    await expect(review).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Escape')
    await expect(review).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(jump).toBeFocused()
    await jump.press('Enter')
    const next = dialog.locator('[data-timing-next-section]')
    await expect(next).toBeEnabled()
    await expect(next).toHaveAccessibleName('Next Suggestion')
    await next.click()
    await expect(bpm).toHaveValue('144')
    await expect(next).toBeDisabled()
    await page.keyboard.press('ArrowUp')
    await expect(bpm).toHaveValue('120')
    await dialog.locator('[data-timing-cancel-preview]').click()
    await review.press('Enter')
    await row.locator('[data-timing-suggestion-dismiss]').press('Enter')
    await expect(jump).toContainText('144')
    await expect(jump).toHaveAccessibleDescription('Suggestions')
    await expect(jump).toBeFocused()
    await jump.press('Enter')
    await expect(row).toHaveCount(0)
    await expect(dialog.locator('[data-timing-readout]')).toContainText('00:06.000')
    await expect(bpm).toHaveValue('144')
    await expect(dialog.locator('[data-timing-suggestion-preview]')).toContainText('144')
    await dialog.locator('[data-timing-cancel-preview]').click()
    await expect(bpm).toHaveValue('118')
    await expect(dialog.getByRole('button', { name: '1 suggestion available.' })).toBeVisible()

    const more = dialog.locator('[data-timing-more]')
    await more.click()
    await dialog.getByRole('menuitem', { name: 'Dismiss Suggestions' }).click()
    await expect(dialog.getByRole('button', { name: /suggestion/i })).toHaveCount(0)
    await more.click()
    await dialog.getByRole('menuitem', { name: 'Replace All Timing' }).click()
    await expect(dialog.locator('[data-timing-readout]')).toContainText('00:06.000')
    await expect(bpm).toHaveValue('144')
    await dialog.locator('[data-timing-prev-section]').click()
    await expect(bpm).toHaveValue('120')
    await expect(dialog.locator('[data-timing-next-section]')).toBeEnabled()
    await dialog.locator('[data-timing-undo]').click()
    await expect(bpm).toHaveValue('118')
    await expect(dialog.locator('[data-timing-next-section]')).toBeDisabled()
})

test('a wrapped Fit preview keeps the dots between values on the same line', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    const dialog = await openTimingWithSong(page, { offset: 0.1478, analysis: 'steady' })
    await enterValue(dialog.locator('[data-timing-bpm-input]'), '137.555')
    await dialog.locator('[data-timing-fit]').click()
    const summary = dialog.locator('[data-timing-fit-summary]')
    await expect(summary).toContainText('147.8')
    await expect(dialog.locator('[data-timing-readout]')).toContainText('00:03.148')
    const lines = await summary.evaluate(visibleLines)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join(' ')).toContain('120 BPM')
    expect(lines.join(' ')).toMatch(/Offset 147\.8 → 0\sms/)
    for (const line of lines) expect(line).not.toMatch(/^·|·$/)
    expect(await summary.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
})
