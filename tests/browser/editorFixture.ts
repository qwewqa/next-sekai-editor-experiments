import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import type { Chart } from '../../src/chart'
import type { GroupId } from '../../src/chart/groups'
import type { NoteObject } from '../../src/chart/note'
import type { StageId } from '../../src/chart/stages'
import type { PlatformOverride } from '../../src/platform/detect'
import type { FilePickerChoice } from '../../src/platform/filePicker'
import type { Entity } from '../../src/state/entities'
import { AGREED, AGREEMENT_KEY } from '../helpers/agreement'

export const isMac = process.platform === 'darwin'
export const modKey = isMac ? 'Meta' : 'Control'
export const lineStartKey = isMac ? 'Meta+ArrowLeft' : 'Home'
export const lineEndKey = isMac ? 'Meta+ArrowRight' : 'End'

// Selects and shortcuts follow the platform reported by the browser.
export const useKeyboardPlatform = (page: Page, platform: 'Linux' | 'MacIntel') =>
    page.addInitScript((name) => {
        Object.defineProperty(navigator, 'platform', { get: () => name })
        if ('userAgentData' in navigator)
            Object.defineProperty(navigator, 'userAgentData', { get: () => undefined })
    }, platform)

/** SwiftShader performance advisory noise (never suppresses real WebGL errors). */
export const isSwiftShaderPerfNoise = (text: string) =>
    /GL Driver Message\b.*\bPerformance\b/.test(text)

type BriefEntity = { type: string; beat: number; left?: number; size?: number }

declare global {
    interface Window {
        editorFrames: { chart: number; overlay: number }
        /** The text and colour each detached render surface shows, such as a name sprite. */
        editorLabels: WeakMap<object, { text: string; color: string }>
        /** The real GPU drawing API, available to semantic rendering probes. */
        editorRenderingReady: Promise<typeof import('../../src/rendering/context')>
        editorRendering: typeof import('../../src/rendering/context')
        installEditorRendering?: (rendering: typeof import('../../src/rendering/context')) => void
        editorTest: {
            exportVideo: (typeof import('../../src/editor/exportVideo/test'))['exportVideoTest']
            history: typeof import('../../src/history')
            store: typeof import('../../src/history/store')
            historySteps: typeof import('../helpers/historySteps')
            settings: (typeof import('../../src/settings'))['settings']
            view: (typeof import('../../src/editor/view'))['view']
            nextTick: (typeof import('vue'))['nextTick']
            /** Imports an app module as the page loaded it, sharing its state. */
            appImport: <T>(pathname: string) => Promise<T>
            fixtures: { interaction: Chart; notes: Chart; connectors: Chart; events: Chart }
            show: (chart: Chart, time?: number) => void
            addWaveform: () => Promise<void>
            point: (lane: number, beat: number) => { x: number; y: number }
            snapshot: () => {
                notes: BriefEntity[]
                selected: BriefEntity[]
                hovered: BriefEntity[]
                creating: BriefEntity[]
            }
        }
    }
}

// Observe the renderer's drawing calls without adding application test hooks or
// readbacks. Native 2D remains available for independent SVG/reference rasters.
export const installCanvasCounters = (legacyCanvas = false) => {
    // The Vite app loads more modules than the browser's default 250-entry
    // resource timing buffer. Retain their URLs for fixtures that must import
    // the same reactive module instances, including any HMR timestamps.
    performance.setResourceTimingBufferSize(5000)
    window.editorFrames = { chart: 0, overlay: 0 }
    const count = (ctx: { canvas: object }) => {
        if (!(ctx.canvas instanceof HTMLCanvasElement)) return
        if (ctx.canvas.classList.contains('editor-chart')) window.editorFrames.chart++
        if (ctx.canvas.classList.contains('editor-overlay')) window.editorFrames.overlay++
    }
    // Names are drawn once onto sprites and copied from there; remember what each shows.
    window.editorLabels = new WeakMap()
    const observe = (prototype: typeof CanvasRenderingContext2D.prototype, nativeClears = true) => {
        if (nativeClears) {
            const clearRect = prototype.clearRect
            prototype.clearRect = function (...args) {
                count(this)
                return clearRect.apply(this, args)
            }
            const fillRect = prototype.fillRect
            prototype.fillRect = function (...args) {
                if (this.globalCompositeOperation === 'copy') count(this)
                return fillRect.apply(this, args)
            }
        }
        const fillText = prototype.fillText
        prototype.fillText = function (...args) {
            if (!(this.canvas instanceof HTMLCanvasElement) || !this.canvas.isConnected)
                window.editorLabels.set(this.canvas, {
                    text: args[0],
                    color: String(this.fillStyle),
                })
            return fillText.apply(this, args)
        }
    }
    observe(CanvasRenderingContext2D.prototype)
    for (const setting of ['showPreview', 'showSidebar', 'showMinimap']) {
        localStorage.setItem(`sonolus-next-sekai-editor.${setting}`, 'false')
    }
    // The fixture hook: every load starts blank and at once, as specs expect.
    localStorage.setItem('nse.test.startBlank', 'true')
    // The fixture hook: the shown version never depends on the checkout's tags.
    localStorage.setItem('nse.test.version', JSON.stringify({ appVersion: '0.6.0', atTag: true }))
    // Seeded settings make every profile an existing user, who would see "Updated to version" with
    // an action over the canvas; the last version seen is the override's, so specs see "Version X".
    localStorage.setItem('sonolus-next-sekai-editor.lastAppVersion', JSON.stringify('0.6.0'))
    // The agreement counts as given; its own specs remove the record.
    localStorage.setItem('sonolus-next-sekai-editor.agreement', '{"terms":999,"privacy":999}')
    // Only the explicitly configured historical parity server uses this path.
    // A missing GPU module in the current app must fail rather than silently
    // make its rendering assertions exercise a different implementation.
    if (legacyCanvas) return
    const observed = new WeakSet<object>()
    window.installEditorRendering = (rendering) => {
        const prototype = rendering.WebGLDrawContext.prototype
        if (!observed.has(prototype)) {
            observed.add(prototype)
            observe(prototype as unknown as CanvasRenderingContext2D, false)
            const clear = prototype.clear
            prototype.clear = function () {
                count(this)
                return clear.call(this)
            }
        }
        window.editorRendering = rendering
        window.editorRenderingReady = Promise.resolve(rendering)
    }
}

// Pause without advancing past a storage timeout. Hold the target time
// across pauseAt, then let runFor advance Date.now.
export const pauseClock = async (page: Page) => {
    const now = await page.evaluate(() => Date.now())
    await page.clock.setFixedTime(now)
    await page.clock.pauseAt(now)
    await page.clock.setSystemTime(now)
}

/**
 * An init script for specs that install the fake clock and jump it 10 s or more: the storage
 * client's watchdog runs on the page's timers, so a jump while the worker is busy would restart it.
 * The flag joins any `nse.test.storage` flags already seeded, in the store the page reads first. A
 * context script that seeds `{}` does so only when nothing is stored, so either runs first.
 */
export const seedLongRpcTimeout = () => {
    const key = 'nse.test.storage'
    const store = sessionStorage.getItem(key) !== null ? sessionStorage : localStorage
    let flags: Record<string, unknown> = {}
    try {
        const parsed: unknown = JSON.parse(store.getItem(key) ?? '{}')
        if (typeof parsed === 'object' && parsed !== null) flags = parsed as Record<string, unknown>
    } catch {
        // Unreadable flags are replaced.
    }
    store.setItem(key, JSON.stringify({ ...flags, rpcTimeoutMs: 3_600_000 }))
}

/** Seeds the agreement record in a profile that the config's storageState does not reach. */
export const withAgreement = async (context: BrowserContext) => {
    await context.addInitScript(() => {
        localStorage.setItem('sonolus-next-sekai-editor.agreement', '{"terms":999,"privacy":999}')
    })
    return context
}

/**
 * Fails while the agreement dialog is open or still to come: a spec that builds its own profile
 * seeds the record, and the agreement specs opt out.
 */
const expectNoAgreement = async (page: Page) => {
    const state = await page.evaluate(async () => {
        // The app's own copy of the module, under the URL it was loaded by.
        const url =
            performance
                .getEntriesByType('resource')
                .map((entry) => entry.name)
                .find((name) => new URL(name).pathname === '/src/editor/agreement/agreement.ts') ??
            '/src/editor/agreement/agreement.ts'
        const { agreementState } = (await import(
            url
        )) as typeof import('../../src/editor/agreement/agreement')
        return agreementState.value
    })
    if (state !== 'notDue' && state !== 'done')
        throw new Error(
            `The agreement dialog is ${state}: seed ${AGREEMENT_KEY} = ${AGREED}, or pass { agreement: true }`,
        )
}

/**
 * Waits until the startup gate lifts: until the session is open, input is
 * swallowed. Specs without the fixture hook (`installCanvasCounters`) wait before their first input.
 * It then fails if the agreement dialog is open or still to come, unless `agreement` is set.
 */
export const waitForStartup = async (page: Page, { agreement = false } = {}) => {
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    // The app's own copy of the module, under the URL it was loaded by.
                    const url =
                        performance
                            .getEntriesByType('resource')
                            .map((entry) => entry.name)
                            .find((name) => new URL(name).pathname === '/src/startup/gate.ts') ??
                        '/src/startup/gate.ts'
                    const { startupGate } = (await import(
                        url
                    )) as typeof import('../../src/startup/gate')
                    return startupGate.phase
                }),
            { timeout: 20_000 },
        )
        .toBe('done')
    if (!agreement) await expectNoAgreement(page)
}

export type TestPlatform = PlatformOverride & {
    /** Write to Chosen Files on the profile's first load. */
    filePicker?: FilePickerChoice
}

/**
 * Seeds the platform override: pass it to addInitScript with the override. Write to Chosen Files
 * starts on `filePicker`, or on Enabled, which the save picker needs, when the override asks for
 * File System Access (the OPFS pickers, or `true` for the browser's own, often stubbed). Only on
 * the profile's first load, so a setting the spec stored, or the page changed, stays.
 */
export const installTestPlatform = ({ filePicker, ...override }: TestPlatform) => {
    localStorage.setItem('nse.test.platform', JSON.stringify(override))
    const first = filePicker ?? (override.fileSystemAccess ? 'enabled' : undefined)
    if (first === undefined || localStorage.getItem('nse.test.filePickerSeeded') !== null) return
    localStorage.setItem('nse.test.filePickerSeeded', 'true')
    if (
        filePicker !== undefined ||
        localStorage.getItem('sonolus-next-sekai-editor.filePicker') === null
    )
        localStorage.setItem('sonolus-next-sekai-editor.filePicker', JSON.stringify(first))
}

// This function is evaluated inside the page. Seed charts through the existing
// model API; subsequent edit tests use real mouse and keyboard events.
export const installEditorFixture = async (waitForRendering: boolean | void = true) => {
    const moduleUrls = new Map(
        performance
            .getEntriesByType('resource')
            .map((entry) => [new URL(entry.name).pathname, entry.name]),
    )
    // Reuse the live Vite URL, including any HMR timestamp, to avoid importing a
    // second copy of a module that owns reactive state.
    const resolve = (pathname: string) => moduleUrls.get(pathname) ?? pathname
    const appImport = <T>(pathname: string): Promise<T> => import(resolve(pathname))
    // The startup gate swallows input until the session is open, and a chart
    // shown before then would be replaced by the stored session it opens.
    const { startupGate } =
        await appImport<typeof import('../../src/startup/gate')>('/src/startup/gate.ts')
    // A spec that holds startup open, or makes it fail (the gate's own), drives it itself.
    const flags =
        sessionStorage.getItem('nse.test.startup') ?? localStorage.getItem('nse.test.startup') ?? ''
    const held = /"hold":true/.test(flags)
    for (let waited = 0; !held && startupGate.phase === 'opening' && waited < 20_000; waited += 20)
        await new Promise((resolve) => setTimeout(resolve, 20))
    // A startup that hung or failed never passes unseen, under the fixture hook either.
    if (!held && !/"fail"/.test(flags) && startupGate.phase !== 'done')
        throw new Error(`Startup did not finish: ${startupGate.phase}`)
    if (window.nseStartupError) throw new Error(`Startup failed: ${window.nseStartupError}`)
    // A spec that forgets the agreement record fails here, not behind the dialog.
    if (!held && !/"fail"/.test(flags)) {
        const { agreementState } = await appImport<
            typeof import('../../src/editor/agreement/agreement')
        >('/src/editor/agreement/agreement.ts')
        const state = agreementState.value
        if (state !== 'notDue' && state !== 'done')
            throw new Error(
                `The agreement dialog is ${state}: seed sonolus-next-sekai-editor.agreement = {"terms":999,"privacy":999}`,
            )
    }
    if (window.installEditorRendering) {
        // Use the exact module instance the app loaded, including a Vite HMR
        // timestamp. Importing during addInitScript could create a second class
        // whose probes and context registry never see the displayed surfaces.
        window.installEditorRendering(
            await appImport<typeof import('../../src/rendering/context')>(
                '/src/rendering/context.ts',
            ),
        )
    }
    const history = await appImport<typeof import('../../src/history')>('/src/history/index.ts')
    const store = await appImport<typeof import('../../src/history/store')>('/src/history/store.ts')
    const historySteps = await appImport<typeof import('../helpers/historySteps')>(
        '/tests/helpers/historySteps.ts',
    )
    const { settings } = await appImport<typeof import('../../src/settings')>('/src/settings.ts')
    const { view } = await appImport<typeof import('../../src/editor/view')>('/src/editor/view.ts')
    const { nextTick } = await appImport<typeof import('../helpers/vue')>('/tests/helpers/vue.ts')
    const { createWaveform } =
        await appImport<typeof import('../../src/waveform')>('/src/waveform.ts')
    settings.mouseSmoothScrolling = false
    settings.dragToPanX = false
    settings.dragToPanY = false
    settings.width = 20
    settings.pps = 120
    settings.showStageName = true
    settings.showGroupName = true
    settings.showOtherGroups = true
    settings.showOtherStages = true
    settings.showOtherObjects = true

    const note = (beat: number, overrides: Partial<NoteObject> = {}): NoteObject => ({
        groupId: 1 as GroupId,
        stageId: 1 as StageId,
        beat,
        noteType: 'default',
        isAttached: false,
        left: -2,
        size: 2,
        isCritical: false,
        flickDirection: 'none',
        isFake: false,
        noteStyle: 'default',
        connectorStyle: 'default',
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
        ...overrides,
    })
    const blank = (): Chart => ({
        initialLife: 1000,
        isDynamicStages: true,
        bpms: [{ beat: 0, bpm: 120 }],
        groups: new Map([
            [1 as GroupId, { name: 'Default' }],
            [2 as GroupId, { name: 'Other group' }],
        ]),
        stages: new Map(
            ([1, 2] as const).map((id) => [
                id as StageId,
                {
                    name: id === 1 ? 'Center' : 'Side stage',
                    isFromStart: true,
                    isUntilEnd: true,
                    generateSimLines: 'global',
                },
            ]),
        ),
        cameraEvents: [],
        stageMaskEvents: [],
        stagePivotEvents: [],
        stageStyleEvents: [],
        stageTransformEvents: [],
        timeScales: [],
        slides: [],
    })
    const interaction = blank()
    interaction.isDynamicStages = false
    interaction.slides = [
        [note(3, { left: -4 })],
        [note(5, { left: 0 })],
        [note(7, { left: 3 })],
        [note(9)],
    ]

    const notes = blank()
    const noteTypes = ['default', 'trace', 'anchor', 'damage', 'forceTick', 'forceNonTick'] as const
    const directions = ['none', 'up', 'upLeft', 'upRight', 'down', 'downLeft', 'downRight'] as const
    for (const [row, flickDirection] of directions.entries()) {
        for (const [column, noteType] of noteTypes.entries()) {
            notes.slides.push([
                note(2 + row * 2.5, {
                    noteType,
                    flickDirection,
                    left: -10 + column * 3.6,
                    size: column === 2 ? 0.8 : 2.4,
                    isCritical: row % 2 === 1,
                    isFake: row % 3 === 1,
                    sfx: row === 6 ? 'damage' : 'default',
                    groupId: ((column % 2) + 1) as GroupId,
                    stageId: ((column % 2) + 1) as StageId,
                }),
            ])
        }
    }

    const connectors = blank()
    const eases = ['inStep', 'linear', 'inQuad', 'outQuad', 'inOutQuad', 'outInQuad'] as const
    for (const [i, connectorEase] of eases.entries()) {
        const left = -10 + i * 3.4
        const props: Partial<NoteObject> = {
            left,
            size: 1.8,
            connectorEase,
            connectorIsFake: i % 2 === 0,
            connectorActiveIsCritical: i % 2 === 1,
        }
        connectors.slides.push([
            note(1, props),
            note(3, { ...props, left: left + 1, noteType: i % 2 === 0 ? 'default' : 'trace' }),
            note(6, { ...props, left: left - 0.5, flickDirection: i % 2 ? 'upLeft' : 'downRight' }),
        ])
        const guide: Partial<NoteObject> = {
            ...props,
            noteType: 'anchor',
            connectorType: 'guide',
            connectorLayer: (['under', 'bottom', 'top', 'over'] as const)[i % 4],
            connectorStyle: (['red', 'green', 'blue', 'yellow', 'purple', 'cyan'] as const)[i],
            connectorGuideAlpha: [0, 0.25, 0.5, 0.75, 1, 0.4][i],
        }
        connectors.slides.push([
            note(8, guide),
            note(14, {
                ...guide,
                left: left + 1,
                size: 2.5,
                connectorGuideAlpha: i % 2 ? 1 : guide.connectorGuideAlpha,
            }),
            note(18, { ...guide, left: left - 0.5, size: 0.8 }),
        ])
        connectors.slides.push([
            note(13, { ...props, groupId: 2 as GroupId, connectorType: 'damage', size: 0.8 }),
            note(19, {
                ...props,
                groupId: 2 as GroupId,
                connectorType: 'damage',
                left: left + 1,
                size: 0.8,
            }),
        ])
    }

    const events = blank()
    events.bpms.push({ beat: 12, bpm: 180 })
    for (const [i, eventEase] of (['linear', 'inQuad', 'outInQuad', 'inStep'] as const).entries()) {
        const beat = 2 + i * 5
        const stageId = 1 as StageId
        events.cameraEvents.push({
            beat,
            cameraLeft: -6 + i / 2,
            cameraSize: 12 - i,
            cameraZoom: 1,
            cameraZoomTargetLane: i - 1,
            cameraZoomTargetY: 0,
            cameraZoomVerticalAlign: 'default',
            cameraRotation: 0,
            cameraStageTilt: 0,
            eventEase,
        })
        events.stageMaskEvents.push({
            stageId,
            beat: beat + 0.5,
            maskLeft: -5 + i,
            maskSize: 10 - i,
            isMaskNotes: i % 2 === 0,
            eventEase,
        })
        events.stagePivotEvents.push({
            stageId,
            beat: beat + 1,
            pivotLane: -3 + i * 2,
            divisionSize: i + 1,
            divisionParity: i % 2 ? 'odd' : 'even',
            yOffset: i,
            yOffsetBeat: 0,
            eventEase,
        })
        events.stageStyleEvents.push({
            stageId,
            beat: beat + 1.5,
            editorLane: -8 + i,
            laneColor: 'default',
            judgmentLineColor: 'cyan',
            judgmentLineStyle: 'singleLine',
            leftBorderStyle: 'light',
            rightBorderStyle: 'medium',
            isFullWidth: false,
            noteAlpha: 1,
            laneAlpha: 0.5,
            judgmentLineAlpha: 1,
            divisionLineAlpha: 1,
            eventEase,
        })
        events.stageTransformEvents.push({
            stageId,
            beat: beat + 2,
            rotation: 0,
            xTranslation: 7 - i,
            yTranslation: 0,
            elevation: 0,
            anchor: 'default',
            rotationCenter: 'mask',
            centerXOffset: 0,
            centerYOffset: 0,
            eventEase,
        })
        events.timeScales.push({
            groupId: ((i % 2) + 1) as GroupId,
            beat: beat + 2.5,
            editorLane: 8 - i,
            timeScale: [1, 0, -1, 2][i]!,
            skip: i % 2 ? 2 : 0,
            timeScaleEase: (['linear', 'inQuad', 'outInQuad', 'inStep'] as const)[i]!,
            timeScaleTransition: i % 2 ? 'scroll' : 'timeScale',
            hideNotes: i === 2,
        })
    }
    events.slides = [
        [note(4, { left: -2, size: 4 })],
        [note(8, { left: 1, isCritical: true, flickDirection: 'up' })],
    ]

    const show = (chart: Chart, time = 5) => {
        history.resetState(false, chart, 0, { sourceName: 'browser-regression.json' })
        Object.assign(view, {
            time,
            lane: 0,
            cursorTime: 100,
            hoverTime: 100,
            groupId: undefined,
            stageId: undefined,
            selection: undefined,
            lastActive: -100,
            entities: { hovered: [], creating: [] },
            // As a fresh load starts; the reset cleared the touch marker.
            input: matchMedia('(hover: none)').matches ? 'touch' : 'mouse',
        })
    }
    const brief = (entity: Entity): BriefEntity => ({
        type: entity.type,
        beat: entity.beat,
        ...('left' in entity ? { left: entity.left, size: entity.size } : {}),
    })
    window.editorTest = {
        exportVideo: async (options) => {
            const { exportVideoTest } = await appImport<
                typeof import('../../src/editor/exportVideo/test')
            >('/src/editor/exportVideo/test.ts')
            return exportVideoTest(options)
        },
        history,
        store,
        historySteps,
        settings,
        view,
        nextTick,
        appImport,
        fixtures: { interaction, notes, connectors, events },
        show,
        async addWaveform() {
            settings.waveform = 'volume'
            const buffer = new AudioBuffer({
                length: 12 * 8000,
                sampleRate: 8000,
                numberOfChannels: 1,
            })
            const samples = buffer.getChannelData(0)
            for (let i = 0; i < samples.length; i++)
                samples[i] = Math.sin(i / 8) * (0.3 + 0.7 * Math.sin(i / 7000) ** 2)
            const waveform = await createWaveform(buffer, 'volume')
            history.replaceState({
                ...history.state.value,
                bgm: { offset: 0.25, buffer, waveform },
            })
        },
        point: (lane, beat) => ({
            x: view.x + view.w * (0.5 + (lane - view.lane) / settings.width),
            y: view.y + view.h / 2 - (beat / 2 - view.time) * settings.pps,
        }),
        snapshot: () => ({
            notes: [...store.getAllEntities()]
                .filter((entity) => entity.type === 'note')
                .map(brief)
                .sort((a, b) => a.beat - b.beat),
            selected: history.state.value.selectedEntities.map(brief),
            hovered: view.entities.hovered.map(brief),
            creating: view.entities.creating.map(brief),
        }),
    }
    show(interaction, 3)
    view.cursorTime = 3
    view.noteSize = 2
    view.division = 4
    view.snapping = 'absolute'
    await nextTick()
    // Failure/retry tests deliberately seed a chart while its renderer cannot
    // initialize. Their UI assertions own that boundary; ordinary fixtures wait.
    if (waitForRendering && window.editorRendering) {
        // Module loading does not finish the renderer's asynchronous init.
        // Await the actual displayed contexts before tests create child surfaces.
        await Promise.all(
            [
                ...document.querySelectorAll<HTMLCanvasElement>(
                    'canvas.editor-chart, canvas.editor-overlay',
                ),
            ].map((canvas) => window.editorRendering.getDrawContext(canvas).ready),
        )
    }
}

export const openEditor = async (page: Page) => {
    await page.addInitScript(installCanvasCounters)
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await page.evaluate(installEditorFixture)
}

// Let Vue update the DOM and the editor draw the next frame.
export const settle = (page: Page) =>
    page.evaluate(async () => {
        await window.editorTest.nextTick()
        await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
    })

// Include earlier loads in tests that reload the editor.
export const expectNoPageErrors = async (page: Page) => {
    const errors = await page.pageErrors({ filter: 'all' })
    const details = errors.map(({ message, stack }) => ({ message, stack }))
    expect(details, 'uncaught browser errors').toEqual([])
}

export const useTool = (page: Page, name: string) =>
    page.evaluate(async (name) => {
        const { switchToolTo } = await window.editorTest.appImport<
            typeof import('../../src/editor/tools')
        >('/src/editor/tools/index.ts')
        switchToolTo(name as never)
        await window.editorTest.nextTick()
    }, name)

/** Sends the touches still down, by id, with CDP modifier bits (2 is Ctrl). */
export type TouchInput = (
    type: 'touchStart' | 'touchMove' | 'touchEnd',
    points: [number, number][],
    modifiers?: number,
) => Promise<unknown>

/** A CDP touch sender. */
export const touchInput = async (page: Page): Promise<TouchInput> => {
    const client = await page.context().newCDPSession(page)
    return (type, points, modifiers = 0) =>
        client.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: points.map(([x, y], id) => ({ x, y, id })),
            modifiers,
        })
}

/** Adds a property to the brush through its Add Property menu. */
export const addBrushProperty = async (scope: Locator, key: string) => {
    await scope.getByRole('button', { name: 'Add Property', exact: true }).click()
    await scope.page().locator(`[role="menu"] [data-menu-key="${key}"]`).click()
}

// Under NSE_DEV_CSP=1 (the dev server with the web policy), a CSP violation fails the spec.
if (process.env.NSE_DEV_CSP === '1') {
    const violations = new WeakMap<BrowserContext, string[]>()
    test.beforeEach(async ({ context }) => {
        const found: string[] = []
        violations.set(context, found)
        await context.exposeFunction('nseReportCspViolation', (violation: string) =>
            found.push(violation),
        )
        await context.addInitScript(() =>
            document.addEventListener(
                'securitypolicyviolation',
                (event) => {
                    const report = (window as unknown as Record<string, (v: string) => void>)
                        .nseReportCspViolation
                    report?.(`${event.effectiveDirective} blocked ${event.blockedURI}`)
                },
                true,
            ),
        )
    })
    test.afterEach(({ context }) => {
        const found = violations.get(context) ?? []
        if (found.length) throw new Error(`Content Security Policy violations: ${found.join('; ')}`)
    })
}

/**
 * Closes a page, as a kill (`runBeforeUnload: false`) or a tab closed (`true`), and waits until
 * the browser has released its Web Locks. Playwright's close resolves before Chromium drops a
 * closed page's locks, and the gap reaches about a second under load. A load that meets the session
 * lock still held takes the session as open in another tab, as it must for a live tab, so
 * a spec's next visit waits for the release instead.
 */
export const closePage = async (page: Page, { runBeforeUnload }: { runBeforeUnload: boolean }) => {
    const context = page.context()
    // This page's client id, as query() lists it: the holder of a probe lock it takes.
    const clientId = await page.evaluate(async () => {
        const name = `nse.test.client.${crypto.randomUUID()}`
        return navigator.locks.request(
            name,
            async () =>
                (await navigator.locks.query()).held?.find((lock) => lock.name === name)?.clientId,
        )
    })
    // With beforeunload handlers, close() returns before the page has gone.
    await Promise.all([page.waitForEvent('close'), page.close({ runBeforeUnload })])
    if (clientId === undefined) return
    const probe = await context.newPage()
    try {
        await probe.goto('/privacy/')
        await expect
            .poll(
                () =>
                    probe.evaluate(
                        async (clientId) =>
                            (await navigator.locks.query()).held?.some(
                                (lock) => lock.clientId === clientId,
                            ) ?? false,
                        clientId,
                    ),
                {
                    message: 'the closed page still holds its Web Locks after 10 s',
                    timeout: 10_000,
                },
            )
            .toBe(false)
    } finally {
        await probe.close()
    }
}
