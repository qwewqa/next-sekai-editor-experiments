import { expect, test, type Page } from '@playwright/test'
import { installCanvasCounters, installEditorFixture } from './editorFixture'

const SAMPLE_RATE = 22050

const makeClickTrackWav = (seconds = 8, bpm = 120): Buffer => {
    const length = Math.floor(SAMPLE_RATE * seconds)
    const wav = Buffer.alloc(44 + length * 2)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(36 + length * 2, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(SAMPLE_RATE, 24)
    wav.writeUInt32LE(SAMPLE_RATE * 2, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(length * 2, 40)

    const samples = new Float32Array(length)
    const period = 60 / bpm
    const clickLen = Math.floor(SAMPLE_RATE * 0.06)
    for (let beat = 0; beat * period < seconds; beat++) {
        const start = Math.floor(beat * period * SAMPLE_RATE)
        const isDownbeat = beat % 4 === 0
        for (let k = 0; k < clickLen && start + k < length; k++) {
            const t = k / SAMPLE_RATE
            const env = Math.exp(-t * (isDownbeat ? 28 : 45))
            const kick = isDownbeat
                ? 0.65 * Math.sin(2 * Math.PI * (140 * Math.exp(-t * 18) + 50) * t)
                : 0.35 * Math.sin(2 * Math.PI * 220 * t)
            const snap =
                (isDownbeat ? 0.3 : 0.4) *
                (Math.sin(2 * Math.PI * 1100 * t) + 0.5 * Math.sin(2 * Math.PI * 2700 * t)) *
                Math.exp(-t * 90)
            samples[start + k] = Math.max(-0.98, Math.min(0.98, env * (kick + snap)))
        }
    }
    for (let i = 0; i < length; i++) {
        wav.writeInt16LE(Math.round((samples[i] ?? 0) * 32767), 44 + i * 2)
    }
    return wav
}

const openEditor = async (page: Page) => {
    await page.addInitScript(installCanvasCounters)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
}

const seedBgm = async (page: Page, wav: Buffer, offset = 0) => {
    const bytes = [...wav]
    await page.evaluate(
        async ({ bytes, offset }) => {
            const data = new Uint8Array(bytes).buffer
            const ctx = new AudioContext()
            try {
                const buffer = await ctx.decodeAudioData(data.slice(0))
                const { liveState, replaceState } =
                    await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                        '/src/history/stack.ts',
                    )
                replaceState({
                    ...liveState.value,
                    bgm: {
                        ...liveState.value.bgm,
                        filename: 'click-120.wav',
                        buffer,
                        offset,
                    },
                })
                await window.editorTest.nextTick()
            } finally {
                await ctx.close()
            }
        },
        { bytes, offset },
    )
}

const openTimingEditor = async (page: Page) => {
    await page.evaluate(async () => {
        const { commands } = await window.editorTest.appImport<
            typeof import('../../src/editor/commands/index')
        >('/src/editor/commands/index.ts')
        const { runCommand } = await window.editorTest.appImport<
            typeof import('../../src/editor/commands/runCommand')
        >('/src/editor/commands/runCommand.ts')
        void runCommand(commands.timing, 'button')
    })
}

const readChartTempoState = (page: Page) =>
    page.evaluate(async () => {
        const { liveState } =
            await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                '/src/history/stack.ts',
            )
        const state = liveState.value
        const seen = new Set<{ beat: number; bpm: number; meter: number }>()
        for (const bucket of state.store.grid.bpm.values()) {
            for (const entity of bucket) seen.add(entity)
        }
        return {
            offset: state.bgm.offset,
            bpms: [...seen]
                .sort((a, b) => a.beat - b.beat)
                .map(({ beat, bpm, meter }) => ({ beat, bpm, meter })),
        }
    })

test('startup and opening Timing Editor load zero /tempo-detect/ assets until Detect is clicked', async ({
    page,
}) => {
    const requested: string[] = []
    page.on('request', (req) => {
        if (req.url().includes('/tempo-detect/')) requested.push(req.url())
    })
    await openEditor(page)
    await seedBgm(page, makeClickTrackWav(8, 120))
    await openTimingEditor(page)
    await expect(page.getByRole('dialog', { name: 'Timing Editor' })).toBeVisible()
    expect(requested).toEqual([])
})

test('WebGL 2, forced rten.wasm and webgl2-fail fallback agree on logits within 1e-3', async ({
    page,
}) => {
    test.setTimeout(90_000)
    await openEditor(page)
    await seedBgm(page, makeClickTrackWav(8, 120))

    const report = await page.evaluate(async () => {
        const { liveState } =
            await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                '/src/history/stack.ts',
            )
        const { createTempoDetectClient } = await window.editorTest.appImport<
            typeof import('../../src/tempoDetect/inference/client')
        >('/src/tempoDetect/inference/client.ts')
        const buffer = liveState.value.bgm.buffer
        if (!buffer) throw new Error('Missing seeded BGM buffer')

        const runBackend = async (mode: 'webgl2' | 'wasm' | 'webgl2-fail') => {
            localStorage.setItem('nse.test.tempoBackend', mode)
            const client = createTempoDetectClient()
            try {
                const controller = new AbortController()
                return await client.detect(buffer, {
                    signal: controller.signal,
                    includeLogits: true,
                })
            } finally {
                client.dispose()
                localStorage.removeItem('nse.test.tempoBackend')
            }
        }

        const glOut = await runBackend('webgl2')
        const wasmOut = await runBackend('wasm')
        const fallbackOut = await runBackend('webgl2-fail')

        const maxDiff = (a: Float32Array, b: Float32Array) => {
            let max = 0
            for (let i = 0; i < Math.min(a.length, b.length); i++) {
                max = Math.max(max, Math.abs((a[i] ?? 0) - (b[i] ?? 0)))
            }
            return max
        }

        return {
            glBackend: glOut.backend,
            wasmBackend: wasmOut.backend,
            fallbackBackend: fallbackOut.backend,
            beatDiffGlWasm: maxDiff(glOut.logits!.beat, wasmOut.logits!.beat),
            barDiffGlWasm: maxDiff(glOut.logits!.bar, wasmOut.logits!.bar),
            beatDiffFallbackWasm: maxDiff(fallbackOut.logits!.beat, wasmOut.logits!.beat),
            glBpm: glOut.result.sections[0]?.bpm ?? 0,
            wasmBpm: wasmOut.result.sections[0]?.bpm ?? 0,
        }
    })

    expect(report.wasmBackend).toBe('wasm')
    expect(report.fallbackBackend).toBe('wasm')
    expect(report.beatDiffGlWasm).toBeLessThan(1e-3)
    expect(report.barDiffGlWasm).toBeLessThan(1e-3)
    expect(report.beatDiffFallbackWasm).toBeLessThan(1e-5)
    expect(report.glBpm).toBeGreaterThan(118)
    expect(report.glBpm).toBeLessThan(122)
    expect(Math.abs(report.glBpm - report.wasmBpm)).toBeLessThan(0.1)
})

test('Detect caches logits for preview-first Fit…, cancels cleanly mid-fetch, and recovers from offline failure', async ({
    page,
}) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width: 1280, height: 800 })
    await openEditor(page)
    await seedBgm(page, makeClickTrackWav(10, 120), 0.1)
    const before = await readChartTempoState(page)

    // 1. Offline failure + Try Again recovery inside the permanently mounted status line.
    await page.route('**/tempo-detect/**', (route) => route.abort())
    await openTimingEditor(page)
    const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
    await expect(dialog.locator('[data-timing-fit]')).toBeEnabled()

    await dialog.locator('[data-timing-detect]').click()
    await expect(dialog.locator('[data-timing-detect-error]')).toBeVisible({ timeout: 15_000 })
    await expect(dialog.locator('[data-severity="error"]')).toBeVisible()

    // 2. Cancel mid-fetch leaves chart untouched.
    await page.unroute('**/tempo-detect/**')
    let releaseFetch!: () => void
    const blocked = new Promise<void>((resolve) => {
        releaseFetch = resolve
    })
    await page.route('**/tempo-detect/staged-17-f16.rten.onnx.bundle.br', async (route) => {
        await blocked
        await route.abort().catch(() => undefined)
    })
    await dialog.locator('[data-timing-try-again]').click()
    await expect(dialog.locator('[data-timing-detect-progress]')).toBeVisible()
    await dialog.locator('[data-timing-detect-cancel]').click()
    await expect(dialog.locator('[data-timing-detect-progress]')).toHaveCount(0)
    releaseFetch()
    await page.unroute('**/tempo-detect/staged-17-f16.rten.onnx.bundle.br')
    expect(await readChartTempoState(page)).toEqual(before)

    // 3. Full Detect succeeds non-destructively when chart has existing offset (0.1 s):
    //    leaves user draft untouched (Apply stays disabled) and surfaces Suggestions + Replace All.
    await dialog.locator('[data-timing-detect]').click()
    await expect(dialog.locator('[data-timing-suggestion-row="0"]')).toBeVisible({
        timeout: 45_000,
    })
    await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()

    // Applying via Replace All updates the draft and enables Apply.
    await dialog.getByRole('button', { name: 'Replace All', exact: true }).click()
    await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()

    // 4. Cached logits enable instantaneous preview-first Fit… + Use Fit,
    //    even right after an active Tap session (Fit… clears Tap status cleanly!).
    await dialog.locator('[data-timing-tap]').click()
    await expect(dialog.locator('[data-timing-tap-status]')).toBeVisible()
    await dialog.locator('[data-timing-fit]').click()
    await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)
    await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
    await expect(dialog.locator('[data-timing-use-fit]')).toBeVisible()
    await dialog.locator('[data-timing-use-fit]').click()
    await expect(dialog.locator('[data-timing-use-fit]')).toHaveCount(0)

    // 5. Context-menu Fit… on an unselected section keeps its Fit preview visible.
    const timeline = dialog.locator('[data-timing-timeline]')
    const box = (await timeline.boundingBox())!
    const startS = Number(await timeline.getAttribute('data-timing-start-s'))
    const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
    await page.mouse.click(box.x + (3.0 - startS) * pxPerS, box.y + 20)
    await dialog.locator('[data-timing-add-section]').click()
    await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
    // Section 2 is now selected; right-click Section 1's label pill (unselected) and choose Fit….
    const startS2 = Number(await timeline.getAttribute('data-timing-start-s'))
    const pxPerS2 = Number(await timeline.getAttribute('data-timing-px-per-s'))
    await page.mouse.click(box.x + (0.01 - startS2) * pxPerS2 + 25, box.y + 38, { button: 'right' })
    await dialog
        .getByRole('menu', { name: 'Timing Editor' })
        .getByRole('menuitem', { name: 'Fit…' })
        .click()
    await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
    await expect(dialog.locator('[data-timing-use-fit]')).toBeVisible()
    await dialog.locator('[data-timing-use-fit]').click()

    await dialog.locator('[data-timing-apply]').click()
    await expect(dialog).toHaveCount(0)

    const applied = await readChartTempoState(page)
    expect(applied.bpms[0]?.bpm).toBeGreaterThan(118)
    expect(applied.bpms[0]?.bpm).toBeLessThan(122)
})
