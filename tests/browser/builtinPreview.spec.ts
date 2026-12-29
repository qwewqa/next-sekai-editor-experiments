import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import type { Chart } from '../../src/chart'
import { buildCharts } from './builtinChart'
import { openEditor, settle } from './editorFixture'

// The preview with the Built-in skin, particle and background for reference charts:
// every note type, the flick directions, slides and guides, the eight styles and the lane and
// judgment line colors, at a desktop and a phone size in both themes, with the far end of the lane
// in the first shot. With SHOTS_DIR set the shots are saved there; either way each must show
// something other than the empty stage.
const shotsDir = process.env.SHOTS_DIR
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const builtinAll = Object.fromEntries(
    ['skin', 'particle', 'background', 'effect'].map((type) => [type, { source: 'builtin' }]),
)

const sizes = {
    desktop: { width: 1600, height: 1000, scale: 1, dock: 720 },
    phone: { width: 390, height: 844, scale: 3, dock: 330 },
} as const
// A chart's shots: the far end of the lane first, then the notes coming down to the line.
const times: Record<string, number[]> = {
    types: [1.6, 2.95, 4.5],
    slides: [1.6, 3.6, 7.8],
    styles: [1.6, 3.2, 5.5],
    // Halfway to Red, on Red, halfway to Blue and on Blue.
    colors: [1, 2, 3, 4],
}

for (const [size, { width, height, scale, dock }] of Object.entries(sizes))
    test.describe(size, () => {
        test.use({ viewport: { width, height }, deviceScaleFactor: scale })

        for (const theme of ['light', 'dark'] as const)
            test(`Built-in charts in the ${theme} theme`, async ({ page }) => {
                const urls: string[] = []
                page.on('request', (request) => urls.push(new URL(request.url()).pathname))
                await page.addInitScript((builtin) => {
                    localStorage.setItem(
                        'sonolus-next-sekai-editor.previewAssets',
                        JSON.stringify(builtin),
                    )
                }, builtinAll)
                await openEditor(page)
                await page.evaluate(buildCharts)
                await page.evaluate(
                    ({ theme, dock }) => {
                        const s = window.editorTest.settings
                        s.theme = theme
                        s.showPreview = true
                        s.previewControls = 'collapsed'
                        s.previewShowEffects = false
                        s.previewNoteSpeed = 10
                        // A changing clock or combo would make a blank chart pass.
                        s.previewShowCombo = false
                        s.previewShowTime = false
                        s.previewPosition = 'top'
                        s.topDockHeight = dock
                    },
                    { theme, dock } as const,
                )
                const viewport = page.locator('.preview-viewport').first()
                await expect(viewport.locator('canvas').first()).toBeVisible()
                // Wait for the images to decode. The particle starts loading after the skin.
                await expect
                    .poll(() =>
                        page.evaluate(async () => {
                            const { assetSession } = await import('/src/preview/assets/index.ts')
                            const { skin, particle, background } = assetSession.slots
                            return [skin, particle, background].map(
                                (slot) => slot.value.status?.active,
                            )
                        }),
                    )
                    .toEqual(['builtin', 'builtin', 'builtin'])

                for (const [chartName, shotTimes] of Object.entries(times))
                    await test.step(chartName, async () => {
                        await page.evaluate((name) => {
                            const { __charts } = window as unknown as {
                                __charts: Record<string, Chart>
                            }
                            window.editorTest.show(__charts[name]!, 0)
                        }, chartName)
                        // show starts the cursor at 100 seconds, well past the last note.
                        await settle(page)
                        const empty = await viewport.screenshot()
                        let previous: Buffer | undefined
                        for (const [index, time] of shotTimes.entries()) {
                            await page.evaluate(
                                (time) => (window.editorTest.view.cursorTime = time),
                                time,
                            )
                            await settle(page)
                            const shot = await viewport.screenshot({
                                path: shotsDir
                                    ? `${shotsDir}/${chartName}-${size}-${theme}-${index}.png`
                                    : undefined,
                            })
                            expect(shot.equals(empty), `empty at ${time}s`).toBe(false)
                            if (previous)
                                expect(shot.equals(previous), `unchanged at ${time}s`).toBe(false)
                            previous = shot
                        }
                    })

                // The Built-in set is in use, and Default was never asked for.
                expect(urls).toEqual(
                    expect.arrayContaining([
                        '/builtin/skin.scp',
                        '/builtin/particle.scp',
                        '/builtin/background.scp',
                    ]),
                )
                expect(urls.filter((url) => url.startsWith('/resource/'))).toEqual([])
            })
    })
