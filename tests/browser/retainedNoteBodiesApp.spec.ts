import { expect, test, type Page } from '@playwright/test'
import type { EditorDrawContext } from '../../src/editor/canvas/types'
import type { Entity } from '../../src/state/entities'
import { setup } from './crossStageSlide'
import { installCanvasCounters, installEditorFixture, settle, useTool } from './editorFixture'

type Scene = {
    model: unknown[]
    selected: unknown[]
    hovered: unknown[]
    preview: unknown[] | null
    previewTypes: string[]
    previewKind: 'slides' | 'scene' | 'none'
    names: unknown[]
    renderedNames: unknown[]
    active: boolean
    canUndo: boolean
    ghosts: number
    attempts: number
    accepted: number
    bodies: number
    width: number
    height: number
    pixels: string
    png: string
}
declare global {
    interface Window {
        noteBodyAppProbe: {
            attempts: number
            accepted: number
            bodies: number
            names: unknown[]
            renderedNames: unknown[]
            active: boolean
            capture: () => Promise<Scene>
        }
    }
}

const prepare = async (page: Page, disabled: boolean, layout: 'basic' | 'composed') => {
    await page.addInitScript(installCanvasCounters)
    await page.addInitScript((disabled) => {
        const install = window.installEditorRendering!
        window.installEditorRendering = (rendering) => {
            install(rendering)
            const original = rendering.WebGLDrawContext.prototype.createNoteBodies
            rendering.WebGLDrawContext.prototype.createNoteBodies = function (...args) {
                const probe = window.noteBodyAppProbe
                if (probe) probe.attempts++
                if (disabled) return undefined
                const result = original.apply(this, args)
                if (probe && result) {
                    probe.accepted++
                    probe.bodies += result.count
                }
                return result
            }
        }
    }, disabled)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
    await page.evaluate(async () => {
        const { history, view } = window.editorTest
        const { EventAnnotations } = await import('/src/editor/canvas/eventAnnotations.ts')
        const { previewSlides, isScenePreview, sceneState } =
            await import('/src/editor/sceneState.ts')
        const { isViewRecentlyActive } = await import('/src/editor/view.ts')
        const { getDrawContext, WebGLDrawContext } = window.editorRendering
        const owner = (entity: Entity): unknown =>
            entity.type === 'connector'
                ? { type: entity.type, head: owner(entity.head), tail: owner(entity.tail) }
                : {
                      type: entity.type,
                      beat: entity.beat,
                      ...('left' in entity ? { left: entity.left, size: entity.size } : {}),
                      ...('stageId' in entity ? { stageId: entity.stageId } : {}),
                      ...('groupId' in entity ? { groupId: entity.groupId } : {}),
                  }
        const notes = (state: typeof history.state.value) =>
            [...state.store.slides.note.values()]
                .flat()
                .map(
                    ({ hitbox: _hitbox, useInfoOf: _useInfoOf, slideId: _slideId, ...note }) =>
                        note,
                )
        let layer: EditorDrawContext['names']
        const probe: Window['noteBodyAppProbe'] = (window.noteBodyAppProbe = {
            attempts: 0,
            accepted: 0,
            bodies: 0,
            names: [] as unknown[],
            renderedNames: [] as unknown[],
            active: false,
            capture: async () => {
                const canvas = document.querySelector<HTMLCanvasElement>('canvas.editor-chart')!
                if (!(canvas.getContext('webgl2') instanceof WebGL2RenderingContext))
                    throw new Error('Full editor parity requires the intended WebGL 2 context')
                const ctx = getDrawContext(canvas)
                const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
                let pixels = ''
                for (let i = 0; i < data.length; i += 24576)
                    pixels += btoa(String.fromCharCode(...data.subarray(i, i + 24576)))
                const preview = previewSlides.value
                const shown =
                    preview?.state ?? (isScenePreview.value ? sceneState.value : undefined)
                return {
                    model: notes(history.state.value),
                    selected: history.state.value.selectedEntities.map(owner),
                    hovered: view.entities.hovered.map(owner),
                    preview: shown ? notes(shown) : null,
                    previewKind: preview ? 'slides' : isScenePreview.value ? 'scene' : 'none',
                    previewTypes: preview
                        ? [...new Set([...preview.entities].map((entity) => entity.type))].sort()
                        : shown
                          ? [
                                ...new Set(
                                    [
                                        ...shown.store.slides.note.values(),
                                        ...shown.store.slides.connector.values(),
                                    ]
                                        .flat()
                                        .map((entity) => entity.type),
                                ),
                            ].sort()
                          : [],
                    names: probe.names,
                    renderedNames: probe.renderedNames,
                    active: isViewRecentlyActive.value,
                    canUndo: history.canUndo.value,
                    ghosts: view.entities.creating.length,
                    attempts: probe.attempts,
                    accepted: probe.accepted,
                    bodies: probe.bodies,
                    width: canvas.width,
                    height: canvas.height,
                    pixels,
                    png: canvas.toDataURL().split(',')[1]!,
                }
            },
        })
        const begin = EventAnnotations.prototype.beginFrame
        EventAnnotations.prototype.beginFrame = function (context, ...args) {
            layer = context.names
            probe.renderedNames = []
            probe.active = context.recentlyActive
            return begin.call(this, context, ...args)
        }
        const end = EventAnnotations.prototype.endFrame
        EventAnnotations.prototype.endFrame = function (...args) {
            const result = end.apply(this, args)
            probe.names =
                layer?.names.map(({ owner: entity, ...name }) => ({
                    ...name,
                    owner: owner(entity),
                })) ?? []
            return result
        }
        const draw = WebGLDrawContext.prototype.drawNameSprite
        WebGLDrawContext.prototype.drawNameSprite = function (source, x, y) {
            if (
                this.canvas instanceof HTMLCanvasElement &&
                this.canvas.classList.contains('editor-chart')
            )
                probe.renderedNames.push({
                    label: window.editorLabels.get(source),
                    x,
                    y,
                    alpha: this.globalAlpha,
                })
            return draw.call(this, source, x, y)
        }
    })
    await setup(page, layout)
    await page.evaluate(async () => {
        const { settings, view } = window.editorTest
        settings.showStageName = true
        settings.showGroupName = true
        settings.nameContrast = true
        settings.showOtherObjects = true
        settings.width = 24
        settings.pps = 120
        view.lastActive = -Infinity
        await document.fonts.ready
    })
    await useTool(page, 'select')
    await page.mouse.move(2, 2)
    await page.evaluate(() => {
        window.editorTest.view.lastActive = -Infinity
        // A frame of the previous chart can put these notes in different
        // atlas slots. Start both paths with an empty atlas at the final zoom.
        document.querySelector('canvas.editor-chart')!.dispatchEvent(new Event('renderingready'))
    })
    await settle(page)
}

const run = async (page: Page, disabled: boolean, layout: 'basic' | 'composed') => {
    await prepare(page, disabled, layout)
    const capture = () => page.evaluate(() => window.noteBodyAppProbe.capture())
    const idle = await capture()
    const target = await page.evaluate(async () => {
        const { history, view, settings } = window.editorTest
        const { createComposedLayout } = await import('/src/editor/composed.ts')
        const note = [...history.state.value.store.slides.note.values()]
            .flat()
            .find((note) => note.beat === 2)!
        const position =
            view.layout === 'composed'
                ? createComposedLayout(history.state.value).notePosition(note)
                : note
        return {
            ...window.editorTest.point(position.left + position.size / 2, note.beat),
            lane: view.w / settings.width,
        }
    })
    await page.mouse.click(target.x, target.y)
    await page.evaluate(() => {
        window.editorTest.view.lastActive = Infinity
    })
    await settle(page)
    const active = await capture()
    expect(active.selected.some((value) => (value as { beat: number }).beat === 2)).toBe(true)
    expect(active.hovered.some((value) => (value as { beat: number }).beat === 2)).toBe(true)
    await page.mouse.down()
    await page.mouse.move(target.x + target.lane * 2, target.y, { steps: 4 })
    await page.evaluate(() => {
        window.editorTest.view.lastActive = Infinity
    })
    await settle(page)
    const held = await capture()
    expect(held.previewTypes).toEqual(['connector', 'note'])
    expect(held.previewKind).toBe(layout === 'basic' ? 'slides' : 'scene')
    expect(held.ghosts).toBeGreaterThan(0)
    expect(held.model).toEqual(idle.model)
    expect(held.preview).not.toEqual(idle.model)
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.evaluate(() => {
        window.editorTest.view.lastActive = Infinity
    })
    await settle(page)
    const cancelled = await capture()
    expect(cancelled.preview).toBeNull()
    expect(cancelled.ghosts).toBe(0)
    expect(cancelled.model).toEqual(idle.model)
    await page.mouse.move(target.x, target.y)
    await page.mouse.down()
    await page.mouse.move(target.x + target.lane * 2, target.y, { steps: 4 })
    await settle(page)
    const beforeCommit = await page.evaluate(() => window.noteBodyAppProbe.capture())
    expect(beforeCommit.preview).toEqual(held.preview)
    await page.mouse.up()
    await page.evaluate(() => {
        window.editorTest.view.lastActive = Infinity
    })
    await settle(page)
    const committed = await capture()
    expect(committed.preview).toBeNull()
    expect(committed.ghosts).toBe(0)
    expect(committed.model).toEqual(held.preview)
    expect(committed.canUndo).toBe(true)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('z')
    await page.evaluate(() => {
        window.editorTest.view.lastActive = Infinity
    })
    await settle(page)
    const undo = await capture()
    expect(undo.model).toEqual(idle.model)
    expect(undo.canUndo).toBe(false)
    expect(idle.active).toBe(false)
    expect(active.active).toBe(true)
    expect(undo.attempts).toBeGreaterThan(0)
    expect(undo.accepted).toBe(disabled ? 0 : undo.attempts)
    if (!disabled) expect(undo.bodies).toBeGreaterThan(0)
    return { idle, active, held, cancelled, committed, undo }
}

for (const layout of ['basic', 'composed'] as const) {
    test(`retained note bodies match immediate editor scenes in ${layout}`, async ({
        browser,
    }, testInfo) => {
        const records = []
        const errors: string[] = []
        for (const disabled of [true, false]) {
            const context = await browser.newContext({
                baseURL: testInfo.project.use.baseURL,
                viewport: { width: 1000, height: 900 },
                deviceScaleFactor: 1,
            })
            const page = await context.newPage()
            page.on('pageerror', (error) => errors.push(error.message))
            try {
                records.push(await run(page, disabled, layout))
            } finally {
                await context.close()
            }
        }
        expect(errors).toEqual([])
        const [control, candidate] = records
        for (const name of ['idle', 'active', 'held', 'cancelled', 'committed', 'undo'] as const) {
            const a = control![name],
                b = candidate![name]
            const semantic = ({
                pixels: _pixels,
                png: _png,
                attempts: _attempts,
                accepted: _accepted,
                bodies: _bodies,
                ...scene
            }: Scene) => scene
            expect([a.width, a.height]).toEqual([964, 876])
            expect(
                semantic(b),
                `${layout}/${name}: exact state, ordered name queue, and name sprite submission`,
            ).toEqual(semantic(a))
            if (name === 'active')
                expect(
                    a.names.length,
                    `${layout}/${name}: names oracle is nonempty`,
                ).toBeGreaterThan(0)

            const expected = Buffer.from(a.pixels, 'base64')
            const actual = Buffer.from(b.pixels, 'base64')
            if (actual.equals(expected)) continue
            for (const [title, image] of [
                ['control', a],
                ['candidate', b],
            ] as const)
                await testInfo.attach(`${name}-${title}`, {
                    body: Buffer.from(image.png, 'base64'),
                    contentType: 'image/png',
                })
            const byte = actual.findIndex((value, i) => expected[i] !== value)
            const pixel = Math.floor(byte / 4)
            throw new Error(
                `${layout}/${name}: pixel ${pixel % a.width}, ${Math.floor(pixel / a.width)}, channel ${byte % 4}: expected ${expected[byte]}, got ${actual[byte]}`,
            )
        }
    })
}
