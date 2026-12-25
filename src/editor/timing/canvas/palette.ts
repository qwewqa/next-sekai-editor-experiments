import type { Theme } from '../../../themes'

export type TimingCanvasPalette = {
    readonly bg: string
    readonly loopBarBg: string
    readonly loopHandleBg: string
    readonly rulerBg: string
    readonly rulerBorder: string
    readonly rulerText: string
    readonly rulerTick: string
    readonly noteStripBg: string
    readonly noteTick: string
    readonly detectedLaneBg: string
    readonly detectedBeatTick: string
    readonly detectedBarTick: string
    readonly halo: string
    readonly playhead: string
    readonly barLine: string
    readonly beatLine: string
    readonly subdivisionLine: string
    readonly selectedAccent: string
    readonly flagLine: string
    readonly flagPillBg: string
    readonly flagPillText: string
    readonly flagPillSelectedBg: string
    readonly flagPillSelectedText: string
    readonly candidate: string
    readonly fitPreviewLine: string
    readonly fitPreviewBarLine: string
    readonly snapMagnetLine: string
    readonly contextGuideLine: string
    readonly waveformPeak: string
    readonly waveformRms: string
    readonly waveformCenterLine: string
    readonly waveformDivider: string
    readonly loopFill: string
    readonly loopEdge: string
    readonly weakRegionFill: string
    readonly weakRegionHatch: string
    readonly overviewViewportFill: string
    readonly overviewViewportStroke: string
    readonly readoutBg: string
    readonly readoutBorder: string
    readonly readoutText: string
    readonly loupeBg: string
    readonly loupeBorder: string
    readonly loupeOriginLine: string
}

type RgbStop = readonly [number, number, number, number]

// Luminance-capped perceptual ramp: silence matches theme `bg`, peak caps at #e0c270
// (WCAG relative luminance Y = 0.556) so white barlines and playhead stay readable.
const DARK_LUT_STOPS: readonly RgbStop[] = [
    [0.0, 35, 37, 57], // #232539 (dark theme --color-bg)
    [0.25, 49, 57, 110], // #31396e
    [0.55, 39, 113, 141], // #27718d
    [0.82, 196, 154, 58], // #c49a3a
    [1.0, 224, 194, 112], // #e0c270 (Y = 0.556)
]

const LIGHT_LUT_STOPS: readonly RgbStop[] = [
    [0.0, 64, 68, 100], // #404464 (light theme --color-bg)
    [0.25, 73, 79, 130], // #494f82
    [0.55, 44, 122, 150], // #2c7a96
    [0.82, 196, 154, 58], // #c49a3a
    [1.0, 224, 194, 112], // #e0c270 (Y = 0.556)
]

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4

export const packRgba = (r: number, g: number, b: number, a = 255): number =>
    IS_LITTLE_ENDIAN
        ? ((a & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)
        : ((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255)

export const unpackRgba = (packed: number): readonly [number, number, number, number] =>
    IS_LITTLE_ENDIAN
        ? [packed & 255, (packed >>> 8) & 255, (packed >>> 16) & 255, (packed >>> 24) & 255]
        : [(packed >>> 24) & 255, (packed >>> 16) & 255, (packed >>> 8) & 255, packed & 255]

const buildLut = (stops: readonly RgbStop[]): Uint32Array => {
    const lut = new Uint32Array(256)
    const first = stops[0] ?? ([0, 0, 0, 0] as const)
    const last = stops[stops.length - 1] ?? first
    for (let i = 0; i < 256; i++) {
        const t = i / 255
        let lo = first
        let hi = last
        for (let s = 0; s < stops.length - 1; s++) {
            const a = stops[s]
            const b = stops[s + 1]
            if (a && b && t >= a[0] && t <= b[0]) {
                lo = a
                hi = b
                break
            }
        }
        const span = hi[0] - lo[0]
        const u = span > 0 ? (t - lo[0]) / span : 0
        const r = Math.round(lo[1] + (hi[1] - lo[1]) * u)
        const g = Math.round(lo[2] + (hi[2] - lo[2]) * u)
        const b = Math.round(lo[3] + (hi[3] - lo[3]) * u)
        lut[i] = packRgba(r, g, b, 255) >>> 0
    }
    return lut
}

const SCALOGRAM_LUTS: Readonly<Record<Theme, Uint32Array>> = {
    dark: buildLut(DARK_LUT_STOPS),
    light: buildLut(LIGHT_LUT_STOPS),
}

// Overlay hues are WCAG- and CVD-checked against both theme grounds (#404464 / #232539)
// and avoid #ff9b42, which stays exclusive to History change marks.
const SHARED_OVERLAYS = {
    halo: 'rgba(14, 15, 28, 0.85)',
    playhead: '#ffffff',
    barLine: 'rgba(255, 255, 255, 0.92)',
    beatLine: 'rgba(255, 255, 255, 0.28)',
    subdivisionLine: 'rgba(255, 255, 255, 0.11)',
    selectedAccent: '#67e8f9',
    flagLine: '#f472ff',
    flagPillBg: '#4a1d54',
    flagPillText: '#ffffff',
    flagPillSelectedBg: '#f472ff',
    flagPillSelectedText: '#1a0d24',
    candidate: '#c4b5fd',
    fitPreviewLine: 'rgba(119, 239, 220, 0.55)',
    fitPreviewBarLine: '#77efdc',
    snapMagnetLine: '#77efdc',
    contextGuideLine: 'rgba(255, 255, 255, 0.72)',
    waveformPeak: '#a5b4fc',
    waveformRms: 'rgba(165, 180, 252, 0.35)',
    waveformCenterLine: 'rgba(255, 255, 255, 0.14)',
    waveformDivider: 'rgba(255, 255, 255, 0.16)',
    noteTick: '#7fffd3',
    detectedBeatTick: 'rgba(196, 181, 253, 0.6)',
    detectedBarTick: '#e9d5ff',
    loopHandleBg: '#67e8f9',
    loopFill: 'rgba(103, 232, 249, 0.12)',
    loopEdge: 'rgba(103, 232, 249, 0.78)',
    weakRegionFill: 'rgba(255, 218, 124, 0.14)',
    weakRegionHatch: 'rgba(255, 218, 124, 0.44)',
    overviewViewportFill: 'rgba(255, 255, 255, 0.16)',
    overviewViewportStroke: 'rgba(255, 255, 255, 0.85)',
    readoutBg: 'rgba(14, 15, 28, 0.92)',
    readoutBorder: 'rgba(255, 255, 255, 0.28)',
    readoutText: '#ffffff',
    loupeBorder: 'rgba(255, 255, 255, 0.36)',
    loupeOriginLine: 'rgba(255, 255, 255, 0.45)',
    rulerText: 'rgba(255, 255, 255, 0.86)',
    rulerTick: 'rgba(255, 255, 255, 0.35)',
} as const

const PALETTES: Readonly<Record<Theme, TimingCanvasPalette>> = {
    dark: {
        ...SHARED_OVERLAYS,
        bg: '#232539',
        loopBarBg: '#1e2033',
        rulerBg: '#292b42',
        rulerBorder: 'rgba(255, 255, 255, 0.12)',
        noteStripBg: '#1c1e30',
        detectedLaneBg: '#1c1e30',
        loupeBg: 'rgba(20, 22, 36, 0.96)',
    },
    light: {
        ...SHARED_OVERLAYS,
        bg: '#404464',
        loopBarBg: '#4c5073',
        rulerBg: '#5b5c7c',
        rulerBorder: 'rgba(255, 255, 255, 0.18)',
        noteStripBg: '#363a58',
        detectedLaneBg: '#363a58',
        loupeBg: 'rgba(42, 46, 74, 0.96)',
    },
}

export const getTimingCanvasPalette = (theme: Theme): TimingCanvasPalette => PALETTES[theme]

export const getScalogramLut = (theme: Theme): Uint32Array => SCALOGRAM_LUTS[theme]
