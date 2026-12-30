import { expect, test } from '@playwright/test'
import type { Sprite } from '../../src/preview/skin'
import { openEditor } from './editorFixture'

test('the foreground target filters minified sprites without blending their neighbors', async ({
    page,
}) => {
    await page.route('**/__preview-filter', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
    )
    await page.goto('/__preview-filter')
    const frames = await page.evaluate(async () => {
        const { createPreviewRenderer } = await import('/src/preview/gl.ts')
        const { toSpriteUv } = await import('/src/preview/skin.ts')
        const { decodeAtlas } = await import('/src/preview/decodeAtlas.ts')

        // One red texel in each 4x4 block, with green outside the sprite.
        const image = new ImageData(64, 64)
        for (let y = 0; y < 64; y++)
            for (let x = 0; x < 64; x++) {
                const i = (y * 64 + x) * 4
                if (x < 8 || x > 40 || y < 8 || y > 40) image.data[i + 1] = 255
                else if (x % 4 === 2 && y % 4 === 2) image.data[i] = 255
                image.data[i + 3] = 255
            }
        const bitmap = await createImageBitmap(image)
        const source = new OffscreenCanvas(64, 64)
        source.getContext('2d')!.putImageData(image, 0, 0)
        const png = await source.convertToBlob({ type: 'image/png' })
        const reduced = await decodeAtlas(new Uint8Array(await png.arrayBuffer()), 32)

        const renderer = createPreviewRenderer(new OffscreenCanvas(8, 8), false)
        const full = {
            tl: { x: -1, y: 1 },
            tr: { x: 1, y: 1 },
            bl: { x: -1, y: -1 },
            br: { x: 1, y: -1 },
        }
        const rotated = {
            tl: { x: 0, y: 0.85 },
            tr: { x: 0.85, y: 0 },
            bl: { x: -0.85, y: 0 },
            br: { x: 0, y: -0.85 },
        }
        const draw = (sprite: Sprite, quad = full) => {
            renderer.begin(8, 8)
            renderer.draw(sprite, quad, [0], 1)
            renderer.flush()
            return Array.from(renderer.readPixels('frame', 0, 0, 8, 8))
        }
        // The two inset edges of the sprite are 32 texels apart. A single tap at
        // the center of each screen pixel lands exactly on a red texel.
        const sprite = toSpriteUv(8, 8, 33, 33, 64, 64)
        const small = toSpriteUv(8, 8, 5, 5, 64, 64)
        try {
            renderer.setTexture(0, bitmap, true)
            renderer.setTexture(1, bitmap, false)
            const single = draw(sprite)
            const magnifiedOff = draw(small)
            renderer.setRenderTarget({ width: 8, height: 8, antialias: true })
            const filtered = draw(sprite)
            const row = draw(toSpriteUv(8, 10, 33, 1, 64, 64))
            const magnifiedOn = draw(small)
            const pixelArt = draw({ ...small, texture: 1 })
            const tilted = draw(sprite, rotated)
            renderer.setRenderTarget({ width: 8, height: 8, antialias: false })
            const restored = draw(sprite)
            renderer.setTexture(0, reduced, true)
            renderer.setRenderTarget({ width: 8, height: 8, antialias: true })
            // A two-texel gutter keeps the reduced atlas clear of its green neighbor.
            const decoded = draw(toSpriteUv(10, 10, 29, 29, 64, 64), rotated)
            return {
                single,
                magnifiedOff,
                filtered,
                row,
                magnifiedOn,
                pixelArt,
                tilted,
                decoded,
                size: [reduced.width, reduced.height],
                restored,
            }
        } finally {
            renderer.dispose()
            bitmap.close()
            reduced.close()
        }
    })
    const channel = (pixels: number[], index: number) => pixels.filter((_, i) => i % 4 === index)
    expect(new Set(channel(frames.single, 0))).toEqual(new Set([255]))
    // Averaging one red texel over 4x4 or 4x1 taps gives 255/16 or 255/4.
    for (const [pixels, red] of [
        [frames.filtered, 16],
        [frames.row, 64],
    ] as const)
        expect(Math.max(...channel(pixels, 0).map((n) => Math.abs(n - red)))).toBeLessThanOrEqual(1)
    expect(frames.restored).toEqual(frames.single)
    expect(frames.magnifiedOn).toEqual(frames.magnifiedOff)
    expect(new Set(channel(frames.pixelArt, 0))).toEqual(new Set([0, 255]))
    expect(frames.size).toEqual([32, 32])
    for (const pixels of [frames.tilted, frames.decoded]) {
        expect(Math.max(...channel(pixels, 3))).toBe(255)
        expect(Math.max(...channel(pixels, 1))).toBe(0)
    }
})

test('Export Video uses its own Antialiasing setting', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem(
            'sonolus-next-sekai-editor.previewAssets',
            JSON.stringify(
                Object.fromEntries(
                    ['skin', 'particle', 'background', 'effect'].map((type) => [
                        type,
                        { source: 'builtin' },
                    ]),
                ),
            ),
        )
    })
    await openEditor(page)
    await page.evaluate(() => window.editorTest.show(window.editorTest.fixtures.notes))
    for (const antialias of [true, false]) {
        const result = await page.evaluate((antialias) => {
            window.editorTest.settings.previewAntialias = !antialias
            return window.editorTest.exportVideo({
                parityAt: 0,
                settings: { frames: 3, antialias },
            })
        }, antialias)
        expect(result.error).toBeUndefined()
        expect(result.phase).toBe('ready')
        expect(result.maxError).toBeLessThanOrEqual(1)
    }
})
