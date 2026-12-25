import { expect, test, type Page } from '@playwright/test'
import { confirmWhenReady } from './confirmWhenReady'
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
    const clickLen = Math.floor(SAMPLE_RATE * 0.05)
    for (let beat = 0; beat * period < seconds; beat++) {
        const start = Math.floor(beat * period * SAMPLE_RATE)
        const isDownbeat = beat % 4 === 0
        for (let k = 0; k < clickLen && start + k < length; k++) {
            const t = k / SAMPLE_RATE
            const env = Math.exp(-t * (isDownbeat ? 30 : 48))
            const tone = Math.sin(2 * Math.PI * (isDownbeat ? 110 : 220) * t)
            const snap = 0.4 * Math.sin(2 * Math.PI * 1400 * t) * Math.exp(-t * 95)
            samples[start + k] = Math.max(-0.98, Math.min(0.98, env * (0.65 * tone + snap)))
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

const seedBgm = async (page: Page, wav: Buffer, offset = 0, withNote = false) => {
    const bytes = [...wav]
    await page.evaluate(
        async ({ bytes, offset, withNote }) => {
            const data = new Uint8Array(bytes).buffer
            const ctx = new AudioContext()
            try {
                const buffer = await ctx.decodeAudioData(data.slice(0))
                const { liveState, replaceState } =
                    await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                        '/src/history/stack.ts',
                    )
                let nextState: typeof liveState.value = {
                    ...liveState.value,
                    bgm: {
                        ...liveState.value.bgm,
                        filename: 'click-120.wav',
                        buffer,
                        offset,
                    },
                }
                if (withNote) {
                    const { createTransaction } = await window.editorTest.appImport<
                        typeof import('../../src/state/transaction')
                    >('/src/state/transaction.ts')
                    const { createSlideId } = await window.editorTest.appImport<
                        typeof import('../../src/state/entities/slides')
                    >('/src/state/entities/slides/index.ts')
                    const { addNote } = await window.editorTest.appImport<
                        typeof import('../../src/state/mutations/slides/note')
                    >('/src/state/mutations/slides/note.ts')
                    const groupId = [...nextState.groups.keys()][0]!
                    const stageId = [...nextState.stages.keys()][0]!
                    const tx = createTransaction(nextState)
                    addNote(tx, createSlideId(), {
                        groupId,
                        stageId,
                        beat: 4,
                        elevation: 0,
                        noteStyle: 'default',
                        connectorStyle: 'default',
                        noteType: 'default',
                        isAttached: false,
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
                    nextState = tx.commit([])
                }
                replaceState(nextState)
                await window.editorTest.nextTick()
            } finally {
                await ctx.close()
            }
        },
        { bytes, offset, withNote },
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

test.describe('Timing Editor @smoke', () => {
    test('opens immediately with zero /tempo-detect/ fetch and supports No-BGM Choose Audio', async ({
        page,
    }) => {
        const modelRequests: string[] = []
        page.on('request', (req) => {
            if (req.url().includes('/tempo-detect/')) modelRequests.push(req.url())
        })

        await openEditor(page)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-empty]')).toBeVisible()

        const chooser = page.waitForEvent('filechooser')
        await dialog.locator('[data-timing-choose-audio]').click()
        await (
            await chooser
        ).setFiles({
            name: 'click-120.wav',
            mimeType: 'audio/wav',
            buffer: makeClickTrackWav(8, 120),
        })

        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible({ timeout: 15_000 })
        await expect(dialog.locator('[data-timing-overview]')).toBeVisible()
        expect(modelRequests).toEqual([])
    })

    test('opens via real pointer click so keyboard shortcuts, overflow Escape, and uncommitted-field guards work immediately', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0)

        // Open via real pointer interaction (BPM toolbar flyout -> Timing Editor) so ModalManager sets byPointer = true and focuses <dialog>.
        await page.getByRole('button', { name: 'BPM', exact: true }).hover()
        await page.getByRole('button', { name: 'Timing Editor', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        // 1. Keyboard shortcuts work immediately without clicking inside the modal.
        const readout = dialog.locator('[data-timing-readout]')
        const readoutBefore = await readout.textContent()
        await page.keyboard.press('ArrowRight')
        await expect(readout).not.toHaveText(readoutBefore ?? '')

        // 2. Escape with overflow ⋯ menu open on a clean draft closes only the menu.
        await dialog.locator('[data-timing-more]').click()
        await expect(dialog.locator('[data-timing-more-menu]')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog.locator('[data-timing-more-menu]')).toHaveCount(0)
        await expect(dialog).toBeVisible()

        // 3. Typing an uncommitted value enables Apply immediately and guards Close with Discard confirm.
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await bpmInput.click()
        await bpmInput.fill('142')
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()

        // Clicking Close with uncommitted text prompts Discard; cancelling keeps modal open.
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        const discardDialog = page.getByRole('dialog', { name: 'Discard timing changes?' })
        await expect(discardDialog).toBeVisible()
        await confirmWhenReady(
            discardDialog.getByRole('button', { name: 'Cancel', exact: true }),
            discardDialog,
        )
        await expect(dialog).toBeVisible()

        // 4. Typing a fresh uncommitted value and clicking Apply works on the very first click.
        await bpmInput.click()
        await bpmInput.fill('144')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)
        expect((await readChartTempoState(page)).bpms[0]?.bpm).toBe(144)
    })

    test('supports manual offset nudges, sign toggle, split, barline warp, flag drag, tap tempo, delete, draft undo/redo, discard confirm, and atomic apply', async ({
        page,
    }) => {
        const modelRequests: string[] = []
        page.on('request', (req) => {
            if (req.url().includes('/tempo-detect/')) modelRequests.push(req.url())
        })

        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0.1, true)
        const before = await readChartTempoState(page)

        await openTimingEditor(page)
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        await expect(timeline).toBeVisible()
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()

        const timeToCanvasX = async (timeS: number) => {
            const box = await timeline.boundingBox()
            expect(box).not.toBeNull()
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return {
                x: box!.x + (timeS - startS) * pxPerS,
                y: box!.y,
                height: box!.height,
            }
        }

        // Disable snap so precise drag assertions aren't pulled back to the synthetic click onset.
        await dialog.locator('[data-timing-snap]').click()

        // 1. Offset nudges (+10 ms, +1 ms) and ± sign toggle.
        await dialog.locator('[data-timing-nudge="10"]').click()
        await dialog.locator('[data-timing-nudge="1"]').click()
        await expect(dialog.locator('[data-timing-offset-input]')).toHaveValue('111')
        await expect(dialog.locator('[data-timing-warning]')).toBeVisible()

        await dialog.locator('[data-timing-offset-sign]').click()
        await expect(dialog.locator('[data-timing-offset-input]')).toHaveValue('-111')

        // 2. Draft Undo / Redo.
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-offset-input]')).toHaveValue('111')
        await dialog.locator('[data-timing-redo]').click()
        await expect(dialog.locator('[data-timing-offset-input]')).toHaveValue('-111')

        // 3. Set initial BPM to 120, seek to ~3.0 s on ruler, & Split at Playhead -> 2 sections.
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await bpmInput.fill('120')
        await bpmInput.press('Enter')

        const seekPt = await timeToCanvasX(3.0)
        await page.mouse.click(seekPt.x, seekPt.y + 8)
        await dialog.locator('[data-timing-split]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // 4. Drag Flag 2 horizontally in the ruler gutter and verify Flag 0's BPM actually changes & Undo restores it.
        const flag2TimeText = await dialog
            .locator('[data-timing-section-row="1"] button span')
            .first()
            .textContent()
        const [mm, ss] = (flag2TimeText ?? '00:03.000').trim().split(':')
        const flag2TimeS = Number(mm) * 60 + Number(ss)
        const flag2Pt = await timeToCanvasX(flag2TimeS)

        await page.mouse.move(flag2Pt.x, flag2Pt.y + 24)
        await page.mouse.down()
        await page.mouse.move(flag2Pt.x + 48, flag2Pt.y + 24, { steps: 6 })
        await page.mouse.up()

        // Flag 0's BPM (shown in section row 0) must have dropped from 120 because Flag 2 moved later.
        const sec0AfterDrag = await dialog.locator('[data-timing-section-row="0"]').textContent()
        expect(sec0AfterDrag).not.toContain('120 ·')

        // Single Draft Undo restores Flag 0's BPM to 120.
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-section-row="0"]')).toContainText('120 ·')

        // 5. Delete Flag 2 returns to 1 section.
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        await dialog.locator('[data-timing-delete-flag]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

        // 6. Genuine Barline warp drag on Flag 0's first interior barline (beat 4 at offset + 2.0 s).
        await expect(bpmInput).toHaveValue('120')
        const bar1TimeS = -0.111 + (4 * 60) / 120
        const barPt = await timeToCanvasX(bar1TimeS)
        const barY = barPt.y + barPt.height * 0.6
        await page.mouse.move(barPt.x, barY)
        await page.mouse.down()
        await page.mouse.move(barPt.x + 40, barY, { steps: 6 })
        await page.mouse.up()

        const bpmAfterWarp = Number(await bpmInput.inputValue())
        expect(bpmAfterWarp).toBeGreaterThan(0)
        expect(bpmAfterWarp).not.toBeCloseTo(120, 1)

        // Single Draft Undo restores exact pre-warp BPM (120).
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // 7. Tap Tempo updates BPM in a single undo step.
        const tapBtn = dialog.locator('[data-timing-tap-bar]')
        for (let i = 0; i < 4; i++) {
            await tapBtn.click()
            if (i < 3) {
                await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 250)))
            }
        }
        await expect(dialog.locator('[data-timing-tap-status]')).toContainText('4 taps')
        const bpmAfterTap = Number(await bpmInput.inputValue())
        expect(bpmAfterTap).not.toBe(120)
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // 8. Dirty-close opens discard confirmation; cancelling keeps Timing Editor open.
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        const discardDialog = page.getByRole('dialog', { name: 'Discard timing changes?' })
        await expect(discardDialog).toBeVisible()
        await confirmWhenReady(
            discardDialog.getByRole('button', { name: 'Cancel', exact: true }),
            discardDialog,
        )
        await expect(dialog).toBeVisible()

        // Set clean exact values and Apply atomically.
        await bpmInput.fill('135')
        await bpmInput.press('Enter')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)

        const applied = await readChartTempoState(page)
        expect(applied.offset).toBeCloseTo(-0.111, 3)
        expect(applied.bpms[0]?.bpm).toBe(135)

        // 9. Single-step Chart Undo & Redo restores both offset and BPMs.
        await page.evaluate(async () => {
            const { undoState } =
                await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                    '/src/history/stack.ts',
                )
            undoState()
        })
        expect(await readChartTempoState(page)).toEqual(before)

        await page.evaluate(async () => {
            const { redoState } =
                await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                    '/src/history/stack.ts',
                )
            redoState()
        })
        expect(await readChartTempoState(page)).toEqual(applied)

        // 10. Reopen, dirty, and confirm Discard leaves chart untouched.
        await openTimingEditor(page)
        await dialog.locator('[data-timing-nudge="10"]').click()
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        const discardConfirm = page.getByRole('dialog', { name: 'Discard timing changes?' })
        await expect(discardConfirm).toBeVisible()
        await confirmWhenReady(
            discardConfirm.getByRole('button', { name: 'Discard', exact: true }),
            discardConfirm,
        )
        await expect(dialog).toHaveCount(0)
        expect(await readChartTempoState(page)).toEqual(applied)
        expect(modelRequests).toEqual([])
    })

    test('adapts across all 4 responsive layout forms without horizontal overflow', async ({
        page,
    }) => {
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const body = dialog.locator('[data-timing-form]')

        const cases = [
            { width: 1280, height: 800, form: 'two', inspector: 'side' },
            { width: 768, height: 1024, form: 'one', inspector: 'dock' },
            { width: 390, height: 844, form: 'one', inspector: 'dock' },
            { width: 844, height: 390, form: 'land', inspector: 'side' },
        ] as const

        for (const c of cases) {
            await page.setViewportSize({ width: c.width, height: c.height })
            await expect(body).toHaveAttribute('data-timing-form', c.form)
            await expect(dialog.locator(`[data-timing-inspector="${c.inspector}"]`)).toBeVisible()
            const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
            expect(overflow, `overflow at ${c.width}x${c.height}`).toBeLessThanOrEqual(1)
        }
    })
})
