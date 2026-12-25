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

const snapshotBoxes = (page: Page) =>
    page.evaluate(() => {
        const dialog = document.querySelector('dialog[open]')
        if (!dialog) return {}
        const selectors = [
            '[data-timing-timeline]',
            '[data-timing-overview]',
            '[data-timing-transport]',
            '[data-timing-inspector]',
            '[data-timing-status-line]',
            '[data-timing-play]',
            '[data-timing-clicks]',
            '[data-timing-loop]',
            '[data-timing-snap]',
            '[data-timing-time-input]',
            '[data-timing-beat-input]',
            '[data-timing-bpm-input]',
            '[data-timing-meter-input]',
            '[data-timing-detect]',
            '[data-timing-apply]',
        ]
        const out: Record<string, { x: number; y: number; w: number; h: number }> = {}
        for (const sel of selectors) {
            const el = dialog.querySelector(sel)
            if (!el) continue
            const r = el.getBoundingClientRect()
            out[sel] = {
                x: Math.round(r.x),
                y: Math.round(r.y),
                w: Math.round(r.width),
                h: Math.round(r.height),
            }
        }
        return out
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

    test('opens via real pointer click; top-layer popups render unclipped over spectrogram; keyboard & uncommitted guards work', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0)

        await page.getByRole('button', { name: 'BPM', exact: true }).hover()
        await page.getByRole('button', { name: 'Timing Editor', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        // 1. Keyboard shortcuts work immediately without clicking inside the modal.
        const readout = dialog.locator('[data-timing-readout]')
        const readoutBefore = await readout.textContent()
        await page.keyboard.press('ArrowRight')
        await expect(readout).not.toHaveText(readoutBefore ?? '')

        // 2. Top-layer `⋯` menu renders inside <dialog> outside workspace grid, completely unclipped.
        await dialog.locator('[data-timing-more]').click()
        const moreMenu = dialog.getByRole('menu', { name: 'More Actions' })
        await expect(moreMenu).toBeVisible()
        const moreCheck = await page.evaluate(() => {
            const menu = document.querySelector('[role="menu"][aria-label="More Actions"]')
            const grid = document.querySelector('[data-timing-form]')
            if (!menu) return null
            const mr = menu.getBoundingClientRect()
            const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + 20)
            return {
                insideGrid: !!grid?.contains(menu),
                topHitInMenu: !!hit && menu.contains(hit),
                width: mr.width,
                height: mr.height,
            }
        })
        expect(moreCheck?.insideGrid).toBe(false)
        expect(moreCheck?.topHitInMenu).toBe(true)
        await page.keyboard.press('Escape')
        await expect(moreMenu).toHaveCount(0)
        await expect(dialog).toBeVisible()

        // 3. `Clicks ⌄` volume mixer popup renders unclipped over the spectrogram and updates settings live.
        await dialog.locator('[data-timing-volume-trigger]').click()
        const volPopup = dialog.locator('[data-timing-volume-popup]')
        await expect(volPopup).toBeVisible()
        const volHitOk = await page.evaluate(() => {
            const el = document.querySelector('[data-timing-volume-popup]')
            if (!el) return false
            const r = el.getBoundingClientRect()
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
            return !!hit && el.contains(hit)
        })
        expect(volHitOk).toBe(true)
        await dialog.locator('[data-timing-bgm-volume]').fill('55')
        await dialog.locator('[data-timing-bgm-volume]').dispatchEvent('input')
        await expect(dialog.locator('[data-timing-bgm-vol-readout]')).toHaveText('55')
        await page.keyboard.press('Escape')
        await expect(volPopup).toHaveCount(0)

        // 4. `Snap ⌄` menu renders cleanly, switches beat division, and keeps keyboard shortcuts working!
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toBeVisible()
        await dialog.getByRole('menuitemradio', { name: '1/4 Beat' }).click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toHaveCount(0)

        const readoutAfterMenu = await readout.textContent()
        await page.keyboard.press('ArrowRight')
        await expect(readout).not.toHaveText(readoutAfterMenu ?? '')

        // Picking from `⋯` menu via mouse also keeps modal keyboard shortcuts active!
        await dialog.locator('[data-timing-more]').click()
        await dialog
            .getByRole('menu', { name: 'More Actions' })
            .getByRole('menuitem', { name: 'Show Whole Song' })
            .click()
        const readoutAfterMore = await readout.textContent()
        await page.keyboard.press('ArrowRight')
        await expect(readout).not.toHaveText(readoutAfterMore ?? '')

        // 5. Uncommitted value enables Apply and guards Close with Discard confirm.
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await bpmInput.click()
        await bpmInput.fill('142')
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()

        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        const discardDialog = page.getByRole('dialog', { name: 'Discard timing changes?' })
        await expect(discardDialog).toBeVisible()
        await confirmWhenReady(
            discardDialog.getByRole('button', { name: 'Cancel', exact: true }),
            discardDialog,
        )
        await expect(dialog).toBeVisible()

        await bpmInput.click()
        await bpmInput.fill('144')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)
        expect((await readChartTempoState(page)).bpms[0]?.bpm).toBe(144)
    })

    test('supports v2 Time vs Beat drags (right-end pill & line), Lock Later, zoomed-out pan safety, flexible time parsing, Tap + Esc restore, context menu, and atomic apply', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(10, 120), 0.1, true)
        const before = await readChartTempoState(page)

        await openTimingEditor(page)
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        await expect(timeline).toBeVisible()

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

        // Disable snap for exact drag math assertions.
        await dialog.locator('[data-timing-snap]').click()

        // 1. Offset nudges (+10 ms, +1 ms), JIS-safe `,`/`.` nudge, and inline ± sign toggle.
        await dialog.locator('[data-timing-nudge="10"]').click()
        await dialog.locator('[data-timing-nudge="1"]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('111')
        await expect(dialog.locator('[data-timing-warning]')).toBeVisible()

        await dialog.locator('[data-timing-offset-sign]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('-111')

        // Undo/Redo.
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('111')
        await dialog.locator('[data-timing-redo]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('-111')

        // 1b. Holding `.` key (repeated keydown + keyup) coalesces into a single Undo step.
        await dialog.locator('[data-timing-root]').focus()
        await page.evaluate(() => {
            const dlg = document.querySelector('dialog[open]')!
            dlg.dispatchEvent(
                new KeyboardEvent('keydown', { key: '.', code: 'Period', bubbles: true }),
            )
            dlg.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: '.',
                    code: 'Period',
                    repeat: true,
                    bubbles: true,
                }),
            )
            dlg.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: '.',
                    code: 'Period',
                    repeat: true,
                    bubbles: true,
                }),
            )
            dlg.dispatchEvent(
                new KeyboardEvent('keyup', { key: '.', code: 'Period', bubbles: true }),
            )
        })
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('-108')
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('-111')

        // 2. Set BPM 120, seek to ~3.0 s on ruler, Add Section -> 2 sections.
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await bpmInput.fill('120')
        await bpmInput.press('Enter')

        const seekPt = await timeToCanvasX(3.0)
        await page.mouse.click(seekPt.x, seekPt.y + 20)
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // 3. Flexible Time field parsing: `3.500` and comma decimal `3,250` on Section 2.
        const timeInput = dialog.locator('[data-timing-time-input]')
        await timeInput.fill('3.500')
        await timeInput.press('Enter')
        await expect(timeInput).toHaveValue('00:03.500')
        await timeInput.fill('3,250')
        await timeInput.press('Enter')
        await expect(timeInput).toHaveValue('00:03.250')
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-undo]').click()

        // 4. Drag Section 2 by the RIGHT END of its label pill -> Beat edit (keeps Section 1 BPM = 120!).
        const beatBeforeDrag = await dialog.locator('[data-timing-beat-input]').inputValue()
        const sec2TimeStr = await timeInput.inputValue()
        const [mm, ss] = sec2TimeStr.split(':')
        const sec2TimeS = Number(mm) * 60 + Number(ss)
        const sec2Pt = await timeToCanvasX(sec2TimeS)
        // Label pill is at y = loopBar(12) + 16..34; right end is ~45 px right of lineX.
        await page.mouse.move(sec2Pt.x + 45, sec2Pt.y + 38)
        await page.mouse.down()
        await page.mouse.move(sec2Pt.x + 95, sec2Pt.y + 38, { steps: 6 })
        await page.mouse.up()

        const beatAfterLabelDrag = await dialog.locator('[data-timing-beat-input]').inputValue()
        expect(beatAfterLabelDrag).not.toBe(beatBeforeDrag)
        await expect(dialog.locator('[data-timing-section-row="0"]')).toContainText('120')
        await dialog.locator('[data-timing-undo]').click()

        // 5. Drag Section 2's vertical line in audio lane -> Time edit (changes Section 1 BPM, keeps Beat!).
        const sec2Pt2 = await timeToCanvasX(sec2TimeS)
        await page.mouse.move(sec2Pt2.x, sec2Pt2.y + 120)
        await page.mouse.down()
        await page.mouse.move(sec2Pt2.x + 48, sec2Pt2.y + 120, { steps: 6 })
        await page.mouse.up()

        const sec0TextAfterLineDrag = await dialog
            .locator('[data-timing-section-row="0"]')
            .textContent()
        expect(sec0TextAfterLineDrag).not.toContain('120')
        await expect(dialog.locator('[data-timing-beat-input]')).toHaveValue(beatBeforeDrag)
        await dialog.locator('[data-timing-undo]').click()

        // 5b. Lock Later Sections: with 3 sections, toggling Lock Later preserves Section 3 time when Section 1 BPM changes.
        const seekPt3 = await timeToCanvasX(6.0)
        await page.mouse.click(seekPt3.x, seekPt3.y + 20)
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)

        const sec3TextBefore = await dialog.locator('[data-timing-section-row="2"]').textContent()
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await dialog.locator('[data-timing-lock-later]').click()
        await expect(dialog.locator('[data-timing-lock-later]')).toHaveAttribute(
            'aria-pressed',
            'true',
        )
        await bpmInput.fill('130')
        await bpmInput.press('Enter')
        expect(await dialog.locator('[data-timing-section-row="2"]').textContent()).toBe(
            sec3TextBefore,
        )
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-lock-later]').click()
        await expect(dialog.locator('[data-timing-lock-later]')).toHaveAttribute(
            'aria-pressed',
            'false',
        )
        await bpmInput.fill('130')
        await bpmInput.press('Enter')
        expect(await dialog.locator('[data-timing-section-row="2"]').textContent()).not.toBe(
            sec3TextBefore,
        )
        await dialog.locator('[data-timing-undo]').click()

        // 5b2. Rejected field edit (Beat past Section 3) marks field aria-invalid with error reason,
        //      and ArrowDown clears the rejection cleanly and syncs back to valid draft value.
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        const beatInput = dialog.locator('[data-timing-beat-input]')
        const validSec2Beat = await beatInput.inputValue()
        await beatInput.fill('999')
        await beatInput.press('Enter')
        await expect(beatInput).toHaveAttribute('aria-invalid', 'true')
        await expect(dialog.locator('[data-timing-error]')).toBeVisible()
        await beatInput.press('ArrowDown')
        await expect(dialog.locator('[data-timing-error]')).toHaveCount(0)
        await expect(beatInput).not.toHaveAttribute('aria-invalid', 'true')
        await expect(beatInput).toHaveValue(validSec2Beat)
        // Pressing Escape in field keeps focus inside dialog so modal shortcuts keep working.
        await beatInput.press('Escape')
        const readoutAfterFieldEsc = await dialog.locator('[data-timing-readout]').textContent()
        await page.keyboard.press('ArrowRight')
        await expect(dialog.locator('[data-timing-readout]')).not.toHaveText(
            readoutAfterFieldEsc ?? '',
        )

        // 5c. Touch drag with loupe: select Section 2 first, then touch-drag its label pill to edit Beat.
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        const sec2TouchPt = await timeToCanvasX(sec2TimeS)
        const beatBeforeTouch = await dialog.locator('[data-timing-beat-input]').inputValue()
        await timeline.evaluate(
            (el, pt) => {
                const fire = (type: string, x: number, y: number) =>
                    el.dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId: 42,
                            pointerType: 'touch',
                            isPrimary: true,
                            button: 0,
                            buttons: type === 'pointerup' ? 0 : 1,
                            clientX: x,
                            clientY: y,
                        }),
                    )
                fire('pointerdown', pt.x + 25, pt.y + 38)
                fire('pointermove', pt.x + 70, pt.y + 38)
                fire('pointerup', pt.x + 70, pt.y + 38)
            },
            { x: sec2TouchPt.x, y: sec2TouchPt.y },
        )
        expect(await dialog.locator('[data-timing-beat-input]').inputValue()).not.toBe(
            beatBeforeTouch,
        )
        await dialog.locator('[data-timing-undo]').click()

        // Delete Section 3 via row `×` button (keeps modal shortcuts alive) and Section 2 via Delete key.
        await dialog.locator('[data-timing-section-row="2"] button').first().click()
        await dialog.locator('[data-timing-section-delete="2"]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        const readoutAfterRowDelete = await dialog.locator('[data-timing-readout]').textContent()
        await page.keyboard.press('ArrowRight')
        await expect(dialog.locator('[data-timing-readout]')).not.toHaveText(
            readoutAfterRowDelete ?? '',
        )
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        await page.keyboard.press('Delete')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

        // 7. Zoomed-out pan safety: zoom out so bar spacing < 24 px, drag across audio lane -> BPM stays 120!
        await page.keyboard.press('0')
        for (let i = 0; i < 6; i++) await page.keyboard.press('-')
        const box = (await timeline.boundingBox())!
        await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.55)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.55, { steps: 6 })
        await page.mouse.up()
        await expect(bpmInput).toHaveValue('120')

        // 8. Zoom back in around Section 1 and drag barline (beat 4) -> changes BPM cleanly without creating a section!
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        for (let i = 0; i < 6; i++) await page.keyboard.press('=')
        const bar1TimeS = -0.111 + (4 * 60) / 120
        const barPt = await timeToCanvasX(bar1TimeS)
        await page.mouse.move(barPt.x, barPt.y + barPt.height * 0.6)
        await page.mouse.down()
        await page.mouse.move(barPt.x + 45, barPt.y + barPt.height * 0.6, { steps: 6 })
        await page.mouse.up()
        expect(Number(await bpmInput.inputValue())).not.toBeCloseTo(120, 1)
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // 9. Right-click canvas near a transient opens top-layer context menu snapped to sound.
        //    Re-enable snap and right-click slightly off the 2.0 s click peak -> heading shows Sound.
        await dialog.locator('[data-timing-snap]').click()
        const ctxPt = await timeToCanvasX(2.015)
        await page.mouse.click(ctxPt.x, ctxPt.y + 120, { button: 'right' })
        const ctxMenu = dialog.getByRole('menu', { name: 'Timing Editor' })
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('Sound')
        await page.keyboard.press('Escape')
        await expect(ctxMenu).toHaveCount(0)
        await dialog.locator('[data-timing-snap]').click()

        // 10. Tap Tempo + Escape restores pre-tap BPM cleanly, AND editing back to pre-tap BPM after
        //     tapping is NEVER silently undone!
        const tapBtn = dialog.locator('[data-timing-tap]')
        for (let i = 0; i < 4; i++) {
            await tapBtn.click()
            if (i < 3) {
                await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 240)))
            }
        }
        await expect(dialog.locator('[data-timing-tap-status]')).toContainText('4 taps')
        expect(Number(await bpmInput.inputValue())).not.toBe(120)
        await page.keyboard.press('Escape')
        await expect(bpmInput).toHaveValue('120')

        // Tap 3 times then edit BPM back to 120 via field -> must stay 120 (not undo back to tapped BPM).
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) {
                await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 260)))
            }
        }
        expect(Number(await bpmInput.inputValue())).not.toBe(120)
        await bpmInput.fill('120')
        await bpmInput.press('Enter')
        await expect(bpmInput).toHaveValue('120')

        // Enter in BPM field keeps focus inside dialog so ArrowRight works immediately.
        const readoutAfterEnter = await dialog.locator('[data-timing-readout]').textContent()
        await page.keyboard.press('ArrowRight')
        await expect(dialog.locator('[data-timing-readout]')).not.toHaveText(
            readoutAfterEnter ?? '',
        )

        // Set BPM 125 -> Tap 3 times -> Undo ONCE returns to 125 (does not undo two edits).
        await bpmInput.fill('125')
        await bpmInput.press('Enter')
        await expect(bpmInput).toHaveValue('125')
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) {
                await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 260)))
            }
        }
        expect(Number(await bpmInput.inputValue())).not.toBe(125)
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('125')

        // 11. Set exact BPM 135, Apply atomically, verify Chart Undo/Redo.
        await bpmInput.fill('135')
        await bpmInput.press('Enter')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)

        const applied = await readChartTempoState(page)
        expect(applied.offset).toBeCloseTo(-0.111, 3)
        expect(applied.bpms[0]?.bpm).toBe(135)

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
    })

    test('maintains strictly 0 px zero-pop layout across all 4 forms and every state transition', async ({
        page,
    }) => {
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0.1, true)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        // Create a second section so we can transition Section 1 <-> Section 2+.
        const bpmInit = dialog.locator('[data-timing-bpm-input]')
        await bpmInit.fill('120')
        await bpmInit.press('Enter')
        await dialog.evaluate((el) => (el as HTMLElement).focus())
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        const viewports = [
            { width: 1280, height: 800, form: 'two' },
            { width: 1024, height: 540, form: 'two' },
            { width: 844, height: 390, form: 'land' },
            { width: 390, height: 844, form: 'one' },
            { width: 360, height: 640, form: 'one' },
            { width: 667, height: 331, form: 'land' },
            { width: 390, height: 420, form: 'short' },
        ] as const

        for (const vp of viewports) {
            await page.setViewportSize({ width: vp.width, height: vp.height })
            await expect
                .poll(async () => {
                    const b = await dialog.boundingBox()
                    return b ? b.width <= vp.width && b.height <= vp.height : false
                })
                .toBe(true)
            await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
                'data-timing-form',
                vp.form,
            )
            await page.evaluate(
                () =>
                    new Promise<void>((r) =>
                        requestAnimationFrame(() => requestAnimationFrame(() => r())),
                    ),
            )

            const baseline = await snapshotBoxes(page)

            // Transition 1: Switch Section 2 <-> Section 1.
            await page.keyboard.press('ArrowUp')
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} sec1`).toEqual(baseline)
            await page.keyboard.press('ArrowDown')
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} sec2`).toEqual(baseline)

            // Transition 2: Toggle Play/Pause, Speed, Clicks, Loop, Snap, and Tap status.
            await dialog.locator('[data-timing-play]').click()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} play`).toEqual(baseline)
            await dialog.locator('[data-timing-play]').click()

            const speedCycle = dialog.locator('[data-timing-speed-cycle]')
            if ((await speedCycle.count()) > 0) {
                await speedCycle.click()
                expect(await snapshotBoxes(page), `${vp.width}x${vp.height} speedCycle`).toEqual(
                    baseline,
                )
                await speedCycle.click()
                await speedCycle.click()
            } else {
                await dialog.locator('[data-timing-speed="0.75"]').click({ force: true })
                expect(await snapshotBoxes(page), `${vp.width}x${vp.height} speed075`).toEqual(
                    baseline,
                )
                await dialog.locator('[data-timing-speed="1"]').click({ force: true })
            }

            await dialog.locator('[data-timing-clicks]').click()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} clicks`).toEqual(baseline)
            await dialog.locator('[data-timing-clicks]').click()

            await dialog.locator('[data-timing-loop]').click()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} loop`).toEqual(baseline)
            await dialog.locator('[data-timing-loop]').click()

            await dialog.locator('[data-timing-snap]').click()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} snap`).toEqual(baseline)
            await dialog.locator('[data-timing-snap]').click()

            // Tap status line transition -> 0 px shift!
            await page.keyboard.press('t')
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} tap`).toEqual(baseline)
            await page.keyboard.press('Escape')

            // Transition 3: Trigger invalid field error (renders in permanently mounted status line!).
            const bpm = dialog.locator('[data-timing-bpm-input]')
            await bpm.fill('99999')
            await bpm.press('Enter')
            await expect(dialog.locator('[data-timing-error]')).toBeVisible()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} fieldError`).toEqual(
                baseline,
            )
            await bpm.press('Escape')
            await dialog.evaluate((el) => (el as HTMLElement).focus())

            // Transition 4: Open & close `⋯` menu & `Clicks ⌄` mixer (teleported top-layer -> 0 px shift!).
            await dialog.locator('[data-timing-more]').click()
            await expect(dialog.getByRole('menu', { name: 'More Actions' })).toBeVisible()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} moreMenu`).toEqual(baseline)
            await page.keyboard.press('Escape')

            await dialog.locator('[data-timing-volume-trigger]').click()
            await expect(dialog.locator('[data-timing-volume-popup]')).toBeVisible()
            expect(await snapshotBoxes(page), `${vp.width}x${vp.height} volumePopup`).toEqual(
                baseline,
            )
            await page.keyboard.press('Escape')
        }
    })

    test('renders cleanly across all 7 locales at 360, 390, 844, and 1024 px with zero horizontal overflow', async ({
        page,
    }) => {
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0.1, true)
        await openTimingEditor(page)

        const dialog = page.locator('dialog[open]').last()
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        const locales = ['en', 'fr', 'ja', 'ko', 'tr', 'zhs', 'zht'] as const
        const sizes = [
            { width: 360, height: 640 },
            { width: 390, height: 844 },
            { width: 844, height: 390 },
            { width: 1024, height: 540 },
        ] as const

        for (const locale of locales) {
            await page.evaluate(async (loc) => {
                const { settings } =
                    await window.editorTest.appImport<typeof import('../../src/settings')>(
                        '/src/settings.ts',
                    )
                settings.locale = loc
                await window.editorTest.nextTick()
            }, locale)

            for (const sz of sizes) {
                await page.setViewportSize(sz)
                await page.evaluate(() => window.editorTest.nextTick())
                const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
                expect(
                    overflow,
                    `${locale} overflow at ${sz.width}x${sz.height}`,
                ).toBeLessThanOrEqual(1)
            }
        }
    })
})
