import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import type { VideoFormat } from '../../src/exportVideo/codecs'
import { pcm16Wav } from '../helpers/wav'
import { installEditorFixture } from './editorFixture'
import {
    openVideoDialog,
    shortVideoClip,
    videoDialog,
    videoExportButton,
    videoPhase,
} from './exportVideoDialog'
import { wav } from './levelInfoFiles'
import { resource } from './previewResourceFixture'

// Without a save picker, the file is staged in OPFS until Download. The clips with sound use
// WebM. Without sound, Automatic can use MP4 if the H.264 trial succeeds.
const frameRate = 30
const threeSeconds = 3 * frameRate

test.skip(({ browserName }) => browserName !== 'firefox', 'Firefox behaviour')

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        Reflect.deleteProperty(window, 'showSaveFilePicker')
    })
    await page.route('**/resource/skin.scp*', (route) => route.fulfill({ body: resource('skins') }))
    await page.route('**/resource/particle.scp*', (route) =>
        route.fulfill({ body: resource('particles') }),
    )
    await page.goto('/')
    await page.evaluate(installEditorFixture)
    await page.evaluate(() => window.editorTest.show(window.editorTest.fixtures.notes))
})

/** Decodes a WAV file as the editor does for a BGM and makes it the chart's BGM. */
const setBgm = (page: Page, bytes: number[]) =>
    page.evaluate(async (bytes) => {
        const { decodeBgmData } = await import('/src/editor/media/heldBgm.ts')
        const decoded = await decodeBgmData(new Uint8Array(bytes).buffer)
        const { history } = window.editorTest
        history.replaceState({ ...history.state.value, bgm: { offset: 0, ...decoded } })
    }, bytes)

const openClip = async (
    page: Page,
    {
        frames = threeSeconds,
        format = 'webm',
    }: { frames?: number; format?: 'automatic' | 'webm' } = {},
) => {
    const dialog = await openVideoDialog(page, { production: true })
    await shortVideoClip(page, frames / frameRate)
    await dialog.locator('[data-export-advanced]').click()
    await dialog.getByRole('combobox', { name: 'Format', exact: true }).selectOption(format)
    return dialog
}

const finish = async (page: Page, testInfo: TestInfo, format: VideoFormat = 'webm') => {
    const dialog = videoDialog(page)
    // Export waits for the trial encodes, which are slow while other tests encode.
    await expect(videoExportButton(page)).toBeEnabled({ timeout: 60_000 })
    await videoExportButton(page).click()
    await expect.poll(() => videoPhase(page), { timeout: 150_000 }).toBe('ready')
    const downloading = page.waitForEvent('download')
    await dialog.locator('[data-export-download]').click()
    const download = await downloading
    const extension = '.' + format
    expect(download.suggestedFilename().endsWith(extension)).toBe(true)
    const path = testInfo.outputPath('export' + extension)
    await download.saveAs(path)
    const bytes = await readFile(path)
    // The download comes from the staged file, not a fallback held in memory.
    const staged = await page.evaluate(async (extension) => {
        const directory = await (
            await navigator.storage.getDirectory()
        ).getDirectoryHandle('export-video')
        const sizes: number[] = []
        for await (const [name, handle] of directory.entries())
            if (name.endsWith(extension) && handle.kind === 'file')
                sizes.push((await (handle as FileSystemFileHandle).getFile()).size)
        return sizes
    }, extension)
    expect(staged).toEqual([bytes.length])
    const media = await page.evaluate(
        async (bytes) => {
            const { readTracks } = await import('/tests/helpers/readVideo.ts')
            return readTracks(bytes)
        },
        [...bytes],
    )
    await dialog.locator('[data-export-close]').click()
    await expect(dialog).toHaveCount(0)
    expect(media.format).toBe(format === 'mp4' ? 'MP4' : 'WebM')
    return media
}

type Media = Awaited<ReturnType<typeof finish>>

const expectVideo = (media: Media, frames = threeSeconds) => {
    expect(media.videoCodec).toBe(media.format === 'MP4' ? 'avc' : 'vp9')
    expect(media.width).toBe(1280)
    expect(media.height).toBe(720)
    expect(media.frames).toBe(frames)
    expect(media.firstVideo).toBe(0)
    // WebM timestamps are whole milliseconds.
    expect(Math.abs(media.videoEnd - frames / frameRate)).toBeLessThan(0.0011)
    if (media.format === 'WebM') {
        // Firefox's VP9 encoder converts with BT.601 limited range.
        expect(media.colorSpace).toMatchObject({ matrix: 'smpte170m', fullRange: false })
    } else {
        expect(['bt709', 'smpte170m']).toContain(media.colorSpace?.matrix)
        expect(typeof media.colorSpace?.fullRange).toBe('boolean')
    }
}

const expectAudio = (media: Media, frames = threeSeconds) => {
    expect(media.trackCount).toBe(2)
    expect(media.audio?.codec).toBe('opus')
    // The sound runs to the clip's end, then less than one 20 ms packet of padding.
    const over = media.audio!.end - frames / frameRate
    expect(over).toBeGreaterThan(-0.0011)
    expect(over).toBeLessThan(0.0211)
}

test.describe('Export Video on Firefox', () => {
    test.setTimeout(240_000)

    test('a chart with a BGM exports a WebM with VP9 video and Opus sound', async ({
        page,
    }, testInfo) => {
        await setBgm(page, [...wav(12)])
        const dialog = await openClip(page)
        await dialog.getByRole('switch', { name: 'SFX' }).click()
        await expect(dialog.getByRole('switch', { name: 'BGM', exact: true })).toBeChecked()
        const media = await finish(page, testInfo)
        expectVideo(media)
        expectAudio(media)
        expect(media.audio?.peak).toBeGreaterThan(0.05)
    })

    test('a chart with no BGM exports its sound effects as the audio track', async ({
        page,
    }, testInfo) => {
        const dialog = await openClip(page)
        const bgm = dialog.getByRole('switch', { name: 'BGM', exact: true })
        await expect(bgm).toBeDisabled()
        await expect(bgm).not.toBeChecked()
        await expect(dialog.getByRole('switch', { name: 'SFX' })).toBeChecked()
        const media = await finish(page, testInfo)
        expectVideo(media)
        expectAudio(media)
        expect(media.audio?.peak).toBeGreaterThan(0.01)
    })

    test('a chart whose BGM is a silent file exports a silent audio track', async ({
        page,
    }, testInfo) => {
        await setBgm(page, [...pcm16Wav(8000, 12 * 8000)])
        // At 32 frames, the Opus packets end less than the pre-skip after the clip.
        const dialog = await openClip(page, { frames: 32 })
        await dialog.getByRole('switch', { name: 'SFX' }).click()
        await expect(dialog.getByRole('switch', { name: 'BGM', exact: true })).toBeChecked()
        const media = await finish(page, testInfo)
        expectVideo(media, 32)
        expectAudio(media, 32)
        expect(media.audio?.peak).toBeLessThan(1e-4)
    })

    test('Automatic uses the available format without an audio track when BGM and SFX are off', async ({
        page,
    }, testInfo) => {
        const dialog = await openClip(page, { format: 'automatic' })
        await expect(dialog.getByRole('switch', { name: 'BGM', exact: true })).toBeDisabled()
        await dialog.getByRole('switch', { name: 'SFX' }).click()
        await expect(dialog.getByRole('switch', { name: 'SFX' })).not.toBeChecked()
        await expect(videoExportButton(page)).toBeEnabled({ timeout: 60_000 })
        const mp4 = dialog
            .getByRole('combobox', { name: 'Format', exact: true })
            .getByRole('option', { name: 'MP4' })
        const format = (await mp4.isEnabled()) ? 'mp4' : 'webm'
        await expect(dialog.locator('[data-export-summary]')).toContainText(
            format === 'mp4' ? 'MP4' : 'WebM',
        )
        const media = await finish(page, testInfo, format)
        expectVideo(media)
        expect(media.trackCount).toBe(1)
        expect(media.audio).toBeUndefined()
    })
})
