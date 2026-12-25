import { expect, test, type Page } from '@playwright/test'
import { installCanvasCounters, installEditorFixture } from './editorFixture'

const openEditor = async (page: Page) => {
    await page.addInitScript(installCanvasCounters)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
}

const SAMPLE_RATE = 22050

/**
 * Generates a synthetic mono 16-bit WAV click track with one or more tempo segments:
 * punchy low kick + click on downbeats (every 4 beats) and crisp transient click on every beat.
 */
const makeSegmentedClickTrackWav = (
    segments: readonly { seconds: number; bpm: number }[],
): Buffer => {
    const totalSeconds = segments.reduce((sum, s) => sum + s.seconds, 0)
    const length = Math.floor(SAMPLE_RATE * totalSeconds)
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
    const clickLen = Math.floor(SAMPLE_RATE * 0.06)
    let cursorS = 0

    for (const seg of segments) {
        const beatPeriod = 60 / seg.bpm
        const totalBeats = Math.floor(seg.seconds / beatPeriod)
        for (let beat = 0; beat < totalBeats; beat++) {
            const startSample = Math.floor((cursorS + beat * beatPeriod) * SAMPLE_RATE)
            const isDownbeat = beat % 4 === 0
            for (let k = 0; k < clickLen && startSample + k < length; k++) {
                const t = k / SAMPLE_RATE
                const env = Math.exp(-t * (isDownbeat ? 28 : 45))
                // Broadband kick + hi-hat harmonic content for clear mel-spectrogram onsets.
                const kick = isDownbeat
                    ? 0.65 * Math.sin(2 * Math.PI * (140 * Math.exp(-t * 18) + 50) * t)
                    : 0.35 * Math.sin(2 * Math.PI * 220 * t)
                const snap =
                    (isDownbeat ? 0.3 : 0.4) *
                    (Math.sin(2 * Math.PI * 1100 * t) + 0.5 * Math.sin(2 * Math.PI * 2700 * t)) *
                    Math.exp(-t * 90)
                samples[startSample + k] = Math.max(
                    -0.98,
                    Math.min(0.98, samples[startSample + k]! + env * (kick + snap)),
                )
            }
        }
        cursorS += totalBeats * beatPeriod
    }

    for (let i = 0; i < length; i++) {
        wav.writeInt16LE(Math.round(samples[i]! * 32767), 44 + i * 2)
    }
    return wav
}

const makeClickTrackWav = (seconds = 16, bpm = 120): Buffer =>
    makeSegmentedClickTrackWav([{ seconds, bpm }])

const seedBgmClickTrack = async (page: Page, wav: Buffer, offset = 0) => {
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

const openDetectBpmCommand = async (page: Page) => {
    await page.evaluate(async () => {
        const { commands } = await window.editorTest.appImport<
            typeof import('../../src/editor/commands/index')
        >('/src/editor/commands/index.ts')
        const { runCommand } = await window.editorTest.appImport<
            typeof import('../../src/editor/commands/runCommand')
        >('/src/editor/commands/runCommand.ts')
        void runCommand(commands.detectBpm, 'button')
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

test('startup loads zero Detect BPM model or WASM assets until opened', async ({ page }) => {
    const requested: string[] = []
    page.on('request', (req) => {
        if (req.url().includes('/tempo-detect/')) requested.push(req.url())
    })
    await openEditor(page)
    expect(requested).toEqual([])
})

test('WebGL 2, forced rten.wasm CPU fallback and automatic webgl2-fail fallback agree numerically on logits and tempo map', async ({
    page,
}) => {
    test.setTimeout(90_000)
    await openEditor(page)
    const wav = makeClickTrackWav(16, 120)
    await seedBgmClickTrack(page, wav)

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
            const n = Math.min(a.length, b.length)
            for (let i = 0; i < n; i++) {
                const d = Math.abs(a[i]! - b[i]!)
                if (d > max) max = d
            }
            return max
        }

        return {
            glBackend: glOut.backend,
            wasmBackend: wasmOut.backend,
            fallbackBackend: fallbackOut.backend,
            glSections: glOut.result.sections.map((s) => ({
                bpm: s.bpm,
                meter: s.beats_per_bar,
            })),
            wasmSections: wasmOut.result.sections.map((s) => ({
                bpm: s.bpm,
                meter: s.beats_per_bar,
            })),
            fallbackSections: fallbackOut.result.sections.map((s) => ({
                bpm: s.bpm,
                meter: s.beats_per_bar,
            })),
            maxBeatDiff: maxDiff(glOut.logits!.beat, wasmOut.logits!.beat),
            maxBarDiff: maxDiff(glOut.logits!.bar, wasmOut.logits!.bar),
            maxTempoDiff: maxDiff(glOut.logits!.tempo, wasmOut.logits!.tempo),
            framesMatch:
                glOut.logits!.frames === wasmOut.logits!.frames &&
                glOut.logits!.tempoFrames === wasmOut.logits!.tempoFrames,
        }
    })

    expect(report.glBackend).toBe('webgl2')
    expect(report.wasmBackend).toBe('wasm')
    expect(report.fallbackBackend).toBe('wasm')
    expect(report.framesMatch).toBe(true)
    expect(report.maxBeatDiff).toBeLessThan(1e-3)
    expect(report.maxBarDiff).toBeLessThan(1e-3)
    expect(report.maxTempoDiff).toBeLessThan(1e-3)
    expect(report.glSections).toEqual(report.wasmSections)
    expect(report.fallbackSections).toEqual(report.wasmSections)
    expect(report.glSections.length).toBeGreaterThanOrEqual(1)
    expect(report.glSections[0]!.bpm).toBeGreaterThan(118)
    expect(report.glSections[0]!.bpm).toBeLessThan(122)
})

test('WebGL 2 Detect BPM flow supports adjustments, validation, atomic Apply, Undo and Redo', async ({
    page,
}) => {
    test.setTimeout(60_000)
    await page.addInitScript(() => {
        localStorage.setItem('nse.test.tempoBackend', 'webgl2')
    })
    await openEditor(page)
    const wav = makeClickTrackWav(16, 120)
    await seedBgmClickTrack(page, wav, 0.25)

    // Seed an extra BPM change so overwrite warning and multi-BPM atomic Undo are exercised.
    await page.evaluate(async () => {
        const { liveState, pushState } =
            await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                '/src/history/stack.ts',
            )
        const { createTransaction } = await window.editorTest.appImport<
            typeof import('../../src/state/transaction')
        >('/src/state/transaction.ts')
        const { addBpm } = await window.editorTest.appImport<
            typeof import('../../src/state/mutations/bpm')
        >('/src/state/mutations/bpm.ts')
        const { createHistoryOperation } = await window.editorTest.appImport<
            typeof import('../../src/history/createHistoryOperation')
        >('/src/history/createHistoryOperation.ts')
        const tx = createTransaction(liveState.value)
        addBpm(tx, { beat: 8, bpm: 90, meter: 4 })
        pushState(
            createHistoryOperation({ id: 'nse.object.add', data: { subject: 'bpm', created: 1 } }),
            tx.commit([]),
        )
    })

    const before = await readChartTempoState(page)
    expect(before.bpms.length).toBe(2)
    expect(before.offset).toBe(0.25)

    await openDetectBpmCommand(page)
    const dialog = page.getByRole('dialog', { name: 'Detect BPM' })
    await expect(dialog).toBeVisible()

    // Wait for Review state (Apply button appears and takes keyboard focus).
    const applyButton = dialog.getByRole('button', { name: 'Apply', exact: true })
    await expect(applyButton).toBeVisible({ timeout: 30_000 })
    await expect(applyButton).toBeFocused()
    await expect(dialog.getByText(/Replaces 2 existing BPM changes/)).toBeVisible()

    // Toggle 0.5x, 2x and back to 1x tempo scale.
    const bpmInput = dialog.locator('input[aria-label="BPM"]').first()
    const baseBpm = Number(await bpmInput.inputValue())
    expect(baseBpm).toBeGreaterThan(118)
    expect(baseBpm).toBeLessThan(122)

    await dialog.getByRole('radio', { name: '0.5×', exact: true }).click()
    await expect.poll(async () => Number(await bpmInput.inputValue())).toBeCloseTo(baseBpm * 0.5, 0)

    await dialog.getByRole('radio', { name: '2×', exact: true }).click()
    await expect.poll(async () => Number(await bpmInput.inputValue())).toBeCloseTo(baseBpm * 2, 0)

    await dialog.getByRole('radio', { name: '1×', exact: true }).click()
    await expect.poll(async () => Number(await bpmInput.inputValue())).toBeCloseTo(baseBpm, 0)

    // Shift Bar Phase and verify Offset updates, then restore Beat 1.
    const offsetLine = dialog.getByText(/^Offset:/).first()
    const initialOffsetText = await offsetLine.textContent()
    const barPhaseSelect = dialog.getByRole('combobox', { name: 'Bar Phase' })
    if (await barPhaseSelect.isVisible()) {
        await barPhaseSelect.selectOption({ label: 'Beat 3' })
        await expect(offsetLine).not.toHaveText(initialOffsetText!)
        await barPhaseSelect.selectOption({ label: 'Beat 1' })
    } else {
        await dialog.getByRole('radio', { name: 'Beat 3', exact: true }).click()
        await expect(offsetLine).not.toHaveText(initialOffsetText!)
        await dialog.getByRole('radio', { name: 'Beat 1', exact: true }).click()
    }
    await expect(offsetLine).toHaveText(initialOffsetText!)

    // Invalid BPM shows alert and disables Apply.
    await bpmInput.fill('0')
    await expect(dialog.getByRole('alert')).toContainText('Enter a BPM from 1 to')
    await expect(applyButton).toBeDisabled()

    // Restoring a valid BPM clears alert and re-enables Apply.
    await bpmInput.fill('120')
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(applyButton).toBeEnabled()

    // Apply atomically updates BPMs + bgm.offset.
    await applyButton.click()
    await expect(dialog).toHaveCount(0)

    const applied = await readChartTempoState(page)
    expect(applied.bpms[0]?.bpm).toBe(120)
    expect(applied.bpms[0]?.beat).toBe(0)
    expect(applied.offset).not.toBe(before.offset)

    // Single Undo restores both prior BPMs and prior offset.
    await page.evaluate(async () => {
        const { undoState } =
            await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                '/src/history/stack.ts',
            )
        undoState()
    })
    const undone = await readChartTempoState(page)
    expect(undone).toEqual(before)

    // Single Redo reapplies both detected BPMs and offset.
    await page.evaluate(async () => {
        const { redoState } =
            await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                '/src/history/stack.ts',
            )
        redoState()
    })
    const redone = await readChartTempoState(page)
    expect(redone).toEqual(applied)
})

test('multi-tempo audio exposes Single Tempo toggle to collapse sections cleanly', async ({
    page,
}) => {
    test.setTimeout(60_000)
    await page.addInitScript(() => {
        localStorage.setItem('nse.test.tempoBackend', 'webgl2')
    })
    await openEditor(page)
    const wav = makeSegmentedClickTrackWav([
        { seconds: 12, bpm: 120 },
        { seconds: 12, bpm: 165 },
    ])
    await seedBgmClickTrack(page, wav)

    await openDetectBpmCommand(page)
    const dialog = page.getByRole('dialog', { name: 'Detect BPM' })
    const applyButton = dialog.getByRole('button', { name: 'Apply', exact: true })
    await expect(applyButton).toBeVisible({ timeout: 35_000 })

    const bpmInputs = dialog.locator('input[aria-label="BPM"]')
    const detectedCount = await bpmInputs.count()
    expect(detectedCount).toBeGreaterThan(1)

    const singleTempoSwitch = dialog.getByRole('switch', { name: 'Single Tempo' })
    await expect(singleTempoSwitch).toBeVisible()
    await singleTempoSwitch.click()
    await expect(bpmInputs).toHaveCount(1)

    await singleTempoSwitch.click()
    await expect(bpmInputs).toHaveCount(detectedCount)

    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toHaveCount(0)
})

test('No BGM state allows Choose Audio, auto-detects and applies cleanly', async ({ page }) => {
    test.setTimeout(60_000)
    await openEditor(page)

    await openDetectBpmCommand(page)
    const dialog = page.getByRole('dialog', { name: 'Detect BPM' })
    await expect(dialog.getByText('Load a BGM first to detect its BPM.')).toBeVisible()

    const chooser = page.waitForEvent('filechooser')
    await dialog.getByRole('button', { name: 'Choose Audio…', exact: true }).click()
    await (
        await chooser
    ).setFiles({
        name: 'click-120.wav',
        mimeType: 'audio/wav',
        buffer: makeClickTrackWav(16, 120),
    })

    const applyButton = dialog.getByRole('button', { name: 'Apply', exact: true })
    await expect(applyButton).toBeVisible({ timeout: 35_000 })
    await applyButton.click()
    await expect(dialog).toHaveCount(0)

    const applied = await readChartTempoState(page)
    expect(applied.bpms[0]?.bpm).toBeGreaterThan(118)
    expect(applied.bpms[0]?.bpm).toBeLessThan(122)
})

test('canceling mid-fetch leaves chart untouched and reopening completes cleanly', async ({
    page,
}) => {
    test.setTimeout(60_000)
    await openEditor(page)
    await seedBgmClickTrack(page, makeClickTrackWav(16, 120), 0.1)
    const before = await readChartTempoState(page)

    let releaseFetch!: () => void
    const blocked = new Promise<void>((resolve) => {
        releaseFetch = resolve
    })
    await page.route('**/tempo-detect/staged-17-f16.rten.onnx.bundle.br', async (route) => {
        await blocked
        await route.abort().catch(() => undefined)
    })

    await openDetectBpmCommand(page)
    const dialog = page.getByRole('dialog', { name: 'Detect BPM' })
    await expect(dialog.locator('[data-modal-busy]')).toBeVisible()
    await expect(dialog.locator('[data-modal-busy] [role="status"]')).toHaveText('Loading…')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    releaseFetch()
    await page.unroute('**/tempo-detect/staged-17-f16.rten.onnx.bundle.br')
    expect(await readChartTempoState(page)).toEqual(before)

    await openDetectBpmCommand(page)
    await expect(dialog.getByRole('button', { name: 'Apply', exact: true })).toBeVisible({
        timeout: 35_000,
    })
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toHaveCount(0)
})

test('offline load failure shows plain error and recovers on Try Again', async ({ page }) => {
    test.setTimeout(60_000)
    await openEditor(page)
    await seedBgmClickTrack(page, makeClickTrackWav(16, 120), 0.1)

    await page.route('**/tempo-detect/**', (route) => route.abort())
    await openDetectBpmCommand(page)
    const dialog = page.getByRole('dialog', { name: 'Detect BPM' })
    await expect(
        dialog.getByText('Could not load BPM detection. Check your connection and try again.'),
    ).toBeVisible({ timeout: 15_000 })
    await expect(dialog.locator('[data-severity="error"]')).toBeVisible()
    const tryAgainButton = dialog.getByRole('button', { name: 'Try Again', exact: true })
    await expect(tryAgainButton).toBeFocused()

    await page.unroute('**/tempo-detect/**')
    await tryAgainButton.click()
    await expect(dialog.getByRole('button', { name: 'Apply', exact: true })).toBeVisible({
        timeout: 35_000,
    })
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toHaveCount(0)
})
