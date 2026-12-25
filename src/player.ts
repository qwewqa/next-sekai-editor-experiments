import { computed, ref, shallowRef, watch } from 'vue'
import { createDisplayClock } from './displayClock'
import { playbackBgm as bgm } from './history/bgm'
import { bpms } from './history/bpms'
import { store } from './history/store'
import { createPlayerAudio, type PlayerAudio } from './playerAudio'
import { createSoundScheduler } from './playerSoundScheduler'
import { assetSession, setAudioDecoder, sfxSlots } from './preview/assets'
import { settings } from './settings'
import type { State } from './state'
import type { Bgm } from './state/bgm'
import {
    MIN_LOOP_DURATION_S,
    computeTimingMixGains,
    getTimingClickBuffers,
    planBpmPreviewClicks,
    type PreviewClickWatermark,
    type TimingLoopRange,
} from './timingClicks'
import { decodeWithinLimit } from './utils/bgmLimit'
import { optional } from './utils/optional'

export const startupDelay = 0.2
const scheduleInterval = 25
// A running context whose clock stands still this long (ms) has stalled.
const stallTime = 500
// Play stops if the audio clock has not moved this long (ms) after Play. An audition is
// dropped the same way.
const startDeadline = 3000
// A resume() still pending after this long (ms) is taken as one that never settles.
const resumeTimeout = startDeadline

let context = new AudioContext()

const sfxBuffers = {
    normalTap: optional<AudioBuffer>(),
    criticalTap: optional<AudioBuffer>(),
    normalFlick: optional<AudioBuffer>(),
    criticalFlick: optional<AudioBuffer>(),
    normalTrace: optional<AudioBuffer>(),
    criticalTrace: optional<AudioBuffer>(),
    normalTick: optional<AudioBuffer>(),
    criticalTick: optional<AudioBuffer>(),
    normalActive: optional<AudioBuffer>(),
    criticalActive: optional<AudioBuffer>(),
}

const state = shallowRef<{
    token: symbol
    speed: number
    bgmTime: number
    // Audio time at which bgmTime begins, including any initial preroll.
    contextTime: number

    sounds: ReturnType<typeof createSoundScheduler>
}>()
export const isPlaying = computed(() => !!state.value)

export const isBgmEnabled = ref(true)
watch(isBgmEnabled, () => {
    if (!state.value) return

    const value = isBgmEnabled.value ? settings.playBgmVolume : 0

    state.value.sounds.setBgmVolume(value)
})

export const isSfxEnabled = ref(true)
watch(isSfxEnabled, () => {
    if (!state.value) return

    const value = isSfxEnabled.value ? settings.playSfxVolume : 0

    state.value.sounds.setSfxVolume(value)
})

let preview: PlayerAudio | undefined
let scheduler: ReturnType<typeof setInterval> | undefined
let startCheck: ReturnType<typeof setTimeout> | undefined
let areSfxReady = false
// The clock when the context was found stuck: Play replaces it while its clock still reads this.
let stuckAt: number | undefined
// The resume() calls still pending on the context, and when the first of them was made.
let pendingResumes = 0
let resumeSince: number | undefined
// Whether the current context has ever reached 'running' (guards async microtask auditions).
let contextUnlocked = context.state === 'running'
// The clock's last reading while playing, and when it changed.
let clockReading: { time: number; at: number } | undefined
/** The hash of the BGM Play started without audio, while it is still decoding. */
let awaitedBgm: string | undefined
const scheduleAudio = () => {
    if (!state.value) return
    // Audio that arrives for the BGM Play started with plays from there on.
    const { buffer, meta } = bgm.value
    if (awaitedBgm !== undefined && buffer && meta?.hash === awaitedBgm) {
        awaitedBgm = undefined
        state.value.sounds.adoptBgm(buffer)
    }
    if (!areSfxReady) return
    state.value.sounds.schedule()
}

const clearScheduler = () => {
    clearInterval(scheduler)
    scheduler = undefined
}

// Marks a running context for replacement at the next Play when its clock stands still,
// for example after a route change.
const checkClock = () => {
    const time = context.currentTime
    const at = performance.now()
    if (clockReading?.time !== time || document.visibilityState !== 'visible')
        clockReading = { time, at }
    else if (at - clockReading.at >= stallTime) stuckAt = time
}

const updateScheduler = () => {
    clearScheduler()
    clockReading = undefined
    if (context.state === 'running') contextUnlocked = true
    if (!state.value || context.state !== 'running') return
    scheduleAudio()
    // Audio scheduling must not depend on whether the preview renders a frame.
    scheduler = setInterval(() => {
        checkClock()
        scheduleAudio()
    }, scheduleInterval)
}

context.addEventListener('statechange', updateScheduler)

export const getPlayerTime = () => {
    if (!state.value) return
    return (
        Math.max(0, context.currentTime - state.value.contextTime) * state.value.speed +
        state.value.bgmTime
    )
}

// Drawing only; pausing and scheduling read the audio clock.
const displayClock = createDisplayClock()
let displayClockState: typeof state.value

export const getPlayerDisplayTime = () => {
    const current = state.value
    if (!current) return
    if (displayClockState !== current) {
        displayClockState = current
        displayClock.reset()
    }
    const audioTime = displayClock.read(
        context.currentTime,
        performance.now() / 1000,
        context.state === 'running',
    )
    return Math.max(0, audioTime - current.contextTime) * current.speed + current.bgmTime
}

// Decodes in flight on each context: a replaced context is closed only once its decodes settle.
const decodes = new Map<AudioContext, number>()

const decode = (data: ArrayBuffer) => {
    const decoding = context
    decodes.set(decoding, (decodes.get(decoding) ?? 0) + 1)
    return decoding.decodeAudioData(data).finally(() => {
        const left = (decodes.get(decoding) ?? 1) - 1
        if (left) decodes.set(decoding, left)
        else decodes.delete(decoding)
        if (!left && decoding !== context) closeContext(decoding)
    })
}

/** Decodes audio bytes, within the BGM length limit (`decodeWithinLimit`). */
export const loadBgm = (data: ArrayBuffer) => decodeWithinLimit(data, decode)

/**
 * `onFailure` runs when this start fails, because the audio clock did not move or resume()
 * was rejected.
 */
export const startPlayer = (
    bgmTime: number,
    speed: number,
    onFailure: () => void,
    delay = startupDelay,
) => {
    setAudioSession()
    // Inside the Play gesture, where a new context can start.
    const replace = needsNewContext()
    stopPlayback(replace)
    if (replace) replaceContext()

    const startTime = context.currentTime
    const contextTime = startTime + delay

    const token = Symbol()
    state.value = {
        token,
        speed,
        bgmTime,
        contextTime,

        sounds: createSoundScheduler({
            context,
            source: () => ({ store: store.value, bpms: bpms.value }),
            buffers: { sfx: sfxBuffers, bgm: bgm.value },
            volumes: {
                bgm: () => (isBgmEnabled.value ? settings.playBgmVolume : 0),
                sfx: () => (isSfxEnabled.value ? settings.playSfxVolume : 0),
            },
            start: { time: bgmTime, contextTime, speed },
        }),
    }
    const fail = () => {
        stopPlayback(true)
        onFailure()
    }
    resumeContext(() => {
        if (state.value?.token === token) fail()
    })
    stopPreviewPlayer()

    state.value.sounds.startBgm()
    awaitedBgm = bgm.value.buffer ? undefined : bgm.value.meta?.hash

    // Queue the first window even if resume is pending; native audio starts and
    // the cursor share the same suspended clock, and stop cancels these sources.
    scheduleAudio()
    updateScheduler()

    // If the clock has not moved, stop. The next Play replaces the context if its clock still
    // has not.
    startCheck = setTimeout(() => {
        startCheck = undefined
        if (state.value?.token !== token || context.currentTime > startTime) return
        stuckAt = startTime
        fail()
    }, startDeadline)
}

// `immediately` skips the fade, because a fade on a clock that stands still never ends.
const stopPlayback = (immediately: boolean) => {
    displayClockState = undefined
    awaitedBgm = undefined
    clearScheduler()
    clearTimeout(startCheck)
    startCheck = undefined
    if (!state.value) return

    state.value.sounds.stop(immediately)

    state.value = undefined
}

export const stopPlayer = () => {
    stopPlayback(false)
}

export const previewPlayer = (bgmTime: number) => {
    const duration = settings.playPreviewDuration / 1000
    if (duration <= 0) return

    setAudioSession()
    stopPreviewPlayer()
    // Auditions flush in an async Vue microtask; avoid poisoning stuck/pending-resume tracking
    // before the context has ever unlocked on a direct user gesture.
    const trackPending = contextUnlocked || context.state === 'running'
    const audio = startPreview(bgmTime, duration, trackPending)
    resumeContext(() => {
        if (audio && preview === audio) stopPreviewPlayer()
    }, trackPending)
}

const startPreview = (bgmTime: number, duration: number, trackStuck: boolean) => {
    if (!bgm.value.buffer) return

    const offset = bgmTime + bgm.value.offset
    if (offset < 0) return

    const audio = createPlayerAudio(
        context,
        { buffer: bgm.value.buffer },
        settings.playBgmVolume,
        () => {
            if (preview === audio) preview = undefined
        },
    )
    preview = audio

    const started = context
    const time = started.currentTime
    audio.envelope(time, duration)
    audio.start(time, offset, duration)
    // An audition must not play when a context that could not start runs much later by itself.
    setTimeout(() => {
        if (started !== context || started.currentTime > time) return
        if (trackStuck) stuckAt = time
        audio.stop()
    }, startDeadline)
    return audio
}

/** The sound effects as loaded now, for an export's mix. */
export const loadedSfx = (): Partial<Record<keyof typeof sfxBuffers, AudioBuffer>> =>
    Object.fromEntries(Object.entries(sfxBuffers).filter(([, buffer]) => buffer))

/**
 * Plays a fixed chart from `time` with its own BGM and volumes, on Play's context, for a dialog
 * that previews a clip. The editor's playback stops, and its cursor is left alone.
 */
export const startClipPlayer = (options: {
    time: number
    source: Pick<State, 'store' | 'bpms'>
    bgm: Bgm
    /** Read as sounds are queued, and again by `applyVolumes`. */
    volumes: () => { bgm: number; sfx: number }
    onFailure: () => void
}) => {
    setAudioSession()
    const replace = needsNewContext()
    stopPlayback(replace)
    stopPreviewPlayer()
    if (replace) replaceContext()
    const started = context
    const startTime = started.currentTime
    const contextTime = startTime + startupDelay
    const sounds = createSoundScheduler({
        context: started,
        source: () => options.source,
        buffers: { sfx: sfxBuffers, bgm: options.bgm },
        volumes: { bgm: () => options.volumes().bgm, sfx: () => options.volumes().sfx },
        start: { time: options.time, contextTime, speed: 1 },
    })
    let stopped = false
    const clock = createDisplayClock()
    const tick = () => {
        if (started.state === 'running' && areSfxReady) sounds.schedule()
    }
    const interval = setInterval(tick, scheduleInterval)
    const check = setTimeout(() => {
        if (stopped || started.currentTime > startTime) return
        stuckAt = startTime
        fail()
    }, startDeadline)
    const stop = (immediately = false) => {
        if (stopped) return
        stopped = true
        clearInterval(interval)
        clearTimeout(check)
        sounds.stop(immediately)
    }
    const fail = () => {
        stop(true)
        options.onFailure()
    }
    resumeContext(() => {
        if (!stopped) fail()
    })
    sounds.startBgm()
    if (areSfxReady) sounds.schedule()
    return {
        /** The chart time now playing, smoothed for drawing. */
        time: () =>
            Math.max(
                0,
                clock.read(
                    started.currentTime,
                    performance.now() / 1000,
                    started.state === 'running',
                ) - contextTime,
            ) + options.time,
        stop,
        /** Sets the playing sounds to the volumes as they are now. */
        applyVolumes() {
            if (stopped) return
            const { bgm, sfx } = options.volumes()
            sounds.setBgmVolume(bgm)
            sounds.setSfxVolume(sfx)
        },
    }
}

const bpmPreviewLookAhead = 0.12
const bpmPreviewScheduleInterval = 30
const bpmPreviewInterruptGrace = 500
const bpmPreviewClickDedupS = 0.02
const bpmPreviewEofWrapS = 0.05

export type BpmPreviewPlayerOptions = {
    buffer: AudioBuffer
    startTimeS: number
    beats: () => readonly { readonly timeS: number; readonly isDownbeat: boolean }[]
    clicksEnabled: () => boolean
    /** Initial BGM volume (`0..100`), defaults to `settings.timingBgmVolume`. */
    bgmVolume?: () => number
    /** Initial click volume (`0..100`), defaults to `settings.timingClickVolume`. */
    clickVolume?: () => number
    /** Playback speed multiplier (`0.5 | 0.75 | 1`), defaults to `1`. */
    playbackRate?: number
    /** Clamped audio loop range `{ startS, endS } | null`, frozen while armed. */
    loopRange?: TimingLoopRange | null
    /** Called when playback stops due to page hiding or unrecovered AudioContext interruption. */
    onInterrupted?: () => void
    onEnded?: () => void
    onFailure: () => void
}

const normalizeLoopRange = (
    loop: TimingLoopRange | null | undefined,
    duration: number,
): TimingLoopRange | null => {
    if (!loop || !Number.isFinite(duration) || duration < MIN_LOOP_DURATION_S) return null
    if (!Number.isFinite(loop.startS) || !Number.isFinite(loop.endS)) return null
    const startS = Math.max(0, Math.min(duration, loop.startS))
    const endS = Math.max(startS, Math.min(duration, loop.endS))
    return endS - startS >= MIN_LOOP_DURATION_S ? { startS, endS } : null
}

const normalizePlaybackRate = (rate: number | undefined): number =>
    rate !== undefined && Number.isFinite(rate) && rate > 0 ? rate : 1

/**
 * Plays a BGM buffer from `startTimeS` with pre-rendered percussive beat and downbeat clicks
 * on Play's managed audio context. Supports varispeed (`0.5×`/`0.75×`/`1×`), clamped loop
 * playback, clip-proof live volume mixing, silent scrubbing, tap-tempo click muting, and
 * WebKit-resilient interruption recovery.
 */
export const startBpmPreviewPlayer = (options: BpmPreviewPlayerOptions) => {
    setAudioSession()
    const replace = needsNewContext()
    stopPlayback(replace)
    stopPreviewPlayer()
    if (replace) replaceContext()
    const started = context
    const startTime = started.currentTime
    const duration = options.buffer.duration
    let bgmPct = options.bgmVolume?.() ?? settings.timingBgmVolume
    let clickPct = options.clickVolume?.() ?? settings.timingClickVolume
    let mix = computeTimingMixGains(bgmPct, clickPct)

    let stopped = false
    let hasRun = started.state === 'running'
    if (hasRun) contextUnlocked = true
    let rate = normalizePlaybackRate(options.playbackRate)
    let loop = normalizeLoopRange(options.loopRange, duration)
    let tapMuted = false
    let scrubbing = false
    let epochToken = 0
    let epochContextStart = startTime + startupDelay
    let epochAudioStart = Math.max(0, Math.min(duration, options.startTimeS))
    let unwrappedBase = 0
    let bgmAudio: PlayerAudio | undefined
    const watermark: PreviewClickWatermark = { lap: -1, beatIndex: -1 }
    const activeClicks = new Set<{ source: AudioBufferSourceNode; when: number }>()
    let lastSoundedClickWhen = -Infinity
    let lastQueuedClickWhen = -Infinity
    const clock = createDisplayClock()
    let localClockReading: { time: number; at: number } | undefined
    let interruptTimer: ReturnType<typeof setTimeout> | undefined

    const targetClickGain = () =>
        !stopped && !scrubbing && !tapMuted && options.clicksEnabled() ? mix.clickGain : 0

    let lastClickBusTarget = targetClickGain()
    const clickBus = new GainNode(started, { gain: lastClickBusTarget })
    clickBus.connect(started.destination)
    clickBus.gain.setValueAtTime(lastClickBusTarget, started.currentTime)

    const applyClickBusGain = (immediate = false) => {
        const target = targetClickGain()
        if (target === lastClickBusTarget && !immediate) return
        lastClickBusTarget = target
        const now = started.currentTime
        if (!immediate && started.state === 'running') {
            clickBus.gain.setTargetAtTime(target, now, 0.01)
        } else {
            clickBus.gain.cancelScheduledValues(now)
            clickBus.gain.setValueAtTime(target, now)
        }
    }

    const clearInterruptTimer = () => {
        if (interruptTimer !== undefined) {
            clearTimeout(interruptTimer)
            interruptTimer = undefined
        }
    }

    const stopClicks = (includeSounding: boolean) => {
        const now = started.currentTime
        let latestSounding = lastSoundedClickWhen
        for (const click of [...activeClicks]) {
            if (!includeSounding && click.when <= now) {
                if (click.when > latestSounding) latestSounding = click.when
                continue
            }
            activeClicks.delete(click)
            click.source.onended = null
            try {
                click.source.stop()
            } catch {
                // Already stopped.
            }
            click.source.disconnect()
        }
        if (includeSounding) {
            lastSoundedClickWhen = -Infinity
            lastQueuedClickWhen = -Infinity
        } else {
            lastSoundedClickWhen = latestSounding
            lastQueuedClickWhen = latestSounding
        }
    }

    const readPositions = (smoothed: boolean) => {
        const ctxT = smoothed
            ? clock.read(started.currentTime, performance.now() / 1000, started.state === 'running')
            : started.currentTime
        const elapsedAudio = Math.max(0, ctxT - epochContextStart) * rate
        const unwrapped = unwrappedBase + elapsedAudio
        if (!loop) {
            return {
                wrapped: Math.min(duration, Math.max(0, epochAudioStart + elapsedAudio)),
                unwrapped,
            }
        }
        const loopLen = loop.endS - loop.startS
        const inLoop = epochAudioStart - loop.startS + elapsedAudio
        const lap = Math.floor(inLoop / loopLen)
        const wrapped = loop.startS + (inLoop - lap * loopLen)
        return {
            wrapped: Math.min(loop.endS, Math.max(loop.startS, wrapped)),
            unwrapped,
        }
    }

    const scheduleClicks = () => {
        if (stopped || started.state !== 'running') return
        const now = started.currentTime
        const at = performance.now()
        if (localClockReading?.time !== now || document.visibilityState !== 'visible') {
            localClockReading = { time: now, at }
        } else if (at - localClockReading.at >= stallTime) {
            stuckAt = now
        }

        applyClickBusGain()

        if (scrubbing || !options.clicksEnabled()) {
            stopClicks(false)
            watermark.lap = -1
            watermark.beatIndex = -1
            return
        }

        if (mix.clickGain <= 0 && !tapMuted) return

        const clickBuffers = getTimingClickBuffers(started)
        const windowStartCtx = Math.max(epochContextStart, now)
        const windowEndCtx = Math.max(windowStartCtx, now + bpmPreviewLookAhead)
        const planned = planBpmPreviewClicks({
            beats: options.beats(),
            epochContextStart,
            epochAudioStart,
            rate,
            loop,
            windowStartCtx,
            windowEndCtx,
            watermark,
        })

        for (const click of planned) {
            if (click.when < now - 0.005) continue
            const when = Math.max(click.when, now)
            if (when - lastQueuedClickWhen < bpmPreviewClickDedupS - 1e-9) continue

            const source = started.createBufferSource()
            source.buffer = click.isDownbeat ? clickBuffers.downbeat : clickBuffers.beat
            source.playbackRate.value = 1
            source.connect(clickBus)
            const entry = { source, when }
            activeClicks.add(entry)
            source.onended = () => {
                activeClicks.delete(entry)
                if (entry.when > lastSoundedClickWhen) lastSoundedClickWhen = entry.when
                source.disconnect()
            }
            source.start(when)
            lastQueuedClickWhen = when
        }
    }

    const resolveStartOffset = (desiredAudioOffset: number, wrapEof: boolean) => {
        if (loop) {
            const upper = wrapEof ? loop.endS - bpmPreviewEofWrapS : loop.endS - 1e-4
            return desiredAudioOffset >= loop.startS && desiredAudioOffset < upper
                ? desiredAudioOffset
                : loop.startS
        }
        const clamped = Math.max(0, Math.min(duration, desiredAudioOffset))
        if (wrapEof && duration > bpmPreviewEofWrapS && clamped >= duration - bpmPreviewEofWrapS) {
            return 0
        }
        return clamped
    }

    const startEpoch = (
        desiredAudioOffset: number,
        nextRate: number,
        nextLoop: TimingLoopRange | null,
        delay: number,
        wrapEof = false,
    ) => {
        if (stopped) return
        const token = ++epochToken
        if (bgmAudio) {
            bgmAudio.stop()
            bgmAudio = undefined
        }
        stopClicks(true)
        watermark.lap = -1
        watermark.beatIndex = -1
        clock.reset()

        rate = nextRate
        loop = nextLoop
        epochAudioStart = resolveStartOffset(desiredAudioOffset, wrapEof)
        epochContextStart = started.currentTime + delay

        const sourceOptions: AudioBufferSourceOptions = {
            buffer: options.buffer,
            playbackRate: rate,
            ...(loop ? { loop: true, loopStart: loop.startS, loopEnd: loop.endS } : {}),
        }
        const songVolumePct = scrubbing ? 0 : mix.songGain * 100
        const audio = createPlayerAudio(started, sourceOptions, songVolumePct, () => {
            if (stopped || token !== epochToken) return
            if (scrubbing) {
                bgmAudio = undefined
                return
            }
            stop(true)
            options.onEnded?.()
        })
        bgmAudio = audio
        audio.fadeIn(epochContextStart)
        audio.start(epochContextStart, epochAudioStart)
        scheduleClicks()
    }

    const onVisibilityChange = () => {
        if (stopped || document.visibilityState !== 'hidden') return
        stop(true)
        options.onInterrupted?.()
    }

    const onStateChange = () => {
        if (stopped) return
        if (started.state === 'running') {
            hasRun = true
            contextUnlocked = true
            clearInterruptTimer()
            scheduleClicks()
            return
        }
        if (started.state === 'closed') {
            stop(true)
            options.onInterrupted?.()
            return
        }
        if (!hasRun) return
        if (document.visibilityState !== 'visible') {
            stop(true)
            options.onInterrupted?.()
            return
        }
        interruptTimer ??= setTimeout(() => {
            interruptTimer = undefined
            if (stopped || started.state === 'running') return
            stop(true)
            options.onInterrupted?.()
        }, bpmPreviewInterruptGrace)
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    started.addEventListener('statechange', onStateChange)

    const interval = setInterval(scheduleClicks, bpmPreviewScheduleInterval)
    const check = setTimeout(() => {
        if (stopped || started.currentTime > startTime) return
        stuckAt = startTime
        fail()
    }, startDeadline)

    const stop = (immediately = false) => {
        if (stopped) return
        stopped = true
        epochToken++
        clearInterval(interval)
        clearTimeout(check)
        clearInterruptTimer()
        document.removeEventListener('visibilitychange', onVisibilityChange)
        started.removeEventListener('statechange', onStateChange)
        stopClicks(true)
        clickBus.disconnect()
        if (bgmAudio) {
            if (immediately) bgmAudio.stop()
            else bgmAudio.fadeOut()
            bgmAudio = undefined
        }
    }

    const fail = () => {
        stop(true)
        options.onFailure()
    }

    const ensureRunning = () => {
        if (started === context && started.state !== 'running') {
            resumeContext(() => {
                if (!stopped) fail()
            })
        }
    }

    resumeContext(() => {
        if (!stopped) fail()
    })
    startEpoch(options.startTimeS, rate, loop, startupDelay, true)

    return {
        /** Current wrapped audio time in seconds, smoothed for display. */
        time: () => readPositions(true).wrapped,
        /** Monotonically unwrapped audio time in seconds across loop wraps and speed changes. */
        unwrappedTime: () => readPositions(false).unwrapped,
        /** Restarts audio cleanly from the current position at a new playback rate. */
        setPlaybackRate(nextRate: number) {
            if (stopped) return
            const normalized = normalizePlaybackRate(nextRate)
            if (normalized === rate) return
            ensureRunning()
            const pos = readPositions(false)
            unwrappedBase = pos.unwrapped
            startEpoch(pos.wrapped, normalized, loop, 0.015)
        },
        /** Updates loop range cleanly, restarting audio at the clamped current position. */
        setLoopRange(nextLoop: TimingLoopRange | null) {
            if (stopped) return
            const normalized = normalizeLoopRange(nextLoop, duration)
            if (normalized?.startS === loop?.startS && normalized?.endS === loop?.endS) {
                return
            }
            ensureRunning()
            const pos = readPositions(false)
            unwrappedBase = pos.unwrapped
            startEpoch(pos.wrapped, rate, normalized, 0.015)
        },
        /** Updates song and click volume percentages live without restarting the epoch. */
        setVolumes(nextBgmPct: number, nextClickPct: number) {
            if (stopped) return
            bgmPct = nextBgmPct
            clickPct = nextClickPct
            mix = computeTimingMixGains(bgmPct, clickPct)
            if (!scrubbing) bgmAudio?.setVolume(mix.songGain * 100)
            applyClickBusGain()
        },
        /** Smoothly mutes or unmutes click output during Tap Tempo while leaving song gain untouched. */
        setTapMuted(muted: boolean) {
            if (stopped || tapMuted === muted) return
            tapMuted = muted
            applyClickBusGain()
        },
        /** Fades song and silences clicks while scrubbing without restarting audio epochs. */
        setScrubbing(nextScrubbing: boolean) {
            if (stopped || scrubbing === nextScrubbing) return
            scrubbing = nextScrubbing
            if (scrubbing) {
                bgmAudio?.setVolume(0)
                applyClickBusGain()
                stopClicks(false)
                watermark.lap = -1
                watermark.beatIndex = -1
            } else {
                if (!bgmAudio) {
                    const pos = readPositions(false)
                    if (!loop && pos.wrapped >= duration - 1e-4) {
                        stop(true)
                        options.onEnded?.()
                        return
                    }
                    unwrappedBase = pos.unwrapped
                    startEpoch(
                        pos.wrapped,
                        rate,
                        loop,
                        started.state === 'running' ? 0.015 : startupDelay,
                    )
                    return
                }
                bgmAudio.setVolume(mix.songGain * 100)
                applyClickBusGain()
                scheduleClicks()
            }
        },
        /** Exits any active scrub and starts a single clean epoch at `timeS`. */
        seek(timeS: number) {
            if (stopped) return
            scrubbing = false
            setAudioSession()
            ensureRunning()
            const pos = readPositions(false)
            unwrappedBase = pos.unwrapped
            applyClickBusGain()
            startEpoch(timeS, rate, loop, started.state === 'running' ? 0.015 : startupDelay)
        },
        stop,
        /**
         * Cancels only unstarted future clicks and reschedules from now after a grid or mute change,
         * letting already-sounding clicks decay cleanly without popping.
         */
        rescheduleClicks() {
            if (stopped) return
            stopClicks(false)
            watermark.lap = -1
            watermark.beatIndex = -1
            scheduleClicks()
        },
    }
}

export const stopPreviewPlayer = () => {
    preview?.fadeOut()
    preview = undefined
}

// On iOS, play through the silent switch (Audio Session API, Safari 16.4+).
const setAudioSession = () => {
    const { audioSession } = navigator as Navigator & { audioSession?: { type: string } }
    if (audioSession && audioSession.type !== 'playback') {
        try {
            audioSession.type = 'playback'
        } catch {
            // Ignore restricted environments where audioSession.type cannot be assigned.
        }
    }
}

// Retry resume() for each Play and audition while the context is not running. WebKit can
// leave earlier calls pending.
const resumeContext = (onFailure: () => void, trackPending = true) => {
    if (context.state === 'running') {
        contextUnlocked = true
        return
    }
    const resumed = context
    if (trackPending) {
        pendingResumes++
        resumeSince ??= performance.now()
    }
    const settle = () => {
        if (resumed !== context) return
        if (resumed.state === 'running') contextUnlocked = true
        if (trackPending && --pendingResumes === 0) resumeSince = undefined
    }
    void resumed.resume().then(settle, () => {
        settle()
        if (resumed === context && resumed.state !== 'running') onFailure()
    })
}

// In WebKit, an interrupted context, or one whose resume() has not settled, may not start again.
const needsNewContext = () =>
    context.currentTime === stuckAt ||
    context.state === 'interrupted' ||
    context.state === 'closed' ||
    (context.state !== 'running' &&
        resumeSince !== undefined &&
        performance.now() - resumeSince > resumeTimeout)

// close() rejects on a context that is already closed.
const closeContext = (closing: AudioContext) => {
    void closing.close().catch(() => undefined)
}

// Decoded audio carries over, as an AudioBuffer belongs to no context. Sources are made for
// each start.
const replaceContext = () => {
    let next: AudioContext
    try {
        next = new AudioContext()
    } catch {
        // Keep the old context; the next Play tries again.
        return
    }
    preview?.stop()
    preview = undefined
    context.removeEventListener('statechange', updateScheduler)
    if (!decodes.has(context)) closeContext(context)
    context = next
    context.addEventListener('statechange', updateScheduler)
    stuckAt = undefined
    pendingResumes = 0
    resumeSince = undefined
    contextUnlocked = context.state === 'running'
}

// When the page is shown again, marks a running context whose clock stands still, so the
// next Play replaces it.
let recheckTimer: ReturnType<typeof setTimeout> | undefined
const recheckContext = () => {
    clearTimeout(recheckTimer)
    if (document.visibilityState !== 'visible' || context.state !== 'running') return
    const checked = context
    const time = checked.currentTime
    recheckTimer = setTimeout(() => {
        if (
            checked === context &&
            checked.state === 'running' &&
            checked.currentTime === time &&
            document.visibilityState === 'visible'
        )
            stuckAt = time
    }, stallTime)
}
document.addEventListener('visibilitychange', recheckContext)
window.addEventListener('pageshow', recheckContext)

/** Whether the current sound effects have loaded, or failed to: an export captures them then. */
export const sfxSettled = ref(false)

// The sound effects the preview and playback use; a choice change loads them again in place.
const loadSfx = () => {
    setAudioDecoder(decode)
    watch(
        assetSession.slots.effect,
        ({ state, value }) => {
            if (value) for (const slot of sfxSlots) sfxBuffers[slot] = value.buffers[slot]
            if (state === 'ready' || state === 'failed') areSfxReady = true
            sfxSettled.value = state === 'ready' || state === 'failed'
        },
        { immediate: true },
    )
    assetSession.ensure('effect')
}

loadSfx()

if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        stopPlayer()
        stopPreviewPlayer()
        clearTimeout(recheckTimer)
        document.removeEventListener('visibilitychange', recheckContext)
        window.removeEventListener('pageshow', recheckContext)
        context.removeEventListener('statechange', updateScheduler)
        void context.close()
    })
}
