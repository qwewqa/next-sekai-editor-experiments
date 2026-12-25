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

        // 3. `Clicks ⌄` volume mixer popup renders unclipped over the spectrogram, updates both
        //    BGM and click settings live, closes on Tab past the last slider, and dismisses on outside click.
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
        await dialog.locator('[data-timing-click-volume]').fill('35')
        await dialog.locator('[data-timing-click-volume]').dispatchEvent('input')
        await expect(dialog.locator('[data-timing-click-vol-readout]')).toHaveText('35')
        const volumeSettings = await page.evaluate(async () => {
            const { settings } =
                await window.editorTest.appImport<typeof import('../../src/settings')>(
                    '/src/settings.ts',
                )
            return { bgm: settings.timingBgmVolume, click: settings.timingClickVolume }
        })
        expect(volumeSettings).toEqual({ bgm: 55, click: 35 })

        // Tab past the last slider closes PopupPanel so focus cannot escape behind it.
        await dialog.locator('[data-timing-click-volume]').focus()
        await page.keyboard.press('Tab')
        await expect(volPopup).toHaveCount(0)

        // Outside click dismisses PopupPanel cleanly.
        await dialog.locator('[data-timing-volume-trigger]').click()
        await expect(volPopup).toBeVisible()
        const timelineBox = (await dialog.locator('[data-timing-timeline]').boundingBox())!
        await page.mouse.click(
            timelineBox.x + timelineBox.width * 0.85,
            timelineBox.y + timelineBox.height * 0.75,
        )
        await expect(volPopup).toHaveCount(0)

        // 4. `Snap ⌄` menu renders cleanly, applies `1/4 Beat` division, and keeps shortcuts working!
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toBeVisible()
        await dialog.getByRole('menuitemradio', { name: '1/4 Beat' }).click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toHaveCount(0)

        // Shortcuts stay active immediately after closing menu; zoom in so 1/4-beat lines are
        // visible (>= 16 px), seek to 0.4 s (0.8 beats at 120 BPM), and add a section -> lands
        // on 1/4 beat (0.75 -> displayed beat 1.75).
        const readoutAfterMenu = await readout.textContent()
        await page.keyboard.press('=')
        await page.keyboard.press('=')
        await page.keyboard.press('ArrowRight')
        await expect(readout).not.toHaveText(readoutAfterMenu ?? '')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(dialog.locator('[data-timing-beat-input]')).toHaveValue('1.75')
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

        // Confirm `1/4 Beat` remains checked when reopening `Snap ⌄`.
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menuitemradio', { name: '1/4 Beat' })).toHaveAttribute(
            'aria-checked',
            'true',
        )
        await page.keyboard.press('Escape')
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toHaveCount(0)

        // 4b. Speed radiogroup supports native keyboard Arrow navigation without seeking or switching sections.
        const speed1 = dialog.locator('[data-timing-speed="1"]')
        const speed075 = dialog.locator('[data-timing-speed="0.75"]')
        const readoutBeforeSpeed = await readout.textContent()
        await speed1.focus()
        await page.keyboard.press('ArrowLeft')
        await expect(speed075).toBeChecked()
        await expect(readout).toHaveText(readoutBeforeSpeed ?? '')
        await page.keyboard.press('ArrowRight')
        await expect(speed1).toBeChecked()

        // 4c. Compact layout `Sections` popup opens with Lock Later toggle and closes when selecting a row.
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
            'data-timing-form',
            'one',
        )
        await dialog.locator('[data-timing-sections-toggle]').click()
        await expect(dialog.locator('[data-timing-lock-later-popup]')).toBeVisible()
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await expect(dialog.locator('[data-timing-lock-later-popup]')).toHaveCount(0)
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
            'data-timing-form',
            'two',
        )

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
        const discardDialog = page.getByRole('dialog', { name: 'Discard Timing Changes?' })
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

        // 5d. Two-finger pinch-zoom on the canvas zooms px/s without triggering 1-finger edits.
        const pxBeforePinch = Number(await timeline.getAttribute('data-timing-px-per-s'))
        const bpmBeforePinch = await bpmInput.inputValue()
        const pinchBox = (await timeline.boundingBox())!
        await timeline.evaluate(
            (el, box) => {
                const fire = (type: string, id: number, x: number, y: number) =>
                    el.dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId: id,
                            pointerType: 'touch',
                            isPrimary: id === 51,
                            button: 0,
                            buttons: type === 'pointerup' ? 0 : 1,
                            clientX: x,
                            clientY: y,
                        }),
                    )
                const cy = box.y + box.height * 0.65
                const cx = box.x + box.width * 0.5
                fire('pointerdown', 51, cx - 30, cy)
                fire('pointerdown', 52, cx + 30, cy)
                fire('pointermove', 51, cx - 90, cy)
                fire('pointermove', 52, cx + 90, cy)
                fire('pointerup', 52, cx + 90, cy)
                fire('pointerup', 51, cx - 90, cy)
            },
            { x: pinchBox.x, y: pinchBox.y, width: pinchBox.width, height: pinchBox.height },
        )
        const pxAfterPinch = Number(await timeline.getAttribute('data-timing-px-per-s'))
        expect(pxAfterPinch).toBeGreaterThan(pxBeforePinch * 1.5)
        await expect(bpmInput).toHaveValue(bpmBeforePinch)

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

        // 9. Right-click canvas near a transient opens top-layer context menu snapped to sound
        //    and executes a context action (`Add`) cleanly.
        await dialog.locator('[data-timing-snap]').click()
        const ctxPt = await timeToCanvasX(2.015)
        await page.mouse.click(ctxPt.x, ctxPt.y + 120, { button: 'right' })
        const ctxMenu = dialog.getByRole('menu', { name: 'Timing Editor' })
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('Sound')
        await ctxMenu.getByRole('menuitem', { name: 'Add' }).click()
        await expect(ctxMenu).toHaveCount(0)
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)
        await dialog.locator('[data-timing-snap]').click()

        // 10. Set exact BPM 135, Apply atomically, verify Chart Undo/Redo.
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

    test('barline click seeks & splits cleanly across mouse, touch, Snap OFF, zoomed-out, dblclick, context menu, and Delete guard', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(20, 120), 0)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        const beatInput = dialog.locator('[data-timing-beat-input]')
        await expect(timeline).toBeVisible()

        await bpmInput.fill('120')
        await bpmInput.press('Enter')

        const timeToCanvasPt = async (timeS: number) => {
            const box = (await timeline.boundingBox())!
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return {
                x: box.x + (timeS - startS) * pxPerS,
                y: box.y,
                height: box.height,
            }
        }

        // 1. Clicking Bar 2 (t = 2.0 s, beat 4 -> displayed Beat 5) moves playhead to Bar 2 & selects it;
        //    pressing `A` immediately splits on exact Beat 5 (with Snap ON).
        const bar2Pt = await timeToCanvasPt(2.0)
        await page.mouse.click(bar2Pt.x, bar2Pt.y + bar2Pt.height * 0.6)
        await expect(readout).toContainText('00:02.00')
        await expect(readout).toContainText('Bar 2')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

        // 2. With Snap OFF: clicking Bar 2 (slightly off-center inside 6 px hit radius) still seeks
        //    to exact Bar 2 and `Add` splits on exact Beat 5 (no fractional drift).
        await dialog.locator('[data-timing-snap]').click()
        const bar2PtSnapOff = await timeToCanvasPt(2.0)
        await page.mouse.click(bar2PtSnapOff.x + 3, bar2PtSnapOff.y + bar2PtSnapOff.height * 0.6)
        await expect(readout).toContainText('00:02.00')
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()

        // 3. Double-clicking Bar 2 with Snap OFF splits at exact Beat 5 (not raw pointer offset).
        const bar2DblPt = await timeToCanvasPt(2.0)
        await page.mouse.dblclick(bar2DblPt.x + 3, bar2DblPt.y + bar2DblPt.height * 0.6)
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()

        // 4. Right-clicking Bar 2 with Snap OFF opens menu anchored at exact 00:02.000,
        //    disables `Start Bar`, and `Add` splits at exact Beat 5.
        const bar2CtxPt = await timeToCanvasPt(2.0)
        await page.mouse.click(bar2CtxPt.x + 3, bar2CtxPt.y + bar2CtxPt.height * 0.6, {
            button: 'right',
        })
        const ctxMenu = dialog.getByRole('menu', { name: 'Timing Editor' })
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('00:02.000')
        await expect(ctxMenu.getByRole('menuitem', { name: 'Start Bar' })).toBeDisabled()
        await ctxMenu.getByRole('menuitem', { name: 'Add' }).click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')

        // 4b. With Snap OFF and Bar 2 shifted 20 ms off the 2.000 s click onset (at 1.980 s),
        //     barline context menu `Set Offset` sets the exact barline time (1980 ms), not 2000 ms.
        await dialog.locator('[data-timing-undo]').click()
        const offsetInput = dialog.locator('[data-timing-time-input]')
        await offsetInput.fill('-20')
        await offsetInput.press('Enter')
        const shiftedBar2Pt = await timeToCanvasPt(1.98)
        await page.mouse.click(shiftedBar2Pt.x, shiftedBar2Pt.y + shiftedBar2Pt.height * 0.6, {
            button: 'right',
        })
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('00:01.980')
        await expect(ctxMenu.getByRole('menuitem', { name: 'Align Bar' })).toBeEnabled()
        await ctxMenu.getByRole('menuitem', { name: 'Set Offset' }).click()
        await expect(ctxMenu).toHaveCount(0)
        await expect(offsetInput).toHaveValue('1980')
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-undo]').click()
        await expect(offsetInput).toHaveValue('0')

        // 5. Clicking Bar 2 -> dragging barline while paused keeps playhead tracking the stretched
        //    barline so immediately pressing `A` splits on exact Beat 5 at the new BPM.
        const bar2DragPt = await timeToCanvasPt(2.0)
        await page.mouse.click(bar2DragPt.x, bar2DragPt.y + bar2DragPt.height * 0.6)
        await expect(readout).toContainText('00:02.00')
        await page.mouse.move(bar2DragPt.x, bar2DragPt.y + bar2DragPt.height * 0.6)
        await page.mouse.down()
        await page.mouse.move(bar2DragPt.x + 40, bar2DragPt.y + bar2DragPt.height * 0.6, {
            steps: 6,
        })
        await page.mouse.up()
        await expect(readout).not.toContainText('00:02.00')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // 6. Clicking Section 2's ruler pill selects WITHOUT seeking (preserves lead-in playhead),
        //    while selecting a barline in Section 2 and pressing `Delete` does NOT delete Section 2!
        const bar2ForSec2 = await timeToCanvasPt(2.0)
        await page.mouse.click(bar2ForSec2.x, bar2ForSec2.y + bar2ForSec2.height * 0.6)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // Move playhead to t = 1.0 s (lead-in), then click Section 2's ruler pill -> playhead stays at 1.0 s!
        const leadInPt = await timeToCanvasPt(1.0)
        await page.mouse.click(leadInPt.x, leadInPt.y + 20)
        await expect(readout).toContainText('00:01.00')
        const sec2PillPt = await timeToCanvasPt(2.0)
        await page.mouse.click(sec2PillPt.x + 24, sec2PillPt.y + 38)
        await expect(readout).toContainText('00:01.00')
        await expect(beatInput).toHaveValue('5')

        // Click Bar 2 of Section 2 (t = 4.0 s, beat 8), then press Delete -> Section 2 must survive!
        const sec2Bar2Pt = await timeToCanvasPt(4.0)
        await page.mouse.click(sec2Bar2Pt.x, sec2Bar2Pt.y + sec2Bar2Pt.height * 0.6)
        await expect(readout).toContainText('00:04.00')
        await page.keyboard.press('Delete')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // 7. Re-enable Snap, select Bar 2 of Section 2, zoom way out so barGapPx < 24 px, then:
        //    (a) swipe directly over the barline grip -> pans safely without changing BPM;
        //    (b) press `A` while playhead is still on exact Bar 2 of Section 2 -> splits on Beat 9!
        await dialog.locator('[data-timing-snap]').click()
        await bpmInput.fill('600') // 0.4 s/bar -> at whole-song zoom (~40 px/s), barGapPx ≈ 16 px < 24 px
        await bpmInput.press('Enter')
        // Jump to Section 2 (2.0 s) before zooming in so Bar 2 of Section 2 (beat 8, t = 2.4 s)
        // stays centered on screen, select it, then zoom all the way out so barGapPx < 24 px.
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        for (let i = 0; i < 4; i++) await page.keyboard.press('=')
        const sec2FastBarPt = await timeToCanvasPt(2.4)
        await page.mouse.click(sec2FastBarPt.x, sec2FastBarPt.y + sec2FastBarPt.height * 0.6)
        await expect(readout).toContainText('00:02.400')

        await page.keyboard.press('0')
        for (let i = 0; i < 6; i++) await page.keyboard.press('-')
        const pxZoomedOut = Number(await timeline.getAttribute('data-timing-px-per-s'))
        expect(pxZoomedOut * 0.4).toBeLessThan(24)
        const zoomedOutBarPt = await timeToCanvasPt(2.4)
        const gripY = zoomedOutBarPt.y + 86
        await page.mouse.move(zoomedOutBarPt.x, gripY)
        await page.mouse.down()
        await page.mouse.move(zoomedOutBarPt.x + 40, gripY, { steps: 6 })
        await page.mouse.up()
        await expect(bpmInput).toHaveValue('600')

        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)
        await expect(beatInput).toHaveValue('9')

        // 8. Touch tap on barline selects + seeks cleanly, and touch tap midway between bars
        //    at tight spacing (24..44 px/bar) seeks freely to the midpoint.
        await dialog.locator('[data-timing-undo]').click() // remove Section 3
        await dialog.locator('[data-timing-undo]').click() // undo BPM 600 -> 120
        await dialog.locator('[data-timing-undo]').click() // remove Section 2
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)
        await bpmInput.fill('300') // 0.8 s/bar -> at whole-song zoom (~40 px/s), barGapPx ≈ 32 px
        await bpmInput.press('Enter')
        await page.keyboard.press('0')
        for (let i = 0; i < 4; i++) await page.keyboard.press('-')
        const pxTight = Number(await timeline.getAttribute('data-timing-px-per-s'))
        const barGapTight = pxTight * 0.8
        expect(barGapTight).toBeGreaterThanOrEqual(24)
        expect(barGapTight).toBeLessThanOrEqual(44)

        const touchMidPt = await timeToCanvasPt(1.2) // midpoint between Bar 2 (0.8 s) and Bar 3 (1.6 s)
        await timeline.evaluate(
            (el, pt) => {
                const fire = (type: string, x: number, y: number) =>
                    el.dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId: 77,
                            pointerType: 'touch',
                            isPrimary: true,
                            button: 0,
                            buttons: type === 'pointerup' ? 0 : 1,
                            clientX: x,
                            clientY: y,
                        }),
                    )
                fire('pointerdown', pt.x, pt.y)
                fire('pointerup', pt.x, pt.y)
            },
            { x: touchMidPt.x, y: touchMidPt.y + touchMidPt.height * 0.6 },
        )
        await expect(readout).toContainText('00:01.2')

        const touchBarPt = await timeToCanvasPt(1.6)
        await timeline.evaluate(
            (el, pt) => {
                const fire = (type: string, x: number, y: number) =>
                    el.dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId: 78,
                            pointerType: 'touch',
                            isPrimary: true,
                            button: 0,
                            buttons: type === 'pointerup' ? 0 : 1,
                            clientX: x,
                            clientY: y,
                        }),
                    )
                fire('pointerdown', pt.x, pt.y)
                fire('pointerup', pt.x, pt.y)
            },
            { x: touchBarPt.x, y: touchBarPt.y + touchBarPt.height * 0.6 },
        )
        await expect(readout).toContainText('00:01.600')
    })

    test('Tap Tempo uses deterministic clock, restores cleanly on Escape without redo leak, and collapses no-ops', async ({
        page,
    }) => {
        await page.clock.install()
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(8, 120), 0)
        // Seed a cached timing model so Fit… runs synchronously without network/WASM.
        await page.evaluate(async () => {
            const { liveState } =
                await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                    '/src/history/stack.ts',
                )
            const { setCachedTimingModel } = await window.editorTest.appImport<
                typeof import('../../src/editor/timing/core/modelCache')
            >('/src/editor/timing/core/modelCache.ts')
            const buffer = liveState.value.bgm.buffer
            if (!buffer) return
            const beatTimes = Float64Array.from({ length: 16 }, (_, i) => i * 0.5)
            const barTimes = Float64Array.from({ length: 4 }, (_, i) => i * 2)
            setCachedTimingModel(buffer, {
                result: {
                    schema: 'reader-v2/1',
                    reader: {
                        name: 'reader_v2',
                        version: '1',
                        code_sha256: 'test',
                        model: 'test',
                        calibration_sha256: 'test',
                        mode: 'full',
                    },
                    refused: false,
                    reason: null,
                    fallback: null,
                    confidence: 0.95,
                    tempo_alternatives: [],
                    sections: [
                        {
                            start_s: 0,
                            end_s: 8,
                            bpm: 120,
                            beats_per_bar: '4',
                            bar_starts_s: [0, 2, 4, 6],
                            join_from_previous: null,
                            join_to_next: null,
                            bar_alt: null,
                            bar_margin: 1,
                            change_kind: null,
                            pickup_beats: 0,
                            first_bar_s: 0,
                            confidence: 0.95,
                            bar_confidence: 0.95,
                            bar_phase_candidates: [],
                            tempo_alternatives: [],
                        },
                    ],
                    beats: [...beatTimes],
                    downbeats: [...barTimes],
                    warnings: [],
                    change_candidates: [],
                    weak_regions: [],
                },
                backend: 'wasm',
                elapsedMs: 10,
                beat: new Float32Array(400),
                bar: new Float32Array(400),
                tempo: new Float32Array(100 * 24),
                frames: 400,
                tempoFrames: 100,
                beatPeakTimes: beatTimes,
                beatPeakProbs: Float64Array.from(beatTimes, () => 0.9),
                barPeakTimes: barTimes,
                barPeakProbs: Float64Array.from(barTimes, () => 0.9),
            })
        })
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        const tapBtn = dialog.locator('[data-timing-tap]')
        await bpmInput.fill('120')
        await bpmInput.press('Enter')

        await page.clock.pauseAt(Date.now() + 60_000)

        // 4 taps at exact 400 ms intervals -> 150 BPM; Escape restores 120 and leaves Redo disabled.
        for (let i = 0; i < 4; i++) {
            await tapBtn.click()
            if (i < 3) await page.clock.runFor(400)
        }
        await expect(dialog.locator('[data-timing-tap-status]')).toContainText('4 taps')
        await expect(bpmInput).toHaveValue('150')
        await page.keyboard.press('Escape')
        await expect(bpmInput).toHaveValue('120')
        await expect(dialog.locator('[data-timing-redo]')).toBeDisabled()

        // Tap 3 times at 400 ms -> 150 BPM, then edit back to 120 via field -> must stay 120.
        await page.clock.runFor(3_000)
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) await page.clock.runFor(400)
        }
        await expect(bpmInput).toHaveValue('150')
        await bpmInput.fill('120')
        await bpmInput.press('Enter')
        await expect(bpmInput).toHaveValue('120')

        // Enter in BPM field keeps focus inside dialog so ArrowRight works immediately.
        const readoutAfterEnter = await dialog.locator('[data-timing-readout]').textContent()
        await page.keyboard.press('ArrowRight')
        await expect(dialog.locator('[data-timing-readout]')).not.toHaveText(
            readoutAfterEnter ?? '',
        )

        // Set BPM 125 -> Tap 3 times at 400 ms (150 BPM) -> Undo ONCE returns to 125.
        await bpmInput.fill('125')
        await bpmInput.press('Enter')
        await expect(bpmInput).toHaveValue('125')
        await page.clock.runFor(3_000)
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) await page.clock.runFor(400)
        }
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('125')

        // Tap -> Nudge (+10 ms) closes the tap session before committing nudge so subsequent
        // Tap / Arrow-step / Escape never drop or overwrite the nudge.
        const timeInput = dialog.locator('[data-timing-time-input]')
        await page.clock.runFor(3_000)
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) await page.clock.runFor(400)
        }
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-nudge="10"]').click()
        await expect(timeInput).toHaveValue('10')
        await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)

        // Tap 3 times at 500 ms (120 BPM) then ArrowUp step (121 BPM) -> tap closes cleanly,
        // offset remains 10, and Undo returns to 120 (keeping both nudge and tap intact).
        await page.clock.runFor(3_000)
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) await page.clock.runFor(500)
        }
        await expect(bpmInput).toHaveValue('120')
        await bpmInput.focus()
        await bpmInput.press('ArrowUp')
        await expect(bpmInput).toHaveValue('121')
        await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)
        await expect(timeInput).toHaveValue('10')
        await bpmInput.press('Escape')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')
        await expect(timeInput).toHaveValue('10')

        // Cached Fit preview settles an active tap session via commit (not cancel), so dismissing
        // Fit preview preserves the tapped BPM instead of dropping it.
        await page.clock.runFor(3_000)
        for (let i = 0; i < 3; i++) {
            await tapBtn.click()
            if (i < 2) await page.clock.runFor(400)
        }
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog.locator('[data-timing-fit-summary]')).toHaveCount(0)
        await expect(bpmInput).toHaveValue('150')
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
                await dialog.locator('[data-timing-speed="0.75"]').click()
                expect(await snapshotBoxes(page), `${vp.width}x${vp.height} speed075`).toEqual(
                    baseline,
                )
                await dialog.locator('[data-timing-speed="1"]').click()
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
            { width: 360, height: 640, form: 'one' },
            { width: 390, height: 844, form: 'one' },
            { width: 844, height: 390, form: 'land' },
            { width: 1024, height: 540, form: 'two' },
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
                await page.setViewportSize({ width: sz.width, height: sz.height })
                await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
                    'data-timing-form',
                    sz.form,
                )
                await page.evaluate(() => window.editorTest.nextTick())
                const overflow = await dialog.evaluate((el) => {
                    const outer = el.scrollWidth - el.clientWidth
                    const cells: Record<string, number> = {}
                    for (const cell of el.querySelectorAll<HTMLElement>(
                        '.timing-area-transport, .timing-area-stepper, .timing-area-fields, .timing-area-nudges, .timing-area-actions',
                    )) {
                        const diff = cell.scrollWidth - cell.clientWidth
                        if (diff > 1) cells[cell.className.split(' ')[0] ?? 'cell'] = diff
                    }
                    return { outer, cells }
                })
                expect(
                    overflow.outer,
                    `${locale} outer overflow at ${sz.width}x${sz.height}`,
                ).toBeLessThanOrEqual(1)
                expect(
                    overflow.cells,
                    `${locale} inner cell overflow at ${sz.width}x${sz.height}`,
                ).toEqual({})
            }
        }
    })

    test('preserves Space/Arrow/Loop behavior and WCAG keyboard focus across section rows, canvas clicks, radios, popups, inputs, close×, and disabled buttons', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(10, 120), 0)

        // 1. Open via keyboard (no preceding pointerdown) -> initial focus lands on root,
        //    NOT the 0.5× speed radio, so Space immediately plays at 1×!
        await page.keyboard.press('Shift')
        await openTimingEditor(page)
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const root = dialog.locator('[data-timing-root]')
        const timeline = dialog.locator('[data-timing-timeline]')
        const playBtn = dialog.locator('[data-timing-play]')
        const readout = dialog.locator('[data-timing-readout]')
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await expect(timeline).toBeVisible()
        await expect(root).toBeFocused()

        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await expect(dialog.locator('[data-timing-speed="1"]')).toBeChecked()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        const timeToCanvasPt = async (timeS: number) => {
            const box = (await timeline.boundingBox())!
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return {
                x: box.x + (timeS - startS) * pxPerS,
                y: box.y,
                height: box.height,
            }
        }

        const readPlayheadS = async () => {
            const text = (await readout.textContent()) ?? ''
            const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text)
            expect(match, `readout "${text}" should contain mm:ss`).not.toBeNull()
            return Number(match![1]) * 60 + Number(match![2])
        }

        // Seed 120 BPM and create Section 2 at Bar 3 (t = 4.0 s, displayed Beat 9).
        await bpmInput.fill('120')
        await bpmInput.press('Enter')
        const bar3Pt = await timeToCanvasPt(4.0)
        await page.mouse.click(bar3Pt.x, bar3Pt.y + bar3Pt.height * 0.6)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // 2. Reported bug: click Section 2 row on the right -> click canvas at t = 5.5 s ->
        //    Space starts playback from ~5.5 s (NOT restarting at Section 2 start 4.0 s!),
        //    and Space again pauses near >= 5.4 s.
        const row0Btn = dialog.locator('[data-timing-section-row="0"] button').first()
        const row1Btn = dialog.locator('[data-timing-section-row="1"] button').first()
        await row1Btn.click()
        await expect(root).toBeFocused()
        expect(await readPlayheadS()).toBeCloseTo(4.0, 1)

        const midPt = await timeToCanvasPt(5.5)
        await page.mouse.click(midPt.x, midPt.y + midPt.height * 0.65)
        await expect(root).toBeFocused()
        expect(await readPlayheadS()).toBeCloseTo(5.5, 1)

        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        expect(await readPlayheadS()).toBeGreaterThanOrEqual(5.4)

        // While playing: click Section 2 row -> click canvas at t = 6.5 s -> Space pauses near >= 6.4 s.
        await row1Btn.click()
        const midPt2 = await timeToCanvasPt(6.5)
        await page.mouse.click(midPt2.x, midPt2.y + midPt2.height * 0.65)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')
        expect(await readPlayheadS()).toBeGreaterThanOrEqual(6.3)

        // 3. Speed radio click returns focus to root: Space plays, ArrowRight seeks (doesn't change speed).
        await dialog.locator('[data-timing-speed="0.75"]').click()
        await expect(dialog.locator('[data-timing-speed="0.75"]')).toBeChecked()
        await expect(root).toBeFocused()
        const beforeSpeedArrow = await readPlayheadS()
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS()).toBeGreaterThan(beforeSpeedArrow + 0.05)
        await expect(dialog.locator('[data-timing-speed="0.75"]')).toBeChecked()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')
        await dialog.locator('[data-timing-speed="1"]').click()

        // 4. Popup dismissed on canvas AND popup closed by its own trigger keep shortcuts on root
        //    (Space plays instead of reopening the popup or dying on document.body).
        await dialog.locator('[data-timing-more]').click()
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toBeVisible()
        const canvasDismissPt = await timeToCanvasPt(5.0)
        await page.mouse.click(canvasDismissPt.x, canvasDismissPt.y + canvasDismissPt.height * 0.65)
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toHaveCount(0)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        // Open `Clicks ⌄` and close by clicking its OWN trigger -> focus returns to root, Space plays.
        await dialog.locator('[data-timing-volume-trigger]').click()
        await expect(dialog.locator('[data-timing-volume-popup]')).toBeVisible()
        await dialog.locator('[data-timing-volume-trigger]').click()
        await expect(dialog.locator('[data-timing-volume-popup]')).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        // Open `Snap ⌄` and close by clicking its OWN trigger -> focus returns to root, Space plays.
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toBeVisible()
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        // 5. Focused BPM input + canvas click commits & blurs so ArrowUp switches section (not BPM)
        //    and Space plays (not typing a space into BPM). Same when clicking Play button.
        await row1Btn.click()
        await bpmInput.click()
        await bpmInput.fill('130')
        const blurCanvasPt = await timeToCanvasPt(5.5)
        await page.mouse.click(blurCanvasPt.x, blurCanvasPt.y + blurCanvasPt.height * 0.65)
        await expect(root).toBeFocused()
        await expect(bpmInput).toHaveValue('130')
        await page.keyboard.press('ArrowUp')
        await expect(dialog.locator('[data-timing-section-row="0"]')).toHaveAttribute(
            'data-selected',
            'true',
        )
        await expect(bpmInput).toHaveValue('120')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        await bpmInput.click()
        await bpmInput.fill('125')
        await playBtn.click()
        await expect(root).toBeFocused()
        await expect(bpmInput).toHaveValue('125')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')
        await expect(bpmInput).toHaveValue('125')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('130')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // 6. Close `×` -> Cancel Discard returns focus to root (NOT `×`), so Space plays cleanly.
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        const discardDialog = page.getByRole('dialog', { name: 'Discard Timing Changes?' })
        await expect(discardDialog).toBeVisible()
        await confirmWhenReady(
            discardDialog.getByRole('button', { name: 'Cancel', exact: true }),
            discardDialog,
        )
        await expect(discardDialog).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await expect(discardDialog).toHaveCount(0)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        // 7. Arming Loop (`L`) while playhead is in Section 2 (with Section 1 selected)
        //    loops around the playhead in Section 2 instead of jumping back to Section 1!
        await row0Btn.click()
        await expect(dialog.locator('[data-timing-section-row="0"]')).toHaveAttribute(
            'data-selected',
            'true',
        )
        const sec2PlayPt = await timeToCanvasPt(5.5)
        await page.mouse.click(sec2PlayPt.x, sec2PlayPt.y + sec2PlayPt.height * 0.65)
        expect(await readPlayheadS()).toBeCloseTo(5.5, 1)
        await page.keyboard.press('l')
        await expect(dialog.locator('[data-timing-loop]')).toHaveAttribute('aria-pressed', 'true')
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        expect(await readPlayheadS()).toBeGreaterThanOrEqual(4.0)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')
        await page.keyboard.press('l')
        await expect(dialog.locator('[data-timing-loop]')).toHaveAttribute('aria-pressed', 'false')

        // 8. Keyboard WCAG: focus row 0 -> ArrowDown moves selection AND focus to row 1;
        //    ArrowDown at last section does NOT snap playhead back to section start;
        //    Space on focused row activates the row (not playback);
        //    ArrowRight on a focused button still seeks;
        //    Keyboard-opened popup returns focus to its trigger on Escape.
        await row0Btn.focus()
        await page.keyboard.press('ArrowDown')
        await expect(dialog.locator('[data-timing-section-row="1"]')).toHaveAttribute(
            'data-selected',
            'true',
        )
        await expect(row1Btn).toBeFocused()

        const sec2AwayPt = await timeToCanvasPt(5.5)
        await page.mouse.click(sec2AwayPt.x, sec2AwayPt.y + sec2AwayPt.height * 0.65)
        await row1Btn.focus()
        await page.keyboard.press('ArrowDown')
        expect(await readPlayheadS()).toBeCloseTo(5.5, 1)

        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')
        expect(await readPlayheadS()).toBeCloseTo(4.0, 1)

        await playBtn.focus()
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS()).toBeGreaterThan(4.05)

        const moreBtn = dialog.locator('[data-timing-more]')
        await moreBtn.focus()
        await page.keyboard.press('Enter')
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toHaveCount(0)
        await expect(moreBtn).toBeFocused()

        // Keyboard-opened popup dismissed via pointer outside click returns focus to root
        // (not trigger), so Space plays instead of reopening the popup.
        await moreBtn.focus()
        await page.keyboard.press('Enter')
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toBeVisible()
        const outsideDismissPt = await timeToCanvasPt(5.0)
        await page.mouse.click(
            outsideDismissPt.x,
            outsideDismissPt.y + outsideDismissPt.height * 0.65,
        )
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await expect(dialog.getByRole('menu', { name: 'More Actions' })).toHaveCount(0)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        const volTrigger = dialog.locator('[data-timing-volume-trigger]')
        await volTrigger.focus()
        await page.keyboard.press('Enter')
        await expect(dialog.locator('[data-timing-volume-popup]')).toBeVisible()
        await page.mouse.click(
            outsideDismissPt.x,
            outsideDismissPt.y + outsideDismissPt.height * 0.65,
        )
        await expect(dialog.locator('[data-timing-volume-popup]')).toHaveCount(0)
        await expect(root).toBeFocused()
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await expect(dialog.locator('[data-timing-volume-popup]')).toHaveCount(0)
        await page.keyboard.press('Space')
        await expect(playBtn).toHaveAttribute('aria-label', 'Play')

        // 8b. Invalid inspector text retains focus on canvas or button clicks instead of
        //     stranding invalid text while moving focus to root.
        await bpmInput.click()
        await bpmInput.fill('99999')
        const invalidCanvasPt = await timeToCanvasPt(5.0)
        await page.mouse.click(invalidCanvasPt.x, invalidCanvasPt.y + invalidCanvasPt.height * 0.65)
        await expect(bpmInput).toBeFocused()
        await expect(bpmInput).toHaveAttribute('aria-invalid', 'true')
        await expect(dialog.locator('[data-timing-error]')).toBeVisible()
        const secCountBeforeInvalidAdd = await dialog.locator('[data-timing-section-row]').count()
        await dialog.locator('[data-timing-add-section]').click()
        await expect(bpmInput).toBeFocused()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(
            secCountBeforeInvalidAdd,
        )
        await bpmInput.press('Escape')
        await expect(root).toBeFocused()
        await expect(dialog.locator('[data-timing-error]')).toHaveCount(0)

        // 8c. Portrait mobile virtual keyboard shrink holds `one` layout and touch gestures
        //     on the timeline complete cleanly without blurring mid-touch into `short`.
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(root).toHaveAttribute('data-timing-form', 'one')
        await bpmInput.focus()
        await page.setViewportSize({ width: 390, height: 420 })
        await expect(root).toHaveAttribute('data-keyboard', 'true')
        await expect(root).toHaveAttribute('data-timing-form', 'one')
        const touchSeekPt = await timeToCanvasPt(3.0)
        const midGestureState = await timeline.evaluate(
            async (el, pt) => {
                const fire = (type: string, x: number, y: number) =>
                    el.dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            cancelable: true,
                            pointerId: 91,
                            pointerType: 'touch',
                            isPrimary: true,
                            button: 0,
                            buttons: type === 'pointerup' ? 0 : 1,
                            clientX: x,
                            clientY: y,
                        }),
                    )
                fire('pointerdown', pt.x, pt.y)
                await new Promise((r) => setTimeout(r, 20))
                const rootEl = document.querySelector('[data-timing-root]')
                const midForm = rootEl?.getAttribute('data-timing-form')
                const midKeyboard = rootEl?.getAttribute('data-keyboard')
                fire('pointerup', pt.x, pt.y)
                return { midForm, midKeyboard }
            },
            { x: touchSeekPt.x, y: touchSeekPt.y + touchSeekPt.height * 0.6 },
        )
        expect(midGestureState).toEqual({ midForm: 'one', midKeyboard: 'true' })
        expect(await readPlayheadS()).toBeCloseTo(3.0, 1)
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect(root).toHaveAttribute('data-timing-form', 'two')

        // 9. Focus rescue when a focused button disables itself (Undo down to clean state).
        const undoBtn = dialog.locator('[data-timing-undo]')
        while (await undoBtn.isEnabled()) {
            await undoBtn.focus()
            await page.keyboard.press('Enter')
        }
        await expect(undoBtn).toBeDisabled()
        await expect(root).toBeFocused()
        const afterRescueS = await readPlayheadS()
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS()).toBeGreaterThan(afterRescueS + 0.05)
    })

    test('page-turn Follow avoids left-edge jitter, turns past 85%, yields to manual pan, and respects Follow toggle', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(12, 120), 0)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        const defaultVolumes = await page.evaluate(async () => {
            const { settings } =
                await window.editorTest.appImport<typeof import('../../src/settings')>(
                    '/src/settings.ts',
                )
            return { bgm: settings.timingBgmVolume, click: settings.timingClickVolume }
        })
        expect(defaultVolumes).toEqual({ bgm: 40, click: 80 })

        const readViewport = async () => {
            const box = (await timeline.boundingBox())!
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return { box, startS, pxPerS, spanS: box.width / pxPerS }
        }

        const readPlayheadS = async () => {
            const text = (await readout.textContent()) ?? ''
            const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text)
            expect(match, `readout "${text}" should contain mm:ss`).not.toBeNull()
            return Number(match![1]) * 60 + Number(match![2])
        }

        // 1. Follow ON: starting at t = 0 with startS = -0.5 places playhead at 0 <= rel < 0.08.
        //    Playback must NOT jump backward (no left-edge jitter).
        const initialVp = await readViewport()
        const initialRel = (0 - initialVp.startS) / initialVp.spanS
        expect(initialRel).toBeGreaterThanOrEqual(0)
        expect(initialRel).toBeLessThan(0.08)

        await page.keyboard.press('Space')
        await expect.poll(readPlayheadS).toBeGreaterThanOrEqual(0.25)
        expect((await readViewport()).startS).toBeCloseTo(initialVp.startS, 3)
        await page.keyboard.press('Space')

        // 2. Zoom in so span is ~1.5 s, seek to ~75% of the viewport, then play across 85%.
        //    Viewport must page-turn forward once playhead crosses 85%.
        for (let i = 0; i < 8; i++) await page.keyboard.press('=')
        const zoomedVp = await readViewport()
        expect(zoomedVp.spanS).toBeLessThan(2.5)
        await page.mouse.click(
            zoomedVp.box.x + zoomedVp.box.width * 0.75,
            zoomedVp.box.y + zoomedVp.box.height * 0.65,
        )
        const startBeforeTurn = (await readViewport()).startS
        await page.keyboard.press('Space')
        await expect
            .poll(async () => (await readViewport()).startS)
            .toBeGreaterThan(startBeforeTurn + zoomedVp.spanS * 0.3)

        // 3. Manual wheel pan during playback yields immediately so Follow does not fight the user.
        const afterTurnVp = await readViewport()
        await page.mouse.move(
            afterTurnVp.box.x + afterTurnVp.box.width * 0.5,
            afterTurnVp.box.y + afterTurnVp.box.height * 0.5,
        )
        await page.mouse.wheel(-afterTurnVp.box.width * 1.5, 0)
        const pannedStartS = (await readViewport()).startS
        expect(pannedStartS).toBeLessThan(afterTurnVp.startS - afterTurnVp.spanS * 0.5)
        const playheadAfterPan = await readPlayheadS()
        await expect.poll(readPlayheadS).toBeGreaterThanOrEqual(playheadAfterPan + 0.3)
        expect((await readViewport()).startS).toBeCloseTo(pannedStartS, 3)

        // 4. Pause, toggle Follow OFF in More Actions, and verify playback never moves the viewport.
        await page.keyboard.press('Space')
        await dialog.locator('[data-timing-more]').click()
        const moreMenu = dialog.getByRole('menu', { name: 'More Actions' })
        const followItem = moreMenu.getByRole('menuitemradio', { name: 'Follow' })
        await expect(followItem).toHaveAttribute('aria-checked', 'true')
        await followItem.click()
        await expect(moreMenu).toHaveCount(0)

        await dialog.locator('[data-timing-more]').click()
        await expect(moreMenu.getByRole('menuitemradio', { name: 'Follow' })).toHaveAttribute(
            'aria-checked',
            'false',
        )
        await page.keyboard.press('Escape')

        // Playhead is still off-screen right of pannedStartS; starting playback must NOT scroll.
        const offscreenStartS = (await readViewport()).startS
        const playheadBeforeOff = await readPlayheadS()
        expect(playheadBeforeOff).toBeGreaterThan(offscreenStartS + zoomedVp.spanS)
        await page.keyboard.press('Space')
        await expect.poll(readPlayheadS).toBeGreaterThanOrEqual(playheadBeforeOff + 0.3)
        expect((await readViewport()).startS).toBeCloseTo(offscreenStartS, 3)

        // 5. Toggling Follow back ON while playing & off-screen immediately frames the playhead.
        await dialog.locator('[data-timing-more]').click()
        await moreMenu.getByRole('menuitemradio', { name: 'Follow' }).click()
        await expect
            .poll(async () => {
                const vp = await readViewport()
                const t = await readPlayheadS()
                const rel = (t - vp.startS) / vp.spanS
                return rel >= 0 && rel <= 0.85
            })
            .toBe(true)

        await page.keyboard.press('Space')
    })

    test('Follow stays stable for Loop + Zoom to Section, Show Whole Song near end, and Ctrl+wheel zoom', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(12, 120), 0)
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        const readViewport = async () => {
            const box = (await timeline.boundingBox())!
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return { box, startS, pxPerS, spanS: box.width / pxPerS }
        }

        const readPlayheadS = async () => {
            const text = (await readout.textContent()) ?? ''
            const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text)
            expect(match, `readout "${text}" should contain mm:ss`).not.toBeNull()
            return Number(match![1]) * 60 + Number(match![2])
        }

        const clickMoreItem = async (name: string) => {
            await dialog.locator('[data-timing-more]').click()
            const moreMenu = dialog.getByRole('menu', { name: 'More Actions' })
            await moreMenu.getByRole('menuitem', { name, exact: true }).click()
            await expect(moreMenu).toHaveCount(0)
        }

        // 1. Add a second section at 4.0 s so Section 1 is [0, 4] s, then Loop Section + Zoom to Section.
        const initVp = await readViewport()
        const xAt4s = initVp.box.x + (4.0 - initVp.startS) * initVp.pxPerS
        await page.mouse.click(xAt4s, initVp.box.y + initVp.box.height * 0.65)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await dialog.locator('[data-timing-section-row]').first().click()

        await clickMoreItem('Loop Section')
        await clickMoreItem('Zoom to Section')
        const loopVp = await readViewport()
        expect(loopVp.spanS).toBeLessThan(5.0)

        // Start playback near 78% of the loop (~3.2 s), cross 85% (> 3.55 s), and wrap past 0.
        // Viewport must stay locked on the loop without jumping on 85% or wrap.
        const xAt3_2s = loopVp.box.x + (3.2 - loopVp.startS) * loopVp.pxPerS
        await page.mouse.click(xAt3_2s, loopVp.box.y + loopVp.box.height * 0.65)
        await page.keyboard.press('Space')
        await expect.poll(readPlayheadS, { intervals: [50] }).toBeGreaterThanOrEqual(3.55)
        expect((await readViewport()).startS).toBeCloseTo(loopVp.startS, 3)
        await expect.poll(readPlayheadS, { intervals: [50] }).toBeLessThan(1.5)
        await expect.poll(readPlayheadS, { intervals: [50] }).toBeGreaterThanOrEqual(0.2)
        expect((await readViewport()).startS).toBeCloseTo(loopVp.startS, 3)
        await page.keyboard.press('Space')

        // 2. Turn off Loop, show whole song, seek past 85% (~10.5 s), and play.
        //    Whole-song view must NOT scroll the start of the song off-screen.
        await page.keyboard.press('l')
        await page.keyboard.press('0')
        const wholeVp = await readViewport()
        expect(wholeVp.startS).toBeLessThanOrEqual(0)
        expect(wholeVp.startS + wholeVp.spanS).toBeGreaterThanOrEqual(12)

        const xAt10_5s = wholeVp.box.x + (10.5 - wholeVp.startS) * wholeVp.pxPerS
        await page.mouse.click(xAt10_5s, wholeVp.box.y + wholeVp.box.height * 0.65)
        await page.keyboard.press('Space')
        await expect.poll(readPlayheadS, { intervals: [50] }).toBeGreaterThanOrEqual(10.85)
        expect((await readViewport()).startS).toBeCloseTo(wholeVp.startS, 3)
        await page.keyboard.press('Space')

        // 3. Ctrl+wheel zoom away from the playhead while playing yields Follow so it does not snap back.
        const xAt6s = wholeVp.box.x + (6.0 - wholeVp.startS) * wholeVp.pxPerS
        await page.mouse.click(xAt6s, wholeVp.box.y + wholeVp.box.height * 0.65)
        await page.keyboard.press('Space')
        await page.mouse.move(
            wholeVp.box.x + wholeVp.box.width * 0.15,
            wholeVp.box.y + wholeVp.box.height * 0.5,
        )
        await page.keyboard.down('Control')
        for (let i = 0; i < 6; i++) {
            await page.mouse.wheel(0, -180)
        }
        await page.keyboard.up('Control')
        const ctrlZoomVp = await readViewport()
        expect(ctrlZoomVp.pxPerS).toBeGreaterThan(wholeVp.pxPerS * 1.5)
        const playheadAfterZoom = await readPlayheadS()
        expect(playheadAfterZoom).toBeGreaterThan(ctrlZoomVp.startS + ctrlZoomVp.spanS)
        await expect
            .poll(readPlayheadS, { intervals: [50] })
            .toBeGreaterThanOrEqual(playheadAfterZoom + 0.3)
        expect((await readViewport()).startS).toBeCloseTo(ctrlZoomVp.startS, 3)

        await page.keyboard.press('Space')
    })

    test('Show Whole Song fits a 180 s song on desktop and 360 px mobile with zero Follow jump past 85%', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await page.evaluate(async () => {
            const ctx = new AudioContext()
            try {
                const sampleRate = 8000
                const buffer = ctx.createBuffer(1, 180 * sampleRate, sampleRate)
                const { liveState, replaceState } =
                    await window.editorTest.appImport<typeof import('../../src/history/stack')>(
                        '/src/history/stack.ts',
                    )
                replaceState({
                    ...liveState.value,
                    bgm: {
                        ...liveState.value.bgm,
                        filename: 'long-180s.wav',
                        buffer,
                        offset: 0,
                    },
                })
                await window.editorTest.nextTick()
            } finally {
                await ctx.close()
            }
        })
        await openTimingEditor(page)

        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        const readViewport = async () => {
            const box = (await timeline.boundingBox())!
            const startS = Number(await timeline.getAttribute('data-timing-start-s'))
            const pxPerS = Number(await timeline.getAttribute('data-timing-px-per-s'))
            return { box, startS, pxPerS, spanS: box.width / pxPerS }
        }

        const readPlayheadS = async () => {
            const text = (await readout.textContent()) ?? ''
            const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text)
            expect(match, `readout "${text}" should contain mm:ss`).not.toBeNull()
            return Number(match![1]) * 60 + Number(match![2])
        }

        // Desktop: Show Whole Song frames the entire [0, 180] range with zero cutoff.
        await page.keyboard.press('0')
        const desktopVp = await readViewport()
        expect(desktopVp.startS).toBeLessThanOrEqual(0)
        expect(desktopVp.startS + desktopVp.spanS).toBeGreaterThanOrEqual(180)

        // Seeking near 89% (~160 s) and playing must NOT trigger a Follow page turn.
        const xAt160s = desktopVp.box.x + (160 - desktopVp.startS) * desktopVp.pxPerS
        await page.mouse.click(xAt160s, desktopVp.box.y + desktopVp.box.height * 0.65)
        await expect.poll(readPlayheadS, { intervals: [50] }).toBeGreaterThanOrEqual(158)
        const playStartS = await readPlayheadS()
        await page.keyboard.press('Space')
        await expect
            .poll(readPlayheadS, { intervals: [50] })
            .toBeGreaterThanOrEqual(playStartS + 0.35)
        expect((await readViewport()).startS).toBeCloseTo(desktopVp.startS, 3)
        await page.keyboard.press('Space')

        // Mobile (360 px): Show Whole Song still fits the entire [0, 180] range with zero cutoff.
        await page.setViewportSize({ width: 360, height: 740 })
        await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
            'data-timing-form',
            'one',
        )
        await expect
            .poll(async () => (await timeline.boundingBox())?.width ?? 0)
            .toBeGreaterThanOrEqual(300)
        await page.evaluate(
            () =>
                new Promise<void>((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                ),
        )
        await page.keyboard.press('0')
        const mobileVp = await readViewport()
        expect(mobileVp.box.width).toBeLessThanOrEqual(360)
        expect(mobileVp.startS).toBeLessThanOrEqual(0)
        expect(mobileVp.startS + mobileVp.spanS).toBeGreaterThanOrEqual(180)
    })
})
