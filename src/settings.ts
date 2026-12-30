import Type from 'typebox'
import Value from 'typebox/value'
import { shallowRef, watch } from 'vue'
import { noteStyles } from './chart/noteStyle'
import type { EaseEdit } from './ease'
import type { CommandName } from './editor/commands'
import { normalizeBinding } from './editor/controls/bindings'
import { migrateToolbar } from './editor/toolbar/migrate'
import { defaultGroupsShare, isPanelId, panelIds, type PanelId } from './editor/workspace/layout'
import { defaultLocale } from './i18n/locale'
import { localizations } from './i18n/localizations'
import { CATEGORIES, DEFAULT_CATEGORIES } from './levelData/statistics'
import { setFilePickerChoice } from './platform/filePicker'
import { takeStoppedVideoMarkers } from './platform/videoRunning'
import {
    DISMISSED_NOTICE_LIMIT,
    previewAssetsSchema,
    RECENT_SERVER_LIMIT,
} from './preview/assets/choice'
import {
    previewAspectRatios,
    previewNoteSpeed,
    previewRenderScale,
    previewTransportPositions,
} from './preview/options'
import { registerSettingKeys } from './safe'
import {
    defaultNoteSlidePropertiesSchema,
    type DefaultNoteSlideProperties,
} from './settings/defaultProperties'
import { exportVideoChoices, exportVideoStop } from './settings/exportVideo'
import { insertExportLevel } from './settings/toolbarExport'
import { insertExportVideo } from './settings/toolbarExportVideo'
import { insertMinimap } from './settings/toolbarMinimap'
import { insertPreviewAssets } from './settings/toolbarPreviewAssets'
import { insertSessionRestore } from './settings/toolbarSessionRestore'
import { insertStatistics } from './settings/toolbarStatistics'
import { insertTiming } from './settings/toolbarTiming'
import { storedBindings, storedNames } from './settingsCodecs'
import { storageGet, storageRemove, storageSet } from './storage'
import { themes, type Theme } from './themes'
import { clamp } from './utils/math'

export type { DefaultNoteSlideProperties }

/** The minimap strip's width in CSS pixels: the default and the range the user can set. */
export const MINIMAP_WIDTH = { default: 60, min: 24, max: 160 }

const number = (def: number, min: number, max: number) =>
    Type.Codec(Type.Number({ default: def }))
        .Decode((value) => clamp(value, min, max))
        .Encode((value) => value)

const panelPosition = Type.Union([
    Type.Literal('auto'),
    Type.Literal('left'),
    Type.Literal('right'),
    Type.Literal('top'),
    Type.Literal('disabled'),
])

const side = Type.Union([Type.Literal('left'), Type.Literal('right')], { default: 'right' })

export const propertiesSections = ['selection', 'tool', 'view'] as const
export type PropertiesSection = (typeof propertiesSections)[number]

const settingsProperties = {
    previewPosition: panelPosition,
    groupsPosition: panelPosition,
    stagesPosition: panelPosition,
    propertiesPosition: panelPosition,
    historyPosition: panelPosition,

    showPreview: Type.Boolean({ default: true }),
    // Properties retains the open state saved by the former sidebar.
    showSidebar: Type.Boolean({ default: true }),
    // Null until the user acts on panels: open where there's room.
    showGroups: Type.Union([Type.Boolean(), Type.Null()], { default: null }),
    showStages: Type.Union([Type.Boolean(), Type.Null()], { default: null }),
    // History is closed until opened; Disabled hides its tab, and its dialog stays.
    showHistory: Type.Boolean({ default: false }),
    // Null: shown where the workspace is wide enough.
    showMinimap: Type.Union([Type.Boolean(), Type.Null()], { default: null }),
    minimapWidth: number(MINIMAP_WIDTH.default, MINIMAP_WIDTH.min, MINIMAP_WIDTH.max),
    minimapSide: side,

    panelRecency: Type.Codec(
        Type.Array(Type.String(), {
            default: ['preview', 'properties', 'groups', 'stages', 'history'] satisfies PanelId[],
        }),
    )
        .Decode((values) => [...new Set([...values.filter(isPanelId), ...panelIds])])
        .Encode((values) => values),

    leftDockWidth: Type.Number({ minimum: 0 }),
    rightDockWidth: Type.Number({ minimum: 0 }),
    topDockHeight: Type.Number({ minimum: 0 }),

    // Collapsed docks keep their panels' open states for one-click restoring.
    leftDockCollapsed: Type.Boolean(),
    rightDockCollapsed: Type.Boolean(),
    topDockCollapsed: Type.Boolean(),

    panelWeights: Type.Codec(Type.Record(Type.String(), Type.Number()))
        .Decode(
            (value) =>
                Object.fromEntries(
                    Object.entries(value).filter(
                        ([key, weight]) => isPanelId(key) && Number.isFinite(weight) && weight > 0,
                    ),
                ) as Partial<Record<PanelId, number>>,
        )
        .Encode((value) => value),
    // When Groups and Stages sit side by side below Preview in a side dock.
    groupsStagesSideBySide: Type.Union(
        [Type.Literal('auto'), Type.Literal('enabled'), Type.Literal('disabled')],
        { default: 'auto' },
    ),
    // Groups' share of the width it shares with Stages side by side.
    groupsStagesSplit: number(defaultGroupsShare, 0, 1),

    propertiesSection: Type.Union([
        Type.Literal('selection'),
        Type.Literal('tool'),
        Type.Literal('view'),
    ]),
    propertiesCollapsed: Type.Codec(Type.Array(Type.String()))
        .Decode((values) =>
            [...new Set(values)].filter((value): value is PropertiesSection =>
                propertiesSections.includes(value as PropertiesSection),
            ),
        )
        .Encode((values) => values),
    // Connector fields in Selection fold behind their summary when collapsed.
    propertiesConnectorExpanded: Type.Boolean({ default: true }),

    // Statistics: the chart's mode and the categories it counts.
    statisticsChartMode: Type.Union(
        [
            Type.Literal('smooth'),
            Type.Literal('bars'),
            Type.Literal('rolling'),
            Type.Literal('distribution'),
        ],
        { default: 'smooth' },
    ),
    statisticsCategories: Type.Codec(
        Type.Array(Type.String(), { default: [...DEFAULT_CATEGORIES] }),
    )
        .Decode((values) => CATEGORIES.filter((category) => values.includes(category)))
        .Encode((values) => values),

    previewControls: Type.Union([
        Type.Literal('auto'),
        Type.Literal('expanded'),
        Type.Literal('collapsed'),
    ]),

    previewTransportPosition: Type.Union([
        Type.Literal(previewTransportPositions[0]),
        Type.Literal(previewTransportPositions[1]),
        Type.Literal(previewTransportPositions[2]),
    ]),

    previewNoteSpeed: number(previewNoteSpeed.default, previewNoteSpeed.min, previewNoteSpeed.max),
    previewRenderScale: number(
        previewRenderScale.default,
        previewRenderScale.min,
        previewRenderScale.max,
    ),
    previewShowEffects: Type.Boolean({ default: true }),
    previewShowTime: Type.Boolean({ default: true }),
    previewShowCombo: Type.Boolean(),
    previewTestAspect: Type.Boolean(),
    // Step size of the compact preview stepper, in ms.
    previewStepSize: Type.Union([Type.Literal(1), Type.Literal(10), Type.Literal(100)], {
        default: 10,
    }),
    previewHighlightSelection: Type.Boolean({ default: true }),
    previewShowHitboxes: Type.Boolean(),
    previewAntialias: Type.Boolean(),
    // Draw the preview in its worker where the browser can (docs/rendering.md).
    previewInWorker: Type.Boolean({ default: true }),
    // The skin, particle, background and sound effects this device previews with.
    previewAssets: previewAssetsSchema,
    // Fallback notices already dismissed, as type, choice and reason; the newest 20.
    dismissedAssetNotices: Type.Codec(Type.Array(Type.String(), { default: [] }))
        .Decode((value) => value.slice(-DISMISSED_NOTICE_LIMIT))
        .Encode((value) => value),
    // The servers last connected to in the chooser, newest first; the first is its prefill.
    recentServers: Type.Codec(Type.Array(Type.String(), { default: [] }))
        .Decode((value) => value.slice(0, RECENT_SERVER_LIMIT))
        .Encode((value) => value),
    previewAspectRatio: Type.Union([
        Type.Literal(previewAspectRatios[0][1]),
        Type.Literal(previewAspectRatios[1][1]),
        Type.Literal(previewAspectRatios[2][1]),
    ]),

    // Export Video's format choices, written when an export starts.
    exportVideoResolution: exportVideoChoices.properties.resolution,
    exportVideoFrameRate: exportVideoChoices.properties.frameRate,
    exportVideoQuality: exportVideoChoices.properties.quality,
    exportVideoFormat: exportVideoChoices.properties.format,
    exportVideoAntialias: exportVideoChoices.properties.antialias,
    exportVideoRenderScale: exportVideoChoices.properties.renderScale,
    exportVideoAudioBitrate: exportVideoChoices.properties.audioBitrate,
    exportVideoAdvanced: Type.Boolean(),
    exportVideoLastFinished: Type.Union([Type.Null(), exportVideoChoices], { default: null }),
    exportVideoLastStopped: Type.Union([Type.Null(), exportVideoStop], { default: null }),

    width: number(16, 16, 100),

    maxLane: Type.Number({ default: 0, minimum: 0 }),
    zeroWidthNotes: Type.Union(
        [Type.Literal('anchors'), Type.Literal('off'), Type.Literal('all')],
        {
            default: 'anchors',
        },
    ),
    customMaxLane: Type.Number({ default: 6, exclusiveMinimum: 0 }),

    // Wider lanes make notes taller. Set the initial zoom once so resizing keeps it.
    pps: number(clamp(400 + Math.round(window.innerWidth / 5), 500, 1000), 100, 10000),

    beatDisplay: Type.Union([Type.Literal('beat'), Type.Literal('measure'), Type.Literal('both')], {
        default: 'measure',
    }),

    elevationEditorWidth: number(50, 20, 80),

    elevationSnap: Type.Union(
        [0, 1, 2, 4, 8, 16, 32, 64].map((value) => Type.Literal(value)),
        { default: 2 },
    ),
    // The Elevation Editor's y-zoom locked to its lane zoom.
    elevationSquareGrid: Type.Boolean(),
    // Arrows from each connector's head to its tail in the Elevation Editor.
    elevationConnectorArrows: Type.Boolean({ default: true }),
    elevationEditorSideBySide: Type.Union(
        [Type.Literal('auto'), Type.Literal('allow'), Type.Literal('disallow')],
        { default: 'auto' },
    ),

    locale: Type.Union(
        Object.keys(localizations).map((locale) => Type.Literal(locale)),
        { default: defaultLocale },
    ) as never as Type.TString,

    theme: Type.Unsafe<'system' | Theme>(
        Type.Union(['system', ...themes].map((value) => Type.Literal(value))),
    ),

    waveform: Type.Union([Type.Literal('volume'), Type.Literal('fft'), Type.Literal('off')]),

    maxScrollX: Type.Number({ minimum: 0 }),

    dragToPanY: Type.Boolean({ default: true }),

    dragToPanX: Type.Boolean(),

    showGroupName: Type.Boolean({ default: true }),

    hideGroupNameWhenFocusingGroup: Type.Boolean({ default: true }),

    showOtherGroups: Type.Boolean({ default: true }),

    showStageName: Type.Boolean({ default: true }),

    hideStageNameWhenFocusingStage: Type.Boolean({ default: true }),

    showOtherStages: Type.Boolean({ default: true }),

    nameContrast: Type.Boolean(),

    showOtherObjects: Type.Boolean({ default: true }),

    showPropertyDescriptions: Type.Boolean({ default: true }),

    // Legacy key: the next peek's Show Edits default; bar choices remain local to that peek.
    dimUnchangedObjects: Type.Boolean({ default: true }),

    deselectSwitchesToSelect: Type.Boolean({ default: true }),

    // The browser's prompt on closing with changes not in a file.
    confirmCloseUnsavedFile: Type.Boolean({ default: true }),

    // Write to Chosen Files: the save picker and write-back, or downloads (src/platform/filePicker.ts).
    filePicker: Type.Union(
        [Type.Literal('auto'), Type.Literal('enabled'), Type.Literal('disabled')],
        { default: 'auto' },
    ),

    // Send Usage Statistics (src/analytics/): null until the user chooses, then the choice.
    usageStatistics: Type.Union([Type.Boolean(), Type.Null()], { default: null }),

    toolbarQuickSwitch: Type.Boolean({ default: false }),

    toolbar: Type.Codec(
        Type.Array(storedNames(), {
            default: [
                [
                    'utilities',
                    'statistics',
                    'properties',
                    'reset',
                    'exportVideo',
                    'exportLevel',
                    'saveAs',
                    'save',
                    'open',
                ],
                [
                    'previewAssets',
                    'offset',
                    'bgm',
                    'toggleSfxVolume',
                    'toggleBgmVolume',
                    'speedUp',
                    'speedDown',
                    'stop',
                    'play',
                ],
                ['paste', 'cut', 'copy', 'history', 'redo', 'undo'],
                ['increaseNoteSize', 'decreaseNoteSize', 'brush', 'eraser', 'deselect', 'select'],
                [
                    'editorLayout',
                    'elevation',
                    'scaleWidth',
                    'scaleElevation',
                    'scaleBeat',
                    'makeVertical',
                    'combineNotes',
                    'splitHold',
                    'flipVertical',
                    'flip',
                ],
                ['note3', 'note2', 'note1', 'note0', 'note'],
                ['generateSlideNotes', 'slide4', 'slide3', 'slide2', 'slide1', 'slide0', 'slide'],
                ['timing', 'timeScale', 'bpm'],
                ['groupPrev', 'groupNext', 'groupAll', 'manageGroups'],
                [
                    'stageTransformEvent',
                    'stageStyleEvent',
                    'stagePivotEvent',
                    'stageMaskEvent',
                    'cameraEvent',
                    'event',
                ],
                ['stagePrev', 'stageNext', 'stageAll', 'manageStages'],
                [
                    'minimap',
                    'scrollLeft',
                    'scrollRight',
                    'jumpUp',
                    'scrollPageUp',
                    'scrollUp',
                    'scrollDown',
                    'scrollPageDown',
                    'jumpDown',
                ],
                [
                    'stageTransformEventVisibility',
                    'stageStyleEventVisibility',
                    'stagePivotEventVisibility',
                    'stageMaskEventVisibility',
                    'cameraEventVisibility',
                    'timeScaleVisibility',
                    'bpmVisibility',
                    'noteVisibility',
                    'cycleVisibilities',
                ],
                [
                    'snapping',
                    'divisionCustom',
                    'division16',
                    'division12',
                    'division8',
                    'division6',
                    'division4',
                    'division3',
                    'division2',
                    'division1',
                ],
                [
                    'laneSnapping',
                    'laneDivisionCustom',
                    'laneDivision16',
                    'laneDivision12',
                    'laneDivision8',
                    'laneDivision6',
                    'laneDivision4',
                    'laneDivision3',
                    'laneDivision2',
                    'laneDivision1',
                ],
                ['laneLimitCustom', 'laneLimitSix', 'laneLimitNone'],
                ['zoomXIn', 'zoomXOut', 'zoomYIn', 'zoomYOut'],
            ] satisfies CommandName[][],
        }),
    )
        .Decode((values) => values.filter((value) => value.length))
        .Encode((values) => values),

    playBgmVolume: number(100, 0, 100),

    playSfxVolume: number(100, 0, 100),

    timingAutoDetect: Type.Boolean({ default: true }),

    timingBgmVolume: number(40, 0, 100),

    timingClickVolume: number(80, 0, 100),

    playStartPosition: Type.Union([Type.Literal('view'), Type.Literal('cursor')]),

    playFollow: Type.Boolean({ default: true }),

    playFollowPosition: number(25, 0, 100),

    playPreviewDuration: number(500, 0, 1000),

    mouseSecondaryTool: Type.Union(
        [Type.Literal('eraser'), Type.Literal('select'), Type.Literal('selectContextMenu')],
        { default: 'selectContextMenu' },
    ),

    // Off by default under reduced motion.
    mouseSmoothScrolling: Type.Boolean({
        default: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    }),

    touchQuickScrollWidth: number(32, 0, 200),

    touchQuickScrollShow: Type.Union(
        [Type.Literal('on'), Type.Literal('off'), Type.Literal('touch')],
        { default: 'touch' },
    ),

    touchQuickScrollSide: side,

    touchScrollInertia: Type.Boolean({ default: true }),

    touchResizeHandles: Type.Boolean({ default: true }),

    touchLongPressContextMenu: Type.Boolean({ default: true }),

    keyboardShortcuts: storedBindings({
        open: 'o',
        save: 'p',
        exportLevel: 'P',
        history: 'H',
        reset: 'n',
        utilities: '.',
        play: ' ',
        stop: 'Backspace',
        bgm: 'm',
        speedUp: "'",
        speedDown: ';',
        select: 'f',
        elevation: 't',
        deselect: 'Escape',
        eraser: 'g',
        brush: 'b',
        flip: 'u',
        flipVertical: 'U',
        combineNotes: 'k',
        cut: 'x',
        copy: 'c',
        paste: 'v',
        deleteSelection: 'Delete',
        undo: 'z',
        redo: 'y',
        note: 'a',
        slide: 's',
        generateSlideNotes: 'j',
        bpm: 'q',
        timeScale: 'w',
        manageGroups: 'e',
        event: 'd',
        manageStages: 'r',
        scrollLeft: 'ArrowLeft',
        scrollRight: 'ArrowRight',
        scrollUp: 'ArrowUp',
        scrollDown: 'ArrowDown',
        scrollPageUp: 'PageUp',
        scrollPageDown: 'PageDown',
        jumpUp: 'End',
        jumpDown: 'Home',
        cycleVisibilities: '/',
        division1: '1',
        division2: '2',
        division3: '3',
        division4: '4',
        division6: '6',
        division8: '8',
        division12: '9',
        division16: '0',
        divisionCustom: '`',
        snapping: 'i',
        zoomXIn: ']',
        zoomXOut: '[',
        zoomYIn: '=',
        zoomYOut: '-',
        help: 'h',
        settings: ',',
    } satisfies Partial<Record<CommandName, string>>),

    defaultNotePropertiesPresets: Type.Array(defaultNoteSlidePropertiesSchema, {
        minItems: 4,
        maxItems: 4,
        default: [
            {
                copyProperties: true,
            },
            {
                isCritical: true,
                copyProperties: true,
            },
            {
                flickDirection: 'up',
                copyProperties: true,
            },
            {
                noteType: 'trace',
                copyProperties: true,
            },
        ] satisfies DefaultNoteSlideProperties[],
    }),

    defaultSlidePropertiesPresets: Type.Array(defaultNoteSlidePropertiesSchema, {
        minItems: 5,
        maxItems: 5,
        default: [
            {
                connectorEase: 'linear',
                copyProperties: true,
            },
            {
                isCritical: true,
                copyProperties: true,
            },
            {
                flickDirection: 'up',
                copyProperties: true,
            },
            {
                noteType: 'trace',
                copyProperties: true,
            },
            {
                noteType: 'anchor',
                copyProperties: true,
            },
        ] satisfies DefaultNoteSlideProperties[],
    }),
}

// Eases before the easing functions were quadratic.
const legacyEases: Partial<Record<string, EaseEdit>> = {
    in: 'inQuad',
    out: 'outQuad',
    inOut: 'inOutQuad',
    outIn: 'outInQuad',
    'family:linear': 'linear',
}

// Partial edits of the easing family and mode became the Function and Type.
const migrateEase = (ease: string) =>
    legacyEases[ease] ??
    (ease.startsWith('family:')
        ? `function:${ease.slice(7)}`
        : ease.startsWith('mode:')
          ? `type:${ease.slice(5)}`
          : ease)

// Older presets stored guide and active/damage colors separately. Preserve the
// color that applied to an explicit guide preset; otherwise prefer an explicit
// connector color, falling back to a guide-only color preset when necessary.
const migratePreset = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const { connectorGuideColor, ...preset } = value as Record<string, unknown>
    if (typeof preset.connectorEase === 'string')
        preset.connectorEase = migrateEase(preset.connectorEase)
    if (
        noteStyles.some((style) => style !== 'default' && style === connectorGuideColor) &&
        (preset.connectorType === 'guide' ||
            (preset.connectorType === undefined &&
                (preset.connectorStyle === undefined || preset.connectorStyle === 'default')))
    )
        preset.connectorStyle = connectorGuideColor
    return preset
}

// Dock sizes replaced the panel-specific sizes of the former preview and sidebar.
const legacyKeys: Partial<Record<string, string>> = {
    leftDockWidth: 'previewWidth',
    rightDockWidth: 'sidebarWidth',
    topDockHeight: 'previewHeight',
}

// Bound by default while unbinding still left a command out of the saved record.
const legacyShortcutNames = new Set(
    'open save reset utilities play stop bgm speedUp speedDown select elevation deselect eraser brush flip flipVertical combineNotes cut copy paste undo redo note slide generateSlideNotes bpm timeScale manageGroups event manageStages scrollLeft scrollRight scrollUp scrollDown scrollPageUp scrollPageDown jumpUp jumpDown cycleVisibilities division1 division2 division3 division4 division6 division8 division12 division16 divisionCustom snapping zoomXIn zoomXOut zoomYIn zoomYOut help settings'.split(
        ' ',
    ),
)

// A saved record gains newer commands' defaults, left unbound where the user took the key.
const mergeShortcutDefaults = (saved: unknown, defaults: Record<string, string>) => {
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return saved
    const record = { ...saved } as Record<string, unknown>
    const taken = new Set(
        Object.values(record).flatMap((key) =>
            typeof key === 'string' && key ? [normalizeBinding(key)] : [],
        ),
    )
    for (const [name, key] of Object.entries(defaults)) {
        if (Object.hasOwn(record, name) || legacyShortcutNames.has(name)) continue
        record[name] = taken.has(normalizeBinding(key)) ? '' : key
    }
    return record
}

// Panel state saved while Groups and Stages defaulted to closed, which left a
// closed one unsaved.
const panelStateKeys = [
    'showPreview',
    'showSidebar',
    'showGroups',
    'showStages',
    'panelRecency',
    'leftDockCollapsed',
    'rightDockCollapsed',
    'topDockCollapsed',
]

const loadSetting = (key: string, defaultValue: unknown) => {
    if (key === 'toolbar') {
        // Each step runs once, in order, under its own flag.
        const steps = [
            ['toolbarEditorLayoutMigrated', migrateToolbar],
            ['toolbarExportMigrated', insertExportLevel],
            ['toolbarPreviewAssetsMigrated', insertPreviewAssets],
            ['toolbarSessionRestoreMigrated', insertSessionRestore],
            ['toolbarMinimapMigrated', insertMinimap],
            ['toolbarStatisticsMigrated', insertStatistics],
            ['toolbarExportVideoMigrated', insertExportVideo],
            ['toolbarTimingMigrated', insertTiming],
        ] as const
        const pending = steps.filter(([flag]) => storageGet(flag, false) !== true)
        const loaded = storageGet(key, defaultValue)
        if (!pending.length) return loaded
        let migrated = loaded
        if (Array.isArray(migrated) && migrated.every(Array.isArray))
            for (const [, migrate] of pending) migrated = migrate(migrated as unknown[][])
        try {
            // Persist the migrated groups before marking them complete. Afterwards, removing
            // a new action is a customization, even when it recreates the old default.
            if (migrated !== loaded) storageSet(key, migrated)
            for (const [flag] of pending) storageSet(flag, true)
        } catch {
            // Unavailable storage still allows the migrated toolbar in this tab.
        }
        return migrated
    }
    if (
        (key === 'showGroups' || key === 'showStages') &&
        panelStateKeys.some((other) => storageGet(other, undefined) !== undefined)
    )
        return storageGet(key, false)
    const legacyKey = legacyKeys[key]
    const legacy = legacyKey === undefined ? undefined : storageGet(legacyKey, undefined)
    if (legacyKey !== undefined && legacy !== undefined) {
        try {
            if (storageGet(key, undefined) === undefined) storageSet(key, legacy)
        } catch {
            // Storage is full: moved on a later start.
            return legacy
        }
        storageRemove(legacyKey)
    }
    return storageGet(key, defaultValue)
}

const migrateSetting = (key: string, value: unknown) => {
    // An unreleased layout briefly saved a single preview side.
    if (key === 'previewPosition' && value === 'side') return 'left'
    if (key === 'toolbar' && Array.isArray(value) && value.every(Array.isArray))
        return migrateToolbar(value, false)
    return (key === 'defaultNotePropertiesPresets' || key === 'defaultSlidePropertiesPresets') &&
        Array.isArray(value)
        ? value.map(migratePreset)
        : value
}

const normalize = <T extends Type.TSchema>(schema: T, value: unknown) =>
    Value.Decode(schema, Value.Repair(schema, value))

// The settings keys safe mode may write.
registerSettingKeys(Object.keys(settingsProperties))

const settingRefreshers = new Map<string, () => void>()

/** Refresh cached settings from storage. */
export const refreshSettings = (keys: (keyof typeof settingsProperties)[]) => {
    for (const key of keys) settingRefreshers.get(key)?.()
}

export const settings = Object.defineProperties(
    {},
    Object.fromEntries(
        Object.entries(settingsProperties).map(([key, schema]) => {
            const defaultValue = Value.Create(schema)
            const loaded = loadSetting(key, defaultValue)
            const prop = shallowRef(
                normalize(
                    schema,
                    migrateSetting(
                        key,
                        key === 'keyboardShortcuts'
                            ? mergeShortcutDefaults(loaded, defaultValue as Record<string, string>)
                            : loaded,
                    ),
                ),
            )
            let refreshing = false
            settingRefreshers.set(key, () => {
                refreshing = true
                try {
                    prop.value = normalize(
                        schema,
                        migrateSetting(key, loadSetting(key, defaultValue)),
                    )
                } finally {
                    refreshing = false
                }
            })
            watch(
                prop,
                (value) => {
                    if (refreshing) return
                    try {
                        if (Value.Equal(value, defaultValue)) {
                            storageRemove(key)
                        } else {
                            storageSet(key, value)
                        }
                    } catch (error) {
                        // Storage is full: the setting still applies in this tab.
                        console.error('Failed to save setting:', error)
                    }
                },
                { flush: 'sync' },
            )

            return [
                key,
                {
                    enumerable: true,
                    get: () => prop.value,
                    set: (value: unknown) =>
                        (prop.value = normalize(schema, migrateSetting(key, value))),
                },
            ]
        }),
    ),
) as {
    [K in keyof typeof settingsProperties]: Type.StaticDecode<(typeof settingsProperties)[K]>
}

setFilePickerChoice(
    () => settings.filePicker,
    () => {
        settings.filePicker = 'disabled'
    },
)

// The former zone width, a percentage of the pane; and the auto save settings, retired with the
// auto save: a new visit continues the most recent session instead.
try {
    storageRemove('touchQuickScrollZone')
    storageRemove('autoSave')
    storageRemove('autoSaveDelay')
} catch {
    // Storage is unavailable.
}

let resetting = false

/** Whether Reset Settings… is running, changing its keys one at a time. */
export const isResettingSettings = () => resetting

export const resetSettings = () => {
    resetting = true
    try {
        for (const [key, schema] of Object.entries(settingsProperties)) {
            // The shortcuts have their own reset; a reset must not undo an opt-out from the statistics.
            if (key === 'keyboardShortcuts' || key === 'usageStatistics') continue
            Reflect.set(settings, key, Value.Create(schema))
        }
    } finally {
        resetting = false
    }
    return takeStoppedVideoMarkers()
}

export const resetKeybinds = () => {
    settings.keyboardShortcuts = normalize(
        settingsProperties.keyboardShortcuts,
        Value.Create(settingsProperties.keyboardShortcuts),
    )
}

/** Whether a setting still has its default, for the usage statistics' `toolbarCustomized`. */
export const hasDefaultValue = (key: keyof typeof settingsProperties) =>
    Value.Equal(settings[key], Value.Create(settingsProperties[key]))
