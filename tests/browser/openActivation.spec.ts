import { expect, test, type FileChooser } from '@playwright/test'
import { holdWorker } from './historyJourney'
import { en } from './messages'
import { edit, notice, start, writeFile } from './saveFlows'

type Pick = { active: boolean; stored: boolean }

const usc = Buffer.from(
    JSON.stringify({
        version: 2,
        usc: {
            offset: 0,
            objects: [
                { type: 'bpm', beat: 0, bpm: 120 },
                { type: 'timeScaleGroup', changes: [{ beat: 0, timeScale: 1 }] },
            ],
        },
    }),
)

const watchOpen = (native: boolean) => {
    document.addEventListener(
        'keydown',
        () => setTimeout(() => window.nseJourneyHold!.release(false), 500),
        { capture: true, once: true },
    )
    const note = (): Pick => {
        const pick = {
            active: navigator.userActivation.isActive,
            stored: window.nseFlushTest!.flusher.session!.stored,
        }
        void (window as unknown as { reportPick: (pick: Pick) => void }).reportPick(pick)
        return pick
    }
    if (native)
        Object.defineProperty(window, 'showOpenFilePicker', {
            configurable: true,
            value: async () => {
                if (!note().active) throw new DOMException('Needs a user action', 'SecurityError')
                const root = await navigator.storage.getDirectory()
                return [await root.getFileHandle('chart.usc')]
            },
        })
    else {
        const showPicker = HTMLInputElement.prototype.showPicker
        HTMLInputElement.prototype.showPicker = function () {
            note()
            return showPicker.call(this)
        }
    }
}

for (const { picker, native } of [
    { picker: 'showPicker', native: false },
    { picker: 'showOpenFilePicker', native: true },
])
    test(`Open keeps user activation for ${picker} while waiting for the first write`, async ({
        page,
        browserName,
    }) => {
        test.skip(native && browserName !== 'chromium', 'Only Chromium supports showOpenFilePicker')
        const picks: Pick[] = []
        await page.exposeFunction('reportPick', (pick: Pick) => {
            picks.push(pick)
        })
        await page.addInitScript(watchOpen, native)
        await start(page, { fileSystemAccess: native, filePicker: 'auto' })
        await expect.poll(() => page.evaluate(() => window.nseFlushTest !== undefined)).toBe(true)
        if (native) await writeFile(page, 'chart.usc', usc)

        // Hold the worker's reply so disk latency does not count against Open's one-second limit.
        const write = await holdWorker(page, 'flush', { afterRead: true })
        await edit(page, 4)
        await page.evaluate(() => {
            void window.nseFlushTest!.flusher.flush({ strict: true })
        })
        await write.reached()

        const chooser = new Promise<FileChooser>((resolve) => page.once('filechooser', resolve))
        await page.keyboard.press('o')
        // Calling into the page would renew user activation in Chromium and Firefox.
        await expect.poll(() => picks.length, { timeout: 15_000 }).toBe(1)
        expect(picks[0]).toEqual({ active: true, stored: true })
        if (!native)
            await (
                await chooser
            ).setFiles({ name: 'chart.usc', mimeType: 'application/octet-stream', buffer: usc })
        await expect(notice(page).filter({ hasText: en.commands.open.importedUsc })).toBeVisible({
            timeout: 15_000,
        })
    })
