export type TimingClickKind = 'beat' | 'downbeat'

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
 * Computes clip-proof linear song and click gains from `0..100` percentage sliders.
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
 * normalized cleanly to the click kind's target peak level (`0.7` beat, `1.0` downbeat).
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
