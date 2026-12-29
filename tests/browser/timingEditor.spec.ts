import { expect, test, type Locator, type Page } from '@playwright/test'
import { computeTimelineLayout } from '../../src/editor/timing/canvas/hitTest'
import { makeClickTrackWav } from '../helpers/wav'
import { openEditor, pauseClock, waitForStartup } from './editorFixture'
import { locales, messagesFor, setLocale } from './localeFixture'
import { prompts } from './saveFlows'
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
    timeToCanvasPt,
} from './timingFixture'
import { pickWithClickInWebKit } from './webkitSupport'

pickWithClickInWebKit()

const readPlayheadS = async (readout: Locator) => {
    const text = (await readout.textContent()) ?? ''
    const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text)
    expect(match, `readout "${text}" should contain mm:ss`).not.toBeNull()
    return Number(match![1]) * 60 + Number(match![2])
}

const readSectionTimeS = async (field: Locator) => {
    const [m, s] = (await field.inputValue()).split(':').map(Number)
    return m! * 60 + s!
}

const clickWaveform = async (
    timeline: Locator,
    timeS: number,
    button: 'left' | 'right' = 'left',
) => {
    const { x, y, height } = await timeToCanvasPt(timeline, timeS)
    await timeline.page().mouse.click(x, y + height * 0.6, { button })
}

const drag = async (page: Page, fromX: number, toX: number, y: number, steps = 6) => {
    await page.mouse.move(fromX, y)
    await page.mouse.down()
    await page.mouse.move(toX, y, { steps })
    await page.mouse.up()
}

type Touch = [type: 'down' | 'move' | 'up', id: number, x: number, y: number]

const touch = (timeline: Locator, events: Touch[]) =>
    timeline.evaluate((el, events) => {
        for (const [type, pointerId, clientX, clientY] of events)
            el.dispatchEvent(
                new PointerEvent('pointer' + type, {
                    bubbles: true,
                    cancelable: true,
                    pointerType: 'touch',
                    pointerId,
                    isPrimary: pointerId === events[0]?.[1],
                    button: 0,
                    buttons: type === 'up' ? 0 : 1,
                    clientX,
                    clientY,
                }),
            )
    }, events)

const afterLayout = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
    )

const expectArrowSeek = async (dialog: Locator) => {
    const readout = dialog.locator('[data-timing-readout]')
    const before = await readout.textContent()
    await dialog.page().keyboard.press('ArrowRight')
    await expect(readout).not.toHaveText(before ?? '')
}

const readVolumes = (page: Page) =>
    page.evaluate(() => {
        const { settings } = window.editorTest
        return { bgm: settings.timingBgmVolume, click: settings.timingClickVolume }
    })

const snapshotBoxes = (dialog: Locator) =>
    dialog.evaluate((root) => {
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
            const el = root.querySelector(sel)
            if (!el) throw new Error(`Missing ${sel}`)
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

test.describe('Timing Editor', () => {
    test('Choose Audio loads the song without fetching the detection model', async ({ page }) => {
        const modelRequests: string[] = []
        page.on('request', (req) => {
            if (req.url().includes('/tempo-detect/')) modelRequests.push(req.url())
        })

        await openEditor(page)
        await page
            .locator('[data-status-bar]')
            .getByRole('button', { name: /Timing Editor/ })
            .click()
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-empty]')).toBeVisible()
        // Two taps cannot change the chart while the fields are unavailable.
        await dialog.evaluate((el) => {
            for (const timeStamp of [100, 450]) {
                const event = new KeyboardEvent('keydown', { key: 't', bubbles: true })
                Object.defineProperty(event, 'timeStamp', { value: timeStamp })
                el.dispatchEvent(event)
            }
        })
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()

        const chooser = page.waitForEvent('filechooser')
        await dialog.locator('[data-timing-choose-audio]').click()
        await (
            await chooser
        ).setFiles({
            name: 'click-120.wav',
            mimeType: 'audio/wav',
            buffer: makeClickTrackWav(),
        })

        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible({ timeout: 15_000 })
        await expect(dialog.locator('[data-timing-overview]')).toBeVisible()
        expect(modelRequests).toEqual([])
    })

    test('Undo restores the offset confirmed in BGM before removing the song', async ({ page }) => {
        await page.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'))
        await page.goto('/')
        await waitForStartup(page)
        const open = page.getByRole('button', { name: 'Open Audio or Chart…' })
        await expect(open).toBeVisible()
        const bgm = page.getByRole('dialog', { name: 'BGM' })
        const chooser = page.waitForEvent('filechooser')
        await open.click()
        await (
            await chooser
        ).setFiles({ name: 'beat.wav', mimeType: 'audio/wav', buffer: makeClickTrackWav(3) })
        const edit = bgm.getByRole('button', { name: 'Confirm and Edit Timing' })
        await expect(edit).toBeVisible()
        const offset = bgm.getByRole('spinbutton')
        await offset.fill('')
        await edit.click()
        await expect(offset).toBeVisible()
        await offset.fill('137.25')
        await edit.click()

        const time = page.locator('[data-timing-time-input]')
        await expect(time).toHaveValue('137.25')
        await enterValue(time, '160')
        await page.locator('[data-timing-apply]').click()
        await expect(time).toHaveCount(0)
        await expect(open).toBeHidden()
        const read = () =>
            page.evaluate(async () => {
                const { liveState } = await import('/src/history/index.ts')
                const { buffer, offset } = liveState.value.bgm
                return buffer ? offset : null
            })
        expect(await read()).toBe(0.16)
        await page.keyboard.press('ControlOrMeta+z')
        await expect.poll(read).toBe(0.13725)
        await page.keyboard.press('ControlOrMeta+z')
        await expect.poll(read).toBeNull()
    })

    test('closing the page warns for pending and committed draft edits until Undo', async ({
        page,
    }) => {
        const dialog = await openTimingWithSong(page, {
            blank: true,
            analysis: 'steady',
            offset: 0.0041,
        })
        await page.evaluate(() => {
            window.editorTest.settings.confirmCloseUnsavedFile = false
        })
        const time = dialog.locator('[data-timing-time-input]')
        await time.press('ArrowUp')
        await expect(time).toHaveValue('5.1')
        await time.press('ArrowDown')
        const bpm = dialog.locator('[data-timing-bpm-input]')
        await bpm.focus()
        expect(await prompts(page)).toBe(false)
        await bpm.fill('142')
        expect(await prompts(page)).toBe(true)
        await bpm.press('Enter')
        expect(await prompts(page)).toBe(true)
        await dialog.locator('[data-timing-undo]').click()
        expect(await prompts(page)).toBe(false)
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
        expect(await prompts(page)).toBe(false)
    })

    const touchTest = test.extend({ hasTouch: true })
    touchTest('the overview pans on drag and reveals the playhead on tap', async ({ page }) => {
        const dialog = await openTimingWithSong(page, { seconds: 60 })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        const track = (await dialog.locator('[data-timing-overview]').boundingBox())!
        const before = await readViewport(timeline)
        const initialTime = await readPlayheadS(readout)
        const x = track.x + ((before.startS + before.spanS / 2) / 60) * track.width
        const y = track.y + track.height / 2
        await drag(page, x, x + track.width / 4, y, 4)
        const after = await readViewport(timeline)
        expect(after.startS - before.startS).toBeCloseTo(15, 0)
        expect(await readPlayheadS(readout)).toBe(initialTime)

        // Zoom until the touch target extends beyond the visible time range.
        for (let i = 0; i < 12; i++) await page.keyboard.press('=')
        const zoomed = await readViewport(timeline)
        const target = zoomed.startS + zoomed.spanS / 2 + (17 / track.width) * 60
        expect(target).toBeGreaterThan(zoomed.startS + zoomed.spanS)
        await page.touchscreen.tap(track.x + (target / 60) * track.width, y)
        const time = await readPlayheadS(readout)
        expect(time).toBeCloseTo(target, 1)
        const checkVisible = async () => {
            const view = await readViewport(timeline)
            expect(time).toBeGreaterThanOrEqual(view.startS)
            expect(time).toBeLessThan(view.startS + view.spanS)
        }
        await checkVisible()
        await page.setViewportSize({ width: 320, height: 680 })
        await afterLayout(page)
        await checkVisible()
    })

    test('Apply keeps the draft open if the chart changed in another operation', async ({
        page,
    }) => {
        const timing = await openTimingWithSong(page)
        const input = timing.locator('[data-timing-bpm-input]')
        await input.fill('142')
        await page.evaluate(async () => {
            const { liveState, replaceState } = window.editorTest.history
            const state = liveState.value
            replaceState({ ...state, bgm: { ...state.bgm, offset: 0.25 } })
        })
        const changed = await readChartTempoState(page)
        await timing.locator('[data-timing-apply]').click()
        const warning = page.getByRole('dialog', { name: 'Apply', exact: true })
        await expect(warning).toContainText('chart changed')
        await warning.getByRole('button', { name: 'OK' }).click()
        await expect(input).toHaveValue('142')
        expect(await readChartTempoState(page)).toEqual(changed)
    })

    test('menus stay inside the dialog and pending edits count toward Apply and Discard', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav())

        await page.getByRole('button', { name: 'BPM', exact: true }).hover()
        await page.getByRole('button', { name: 'Timing Editor', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Timing Editor' })
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        // The first shortcut should work before a pointer reaches the dialog.
        const readout = dialog.locator('[data-timing-readout]')
        await expectArrowSeek(dialog)

        // The menu belongs to the modal's top layer.
        await dialog.locator('[data-timing-more]').click()
        const moreMenu = dialog.getByRole('menu', { name: 'More Actions' })
        await expect(moreMenu).toBeVisible()
        await expect(dialog.locator('[data-timing-form]').getByRole('menu')).toHaveCount(0)
        await moreMenu.click({ trial: true, position: { x: 20, y: 20 } })
        await page.keyboard.press('Escape')
        await expect(moreMenu).toHaveCount(0)
        await expect(dialog).toBeVisible()

        // Tab past the last volume slider to close the mixer.
        await dialog.locator('[data-timing-volume-trigger]').click()
        const volPopup = dialog.locator('[data-timing-volume-popup]')
        await expect(volPopup).toBeVisible()
        await volPopup.click({ trial: true })
        for (const [name, value] of [
            ['bgm', '55'],
            ['click', '35'],
        ] as const) {
            const slider = dialog.locator(`[data-timing-${name}-volume]`)
            await slider.fill(value)
            await slider.dispatchEvent('input')
            await expect(dialog.locator(`[data-timing-${name}-vol-readout]`)).toHaveText(value)
        }
        expect(await readVolumes(page)).toEqual({ bgm: 55, click: 35 })

        // Tab past the last slider closes PopupPanel so focus cannot escape behind it.
        await dialog.locator('[data-timing-click-volume]').focus()
        await page.keyboard.press('Tab')
        await expect(volPopup).toHaveCount(0)

        // Dismiss the mixer with a click outside it.
        await dialog.locator('[data-timing-volume-trigger]').click()
        await expect(volPopup).toBeVisible()
        const timelineBox = (await dialog.locator('[data-timing-timeline]').boundingBox())!
        await page.mouse.click(
            timelineBox.x + timelineBox.width * 0.85,
            timelineBox.y + timelineBox.height * 0.75,
        )
        await expect(volPopup).toHaveCount(0)

        // Choose quarter beats, then add a section with the keyboard.
        await dialog.locator('[data-timing-snap-trigger]').click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toBeVisible()
        await dialog.getByRole('menuitemradio', { name: '1/4 Beat' }).click()
        await expect(dialog.getByRole('menu', { name: 'Snap Options' })).toHaveCount(0)

        // Zoom until quarter beats are visible. Four steps from the chart cursor
        // put us at 3.4 s, just past beat 7.75 at 120 BPM.
        await page.keyboard.press('=')
        await page.keyboard.press('=')
        await expectArrowSeek(dialog)
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(dialog.locator('[data-timing-beat-input]')).toHaveValue('7.75')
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

        // Arrow keys on a speed control should only change playback speed.
        const speed1 = dialog.locator('[data-timing-speed="1"]')
        const speed075 = dialog.locator('[data-timing-speed="0.75"]')
        const readoutBeforeSpeed = await readout.textContent()
        await speed1.focus()
        await page.keyboard.press('ArrowLeft')
        await expect(speed075).toBeChecked()
        await expect(readout).toHaveText(readoutBeforeSpeed ?? '')
        await page.keyboard.press('ArrowRight')
        await expect(speed1).toBeChecked()

        // Check the same section list on a phone.
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(dialog.locator('[data-timing-form="one"]')).toBeVisible()
        await dialog.locator('[data-timing-sections-toggle]').press('Enter')
        await expect(dialog.locator('[data-timing-lock-later-popup]')).toBeVisible()
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await expect(dialog.locator('[data-timing-lock-later-popup]')).toHaveCount(0)
        await expect(dialog.locator('[data-timing-root]')).toBeFocused()
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect(dialog.locator('[data-timing-form="two"]')).toBeVisible()

        // Try a pointer selection as well.
        await dialog.locator('[data-timing-more]').click()
        await dialog
            .getByRole('menu', { name: 'More Actions' })
            .getByRole('menuitem', { name: 'Show Whole Song' })
            .click()
        await expectArrowSeek(dialog)

        // A pending field edit counts when closing the dialog.
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await bpmInput.click()
        await bpmInput.fill('120.0')
        await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
        await bpmInput.fill('142')
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()

        await cancelDiscard(dialog)
        await expect(dialog).toBeVisible()

        await bpmInput.click()
        await bpmInput.fill('144')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)
        expect((await readChartTempoState(page)).bpms[0]?.bpm).toBe(144)
    })

    test(
        'editing times, beats and BPM changes produces one chart undo step',
        { tag: '@smoke' },
        async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 800 })
            await openEditor(page)
            await seedBgm(page, makeClickTrackWav(10), 0.1)
            const before = await readChartTempoState(page)

            const dialog = await openTimingEditor(page)
            const timeline = dialog.locator('[data-timing-timeline]')
            await expect(timeline).toBeVisible()

            // Canceling a drag must not leave an intermediate offset in Undo.
            const timeInput = dialog.locator('[data-timing-time-input]')
            const start = await timeToCanvasPt(timeline, 0.1)
            await page.keyboard.press(',')
            await expect(timeInput).toHaveValue('99')
            for (const cancel of ['Escape', 'ControlOrMeta+z']) {
                await page.mouse.move(start.x + 40, start.y + 38)
                await page.mouse.down()
                await page.mouse.move(start.x + 65, start.y + 38)
                await expect(timeInput).not.toHaveValue('99')
                await page.keyboard.press('.')
                await page.keyboard.press(cancel)
                await page.mouse.up()
                await expect(timeInput).toHaveValue('99')
                await expect(dialog.locator('[data-timing-redo]')).toBeDisabled()
            }
            await page.keyboard.press('ControlOrMeta+z')
            await expect(timeInput).toHaveValue('100')

            // Check the nudge buttons, keyboard nudges and offset sign.
            await dialog.locator('[data-timing-nudge="10"]').click()
            await dialog.locator('[data-timing-nudge="1"]').click()
            await expect(timeInput).toHaveValue('111')
            await expect(dialog.locator('[data-timing-warning]')).toBeVisible()

            await timeInput.fill('+111')
            await dialog.locator('[data-timing-offset-sign]').click()
            await expect(timeInput).toHaveValue('-111')

            // Undo/Redo.
            await dialog.locator('[data-timing-undo]').click()
            await expect(timeInput).toHaveValue('111')
            await dialog.locator('[data-timing-redo]').click()
            await expect(timeInput).toHaveValue('-111')

            // Holding the period key should produce one undo step.
            await dialog.locator('[data-timing-root]').focus()
            for (let i = 0; i < 3; i++) await page.keyboard.down('.')
            await page.keyboard.up('.')
            await expect(timeInput).toHaveValue('-108')
            await dialog.locator('[data-timing-undo]').click()
            await expect(timeInput).toHaveValue('-111')

            // Add a second section three seconds into the song.
            const bpmInput = dialog.locator('[data-timing-bpm-input]')
            const seekPt = await timeToCanvasPt(timeline, 3.0)
            await page.mouse.click(seekPt.x, seekPt.y + 20)
            await dialog.locator('[data-timing-add-section]').click()
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

            // The time field accepts either decimal separator.
            await enterValue(timeInput, '1.001')
            await timeInput.press('ArrowUp')
            await expect(timeInput).toHaveValue('00:01.002')
            await enterValue(timeInput, '3,250')
            await expect(timeInput).toHaveValue('00:03.250')
            await expect(dialog.locator('[data-timing-feedback]')).toContainText('Section 1')
            for (let i = 0; i < 3; i++) await dialog.locator('[data-timing-undo]').click()

            // Drag the label and the line just short of beat 8. Both should
            // snap to the preceding section's 120 BPM grid at 3.889 s.
            await enterValue(bpmInput, '150')
            const sec2TimeS = await readSectionTimeS(timeInput)
            const pt2 = await timeToCanvasPt(timeline, sec2TimeS)
            const { x: endX } = await timeToCanvasPt(timeline, 3.87)
            const first = dialog.locator('[data-timing-section-row="0"]')
            await page.mouse.move(pt2.x + 45, pt2.y + 38)
            await page.mouse.down()
            let previous = sec2TimeS
            for (let step = 1; step <= 8; step++) {
                const dx = ((endX - pt2.x) * step) / 8
                await page.mouse.move(pt2.x + 45 + dx, pt2.y + 38)
                const next = await readSectionTimeS(timeInput)
                expect(next).toBeGreaterThanOrEqual(previous)
                previous = next
            }
            await page.mouse.up()
            expect(previous).toBe(3.889)
            await expect(first).toContainText('120')
            await expect(bpmInput).toHaveValue('150')
            await dialog.locator('[data-timing-undo]').click()
            await drag(page, pt2.x, endX, pt2.y + 120)
            expect(await readSectionTimeS(timeInput)).toBe(previous)
            await expect(first).toContainText('120')
            await expect(bpmInput).toHaveValue('150')
            for (let i = 0; i < 2; i++) await dialog.locator('[data-timing-undo]').click()
            await expect(bpmInput).toHaveValue('120')

            // Compare the third section's audio time after the same edit in both modes.
            const seekPt3 = await timeToCanvasPt(timeline, 6.0)
            await page.mouse.click(seekPt3.x, seekPt3.y + 20)
            await dialog.locator('[data-timing-add-section]').click()
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)

            const sec3TextBefore = await dialog
                .locator('[data-timing-section-row="2"]')
                .textContent()
            await dialog.locator('[data-timing-section-row="0"] button').first().click()
            await dialog.getByRole('radio', { name: 'Times', exact: true }).check()
            await enterValue(bpmInput, '130')
            expect(await dialog.locator('[data-timing-section-row="2"]').textContent()).toBe(
                sec3TextBefore,
            )
            await dialog.locator('[data-timing-undo]').click()
            await dialog.getByRole('radio', { name: 'Beats', exact: true }).check()
            await enterValue(bpmInput, '130')
            expect(await dialog.locator('[data-timing-section-row="2"]').textContent()).not.toBe(
                sec3TextBefore,
            )
            await dialog.locator('[data-timing-undo]').click()

            // Beat 999 would put Section 2 past Section 3.
            await dialog.locator('[data-timing-section-row="1"] button').first().click()
            const beatInput = dialog.locator('[data-timing-beat-input]')
            const validSec2Beat = await beatInput.inputValue()
            await beatInput.fill('999')
            await beatInput.press('ArrowDown')
            await beatInput.press('Enter')
            await expect(beatInput).toHaveAttribute('aria-invalid', 'true')
            await expect(dialog.locator('[data-timing-error]')).toBeVisible()
            await expect(dialog.locator('[data-timing-apply]')).toBeDisabled()
            await dialog.locator('[data-timing-more]').press('ArrowDown')
            await expect(beatInput).toHaveValue('999')
            await beatInput.press('ArrowDown')
            await expect(dialog.locator('[data-timing-error]')).toHaveCount(0)
            await expect(beatInput).not.toHaveAttribute('aria-invalid', 'true')
            await expect(beatInput).toHaveValue(validSec2Beat)
            // Pressing Escape in field keeps focus inside dialog so modal shortcuts keep working.
            await beatInput.press('Escape')
            await expectArrowSeek(dialog)

            // Drag the selected label by touch.
            await dialog.locator('[data-timing-section-row="1"] button').first().click()
            const pt = await timeToCanvasPt(timeline, sec2TimeS)
            const beatBeforeTouch = await beatInput.inputValue()
            await touch(timeline, [
                ['down', 42, pt.x + 25, pt.y + 38],
                ['move', 42, pt.x + 70, pt.y + 38],
                ['up', 42, pt.x + 70, pt.y + 38],
            ])
            expect(await beatInput.inputValue()).not.toBe(beatBeforeTouch)
            await dialog.locator('[data-timing-undo]').click()

            // A second finger turns a drag into a pinch.
            const pxBeforePinch = Number(await timeline.getAttribute('data-timing-px-per-s'))
            const bpmBeforePinch = await bpmInput.inputValue()
            const pinchBox = (await timeline.boundingBox())!
            const cx = pinchBox.x + pinchBox.width / 2
            const cy = pinchBox.y + pinchBox.height * 0.65
            await touch(timeline, [
                ['down', 51, cx - 30, cy],
                ['down', 52, cx + 30, cy],
                ['move', 51, cx - 90, cy],
                ['move', 52, cx + 90, cy],
                ['up', 52, cx + 90, cy],
                ['up', 51, cx - 90, cy],
            ])
            const pxAfterPinch = Number(await timeline.getAttribute('data-timing-px-per-s'))
            expect(pxAfterPinch).toBeGreaterThan(pxBeforePinch * 1.5)
            await expect(bpmInput).toHaveValue(bpmBeforePinch)

            // Delete must not remove Section 2 while focus is on Section 3.
            const deleteThird = dialog.locator('[data-timing-section-delete="2"]')
            await deleteThird.press('Delete')
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)
            await deleteThird.press('ArrowUp')
            await page.keyboard.press('Space')
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)
            await deleteThird.click()
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
            await expectArrowSeek(dialog)
            await dialog.locator('[data-timing-section-row="1"] button').first().click()
            await page.keyboard.press('Delete')
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

            // Stretch the bar at beat 4 without adding a section.
            await page.keyboard.press('0')
            await dialog.locator('[data-timing-section-row="0"] button').first().click()
            for (let i = 0; i < 3; i++) await page.keyboard.press('=')
            const bar1TimeS = -0.111 + (4 * 60) / 120
            const barPt = await timeToCanvasPt(timeline, bar1TimeS)
            await drag(page, barPt.x, barPt.x + 45, barPt.y + barPt.height * 0.6)
            expect(Number(await bpmInput.inputValue())).not.toBeCloseTo(120, 1)
            await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)
            await dialog.locator('[data-timing-undo]').click()
            await expect(bpmInput).toHaveValue('120')

            // Away from the grid, Add uses the time shown in the menu.
            await clickWaveform(timeline, 2.015, 'right')
            const ctxMenu = dialog.getByRole('menu', { name: 'Timing Editor' })
            const position = await readPlayheadS(ctxMenu)
            expect(position).toBeCloseTo(2.015, 1)
            await ctxMenu.getByRole('menuitem', { name: 'Add' }).click()
            expect(await readSectionTimeS(timeInput)).toBe(position)
            await dialog.locator('[data-timing-undo]').click()

            // Applying the draft should make one chart edit.
            await enterValue(bpmInput, '135')
            await dialog.locator('[data-timing-apply]').click()
            await expect(dialog).toHaveCount(0)

            const applied = await readChartTempoState(page)
            expect(applied.offset).toBeCloseTo(-0.111, 3)
            expect(applied.bpms[0]?.bpm).toBe(135)

            await page.evaluate(() => void window.editorTest.history.undoState())
            expect(await readChartTempoState(page)).toEqual(before)
            await page.evaluate(() => void window.editorTest.history.redoState())
            expect(await readChartTempoState(page)).toEqual(applied)
        },
    )

    test('Pause stops a loop when Meter rejects a time signature', async ({ page }) => {
        const dialog = await openTimingWithSong(page)
        const play = dialog.locator('[data-timing-play]')
        const meter = dialog.locator('[data-timing-meter-input]')
        await dialog.locator('[data-timing-loop]').click()
        await play.click()
        await expect(play).toHaveAttribute('aria-label', 'Pause')
        await enterValue(meter, '7/8')
        await expect(meter).toHaveAttribute('aria-invalid', 'true')
        await play.click()
        await expect(play).toHaveAttribute('aria-label', 'Play')
        await expect(meter).toHaveValue('7/8')
        await expect(meter).toHaveAttribute('aria-invalid', 'true')
    })

    test('Undo follows edits across fields and clears a rejected value', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page)
        const bpm = dialog.locator('[data-timing-bpm-input]')
        const meter = dialog.locator('[data-timing-meter-input]')
        const undo = dialog.locator('[data-timing-undo]')
        const redo = dialog.locator('[data-timing-redo]')
        await expect(undo).toBeDisabled()
        await meter.fill('-')
        await meter.blur()
        await expect(meter).toHaveAttribute('aria-invalid', 'true')
        await dialog.locator('[data-timing-play]').click()
        await expect(meter).toBeFocused()
        await expect(undo).toBeEnabled()
        await undo.click()
        await expect(meter).toHaveValue('4')
        await expect(undo).toBeDisabled()
        await expect(redo).toBeDisabled()

        // Tab commits BPM. Undo the Meter typing, then the committed change.
        await bpm.press('ControlOrMeta+a')
        await page.keyboard.type('144')
        await page.keyboard.press('Tab')
        await page.keyboard.type('3')
        await page.keyboard.press('ControlOrMeta+z')
        await expect(meter).toHaveValue('4')
        await page.keyboard.press('ControlOrMeta+z')
        await expect(bpm).toHaveValue('120')
        await expect(undo).toBeDisabled()
        await page.keyboard.press('ControlOrMeta+Shift+z')
        await page.keyboard.press('ControlOrMeta+Shift+z')
        await expect(bpm).toHaveValue('144')
        await expect(meter).toHaveValue('3')
        await meter.press('Escape')
        await enterValue(meter, '0')
        await expect(meter).toHaveAttribute('aria-invalid', 'true')
        await undo.click()
        await expect(meter).toHaveValue('4')
        await expect(dialog.locator('[data-timing-error]')).toHaveCount(0)
        await expect(bpm).toHaveValue('144')
        await undo.click()
        await expect(bpm).toHaveValue('120')
        await redo.click()
        await expect(bpm).toHaveValue('144')

        // Correct the marker through Beat after entering an impossible Beat Time.
        await page.keyboard.press('Shift+ArrowRight')
        await page.keyboard.press('a')
        const time = dialog.locator('[data-timing-time-input]')
        await enterValue(time, '0')
        await expect(time).toHaveAttribute('aria-invalid', 'true')
        await enterValue(dialog.locator('[data-timing-beat-input]'), '7')
        await expect(time).toHaveValue('00:02.500')
        await expect(dialog.locator('[data-timing-apply]')).toBeEnabled()
    })

    test('the waveform menu shows the time for each action', async ({ page }) => {
        await page.setViewportSize({ width: 650, height: 385 })
        const dialog = await openTimingWithSong(page, { offset: -0.02, analysis: 'steady' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const time = dialog.locator('[data-timing-time-input]')
        const menu = dialog.getByRole('menu', { name: 'Timing Editor' })
        const openMenu = async (timeS: number) => {
            await clickWaveform(timeline, timeS, 'right')
            await expect(menu).toBeVisible()
        }
        await expect(timeline).toBeVisible()
        const before = await readViewport(timeline)

        // The grid is 20 ms ahead of the clicks. Add stays on the grid.
        await openMenu(3.5)
        await expect(menu.getByRole('menuitem', { name: 'Play' })).toBeInViewport({ ratio: 1 })
        const beat = menu.getByRole('group', { name: '00:03.480' })
        await beat.getByRole('menuitem', { name: 'Add' }).click()
        await expect(time).toHaveValue('00:03.480')
        await dialog.locator('[data-timing-undo]').click()

        // A tick selected during Fit still belongs to the recording after Cancel.
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
        const tick = await timeToCanvasPt(timeline, 1.98)
        await page.mouse.click(tick.x, tick.y + tick.height - 4)
        expect(await readPlayheadS(dialog.locator('[data-timing-readout]'))).toBe(2)
        await dialog.locator('[data-timing-cancel-preview]').click()
        await dialog.locator('[data-timing-add-section]').click()
        await expect(time).toHaveValue('00:02.000')
        await dialog.locator('[data-timing-undo]').click()

        await dialog.locator('[data-timing-snap-trigger]').click()
        await dialog.getByRole('menuitemradio', { name: 'Detected Beats' }).click()
        // The barline at 3.980 s must not steal the detected beat at 4 s.
        await openMenu(3.98)
        await menu.getByRole('menuitem', { name: 'Add' }).click()
        await expect(time).toHaveValue('00:04.000')
        await dialog.locator('[data-timing-undo]').click()

        // Align Bar uses the chosen position, including between detected beats.
        await openMenu(2.21)
        const align = page.getByRole('menuitem', { name: 'Align Bar' })
        const alignTime = await readPlayheadS(menu.getByRole('group').filter({ has: align }))
        await align.click()
        expect(2 + Number(await time.inputValue()) / 1000).toBeCloseTo(alignTime, 2)
        await dialog.locator('[data-timing-undo]').click()

        // Between clicks, Set Offset uses the pointer time.
        await openMenu(3.32)
        const pointer = menu.getByRole('group', { name: /^00:03\.3/ })
        await pointer.getByRole('menuitem', { name: 'Set Offset' }).click()
        expect(Number(await time.inputValue())).toBeGreaterThan(3300)
        expect(Number(await time.inputValue())).toBeLessThan(3340)
        await dialog.locator('[data-timing-undo]').click()

        const starts = await recordPlayback(page)
        await openMenu(3.44)
        const play = page.getByRole('menuitem', { name: 'Play' })
        const playTime = await readPlayheadS(menu.getByRole('group').filter({ has: play }))
        expect(playTime).toBeCloseTo(3.44, 1)
        await play.click()
        await expect.poll(() => starts.evaluate((s) => s.songOffsets[0])).toBeCloseTo(playTime, 2)
        expect((await readViewport(timeline)).startS).toBe(before.startS)
    })

    test('Detect protects events and Start Bar keeps the half beat shown in the menu', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await page.evaluate(() => {
            const { fixtures, show } = window.editorTest
            show({ ...fixtures.events, slides: [], bpms: [{ beat: 0, bpm: 60 }] })
        })
        await seedBgm(page, makeClickTrackWav())
        await cacheSteadyTempo(page)
        const dialog = await openTimingEditor(page)
        const bpm = dialog.locator('[data-timing-bpm-input]')
        const shift = '24 objects · 1,000–9,750 ms earlier'
        await bpm.fill('120')
        await expect(dialog.locator('[data-timing-warning]')).toHaveText(shift)
        await expect(dialog.locator('[data-timing-apply]')).toHaveAccessibleDescription(shift)
        await bpm.press('Escape')
        await dialog.locator('[data-timing-detect]').click()
        await expect(bpm).toHaveValue('60')
        await dialog.locator('[data-timing-suggestion-jump="0"]').click()
        await expect(dialog.locator('[data-timing-warning]')).toHaveText(shift)
        await expect(
            dialog.locator('[data-timing-suggestion-use="0"]'),
        ).toHaveAccessibleDescription(/1,000–9,750\s*ms earlier/)
        await dialog.locator('[data-timing-cancel-preview]').click()
        const status = dialog.locator('[data-timing-status-line]')
        await expect(status.getByRole('status')).toHaveText('1 suggestion available.')
        await dialog.locator('[data-timing-add-section]').click()
        await expect(status).toContainText('Too close to another section start.')
        await clickWaveform(dialog.locator('[data-timing-timeline]'), 1.5)
        await expect(status).toContainText('1 suggestion available.')
        await dialog.locator('[data-timing-snap-trigger]').click()
        await dialog.getByRole('menuitemradio', { name: '1/2 Beat' }).click()
        await clickWaveform(dialog.locator('[data-timing-timeline]'), 2.5, 'right')
        const menu = dialog.getByRole('menu', { name: 'Timing Editor' })
        const half = menu.getByRole('group', { name: '00:02.500' })
        await expect(half.getByRole('menuitem', { name: 'Add' })).toBeVisible()
        await half.getByRole('menuitem', { name: 'Start Bar' }).click()
        await expect(dialog.locator('[data-timing-section-row="1"]')).toContainText('Bar Start')
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:02.500')
        await expect(dialog.locator('[data-timing-readout]')).toContainText('00:01.500')
        await dialog.locator('[data-timing-apply]').click()
        const { offset, bpms } = await readChartTempoState(page)
        expect(offset).toBe(0)
        expect(bpms.map((b) => b.beat)).toEqual([0, 2.5])
    })

    test('Start Bar keeps the half beat in the second 3.5-beat bar', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page)
        const meter = dialog.locator('[data-timing-meter-input]')
        await enterValue(meter, '3,5')
        await expect(meter).toHaveValue('3.5')
        await clickWaveform(dialog.locator('[data-timing-timeline]'), 2.25, 'right')
        await dialog.getByRole('menuitem', { name: 'Start Bar' }).click()
        // Beat 4.5 in the chart is 5.5 in the field.
        await expect(dialog.locator('[data-timing-beat-input]')).toHaveValue('5.5')
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:02.250')
        await expect(meter).toHaveValue('3.5')
        await enterValue(meter, '3.25')
        await expect(dialog.locator('[data-timing-section-row="1"]')).toContainText('Meter 3.25')
        await dialog.locator('[data-timing-apply]').click()
        await expect(dialog).toHaveCount(0)
        expect((await readChartTempoState(page)).bpms).toEqual([
            { beat: 0, bpm: 120, meter: 3.5 },
            { beat: 4.5, bpm: 120, meter: 3.25 },
        ])
    })

    touchTest('Fit explains when a section starts between detected beats', async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 568 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await page.keyboard.press('0')
        await clickWaveform(timeline, 1.53)
        await dialog.locator('[data-timing-add-section]').click()
        // Play should start on the new accent after snapping back to the beat.
        expect(await readPlayheadS(readout)).toBe(1.5)
        const time = dialog.locator('[data-timing-time-input]')
        await enterValue(time, '2.125')
        await expect(time).toHaveValue('00:02.125')
        await dialog.locator('[data-timing-fit]').click()
        const feedback = dialog.locator('[data-timing-feedback]')
        await expect(feedback).toContainText('too far from the estimated beat')
        expect(
            await feedback.evaluate((el) => el.scrollHeight - el.clientHeight),
        ).toBeLessThanOrEqual(1)
        await expect(time).toHaveValue('00:02.125')

        // An off-center tap on the strip and the keyboard pick the same beat.
        const tick = await timeToCanvasPt(timeline, 2)
        await page.touchscreen.tap(tick.x + 3, tick.y + tick.height - 14)
        expect(await readPlayheadS(readout)).toBe(2)
        await page.keyboard.press('k')
        expect(await readPlayheadS(readout)).toBe(2.5)
        await page.keyboard.press('j')
        expect(await readPlayheadS(readout)).toBe(2)

        // A tap on the empty end of the playback bar should not seek.
        const { box } = await readViewport(timeline)
        await page.touchscreen.tap(box.x + box.width - 20, box.y + box.height + 6)
        expect(await readPlayheadS(readout)).toBe(2)
    })

    test('Fit leaves an earlier loop and keeps a lead-in to the change', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const clock = dialog.locator('[data-timing-readout]')
        const loop = dialog.locator('[data-timing-loop]')
        const bpm = dialog.locator('[data-timing-bpm-input]')
        const times = dialog.getByRole('radio', { name: 'Times', exact: true })
        await expect(times).toBeDisabled()
        await clickWaveform(timeline, 4)
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:04.000')
        await expect(times).toBeEnabled()
        await enterValue(bpm, '117')
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await loop.click()
        await expect(loop).toHaveAttribute('aria-pressed', 'true')
        await expect(clock).toContainText('00:00.000')
        await clickWaveform(timeline, 4)
        await expect(clock).toContainText('00:04.000')
        await expect(loop).toHaveAttribute('aria-pressed', 'false')
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await loop.click()
        await expect(loop).toHaveAttribute('aria-pressed', 'true')
        const flag = await timeToCanvasPt(timeline, 4)
        await page.mouse.click(flag.x + 12, flag.y + 35, { button: 'right' })
        await dialog.getByRole('menuitem', { name: 'Fit…' }).click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toContainText('120')
        await expect(times).toBeDisabled()
        await expect(clock).toContainText('00:04.000')
        await expect(loop).toHaveAttribute('aria-pressed', 'false')

        await dialog.locator('[data-timing-cancel-preview]').click()
        await page.keyboard.press('Shift+ArrowLeft')
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toContainText('120')
        await expect(clock).toContainText('00:03.000')
        const starts = await recordPlayback(page)
        await dialog.locator('[data-timing-play]').click()
        await expect.poll(() => starts.evaluate((s) => s.clicks.length)).toBeGreaterThanOrEqual(2)
        expect(await starts.evaluate((s) => s.songOffsets[0])).toBeCloseTo(3, 3)
        await dialog.locator('[data-timing-play]').click()
        await dialog.locator('[data-timing-cancel-preview]').click()
        await expect(bpm).toHaveValue('117')
        await expect(times).toBeEnabled()
    })

    test('barlines seek and split at the bar even with Snap off', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { seconds: 20 })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        const beatInput = dialog.locator('[data-timing-beat-input]')
        await expect(timeline).toBeVisible()

        // Bar 2 starts at beat 4, shown as Beat 5.
        await clickWaveform(timeline, 2)
        await expect(readout).toContainText('00:02.00')
        await expect(readout).toContainText('Bar 2')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)

        // With Snap off, the barline still owns the 6 px around it.
        await dialog.locator('[data-timing-snap]').click()
        const bar2PtSnapOff = await timeToCanvasPt(timeline, 2.0)
        await page.mouse.click(bar2PtSnapOff.x + 3, bar2PtSnapOff.y + bar2PtSnapOff.height * 0.6)
        await expect(readout).toContainText('00:02.00')
        await dialog.locator('[data-timing-add-section]').click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()

        // An off-center double-click should split on the barline.
        const bar2DblPt = await timeToCanvasPt(timeline, 2.0)
        await page.mouse.dblclick(bar2DblPt.x + 3, bar2DblPt.y + bar2DblPt.height * 0.6)
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()

        // At a barline, omit actions that would leave it in place.
        const bar2CtxPt = await timeToCanvasPt(timeline, 2.0)
        await page.mouse.click(bar2CtxPt.x + 3, bar2CtxPt.y + bar2CtxPt.height * 0.6, {
            button: 'right',
        })
        const ctxMenu = dialog.getByRole('menu', { name: 'Timing Editor' })
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('00:02.000')
        await expect(ctxMenu.getByRole('menuitem', { name: 'Start Bar' })).toHaveCount(0)
        await ctxMenu.getByRole('menuitem', { name: 'Add' }).click()
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')

        // Set Offset uses the barline time even with a click 20 ms later.
        await dialog.locator('[data-timing-undo]').click()
        const offsetInput = dialog.locator('[data-timing-time-input]')
        await enterValue(offsetInput, '-20')
        await clickWaveform(timeline, 1.98, 'right')
        await expect(ctxMenu).toBeVisible()
        await expect(ctxMenu).toContainText('00:01.980')
        await expect(ctxMenu.getByRole('menuitem', { name: 'Align Bar' })).toHaveCount(0)
        await ctxMenu.getByRole('menuitem', { name: 'Set Offset' }).click()
        await expect(ctxMenu).toHaveCount(0)
        await expect(offsetInput).toHaveValue('1980')
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-undo]').click()
        await expect(offsetInput).toHaveValue('0')

        // A paused playhead on a barline should follow it through a stretch.
        await clickWaveform(timeline, 2)
        await expect(readout).toContainText('00:02.00')
        const bar = await timeToCanvasPt(timeline, 2)
        await drag(page, bar.x, bar.x + 40, bar.y + bar.height * 0.6)
        await expect(readout).not.toContainText('00:02.00')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await expect(beatInput).toHaveValue('5')
        await dialog.locator('[data-timing-undo]').click()
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // Selecting a section by its label should keep the lead-in.
        await clickWaveform(timeline, 2)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // A time nudge keeps the beat. Play should include the earlier click.
        await dialog.locator('[data-timing-nudge="-10"]').click()
        await expect(beatInput).toHaveValue('5')
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:01.990')
        expect(await readPlayheadS(readout)).toBe(1.99)
        await dialog.locator('[data-timing-undo]').click()
        expect(await readPlayheadS(readout)).toBe(2)

        // Start one second before the section.
        const leadInPt = await timeToCanvasPt(timeline, 1.0)
        await page.mouse.click(leadInPt.x, leadInPt.y + 20)
        const leadIn = await readPlayheadS(readout)
        // Pointer coordinates can land on an adjacent pixel with Snap off.
        expect(Math.abs(leadIn - 1) * (await readViewport(timeline)).pxPerS).toBeLessThanOrEqual(1)
        const sec2PillPt = await timeToCanvasPt(timeline, 2.0)
        await page.mouse.click(sec2PillPt.x + 24, sec2PillPt.y + 38)
        expect(await readPlayheadS(readout)).toBe(leadIn)
        await expect(beatInput).toHaveValue('5')

        // Delete on a barline should leave the section intact.
        await clickWaveform(timeline, 4)
        await expect(readout).toContainText('00:04.00')
        await page.keyboard.press('Delete')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // At this zoom the barline is too narrow to drag. The playhead still marks the split.
        await dialog.locator('[data-timing-snap]').click()
        await enterValue(bpmInput, '600') // 0.4 s/bar -> at whole-song zoom (~40 px/s), barGapPx ≈ 16 px < 24 px
        // Jump to Section 2 (2.0 s) before zooming in so Bar 2 of Section 2 (beat 8, t = 2.4 s)
        // stays centered on screen, select it, then zoom all the way out so barGapPx < 24 px.
        await dialog.locator('[data-timing-section-row="1"] button').first().click()
        for (let i = 0; i < 4; i++) await page.keyboard.press('=')
        await clickWaveform(timeline, 2.4)
        await expect(readout).toContainText('00:02.400')

        await page.keyboard.press('0')
        await page.keyboard.press('-')
        const zoomedOut = await readViewport(timeline)
        expect(zoomedOut.pxPerS * 0.4).toBeLessThan(24)
        const zoomedOutBarPt = await timeToCanvasPt(timeline, 2.4)
        const { width, height } = zoomedOut.box
        const gripY =
            zoomedOut.box.y + computeTimelineLayout({ widthPx: width, heightPx: height }).gripY
        await drag(page, zoomedOutBarPt.x, zoomedOutBarPt.x - 40, gripY)
        expect((await readViewport(timeline)).startS).toBeGreaterThan(zoomedOut.startS)
        await expect(bpmInput).toHaveValue('600')

        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(3)
        await expect(beatInput).toHaveValue('9')

        // Tapping between closely spaced bars should seek to the midpoint.
        await dialog.locator('[data-timing-undo]').click() // remove Section 3
        await dialog.locator('[data-timing-undo]').click() // undo BPM 600 -> 120
        await dialog.locator('[data-timing-undo]').click() // remove Section 2
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(1)
        await enterValue(bpmInput, '300') // 0.8 s/bar -> at whole-song zoom (~40 px/s), barGapPx ≈ 32 px
        await page.keyboard.press('0')
        const barGapTight = (await readViewport(timeline)).pxPerS * 0.8
        expect(barGapTight).toBeGreaterThanOrEqual(24)
        expect(barGapTight).toBeLessThanOrEqual(44)

        // Tap beside the selected handle, inside its drag target.
        for (const [time, expected] of [
            [1.2, '00:01.2'],
            [1.6, '00:01.600'],
            [2, '00:02.0'],
        ] as const) {
            const pt = await timeToCanvasPt(timeline, time)
            await touch(timeline, [
                ['down', 77, pt.x, gripY],
                ['up', 77, pt.x, gripY],
            ])
            await expect(readout).toContainText(expected)
        }
    })

    test('Tap uses the time of each input when several arrive together', async ({ page }) => {
        await page.setViewportSize({ width: 720, height: 360 })
        const dialog = await openTimingWithSong(page)
        const tap = dialog.locator('[data-timing-tap]')
        await expect(tap).toBeVisible()
        await tap.evaluate((button) => {
            // Four taps 400 ms apart, delivered in the same frame.
            const inputs = [
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }),
                new KeyboardEvent('keydown', { bubbles: true, key: 't' }),
                new MouseEvent('click', { bubbles: true, detail: 0 }),
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }),
            ]
            for (const [i, event] of inputs.entries()) {
                Object.defineProperty(event, 'timeStamp', { value: 100 + i * 400 })
                button.dispatchEvent(event)
            }
        })
        await expect(dialog.locator('[data-timing-bpm-input]')).toHaveValue('150')
        await page.keyboard.press('Escape')
        await expect(dialog.locator('[data-timing-bpm-input]')).toHaveValue('120')
    })

    test('Tap keeps the chosen section if the first interval matches its BPM', async ({ page }) => {
        await openEditor(page)
        await page.evaluate(() => {
            const {
                show,
                fixtures: { interaction },
            } = window.editorTest
            show({ ...interaction, bpms: [...interaction.bpms, { beat: 8, bpm: 150 }] })
        })
        await seedBgm(page, makeClickTrackWav())
        const dialog = await openTimingEditor(page)
        const row = dialog.locator('[data-timing-section-row="1"]')
        await row.locator('button').first().click()
        const bpm = dialog.locator('[data-timing-bpm-input]')
        await expect(bpm).toHaveValue('150')
        await dialog.locator('[data-timing-tap]').evaluate((button) => {
            for (const timeStamp of [100, 500, 940]) {
                const event = new PointerEvent('pointerdown', {
                    bubbles: true,
                    pointerType: 'touch',
                })
                Object.defineProperty(event, 'timeStamp', { value: timeStamp })
                button.dispatchEvent(event)
            }
        })
        await expect(bpm).toHaveValue('143')
        await expect(row).toHaveAttribute('data-selected', 'true')
        await expect(dialog.locator('[data-timing-section-row="0"]')).toContainText('120')
        await dialog.locator('[data-timing-undo]').click()
        await expect(row).toHaveAttribute('data-selected', 'true')
        await expect(bpm).toHaveValue('150')
    })

    test('Tap Tempo groups taps into one edit and only lets Escape undo an active session', async ({
        page,
    }) => {
        await page.clock.install()
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })

        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        const tap = async (count: number, intervalMs: number) => {
            for (let i = 0; i < count; i++) {
                if (i) await page.clock.runFor(intervalMs)
                await dialog.locator('[data-timing-tap]').click()
            }
        }

        await pauseClock(page)

        // 4 taps at exact 400 ms intervals -> 150 BPM; Escape restores 120 and leaves Redo disabled.
        await tap(4, 400)
        await expect(dialog.locator('[data-timing-tap-status]')).toContainText('4 taps')
        await expect(bpmInput).toHaveValue('150')
        await page.keyboard.press('Escape')
        await expect(bpmInput).toHaveValue('120')
        await expect(dialog.locator('[data-timing-redo]')).toBeDisabled()

        // After a pause, the session ends and the edit stays in Undo.
        await page.clock.runFor(3_000)
        await tap(3, 400)
        await page.clock.runFor(2_600)
        await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // Abandoning another attempt also leaves the earlier Redo available.
        await tap(3, 450)
        await expect(bpmInput).not.toHaveValue('120')
        await page.keyboard.press('Escape')
        await expect(dialog.locator('[data-timing-redo]')).toBeEnabled()

        await tap(3, 400)
        await expect(bpmInput).toHaveValue('150')
        await enterValue(bpmInput, '120')
        await expect(bpmInput).toHaveValue('120')

        // Enter in BPM field keeps focus inside dialog so ArrowRight works immediately.
        await expectArrowSeek(dialog)

        // Set BPM 125 -> Tap 3 times at 400 ms (150 BPM) -> Undo ONCE returns to 125.
        await enterValue(bpmInput, '125')
        await expect(bpmInput).toHaveValue('125')
        await page.clock.runFor(3_000)
        await tap(3, 400)
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('125')

        // Tap -> Nudge (+10 ms) closes the tap session before committing nudge so subsequent
        // Tap / Arrow-step / Escape never drop or overwrite the nudge.
        const timeInput = dialog.locator('[data-timing-time-input]')
        await page.clock.runFor(3_000)
        await tap(3, 400)
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-nudge="10"]').click()
        await expect(timeInput).toHaveValue('10')
        await expect(dialog.locator('[data-timing-tap-status]')).toHaveCount(0)

        // Tap 3 times at 500 ms (120 BPM) then ArrowUp step (121 BPM) to end the tap session,
        // offset remains 10, and Undo returns to 120 (keeping both nudge and tap intact).
        await page.clock.runFor(3_000)
        await tap(3, 500)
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
        await tap(3, 400)
        await expect(bpmInput).toHaveValue('150')
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog.locator('[data-timing-fit-summary]')).toHaveCount(0)
        await expect(bpmInput).toHaveValue('150')
    })

    test('the timeline and controls stay in place as the status changes', async ({ page }) => {
        const dialog = await openTimingWithSong(page, { offset: 0.1 })

        for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        const beat = dialog.locator('[data-timing-beat-input]')
        await enterValue(beat, '1234.56')
        await expect(beat).toHaveValue('1234.56')
        const viewports = [
            { width: 1280, height: 800, form: 'two' },
            { width: 844, height: 390, form: 'land' },
            { width: 320, height: 568, form: 'one' },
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
            await afterLayout(page)

            expect(
                await beat.evaluate((el) => el.scrollWidth - el.clientWidth),
            ).toBeLessThanOrEqual(1)
            const baseline = await snapshotBoxes(dialog)

            const size = `${vp.width}x${vp.height}`
            const unchanged = async (action: string) =>
                expect(await snapshotBoxes(dialog), `${size} ${action}`).toEqual(baseline)
            for (const key of ['ArrowUp', 'ArrowDown']) {
                await page.keyboard.press(key)
                await unchanged(key)
            }
            for (const name of ['play', 'clicks', 'loop', 'snap']) {
                const toggle = dialog.locator(`[data-timing-${name}]`)
                await toggle.click()
                await unchanged(name)
                await toggle.click()
            }
            const speedCycle = dialog.locator('[data-timing-speed-cycle]')
            if (await speedCycle.count()) {
                await speedCycle.click()
                await expect(speedCycle).toHaveAccessibleName(/Speed .*×/)
                await unchanged('speedCycle')
                await speedCycle.click()
                await speedCycle.click()
            } else {
                await dialog.locator('[data-timing-speed="0.75"]').click()
                await unchanged('speed075')
                await dialog.locator('[data-timing-speed="1"]').click()
            }

            // Show the tap count.
            await page.keyboard.press('t')
            await unchanged('tap')
            await page.keyboard.press('Escape')

            // Show a field error.
            const bpm = dialog.locator('[data-timing-bpm-input]')
            await enterValue(bpm, '99999')
            await expect(dialog.locator('[data-timing-error]')).toBeVisible()
            await unchanged('fieldError')
            await bpm.press('Escape')
            await dialog.evaluate((el) => (el as HTMLElement).focus())

            // Open and close the menu and mixer.
            await dialog.locator('[data-timing-more]').click()
            await expect(dialog.getByRole('menu', { name: 'More Actions' })).toBeVisible()
            await unchanged('moreMenu')
            await page.keyboard.press('Escape')

            await dialog.locator('[data-timing-volume-trigger]').click()
            await expect(dialog.locator('[data-timing-volume-popup]')).toBeVisible()
            await unchanged('volumePopup')
            await page.keyboard.press('Escape')
        }
    })

    test('the dialog fits in portrait and landscape in all seven languages', async ({ page }) => {
        await openTimingWithSong(page, { offset: 0.1 })

        const dialog = page.locator('dialog[open]').last()
        await expect(dialog.locator('[data-timing-timeline]')).toBeVisible()

        const bpm = dialog.locator('[data-timing-bpm-input]')
        await enterValue(bpm, '239.857')
        await expect(bpm).toHaveValue('239.857')

        // Put bar 1200 at the start of the audio. The chart cursor is three seconds in.
        const offset = dialog.locator('[data-timing-time-input]')
        await enterValue(offset, '-1200000')
        await expect(dialog.locator('[data-timing-readout]')).toContainText('Bar 1203')
        await dialog.locator('[data-timing-root]').focus()
        await page.keyboard.press('0')
        const view = await readViewport(dialog.locator('[data-timing-timeline]'))
        expect(view.startS).toBeLessThanOrEqual(0)
        expect(view.startS + view.spanS).toBeGreaterThanOrEqual(8 - 0.001)

        const sizes = [
            { width: 320, height: 568, form: 'one' },
            { width: 480, height: 320, form: 'land' },
            { width: 576, height: 360, form: 'land' },
            { width: 640, height: 360, form: 'land' },
            { width: 360, height: 640, form: 'one' },
            { width: 390, height: 844, form: 'one' },
            { width: 844, height: 390, form: 'land' },
            { width: 1024, height: 540, form: 'two' },
            { width: 868, height: 650, form: 'two' },
            { width: 1105, height: 660, form: 'two' },
        ] as const

        for (const sz of sizes) {
            await page.setViewportSize({ width: sz.width, height: sz.height })
            await expect(dialog.locator('[data-timing-form]')).toHaveAttribute(
                'data-timing-form',
                sz.form,
            )
            await expect(dialog.locator('[data-timing-nudge="1"]')).toHaveAccessibleName('+1 ms')
            if (sz.form === 'two')
                await expect(dialog.locator('[data-timing-zoom-in]')).toBeVisible()
            for (const locale of locales) {
                await setLocale(page, locale)
                const overflow = await dialog.evaluate((el) => {
                    const outer = el.scrollWidth - el.clientWidth
                    const cells: Record<string, number> = {}
                    for (const cell of el.querySelectorAll<HTMLElement>(
                        '.timing-area-transport, .timing-area-stepper, .timing-area-fields, .timing-area-nudges, .timing-area-actions',
                    )) {
                        const diff = cell.scrollWidth - cell.clientWidth
                        if (diff > 1) cells[cell.className.split(' ')[0] ?? 'cell'] = diff
                    }
                    const field = el.querySelector<HTMLInputElement>('[data-timing-bpm-input]')!
                    if (field.scrollWidth > field.clientWidth + 1) {
                        cells.bpm = field.scrollWidth - field.clientWidth
                    }
                    const clock = el.querySelector('[data-timing-readout]')!
                    for (const line of [clock, ...clock.children]) {
                        if (line.scrollWidth > line.clientWidth + 1)
                            cells.readout = line.scrollWidth - line.clientWidth
                    }
                    const time = clock.getBoundingClientRect()
                    const snap = el
                        .querySelector('[data-timing-snap-trigger]')!
                        .getBoundingClientRect()
                    if (time.width && snap.right > time.left) cells.snap = snap.right - time.left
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

        // Close can cover Apply without overflowing the dialog.
        await setLocale(page, 'fr')
        await page.setViewportSize({ width: 375, height: 700 })
        await page.evaluate(() => (document.documentElement.style.fontSize = '20px'))
        await afterLayout(page)
        const close = dialog.getByRole('button', {
            name: messagesFor('fr').modals.close,
            exact: true,
        })
        const apply = (await dialog.locator('[data-timing-apply]').boundingBox())!
        expect(apply.x + apply.width).toBeLessThanOrEqual((await close.boundingBox())!.x)
        await expect(dialog.locator('[data-timing-sections-toggle]')).toHaveAccessibleName(
            /Section \d+\/\d+/,
        )
    })

    test('keyboard shortcuts follow focus between the timeline, controls and fields', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await seedBgm(page, makeClickTrackWav(10))

        // Keyboard opening should leave Space ready to play at the default speed.
        await page.keyboard.press('Shift')
        const dialog = await openTimingEditor(page)
        const root = dialog.locator('[data-timing-root]')
        const timeline = dialog.locator('[data-timing-timeline]')
        const playBtn = dialog.locator('[data-timing-play]')
        const readout = dialog.locator('[data-timing-readout]')
        const bpmInput = dialog.locator('[data-timing-bpm-input]')
        await expect(timeline).toBeVisible()
        await expect(root).toBeFocused()
        const pressSpace = async (label: 'Pause' | 'Play') => {
            await page.keyboard.press('Space')
            await expect(playBtn).toHaveAttribute('aria-label', label)
        }
        const expectPlaybackAfterClose = async (popup: Locator) => {
            await expect(popup).toHaveCount(0)
            await expect(root).toBeFocused()
            await pressSpace('Pause')
            await expect(popup).toHaveCount(0)
            await pressSpace('Play')
        }

        await pressSpace('Pause')
        await expect(dialog.locator('[data-timing-speed="1"]')).toBeChecked()
        await pressSpace('Play')

        // Create Section 2 at Bar 3.
        await clickWaveform(timeline, 4)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)

        // After a row selection, Space should play from the last canvas seek.
        const rows = dialog.locator('[data-timing-section-row]')
        const row0Btn = rows.nth(0).locator('button').first()
        const row1Btn = rows.nth(1).locator('button').first()
        await row1Btn.click()
        await expect(root).toBeFocused()
        expect(await readPlayheadS(readout)).toBeCloseTo(4.0, 1)

        await clickWaveform(timeline, 5.5)
        await expect(root).toBeFocused()
        expect(await readPlayheadS(readout)).toBeCloseTo(5.5, 1)

        await pressSpace('Pause')
        expect(await readPlayheadS(readout)).toBeGreaterThanOrEqual(5.4)

        // While playing: click Section 2 row -> click canvas at t = 6.5 s -> Space pauses near >= 6.4 s.
        await row1Btn.click()
        await clickWaveform(timeline, 6.5)
        await pressSpace('Play')
        expect(await readPlayheadS(readout)).toBeGreaterThanOrEqual(6.3)

        // Pointer input on a speed control should leave the shortcuts available.
        await dialog.locator('[data-timing-speed="0.75"]').click()
        await expect(dialog.locator('[data-timing-speed="0.75"]')).toBeChecked()
        await expect(root).toBeFocused()
        const beforeSpeedArrow = await readPlayheadS(readout)
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS(readout)).toBeGreaterThan(beforeSpeedArrow + 0.05)
        await expect(dialog.locator('[data-timing-speed="0.75"]')).toBeChecked()
        await pressSpace('Pause')
        await pressSpace('Play')
        await dialog.locator('[data-timing-speed="1"]').click()

        const moreBtn = dialog.locator('[data-timing-more]')
        const more = dialog.getByRole('menu', { name: 'More Actions' })
        const volumeBtn = dialog.locator('[data-timing-volume-trigger]')
        const volume = dialog.locator('[data-timing-volume-popup]')
        const snapBtn = dialog.locator('[data-timing-snap-trigger]')
        const snap = dialog.getByRole('menu', { name: 'Snap Options' })

        // Pointer dismissal returns focus to the timeline, even after a keyboard opening.
        await moreBtn.click()
        await expect(more).toBeVisible()
        await clickWaveform(timeline, 5)
        await expectPlaybackAfterClose(more)
        for (const [button, popup] of [
            [volumeBtn, volume],
            [snapBtn, snap],
        ] as const) {
            await button.click()
            await expect(popup).toBeVisible()
            await button.click()
            await expectPlaybackAfterClose(popup)
        }

        // Clicking the canvas commits the BPM and moves the keyboard focus out of the field.
        await row1Btn.click()
        await bpmInput.click()
        await bpmInput.fill('130')
        await clickWaveform(timeline, 5.5)
        await expect(root).toBeFocused()
        await expect(bpmInput).toHaveValue('130')
        await page.keyboard.press('ArrowUp')
        await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true')
        await expect(bpmInput).toHaveValue('120')
        await pressSpace('Pause')
        await pressSpace('Play')

        await bpmInput.click()
        await bpmInput.fill('125')
        await playBtn.click()
        await expect(root).toBeFocused()
        await expect(bpmInput).toHaveValue('125')
        await expect(playBtn).toHaveAttribute('aria-label', 'Pause')
        await pressSpace('Play')
        await expect(bpmInput).toHaveValue('125')
        // Each Undo shows the section it just restored.
        await dialog.locator('[data-timing-undo]').click()
        await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true')
        await expect(bpmInput).toHaveValue('120')
        await expect(rows.nth(1)).toContainText('130')
        await dialog.locator('[data-timing-undo]').click()
        await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true')
        await expect(bpmInput).toHaveValue('120')

        await dialog.locator('[data-timing-redo]').click()
        await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true')
        await expect(bpmInput).toHaveValue('130')
        await dialog.locator('[data-timing-undo]').click()

        // The same passage stays selected after scaling the whole song.
        await moreBtn.click()
        await more.getByRole('menuitem', { name: 'All BPMs × 2', exact: true }).click()
        await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true')
        await expect(bpmInput).toHaveValue('240')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpmInput).toHaveValue('120')

        // Check the Space shortcut after canceling a discard.
        const discardDialog = await cancelDiscard(dialog)
        await expectPlaybackAfterClose(discardDialog)

        // Loop around the playhead even when another section is selected.
        await row0Btn.click()
        await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true')
        await clickWaveform(timeline, 5.5)
        expect(await readPlayheadS(readout)).toBeCloseTo(5.5, 1)
        await page.keyboard.press('l')
        await expect(dialog.locator('[data-timing-loop]')).toHaveAttribute('aria-pressed', 'true')
        await pressSpace('Pause')
        expect(await readPlayheadS(readout)).toBeGreaterThanOrEqual(4.0)
        await pressSpace('Play')
        await page.keyboard.press('l')
        await expect(dialog.locator('[data-timing-loop]')).toHaveAttribute('aria-pressed', 'false')

        // Arrow keys move focus with the selection and stop at the last row.
        await row0Btn.focus()
        await page.keyboard.press('ArrowDown')
        await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true')
        await expect(row1Btn).toBeFocused()

        // Moving focus alone must not let a shortcut edit another row.
        await row0Btn.press('Period')
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:04.000')

        await clickWaveform(timeline, 5.5)
        await row1Btn.focus()
        await page.keyboard.press('ArrowDown')
        expect(await readPlayheadS(readout)).toBeCloseTo(5.5, 1)

        await pressSpace('Play')
        expect(await readPlayheadS(readout)).toBeCloseTo(4.0, 1)

        await playBtn.focus()
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS(readout)).toBeGreaterThan(4.05)

        await moreBtn.press('Enter')
        await expect(more).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(more).toHaveCount(0)
        await expect(moreBtn).toBeFocused()

        for (const [button, popup] of [
            [moreBtn, more],
            [volumeBtn, volume],
        ] as const) {
            await button.press('Enter')
            await expect(popup).toBeVisible()
            await clickWaveform(timeline, 5)
            await expectPlaybackAfterClose(popup)
        }

        // Keep focus in a field that contains invalid text.
        await bpmInput.click()
        await bpmInput.fill('99999')
        await clickWaveform(timeline, 5)
        await expect(bpmInput).toBeFocused()
        await expect(bpmInput).toHaveAttribute('aria-invalid', 'true')
        await expect(dialog.locator('[data-timing-error]')).toBeVisible()
        const secCountBeforeInvalidAdd = await rows.count()
        await dialog.locator('[data-timing-add-section]').click()
        await expect(bpmInput).toBeFocused()
        await expect(rows).toHaveCount(secCountBeforeInvalidAdd)
        await bpmInput.press('Escape')
        await expect(root).toBeFocused()
        await expect(dialog.locator('[data-timing-error]')).toHaveCount(0)

        // A landscape keyboard leaves less than two rows for fields.
        await page.setViewportSize({ width: 568, height: 320 })
        await expect(root).toHaveAttribute('data-timing-form', 'land')
        await bpmInput.focus()
        await page.setViewportSize({ width: 568, height: 160 })
        await expect(root).toHaveAttribute('data-keyboard', 'true')
        await expect(bpmInput).toBeInViewport({ ratio: 0.99 })
        await expect(bpmInput).toBeFocused()
        await bpmInput.press('Escape')

        // Simulate a phone keyboard opening during a touch gesture.
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(root).toHaveAttribute('data-timing-form', 'one')
        await bpmInput.focus()
        await page.setViewportSize({ width: 390, height: 420 })
        await expect(root).toHaveAttribute('data-keyboard', 'true')
        await expect(root).toHaveAttribute('data-timing-form', 'one')
        const pt = await timeToCanvasPt(timeline, 3)
        const y = pt.y + pt.height * 0.6
        await touch(timeline, [['down', 91, pt.x, y]])
        await afterLayout(page)
        await expect(root).toHaveAttribute('data-timing-form', 'one')
        await expect(root).toHaveAttribute('data-keyboard', 'true')
        await touch(timeline, [['up', 91, pt.x, y]])
        expect(await readPlayheadS(readout)).toBeCloseTo(3.0, 1)
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect(root).toHaveAttribute('data-timing-form', 'two')

        // Check focus after Undo disables itself.
        const undoBtn = dialog.locator('[data-timing-undo]')
        while (await undoBtn.isEnabled()) {
            await undoBtn.focus()
            await page.keyboard.press('Enter')
        }
        await expect(undoBtn).toBeDisabled()
        await expect(root).toBeFocused()
        const afterRescueS = await readPlayheadS(readout)
        await page.keyboard.press('ArrowRight')
        expect(await readPlayheadS(readout)).toBeGreaterThan(afterRescueS + 0.05)
    })

    test('Follow advances at 85% and yields to a manual pan', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { seconds: 12 })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        expect(await readVolumes(page)).toEqual({ bgm: 40, click: 80 })

        // Follow should leave a visible lead-in in place.
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        expect(await readPlayheadS(readout)).toBe(0)
        const initialVp = await readViewport(timeline)
        const initialRel = (0 - initialVp.startS) / initialVp.spanS
        expect(initialRel).toBeGreaterThanOrEqual(0)
        expect(initialRel).toBeLessThan(0.08)

        await page.keyboard.press('Space')
        await expect.poll(() => readPlayheadS(readout)).toBeGreaterThanOrEqual(0.25)
        expect((await readViewport(timeline)).startS).toBeCloseTo(initialVp.startS, 3)
        await page.keyboard.press('Space')

        // Play across the 85% threshold in a narrow view.
        for (let i = 0; i < 8; i++) await page.keyboard.press('=')
        const zoomedVp = await readViewport(timeline)
        expect(zoomedVp.spanS).toBeLessThan(2.5)
        await page.mouse.click(
            zoomedVp.box.x + zoomedVp.box.width * 0.75,
            zoomedVp.box.y + zoomedVp.box.height * 0.65,
        )
        const startBeforeTurn = (await readViewport(timeline)).startS
        await page.keyboard.press('Space')
        await expect
            .poll(async () => (await readViewport(timeline)).startS)
            .toBeGreaterThan(startBeforeTurn + zoomedVp.spanS * 0.3)

        // A wheel pan should suspend Follow.
        const afterTurnVp = await readViewport(timeline)
        await page.mouse.move(
            afterTurnVp.box.x + afterTurnVp.box.width * 0.5,
            afterTurnVp.box.y + afterTurnVp.box.height * 0.5,
        )
        await page.mouse.wheel(-afterTurnVp.box.width * 1.5, 0)
        await expect
            .poll(async () => (await readViewport(timeline)).startS)
            .toBeLessThan(afterTurnVp.startS - afterTurnVp.spanS * 0.5)
        const pannedStartS = (await readViewport(timeline)).startS
        const playheadAfterPan = await readPlayheadS(readout)
        await expect
            .poll(() => readPlayheadS(readout))
            .toBeGreaterThanOrEqual(playheadAfterPan + 0.3)
        expect((await readViewport(timeline)).startS).toBeCloseTo(pannedStartS, 3)

        // With Follow off, play from outside the visible range.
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

        // Playhead is still off-screen right of pannedStartS; starting playback must not scroll.
        const offscreenStartS = (await readViewport(timeline)).startS
        const playheadBeforeOff = await readPlayheadS(readout)
        expect(playheadBeforeOff).toBeGreaterThan(offscreenStartS + zoomedVp.spanS)
        await page.keyboard.press('Space')
        await expect
            .poll(() => readPlayheadS(readout))
            .toBeGreaterThanOrEqual(playheadBeforeOff + 0.3)
        expect((await readViewport(timeline)).startS).toBeCloseTo(offscreenStartS, 3)

        // Re-enable Follow during playback.
        await dialog.locator('[data-timing-more]').click()
        await moreMenu.getByRole('menuitemradio', { name: 'Follow' }).click()
        await expect
            .poll(async () => {
                const vp = await readViewport(timeline)
                const t = await readPlayheadS(readout)
                const rel = (t - vp.startS) / vp.spanS
                return rel >= 0 && rel <= 0.85
            })
            .toBe(true)

        await page.keyboard.press('Space')
    })

    test('a repeated arrow key seeks once and a ruler drag cancels queued repeats', async ({
        page,
    }) => {
        const dialog = await openTimingWithSong(page, { seconds: 16 })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        const starts = await recordPlayback(page)
        const initial = await readPlayheadS(readout)
        await dialog.locator('[data-timing-play]').click()
        await page.keyboard.down('ArrowRight')
        await page.keyboard.down('ArrowRight')
        await page.keyboard.up('ArrowRight')
        await expect.poll(() => readPlayheadS(readout)).toBeGreaterThan(initial + 0.5)
        // Play, the initial keypress and one repeat.
        expect(await starts.evaluate(({ songLoops }) => songLoops.length)).toBe(3)

        const pt = await timeToCanvasPt(timeline, 5.5)
        await page.mouse.move(pt.x, pt.y + 16)
        await page.keyboard.down('ArrowRight')
        await page.keyboard.down('ArrowRight')
        await page.keyboard.down('ArrowRight')
        await page.keyboard.up('ArrowRight')
        await page.mouse.down()
        expect(await readPlayheadS(readout)).toBeCloseTo(5.5, 1)
        await page.mouse.up()
        await expect.poll(() => readPlayheadS(readout)).toBeGreaterThan(5.8)
        await dialog.locator('[data-timing-play]').click()
        // A paused keyboard seek should reveal the line even at high zoom.
        await dialog.locator('[data-timing-root]').focus()
        for (let i = 0; i < 8; i++) await page.keyboard.press('=')
        for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight')
        const view = await readViewport(timeline)
        const playhead = await readPlayheadS(readout)
        expect(playhead).toBeGreaterThan(view.startS)
        expect(playhead).toBeLessThan(view.startS + view.spanS)
    })

    test('replacing the audio stops playback and clears the old loop and position', async ({
        page,
    }) => {
        const dialog = await openTimingWithSong(page, { seconds: 12 })
        const readout = dialog.locator('[data-timing-readout]')
        const play = dialog.locator('[data-timing-play]')
        const loop = dialog.locator('[data-timing-loop]')
        const pt = await timeToCanvasPt(dialog.locator('[data-timing-timeline]'), 6.5)
        await page.mouse.click(pt.x, pt.y + 16)
        await loop.click()
        await play.click()
        await expect(play).toHaveAttribute('aria-label', 'Pause')
        await expect(loop).toHaveAttribute('aria-pressed', 'true')
        expect(await readPlayheadS(readout)).toBeGreaterThan(6)
        await seedBgm(page, makeClickTrackWav(4))
        await expect(play).toHaveAttribute('aria-label', 'Play')
        await expect(loop).toHaveAttribute('aria-pressed', 'false')
        expect(await readPlayheadS(readout)).toBe(0)
    })

    test('dragging a loop during Fit snaps both ends to the preview grid', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { analysis: 'steady' })
        const timeline = dialog.locator('[data-timing-timeline]')
        const bpm = dialog.locator('[data-timing-bpm-input]')
        await enterValue(bpm, '150')
        await dialog.locator('[data-timing-fit]').click()
        await expect(dialog.locator('[data-timing-fit-summary]')).toContainText('120')

        // At 150 BPM these endpoints would snap to 1.6 and 2.4 seconds.
        const start = await timeToCanvasPt(timeline, 1.5)
        const end = await timeToCanvasPt(timeline, 2.5)
        await clickWaveform(timeline, 2)
        await drag(page, start.x, end.x, start.y + 5, 5)
        await expect(dialog.locator('[data-timing-readout]')).toContainText('00:01.500')
        const starts = await recordPlayback(page)
        await dialog.locator('[data-timing-play]').click()
        await expect.poll(() => starts.evaluate((s) => s.songOffsets[0])).toBeCloseTo(1.5, 3)
        expect(await starts.evaluate((s) => s.songLoops[0])).toBeCloseTo(1, 3)
        await dialog.locator('[data-timing-play]').click()
        await expect(bpm).toHaveValue('120')
        await dialog.locator('[data-timing-cancel-preview]').click()
        await expect(bpm).toHaveValue('150')
    })

    test('dragging a loop during playback changes the audio range only on release', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { seconds: 12 })
        const timeline = dialog.locator('[data-timing-timeline]')
        await expect(timeline).toBeVisible()

        const starts = await recordPlayback(page)
        const songStarts = () => starts.evaluate(({ songLoops }) => songLoops.length)
        await dialog.locator('[data-timing-play]').click()
        await expect.poll(songStarts).toBe(1)
        const box = (await timeline.boundingBox())!
        const y = box.y + 5
        await page.mouse.move(box.x + box.width * 0.2, y)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width * 0.65, y, { steps: 10 })
        expect(await songStarts()).toBe(1)
        await page.mouse.up()
        await expect.poll(songStarts).toBe(2)
        const loop = dialog.locator('[data-timing-loop]')
        await expect(loop).toHaveAttribute('aria-pressed', 'true')

        const bpm = dialog.locator('[data-timing-bpm-input]')
        await enterValue(bpm, '144')
        await expect(bpm).toHaveValue('144')
        await dialog.locator('[data-timing-undo]').click()
        await expect(bpm).toHaveValue('120')
        await expect(loop).toHaveAttribute('aria-pressed', 'true')
        expect(await songStarts()).toBe(2)
        await loop.click()
        await expect.poll(songStarts).toBe(3)
        expect(await starts.evaluate(({ songLoops }) => songLoops[2])).toBe(0)
        await dialog.locator('[data-timing-play]').click()
    })

    test('Follow respects a loop, Show Whole Song and manual zoom', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        const dialog = await openTimingWithSong(page, { seconds: 12 })
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        const clickMoreItem = async (name: string) => {
            await dialog.locator('[data-timing-more]').click()
            const moreMenu = dialog.getByRole('menu', { name: 'More Actions' })
            await moreMenu.getByRole('menuitem', { name, exact: true }).click()
            await expect(moreMenu).toHaveCount(0)
        }

        // Loop the first four seconds and zoom to the loop.
        await clickWaveform(timeline, 4)
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-section-row]')).toHaveCount(2)
        await dialog.locator('[data-timing-section-row]').first().click()

        await clickMoreItem('Loop Section')
        await clickMoreItem('Zoom to Section')
        const loopVp = await readViewport(timeline)
        expect(loopVp.spanS).toBeLessThan(5.0)

        // Start playback near 78% of the loop (~3.2 s), cross 85% (> 3.55 s), and wrap past 0.
        // Viewport must stay locked on the loop without jumping on 85% or wrap.
        await clickWaveform(timeline, 3.2)
        await page.keyboard.press('Space')
        await expect
            .poll(() => readPlayheadS(readout), { intervals: [50] })
            .toBeGreaterThanOrEqual(3.55)
        expect((await readViewport(timeline)).startS).toBeCloseTo(loopVp.startS, 3)
        await expect.poll(() => readPlayheadS(readout), { intervals: [50] }).toBeLessThan(1.5)
        await expect
            .poll(() => readPlayheadS(readout), { intervals: [50] })
            .toBeGreaterThanOrEqual(0.2)
        expect((await readViewport(timeline)).startS).toBeCloseTo(loopVp.startS, 3)
        await page.keyboard.press('Space')

        // Show Whole Song should keep the start visible even past 85%.
        await page.keyboard.press('l')
        await page.keyboard.press('0')
        const wholeVp = await readViewport(timeline)
        expect(wholeVp.startS).toBeLessThanOrEqual(0)
        expect(wholeVp.startS + wholeVp.spanS).toBeGreaterThanOrEqual(12)

        await clickWaveform(timeline, 10.5)
        await page.keyboard.press('Space')
        await expect
            .poll(() => readPlayheadS(readout), { intervals: [50] })
            .toBeGreaterThanOrEqual(10.85)
        expect((await readViewport(timeline)).startS).toBeCloseTo(wholeVp.startS, 3)
        await page.keyboard.press('Space')

        // Zooming away from the playhead should suspend Follow.
        await clickWaveform(timeline, 6)
        await page.keyboard.press('Space')
        await page.mouse.move(
            wholeVp.box.x + wholeVp.box.width * 0.15,
            wholeVp.box.y + wholeVp.box.height * 0.5,
        )
        await page.keyboard.down('Control')
        await page.mouse.wheel(0, -1080)
        await page.keyboard.up('Control')
        await expect
            .poll(async () => Number(await timeline.getAttribute('data-timing-px-per-s')))
            .toBeGreaterThan(wholeVp.pxPerS * 1.5)
        const ctrlZoomVp = await readViewport(timeline)
        const playheadAfterZoom = await readPlayheadS(readout)
        expect(playheadAfterZoom).toBeGreaterThan(ctrlZoomVp.startS + ctrlZoomVp.spanS)
        await expect
            .poll(() => readPlayheadS(readout), { intervals: [50] })
            .toBeGreaterThanOrEqual(playheadAfterZoom + 0.3)
        expect((await readViewport(timeline)).startS).toBeCloseTo(ctrlZoomVp.startS, 3)

        await page.keyboard.press('Space')
    })

    test('Show Whole Song keeps a three-minute song in view on desktop and phone', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await openEditor(page)
        await page.evaluate(async () => {
            const { history, nextTick } = window.editorTest
            const buffer = new AudioBuffer({ length: 180 * 8000, sampleRate: 8000 })
            const state = history.liveState.value
            history.replaceState({
                ...state,
                bgm: { ...state.bgm, filename: 'long-180s.wav', buffer, offset: 0 },
            })
            await nextTick()
        })
        const dialog = await openTimingEditor(page)
        const timeline = dialog.locator('[data-timing-timeline]')
        const readout = dialog.locator('[data-timing-readout]')
        await expect(timeline).toBeVisible()

        // Show Whole Song includes both ends of the audio.
        await page.keyboard.press('0')
        const desktopVp = await readViewport(timeline)
        expect(desktopVp.startS).toBeLessThanOrEqual(0)
        expect(desktopVp.startS + desktopVp.spanS).toBeGreaterThanOrEqual(180)

        // Neither keyboard seeking nor Follow should turn the page near the end.
        await clickWaveform(timeline, 170)
        await page.keyboard.press('Shift+ArrowRight')
        expect((await readViewport(timeline)).startS).toBeCloseTo(desktopVp.startS, 3)
        const playStartS = await readPlayheadS(readout)
        expect(playStartS).toBeCloseTo(171, 0)
        await page.keyboard.press('Space')
        await expect
            .poll(() => readPlayheadS(readout), { intervals: [50] })
            .toBeGreaterThanOrEqual(playStartS + 0.35)
        expect((await readViewport(timeline)).startS).toBeCloseTo(desktopVp.startS, 3)
        await page.keyboard.press('Space')

        // Check both ends again after resizing to a phone.
        await page.setViewportSize({ width: 360, height: 740 })
        await expect(dialog.locator('[data-timing-form="one"]')).toBeVisible()
        await expect
            .poll(async () => (await timeline.boundingBox())?.width ?? 0)
            .toBeGreaterThanOrEqual(300)
        await afterLayout(page)
        await page.keyboard.press('0')
        const mobileVp = await readViewport(timeline)
        expect(mobileVp.box.width).toBeLessThanOrEqual(360)
        expect(mobileVp.startS).toBeLessThanOrEqual(0)
        expect(mobileVp.startS + mobileVp.spanS).toBeGreaterThanOrEqual(180)

        // The playhead can reach a beat even when the waveform shows only every few bars.
        await dialog.locator('[data-timing-sections-toggle]').click()
        await dialog.locator('[data-timing-section-row="0"] button').first().click()
        await page.keyboard.press('Shift+ArrowRight')
        await page.keyboard.press('a')
        await expect(dialog.locator('[data-timing-time-input]')).toHaveValue('00:01.000')
    })
})
