import { expect, test } from '@playwright/test'
import { BGM_MAX_MINUTES } from '../../src/utils/bgmLimit'
import { pcm16Wav } from '../helpers/wav'
import {
    chooseBgmFile,
    chooseOffset,
    confirmBgm,
    disableAutoDetect,
    offsetField,
} from './bgmFixture'
import { installCanvasCounters, installEditorFixture } from './editorFixture'
import { en, said } from './messages'

declare global {
    interface Window {
        bgmTestErrors: string[]
        bgmImportGate: {
            held: boolean
            encoded: number
            created: string[]
            revoked: string[]
            release: () => void
        }
    }
}

const wav = (duration: number) => {
    const sampleRate = 44100
    return pcm16Wav(
        sampleRate,
        Math.round(duration * sampleRate),
        (i) => Math.sin((i / sampleRate) * 2 * Math.PI * 1000) * 16000,
    )
}

// Pause the second tile at the PNG encoder's real task yield. The first tile
// already owns a blob URL, so cancellation must clean up partial results.
const trackWaveformTiles = (heldTile = 2) => {
    const postMessage = MessagePort.prototype.postMessage
    const createUrl = URL.createObjectURL
    const revokeUrl = URL.revokeObjectURL
    let holdNextYield = false
    const gate: Window['bgmImportGate'] = (window.bgmImportGate = {
        held: false,
        encoded: 0,
        created: [] as string[],
        revoked: [] as string[],
        release: () => {},
    })
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]) {
        if (holdNextYield) {
            holdNextYield = false
            gate.held = true
            gate.release = () => {
                if (!gate.held) return
                gate.held = false
                Reflect.apply(postMessage, this, args)
            }
            return
        }
        return Reflect.apply(postMessage, this, args)
    } as typeof postMessage
    URL.createObjectURL = (blob) => {
        const url = createUrl.call(URL, blob)
        if (blob instanceof Blob && blob.type === 'image/png') {
            gate.encoded++
            gate.created.push(url)
            holdNextYield = heldTile > 1 && gate.encoded === heldTile - 1
        }
        return url
    }
    URL.revokeObjectURL = (url) => {
        gate.revoked.push(url)
        revokeUrl.call(URL, url)
    }
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(disableAutoDetect)
    await page.addInitScript(installCanvasCounters)
    await page.addInitScript(() => {
        window.bgmTestErrors = []
        window.addEventListener('error', (event) => window.bgmTestErrors.push(event.message))
        window.addEventListener('unhandledrejection', (event) =>
            window.bgmTestErrors.push(String(event.reason)),
        )
    })
})

test.afterEach(async ({ page }) => {
    expect(await page.evaluate(() => window.bgmTestErrors), 'uncaught browser errors').toEqual([])
})

for (const { mode, duration, missingSuspend } of [
    { mode: 'fft', duration: 0.02, missingSuspend: true },
    { mode: 'fft', duration: 0.021, missingSuspend: true },
    { mode: 'fft', duration: 0.02, missingSuspend: false },
    { mode: 'volume', duration: 0.021, missingSuspend: true },
    { mode: 'off', duration: 0.021, missingSuspend: true },
] as const) {
    test(`BGM import with ${mode} waveform (${duration}s, suspend ${missingSuspend ? 'missing' : 'available'})`, async ({
        page,
    }) => {
        if (missingSuspend) {
            // Firefox exposes OfflineAudioContext but omits these optional methods.
            await page.addInitScript(() => {
                for (const method of ['suspend', 'resume']) {
                    Object.defineProperty(OfflineAudioContext.prototype, method, {
                        configurable: true,
                        value: undefined,
                    })
                }
            })
        }
        await page.goto('/')
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await page.evaluate(installEditorFixture)
        await page.evaluate((mode) => (window.editorTest.settings.waveform = mode), mode)

        await confirmBgm(await chooseBgmFile(page, 'bgm-regression.wav', wav(duration)))

        const result = await page.evaluate(async () => {
            const { buffer, filename, waveform } = window.editorTest.history.state.value.bgm
            let visiblePixels = 0
            const dimensions: { width: number; height: number }[] = []
            for (const url of waveform?.images ?? []) {
                const bitmap = await createImageBitmap(await (await fetch(url)).blob())
                dimensions.push({ width: bitmap.width, height: bitmap.height })
                const canvas = document.createElement('canvas')
                canvas.width = bitmap.width
                canvas.height = bitmap.height
                const ctx = canvas.getContext('2d')!
                ctx.drawImage(bitmap, 0, 0)
                const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
                for (let i = 3; i < data.length; i += 4) {
                    if (data[i]) visiblePixels++
                }
                bitmap.close()
            }
            return {
                filename,
                duration: buffer?.duration,
                images: waveform?.images.length ?? 0,
                opacity: waveform?.opacity,
                visiblePixels,
                dimensions,
                mode: window.editorTest.settings.waveform,
            }
        })
        expect(result.filename).toBe('bgm-regression')
        expect(result.duration).toBeCloseTo(duration, 3)
        expect(result.mode).toBe(mode)
        if (mode === 'off') {
            expect(result.images).toBe(0)
        } else {
            expect(result.images).toBe(1)
            expect(result.visiblePixels).toBeGreaterThan(0)
            expect(result.opacity, 'FFT draws stronger than Volume').toBe(
                mode === 'fft' ? 0.45 : undefined,
            )
            if (mode === 'fft') {
                expect(result.dimensions).toEqual([{ width: 128, height: 2000 }])
            }
        }
    })
}

test('FFT tiles retain opposite-phase stereo without smearing attacks into silence', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    const result = await page.evaluate(async () => {
        const { createWaveform, cleanupWaveform } = await import('/src/waveform.ts')
        const sampleRate = 48000
        const spectra: number[][] = []
        for (const numberOfChannels of [1, 2]) {
            const buffer = new OfflineAudioContext(numberOfChannels, 1, sampleRate).createBuffer(
                numberOfChannels,
                sampleRate / 10,
                sampleRate,
            )
            for (let channel = 0; channel < numberOfChannels; channel++) {
                const samples = buffer.getChannelData(channel)
                for (let i = 960; i < 1920; i++) {
                    samples[i] =
                        0.1 * Math.sin((2 * Math.PI * 1500 * i) / sampleRate) * (channel ? -1 : 1)
                }
            }
            const waveform = (await createWaveform(buffer, 'fft'))!
            const bitmap = await createImageBitmap(await (await fetch(waveform.images[0]!)).blob())
            const canvas = document.createElement('canvas')
            canvas.width = bitmap.width
            canvas.height = bitmap.height
            const ctx = canvas.getContext('2d')!
            ctx.drawImage(bitmap, 0, 0)
            const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
            const rows = []
            for (let row = 0; row < 20; row++) {
                for (let x = 0; x < 128; x++) {
                    rows.push(data[((1999 - row) * 128 + x) * 4 + 3]!)
                }
            }
            spectra.push(rows)
            bitmap.close()
        }
        cleanupWaveform()
        return {
            mono: spectra[0]!,
            stereo: spectra[1]!,
            attack: spectra[0]!.slice(4 * 128 + 4, 5 * 128),
            silence: spectra[0]!.slice(12 * 128),
        }
    })
    expect(result.stereo, 'opposite-phase channels retain the same spectral power').toEqual(
        result.mono,
    )
    expect(result.attack.some((alpha) => alpha > 0)).toBe(true)
    expect(
        result.silence.every((alpha) => alpha === 0),
        'no trailing history smoothing',
    ).toBe(true)
})

for (const sampleRate of [44100, 48000]) {
    test(`FFT attack rows align across tile boundaries and audio endpoints at ${sampleRate} Hz`, async ({
        page,
    }) => {
        await page.goto('/')
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        const results = await page.evaluate(async (sampleRate) => {
            const { createWaveform, cleanupWaveform } = await import('/src/waveform.ts')
            const results = []
            for (const { duration, frames } of [
                {
                    duration: 10.01,
                    // Integer row arithmetic avoids rounding 9.995 * 44100
                    // just below its exact half-sample boundary.
                    frames: [
                        0,
                        Math.round((1999 * sampleRate) / 200),
                        10 * sampleRate,
                        Math.round((2001 * sampleRate) / 200),
                    ],
                },
                { duration: 10, frames: [10 * sampleRate - 1] },
            ]) {
                const buffer = new OfflineAudioContext(1, 1, sampleRate).createBuffer(
                    1,
                    Math.round(duration * sampleRate),
                    sampleRate,
                )
                for (const frame of frames) buffer.getChannelData(0)[frame] = 1
                const waveform = (await createWaveform(buffer, 'fft'))!
                const attackRows: number[] = []
                let mismatchedStripPixels = 0
                let paddedVisiblePixels = 0
                const dimensions = []
                for (const [tile, url] of waveform.images.entries()) {
                    const bitmap = await createImageBitmap(await (await fetch(url)).blob())
                    dimensions.push({ width: bitmap.width, height: bitmap.height })
                    const canvas = document.createElement('canvas')
                    canvas.width = bitmap.width
                    canvas.height = bitmap.height
                    const ctx = canvas.getContext('2d')!
                    ctx.drawImage(bitmap, 0, 0)
                    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
                    for (let row = 0; row < 2000; row++) {
                        const globalRow = tile * 2000 + row
                        const rowOffset = (1999 - row) * 128 * 4
                        const alpha = data[rowOffset + 3]!
                        if (alpha) attackRows.push(globalRow)
                        for (let x = 1; x < 4; x++) {
                            if (data[rowOffset + x * 4 + 3] !== alpha) mismatchedStripPixels++
                        }
                        if (globalRow >= Math.ceil(buffer.duration * 200)) {
                            for (let x = 0; x < 128; x++) {
                                if (data[rowOffset + x * 4 + 3]) paddedVisiblePixels++
                            }
                        }
                    }
                    bitmap.close()
                }
                results.push({ attackRows, dimensions, mismatchedStripPixels, paddedVisiblePixels })
            }
            cleanupWaveform()
            return results
        }, sampleRate)
        expect(results[0]).toEqual({
            attackRows: [0, 1999, 2000, 2001],
            dimensions: [
                { width: 128, height: 2000 },
                { width: 128, height: 2000 },
            ],
            mismatchedStripPixels: 0,
            paddedVisiblePixels: 0,
        })
        expect(
            results[1],
            'exact ten-second audio needs one tile and retains its last sample',
        ).toEqual({
            attackRows: [1999],
            dimensions: [{ width: 128, height: 2000 }],
            mismatchedStripPixels: 0,
            paddedVisiblePixels: 0,
        })
    })
}

test('FFT import revokes completed tiles when publishing a later PNG URL fails', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    const result = await page.evaluate(async () => {
        const { createWaveform, cleanupWaveform } = await import('/src/waveform.ts')
        const { getWaveformTilePixels } = await import('/src/waveform/tiles.ts')
        const createUrl = URL.createObjectURL
        const revokeUrl = URL.revokeObjectURL
        const created: string[] = []
        const revoked: string[] = []
        let encoded = 0
        URL.createObjectURL = (blob) => {
            if (blob instanceof Blob && blob.type === 'image/png' && ++encoded === 2)
                throw new Error('PNG URL publication failed')
            const url = createUrl.call(URL, blob)
            created.push(url)
            return url
        }
        URL.revokeObjectURL = (url) => {
            revoked.push(url)
            revokeUrl.call(URL, url)
        }
        let failure = ''
        try {
            const buffer = new OfflineAudioContext(1, 1, 48000).createBuffer(1, 480001, 48000)
            await createWaveform(buffer, 'fft')
        } catch (error) {
            failure = String(error)
        } finally {
            cleanupWaveform()
            URL.createObjectURL = createUrl
            URL.revokeObjectURL = revokeUrl
        }
        return {
            failure,
            encoded,
            created,
            revoked,
            retainedPixels: created.filter((url) => getWaveformTilePixels(url)),
        }
    })
    expect(result.failure).toContain('PNG URL publication failed')
    expect(result.encoded).toBe(2)
    expect(result.created).toHaveLength(1)
    expect(result.revoked).toEqual(result.created)
    expect(result.retainedPixels).toEqual([])
})

test('cancelled BGM import cannot overwrite a replacement or leak partial FFT tiles', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => (window.editorTest.settings.waveform = 'fft'))
    await page.evaluate(trackWaveformTiles, 2)

    await page.keyboard.press('m')
    const dialogs = page.getByRole('dialog')
    const file = dialogs.first().locator('input[type="button"]')
    const firstChooser = page.waitForEvent('filechooser')
    await file.click()
    await (
        await firstChooser
    ).setFiles({ name: 'cancelled.wav', mimeType: 'audio/wav', buffer: wav(10.01) })
    await expect.poll(() => page.evaluate(() => window.bgmImportGate.held)).toBe(true)
    const firstUrl = await page.evaluate(() => window.bgmImportGate.created[0]!)
    await expect(dialogs).toHaveCount(2)

    // Escape dismisses the native dialog without invoking its close button.
    // Cancellation therefore has to work on unmount as well as button clicks.
    await page.keyboard.press('Escape')
    await expect(dialogs).toHaveCount(1)
    const replacementChooser = page.waitForEvent('filechooser')
    await file.click()
    await (
        await replacementChooser
    ).setFiles({ name: 'replacement.wav', mimeType: 'audio/wav', buffer: wav(0.021) })
    await expect(file).toHaveValue(/^00:/)
    await expect(dialogs).toHaveCount(1)
    const replacementDuration = await file.inputValue()

    await page.evaluate(() => window.bgmImportGate.release())
    await expect.poll(() => page.evaluate(() => window.bgmImportGate.revoked)).toContain(firstUrl)
    await expect(file).toHaveValue(replacementDuration)
    await expect(dialogs).toContainText('replacement.wav')
    expect(await page.evaluate(() => window.bgmImportGate.created.length)).toBe(2)
    await confirmBgm(dialogs)
    const result = await page.evaluate(() => {
        const { filename, buffer, waveform } = window.editorTest.history.state.value.bgm
        return {
            filename,
            duration: buffer?.duration,
            images: waveform?.images,
            created: window.bgmImportGate.created,
            revoked: window.bgmImportGate.revoked,
        }
    })
    expect(result.filename).toBe('replacement')
    expect(result.duration).toBeCloseTo(0.021, 3)
    expect(result.images).toEqual([result.created[1]])
    expect(result.revoked).toEqual([firstUrl])
})

test('resetting the chart during BGM import leaves no late waveform URLs', async ({ page }) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => (window.editorTest.settings.waveform = 'fft'))
    await page.evaluate(trackWaveformTiles, 2)

    await page.keyboard.press('m')
    const dialogs = page.getByRole('dialog')
    const chooser = page.waitForEvent('filechooser')
    await dialogs.locator('input[type="button"]').click()
    await (
        await chooser
    ).setFiles({ name: 'cancelled.wav', mimeType: 'audio/wav', buffer: wav(10.01) })
    await expect.poll(() => page.evaluate(() => window.bgmImportGate.held)).toBe(true)
    await page.evaluate(() => {
        window.editorTest.history.resetState(false)
        window.bgmImportGate.release()
    })
    await expect(dialogs).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.bgmImportGate.revoked.length)).toBe(1)
    const result = await page.evaluate(async () => {
        const { getWaveformTilePixels } = await import('/src/waveform/tiles.ts')
        return {
            created: window.bgmImportGate.created,
            revoked: window.bgmImportGate.revoked,
            filename: window.editorTest.history.state.value.bgm.filename,
            hasBuffer: !!window.editorTest.history.state.value.bgm.buffer,
            hasWaveform: !!window.editorTest.history.state.value.bgm.waveform,
            canUndo: window.editorTest.history.canUndo.value,
            retainedPixels: window.bgmImportGate.created.filter((url) =>
                getWaveformTilePixels(url),
            ),
        }
    })
    expect(result.created).toHaveLength(1)
    expect(result.revoked).toEqual(result.created)
    expect(result.retainedPixels).toEqual([])
    expect(result.filename).toBeUndefined()
    expect(result.hasBuffer).toBe(false)
    expect(result.hasWaveform).toBe(false)
    expect(result.canUndo).toBe(false)
})

test('aborting FFT work at its first yield prevents PNG URL publication', async ({ page }) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    const result = await page.evaluate(async () => {
        const { createWaveform } = await import('/src/waveform.ts')
        const controller = new AbortController()
        const createUrl = URL.createObjectURL
        let published = 0
        URL.createObjectURL = (blob) => {
            if (blob instanceof Blob && blob.type === 'image/png') published++
            return createUrl.call(URL, blob)
        }
        let failure = ''
        try {
            // The async function runs synchronously until FFT's first yield.
            const pending = createWaveform(
                new OfflineAudioContext(1, 1, 48000).createBuffer(1, 48000 * 60, 48000),
                'fft',
                controller.signal,
            )
            controller.abort()
            await pending
        } catch (error) {
            failure = error instanceof DOMException ? error.name : String(error)
        } finally {
            URL.createObjectURL = createUrl
        }
        return { failure, published }
    })
    expect(result).toEqual({ failure: 'AbortError', published: 0 })
})

test('closing completed BGM drafts releases only URLs that were never committed', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => (window.editorTest.settings.waveform = 'fft'))
    await page.evaluate(trackWaveformTiles, 0)
    const dialogs = page.getByRole('dialog')

    for (const commit of [false, true]) {
        const bgm = await chooseBgmFile(page, 'draft.wav', wav(0.021))
        if (commit) await confirmBgm(bgm)
        else await bgm.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(dialogs).toHaveCount(0)
    }

    // Reopening and cancelling a dialog must not release the existing chart's
    // waveform. That image is also retained by history while the import is undone.
    await page.keyboard.press('m')
    await expect(dialogs).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(dialogs).toHaveCount(0)
    const result = await page.evaluate(async () => {
        const { history } = window.editorTest
        const images = history.state.value.bgm.waveform!.images
        history.undoState()
        const whileUndone = history.state.value.bgm.filename
        const response = await fetch(images[0]!)
        const bitmap = await createImageBitmap(await response.blob())
        const width = bitmap.width
        bitmap.close()
        history.redoState()
        return {
            created: window.bgmImportGate.created,
            revoked: window.bgmImportGate.revoked,
            images,
            restored: history.state.value.bgm.waveform!.images,
            whileUndone,
            width,
        }
    })
    expect(result.created).toHaveLength(2)
    expect(result.revoked).toEqual([result.created[0]])
    expect(result.images).toEqual([result.created[1]])
    expect(result.restored).toEqual(result.images)
    expect(result.whileUndone).toBeUndefined()
    expect(result.width).toBe(128)
})

test('the file picked again is no step until the setting draws another waveform, which it then applies', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(trackWaveformTiles, 0)
    const pick = async () => {
        await confirmBgm(await chooseBgmFile(page, 'again.wav', wav(0.021)))
        return page.evaluate(() => {
            const { history } = window.editorTest
            const { bgm } = history.state.value
            Reflect.set(window, 'lastStep', Reflect.get(window, 'step'))
            Reflect.set(window, 'step', history.headStep.value)
            return {
                newStep: Reflect.get(window, 'lastStep') !== history.headStep.value,
                images: bgm.waveform?.images ?? [],
                kind: bgm.waveform?.kind,
                created: window.bgmImportGate.created.length,
                revoked: window.bgmImportGate.revoked.length,
            }
        })
    }
    await page.evaluate(() => (window.editorTest.settings.waveform = 'off'))
    expect(await pick()).toMatchObject({ newStep: true, images: [], created: 0 })
    expect(await pick()).toMatchObject({ newStep: false, images: [], created: 0 })
    // The setting now draws FFT: the pick brings that waveform, as a step.
    await page.evaluate(() => (window.editorTest.settings.waveform = 'fft'))
    const drawn = await pick()
    expect(drawn).toMatchObject({ newStep: true, kind: 'fft', created: 1, revoked: 0 })
    // Picked again, it keeps that waveform and draws none.
    const again = await pick()
    expect(again).toMatchObject({ newStep: false, images: drawn.images, created: 1, revoked: 0 })
})

test('Offset moves the whole chart without audio and preserves fractional milliseconds', async ({
    page,
}) => {
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => {
        const { history, fixtures, settings } = window.editorTest
        history.resetState(false, fixtures.interaction, 0.0041, { sourceName: 'offset.json' })
        settings.showSidebar = true
        settings.propertiesCollapsed = ['tool']
    })
    await expect(page.locator('#workspace-panel-properties')).toBeVisible()
    await chooseOffset(page)
    const field = offsetField(page)
    await expect(field).toHaveValue('4.1')
    const read = () =>
        page.evaluate(() => {
            const { bgm, store } = window.editorTest.history.state.value
            return {
                offset: bgm.offset,
                beats: [...store.slides.note.values()].flat().map((note) => note.beat),
            }
        })
    const before = await read()
    expect(before.beats.length).toBeGreaterThan(0)
    await field.fill('-4095')
    await field.press('Escape')
    await expect(field).toHaveValue('4.1')
    await field.fill('')
    await field.press('Enter')
    await expect(field).toHaveValue('4.1')
    await field.fill('-15.375')
    await field.press('Enter')
    expect(await read()).toEqual({ ...before, offset: -0.015375 })
    await page.keyboard.press('ControlOrMeta+z')
    await expect(field).toHaveValue('4.1')
    expect(await read()).toEqual(before)
    await field.fill('4.10')
    await field.press('Enter')
    await page.keyboard.press('y')
    await expect(field).toHaveValue('-15.375')
})

test.describe('Offset on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

    test('choosing Offset again opens the field when Properties is hidden', async ({ page }) => {
        await page.goto('/')
        await expect(page.locator('canvas.editor-chart')).toBeVisible()
        await page.evaluate(installEditorFixture)
        const toolbar = page.locator('[data-editor-toolbar]')
        const offset = toolbar.getByTitle('Offset', { exact: true })
        await toolbar.getByTitle('Play', { exact: true }).tap()
        await offset.tap()
        await expect(offset).toHaveAttribute('aria-pressed', 'true')
        await offset.tap()
        await toolbar.locator('[popover]').getByTitle('Offset', { exact: true }).tap()
        const field = offsetField(page)
        await field.fill('4.1')
        await page.getByRole('button', { name: 'Close', exact: true }).tap()
        await expect(field).toHaveCount(0)
        expect(await page.evaluate(() => window.editorTest.history.state.value.bgm.offset)).toBe(
            0.0041,
        )
    })
})

test('a BGM longer than 90 minutes is refused before decoding, and the BGM is unchanged', async ({
    page,
}) => {
    await page.addInitScript(() => {
        const decoded: number[] = []
        ;(window as unknown as { decoded: number[] }).decoded = decoded
        const decode = BaseAudioContext.prototype.decodeAudioData
        BaseAudioContext.prototype.decodeAudioData = function (...args) {
            decoded.push(args[0].byteLength)
            return Reflect.apply(decode, this, args) as Promise<AudioBuffer>
        }
    })
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    // A silent MPEG 2.5 stream at 8 kbps: 72-byte frames of 0.072 s, 90 minutes and a second.
    const frames = 75_020
    const mp3 = Buffer.alloc(frames * 72)
    for (let i = 0; i < frames; i++) mp3.set([0xff, 0xe3, 0x18, 0xc0], i * 72)

    await page.keyboard.press('m')
    const modal = page.getByRole('dialog')
    const choosing = page.waitForEvent('filechooser')
    await modal.locator('input[type="button"]').click()
    await (await choosing).setFiles({ name: 'long.mp3', mimeType: 'audio/mpeg', buffer: mp3 })
    await expect(
        page.getByText(said(en.modals.loading.audioMayBeTooLong, BGM_MAX_MINUTES)),
    ).toBeVisible()
    expect(
        await page.evaluate(() => (window as unknown as { decoded: number[] }).decoded),
    ).not.toContain(mp3.length)
    expect(await page.evaluate(() => window.editorTest.history.state.value.bgm.buffer)).toBe(
        undefined,
    )
})
