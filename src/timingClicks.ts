import { maxBeat } from './chart/limits'
import { roundBoundary, type BpmIntegral } from './state/integrals/bpms'

// If clicks are too close to sound separately, prefer the start of a
// section over the end of a short bar. Both use the same downbeat sound.
const priority = { beat: 0, bar: 1, section: 2 }

export type PreviewBeat = {
    readonly timeS: number
    readonly kind: keyof typeof priority
}

export type TimingClickKind = 'beat' | 'downbeat'

export type TimingLoopRange = {
    readonly startS: number
    readonly endS: number
}

export const TIMING_PLAYBACK_SPEEDS = [0.25, 0.5, 1] as const
export type TimingPlaybackSpeed = (typeof TIMING_PLAYBACK_SPEEDS)[number]

export const MIN_LOOP_DURATION_S = 0.1
export const MIN_CLICK_INTERVAL_S = 0.02

/** Like the chart grid, clicks restart at each bar, including partial beats at a meter change. */
export const generatePreviewBeats = (
    bpms: readonly BpmIntegral[],
    offset: number,
    durationS: number,
): PreviewBeat[] => {
    const beats: PreviewBeat[] = []
    for (let i = 0; i < bpms.length; i++) {
        const section = bpms[i]
        if (!section) continue
        const startS = section.y + offset
        const period = section.s
        const span = (bpms[i + 1]?.x ?? Infinity) - section.x
        const meter = section.meter
        const clicksPerBar = Math.max(1, Math.ceil(roundBoundary(meter)))
        const barS = period * meter
        // A sub-beat meter can be arbitrarily small. Skip bars too close together
        // to sound separately at the slowest playback speed.
        const stride =
            meter < 1
                ? Math.max(1, Math.ceil((MIN_CLICK_INTERVAL_S * TIMING_PLAYBACK_SPEEDS[0]) / barS))
                : 1
        const firstBar = Math.max(0, Math.floor((-startS - 1e-6) / barS))
        if (!Number.isSafeInteger(stride) || !Number.isSafeInteger(firstBar)) continue
        for (let k = 0; k < maxBeat; k++) {
            const bar = firstBar + stride * Math.floor(k / clicksPerBar)
            const beatInBar = k % clicksPerBar
            const beat = bar * meter + beatInBar
            if (beat >= span - 1e-6) break
            const timeS = startS + beat * period
            if (timeS > durationS + 1e-6) break
            if (timeS >= -1e-6)
                beats.push({
                    timeS: Math.max(0, timeS),
                    kind: beat === 0 ? 'section' : beatInBar === 0 ? 'bar' : 'beat',
                })
        }
    }
    return beats
}

export type ScheduledPreviewClick = {
    readonly when: number
    readonly kind: PreviewBeat['kind']
    readonly lap: number
    readonly beatIndex: number
}

export type PreviewClickWatermark = {
    lap: number
    beatIndex: number
}

const lowerBoundBeats = (beats: readonly { readonly timeS: number }[], targetS: number): number => {
    let lo = 0
    let hi = beats.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if ((beats[mid]?.timeS ?? 0) < targetS) lo = mid + 1
        else hi = mid
    }
    return lo
}

/**
 * Plans look-ahead clicks by beat index for `startBpmPreviewPlayer` and unit tests.
 * Uses half-open `[loop.startS, loop.endS)` per lap so loop wraps never double-click.
 */
export const planBpmPreviewClicks = (params: {
    readonly beats: readonly PreviewBeat[]
    readonly durationS: number
    readonly epochContextStart: number
    readonly epochAudioStart: number
    readonly rate: number
    readonly loop: TimingLoopRange | null
    readonly windowStartCtx: number
    readonly windowEndCtx: number
    readonly watermark: PreviewClickWatermark
}): ScheduledPreviewClick[] => {
    const {
        beats,
        epochContextStart,
        epochAudioStart,
        rate,
        loop,
        windowStartCtx,
        windowEndCtx,
        watermark,
    } = params
    if (beats.length === 0 || !(rate > 0) || windowEndCtx <= windowStartCtx) return []

    const elapsedStart = Math.max(0, windowStartCtx - epochContextStart) * rate
    // Look across the window edge and loop wrap for the next accent.
    // Advance the watermark only inside the requested window.
    const elapsedEnd = (windowEndCtx + MIN_CLICK_INTERVAL_S - epochContextStart) * rate
    if (elapsedEnd <= elapsedStart) return []

    const out: ScheduledPreviewClick[] = []
    const queue = (click: ScheduledPreviewClick) => {
        let last = out.at(-1)
        while (
            last &&
            click.when - last.when < MIN_CLICK_INTERVAL_S - 1e-9 &&
            priority[click.kind] > priority[last.kind]
        ) {
            out.pop()
            last = out.at(-1)
        }
        if (click.when >= windowEndCtx - 1e-9) return
        out.push(click)
        watermark.lap = click.lap
        watermark.beatIndex = click.beatIndex
    }

    if (!loop) {
        const fromA = epochAudioStart + elapsedStart
        const toA = Math.min(params.durationS - 1e-6, epochAudioStart + elapsedEnd)
        const loIdx = lowerBoundBeats(beats, fromA - 1e-6)
        const hiIdx = lowerBoundBeats(beats, toA)
        const firstIdx = watermark.lap === 0 ? Math.max(loIdx, watermark.beatIndex + 1) : loIdx
        for (let idx = firstIdx; idx < hiIdx; idx++) {
            const beat = beats[idx]
            if (!beat) continue
            const when = epochContextStart + (beat.timeS - epochAudioStart) / rate
            queue({ when, kind: beat.kind, lap: 0, beatIndex: idx })
        }
        return out
    }

    const loopLen = loop.endS - loop.startS
    if (!(loopLen > 0)) return []

    const loopBeatStart = lowerBoundBeats(beats, loop.startS - 1e-6)
    const loopBeatEnd = lowerBoundBeats(beats, loop.endS - 1e-6)
    if (loopBeatEnd <= loopBeatStart) return []

    const startOffsetInLoop = epochAudioStart - loop.startS
    const totalStart = startOffsetInLoop + elapsedStart
    const totalEnd = startOffsetInLoop + elapsedEnd
    const startLap = Math.max(0, Math.floor(totalStart / loopLen))
    const endLap = Math.max(startLap, Math.floor((totalEnd - 1e-9) / loopLen))

    for (let lap = startLap; lap <= endLap; lap++) {
        if (lap < watermark.lap) continue
        const lapOriginElapsed = lap * loopLen - startOffsetInLoop
        const segStartA =
            lap === startLap ? loop.startS + Math.max(0, totalStart - lap * loopLen) : loop.startS
        const segEndA =
            lap === endLap ? loop.startS + Math.min(loopLen, totalEnd - lap * loopLen) : loop.endS
        if (segEndA <= segStartA) continue

        const loIdx = Math.max(loopBeatStart, lowerBoundBeats(beats, segStartA - 1e-6))
        const hiIdx = Math.min(loopBeatEnd, lowerBoundBeats(beats, segEndA))
        const firstIdx = lap === watermark.lap ? Math.max(loIdx, watermark.beatIndex + 1) : loIdx

        for (let idx = firstIdx; idx < hiIdx; idx++) {
            const beat = beats[idx]
            if (!beat) continue
            const beatElapsed = lapOriginElapsed + (beat.timeS - loop.startS)
            const when = epochContextStart + beatElapsed / rate
            queue({ when, kind: beat.kind, lap, beatIndex: idx })
        }
    }

    return out
}

export type TimingClickBuffers = {
    readonly sampleRate: number
    readonly beat: AudioBuffer
    readonly downbeat: AudioBuffer
}

export type TimingMixGains = {
    readonly songGain: number
    readonly clickGain: number
}

type ClickSpec = {
    readonly f1: number
    readonly tau1: number
    readonly f2: number
    readonly a2: number
    readonly tau2: number
    readonly durationS: number
    readonly level: number
}

const ATTACK_S = 0.0005
const RELEASE_S = 0.005
const NYQUIST_RATIO = 0.45

const CLICK_SPECS: Record<TimingClickKind, ClickSpec> = {
    beat: {
        f1: 2000,
        tau1: 0.009,
        f2: 3170,
        a2: 0.45,
        tau2: 0.0045,
        durationS: 0.045,
        level: 0.7,
    },
    downbeat: {
        f1: 2960,
        tau1: 0.014,
        f2: 4690,
        a2: 0.5,
        tau2: 0.008,
        durationS: 0.08,
        level: 1.0,
    },
}

const clampPercent = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0

/**
 * Computes linear song and click gains from `0..100` percentage sliders without clipping.
 * Scales both channels equally by `1 / max(1, s + c)` so `songGain + clickGain <= 1`
 * for every slider pair, and toggling click mute never alters `songGain`.
 */
export const computeTimingMixGains = (
    bgmVolumePct: number,
    clickVolumePct: number,
): TimingMixGains => {
    const s = clampPercent(bgmVolumePct) / 100
    const c = clampPercent(clickVolumePct) / 100
    const k = 1 / Math.max(1, s + c)
    return {
        songGain: s * k,
        clickGain: c * k,
    }
}

/**
 * Synthesizes a two-partial percussive click impulse with raised-cosine attack and release.
 * Partials above `0.45 * sampleRate` are omitted to avoid aliasing, and peak amplitude is
 * normalized to the click kind's target peak level (`0.7` beat, `1.0` downbeat).
 */
export const renderTimingClickSamples = (
    sampleRate: number,
    kind: TimingClickKind,
): Float32Array => {
    const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000
    const spec = CLICK_SPECS[kind]
    const length = Math.max(1, Math.round(spec.durationS * safeRate))
    const samples = new Float32Array(length)
    const maxFreq = NYQUIST_RATIO * safeRate
    const useF1 = spec.f1 <= maxFreq
    const useF2 = spec.f2 <= maxFreq
    if (!useF1 && !useF2) return samples

    const durationS = length / safeRate
    const releaseStart = Math.max(0, durationS - RELEASE_S)
    const twoPi = 2 * Math.PI
    let maxAbs = 0

    for (let i = 0; i < length; i++) {
        const t = i / safeRate
        let window = 1
        if (t < ATTACK_S) {
            window *= 0.5 - 0.5 * Math.cos((Math.PI * t) / ATTACK_S)
        }
        if (t > releaseStart) {
            const remaining = Math.max(0, durationS - t)
            window *= 0.5 - 0.5 * Math.cos((Math.PI * remaining) / RELEASE_S)
        }

        let value = 0
        if (useF1) value += Math.sin(twoPi * spec.f1 * t) * Math.exp(-t / spec.tau1)
        if (useF2) value += spec.a2 * Math.sin(twoPi * spec.f2 * t) * Math.exp(-t / spec.tau2)
        value *= window
        samples[i] = value
        const abs = Math.abs(value)
        if (abs > maxAbs) maxAbs = abs
    }

    if (maxAbs > 0) {
        const scale = spec.level / maxAbs
        for (let i = 0; i < length; i++) {
            samples[i] = (samples[i] ?? 0) * scale
        }
    }

    return samples
}

let cachedBuffers: TimingClickBuffers | undefined

const buildBuffer = (context: BaseAudioContext, samples: Float32Array): AudioBuffer => {
    const buffer = context.createBuffer(1, samples.length, context.sampleRate)
    buffer.getChannelData(0).set(samples)
    return buffer
}

/**
 * Returns pre-rendered beat and downbeat click `AudioBuffer`s for `context.sampleRate`,
 * caching the most recently generated sample rate.
 */
export const getTimingClickBuffers = (context: BaseAudioContext): TimingClickBuffers => {
    const rate = context.sampleRate
    if (cachedBuffers?.sampleRate === rate) return cachedBuffers
    cachedBuffers = {
        sampleRate: rate,
        beat: buildBuffer(context, renderTimingClickSamples(rate, 'beat')),
        downbeat: buildBuffer(context, renderTimingClickSamples(rate, 'downbeat')),
    }
    return cachedBuffers
}

/** Clears the cached click buffers (primarily for isolated tests). */
export const clearTimingClickCache = () => {
    cachedBuffers = undefined
}
